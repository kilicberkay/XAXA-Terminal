//! Shared registry of local and SSH terminals. Implementors implement `TermHandle`,
//! register via `Terminals::insert` and call `finished` when the process/channel ends.
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

use crate::types::CmdResult;
pub mod zmodem;

#[derive(serde::Deserialize, Clone, Copy)]
#[serde(rename_all = "camelCase")]
pub enum TermControl {
    Dtr(bool),
    Rts(bool),
    Break,
    Ayt,
    Ip,
}

pub trait TermHandle: Send + Sync {
    fn control(&self, _: TermControl) -> CmdResult<()> {
        Err("err.serial.invalidSettings".into())
    }
    fn write(&self, data: &[u8]) -> CmdResult<()>;
    fn resize(&self, cols: u16, rows: u16) -> CmdResult<()>;
    /// Terminates the process/channel; calling it again must be harmless.
    fn close(&self);
    /// Local shell PID while the process is alive; None for non-local or already-exited terminals.
    fn pid(&self) -> Option<u32> {
        None
    }
    /// Windows WSL details for a local shell: (wsl.exe path, distro name; empty = default distro).
    fn wsl(&self) -> Option<(String, String)> {
        None
    }
    /// The job object a local shell runs in, for the CPU time of its ended child processes.
    #[cfg(windows)]
    fn job(&self) -> Option<Arc<crate::stats::TermJob>> {
        None
    }
}

/// A live local shell process targeted by resource sampling.
#[derive(Clone, Debug)]
pub struct LocalTarget {
    pub term_id: String,
    pub pid: u32,
    #[cfg_attr(not(windows), allow(dead_code))]
    pub wsl: Option<(String, String)>,
    #[cfg(windows)]
    pub job: Option<Arc<crate::stats::TermJob>>,
}

#[derive(Default)]
pub struct Terminals {
    inner: Mutex<HashMap<String, Arc<dyn TermHandle>>>,
    flows: Mutex<HashMap<String, Arc<Flow>>>,
    outputs: Mutex<HashMap<String, Arc<Output>>>,
}

/// Where a terminal's output goes. `term_attach` swaps the channel, so a tab moved to another window keeps
/// its live session: the reader never sees the change.
pub struct Output(Mutex<Channel>, Mutex<Option<zmodem::Capture>>);

impl Output {
    pub fn log(&self, id: &str, bytes: &[u8]) {
        if !self.capturing() {
            crate::session_log::tee(id, bytes);
        }
    }

    /// Whether a ZMODEM transfer takes the output.
    pub fn capturing(&self) -> bool {
        self.1.lock().unwrap().is_some()
    }

    fn cancel_transfer(&self) {
        if let Some(active) = self.1.lock().unwrap().as_mut() {
            active.cancel();
        }
    }

    /// false: the receiving webview is gone (the reader then ends the session).
    pub fn send(&self, chunk: Vec<u8>) -> bool {
        if let Some(capture) = self.1.lock().unwrap().as_mut() {
            capture.feed(chunk);
            return true;
        }
        self.0
            .lock()
            .unwrap()
            .send(InvokeResponseBody::Raw(chunk))
            .is_ok()
    }
}

/// Flow control: bytes sent to the webview that xterm has not processed yet. The local PTY reader waits
/// above `FLOW_HIGH`, so fast output (e.g. `yes`) does not bloat webview memory, no chunks are dropped at
/// xterm's 50 MB write limit, and back-pressure reaches the shell. The frontend reports processed bytes via `term_ack`.
/// SSH waits only in a separate sender task (`wait`): a waiting channel reader would stall the whole russh connection.
#[derive(Default)]
pub struct Flow {
    /// Unacknowledged byte count
    unacked: Mutex<usize>,
    closed: AtomicBool,
    /// Attachment generation: bumped by `term_attach`, so acks from the window that showed the terminal before are ignored
    generation: AtomicU64,
    cv: Condvar,
    notify: tokio::sync::Notify,
}

pub const FLOW_HIGH: usize = 4 * 1024 * 1024;
/// If an ack never arrives (e.g. lost IPC) the terminal must not freeze: after this time, send without waiting.
const FLOW_STALL: Duration = Duration::from_secs(2);

impl Flow {
    fn over(&self, unacked: usize) -> bool {
        !self.closed.load(Ordering::Acquire) && unacked > FLOW_HIGH
    }

    pub fn sent(&self, n: usize) {
        *self.unacked.lock().unwrap() += n;
    }

