//! XAXA Zero-Secret Agent Connection Broker.
//!
//! Listens on a per-user private local IPC endpoint (Unix Domain Socket `0600` inside a verified
//! `0700` user-owned directory + peer UID check on Linux/macOS; owner-only DACL Windows Named Pipe
//! with remote clients rejected on Windows) guarded by a fresh 256-bit session bearer token.
//! Only runs while explicitly enabled AND the vault is unlocked; shuts down immediately on vault lock.

pub mod policy;
pub mod pool;
pub mod protocol;
pub mod tools;

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use rand::RngExt;
use serde::Serialize;
use serde_json::{Value, json};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{Semaphore, mpsc, oneshot, watch};
use zeroize::Zeroizing;

use crate::agent_broker::policy::{ApprovalDecision, SessionLease};
use crate::agent_broker::pool::BrokerPool;
use crate::agent_broker::protocol::{
    JsonRpcRequest, JsonRpcResponse, MAX_IPC_FRAME_BYTES, MCP_PROTOCOL_VERSION,
};
use crate::profiles::AiAccessPolicy;
use crate::types::CmdResult;
use crate::vault;

const MAX_ACTIVITY: usize = 60;
const APPROVAL_TIMEOUT: Duration = Duration::from_secs(180);
/// Holds the longest command (8192 bytes) with its folder (4096), so the user always sees all of what will run.
const APPROVAL_DETAIL_CAP: usize = 12_400;
const APPROVAL_DIFF_CAP: usize = 4000;
const MAX_CONCURRENT_STREAM_RPCS: usize = 16;

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BrokerTunnel {
    pub id: String,
    pub profile_id: String,
    pub profile_name: String,
    pub local_host: String,
    pub local_port: u16,
    pub remote_host: String,
    pub remote_port: u16,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BrokerActivityEntry {
    pub id: String,
    pub at: u64,
    pub client: String,
    pub target: String,
    pub tool: String,
    pub summary: String,
    pub ok: bool,
    pub duration_ms: u64,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BrokerApprovalPrompt {
    pub request_id: String,
    pub client: String,
    pub profile_id: String,
    pub profile_name: String,
    /// `user@host:port`: profile names are not unique.
    pub host: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile_color: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub profile_tags: Vec<String>,
    pub tool: String,
    pub detail: String,
    pub risky: bool,
    pub jit: bool,
    #[serde(rename = "readOnly")]
    pub read_only: bool,
    /// `write_file` with full content: whatever the file holds now is replaced.
    pub replaces_file: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail_truncated: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail_total_chars: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diff_truncated: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub diff_before: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub diff_after: Option<String>,
}

pub struct ApprovalRequest<'a> {
    pub client: &'a str,
    pub profile_id: &'a str,
    pub profile_name: &'a str,
    pub host: String,
    pub profile_color: Option<String>,
    pub profile_tags: Vec<String>,
    pub tool: &'a str,
    pub detail: &'a str,
    pub risky: bool,
    pub jit: bool,
    pub read_only: bool,
    pub replaces_file: bool,
    pub diff_before: Option<String>,
    pub diff_after: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BrokerLeaseInfo {
    pub profile_id: String,
    pub profile_name: String,
    pub read_only: bool,
    pub expires_at: u64,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BrokerStatus {
    pub enabled: bool,
    pub running: bool,
    pub default_policy: AiAccessPolicy,
    pub jit_ask: bool,
    pub endpoint: String,
    pub active_conns: usize,
    pub leases: Vec<BrokerLeaseInfo>,
    pub tunnels: Vec<BrokerTunnel>,
    pub recent: Vec<BrokerActivityEntry>,
    /// Requests that wait for the user, the one on screen included.
    pub pending_approvals: usize,
    /// The one on screen, for a page that loaded after it was announced.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending_prompt: Option<BrokerApprovalPrompt>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BrokerMcpConfig {
    pub binary_path: String,
    /// False: the bridge program is not next to the app (an incomplete copy), the commands below cannot work.
    pub binary_found: bool,
    pub endpoint: String,
    pub claude_cli_cmd: String,
    pub generic_json: String,
}

pub struct AgentBroker {
    enabled: AtomicBool,
    running: AtomicBool,
    generation: AtomicU64,
    kill_epoch: watch::Sender<u64>,
    /// Starting and stopping write and remove the same files: one at a time.
    lifecycle: tokio::sync::Mutex<()>,
    default_policy: Mutex<AiAccessPolicy>,
    jit_ask: AtomicBool,
    shutdown_tx: Mutex<Option<watch::Sender<bool>>>,
    token: Mutex<Option<Zeroizing<String>>>,
    active_endpoint: Mutex<Option<String>>,
    pool: BrokerPool,
    leases: Mutex<HashMap<String, SessionLease>>,
    tunnels: Mutex<HashMap<String, BrokerTunnel>>,
    recent: Mutex<VecDeque<BrokerActivityEntry>>,
    history_tx: Mutex<Option<mpsc::Sender<Value>>>,
    approvals: Mutex<HashMap<String, oneshot::Sender<ApprovalDecision>>>,
    approval_turn: tokio::sync::Mutex<()>,
    waiting_approvals: AtomicUsize,
    pending_prompt: Mutex<Option<BrokerApprovalPrompt>>,
}

impl Default for AgentBroker {
    fn default() -> Self {
        Self {
            enabled: AtomicBool::new(false),
            running: AtomicBool::new(false),
            generation: AtomicU64::new(0),
            kill_epoch: watch::Sender::new(0),
            lifecycle: tokio::sync::Mutex::new(()),
            default_policy: Mutex::new(AiAccessPolicy::Off),
            jit_ask: AtomicBool::new(false),
            shutdown_tx: Mutex::new(None),
            token: Mutex::new(None),
            active_endpoint: Mutex::new(None),
            pool: BrokerPool::default(),
            leases: Mutex::new(HashMap::new()),
            tunnels: Mutex::new(HashMap::new()),
            recent: Mutex::new(VecDeque::new()),
            history_tx: Mutex::new(None),
            approvals: Mutex::new(HashMap::new()),
            approval_turn: tokio::sync::Mutex::new(()),
            waiting_approvals: AtomicUsize::new(0),
            pending_prompt: Mutex::new(None),
        }
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn generate_token() -> Zeroizing<String> {
    let mut bytes = [0u8; 32];
    rand::rng().fill(&mut bytes);
    let mut hex = String::with_capacity(64);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{b:02x}");
    }
    Zeroizing::new(hex)
}

fn ensure_private_runtime_dir(dir: &std::path::Path) -> CmdResult<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(dir).map_err(|e| e.to_string())?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let meta = std::fs::symlink_metadata(dir).map_err(|e| e.to_string())?;
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err("err.fs.invalidPath".into());
        }
        let my_uid = unsafe { libc::geteuid() };
        if meta.uid() != my_uid {
            return Err("err.fs.denied".into());
        }
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))
            .map_err(|e| e.to_string())?;
        let verify = std::fs::symlink_metadata(dir).map_err(|e| e.to_string())?;
        if verify.file_type().is_symlink()
            || !verify.is_dir()
            || verify.uid() != my_uid
            || (verify.permissions().mode() & 0o077) != 0
        {
            return Err("err.fs.denied".into());
        }
    }
    Ok(())
}

#[cfg(windows)]
fn generate_windows_pipe_name() -> String {
    let mut bytes = [0u8; 8];
    rand::rng().fill(&mut bytes);
    let mut hex = String::with_capacity(16);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{b:02x}");
    }
    format!(
        r"\\.\pipe\xaxa-terminal-broker-{}-{hex}",
        std::process::id()
    )
}

fn write_private_file(path: &std::path::Path, content: &str) -> CmdResult<()> {
    #[cfg(unix)]
    {
        // Unlink any pre-existing file so `create_new(true)` + `mode(0o600)` always produces 0600 permissions.
        let _ = std::fs::remove_file(path);
    }
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW);
    }
    #[cfg(not(unix))]
    {
        opts.create(true).truncate(true);
    }
    use std::io::Write;
    let mut f = opts.open(path).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
            .map_err(|e| e.to_string())?;
    }
    f.write_all(content.as_bytes()).map_err(|e| e.to_string())?;
    Ok(())
}

fn write_runtime_files(token: &str, endpoint_file: Option<&str>) -> CmdResult<()> {
    let dir = protocol::runtime_dir();
    ensure_private_runtime_dir(&dir)?;
    write_private_file(&protocol::token_path(), token)?;
    if let Some(ep) = endpoint_file {
        write_private_file(&protocol::endpoint_file_path(), ep)?;
    }
    Ok(())
}

fn cleanup_runtime_files() {
    let _ = std::fs::remove_file(protocol::token_path());
    let _ = std::fs::remove_file(protocol::endpoint_file_path());
    #[cfg(unix)]
    {
        let _ = std::fs::remove_file(protocol::socket_endpoint());
    }
}

