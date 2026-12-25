//! Showing the app's windows. Start, tray, second launch, notification and tab windows all go through `show` or
//! `show_now`.
//!
//! WebView2 does not learn from its parent window that it became visible, so on Windows a page loaded in a hidden window
//! can stay blank until the window is activated. The first show therefore waits for the page to load, switches the
//! webview off and on around showing the window, and after every show the page has to confirm a rendered frame. If it
//! does not, the webview is switched off and on a few more times. The frame proves that the page renders, not that the
//! desktop displays it.
//!
//! Chromium can also take a window for covered at login or behind the installer and stop drawing it, so
//! `additionalBrowserArgs` in tauri.conf.json turns that detection off (CalculateNativeWinOcclusion). The other
//! features listed there are wry's defaults, which that option replaces.

use tauri::{AppHandle, Manager, WebviewWindow};

#[cfg(windows)]
use crate::startup_trace;
#[cfg(any(windows, test))]
use std::collections::HashMap;
#[cfg(any(windows, test))]
use std::sync::{Condvar, Mutex, MutexGuard};
#[cfg(any(windows, test))]
use std::time::{Duration, Instant};

/// How long the page may take to confirm a frame: at first, then after each resync. No answer to the last: give up.
#[cfg(any(windows, test))]
const FRAME_TIMEOUTS: [Duration; 6] = [
    Duration::from_secs(1),
    Duration::from_secs(1),
    Duration::from_secs(2),
    Duration::from_secs(4),
    Duration::from_secs(8),
    Duration::from_secs(8),
];
/// A timeout that took this much longer than planned: the machine slept, so the page is not to blame.
#[cfg(any(windows, test))]
const SLEEP_GRACE: Duration = Duration::from_secs(2);
/// How long the first show waits for the page. It is shown even without one: a window must never stay hidden.
#[cfg(windows)]
const LOAD_TIMEOUT: Duration = Duration::from_secs(3);
/// One show at a time: a second one during the first finds the window on the screen and only focuses it.
#[cfg(windows)]
static SHOWING: Mutex<()> = Mutex::new(());
/// WebView2 passes visibility changes to its browser process: off and on at once would cancel each other out.
#[cfg(windows)]
const WEBVIEW_PAUSE: Duration = Duration::from_millis(50);
#[cfg(windows)]
const LOCK_POLL: Duration = Duration::from_secs(2);

/// Shows, restores and focuses a window. Returns before it is shown on Windows: the single-instance callback runs
/// inside a call from the other process, which must not wait for WebView2.
pub fn show(app: &AppHandle, label: &str) {
    let Some(window) = app.get_webview_window(label) else {
        return;
    };
    #[cfg(windows)]
    std::thread::spawn(move || {
        let _ = reveal(&window);
        watch(&window);
    });
    #[cfg(not(windows))]
    let _ = reveal(&window);
}

/// Same, but the window is shown when it returns. Not for the main thread.
pub fn show_now(app: &AppHandle, label: &str) -> tauri::Result<()> {
    let Some(window) = app.get_webview_window(label) else {
        return Ok(());
    };
    let shown = reveal(&window);
    #[cfg(windows)]
    std::thread::spawn(move || watch(&window));
    shown
}

fn reveal(window: &WebviewWindow) -> tauri::Result<()> {
    #[cfg(windows)]
    let _showing = SHOWING.lock().unwrap_or_else(|e| e.into_inner());
    #[cfg(windows)]
    let first = {
        let on_screen = is_on_screen(window);
        let first = !on_screen && !PAGES.confirmed(window.label());
        startup_trace::log(format_args!(
            "show {} on_screen={on_screen} first={first}",
            log_name(window.label())
        ));
        first
    };
    #[cfg(windows)]
    let webview: &tauri::Webview = window.as_ref();
    #[cfg(windows)]
    if first {
        if !PAGES.wait_loaded(window.label(), LOAD_TIMEOUT) {
            startup_trace::log(format_args!(
                "page not loaded in time: showing {} without it",
                log_name(window.label())
            ));
        }
        let _ = webview.hide();
        std::thread::sleep(WEBVIEW_PAUSE);
    }
    let _ = window.show();
    let _ = window.unminimize();
    #[cfg(windows)]
    if first {
        let _ = webview.show();
    }
    let focused = window.set_focus();
    // The window gave the focus to a webview that was still off.
    #[cfg(windows)]
    if first {
        let _ = webview.set_focus();
    }
    focused
}