    /// An ack from the window of attachment `generation`; a stale one (the tab moved on since) is ignored.
    pub fn ack_from(&self, generation: u64, n: usize) {
        // Checked under the counter's lock, which `attach` holds while it bumps the generation
        let mut u = self.unacked.lock().unwrap();
        if self.generation.load(Ordering::Acquire) != generation {
            return;
        }
        *u = u.saturating_sub(n);
        self.cv.notify_all();
        self.notify.notify_waiters();
    }

    fn close(&self) {
        let _u = self.unacked.lock().unwrap();
        self.closed.store(true, Ordering::Release);
        self.cv.notify_all();
        self.notify.notify_waiters();
    }

    /// Async `wait_blocking`, for the SSH sender task.
    pub async fn wait(&self) {
        let mut prev = *self.unacked.lock().unwrap();
        if !self.over(prev) {
            return;
        }
        let mut deadline = tokio::time::Instant::now() + FLOW_STALL;
        loop {
            // Created before the check: an ack in between still wakes it (notify_waiters wakes created futures).
            let acked = self.notify.notified();
            let unacked = *self.unacked.lock().unwrap();
            if !self.over(unacked) {
                return;
            }
            // Only a quiet period counts as a lost ack; progress keeps waiting for the rest.
            if unacked < prev {
                deadline = tokio::time::Instant::now() + FLOW_STALL;
            }
            prev = unacked;
            if tokio::time::timeout_at(deadline, acked).await.is_err() {
                // Acks were lost: start counting afresh.
                *self.unacked.lock().unwrap() = 0;
                return;
            }
        }
    }

    /// For thread readers (local PTY).
    pub fn wait_blocking(&self) {
        let mut u = self.unacked.lock().unwrap();
        let mut prev = *u;
        let mut deadline = Instant::now() + FLOW_STALL;
        while self.over(*u) {
            // Only a quiet period counts as a lost ack; progress keeps waiting for the rest.
            if *u < prev {
                deadline = Instant::now() + FLOW_STALL;
            }
            prev = *u;
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                // Acks were lost: start counting afresh, otherwise every later chunk would wait the full stall again.
                *u = 0;
                return;
            }
            u = self.cv.wait_timeout(u, left).unwrap().0;
        }
    }
}

impl Terminals {
    pub fn new_id() -> String {
        uuid::Uuid::new_v4().to_string()
    }

    pub fn insert(&self, id: String, handle: Arc<dyn TermHandle>) {
        self.inner.lock().unwrap().insert(id, handle);
    }

    /// Flow control entry the reader waits on; a waiting reader is released when the terminal closes.
    pub fn flow(&self, id: &str) -> Arc<Flow> {
        self.flows
            .lock()
            .unwrap()
            .entry(id.to_string())
            .or_default()
            .clone()
    }

    /// Registers the terminal's output channel; the reader sends through the returned handle.
    pub fn output(&self, id: &str, channel: Channel) -> Arc<Output> {
        let out = Arc::new(Output(Mutex::new(channel), Mutex::new(None)));
        self.outputs
            .lock()
            .unwrap()
            .insert(id.to_string(), out.clone());
        out
    }

    /// Sends further output to `channel` (another window took the tab over). Bytes the old window never
    /// acknowledged are forgotten, so flow control does not wait on a webview that no longer shows them.
    /// Returns the new attachment generation the window sends with its acks.
    fn attach(&self, id: &str, channel: Channel) -> CmdResult<u64> {
        let outputs = self.outputs.lock().unwrap();
        let out = outputs
            .get(id)
            .cloned()
            .ok_or_else(|| "err.term.notFound".to_string())?;
        // Both entries are taken together so a closing session's flow entry is not recreated.
        let f = self.flow(id);
        drop(outputs);
        let capture = out.1.lock().unwrap();
        if f.closed.load(Ordering::Acquire) {
            return Err("err.term.notFound".into());
        }
        if capture.is_some() {
            return Err("err.term.busy".into());
        }
        // The old channel drops here: its webview gets the end-of-stream message and frees the callback.
        drop(std::mem::replace(&mut *out.0.lock().unwrap(), channel));
        let generation = {
            // Under the counter's lock: an old-generation ack cannot slip in between the bump and the reset
            let mut u = f.unacked.lock().unwrap();
            *u = 0;
            f.generation.fetch_add(1, Ordering::AcqRel) + 1
        };
        f.cv.notify_all();
        f.notify.notify_waiters();
        Ok(generation)
    }

    pub fn contains(&self, id: &str) -> bool {
        self.inner.lock().unwrap().contains_key(id)
    }

    pub fn pid(&self, id: &str) -> Option<u32> {
        let handle = self.inner.lock().unwrap().get(id).cloned()?;
        handle.pid()
    }