fn build_approval_prompt(request_id: String, req: &ApprovalRequest<'_>) -> BrokerApprovalPrompt {
    let detail_total = req.detail.chars().count();
    let detail_truncated = detail_total > APPROVAL_DETAIL_CAP;
    let detail: String = if detail_truncated {
        req.detail.chars().take(APPROVAL_DETAIL_CAP).collect()
    } else {
        req.detail.to_owned()
    };

    let mut diff_was_truncated = false;
    let diff_before = req.diff_before.as_ref().map(|s| {
        if s.chars().count() > APPROVAL_DIFF_CAP {
            diff_was_truncated = true;
            s.chars().take(APPROVAL_DIFF_CAP).collect()
        } else {
            s.clone()
        }
    });
    let diff_after = req.diff_after.as_ref().map(|s| {
        if s.chars().count() > APPROVAL_DIFF_CAP {
            diff_was_truncated = true;
            s.chars().take(APPROVAL_DIFF_CAP).collect()
        } else {
            s.clone()
        }
    });

    BrokerApprovalPrompt {
        request_id,
        client: req.client.to_owned(),
        profile_id: req.profile_id.to_owned(),
        profile_name: req.profile_name.to_owned(),
        host: req.host.clone(),
        profile_color: req.profile_color.clone(),
        profile_tags: req.profile_tags.clone(),
        tool: req.tool.to_owned(),
        detail,
        risky: req.risky,
        jit: req.jit,
        read_only: req.read_only,
        replaces_file: req.replaces_file,
        detail_truncated: detail_truncated.then_some(true),
        detail_total_chars: detail_truncated.then_some(detail_total),
        diff_truncated: diff_was_truncated.then_some(true),
        diff_before,
        diff_after,
    }
}

fn sanitize_client_name(raw: &str) -> Option<String> {
    let clean: String = raw.chars().filter(|c| !c.is_control()).take(64).collect();
    (!clean.is_empty()).then_some(clean)
}

fn emit_approval_resolved(app: &AppHandle, request_id: &str) {
    let _ = app.emit(
        "broker-approval-resolved",
        json!({ "requestId": request_id }),
    );
}

/// Counts a request from the moment it queues until it is answered or its future is dropped.
struct WaitingApproval<'a>(&'a AgentBroker);

impl<'a> WaitingApproval<'a> {
    fn new(broker: &'a AgentBroker) -> Self {
        broker.waiting_approvals.fetch_add(1, Ordering::SeqCst);
        Self(broker)
    }
}

impl Drop for WaitingApproval<'_> {
    fn drop(&mut self) {
        self.0.waiting_approvals.fetch_sub(1, Ordering::SeqCst);
    }
}

/// The prompt on screen; also gone when its request is dropped (kill switch, vault lock, agent gone).
struct ShownPrompt<'a, R: FnOnce(&str)> {
    broker: &'a AgentBroker,
    request_id: &'a str,
    on_gone: Option<R>,
}

impl<R: FnOnce(&str)> Drop for ShownPrompt<'_, R> {
    fn drop(&mut self) {
        self.broker
            .approvals
            .lock()
            .unwrap()
            .remove(self.request_id);
        self.broker.pending_prompt.lock().unwrap().take();
        if let Some(on_gone) = self.on_gone.take() {
            on_gone(self.request_id);
        }
    }
}

impl AgentBroker {
    pub fn pool(&self) -> &BrokerPool {
        &self.pool
    }

    pub(crate) fn kill_epoch(&self) -> u64 {
        *self.kill_epoch.borrow()
    }

    fn bump_kill_epoch(&self) {
        self.kill_epoch.send_modify(|e| *e += 1);
    }

    /// Completes once the kill switch or a vault lock came after `epoch` was read.
    pub(crate) async fn killed(&self, epoch: u64) {
        // The sender lives in `self`, so waiting cannot fail
        let _ = self.kill_epoch.subscribe().wait_for(|e| *e != epoch).await;
    }

    pub(crate) fn active_lease_profiles(&self) -> HashSet<String> {
        let mut map = self.leases.lock().unwrap();
        let now = Instant::now();
        map.retain(|_, v| v.expires_at > now);
        map.keys().cloned().collect()
    }

    pub fn default_policy(&self) -> AiAccessPolicy {
        *self.default_policy.lock().unwrap()
    }

    pub fn jit_ask(&self) -> bool {
        self.jit_ask.load(Ordering::Relaxed)
    }

    pub fn effective_policy(&self, override_policy: Option<AiAccessPolicy>) -> AiAccessPolicy {
        override_policy.unwrap_or_else(|| self.default_policy())
    }

    pub fn set_policy(&self, default_policy: AiAccessPolicy, jit_ask: bool) {
        // Never allow global default to be unrestricted `Session`; Session stays explicit per-profile.
        let safe_default = match default_policy {
            AiAccessPolicy::Session => AiAccessPolicy::ReadOnly,
            other => other,
        };
        *self.default_policy.lock().unwrap() = safe_default;
        self.jit_ask.store(jit_ask, Ordering::Relaxed);
    }

    /// Whether an earlier approval covers this operation. One given for a read covers only reads.
    pub fn has_active_lease(&self, profile_id: &str, read_only_op: bool) -> bool {
        let mut map = self.leases.lock().unwrap();
        let now = Instant::now();
        map.retain(|_, v| v.expires_at > now);
        map.get(profile_id)
            .is_some_and(|l| read_only_op || !l.read_only)
    }

    pub fn register_tunnel(&self, t: BrokerTunnel) {
        self.tunnels.lock().unwrap().insert(t.id.clone(), t);
    }

    pub fn unregister_tunnel(&self, app: Option<&AppHandle>, id: &str) {
        if self.tunnels.lock().unwrap().remove(id).is_some()
            && let Some(a) = app
        {
            let _ = a.emit("broker-status-changed", ());
        }
    }

    pub fn list_tunnels(&self) -> Vec<BrokerTunnel> {
        self.tunnels.lock().unwrap().values().cloned().collect()
    }

    pub async fn close_tunnel(&self, app: &AppHandle, id: &str) -> CmdResult<()> {
        if self.tunnels.lock().unwrap().remove(id).is_none() {
            return Err("err.broker.tunnelNotFound".into());
        }
        let res = crate::forward::stop_for_broker(
            &app.state::<crate::forward::ForwardState>(),
            id.to_owned(),
        )
        .await;
        let _ = app.emit("broker-status-changed", ());
        res
    }

    fn ensure_history_flusher(&self) -> mpsc::Sender<Value> {
        let mut guard = self.history_tx.lock().unwrap();
        if let Some(tx) = guard.as_ref()
            && !tx.is_closed()
        {
            return tx.clone();
        }
        let (tx, mut rx) = mpsc::channel::<Value>(128);
        *guard = Some(tx.clone());
        tauri::async_runtime::spawn(async move {
            const FLUSH_INTERVAL: Duration = Duration::from_millis(1500);
            const FLUSH_BATCH: usize = 16;
            let mut batch: Vec<Value> = Vec::with_capacity(FLUSH_BATCH);
            loop {
                if batch.is_empty() {
                    match rx.recv().await {
                        Some(ev) => batch.push(ev),
                        None => break,
                    }
                }
                let deadline = tokio::time::Instant::now() + FLUSH_INTERVAL;
                while batch.len() < FLUSH_BATCH {
                    match tokio::time::timeout_at(deadline, rx.recv()).await {
                        Ok(Some(ev)) => batch.push(ev),
                        Ok(None) => {
                            if !batch.is_empty() && vault::is_unlocked() {
                                let to_write = std::mem::take(&mut batch);
                                let _ = vault::history_append(to_write).await;
                            }
                            return;
                        }
                        Err(_) => break,
                    }
                }
                if !batch.is_empty() && vault::is_unlocked() {
                    let to_write = std::mem::take(&mut batch);
                    let _ = vault::history_append(to_write).await;
                } else {
                    batch.clear();
                }
            }
        });
        tx
    }

    #[allow(clippy::too_many_arguments)]
    pub fn record_activity(
        &self,
        app: &AppHandle,
        client: &str,
        target: &str,
        tool: &str,
        summary: &str,
        ok: bool,
        duration_ms: u64,
    ) {
        let entry = BrokerActivityEntry {
            id: uuid::Uuid::new_v4().to_string(),
            at: now_ms(),
            client: client.to_owned(),
            target: target.to_owned(),
            tool: tool.to_owned(),
            summary: summary.to_owned(),
            ok,
            duration_ms,
        };
        {
            let mut q = self.recent.lock().unwrap();
            q.push_front(entry.clone());
            while q.len() > MAX_ACTIVITY {
                q.pop_back();
            }
        }
        let _ = app.emit("broker-activity", &entry);
        // Best-effort coalesced audit entry in XAXA's encrypted `history.xaxa` (`valid_history_event` requires `"type"`)
        let hist_event = json!({
            "id": entry.id,
            "at": entry.at,
            "type": "agent-broker",
            "source": "agent",
            "label": format!("{} · {} ({})", entry.client, entry.tool, entry.target),
            "detail": entry.summary,
            "ok": entry.ok,
        });
        let _ = self.ensure_history_flusher().try_send(hist_event);
    }