#[cfg(windows)]
fn is_on_screen(window: &WebviewWindow) -> bool {
    window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(true)
}

/// Monitor window labels contain a connection id, which does not belong in the log.
#[cfg(any(windows, test))]
pub fn log_name(label: &str) -> &str {
    if label == "main" || crate::is_tab_window(label) {
        label
    } else {
        "monitor"
    }
}

/// The page of a window answers a frame request (see `watch`). Called from the script below only.
#[tauri::command]
pub fn window_painted(window: WebviewWindow, id: u64) {
    #[cfg(windows)]
    PAGES.painted(window.label(), id);
    #[cfg(not(windows))]
    let _ = (window, id);
}

/// The second callback runs after the frame requested by the first one was rendered. Both wait while the page is hidden.
#[cfg(windows)]
fn frame_request(id: u64) -> String {
    format!(
        "requestAnimationFrame(() => requestAnimationFrame(() => \
         window.__TAURI_INTERNALS__.invoke('window_painted', {{ id: {id} }})))"
    )
}

#[cfg(windows)]
pub fn page_load(window: &tauri::Webview, event: tauri::webview::PageLoadEvent) {
    let loaded = event == tauri::webview::PageLoadEvent::Finished;
    PAGES.set_loaded(window.label(), loaded);
    if loaded {
        check(window.app_handle(), window.label());
    }
}

/// Checks a window that the user restored from the taskbar.
#[cfg(windows)]
pub fn resized(window: &tauri::Window, width: u32) {
    if PAGES.restored(window.label(), width == 0) {
        check(window.app_handle(), window.label());
    }
}

#[cfg(windows)]
pub fn closed(label: &str) {
    PAGES.lock().remove(label);
}

#[cfg(windows)]
fn check(app: &AppHandle, label: &str) {
    if let Some(window) = app.get_webview_window(label) {
        std::thread::spawn(move || watch(&window));
    }
}

#[cfg(windows)]
static PAGES: std::sync::LazyLock<Pages> = std::sync::LazyLock::new(Pages::default);

#[cfg(any(windows, test))]
#[derive(Default)]
struct Page {
    loaded: bool,
    minimized: bool,
    /// Newest frame request and newest answer of the current page.
    asked: u64,
    painted: u64,
}

#[cfg(any(windows, test))]
#[derive(Default)]
struct Pages {
    pages: Mutex<HashMap<String, Page>>,
    answered: Condvar,
}

#[cfg(any(windows, test))]
#[derive(Debug, PartialEq, Clone, Copy)]
enum Answer {
    Painted,
    /// A newer request took over, or the page is being replaced.
    Superseded,
    Late,
    Slept,
}

#[cfg(any(windows, test))]
impl Pages {
    fn lock(&self) -> MutexGuard<'_, HashMap<String, Page>> {
        self.pages.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn set_loaded(&self, label: &str, loaded: bool) {
        let mut pages = self.lock();
        let page = pages.entry(label.into()).or_default();
        page.loaded = loaded;
        // Answers of the previous page do not count.
        page.painted = 0;
        page.asked += 1;
        self.answered.notify_all();
    }

    fn wait_loaded(&self, label: &str, timeout: Duration) -> bool {
        let loading =
            |pages: &mut HashMap<String, Page>| !pages.get(label).is_some_and(|p| p.loaded);
        let (_pages, wait) = self
            .answered
            .wait_timeout_while(self.lock(), timeout, loading)
            .unwrap_or_else(|e| e.into_inner());
        !wait.timed_out()
    }

    fn confirmed(&self, label: &str) -> bool {
        self.lock().get(label).is_some_and(|p| p.painted > 0)
    }