    /// Live local shell targets in the caller's order; unknown, exited or non-local terminals are skipped.
    pub fn local_targets(&self, ids: &[String]) -> Vec<LocalTarget> {
        let handles: Vec<(String, Arc<dyn TermHandle>)> = {
            let inner = self.inner.lock().unwrap();
            ids.iter()
                .filter_map(|id| inner.get(id).map(|h| (id.clone(), h.clone())))
                .collect()
        };
        handles
            .into_iter()
            .filter_map(|(term_id, handle)| {
                Some(LocalTarget {
                    term_id,
                    pid: handle.pid()?,
                    wsl: handle.wsl(),
                    #[cfg(windows)]
                    job: handle.job(),
                })
            })
            .collect()
    }

    #[cfg(test)]
    pub fn count(&self) -> usize {
        self.inner.lock().unwrap().len()
    }

    fn get(&self, id: &str) -> CmdResult<Arc<dyn TermHandle>> {
        self.inner
            .lock()
            .unwrap()
            .get(id)
            .cloned()
            .ok_or_else(|| "err.term.notFound".to_string())
    }

    fn input(&self, id: &str, data: &[u8]) -> CmdResult<()> {
        if let Some(out) = self.outputs.lock().unwrap().get(id)
            && let Some(capture) = out.1.lock().unwrap().as_mut()
        {
            if data == [3] {
                capture.cancel();
                return Ok(());
            }
            return Err("err.term.busy".into());
        }
        self.get(id)?.write(data)
    }

    fn remove(&self, id: &str) -> Option<Arc<dyn TermHandle>> {
        if let Some(out) = self.outputs.lock().unwrap().remove(id) {
            out.cancel_transfer();
        }
        if let Some(f) = self.flows.lock().unwrap().remove(id) {
            f.close();
        }
        self.inner.lock().unwrap().remove(id)
    }

    pub fn cancel_transfers(&self) {
        for out in self.outputs.lock().unwrap().values() {
            out.cancel_transfer();
        }
    }

    pub fn close_all(&self) {
        for (_, out) in self.outputs.lock().unwrap().drain() {
            out.cancel_transfer();
        }
        for (_, f) in self.flows.lock().unwrap().drain() {
            f.close();
        }
        let handles: Vec<Arc<dyn TermHandle>> =
            self.inner.lock().unwrap().drain().map(|(_, h)| h).collect();
        for h in handles {
            h.close();
        }
    }
}

/// Output batching: each IPC message costs an `eval` on the main thread (plus a fetch above 1 KiB).
pub const FLUSH_INTERVAL: Duration = Duration::from_millis(8);
pub const FLUSH_MAX_BYTES: usize = 64 * 1024;

/// Output between the thread that reads it and the one that sends it on. A program that prints fast is read in tens of
/// thousands of small pieces a second: they are joined here instead of being queued one by one.
struct Joined {
    state: Mutex<(Vec<u8>, bool)>,
    changed: Condvar,
}

impl Joined {
    /// Either side is gone.
    fn end(&self) {
        self.state.lock().unwrap().1 = true;
        self.changed.notify_all();
    }
}

pub struct OutputWriter(Arc<Joined>);
pub struct OutputReader(Arc<Joined>);

pub fn output_pipe() -> (OutputWriter, OutputReader) {
    let joined = Arc::new(Joined {
        state: Mutex::default(),
        changed: Condvar::new(),
    });
    (OutputWriter(joined.clone()), OutputReader(joined))
}

impl Drop for OutputWriter {
    fn drop(&mut self) {
        self.0.end();
    }
}

impl Drop for OutputReader {
    fn drop(&mut self) {
        self.0.end();
    }
}

impl OutputWriter {
    /// Waits while two full messages are pending; `false` once the reader is gone.
    pub fn push(&self, data: &[u8]) -> bool {
        let Joined { state, changed } = &*self.0;
        let full = |s: &mut (Vec<u8>, bool)| !s.1 && s.0.len() >= 2 * FLUSH_MAX_BYTES;
        let mut state = changed.wait_while(state.lock().unwrap(), full).unwrap();
        if state.1 {
            return false;
        }
        let before = state.0.len();
        state.0.extend_from_slice(data);
        // The reader waits for the first byte or for a full message.
        if before == 0 || (before < FLUSH_MAX_BYTES && state.0.len() >= FLUSH_MAX_BYTES) {
            changed.notify_all();
        }
        true
    }
}