    /// Prompts the user in the XAXA UI for one-time or leased approval (serialized one prompt at a time).
    pub async fn request_approval(
        &self,
        app: &AppHandle,
        req: ApprovalRequest<'_>,
    ) -> CmdResult<()> {
        let app_for_prompt = app.clone();
        let app_for_resolved = app.clone();
        let app_for_ro = app.clone();
        self.request_approval_inner(
            req,
            vault::is_unlocked,
            move |prompt| {
                let _ = app_for_prompt.emit("broker-approval-request", prompt);
                // Flash taskbar / dock icon when XAXA is in the background so approval prompts aren't missed.
                if let Some(win) = app_for_prompt.get_webview_window("main")
                    && !win.is_focused().unwrap_or(true)
                {
                    let _ =
                        win.request_user_attention(Some(tauri::UserAttentionType::Informational));
                }
            },
            move |request_id| emit_approval_resolved(&app_for_resolved, request_id),
            move |pid| {
                let app_ro = app_for_ro.clone();
                async move {
                    let updated = tokio::task::spawn_blocking(move || {
                        vault::update(|d| {
                            if let Some(p) = d.profiles.iter_mut().find(|p| p.id == pid) {
                                p.ai_access = Some(AiAccessPolicy::ReadOnly);
                            }
                            Ok(())
                        })
                    })
                    .await;
                    if matches!(updated, Ok(Ok(()))) {
                        let _ = app_ro.emit("vault-synced", ());
                    }
                    let _ = app_ro.emit("broker-status-changed", ());
                }
            },
            || {
                let _ = app.emit("broker-status-changed", ());
            },
        )
        .await
    }

    async fn request_approval_inner<U, P, R, Ro, RoFut>(
        &self,
        req: ApprovalRequest<'_>,
        is_unlocked: U,
        on_prompt: P,
        on_resolved: R,
        on_allow_read_only: Ro,
        on_status_changed: impl Fn(),
    ) -> CmdResult<()>
    where
        U: Fn() -> bool,
        P: FnOnce(&BrokerApprovalPrompt),
        R: FnOnce(&str),
        Ro: FnOnce(String) -> RoFut,
        RoFut: std::future::Future<Output = ()>,
    {
        let start_kill = self.kill_epoch();
        let _waiting = WaitingApproval::new(self);
        on_status_changed();
        let _turn = self.approval_turn.lock().await;
        if self.kill_epoch() != start_kill || !self.running.load(Ordering::SeqCst) || !is_unlocked()
        {
            return Err("err.broker.denied".into());
        }
        // Re-check lease after acquiring turn (an earlier queued prompt may have granted a 15m lease).
        if !req.risky && self.has_active_lease(req.profile_id, req.read_only) {
            return Ok(());
        }
        let request_id = uuid::Uuid::new_v4().to_string();
        let (tx, rx) = oneshot::channel();
        self.approvals
            .lock()
            .unwrap()
            .insert(request_id.clone(), tx);

        let prompt = build_approval_prompt(request_id.clone(), &req);
        *self.pending_prompt.lock().unwrap() = Some(prompt.clone());
        let shown = ShownPrompt {
            broker: self,
            request_id: &request_id,
            on_gone: Some(on_resolved),
        };
        on_prompt(&prompt);

        let answer = tokio::time::timeout(APPROVAL_TIMEOUT, rx).await;
        drop(shown);

        let Ok(answer) = answer else {
            return Err("err.broker.approvalTimeout".into());
        };
        let decision = answer.unwrap_or(ApprovalDecision::Deny);
        if decision == ApprovalDecision::Deny || self.kill_epoch() != start_kill || !is_unlocked() {
            return Err("err.broker.denied".into());
        }
        if decision == ApprovalDecision::AllowReadOnly {
            on_allow_read_only(req.profile_id.to_owned()).await;
            // Never allow `AllowReadOnly` to execute a mutating/write/tunnel/risky call.
            if !req.read_only || req.risky {
                return Err("err.broker.denied".into());
            }
        } else if !req.risky
            && let Some(dur) = decision.lease_duration()
        {
            // Never narrow a lease that already covers changes
            let read_only = req.read_only && !self.has_active_lease(req.profile_id, false);
            let lease = SessionLease {
                profile_id: req.profile_id.to_owned(),
                profile_name: req.profile_name.to_owned(),
                read_only,
                expires_at: Instant::now() + dur,
                expires_at_ms: now_ms() + dur.as_millis() as u64,
            };
            self.leases
                .lock()
                .unwrap()
                .insert(req.profile_id.to_owned(), lease);
            on_status_changed();
        }
        Ok(())
    }

    fn resolve_approval_raw(&self, request_id: &str, decision: ApprovalDecision) -> bool {
        if let Some(tx) = self.approvals.lock().unwrap().remove(request_id) {
            let _ = tx.send(decision);
            return true;
        }
        false
    }

    pub fn resolve_approval(
        &self,
        app: &AppHandle,
        request_id: &str,
        decision: ApprovalDecision,
    ) -> bool {
        if self.resolve_approval_raw(request_id, decision) {
            emit_approval_resolved(app, request_id);
            return true;
        }
        false
    }

    pub fn verify_token(&self, candidate: &str) -> bool {
        let guard = self.token.lock().unwrap();
        let Some(expected) = guard.as_ref() else {
            return false;
        };
        let a = expected.as_bytes();
        let b = candidate.as_bytes();
        if a.len() != b.len() {
            return false;
        }
        // Constant-time equality comparison
        let mut diff = 0u8;
        for (x, y) in a.iter().zip(b.iter()) {
            diff |= x ^ y;
        }
        diff == 0
    }

    pub async fn start_async(&self, app: &AppHandle) -> CmdResult<()> {
        let _lifecycle = self.lifecycle.lock().await;
        if !vault::is_unlocked() {
            return Err("err.vault.locked".into());
        }
        self.enabled.store(true, Ordering::SeqCst);
        if self.running.swap(true, Ordering::SeqCst) {
            return Ok(());
        }
        let epoch = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
        let tok = generate_token();
        let tok_for_disk = tok.clone();

        #[cfg(windows)]
        let (endpoint, endpoint_for_disk) = {
            let pipe = generate_windows_pipe_name();
            (pipe.clone(), Some(pipe))
        };
        #[cfg(not(windows))]
        let (endpoint, endpoint_for_disk): (String, Option<String>) =
            (protocol::socket_endpoint(), None);

        let app_for_copy = app.clone();
        let wrote = tokio::task::spawn_blocking(move || {
            // Agents set up earlier run the AppImage's copy: after an update it must be the new one
            let _ = mcp_binary_path(&app_for_copy);
            write_runtime_files(&tok_for_disk, endpoint_for_disk.as_deref())
        })
        .await
        .map_err(|e| e.to_string())?;
        if let Err(e) = wrote {
            if self.generation.load(Ordering::SeqCst) == epoch {
                self.running.store(false, Ordering::SeqCst);
            }
            let _ = app.emit("broker-status-changed", ());
            return Err(e);
        }
        // Re-check vault lock, enabled flag, and generation in case `stop()` or `on_vault_locked()`
        // raced with `write_runtime_files`.
        if !vault::is_unlocked()
            || !self.enabled.load(Ordering::SeqCst)
            || self.generation.load(Ordering::SeqCst) != epoch
        {
            if self.generation.load(Ordering::SeqCst) == epoch {
                self.running.store(false, Ordering::SeqCst);
            }
            if !self.running.load(Ordering::SeqCst) {
                let _ = tokio::task::spawn_blocking(cleanup_runtime_files).await;
            }
            let _ = app.emit("broker-status-changed", ());
            return Err(if !vault::is_unlocked() {
                "err.vault.locked"
            } else {
                "err.broker.denied"
            }
            .into());
        }

        let (tx, rx) = watch::channel(false);
        if let Some(prev) = self.shutdown_tx.lock().unwrap().replace(tx) {
            let _ = prev.send(true);
        }
        *self.token.lock().unwrap() = Some(tok);
        *self.active_endpoint.lock().unwrap() = Some(endpoint.clone());
        // A vault lock does not wait for `lifecycle`: one that came before the lines above has nothing left to undo them
        if !vault::is_unlocked() || self.generation.load(Ordering::SeqCst) != epoch {
            self.teardown_state(Some(app));
            let _ = tokio::task::spawn_blocking(cleanup_runtime_files).await;
            return Err("err.vault.locked".into());
        }

        let app_clone = app.clone();
        tauri::async_runtime::spawn(async move {
            run_listener(app_clone, epoch, endpoint, rx).await;
        });
        let _ = app.emit("broker-status-changed", ());
        Ok(())
    }

    pub fn stop(&self, app: Option<&AppHandle>) {
        self.enabled.store(false, Ordering::SeqCst);
        self.teardown(app);
    }

    pub async fn stop_async(&self, app: &AppHandle) {
        let _lifecycle = self.lifecycle.lock().await;
        self.enabled.store(false, Ordering::SeqCst);
        self.teardown_state(Some(app));
        let _ = tokio::task::spawn_blocking(cleanup_runtime_files).await;
    }

    /// Called immediately by `vault::locked()` — revokes tokens, leases, tunnels, pooled SSH conns,
    /// active IPC streams, pending approvals, and socket/token files.
    pub fn on_vault_locked(&self, app: &AppHandle) {
        self.teardown(Some(app));
    }