    /// True when the window comes back from the taskbar.
    fn restored(&self, label: &str, minimized: bool) -> bool {
        let mut pages = self.lock();
        let page = pages.entry(label.into()).or_default();
        std::mem::replace(&mut page.minimized, minimized) && !minimized
    }

    /// Starts a frame request. None before the page has loaded: `page_load` starts the check then.
    fn ask(&self, label: &str) -> Option<u64> {
        let mut pages = self.lock();
        let page = pages.get_mut(label).filter(|p| p.loaded)?;
        page.asked += 1;
        self.answered.notify_all();
        Some(page.asked)
    }

    fn painted(&self, label: &str, id: u64) {
        if let Some(page) = self.lock().get_mut(label)
            && page.loaded
            && id <= page.asked
        {
            page.painted = page.painted.max(id);
            self.answered.notify_all();
        }
    }

    fn wait(&self, label: &str, id: u64, timeout: Duration) -> Answer {
        let started = Instant::now();
        let mut pages = self.lock();
        loop {
            match pages.get(label) {
                Some(p) if p.asked == id && p.painted >= id => return Answer::Painted,
                Some(p) if p.asked == id => {}
                _ => return Answer::Superseded,
            }
            let waited = started.elapsed();
            if waited > timeout + SLEEP_GRACE {
                return Answer::Slept;
            }
            let Some(left) = timeout.checked_sub(waited).filter(|d| !d.is_zero()) else {
                return Answer::Late;
            };
            pages = self
                .answered
                .wait_timeout(pages, left)
                .unwrap_or_else(|e| e.into_inner())
                .0;
        }
    }
}

/// Whether the page can be expected to render.
#[cfg(any(windows, test))]
#[derive(PartialEq, Clone, Copy)]
enum State {
    OnScreen,
    /// Hidden, minimized or closed.
    Away,
    SessionLocked,
}

/// What the frame check needs from a window; replaced in the tests.
#[cfg(any(windows, test))]
trait Screen {
    fn state(&self) -> State;
    /// Lets some time pass on the lock screen. False when a newer check took over.
    fn wait_locked(&self) -> bool;
    fn ask(&self, timeout: Duration) -> Answer;
    fn resync(&self, attempt: usize);
}

#[cfg(any(windows, test))]
#[derive(Debug, PartialEq)]
enum Outcome {
    Painted {
        resyncs: usize,
    },
    NoFrame,
    /// Hidden, minimized, closed or superseded: the next show, restore or page load checks again.
    Stopped,
}

#[cfg(any(windows, test))]
fn confirm_frame(screen: &impl Screen) -> Outcome {
    let mut resyncs = 0;
    let mut late = false;
    loop {
        match screen.state() {
            State::Away => return Outcome::Stopped,
            State::SessionLocked => {
                late = false;
                if !screen.wait_locked() {
                    return Outcome::Stopped;
                }
                continue;
            }
            State::OnScreen => {}
        }
        if late {
            if resyncs + 1 == FRAME_TIMEOUTS.len() {
                return Outcome::NoFrame;
            }
            resyncs += 1;
            screen.resync(resyncs);
        }
        late = match screen.ask(FRAME_TIMEOUTS[resyncs]) {
            Answer::Painted => return Outcome::Painted { resyncs },
            Answer::Superseded => return Outcome::Stopped,
            Answer::Slept => false,
            Answer::Late => true,
        };
    }
}

#[cfg(windows)]
struct WindowScreen<'a> {
    window: &'a WebviewWindow,
    id: u64,
}