impl OutputReader {
    /// Forwards the output via `send`: what arrives while idle goes out at once (no echo latency), while streaming at
    /// most one message per `FLUSH_INTERVAL` or `FLUSH_MAX_BYTES`.
    /// Returns when `send` returns false or the writer is gone and the remaining data is sent.
    pub fn forward(self, mut send: impl FnMut(Vec<u8>) -> bool) {
        let Joined { state, changed } = &*self.0;
        let mut last: Option<Instant> = None;
        loop {
            let idle = |s: &mut (Vec<u8>, bool)| !s.1 && s.0.is_empty();
            let mut state = changed.wait_while(state.lock().unwrap(), idle).unwrap();
            if let Some(t) = last {
                let rest = (t + FLUSH_INTERVAL).saturating_duration_since(Instant::now());
                let small = |s: &mut (Vec<u8>, bool)| !s.1 && s.0.len() < FLUSH_MAX_BYTES;
                state = changed.wait_timeout_while(state, rest, small).unwrap().0;
            }
            if state.0.is_empty() {
                return;
            }
            let message = std::mem::take(&mut state.0);
            drop(state);
            changed.notify_all();
            last = Some(Instant::now());
            if !send(message) {
                return;
            }
        }
    }
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct TermExit<'a> {
    term_id: &'a str,
    code: Option<i32>,
    reason: Option<String>,
}

/// Called by the reader task/thread when the process or channel ends: removes the entry and emits `term-exit`.
pub fn finished<R: Runtime>(app: &AppHandle<R>, id: &str, code: Option<i32>) {
    ended(app, id, code, None);
}

/// `finished` with the error that ended the session (a line that dropped, a device pulled out).
pub fn ended<R: Runtime>(app: &AppHandle<R>, id: &str, code: Option<i32>, reason: Option<String>) {
    app.state::<Terminals>().remove(id);
    // Called from the reader's tokio task: does not wait for the log file to reach disk.
    crate::session_log::stop_detached(id);
    let _ = app.emit(
        "term-exit",
        TermExit {
            term_id: id,
            code,
            reason,
        },
    );
}

#[tauri::command]
pub async fn term_control(
    terms: State<'_, Terminals>,
    term_id: String,
    control: TermControl,
) -> CmdResult<()> {
    let term = terms.get(&term_id)?;
    tokio::task::spawn_blocking(move || term.control(control))
        .await
        .map_err(|e| e.to_string())?
}

// Write commands are sync: they run on the main thread in arrival order. With `async` each key runs on a separate
// worker and consecutive keys can swap ("e2e" → "ee2"). All `write` impls use `try_send` and never block.
#[tauri::command]
pub fn term_write(terms: State<'_, Terminals>, term_id: String, data: String) -> CmdResult<()> {
    terms.input(&term_id, data.as_bytes())
}

#[tauri::command]
pub fn term_write_raw(
    terms: State<'_, Terminals>,
    term_id: String,
    data: Vec<u8>,
) -> CmdResult<()> {
    terms.input(&term_id, &data)
}

/// Bytes processed by xterm (flow control) in the window of attachment `generation` (0 until the tab first moves).
/// An unknown terminal or a stale generation is silently ignored.
#[tauri::command]
pub fn term_ack(terms: State<'_, Terminals>, term_id: String, bytes: usize, generation: u64) {
    if let Some(f) = terms.flows.lock().unwrap().get(&term_id) {
        f.ack_from(generation, bytes);
    }
}

/// Sync for the same reason as the write commands: async resizes during a window drag could apply out of order
/// and leave a stale size. Every `resize` impl only sends on a watch channel or does a PTY ioctl.
#[tauri::command]
pub fn term_resize(
    terms: State<'_, Terminals>,
    term_id: String,
    cols: u16,
    rows: u16,
) -> CmdResult<()> {
    if cols == 0 || rows == 0 {
        return Ok(());
    }
    terms.get(&term_id)?.resize(cols, rows)
}

/// Routes the terminal's output to this window's channel (a tab moved between windows); the session stays open.
#[tauri::command]
pub fn term_attach(
    terms: State<'_, Terminals>,
    term_id: String,
    on_data: Channel,
) -> CmdResult<u64> {
    terms.attach(&term_id, on_data)
}

#[tauri::command]
pub fn term_close(terms: State<'_, Terminals>, term_id: String) -> CmdResult<()> {
    if let Some(h) = terms.remove(&term_id) {
        h.close();
    }
    crate::session_log::stop_detached(&term_id);
    Ok(())
}

/// Headless fake (MockRuntime) Tauri app and event collector for tests.
#[cfg(test)]
pub(crate) mod testing {
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    use serde_json::Value;
    use tauri::test::{MockRuntime, mock_builder, mock_context, noop_assets};
    use tauri::{App, Emitter, Listener};

    const FLUSH: &str = "test-flush";

    pub fn mock_app() -> App<MockRuntime> {
        build(None)
    }