    /// Kill switch: drops all active broker connections, leases, pending approvals, and tunnels.
    pub fn kill_all(&self, app: &AppHandle) {
        self.bump_kill_epoch();
        self.pending_prompt.lock().unwrap().take();
        self.leases.lock().unwrap().clear();
        let drained: Vec<(String, oneshot::Sender<ApprovalDecision>)> =
            self.approvals.lock().unwrap().drain().collect();
        for (id, tx) in drained {
            let _ = tx.send(ApprovalDecision::Deny);
            emit_approval_resolved(app, &id);
        }
        let tunnel_ids: Vec<String> = self
            .tunnels
            .lock()
            .unwrap()
            .drain()
            .map(|(k, _)| k)
            .collect();
        if !tunnel_ids.is_empty() {
            let app_c = app.clone();
            tauri::async_runtime::spawn(async move {
                tools::close_all_tunnels(&app_c, tunnel_ids).await;
            });
        }
        self.pool.drain_all(app);
        let _ = app.emit("broker-status-changed", ());
    }

    fn teardown_state(&self, app: Option<&AppHandle>) {
        self.running.store(false, Ordering::SeqCst);
        self.generation.fetch_add(1, Ordering::SeqCst);
        self.bump_kill_epoch();
        if let Some(tx) = self.shutdown_tx.lock().unwrap().take() {
            let _ = tx.send(true);
        }
        *self.token.lock().unwrap() = None;
        *self.active_endpoint.lock().unwrap() = None;
        // Close the coalesced history channel so the flusher exits cleanly.
        self.history_tx.lock().unwrap().take();
        self.recent.lock().unwrap().clear();
        self.leases.lock().unwrap().clear();
        let drained: Vec<(String, oneshot::Sender<ApprovalDecision>)> =
            self.approvals.lock().unwrap().drain().collect();
        for (id, tx) in drained {
            let _ = tx.send(ApprovalDecision::Deny);
            if let Some(a) = app {
                emit_approval_resolved(a, &id);
            }
        }
        if let Some(a) = app {
            self.kill_all(a);
        }
    }

    fn teardown(&self, app: Option<&AppHandle>) {
        self.teardown_state(app);
        cleanup_runtime_files();
    }

    async fn on_listener_bind_failed(&self, app: &AppHandle, epoch: u64) {
        if self.generation.load(Ordering::SeqCst) == epoch {
            self.running.store(false, Ordering::SeqCst);
            if let Some(tx) = self.shutdown_tx.lock().unwrap().take() {
                let _ = tx.send(true);
            }
            *self.token.lock().unwrap() = None;
            *self.active_endpoint.lock().unwrap() = None;
            let _ = tokio::task::spawn_blocking(cleanup_runtime_files).await;
            let _ = app.emit("broker-status-changed", ());
        }
    }

    pub fn status(&self) -> BrokerStatus {
        let now = Instant::now();
        let leases: Vec<BrokerLeaseInfo> = {
            let mut map = self.leases.lock().unwrap();
            map.retain(|_, v| v.expires_at > now);
            map.values()
                .map(|l| BrokerLeaseInfo {
                    profile_id: l.profile_id.clone(),
                    profile_name: l.profile_name.clone(),
                    read_only: l.read_only,
                    expires_at: l.expires_at_ms,
                })
                .collect()
        };
        let endpoint = self
            .active_endpoint
            .lock()
            .unwrap()
            .clone()
            .unwrap_or_else(protocol::socket_endpoint);
        BrokerStatus {
            enabled: self.enabled.load(Ordering::Relaxed),
            running: self.running.load(Ordering::Relaxed),
            default_policy: self.default_policy(),
            jit_ask: self.jit_ask(),
            endpoint,
            active_conns: self.pool.active_count(),
            leases,
            tunnels: self.list_tunnels(),
            recent: self.recent.lock().unwrap().iter().cloned().collect(),
            pending_approvals: self.waiting_approvals.load(Ordering::SeqCst),
            pending_prompt: self.pending_prompt.lock().unwrap().clone(),
        }
    }
}

async fn wait_shutdown(rx: &mut watch::Receiver<bool>) {
    if *rx.borrow() {
        return;
    }
    loop {
        if rx.changed().await.is_err() || *rx.borrow() {
            return;
        }
    }
}

#[cfg(unix)]
async fn run_listener(
    app: AppHandle,
    epoch: u64,
    path: String,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    use tokio::net::UnixListener;

    let dir = protocol::runtime_dir();
    let path_prep = path.clone();
    let prep = tokio::task::spawn_blocking(move || {
        ensure_private_runtime_dir(&dir)?;
        let _ = std::fs::remove_file(&path_prep);
        Ok::<(), String>(())
    })
    .await;
    match prep {
        Ok(Ok(())) => {}
        Ok(Err(e)) => {
            eprintln!("xaxa agent_broker runtime dir error: {e}");
            app.state::<AgentBroker>()
                .on_listener_bind_failed(&app, epoch)
                .await;
            return;
        }
        Err(e) => {
            eprintln!("xaxa agent_broker runtime dir task failed: {e}");
            app.state::<AgentBroker>()
                .on_listener_bind_failed(&app, epoch)
                .await;
            return;
        }
    }

    let listener = match UnixListener::bind(&path) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("xaxa agent_broker bind failed: {e}");
            app.state::<AgentBroker>()
                .on_listener_bind_failed(&app, epoch)
                .await;
            return;
        }
    };
    let path_chmod = path.clone();
    let _ = tokio::task::spawn_blocking(move || {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path_chmod, std::fs::Permissions::from_mode(0o600));
    })
    .await;

    let mut sweep_interval = tokio::time::interval(Duration::from_secs(60));
    sweep_interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    sweep_interval.tick().await;

    loop {
        tokio::select! {
            biased;
            _ = wait_shutdown(&mut shutdown_rx) => break,
            _ = sweep_interval.tick() => {
                let reaped = app.state::<AgentBroker>().pool().sweep_expired(&app).await;
                if reaped > 0 {
                    let _ = app.emit("broker-status-changed", ());
                }
            }
            accept = listener.accept() => {
                match accept {
                    Ok((stream, _)) => {
                        // Verify connecting peer UID matches current OS user
                        if !peer_uid_matches(&stream) {
                            continue;
                        }
                        let app_c = app.clone();
                        let rx_c = shutdown_rx.clone();
                        tokio::spawn(async move {
                            handle_stream(app_c, stream, rx_c).await;
                        });
                    }
                    // Out of file descriptors, for example: it passes, and a closed listener would look like a running one
                    Err(_) => tokio::time::sleep(Duration::from_millis(250)).await,
                }
            }
        }
    }
    // Only unlink the socket if no newer generation replaced it.
    if app.state::<AgentBroker>().generation.load(Ordering::SeqCst) == epoch {
        let _ = tokio::task::spawn_blocking(move || {
            let _ = std::fs::remove_file(&path);
        })
        .await;
    }
}

#[cfg(unix)]
fn peer_uid_matches(stream: &tokio::net::UnixStream) -> bool {
    stream
        .peer_cred()
        .map(|c| c.uid() == unsafe { libc::geteuid() })
        .unwrap_or(false)
}

#[cfg(windows)]
struct OwnedSecurityDescriptor(windows::Win32::Security::PSECURITY_DESCRIPTOR);

// SAFETY: it owns a plain memory block that nothing changes after it is made; LocalFree works from any thread.
#[cfg(windows)]
unsafe impl Send for OwnedSecurityDescriptor {}
// SAFETY: as above; shared use only reads the pointer.
#[cfg(windows)]
unsafe impl Sync for OwnedSecurityDescriptor {}

#[cfg(windows)]
impl Drop for OwnedSecurityDescriptor {
    fn drop(&mut self) {
        if !self.0.0.is_null() {
            // SAFETY: Allocated by ConvertStringSecurityDescriptorToSecurityDescriptorW and freed via LocalFree.
            unsafe {
                let _ = windows::Win32::Foundation::LocalFree(Some(
                    windows::Win32::Foundation::HLOCAL(self.0.0),
                ));
            }
        }
    }
}