#[cfg(windows)]
impl Screen for WindowScreen<'_> {
    fn state(&self) -> State {
        if !is_on_screen(self.window) {
            State::Away
        } else if session_locked() {
            State::SessionLocked
        } else {
            State::OnScreen
        }
    }

    fn wait_locked(&self) -> bool {
        std::thread::sleep(LOCK_POLL);
        PAGES.wait(self.window.label(), self.id, Duration::ZERO) != Answer::Superseded
    }

    fn ask(&self, timeout: Duration) -> Answer {
        let _ = self.window.eval(frame_request(self.id));
        PAGES.wait(self.window.label(), self.id, timeout)
    }

    /// Runs without the user asking for it, so it never activates the window: the focus only goes back to the webview
    /// if the window has it.
    fn resync(&self, attempt: usize) {
        startup_trace::log(format_args!(
            "no frame {}: resync {attempt}",
            log_name(self.window.label())
        ));
        let webview: &tauri::Webview = self.window.as_ref();
        let _ = webview.hide();
        std::thread::sleep(WEBVIEW_PAUSE);
        let _ = webview.show();
        let window = self.window.clone();
        let _ = self.window.run_on_main_thread(move || {
            if window.is_focused().unwrap_or(false) {
                let webview: &tauri::Webview = window.as_ref();
                let _ = webview.set_focus();
            }
        });
    }
}

#[cfg(windows)]
fn watch(window: &WebviewWindow) {
    let label = window.label();
    let Some(id) = PAGES.ask(label) else {
        return;
    };
    let started = Instant::now();
    let outcome = confirm_frame(&WindowScreen { window, id });
    if outcome != Outcome::Stopped {
        startup_trace::log(format_args!(
            "frame {} {outcome:?} after {}ms",
            log_name(label),
            started.elapsed().as_millis()
        ));
    }
}

/// True on the lock screen. False if Windows does not say.
#[cfg(windows)]
fn session_locked() -> bool {
    use windows::Win32::System::RemoteDesktop::{
        WTS_CURRENT_SERVER_HANDLE, WTS_CURRENT_SESSION, WTS_SESSIONSTATE_LOCK, WTSFreeMemory,
        WTSINFOEXW, WTSQuerySessionInformationW, WTSSessionInfoEx,
    };
    let mut buffer = windows::core::PWSTR::null();
    let mut len = 0u32;
    // SAFETY: on success the buffer holds `len` bytes, is read only if they cover the struct, and is freed once.
    unsafe {
        if WTSQuerySessionInformationW(
            Some(WTS_CURRENT_SERVER_HANDLE),
            WTS_CURRENT_SESSION,
            WTSSessionInfoEx,
            &mut buffer,
            &mut len,
        )
        .is_err()
            || buffer.is_null()
        {
            return false;
        }
        let locked = len as usize >= std::mem::size_of::<WTSINFOEXW>() && {
            let info = buffer.0.cast::<WTSINFOEXW>().read_unaligned();
            info.Level == 1
                && info.Data.WTSInfoExLevel1.SessionFlags == WTS_SESSIONSTATE_LOCK as i32
        };
        WTSFreeMemory(buffer.0.cast());
        locked
    }
}

/// Background of the native window and of the empty webview: the theme's page color (`--page` in app.css), so that no
/// frame is white before the page is drawn. Windows only.
#[cfg(any(windows, test))]
fn page_color(dark: bool) -> tauri::utils::config::Color {
    if dark {
        tauri::utils::config::Color(0x0e, 0x0e, 0x12, 0xff)
    } else {
        tauri::utils::config::Color(0xe1, 0xe1, 0xe6, 0xff)
    }
}

#[cfg(windows)]
static DARK: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

#[cfg(windows)]
pub fn background() -> tauri::utils::config::Color {
    page_color(DARK.load(std::sync::atomic::Ordering::Relaxed))
}

#[cfg(windows)]
fn theme_file(app: &AppHandle) -> Option<std::path::PathBuf> {
    Some(app.path().app_config_dir().ok()?.join("window-background"))
}

/// The background the main window is created with: until WebView2 takes a later change over, it can draw white. The
/// settings are only readable by the page, so the theme it last reported is used, or the system's at the first start.
#[cfg(windows)]
pub fn init_background(app: &AppHandle) -> tauri::utils::config::Color {
    let dark = match theme_file(app)
        .and_then(|f| std::fs::read_to_string(f).ok())
        .as_deref()
    {
        Some("dark") => true,
        Some("light") => false,
        _ => system_dark(),
    };
    DARK.store(dark, std::sync::atomic::Ordering::Relaxed);
    page_color(dark)
}