    /// App folders (cache: `<root>/caches`) live under `root` instead of the real user folders.
    pub fn mock_app_at(root: &std::path::Path) -> App<MockRuntime> {
        build(Some(root))
    }

    fn build(root: Option<&std::path::Path>) -> App<MockRuntime> {
        let mut ctx = mock_context(noop_assets());
        ctx.config_mut().app.app_directories_override =
            root.map(|r| tauri::utils::config::AppDirectoriesOverride::Root(r.to_path_buf()));
        let app = mock_builder()
            .manage(super::Terminals::default())
            .build(ctx)
            .unwrap();
        // Events emitted while the listener table is busy are queued; they are delivered on the next emit that has a listener.
        app.listen_any(FLUSH, |_| {});
        app
    }

    /// Collects `event` payloads as JSON.
    pub fn collect(app: &App<MockRuntime>, event: &str) -> Arc<Mutex<Vec<Value>>> {
        let got = Arc::new(Mutex::new(Vec::new()));
        let sink = got.clone();
        app.listen_any(event, move |e| {
            sink.lock()
                .unwrap()
                .push(serde_json::from_str(e.payload()).unwrap())
        });
        got
    }

    /// Waits until `cond` holds (at most 15 s); queued events are flushed each round.
    pub fn wait_until(app: &App<MockRuntime>, what: &str, mut cond: impl FnMut() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(15);
        loop {
            let _ = app.emit(FLUSH, ());
            if cond() {
                return;
            }
            assert!(Instant::now() < deadline, "timed out: {what}");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    /// Waits for the first event with `key == value`.
    pub fn wait_event(
        app: &App<MockRuntime>,
        events: &Mutex<Vec<Value>>,
        key: &str,
        value: &str,
    ) -> Value {
        let find = || {
            events
                .lock()
                .unwrap()
                .iter()
                .find(|e| e[key] == value)
                .cloned()
        };
        wait_until(app, &format!("{key}={value} event"), || find().is_some());
        find().unwrap()
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::testing::*;
    use super::*;

    #[derive(Default)]
    struct Fake {
        written: Mutex<Vec<u8>>,
        sizes: Mutex<Vec<(u16, u16)>>,
        closed: AtomicUsize,
    }

    impl TermHandle for Fake {
        fn write(&self, data: &[u8]) -> CmdResult<()> {
            self.written.lock().unwrap().extend_from_slice(data);
            Ok(())
        }
        fn resize(&self, cols: u16, rows: u16) -> CmdResult<()> {
            self.sizes.lock().unwrap().push((cols, rows));
            Ok(())
        }
        fn close(&self) {
            self.closed.fetch_add(1, Ordering::SeqCst);
        }
    }

    fn register(app: &tauri::App<tauri::test::MockRuntime>) -> (String, Arc<Fake>) {
        let id = Terminals::new_id();
        let fake = Arc::new(Fake::default());
        app.state::<Terminals>().insert(id.clone(), fake.clone());
        (id, fake)
    }

    #[test]
    fn flow_blocks_over_budget_until_ack_or_close() {
        let flow = Arc::new(Flow::default());
        flow.sent(FLOW_HIGH);
        let t = Instant::now();
        flow.wait_blocking(); // does not wait at the limit
        assert!(t.elapsed() < Duration::from_millis(100));

        flow.sent(1);
        let f = flow.clone();
        let acker = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(50));
            f.ack_from(0, 1);
        });
        let t = Instant::now();
        flow.wait_blocking();
        let waited = t.elapsed();
        acker.join().unwrap();
        assert!(waited >= Duration::from_millis(40), "{waited:?}");
        assert!(waited < FLOW_STALL, "{waited:?}");

        // Excess acks do not push the counter below zero; closing ends the wait.
        flow.ack_from(0, usize::MAX);
        flow.sent(FLOW_HIGH + 1);
        flow.close();
        let t = Instant::now();
        flow.wait_blocking();
        assert!(t.elapsed() < Duration::from_millis(100));
    }

    #[test]
    fn flow_stall_resets_lost_acks() {
        let flow = Flow::default();
        flow.sent(FLOW_HIGH + 1); // the ack for this never arrives
        let t = Instant::now();
        flow.wait_blocking();
        assert!(t.elapsed() >= FLOW_STALL);
        // The next chunk does not wait again for the lost ack.
        flow.sent(1024);
        let t = Instant::now();
        flow.wait_blocking();
        assert!(t.elapsed() < Duration::from_millis(100));
    }