/// Builds an owner-only Windows Security Descriptor (`D:P(A;;GA;;;<CURRENT_USER_SID>)`) for the broker named pipe.
#[cfg(windows)]
fn build_owner_only_sd() -> std::io::Result<OwnedSecurityDescriptor> {
    use windows::Win32::Foundation::{CloseHandle, HANDLE, HLOCAL, LocalFree};
    use windows::Win32::Security::Authorization::{
        ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
        SDDL_REVISION_1,
    };
    use windows::Win32::Security::{
        GetTokenInformation, PSECURITY_DESCRIPTOR, TOKEN_QUERY, TOKEN_USER, TokenUser,
    };
    use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
    use windows::core::{PCWSTR, PWSTR};

    let mut token = HANDLE::default();
    // SAFETY: GetCurrentProcess returns a pseudo-handle; OpenProcessToken writes a valid token handle on success.
    unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) }
        .map_err(|e| std::io::Error::other(e.to_string()))?;

    struct TokenGuard(HANDLE);
    impl Drop for TokenGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }
    let _guard = TokenGuard(token);

    let mut needed = 0u32;
    let _ = unsafe { GetTokenInformation(token, TokenUser, None, 0, &mut needed) };
    if needed == 0 {
        return Err(std::io::Error::other("GetTokenInformation size failed"));
    }
    let mut buf = vec![0u8; needed as usize];
    unsafe {
        GetTokenInformation(
            token,
            TokenUser,
            Some(buf.as_mut_ptr().cast()),
            needed,
            &mut needed,
        )
    }
    .map_err(|e| std::io::Error::other(e.to_string()))?;

    let user = unsafe { &*(buf.as_ptr() as *const TOKEN_USER) };
    let mut sid_ptr = PWSTR::null();
    unsafe { ConvertSidToStringSidW(user.User.Sid, &mut sid_ptr) }
        .map_err(|e| std::io::Error::other(e.to_string()))?;
    let sid_str = unsafe { sid_ptr.to_string() }.map_err(|e| std::io::Error::other(e.to_string()));
    unsafe {
        let _ = LocalFree(Some(HLOCAL(sid_ptr.0.cast())));
    }
    let sid_str = sid_str?;

    let sddl: Vec<u16> = format!("D:P(A;;GA;;;{sid_str})\0").encode_utf16().collect();
    let mut sd = PSECURITY_DESCRIPTOR::default();
    unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            PCWSTR(sddl.as_ptr()),
            SDDL_REVISION_1,
            &mut sd,
            None,
        )
    }
    .map_err(|e| std::io::Error::other(e.to_string()))?;
    Ok(OwnedSecurityDescriptor(sd))
}

#[cfg(windows)]
async fn run_listener(
    app: AppHandle,
    epoch: u64,
    pipe_name: String,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    use tokio::net::windows::named_pipe::ServerOptions;
    use windows::Win32::Security::SECURITY_ATTRIBUTES;

    let sd = match build_owner_only_sd() {
        Ok(sd) => sd,
        Err(e) => {
            eprintln!("xaxa agent_broker security descriptor failed: {e}");
            app.state::<AgentBroker>()
                .on_listener_bind_failed(&app, epoch)
                .await;
            return;
        }
    };

    let mut sweep_interval = tokio::time::interval(Duration::from_secs(60));
    sweep_interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    sweep_interval.tick().await;

    let mut first = true;
    'outer: loop {
        let mut opts = ServerOptions::new();
        opts.first_pipe_instance(first).reject_remote_clients(true);
        first = false;
        // In a block of its own: the raw pointers must not live across an await
        let created = {
            let mut sa = SECURITY_ATTRIBUTES {
                nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
                lpSecurityDescriptor: sd.0.0,
                bInheritHandle: false.into(),
            };
            // SAFETY: `sa` and `sd` remain valid for the duration of `create_with_security_attributes_raw`.
            unsafe {
                opts.create_with_security_attributes_raw(
                    &pipe_name,
                    (&mut sa as *mut SECURITY_ATTRIBUTES).cast(),
                )
            }
        };
        let server = match created {
            Ok(s) => s,
            Err(e) => {
                eprintln!("xaxa agent_broker pipe failed: {e}");
                app.state::<AgentBroker>()
                    .on_listener_bind_failed(&app, epoch)
                    .await;
                return;
            }
        };
        let connected = loop {
            tokio::select! {
                biased;
                _ = wait_shutdown(&mut shutdown_rx) => break 'outer,
                _ = sweep_interval.tick() => {
                    let reaped = app.state::<AgentBroker>().pool().sweep_expired(&app).await;
                    if reaped > 0 {
                        let _ = app.emit("broker-status-changed", ());
                    }
                }
                res = server.connect() => break res.is_ok(),
            }
        };
        if connected {
            let app_c = app.clone();
            let rx_c = shutdown_rx.clone();
            tokio::spawn(async move {
                handle_stream(app_c, server, rx_c).await;
            });
        }
    }
}

async fn handle_stream<S>(app: AppHandle, stream: S, shutdown_rx: watch::Receiver<bool>)
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    let app_verify = app.clone();
    let app_rpc = app.clone();
    handle_stream_with(
        stream,
        shutdown_rx,
        move |tok| app_verify.state::<AgentBroker>().verify_token(tok),
        move |client_name, id, method, params| {
            let app_c = app_rpc.clone();
            async move { handle_rpc(&app_c, &client_name, id, &method, &params).await }
        },
    )
    .await;
}