/// The app theme of Windows, which the page sees as prefers-color-scheme. Light if it is not set.
#[cfg(windows)]
fn system_dark() -> bool {
    use windows::Win32::System::Registry::{HKEY_CURRENT_USER, RRF_RT_REG_DWORD, RegGetValueW};
    use windows::core::w;
    let mut light = 1u32;
    let mut size = std::mem::size_of::<u32>() as u32;
    // SAFETY: the buffer is a u32 and `size` its length; only a DWORD is accepted.
    let read = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            w!("Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize"),
            w!("AppsUseLightTheme"),
            RRF_RT_REG_DWORD,
            None,
            Some((&raw mut light).cast()),
            Some(&mut size),
        )
    };
    read.is_ok() && light == 0
}

/// The page reports its theme: at start and whenever it changes.
#[tauri::command]
pub fn set_window_background(window: WebviewWindow, dark: bool) -> crate::types::CmdResult<()> {
    #[cfg(windows)]
    {
        DARK.store(dark, std::sync::atomic::Ordering::Relaxed);
        window
            .set_background_color(Some(background()))
            .map_err(|e| e.to_string())?;
        let name = if dark { "dark" } else { "light" };
        if let Some(file) = theme_file(window.app_handle())
            && std::fs::read_to_string(&file).ok().as_deref() != Some(name)
        {
            if let Some(dir) = file.parent() {
                std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
            }
            std::fs::write(&file, name).map_err(|e| e.to_string())?;
        }
    }
    #[cfg(not(windows))]
    let _ = (window, dark);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};

    struct Fake {
        answers: RefCell<Vec<Answer>>,
        /// State by the number of requests so far; the last one stays.
        states: Vec<State>,
        asked: Cell<usize>,
        resyncs: Cell<usize>,
        locked_waits: Cell<usize>,
    }

    impl Fake {
        fn new(mut answers: Vec<Answer>, states: &[State]) -> Self {
            answers.reverse();
            Fake {
                answers: RefCell::new(answers),
                states: states.to_vec(),
                locked_waits: Cell::new(0),
                asked: Cell::new(0),
                resyncs: Cell::new(0),
            }
        }
    }

    impl Screen for Fake {
        fn state(&self) -> State {
            let state = self.states[self.asked.get().min(self.states.len() - 1)];
            if state == State::SessionLocked && self.locked_waits.get() >= 3 {
                return State::OnScreen;
            }
            state
        }
        fn wait_locked(&self) -> bool {
            self.locked_waits.set(self.locked_waits.get() + 1);
            true
        }
        fn ask(&self, _: Duration) -> Answer {
            self.asked.set(self.asked.get() + 1);
            self.answers.borrow_mut().pop().unwrap_or(Answer::Late)
        }
        fn resync(&self, attempt: usize) {
            self.resyncs.set(self.resyncs.get() + 1);
            assert_eq!(attempt, self.resyncs.get());
        }
    }

    fn run(answers: Vec<Answer>, states: &[State]) -> (Outcome, usize) {
        let fake = Fake::new(answers, states);
        (confirm_frame(&fake), fake.resyncs.get())
    }

    #[test]
    fn a_page_that_renders_is_never_resynced() {
        assert_eq!(
            run(vec![Answer::Painted], &[State::OnScreen]),
            (Outcome::Painted { resyncs: 0 }, 0)
        );
    }

    #[test]
    fn a_blank_page_is_resynced_until_it_renders_and_a_dead_one_is_given_up() {
        let late = vec![Answer::Late, Answer::Late, Answer::Painted];
        assert_eq!(
            run(late, &[State::OnScreen]),
            (Outcome::Painted { resyncs: 2 }, 2)
        );
        assert_eq!(run(vec![], &[State::OnScreen]), (Outcome::NoFrame, 5));
    }

    #[test]
    fn no_resync_while_hidden_replaced_or_asleep() {
        assert_eq!(run(vec![], &[State::Away]), (Outcome::Stopped, 0));
        // Hidden while waiting for the frame
        let hidden = [State::OnScreen, State::Away];
        assert_eq!(run(vec![], &hidden), (Outcome::Stopped, 0));
        assert_eq!(
            run(vec![Answer::Superseded], &[State::OnScreen]),
            (Outcome::Stopped, 0)
        );
        assert_eq!(
            run(vec![Answer::Slept, Answer::Painted], &[State::OnScreen]),
            (Outcome::Painted { resyncs: 0 }, 0)
        );
    }

    #[test]
    fn a_locked_session_is_waited_out_and_then_checked_again() {
        let locked = [State::OnScreen, State::SessionLocked];
        assert_eq!(
            run(vec![Answer::Late, Answer::Painted], &locked),
            (Outcome::Painted { resyncs: 0 }, 0)
        );
    }

    #[test]
    fn only_the_newest_request_of_the_loaded_page_counts() {
        let pages = Pages::default();
        let now = Duration::ZERO;
        assert_eq!(pages.ask("main"), None, "page not loaded yet");
        pages.set_loaded("main", true);
        let first = pages.ask("main").unwrap();
        assert_eq!(pages.wait("main", first, now), Answer::Late);
        let second = pages.ask("main").unwrap();
        assert_eq!(pages.wait("main", first, now), Answer::Superseded);
        pages.painted("main", first);
        assert_eq!(pages.wait("main", second, now), Answer::Late);
        pages.painted("main", second);
        assert_eq!(pages.wait("main", second, now), Answer::Painted);
        assert!(pages.confirmed("main") && !pages.confirmed("tab-1"));
        // A reload starts over and ends a running check.
        pages.set_loaded("main", false);
        assert!(!pages.confirmed("main"));
        assert_eq!(pages.wait("main", second, now), Answer::Superseded);
        pages.painted("main", second);
        assert!(!pages.confirmed("main"));
    }

    #[test]
    fn an_answer_wakes_the_waiting_check() {
        let pages = std::sync::Arc::new(Pages::default());
        pages.set_loaded("main", true);
        let id = pages.ask("main").unwrap();
        let page = pages.clone();
        let answer = std::thread::spawn(move || page.wait("main", id, Duration::from_secs(20)));
        pages.painted("main", id);
        assert_eq!(answer.join().unwrap(), Answer::Painted);
    }

    #[test]
    fn the_first_show_waits_for_the_page_but_not_forever() {
        let pages = std::sync::Arc::new(Pages::default());
        assert!(!pages.wait_loaded("main", Duration::from_millis(20)));
        pages.set_loaded("main", false);
        assert!(!pages.wait_loaded("main", Duration::from_millis(20)));
        let page = pages.clone();
        let shown = std::thread::spawn(move || page.wait_loaded("main", Duration::from_secs(20)));
        pages.set_loaded("main", true);
        assert!(shown.join().unwrap());
    }

    #[test]
    fn a_restore_from_the_taskbar_is_noticed_once() {
        let pages = Pages::default();
        assert!(!pages.restored("main", false));
        assert!(!pages.restored("main", true));
        assert!(pages.restored("main", false));
        assert!(!pages.restored("main", false));
    }

    #[test]
    fn native_background_is_the_page_color_of_the_theme() {
        let css = include_str!("../../src/app.css");
        for (dark, name) in [(true, "zinc-950"), (false, "zinc-150")] {
            let tauri::utils::config::Color(r, g, b, _) = page_color(dark);
            assert!(css.contains(&format!("--color-{name}: #{r:02x}{g:02x}{b:02x};")));
            assert!(css.contains(&format!("--page: var(--color-{name});")));
        }
    }

    #[test]
    fn the_log_names_no_connection() {
        assert_eq!(log_name("main"), "main");
        assert_eq!(log_name("tab-3"), "tab-3");
        assert_eq!(log_name("rdp-mon-example-0"), "monitor");
    }
}