    #[tokio::test(start_paused = true)]
    async fn async_flow_waits_for_ack_or_close_and_resets_after_stall() {
        let flow = Arc::new(Flow::default());
        flow.sent(FLOW_HIGH);
        flow.wait().await; // does not wait at the limit

        flow.sent(1);
        let f = flow.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(50)).await;
            f.ack_from(0, 1);
        });
        let t = tokio::time::Instant::now();
        flow.wait().await;
        assert_eq!(t.elapsed(), Duration::from_millis(50));

        // Lost ack: released after the stall, then the counter starts afresh.
        flow.sent(FLOW_HIGH + 1);
        let t = tokio::time::Instant::now();
        flow.wait().await;
        assert_eq!(t.elapsed(), FLOW_STALL);
        flow.sent(1024);
        let t = tokio::time::Instant::now();
        flow.wait().await;
        assert_eq!(t.elapsed(), Duration::ZERO);

        flow.sent(FLOW_HIGH + 1);
        let f = flow.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(10)).await;
            f.close();
        });
        let t = tokio::time::Instant::now();
        flow.wait().await;
        assert_eq!(t.elapsed(), Duration::from_millis(10));
    }

    #[tokio::test(start_paused = true)]
    async fn async_flow_wait_resets_stall_while_acks_progress() {
        let flow = Arc::new(Flow::default());
        flow.sent(FLOW_HIGH + 100);
        let f = flow.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(1000)).await;
            f.ack_from(0, 30);
            tokio::time::sleep(Duration::from_millis(500)).await;
            f.ack_from(0, 30);
            tokio::time::sleep(Duration::from_millis(1000)).await;
            f.ack_from(0, 50);
        });
        let t = tokio::time::Instant::now();
        flow.wait().await;
        assert_eq!(t.elapsed(), Duration::from_millis(2500));
        assert_eq!(*flow.unacked.lock().unwrap(), FLOW_HIGH - 10);
    }

    #[test]
    fn blocking_flow_wait_resets_stall_while_acks_progress() {
        let flow = Arc::new(Flow::default());
        flow.sent(FLOW_HIGH + 100);
        let f = flow.clone();
        let acker = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(1100));
            f.ack_from(0, 30);
            std::thread::sleep(Duration::from_millis(600));
            f.ack_from(0, 30);
            std::thread::sleep(Duration::from_millis(900));
            f.ack_from(0, 50);
        });
        let t = Instant::now();
        flow.wait_blocking();
        let waited = t.elapsed();
        acker.join().unwrap();
        assert!(waited >= Duration::from_millis(2400), "{waited:?}");
        assert_eq!(*flow.unacked.lock().unwrap(), FLOW_HIGH - 10);
    }

    #[test]
    fn coalesces_bursts_without_delaying_idle_output() {
        let (tx, rx) = output_pipe();
        let got = Arc::new(Mutex::new(Vec::<(Instant, Vec<u8>)>::new()));
        let sink = got.clone();
        let fwd = std::thread::spawn(move || {
            rx.forward(|b| {
                sink.lock().unwrap().push((Instant::now(), b));
                true
            })
        });
        // While idle, a single chunk goes out without delay.
        let t0 = Instant::now();
        assert!(tx.push(b"a"));
        while got.lock().unwrap().is_empty() {
            std::thread::yield_now();
        }
        assert!(got.lock().unwrap()[0].0 - t0 < FLUSH_INTERVAL);
        // Consecutive small chunks merge into few messages, keeping order and content.
        let mut want = b"a".to_vec();
        for i in 0..1000u32 {
            let c = i.to_le_bytes().to_vec();
            want.extend_from_slice(&c);
            assert!(tx.push(&c));
        }
        // A buffer that reaches FLUSH_MAX_BYTES is sent without waiting.
        let big = vec![7u8; FLUSH_MAX_BYTES * 2];
        want.extend_from_slice(&big);
        assert!(tx.push(&big));
        drop(tx);
        fwd.join().unwrap();
        let got = got.lock().unwrap();
        let all: Vec<u8> = got.iter().flat_map(|(_, b)| b.clone()).collect();
        assert_eq!(all, want);
        assert!(got.len() < 20, "{} messages", got.len());
        // If sending fails, it returns without reading the remaining chunks.
        let (tx, rx) = output_pipe();
        assert!(tx.push(b"x"));
        let mut calls = 0;
        rx.forward(|_| {
            calls += 1;
            false
        });
        assert_eq!(calls, 1);
        assert!(!tx.push(b"y"));
    }

    #[test]
    fn ids_are_unique() {
        let a = Terminals::new_id();
        assert_ne!(a, Terminals::new_id());
        assert!(uuid::Uuid::parse_str(&a).is_ok());
    }

    #[test]
    fn write_resize_close_route_to_handle() {
        let app = mock_app();
        let (id, fake) = register(&app);
        let (other_id, other) = register(&app);

        term_write(app.state(), id.clone(), "ls -la\r".into()).unwrap();
        term_write(app.state(), id.clone(), "ğ".into()).unwrap();
        assert_eq!(*fake.written.lock().unwrap(), "ls -la\rğ".as_bytes());
        term_write_raw(app.state(), id.clone(), vec![0x7f, 0x9d, 0xff]).unwrap();
        assert!(fake.written.lock().unwrap().ends_with(&[0x7f, 0x9d, 0xff]));
        assert!(other.written.lock().unwrap().is_empty());

        term_resize(app.state(), id.clone(), 120, 40).unwrap();
        // Zero size (hidden tab) is ignored; no error even for an unknown session.
        term_resize(app.state(), id.clone(), 0, 40).unwrap();
        term_resize(app.state(), id.clone(), 120, 0).unwrap();
        term_resize(app.state(), "missing".into(), 0, 0).unwrap();
        assert_eq!(*fake.sizes.lock().unwrap(), [(120, 40)]);

        term_close(app.state(), id.clone()).unwrap();
        assert_eq!(fake.closed.load(Ordering::SeqCst), 1);
        // A closed session is removed from the registry; closing again is harmless and does not reach the handle.
        term_close(app.state(), id.clone()).unwrap();
        assert_eq!(fake.closed.load(Ordering::SeqCst), 1);
        assert_eq!(
            term_write(app.state(), id.clone(), "x".into()),
            Err("err.term.notFound".into())
        );
        assert!(term_resize(app.state(), id, 80, 24).is_err());

        // The other session is unaffected.
        assert_eq!(other.closed.load(Ordering::SeqCst), 0);
        term_write(app.state(), other_id, "y".into()).unwrap();
    }

    #[test]
    fn unknown_session_errors() {
        let app = mock_app();
        assert!(term_write(app.state(), "missing".into(), "x".into()).is_err());
        assert!(term_write_raw(app.state(), "missing".into(), vec![0xff]).is_err());
        assert!(term_resize(app.state(), "missing".into(), 80, 24).is_err());
        term_close(app.state(), "missing".into()).unwrap();
        let none = Channel::new(|_| Ok(()));
        assert!(term_attach(app.state(), "missing".into(), none).is_err());
    }

    /// Collects the raw chunks a channel receives.
    fn sink() -> (Channel, Arc<Mutex<Vec<Vec<u8>>>>) {
        let got = Arc::new(Mutex::new(Vec::new()));
        let g = got.clone();
        let ch = Channel::new(move |body| {
            if let InvokeResponseBody::Raw(b) = body {
                g.lock().unwrap().push(b);
            }
            Ok(())
        });
        (ch, got)
    }

    #[tokio::test]
    async fn zmodem_cancel_does_not_interrupt_the_shell() {
        let app = mock_app();
        let (id, fake) = register(&app);
        let terms = app.state::<Terminals>();
        let (channel, _) = sink();
        let out = terms.output(&id, channel);
        terms.flow(&id);
        zmodem::term_zmodem_cancel(app.state(), id.clone(), 0);
        assert!(fake.written.lock().unwrap().is_empty());
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("receive");
        let transfer = {
            let progress = Channel::new(|_| Ok(()));
            zmodem::term_zmodem(app.state(), id.clone(), path.clone(), false, 0, progress)
        };
        let cancel = async {
            while fake.written.lock().unwrap().is_empty() {
                tokio::task::yield_now().await;
            }
            assert!(terms.input(&id, b"a").is_err());
            zmodem::term_zmodem_cancel(app.state(), id.clone(), 1);
            assert!(terms.input(&id, b"b").is_err());
            terms.cancel_transfers();
        };
        let (result, _) = tokio::time::timeout(Duration::from_secs(5), async {
            tokio::join!(transfer, cancel)
        })
        .await
        .unwrap();
        assert!(result.is_err());
        assert!(!path.exists());
        assert!(out.1.lock().unwrap().is_none());
        terms.input(&id, b"ok").unwrap();
        assert!(fake.written.lock().unwrap().ends_with(b"ok"));
    }

    #[test]
    fn attach_does_not_recreate_a_removed_flow() {
        let app = mock_app();
        let (id, _) = register(&app);
        let terms = app.state::<Terminals>();
        let out = terms.output(&id, sink().0);
        terms.flow(&id);
        let capture = out.1.lock().unwrap();
        std::thread::scope(|scope| {
            let attaching = scope.spawn(|| terms.attach(&id, sink().0));
            // The channel was found but not swapped yet; the session closes meanwhile.
            wait_until(&app, "attach", || Arc::strong_count(&out) > 2);
            terms.outputs.lock().unwrap().remove(&id);
            terms.remove(&id);
            drop(capture);
            assert_eq!(attaching.join().unwrap().unwrap_err(), "err.term.notFound");
        });
        assert!(!terms.flows.lock().unwrap().contains_key(&id));
    }

    #[test]
    fn attach_moves_output_to_the_new_channel() {
        let app = mock_app();
        let (id, fake) = register(&app);
        let terms = app.state::<Terminals>();
        let (old, old_got) = sink();
        let out = terms.output(&id, old);
        assert!(out.send(b"before".to_vec()));
        terms.flow(&id).sent(FLOW_HIGH + 1);

        let (new, new_got) = sink();
        assert_eq!(term_attach(app.state(), id.clone(), new).unwrap(), 1);
        assert!(out.send(b"after".to_vec()));
        assert_eq!(*old_got.lock().unwrap(), vec![b"before".to_vec()]);
        assert_eq!(*new_got.lock().unwrap(), vec![b"after".to_vec()]);
        // Unacked bytes of the old window are dropped: the reader does not stall on them.
        let t = Instant::now();
        terms.flow(&id).wait_blocking();
        assert!(t.elapsed() < Duration::from_millis(100));
        // The session itself is untouched.
        assert_eq!(fake.closed.load(Ordering::SeqCst), 0);

        // Acks of the old window (generation 0) no longer count; the new window's do.
        let flow = terms.flow(&id);
        flow.sent(FLOW_HIGH + 10);
        term_ack(app.state(), id.clone(), FLOW_HIGH, 0);
        assert!(flow.over(*flow.unacked.lock().unwrap()));
        term_ack(app.state(), id.clone(), FLOW_HIGH, 1);
        assert!(!flow.over(*flow.unacked.lock().unwrap()));
        let (third, _) = sink();
        assert_eq!(term_attach(app.state(), id.clone(), third).unwrap(), 2);

        // A closed terminal cannot be attached again.
        term_close(app.state(), id.clone()).unwrap();
        let (again, _) = sink();
        assert!(term_attach(app.state(), id, again).is_err());
    }

    #[test]
    fn finished_removes_and_emits_exit() {
        let app = mock_app();
        let exits = collect(&app, "term-exit");
        let (id, fake) = register(&app);
        let (id2, _) = register(&app);

        finished(app.handle(), &id, Some(3));
        let ev = wait_event(&app, &exits, "termId", &id);
        assert_eq!(
            ev,
            serde_json::json!({"termId": id, "code": 3, "reason": null})
        );
        crate::types::api_ts::assert_matches("TermExitEvent", &ev);
        assert!(term_write(app.state(), id.clone(), "x".into()).is_err());
        // close is not called when the process ends on its own.
        assert_eq!(fake.closed.load(Ordering::SeqCst), 0);

        // null if the code is unknown; the event is emitted even for an unregistered id (after term_close).
        finished(app.handle(), &id2, None);
        assert_eq!(
            wait_event(&app, &exits, "termId", &id2)["code"],
            serde_json::Value::Null
        );
        assert!(term_write(app.state(), id2.clone(), "x".into()).is_err());
        finished(app.handle(), &id2, Some(0));
        wait_until(&app, "third event", || exits.lock().unwrap().len() == 3);
    }

    #[test]
    fn close_and_finished_stop_session_log() {
        let _g = crate::session_log::tests::serial();
        let dir = tempfile::tempdir().unwrap();
        let app = mock_app();
        let (id1, _) = register(&app);
        let (id2, _) = register(&app);
        let p1 = dir.path().join("t1.log");
        let p2 = dir.path().join("t2.log");

        crate::session_log::start(id1.clone(), &p1.display().to_string(), false).unwrap();
        crate::session_log::start(id2.clone(), &p2.display().to_string(), false).unwrap();
        crate::session_log::tee(&id1, b"a");
        crate::session_log::tee(&id2, b"b");

        term_close(app.state(), id1.clone()).unwrap();
        finished(app.handle(), &id2, Some(0));

        // After close, tee must no longer write to the file; queued data is written in the background.
        crate::session_log::tee(&id1, b"x");
        crate::session_log::tee(&id2, b"y");
        let read = |p: &std::path::Path| std::fs::read(p).unwrap();
        wait_until(&app, "logs written to disk", || {
            read(&p1) == b"a" && read(&p2) == b"b"
        });
        std::thread::sleep(std::time::Duration::from_millis(50));
        assert_eq!(read(&p1), b"a");
        assert_eq!(read(&p2), b"b");
    }
}