async fn handle_stream_with<S, V, H, Fut>(
    stream: S,
    mut shutdown_rx: watch::Receiver<bool>,
    verify_token: V,
    dispatch_rpc: H,
) where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
    V: Fn(&str) -> bool,
    H: Fn(String, Value, String, Value) -> Fut + Send + Sync + 'static,
    Fut: std::future::Future<Output = JsonRpcResponse> + Send + 'static,
{
    let (read_half, mut write_half) = tokio::io::split(stream);
    let mut reader = BufReader::new(read_half);
    let mut line = String::new();
    let mut client_name = "agent".to_owned();

    // First non-empty frame must authenticate with the session bearer token from `broker.token`.
    loop {
        if *shutdown_rx.borrow() {
            return;
        }
        line.clear();
        // Cap bytes read BEFORE allocating so a hostile peer sending bytes without `\n` cannot OOM the broker.
        let read_res = {
            let mut limited = (&mut reader).take((MAX_IPC_FRAME_BYTES + 1) as u64);
            tokio::select! {
                biased;
                _ = wait_shutdown(&mut shutdown_rx) => return,
                r = limited.read_line(&mut line) => r,
            }
        };
        let Ok(n) = read_res else {
            return;
        };
        if n == 0 || line.len() > MAX_IPC_FRAME_BYTES {
            return;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(trimmed) else {
            return;
        };
        let tok = v.get("auth").and_then(Value::as_str).unwrap_or("");
        if !verify_token(tok) {
            let _ = write_half
                .write_all(b"{\"ok\":false,\"error\":\"unauthorized\"}\n")
                .await;
            return;
        }
        if let Some(clean) = v
            .get("client")
            .and_then(Value::as_str)
            .and_then(sanitize_client_name)
        {
            client_name = clean;
        }
        if write_half.write_all(b"{\"ok\":true}\n").await.is_err()
            || write_half.flush().await.is_err()
        {
            return;
        }
        break;
    }

    // Dedicated writer task + bounded concurrency semaphore eliminate head-of-line blocking on slow RPCs.
    let (reply_tx, mut reply_rx) = mpsc::channel::<String>(32);
    let mut writer_shutdown = shutdown_rx.clone();
    let writer_task = tokio::spawn(async move {
        loop {
            tokio::select! {
                biased;
                _ = wait_shutdown(&mut writer_shutdown) => break,
                maybe = reply_rx.recv() => {
                    let Some(frame) = maybe else { break; };
                    if write_half.write_all(frame.as_bytes()).await.is_err() {
                        break;
                    }
                    if write_half.flush().await.is_err() {
                        break;
                    }
                }
            }
        }
    });

    let sem = Arc::new(Semaphore::new(MAX_CONCURRENT_STREAM_RPCS));
    let dispatch_rpc = Arc::new(dispatch_rpc);
    // Dropped with the connection: nobody is left to read the answers, so a waiting approval must not run later
    let mut calls = tokio::task::JoinSet::new();

    loop {
        if *shutdown_rx.borrow() {
            break;
        }
        line.clear();
        let read_res = {
            let mut limited = (&mut reader).take((MAX_IPC_FRAME_BYTES + 1) as u64);
            tokio::select! {
                biased;
                _ = wait_shutdown(&mut shutdown_rx) => break,
                r = limited.read_line(&mut line) => r,
            }
        };
        let Ok(n) = read_res else {
            break;
        };
        if n == 0 || line.len() > MAX_IPC_FRAME_BYTES {
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        let req: JsonRpcRequest = match serde_json::from_str(trimmed) {
            Ok(r) => r,
            Err(e) => {
                let resp = JsonRpcResponse::err(Value::Null, -32700, format!("Parse error: {e}"));
                let mut s = serde_json::to_string(&resp).unwrap_or_default();
                s.push('\n');
                if reply_tx.send(s).await.is_err() {
                    break;
                }
                continue;
            }
        };

        // Update client name synchronously on `initialize` so any immediately pipelined calls see it.
        if req.method == "initialize"
            && let Some(clean) = req
                .params
                .get("clientInfo")
                .and_then(|c| c.get("name"))
                .and_then(Value::as_str)
                .and_then(sanitize_client_name)
        {
            client_name = clean;
        }

        // JSON-RPC notifications have no `id` field and expect no response.
        let Some(id) = req.id.clone() else {
            continue;
        };

        if req.jsonrpc != "2.0" {
            let resp = JsonRpcResponse::err(id, -32600, "Invalid Request: jsonrpc must be \"2.0\"");
            let mut s = serde_json::to_string(&resp).unwrap_or_default();
            s.push('\n');
            if reply_tx.send(s).await.is_err() {
                break;
            }
            continue;
        }

        let permit = tokio::select! {
            biased;
            _ = wait_shutdown(&mut shutdown_rx) => break,
            p = sem.clone().acquire_owned() => match p {
                Ok(p) => p,
                Err(_) => break,
            },
        };

        let dispatch_c = dispatch_rpc.clone();
        let client_c = client_name.clone();
        let tx_c = reply_tx.clone();
        let mut rx_c = shutdown_rx.clone();
        let method = req.method;
        let params = req.params;
        while calls.try_join_next().is_some() {}
        calls.spawn(async move {
            let _permit = permit;
            let resp = tokio::select! {
                biased;
                _ = wait_shutdown(&mut rx_c) => return,
                r = dispatch_c(client_c, id, method, params) => r,
            };
            let mut s = serde_json::to_string(&resp).unwrap_or_default();
            s.push('\n');
            let _ = tx_c.send(s).await;
        });
    }

    calls.shutdown().await;
    drop(reply_tx);
    if *shutdown_rx.borrow() {
        writer_task.abort();
    } else {
        let _ = writer_task.await;
    }
}

fn handle_builtin_rpc(id: Value, method: &str) -> Option<JsonRpcResponse> {
    match method {
        "initialize" => Some(JsonRpcResponse::ok(
            id,
            json!({
                "protocolVersion": MCP_PROTOCOL_VERSION,
                "capabilities": { "tools": {} },
                "serverInfo": {
                    "name": "xaxa-terminal",
                    "version": env!("CARGO_PKG_VERSION"),
                }
            }),
        )),
        "ping" => Some(JsonRpcResponse::ok(id, json!({}))),
        _ => None,
    }
}

async fn handle_rpc(
    app: &AppHandle,
    client_name: &str,
    id: Value,
    method: &str,
    params: &Value,
) -> JsonRpcResponse {
    if let Some(resp) = handle_builtin_rpc(id.clone(), method) {
        return resp;
    }
    let broker = app.state::<AgentBroker>();
    match method {
        "tools/list" => {
            if !vault::is_unlocked() {
                return JsonRpcResponse::err(id, -32001, "XAXA Terminal vault is locked");
            }
            JsonRpcResponse::ok(id, protocol::mcp_tools_list())
        }
        "tools/call" => {
            let tool_name = params.get("name").and_then(Value::as_str).unwrap_or("");
            let args = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            match tools::dispatch_tool(app, &broker, client_name, tool_name, &args).await {
                Ok(data) => JsonRpcResponse::ok(
                    id,
                    json!({
                        "content": [{ "type": "text", "text": serde_json::to_string(&data).unwrap_or_default() }],
                        "structuredContent": data,
                        "isError": false,
                    }),
                ),
                Err(err) => JsonRpcResponse::ok(
                    id,
                    json!({
                        "content": [{ "type": "text", "text": english_error(&err) }],
                        "isError": true,
                    }),
                ),
            }
        }
        _ => JsonRpcResponse::err(id, -32601, format!("Method not found: {method}")),
    }
}

/// Turns `err.key|{"name":"value"}` into the English text of the UI: an agent has no dictionary.
fn english_error(raw: &str) -> String {
    static TEXTS: LazyLock<HashMap<String, String>> = LazyLock::new(|| {
        serde_json::from_str(include_str!("../../../src/locales/en/err.json")).unwrap_or_default()
    });
    let (key, params) = raw.split_once('|').unwrap_or((raw, ""));
    let Some(text) = TEXTS.get(key) else {
        return raw.to_owned();
    };
    let params: HashMap<String, String> = serde_json::from_str(params).unwrap_or_default();
    params.iter().fold(text.clone(), |text, (name, value)| {
        text.replace(&format!("{{{name}}}"), &english_error(value))
    })
}

/// The bridge program next to the app, or its bare name when it is missing.
fn mcp_binary_path(app: &AppHandle) -> (String, bool) {
    let exe_name = if cfg!(windows) {
        "xaxa-mcp.exe"
    } else {
        "xaxa-mcp"
    };
    let sibling = std::env::current_exe()
        .ok()
        .and_then(|exe| Some(exe.parent()?.join(exe_name)))
        .filter(|p| p.is_file());
    let Some(sibling) = sibling else {
        return (exe_name.to_owned(), false);
    };
    // The folder of a Store package is named after the version: agents get the alias from AppxManifest.xml, which stays.
    #[cfg(windows)]
    if crate::store_package() {
        let alias = std::env::var_os("LOCALAPPDATA")
            .map(|dir| {
                std::path::PathBuf::from(dir)
                    .join(r"Microsoft\WindowsApps")
                    .join(exe_name)
            })
            // An alias is a reparse point that only CreateProcess can follow, so `is_file()` fails on it.
            .filter(|p| p.symlink_metadata().is_ok());
        return match alias {
            Some(alias) => (alias.to_string_lossy().into_owned(), true),
            None => (exe_name.to_owned(), false),
        };
    }
    // An AppImage is mounted under a new name at every start: agents get a copy that stays.
    #[cfg(not(target_os = "linux"))]
    let _ = app;
    #[cfg(target_os = "linux")]
    if std::env::var_os("APPIMAGE").is_some() {
        return match app
            .path()
            .app_local_data_dir()
            .map_err(std::io::Error::other)
            .and_then(|dir| install_copy(&sibling, &dir.join("bin")))
        {
            Ok(copy) => (copy.to_string_lossy().into_owned(), true),
            Err(_) => (exe_name.to_owned(), false),
        };
    }
    (sibling.to_string_lossy().into_owned(), true)
}

/// Copies `program` into `dir` under its own name. The rename also works while an agent runs the old copy.
#[cfg(target_os = "linux")]
fn install_copy(
    program: &std::path::Path,
    dir: &std::path::Path,
) -> std::io::Result<std::path::PathBuf> {
    let name = program
        .file_name()
        .ok_or_else(|| std::io::Error::other("no file name"))?;
    std::fs::create_dir_all(dir)?;
    let target = dir.join(name);
    let staged = dir.join(format!(".{}", uuid::Uuid::new_v4()));
    let done = std::fs::copy(program, &staged).and_then(|_| std::fs::rename(&staged, &target));
    if done.is_err() {
        let _ = std::fs::remove_file(&staged);
    }
    done.map(|()| target)
}

// ---- Tauri IPC commands (all guarded by `guard_locked`) ----

#[tauri::command]
pub fn broker_status(broker: State<'_, AgentBroker>) -> BrokerStatus {
    broker.status()
}

#[tauri::command]
pub async fn broker_set_enabled(
    app: AppHandle,
    broker: State<'_, AgentBroker>,
    enabled: bool,
) -> CmdResult<BrokerStatus> {
    if enabled {
        broker.start_async(&app).await?;
    } else {
        broker.stop_async(&app).await;
    }
    Ok(broker.status())
}

#[tauri::command]
pub fn broker_set_policy(
    app: AppHandle,
    broker: State<'_, AgentBroker>,
    default_policy: AiAccessPolicy,
    jit_ask: bool,
) -> BrokerStatus {
    broker.set_policy(default_policy, jit_ask);
    let _ = app.emit("broker-status-changed", ());
    broker.status()
}

#[tauri::command]
pub fn broker_approve(
    app: AppHandle,
    broker: State<'_, AgentBroker>,
    request_id: String,
    decision: ApprovalDecision,
) -> bool {
    broker.resolve_approval(&app, &request_id, decision)
}

#[tauri::command]
pub async fn broker_kill_all(
    app: AppHandle,
    broker: State<'_, AgentBroker>,
) -> CmdResult<BrokerStatus> {
    // At once, also while a start or stop holds the lifecycle lock; then off, or the agent's next call would run again
    broker.kill_all(&app);
    broker.stop_async(&app).await;
    Ok(broker.status())
}

#[tauri::command]
pub fn broker_revoke_lease(
    app: AppHandle,
    broker: State<'_, AgentBroker>,
    profile_id: String,
) -> BrokerStatus {
    broker.leases.lock().unwrap().remove(&profile_id);
    let _ = app.emit("broker-status-changed", ());
    broker.status()
}

#[tauri::command]
pub async fn broker_mcp_config(app: AppHandle) -> CmdResult<BrokerMcpConfig> {
    let (bin, binary_found) = tokio::task::spawn_blocking(move || mcp_binary_path(&app))
        .await
        .map_err(|e| e.to_string())?;
    let generic = json!({
        "mcpServers": {
            "xaxa": {
                "command": bin,
                "args": []
            }
        }
    });
    Ok(BrokerMcpConfig {
        claude_cli_cmd: format!("claude mcp add xaxa -- \"{bin}\""),
        generic_json: serde_json::to_string_pretty(&generic).unwrap_or_default(),
        binary_path: bin,
        binary_found,
        endpoint: protocol::socket_endpoint(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_req<'a>(detail: &'a str) -> ApprovalRequest<'a> {
        ApprovalRequest {
            client: "claude",
            profile_id: "p1",
            profile_name: "prod-api",
            host: "deploy@192.0.2.1:22".into(),
            profile_color: Some("red".into()),
            profile_tags: vec!["prod".into()],
            tool: "exec",
            detail,
            risky: false,
            jit: false,
            read_only: false,
            replaces_file: false,
            diff_before: None,
            diff_after: None,
        }
    }

    #[test]
    fn token_verification_policy_clamping_and_lease_expiry() {
        let broker = AgentBroker::default();
        assert!(!broker.verify_token("anything"));
        *broker.token.lock().unwrap() = Some(Zeroizing::new("secret-token-0123456789".into()));
        assert!(broker.verify_token("secret-token-0123456789"));
        assert!(!broker.verify_token("secret-token-0123456788"));
        assert!(!broker.verify_token("short"));
        assert!(!broker.verify_token(""));

        // Global default never allows unrestricted Session; clamps to ReadOnly
        broker.set_policy(AiAccessPolicy::Session, true);
        assert_eq!(broker.default_policy(), AiAccessPolicy::ReadOnly);
        assert!(broker.jit_ask());
        assert_eq!(broker.effective_policy(None), AiAccessPolicy::ReadOnly);
        assert_eq!(
            broker.effective_policy(Some(AiAccessPolicy::Off)),
            AiAccessPolicy::Off
        );
        assert_eq!(
            broker.effective_policy(Some(AiAccessPolicy::Session)),
            AiAccessPolicy::Session
        );

        // active_lease_profiles prunes expired leases and keeps live ones
        let now = Instant::now();
        {
            let mut map = broker.leases.lock().unwrap();
            map.insert(
                "expired".into(),
                SessionLease {
                    profile_id: "expired".into(),
                    profile_name: "old".into(),
                    read_only: false,
                    expires_at: now - Duration::from_secs(5),
                    expires_at_ms: 0,
                },
            );
            map.insert(
                "live".into(),
                SessionLease {
                    profile_id: "live".into(),
                    profile_name: "new".into(),
                    read_only: false,
                    expires_at: now + Duration::from_secs(60),
                    expires_at_ms: now_ms() + 60_000,
                },
            );
        }
        let active = broker.active_lease_profiles();
        assert_eq!(active, HashSet::from(["live".to_string()]));
        assert!(!broker.has_active_lease("expired", true));
        assert!(broker.has_active_lease("live", false));
    }

    #[test]
    fn agents_get_english_error_texts() {
        assert_eq!(
            english_error("err.broker.accessDenied"),
            "AI agent access is disabled for this profile."
        );
        assert_eq!(
            english_error(&crate::err!("err.fs.read", error = "err.broker.timeout")),
            english_error("err.fs.read").replace("{error}", "Remote command timed out.")
        );
        assert_eq!(
            english_error("patch.newText required"),
            "patch.newText required"
        );
        // Every key the broker returns itself has a text
        for source in [
            include_str!("mod.rs"),
            include_str!("tools.rs"),
            include_str!("pool.rs"),
        ] {
            let source = source.split("\nmod tests {").next().unwrap();
            for (i, _) in source.match_indices("\"err.broker.") {
                let key = source[i + 1..].split(['"', '|']).next().unwrap();
                assert!(!english_error(key).starts_with("err."), "{key}");
            }
        }
    }

    #[test]
    fn a_lease_from_a_read_covers_only_reads() {
        let broker = AgentBroker::default();
        broker.leases.lock().unwrap().insert(
            "p1".into(),
            SessionLease {
                profile_id: "p1".into(),
                profile_name: "p1".into(),
                read_only: true,
                expires_at: Instant::now() + Duration::from_secs(60),
                expires_at_ms: 0,
            },
        );
        assert!(broker.has_active_lease("p1", true));
        assert!(!broker.has_active_lease("p1", false));
    }

    #[tokio::test]
    async fn killed_completes_only_after_a_newer_kill() {
        let broker = AgentBroker::default();
        let epoch = broker.kill_epoch();
        let wait = |ms| tokio::time::timeout(Duration::from_millis(ms), broker.killed(epoch));
        assert!(wait(20).await.is_err());
        broker.bump_kill_epoch();
        assert!(wait(1000).await.is_ok());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn install_copy_replaces_the_old_copy_and_keeps_it_executable() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("xaxa-copy-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let program = dir.join("xaxa-mcp");
        std::fs::write(&program, "new").unwrap();
        std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
        let bin = dir.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(bin.join("xaxa-mcp"), "old").unwrap();

        let copy = install_copy(&program, &bin).unwrap();
        assert_eq!(std::fs::read_to_string(&copy).unwrap(), "new");
        assert_eq!(
            std::fs::metadata(&copy).unwrap().permissions().mode() & 0o777,
            0o755
        );
        assert_eq!(std::fs::read_dir(&bin).unwrap().count(), 1);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn approval_prompt_truncates_oversized_detail_and_diff_safely() {
        let long_detail = "é".repeat(APPROVAL_DETAIL_CAP + 250);
        let mut req = sample_req(&long_detail);
        req.diff_before = Some("a".repeat(APPROVAL_DIFF_CAP + 10));
        req.diff_after = Some("short".into());

        let prompt = build_approval_prompt("req-1".into(), &req);
        assert_eq!(prompt.detail.chars().count(), APPROVAL_DETAIL_CAP);
        assert_eq!(prompt.detail_truncated, Some(true));
        assert_eq!(prompt.detail_total_chars, Some(APPROVAL_DETAIL_CAP + 250));
        assert_eq!(prompt.diff_truncated, Some(true));
        assert_eq!(
            prompt.diff_before.as_deref().unwrap().chars().count(),
            APPROVAL_DIFF_CAP
        );
        assert_eq!(prompt.diff_after.as_deref(), Some("short"));

        let short_prompt = build_approval_prompt("req-2".into(), &sample_req("ls -la"));
        assert_eq!(short_prompt.detail_truncated, None);
        assert_eq!(short_prompt.detail_total_chars, None);
        assert_eq!(short_prompt.diff_truncated, None);
    }

    #[tokio::test]
    async fn approval_lifecycle_enforces_security_invariants_and_kill_epoch() {
        let broker = Arc::new(AgentBroker::default());
        broker.running.store(true, Ordering::SeqCst);

        // Unknown request id resolves to false
        assert!(!broker.resolve_approval_raw("unknown-id", ApprovalDecision::AllowOnce));

        // AllowReadOnly on a mutating call MUST fail closed even after persisting profile policy
        let b1 = broker.clone();
        let (prompt_tx, prompt_rx) = oneshot::channel::<String>();
        let mut req = sample_req("systemctl restart nginx");
        req.jit = true;
        req.read_only = false;
        let ro_called = Arc::new(AtomicBool::new(false));
        let ro_flag = ro_called.clone();
        let waiter = tokio::spawn(async move {
            b1.request_approval_inner(
                req,
                || true,
                move |p| {
                    let _ = prompt_tx.send(p.request_id.clone());
                },
                |_| {},
                move |_| {
                    let f = ro_flag.clone();
                    async move {
                        f.store(true, Ordering::SeqCst);
                    }
                },
                || {},
            )
            .await
        });
        let rid = prompt_rx.await.unwrap();
        assert!(broker.resolve_approval_raw(&rid, ApprovalDecision::AllowReadOnly));
        assert_eq!(waiter.await.unwrap(), Err("err.broker.denied".into()));
        assert!(ro_called.load(Ordering::SeqCst));

        // AllowLease15m on a risky call allows once but MUST NOT grant a lease
        let b2 = broker.clone();
        let (p2_tx, p2_rx) = oneshot::channel::<String>();
        let mut risky_req = sample_req("rm -rf /tmp/x");
        risky_req.risky = true;
        let waiter2 = tokio::spawn(async move {
            b2.request_approval_inner(
                risky_req,
                || true,
                move |p| {
                    let _ = p2_tx.send(p.request_id.clone());
                },
                |_| {},
                |_| async {},
                || {},
            )
            .await
        });
        let rid2 = p2_rx.await.unwrap();
        assert!(broker.resolve_approval_raw(&rid2, ApprovalDecision::AllowLease15m));
        assert_eq!(waiter2.await.unwrap(), Ok(()));
        assert!(!broker.has_active_lease("p1", true));

        // Queued approval is cancelled when teardown_state bumps kill_epoch
        let b3 = broker.clone();
        let b4 = broker.clone();
        let (p3_tx, p3_rx) = oneshot::channel::<String>();
        let first_waiter = tokio::spawn(async move {
            b3.request_approval_inner(
                sample_req("first"),
                || true,
                move |p| {
                    let _ = p3_tx.send(p.request_id.clone());
                },
                |_| {},
                |_| async {},
                || {},
            )
            .await
        });
        let rid3 = p3_rx.await.unwrap();
        // Second approval queues behind approval_turn
        let second_waiter = tokio::spawn(async move {
            b4.request_approval_inner(
                sample_req("second"),
                || true,
                |_| panic!("queued prompt should never emit after kill_epoch bump"),
                |_| {},
                |_| async {},
                || {},
            )
            .await
        });
        while broker.status().pending_approvals < 2 {
            tokio::task::yield_now().await;
        }
        // The queued one is counted, the first one is what a freshly loaded page shows
        assert_eq!(broker.status().pending_prompt.unwrap().request_id, rid3);
        broker
            .recent
            .lock()
            .unwrap()
            .push_front(BrokerActivityEntry {
                id: "a1".into(),
                at: 1,
                client: "c".into(),
                target: "t".into(),
                tool: "exec".into(),
                summary: "s".into(),
                ok: true,
                duration_ms: 1,
            });
        let epoch_before = broker.kill_epoch();
        broker.teardown_state(None);
        assert!(broker.kill_epoch() > epoch_before);
        assert!(broker.recent.lock().unwrap().is_empty());
        assert!(!broker.verify_token("any"));
        assert_eq!(first_waiter.await.unwrap(), Err("err.broker.denied".into()));
        assert_eq!(
            second_waiter.await.unwrap(),
            Err("err.broker.denied".into())
        );
        assert_eq!(broker.status().pending_approvals, 0);
        assert!(broker.status().pending_prompt.is_none());
    }

    #[cfg(unix)]
    #[test]
    fn ensure_private_runtime_dir_enforces_0700_and_rejects_symlinks() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("run");
        ensure_private_runtime_dir(&dir).unwrap();
        let mode = std::fs::symlink_metadata(&dir)
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o700);

        let link = tmp.path().join("run-link");
        std::os::unix::fs::symlink(&dir, &link).unwrap();
        assert_eq!(
            ensure_private_runtime_dir(&link),
            Err("err.fs.invalidPath".into())
        );
    }

    #[tokio::test]
    async fn handle_stream_enforces_auth_framing_jsonrpc_and_concurrency() {
        // 1. Wrong bearer token gets unauthorized and closes stream
        let (mut client, server) = tokio::io::duplex(64 * 1024);
        let (_tx, rx) = watch::channel(false);
        let task = tokio::spawn(handle_stream_with(
            server,
            rx,
            |tok| tok == "valid-token",
            |_, id, m, _| async move {
                handle_builtin_rpc(id.clone(), &m).unwrap_or_else(|| {
                    JsonRpcResponse::err(id, -32601, format!("Method not found: {m}"))
                })
            },
        ));
        client
            .write_all(b"{\"auth\":\"wrong-token\",\"client\":\"evil\"}\n")
            .await
            .unwrap();
        let mut r = BufReader::new(client);
        let mut line = String::new();
        r.read_line(&mut line).await.unwrap();
        assert!(line.contains("\"ok\":false"));
        line.clear();
        assert_eq!(r.read_line(&mut line).await.unwrap(), 0);
        task.await.unwrap();

        // 2. Valid auth: protocol edge cases, clientInfo control-char stripping, and non-HOL-blocking concurrency
        let (client, server) = tokio::io::duplex(64 * 1024);
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let seen_client = Arc::new(Mutex::new(String::new()));
        let seen_c = seen_client.clone();
        let (slow_gate_tx, slow_gate_rx) = oneshot::channel::<()>();
        let slow_gate = Arc::new(tokio::sync::Mutex::new(Some(slow_gate_rx)));
        let slow_gate_c = slow_gate.clone();

        let task = tokio::spawn(handle_stream_with(
            server,
            shutdown_rx,
            |tok| tok == "valid-token",
            move |cname, id, method, _params| {
                let seen_c = seen_c.clone();
                let slow_gate_c = slow_gate_c.clone();
                async move {
                    *seen_c.lock().unwrap() = cname;
                    if method == "slow/op" {
                        if let Some(rx) = slow_gate_c.lock().await.take() {
                            let _ = rx.await;
                        }
                        return JsonRpcResponse::ok(id, json!({ "slow": true }));
                    }
                    handle_builtin_rpc(id.clone(), &method).unwrap_or_else(|| {
                        JsonRpcResponse::err(id, -32601, format!("Method not found: {method}"))
                    })
                }
            },
        ));

        let (read_half, mut write_half) = tokio::io::split(client);
        let mut reader = BufReader::new(read_half);
        let read_json =
            async |reader: &mut BufReader<tokio::io::ReadHalf<tokio::io::DuplexStream>>| {
                let mut buf = String::new();
                let n = reader.read_line(&mut buf).await.unwrap();
                assert!(n > 0, "unexpected EOF");
                serde_json::from_str::<Value>(buf.trim()).unwrap()
            };

        write_half
            .write_all(b"{\"auth\":\"valid-token\",\"client\":\"init\\u0007bot\"}\n")
            .await
            .unwrap();
        assert_eq!(read_json(&mut reader).await["ok"], json!(true));

        // Malformed JSON -> -32700
        write_half.write_all(b"{bad json\n").await.unwrap();
        let parse_err = read_json(&mut reader).await;
        assert_eq!(parse_err["error"]["code"], json!(-32700));

        // Wrong jsonrpc version -> -32600
        write_half
            .write_all(b"{\"jsonrpc\":\"1.0\",\"id\":1,\"method\":\"ping\"}\n")
            .await
            .unwrap();
        assert_eq!(read_json(&mut reader).await["error"]["code"], json!(-32600));

        // Notification (absent id) emits NO response; `"id": null` DOES emit response
        write_half
            .write_all(b"{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}\n")
            .await
            .unwrap();
        write_half
            .write_all(b"{\"jsonrpc\":\"2.0\",\"id\":null,\"method\":\"ping\"}\n")
            .await
            .unwrap();
        let null_resp = read_json(&mut reader).await;
        assert_eq!(null_resp["id"], Value::Null);
        assert_eq!(null_resp["result"], json!({}));

        // initialize updates clientInfo with control chars stripped
        write_half
            .write_all(b"{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"initialize\",\"params\":{\"clientInfo\":{\"name\":\"claude\\u0007\\ncode\"}}}\n")
            .await
            .unwrap();
        let init_resp = read_json(&mut reader).await;
        assert_eq!(
            init_resp["result"]["protocolVersion"],
            json!(MCP_PROTOCOL_VERSION)
        );
        assert_eq!(*seen_client.lock().unwrap(), "claudecode");

        // Unknown method -> -32601
        write_half
            .write_all(b"{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"nope/method\"}\n")
            .await
            .unwrap();
        assert_eq!(read_json(&mut reader).await["error"]["code"], json!(-32601));

        // Concurrency: send slow/op (id 10) then ping (id 11) -> ping MUST reply BEFORE slow/op is released!
        write_half
            .write_all(b"{\"jsonrpc\":\"2.0\",\"id\":10,\"method\":\"slow/op\"}\n")
            .await
            .unwrap();
        write_half
            .write_all(b"{\"jsonrpc\":\"2.0\",\"id\":11,\"method\":\"ping\"}\n")
            .await
            .unwrap();
        let fast_first = read_json(&mut reader).await;
        assert_eq!(fast_first["id"], json!(11));
        let _ = slow_gate_tx.send(());
        let slow_second = read_json(&mut reader).await;
        assert_eq!(slow_second["id"], json!(10));
        assert_eq!(slow_second["result"]["slow"], json!(true));

        let _ = shutdown_tx.send(true);
        task.await.unwrap();
    }

    #[tokio::test]
    async fn a_dropped_request_takes_its_prompt_off_the_screen() {
        let broker = Arc::new(AgentBroker::default());
        broker.running.store(true, Ordering::SeqCst);
        let (shown_tx, shown_rx) = oneshot::channel();
        let (gone_tx, gone_rx) = oneshot::channel();
        let b = broker.clone();
        let call = tokio::spawn(async move {
            b.request_approval_inner(
                sample_req("touch x"),
                || true,
                move |p| {
                    let _ = shown_tx.send(p.request_id.clone());
                },
                move |id| {
                    let _ = gone_tx.send(id.to_owned());
                },
                |_| async {},
                || {},
            )
            .await
        });
        let id = shown_rx.await.unwrap();
        call.abort();
        assert_eq!(gone_rx.await.unwrap(), id);
        assert_eq!(broker.status().pending_approvals, 0);
    }

    #[tokio::test]
    async fn a_call_ends_with_the_client_that_made_it() {
        struct Ended(Arc<AtomicBool>);
        impl Drop for Ended {
            fn drop(&mut self) {
                self.0.store(true, Ordering::SeqCst);
            }
        }
        let (mut client, server) = tokio::io::duplex(64 * 1024);
        let (_tx, rx) = watch::channel(false);
        let ended = Arc::new(AtomicBool::new(false));
        let seen = ended.clone();
        let task = tokio::spawn(handle_stream_with(
            server,
            rx,
            |_| true,
            move |_, _, _, _| {
                let guard = Ended(seen.clone());
                async move {
                    let _guard = guard;
                    std::future::pending().await
                }
            },
        ));
        client
            .write_all(b"{\"auth\":\"x\"}\n{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"slow\"}\n")
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!ended.load(Ordering::SeqCst));
        drop(client);
        tokio::time::timeout(Duration::from_secs(5), task)
            .await
            .expect("the stream ends")
            .unwrap();
        assert!(ended.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn handle_stream_rejects_oversized_frame_without_oom() {
        let (mut client, server) = tokio::io::duplex(64 * 1024);
        let (_tx, rx) = watch::channel(false);
        let task = tokio::spawn(handle_stream_with(
            server,
            rx,
            |_| true,
            |_, id, _, _| async move { JsonRpcResponse::ok(id, json!({})) },
        ));
        let huge = vec![b'a'; MAX_IPC_FRAME_BYTES + 128];
        let _ = client.write_all(&huge).await;
        let _ = client.shutdown().await;
        task.await.unwrap();
    }
}
