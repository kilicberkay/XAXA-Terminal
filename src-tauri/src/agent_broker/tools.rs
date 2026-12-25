//! Concrete execution of the 6 XAXA Agent Broker MCP tools:
//! `list_targets`, `exec`, `read_file`, `list_files`, `write_file`, and `tunnel`.

use std::collections::HashSet;
use std::sync::Arc;
use std::time::{Duration, Instant};

use russh::client::Msg;
use russh::{Channel, ChannelMsg};
use serde_json::{Value, json};
use tauri::{AppHandle, Emitter, Manager};
use zeroize::Zeroizing;

use crate::agent_broker::policy::{self, CommandClass};
use crate::agent_broker::pool::{AcquiredSsh, InUse};
use crate::agent_broker::protocol::strip_ansi;
use crate::agent_broker::{AgentBroker, ApprovalRequest, BrokerTunnel};
use crate::forward::{self, ForwardState};
use crate::profiles::{self, AiAccessPolicy, ProfileInput, Protocol};
use crate::sftp::{self, ReadTextWindow, Replaces, SftpState};
use crate::ssh::{SshHandle, SshState};
use crate::types::CmdResult;
use crate::vault;
use crate::vault::versions::{Eol, VersionInput};

const DEFAULT_EXEC_TIMEOUT_SECS: u64 = 30;
const MAX_EXEC_TIMEOUT_SECS: u64 = 300;
const DEFAULT_MAX_BYTES: usize = 32 * 1024;
const HARD_MAX_BYTES: usize = 128 * 1024;
const MAX_REMOTE_PATH_BYTES: usize = 4096;
const SUMMARY_MAX_CHARS: usize = 500;

/// Validates a remote POSIX path for `read_file`, `list_files`, and `write_file`.
fn validate_remote_path(raw: &str) -> CmdResult<&str> {
    let p = raw.trim();
    if p.is_empty()
        || !p.starts_with('/')
        || p.len() > MAX_REMOTE_PATH_BYTES
        || p.contains(['\0', '\r', '\n'])
    {
        return Err("err.fs.invalidPath".into());
    }
    Ok(p)
}

/// Validates optional `cwd` for `tool_exec` (must be a clean POSIX path with no shell metacharacters).
fn validate_exec_cwd(raw: &str) -> CmdResult<&str> {
    let dir = raw.trim();
    if dir.is_empty()
        || !dir.starts_with('/')
        || dir.len() > MAX_REMOTE_PATH_BYTES
        || dir.contains([
            '\0', '\r', '\n', '&', '|', ';', '<', '>', '`', '$', '%', '^', '"', '\'', '\\', '(',
            ')',
        ])
    {
        return Err("err.fs.invalidPath".into());
    }
    Ok(dir)
}

/// Collects secrets for `profile_id` AND its ProxyJump chain (passwords, proxy secrets, TOTP, embedded SSH keys).
fn collect_secrets_for_chain(
    d: &vault::Payload,
    resolved: &ProfileInput,
) -> Vec<Zeroizing<String>> {
    let mut out = Vec::new();
    let mut visited = HashSet::new();
    let mut push_profile = |pid: &str| {
        if let Some(s) = profiles::secret_of(d, pid)
            && !s.0.is_empty()
        {
            out.push(Zeroizing::new(s.0.clone()));
        }
        if let Some(s) = d.proxy_secrets.get(pid)
            && !s.0.is_empty()
        {
            out.push(Zeroizing::new(s.0.clone()));
        }
        if let Some(s) = d.totp.get(pid)
            && !s.0.is_empty()
        {
            out.push(Zeroizing::new(s.0.clone()));
        }
        if let Some(s) = d.ssh_keys.get(pid)
            && !s.0.is_empty()
        {
            out.push(Zeroizing::new(s.0.clone()));
        }
    };

    visited.insert(resolved.id.clone());
    push_profile(&resolved.id);

    let mut next_jump = if resolved.no_jump {
        None
    } else {
        resolved.jump_profile_id.clone()
    };
    let mut hops = 0usize;
    while let Some(jid) = next_jump {
        if hops >= profiles::MAX_JUMP_HOPS || !visited.insert(jid.clone()) {
            break;
        }
        hops += 1;
        push_profile(&jid);
        next_jump = d
            .profiles
            .iter()
            .find(|p| p.id == jid)
            .map(|p| profiles::resolve(d, p.clone()))
            .and_then(|p| if p.no_jump { None } else { p.jump_profile_id });
    }
    out
}

/// The profile a call works on, how it may be used, and the secrets that must not reach the agent.
struct Target {
    profile: ProfileInput,
    policy: AiAccessPolicy,
    /// AI access is off by default: the user is asked just in time.
    jit: bool,
    secrets: Vec<Zeroizing<String>>,
}

impl Target {
    fn host_label(&self) -> String {
        let p = &self.profile;
        format!("{}@{}:{}", p.username, p.host, p.port)
    }

    fn needs_approval(
        &self,
        broker: &AgentBroker,
        read_only: bool,
        risky: bool,
    ) -> CmdResult<bool> {
        let lease = broker.has_active_lease(&self.profile.id, read_only);
        Ok(policy::needs_approval(
            self.policy,
            read_only,
            risky,
            lease,
        )?)
    }

    /// A harmless read; the caller overrides what differs.
    fn request<'a>(
        &'a self,
        client: &'a str,
        tool: &'a str,
        detail: &'a str,
    ) -> ApprovalRequest<'a> {
        ApprovalRequest {
            client,
            profile_id: &self.profile.id,
            profile_name: &self.profile.name,
            host: self.host_label(),
            profile_color: self.profile.color.clone(),
            profile_tags: self.profile.tags.clone(),
            tool,
            detail,
            risky: false,
            jit: self.jit,
            read_only: true,
            replaces_file: false,
            diff_before: None,
            diff_after: None,
        }
    }
}

/// By exact id, else by name in any case. Several SSH profiles with that name: the one written exactly like it.
fn find_profile<'a>(profiles: &'a [ProfileInput], key: &str) -> CmdResult<&'a ProfileInput> {
    if let Some(p) = profiles.iter().find(|p| p.id == key) {
        return Ok(p);
    }
    let named = || profiles.iter().filter(|p| p.name.eq_ignore_ascii_case(key));
    let ssh: Vec<_> = named().filter(|p| p.protocol == Protocol::Ssh).collect();
    match ssh[..] {
        [] => named().next().ok_or_else(|| "err.profile.notFound".into()),
        [one] => Ok(one),
        _ => {
            let mut exact = ssh.into_iter().filter(|p| p.name == key);
            match (exact.next(), exact.next()) {
                (Some(one), None) => Ok(one),
                _ => Err(crate::err!("err.broker.targetAmbiguous", name = key)),
            }
        }
    }
}

/// The policy in effect and whether it is a just-in-time one. None: no access. Only a profile without a policy of its
/// own is offered just in time: `Some(Off)` is the user's explicit no.
fn effective_access(
    own: Option<AiAccessPolicy>,
    default_policy: AiAccessPolicy,
    jit_ask: bool,
) -> Option<(AiAccessPolicy, bool)> {
    match own.unwrap_or(default_policy) {
        AiAccessPolicy::Off if own.is_none() && jit_ask => Some((AiAccessPolicy::Ask, true)),
        AiAccessPolicy::Off => None,
        policy => Some((policy, false)),
    }
}

async fn resolve_target(broker: &AgentBroker, args: &Value) -> CmdResult<Target> {
    let key = str_arg(args, "target")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or("err.broker.targetRequired")?
        .to_owned();
    let default_policy = broker.default_policy();
    let jit_ask = broker.jit_ask();
    tokio::task::spawn_blocking(move || {
        vault::read(|d| {
            let found = find_profile(&d.profiles, &key)?;
            let (policy, jit) = effective_access(found.ai_access, default_policy, jit_ask)
                .ok_or("err.broker.accessDenied")?;
            let profile = profiles::resolve(d, found.clone());
            let secrets = collect_secrets_for_chain(d, &profile);
            Ok(Target {
                profile,
                policy,
                jit,
                secrets,
            })
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

fn str_arg<'a>(args: &'a Value, name: &str) -> Option<&'a str> {
    args.get(name).and_then(Value::as_str)
}

fn scrub_value(value: &mut Value, secrets: &[Zeroizing<String>]) {
    match value {
        Value::String(s) => *s = scrub(std::mem::take(s), secrets),
        Value::Array(list) => list.iter_mut().for_each(|v| scrub_value(v, secrets)),
        Value::Object(map) => map.values_mut().for_each(|v| scrub_value(v, secrets)),
        _ => {}
    }
}

fn scrub(text: String, secrets: &[Zeroizing<String>]) -> String {
    let secrets: Vec<&str> = secrets.iter().map(|s| s.as_str()).collect();
    policy::scrub_secrets_owned(text, &secrets)
}

pub async fn dispatch_tool(
    app: &AppHandle,
    broker: &AgentBroker,
    client_name: &str,
    tool_name: &str,
    args: &Value,
) -> CmdResult<Value> {
    let epoch = broker.kill_epoch();
    if !vault::is_unlocked() {
        return Err("err.vault.locked".into());
    }
    let mut call = CallRecord {
        app,
        broker,
        client_name,
        tool_name,
        args,
        resolved: None,
        started: Instant::now(),
        ok: false,
    };
    let mut res = tokio::select! {
        biased;
        () = broker.killed(epoch) => Err("err.broker.denied".into()),
        res = run_tool(app, broker, epoch, client_name, tool_name, args, &mut call.resolved) => res,
    };
    if let Some(target) = &call.resolved {
        match &mut res {
            Ok(value) => scrub_value(value, &target.secrets),
            Err(e) => *e = scrub(std::mem::take(e), &target.secrets),
        }
    }
    call.ok = res.is_ok();
    res
}

/// Writes the activity entry when the call ends, also when it is dropped because the agent left: its command may have
/// run by then.
struct CallRecord<'a> {
    app: &'a AppHandle,
    broker: &'a AgentBroker,
    client_name: &'a str,
    tool_name: &'a str,
    args: &'a Value,
    resolved: Option<Target>,
    started: Instant,
    ok: bool,
}

impl Drop for CallRecord<'_> {
    fn drop(&mut self) {
        let target = self.resolved.as_ref().map_or_else(
            || str_arg(self.args, "target").unwrap_or("-"),
            |t| t.profile.name.as_str(),
        );
        self.broker.record_activity(
            self.app,
            self.client_name,
            target,
            self.tool_name,
            &activity_summary(self.tool_name, self.args),
            self.ok,
            self.started.elapsed().as_millis() as u64,
        );
    }
}

fn activity_summary(tool_name: &str, args: &Value) -> String {
    let text = match tool_name {
        "exec" => str_arg(args, "command").unwrap_or(""),
        "read_file" | "list_files" | "write_file" => str_arg(args, "path").unwrap_or("/"),
        "tunnel" => str_arg(args, "action").unwrap_or("list"),
        _ => "",
    };
    text.trim().chars().take(SUMMARY_MAX_CHARS).collect()
}

async fn run_tool(
    app: &AppHandle,
    broker: &AgentBroker,
    epoch: u64,
    client_name: &str,
    tool_name: &str,
    args: &Value,
    resolved: &mut Option<Target>,
) -> CmdResult<Value> {
    match tool_name {
        "list_targets" => return tool_list_targets(app, broker).await,
        "tunnel" if str_arg(args, "action") != Some("open") => {
            return tool_tunnel_manage(app, broker, args).await;
        }
        "exec" | "read_file" | "list_files" | "write_file" | "tunnel" => {}
        _ => return Err(format!("Unknown tool: {tool_name}")),
    }
    let target = &*resolved.insert(resolve_target(broker, args).await?);
    if target.profile.protocol != Protocol::Ssh {
        return Err(match tool_name {
            "exec" | "tunnel" => "err.broker.sshOnly".into(),
            _ => "err.broker.unsupportedProtocol".into(),
        });
    }
    match tool_name {
        "exec" => tool_exec(app, broker, client_name, target, args).await,
        "read_file" => tool_read_file(app, broker, client_name, target, args).await,
        "list_files" => tool_list_files(app, broker, client_name, target, args).await,
        "write_file" => tool_write_file(app, broker, client_name, target, args).await,
        _ => tool_tunnel_open(app, broker, epoch, client_name, target, args).await,
    }
}

async fn tool_list_targets(app: &AppHandle, broker: &AgentBroker) -> CmdResult<Value> {
    let ssh_state = app.state::<SshState>();
    let connected = ssh_state.live_profile_ids();
    let leased = broker.active_lease_profiles();
    let default_policy = broker.default_policy();
    let jit = broker.jit_ask();
    let targets: Vec<Value> = tokio::task::spawn_blocking(move || {
        vault::read(|d| {
            let list = d
                .profiles
                .iter()
                .filter_map(|p| {
                    if p.protocol != Protocol::Ssh {
                        return None;
                    }
                    let access_label = match effective_access(p.ai_access, default_policy, jit)? {
                        (_, true) => json!("ask-jit"),
                        (policy, false) => json!(policy),
                    };
                    let mut obj = json!({
                        "id": p.id,
                        "name": p.name,
                        "group": p.group,
                        "protocol": p.protocol,
                        "tags": p.tags,
                        "color": p.color,
                        "aiAccess": access_label,
                        "connected": connected.contains(&p.id),
                        "hasActiveLease": leased.contains(&p.id),
                    });
                    if !p.ai_notes.trim().is_empty() {
                        obj["aiNotes"] = json!(p.ai_notes.trim());
                    }
                    Some(obj)
                })
                .collect();
            Ok(list)
        })
    })
    .await
    .map_err(|e| e.to_string())??;
    Ok(json!({ "targets": targets }))
}

/// Closes the channel however the call ends: russh keeps it open when it is dropped, and on a user's tab it would stay
/// until the tab closes.
struct ExecChannel(Option<Channel<Msg>>);

impl Drop for ExecChannel {
    fn drop(&mut self) {
        if let Some(ch) = self.0.take() {
            tokio::spawn(async move {
                let _ = ch.close().await;
            });
        }
    }
}

async fn open_exec_channel(
    handle: Arc<SshHandle>,
    deadline: tokio::time::Instant,
) -> CmdResult<ExecChannel> {
    // In a task of its own: when this call is dropped meanwhile, the channel the server still opens is closed too.
    let opening = tokio::spawn(async move {
        let ch = handle.channel_open_session().await?;
        Ok::<_, russh::Error>(ExecChannel(Some(ch)))
    });
    tokio::time::timeout_at(deadline, opening)
        .await
        .map_err(|_| "err.broker.timeout".to_string())?
        .map_err(|e| e.to_string())?
        .map_err(|e| crate::err!("err.ssh.channel", error = e))
}

async fn tool_exec(
    app: &AppHandle,
    broker: &AgentBroker,
    client_name: &str,
    target: &Target,
    args: &Value,
) -> CmdResult<Value> {
    let command = str_arg(args, "command")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or("err.broker.commandRequired")?;
    if command.len() > 8192 {
        return Err("err.broker.commandTooLong".into());
    }
    let cwd = match str_arg(args, "cwd")
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(dir) => Some(validate_exec_cwd(dir)?),
        None => None,
    };
    let timeout_secs = args
        .get("timeoutSecs")
        .and_then(Value::as_u64)
        .unwrap_or(DEFAULT_EXEC_TIMEOUT_SECS)
        .clamp(1, MAX_EXEC_TIMEOUT_SECS);
    let strip = args
        .get("stripAnsi")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let max_bytes = args
        .get("maxBytes")
        .and_then(Value::as_u64)
        .map(|n| n as usize)
        .unwrap_or(DEFAULT_MAX_BYTES)
        .clamp(1024, HARD_MAX_BYTES);

    let class = policy::classify_command_in(command, cwd);
    let is_read_only = class == CommandClass::ReadOnly;
    let risky = class == CommandClass::Risky;
    if target.needs_approval(broker, is_read_only, risky)? {
        let detail = if let Some(dir) = cwd {
            format!("(in {dir}) {command}")
        } else {
            command.to_owned()
        };
        let request = ApprovalRequest {
            risky,
            read_only: is_read_only,
            ..target.request(client_name, "exec", &detail)
        };
        broker.request_approval(app, request).await?;
    }

    let full_cmd = if let Some(dir) = cwd {
        let quoted = format!("'{}'", dir.replace('\'', "'\\''"));
        format!("cd {quoted} && {command}")
    } else {
        command.to_owned()
    };

    let started = Instant::now();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(timeout_secs);
    let (acquired, mut channel) = broker
        .pool()
        .acquire_with(app, &target.profile, |_, handle| {
            open_exec_channel(handle, deadline)
        })
        .await?;
    let ch = channel.0.as_mut().expect("open until dropped");

    tokio::time::timeout_at(deadline, ch.exec(true, full_cmd.as_bytes()))
        .await
        .map_err(|_| "err.broker.timeout".to_string())?
        .map_err(|e| crate::err!("err.ssh.channel", error = e))?;

    // Read further than the reply holds, so that a secret at the cut is seen whole and scrubbed.
    let overlap = secret_overlap(&target.secrets);
    let (out_max, err_max) = (max_bytes, max_bytes / 2);
    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    let mut out_overflow = false;
    let mut err_overflow = false;
    let mut discarded_bytes: usize = 0;
    let max_discard = max_bytes.saturating_mul(4).max(256 * 1024);
    let mut exit_code: Option<u32> = None;
    let mut exit_signal: Option<String> = None;
    let mut timed_out = false;
    let mut stopped_early = false;

    loop {
        // Closing the channel kills a command that still writes: only one that changes nothing may be cut short.
        if is_read_only && discarded_bytes >= max_discard {
            stopped_early = true;
            break;
        }
        match tokio::time::timeout_at(deadline, ch.wait()).await {
            Ok(Some(ChannelMsg::Data { data })) => {
                discarded_bytes = discarded_bytes.saturating_add(append_capped(
                    &mut stdout,
                    &data,
                    out_max + overlap,
                    &mut out_overflow,
                ));
            }
            Ok(Some(ChannelMsg::ExtendedData { data, ext: 1 })) => {
                discarded_bytes = discarded_bytes.saturating_add(append_capped(
                    &mut stderr,
                    &data,
                    err_max + overlap,
                    &mut err_overflow,
                ));
            }
            Ok(Some(ChannelMsg::ExitStatus { exit_status })) => {
                exit_code = Some(exit_status);
            }
            Ok(Some(ChannelMsg::ExitSignal { signal_name, .. })) => {
                exit_signal = Some(format!("{signal_name:?}"));
                if exit_code.is_none() {
                    exit_code = Some(128);
                }
            }
            Ok(Some(ChannelMsg::Failure)) => {
                return Err("The server refused to run the command.".into());
            }
            // Do NOT break on `ChannelMsg::Eof`: OpenSSH often sends `Eof` before `ExitStatus` + `Close`.
            Ok(Some(ChannelMsg::Close)) => break,
            Ok(None) if exit_code.is_none() => {
                return Err(
                    "The connection ended before the command did; it may have run in part.".into(),
                );
            }
            Ok(None) => break,
            Ok(Some(_)) => {}
            Err(_) => {
                timed_out = true;
                break;
            }
        }
    }
    drop(channel);

    let (out_str, out_cut) = finish_output(stdout, out_overflow, out_max, strip, &target.secrets);
    let (err_str, err_cut) = finish_output(stderr, err_overflow, err_max, strip, &target.secrets);

    let mut result = json!({
        "exitCode": exit_code,
        "stdout": out_str,
        "stderr": err_str,
        "truncated": out_cut || err_cut,
        "timedOut": timed_out,
        "stoppedEarly": stopped_early,
        "durationMs": started.elapsed().as_millis() as u64,
        "reusedTab": acquired.reused_tab,
    });
    if timed_out {
        result["note"] =
            json!("Timed out waiting. The command may still be running on the server.");
    }
    if let Some(sig) = exit_signal {
        result["exitSignal"] = json!(sig);
    }
    Ok(result)
}

/// Longest start of a secret that a cut can leave at the end of a buffer; 4 more for a character cut in half, which
/// grows when it is decoded.
fn secret_overlap(secrets: &[Zeroizing<String>]) -> usize {
    secrets.iter().map(|s| s.len()).max().unwrap_or(0) + 4
}

/// The text of the first `limit` bytes without secrets, and whether something was left out. `raw` holds up to
/// `limit + secret_overlap`; when even that overflowed, its end may be half a secret and is never shown.
fn finish_output(
    raw: Vec<u8>,
    overflow: bool,
    limit: usize,
    strip: bool,
    secrets: &[Zeroizing<String>],
) -> (String, bool) {
    let mut text = String::from_utf8(raw)
        .unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned());
    if strip {
        text = strip_ansi(&text);
    }
    text = scrub(text, secrets);
    let shown = if overflow {
        text.len().saturating_sub(secret_overlap(secrets))
    } else {
        text.len()
    };
    let end = text.floor_char_boundary(shown.min(limit));
    let cut = overflow || end < text.len();
    text.truncate(end);
    (text, cut)
}

fn append_capped(dst: &mut Vec<u8>, chunk: &[u8], limit: usize, truncated: &mut bool) -> usize {
    if dst.len() >= limit {
        *truncated = true;
        return chunk.len();
    }
    let room = limit - dst.len();
    if chunk.len() > room {
        dst.extend_from_slice(&chunk[..room]);
        *truncated = true;
        chunk.len() - room
    } else {
        dst.extend_from_slice(chunk);
        0
    }
}

/// A connection of the profile with its SFTP session open.
async fn acquire_sftp(
    app: &AppHandle,
    broker: &AgentBroker,
    profile: &ProfileInput,
) -> CmdResult<AcquiredSsh> {
    let open = |conn_id: String, _| {
        let app = app.clone();
        async move {
            sftp::session(&app.state(), &app.state(), &conn_id)
                .await
                .map(drop)
        }
    };
    let (acquired, ()) = broker.pool().acquire_with(app, profile, open).await?;
    Ok(acquired)
}

async fn tool_read_file(
    app: &AppHandle,
    broker: &AgentBroker,
    client_name: &str,
    target: &Target,
    args: &Value,
) -> CmdResult<Value> {
    let path = validate_remote_path(str_arg(args, "path").ok_or("err.fs.invalidPath")?)?;
    let offset_lines = args
        .get("offsetLines")
        .and_then(Value::as_u64)
        .map(|n| n.max(1) as usize);
    let max_lines = args
        .get("maxLines")
        .and_then(Value::as_u64)
        .unwrap_or(200)
        .clamp(1, 2000) as usize;
    let tail_lines = args
        .get("tailLines")
        .and_then(Value::as_u64)
        .map(|n| n.clamp(1, 2000) as usize);

    if target.needs_approval(broker, true, false)? {
        let request = target.request(client_name, "read_file", path);
        broker.request_approval(app, request).await?;
    }

    let acquired = acquire_sftp(app, broker, &target.profile).await?;
    let ssh_state = app.state::<SshState>();
    let sftp_state = app.state::<SftpState>();
    let mut window = sftp::read_text_window_on(
        &ssh_state,
        &sftp_state,
        &acquired.conn_id,
        path,
        tail_lines,
        offset_lines,
        max_lines,
    )
    .await?;
    window.content = scrub(window.content, &target.secrets);
    cap_window(&mut window, tail_lines.is_some());

    let mut res = json!({
        "path": path,
        "returnedLines": window.returned_lines,
        "truncated": window.truncated,
        "eol": window.eol,
        "content": window.content,
    });
    if let Some(total) = window.total_lines {
        res["totalLines"] = json!(total);
    } else {
        res["fileBytes"] = json!(window.file_bytes);
    }
    if let Some(start_line) = window.start_line {
        res["startLine"] = json!(start_line);
    }
    Ok(res)
}

/// Few lines can still be megabytes, more than a reply may hold. A tail keeps its end, everything else its start.
fn cap_window(window: &mut ReadTextWindow, tail: bool) {
    let text = &mut window.content;
    if text.len() <= HARD_MAX_BYTES {
        return;
    }
    if tail {
        let from = text.ceil_char_boundary(text.len() - HARD_MAX_BYTES);
        text.drain(..from);
    } else {
        text.truncate(text.floor_char_boundary(HARD_MAX_BYTES));
    }
    let kept = window.content.lines().count();
    if tail && let Some(start) = &mut window.start_line {
        *start += window.returned_lines - kept;
    }
    window.returned_lines = kept;
    window.truncated = true;
}

async fn tool_list_files(
    app: &AppHandle,
    broker: &AgentBroker,
    client_name: &str,
    target: &Target,
    args: &Value,
) -> CmdResult<Value> {
    let raw_path = str_arg(args, "path")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("/");
    let path = validate_remote_path(raw_path)?;
    let limit = args
        .get("limit")
        .and_then(Value::as_u64)
        .unwrap_or(200)
        .clamp(1, 500) as usize;

    if target.needs_approval(broker, true, false)? {
        let request = target.request(client_name, "list_files", path);
        broker.request_approval(app, request).await?;
    }

    let acquired = acquire_sftp(app, broker, &target.profile).await?;
    let ssh_state = app.state::<SshState>();
    let sftp_state = app.state::<SftpState>();
    let mut entries = sftp::list_on(&ssh_state, &sftp_state, &acquired.conn_id, path).await?;
    let total = entries.len();
    entries.truncate(limit);
    Ok(json!({
        "path": path,
        "total": total,
        "truncated": total > entries.len(),
        "entries": entries,
    }))
}

const BOM: char = '\u{feff}';

/// What `write_file` was asked to do.
#[derive(Clone, Copy)]
enum Edit<'a> {
    Full(&'a str),
    Patch { old: &'a str, new: &'a str },
}

impl<'a> Edit<'a> {
    fn from_args(args: &'a Value) -> CmdResult<Self> {
        let patch = args.get("patch").and_then(Value::as_object);
        match (str_arg(args, "content"), patch) {
            (Some(content), None) => Ok(Self::Full(content)),
            (None, Some(patch)) => {
                let field = |name| patch.get(name).and_then(Value::as_str);
                let old = field("oldText").ok_or("patch.oldText required")?;
                if old.is_empty() {
                    return Err("patch.oldText must not be empty".into());
                }
                let new = field("newText").ok_or("patch.newText required")?;
                Ok(Self::Patch { old, new })
            }
            _ => Err("Specify exactly one of `content` or `patch`".into()),
        }
    }

    /// The new text. The agent only ever sees LF, so the line endings and BOM of the file are put back.
    fn apply(self, before: Option<&str>) -> CmdResult<String> {
        let crlf = before.is_some_and(|b| sftp::detect_eol(b) == Eol::Crlf);
        let eol = |text: &str| {
            if crlf {
                text.replace("\r\n", "\n").replace('\n', "\r\n")
            } else {
                text.to_owned()
            }
        };
        let mut after = match self {
            Self::Full(content) => eol(content),
            Self::Patch { old, new } => {
                let cur = before.ok_or("Cannot patch file: remote file does not exist")?;
                apply_patch_unique(cur, &eol(old), &eol(new))?
            }
        };
        if before.is_some_and(|b| b.starts_with(BOM)) && !after.starts_with(BOM) {
            after.insert(0, BOM);
        }
        Ok(after)
    }
}

struct RemoteText {
    /// The path without symlinks
    real: String,
    /// None: there is no such file yet
    text: Option<String>,
}

async fn read_remote(
    app: &AppHandle,
    broker: &AgentBroker,
    profile: &ProfileInput,
    path: &str,
) -> CmdResult<(AcquiredSsh, RemoteText)> {
    let acquired = acquire_sftp(app, broker, profile).await?;
    let ssh_state = app.state::<SshState>();
    let sftp_state = app.state::<SftpState>();
    let conn_id = &acquired.conn_id;
    let real = sftp::real_path_on(&ssh_state, &sftp_state, conn_id, path).await?;
    // Only `err.fs.notFound` means new file (propagate binary/tooBig/IO errors).
    let text = match sftp::read_text_on(&ssh_state, &sftp_state, conn_id, &real).await {
        Ok(text) => Some(text),
        Err(e) if e == "err.fs.notFound" => None,
        Err(e) => return Err(e),
    };
    Ok((acquired, RemoteText { real, text }))
}

/// `file`: what the server has, when that is known before the user is asked.
fn write_request<'a>(
    target: &'a Target,
    client_name: &'a str,
    detail: &'a str,
    risky: bool,
    edit: Edit<'_>,
    file: Option<&RemoteText>,
) -> ApprovalRequest<'a> {
    // One more than is shown, so that the prompt can tell it was cut
    let preview = |s: &str| s.chars().take(4001).collect::<String>();
    // `Edit::apply` keeps CRLF, so it is no difference to show
    let before_text = |s: &str| match sftp::detect_eol(s) {
        Eol::Crlf => preview(&s.replace("\r\n", "\n")),
        _ => preview(s),
    };
    let current = file.and_then(|f| f.text.as_deref());
    let (before, after, replaces_file) = match edit {
        Edit::Full(content) => {
            let new_file = file.is_some() && current.is_none();
            (current, content, !new_file)
        }
        Edit::Patch { old, new } => (Some(old), new, false),
    };
    ApprovalRequest {
        risky,
        read_only: false,
        replaces_file,
        diff_before: before.map(before_text),
        diff_after: Some(preview(after)),
        ..target.request(client_name, "write_file", detail)
    }
}

async fn tool_write_file(
    app: &AppHandle,
    broker: &AgentBroker,
    client_name: &str,
    target: &Target,
    args: &Value,
) -> CmdResult<Value> {
    let path = validate_remote_path(str_arg(args, "path").ok_or("err.fs.invalidPath")?)?;
    let edit = Edit::from_args(args)?;
    let verb = match edit {
        Edit::Full(_) => "write",
        Edit::Patch { .. } => "patch",
    };
    let detail = |real: &str| {
        if real == path {
            format!("{verb} {path}")
        } else {
            format!("{verb} {path} -> {real}")
        }
    };

    // Read first where that needs no approval of its own: the user then sees what is replaced, and a change made while
    // the prompt waits is a conflict. The connection is not held meanwhile.
    let seen = if target.needs_approval(broker, true, false)? {
        None
    } else {
        let (_, file) = read_remote(app, broker, &target.profile, path).await?;
        edit.apply(file.text.as_deref())?;
        Some(file)
    };
    let real = seen.as_ref().map_or(path, |f| f.real.as_str());
    // File writes are always mutating; sensitive system/auth paths are flagged `risky` (always prompt).
    let risky = policy::is_sensitive_remote_path(path) || policy::is_sensitive_remote_path(real);
    if target.needs_approval(broker, false, risky)? {
        let detail = detail(real);
        let request = write_request(target, client_name, &detail, risky, edit, seen.as_ref());
        broker.request_approval(app, request).await?;
    }

    let (acquired, file) = match seen {
        Some(file) => (acquire_sftp(app, broker, &target.profile).await?, file),
        None => {
            let read = read_remote(app, broker, &target.profile, path).await?;
            // Only now known: the path that was approved is a link to another one.
            let risky = risky || policy::is_sensitive_remote_path(&read.1.real);
            if read.1.real != path && target.needs_approval(broker, false, risky)? {
                let detail = detail(&read.1.real);
                let request =
                    write_request(target, client_name, &detail, risky, edit, Some(&read.1));
                broker.request_approval(app, request).await?;
            }
            read
        }
    };
    let after = edit.apply(file.text.as_deref())?;
    let bytes_written = after.len();
    let (app, profile_id) = (app.clone(), target.profile.id.clone());
    let (host, path_c) = (target.host_label(), path.to_owned());

    // In a task of its own: a kill or lock drops this call, and must not leave the file half replaced or without its
    // undo copy.
    let writing = acquired.in_use.as_ref().map(InUse::writing);
    let undo = tokio::spawn(async move {
        let _writing = writing;
        // Kept first: a lock during the write would close the vault to it
        let undo = match &file.text {
            Some(before) => Some(UndoCopy::keep(profile_id, host, path_c, before, &after).await),
            None => None,
        };
        let replaces = file
            .text
            .as_deref()
            .map_or(Replaces::Nothing, Replaces::Text);
        // To the path that was checked, not through a link that may point elsewhere by now
        let written = sftp::write_text_on(
            &app.state(),
            &app.state(),
            &acquired.conn_id,
            &file.real,
            &after,
            replaces,
        )
        .await;
        drop(acquired);
        if let Err(e) = written {
            if let Some(Ok(copy)) = undo {
                copy.void().await;
            }
            return Err(e);
        }
        Ok::<_, String>(match undo {
            Some(Ok(copy)) => Some(copy.offer().await),
            Some(Err(e)) => Some(Err(e)),
            None => None,
        })
    })
    .await
    .map_err(|e| e.to_string())??;

    let mut res = json!({
        "path": path,
        "bytesWritten": bytes_written,
        "versionSnapshotId": null,
    });
    match undo {
        Some(Ok(id)) => res["versionSnapshotId"] = json!(id),
        Some(Err(e)) => {
            res["warning"] = json!(format!(
                "The file was written, but no undo copy of its old content exists: {e}"
            ));
        }
        None => {}
    }
    Ok(res)
}

/// The replaced text, kept like an editor save (src/lib/fileEdits.ts): a version, and the `file.edit` history entry that
/// offers its restore. The "keep file versions" setting is the frontend's and is not known here.
struct UndoCopy {
    version_id: String,
    input: VersionInput,
}

impl UndoCopy {
    async fn keep(
        profile_id: String,
        host: String,
        path: String,
        before: &str,
        after: &str,
    ) -> CmdResult<Self> {
        let input = VersionInput {
            // One per write: a version session belongs to a single file and keeps its first `before`
            session_id: uuid::Uuid::new_v4().to_string(),
            profile_id: Some(profile_id),
            protocol: "sftp".into(),
            host,
            path,
            eol: sftp::detect_eol(before),
            bom: before.starts_with(BOM),
            before: before.to_owned(),
            after: after.to_owned(),
            sudo: false,
        };
        let version = vault::versions::versions_put(input.clone()).await?;
        Ok(Self {
            version_id: version.id,
            input,
        })
    }

    /// The write failed: the version then says that nothing changed.
    async fn void(mut self) {
        self.input.after = self.input.before.clone();
        let _ = vault::versions::versions_put(self.input).await;
    }

    async fn offer(self) -> CmdResult<String> {
        let VersionInput { host, path, .. } = &self.input;
        let label = path.rsplit('/').next().unwrap_or(path);
        let user_at_host = host.rsplit_once(':').map_or(host.as_str(), |(h, _)| h);
        let at = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |t| t.as_millis() as u64);
        vault::history_append(vec![json!({
            "id": uuid::Uuid::new_v4().to_string(),
            "at": at,
            "type": "file.edit",
            "label": label,
            "target": format!("{user_at_host}:{path}"),
            "restore": { "kind": "fileVersion", "versionId": self.version_id },
        })])
        .await?;
        Ok(self.version_id)
    }
}

async fn tool_tunnel_manage(
    app: &AppHandle,
    broker: &AgentBroker,
    args: &Value,
) -> CmdResult<Value> {
    match str_arg(args, "action").ok_or("action required: open | close | list")? {
        "list" => Ok(json!({ "tunnels": broker.list_tunnels() })),
        "close" => {
            let tid = str_arg(args, "tunnelId").ok_or("tunnelId required")?;
            broker.close_tunnel(app, tid).await?;
            Ok(json!({ "closed": tid }))
        }
        _ => Err("action must be open, close, or list".into()),
    }
}

async fn tool_tunnel_open(
    app: &AppHandle,
    broker: &AgentBroker,
    epoch: u64,
    client_name: &str,
    target: &Target,
    args: &Value,
) -> CmdResult<Value> {
    let remote_host = str_arg(args, "remoteHost")
        .unwrap_or("127.0.0.1")
        .to_owned();
    let port_arg = |name| {
        args.get(name)
            .and_then(Value::as_u64)
            .and_then(|p| u16::try_from(p).ok())
    };
    let remote_port = port_arg("remotePort")
        .filter(|&p| p >= 1)
        .ok_or("remotePort required (1..=65535)")?;
    let local_port = port_arg("localPort").unwrap_or(0);

    if target.needs_approval(broker, false, false)? {
        let detail = format!("127.0.0.1:{local_port} -> {remote_host}:{remote_port}");
        let request = ApprovalRequest {
            read_only: false,
            ..target.request(client_name, "tunnel", &detail)
        };
        broker.request_approval(app, request).await?;
    }
    let acquired = broker.pool().acquire_ssh(app, &target.profile).await?;
    let (fwd_id, actual_port) = forward::start_local_for_broker(
        app,
        &acquired.conn_id,
        acquired.in_use,
        local_port,
        remote_host.clone(),
        remote_port,
    )
    .await?;
    let info = BrokerTunnel {
        id: fwd_id.clone(),
        profile_id: target.profile.id.clone(),
        profile_name: target.profile.name.clone(),
        local_host: "127.0.0.1".into(),
        local_port: actual_port,
        remote_host,
        remote_port,
    };
    // Registered before the check: a kill after it finds the tunnel in the list.
    broker.register_tunnel(info.clone());
    if broker.kill_epoch() != epoch || !vault::is_unlocked() {
        let _ = broker.close_tunnel(app, &fwd_id).await;
        // Already taken off the list by the kill
        let _ = forward::stop_for_broker(&app.state(), fwd_id).await;
        return Err("err.broker.denied".into());
    }
    let _ = app.emit("broker-status-changed", ());
    Ok(json!({ "tunnel": info }))
}

pub async fn close_all_tunnels(app: &AppHandle, ids: Vec<String>) {
    let fwd_state = app.state::<ForwardState>();
    for id in ids {
        let _ = forward::stop_for_broker(&fwd_state, id).await;
    }
}

fn apply_patch_unique(cur: &str, old_text: &str, new_text: &str) -> CmdResult<String> {
    if old_text.is_empty() {
        return Err("patch.oldText must not be empty".into());
    }
    let Some(pos) = cur.find(old_text) else {
        return Err("patch.oldText not found in remote file".into());
    };
    if cur[pos + old_text.len()..].contains(old_text) {
        return Err(
            "patch.oldText is ambiguous (multiple occurrences in remote file); provide more surrounding context"
                .into(),
        );
    }
    let mut patched = String::with_capacity(cur.len() - old_text.len() + new_text.len());
    patched.push_str(&cur[..pos]);
    patched.push_str(new_text);
    patched.push_str(&cur[pos + old_text.len()..]);
    Ok(patched)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_profile(id: &str, jump: Option<&str>, no_jump: bool) -> ProfileInput {
        serde_json::from_value(json!({
            "id": id,
            "name": id,
            "group": null,
            "host": "192.0.2.1",
            "port": 22,
            "username": "root",
            "auth": "password",
            "keyPath": null,
            "jumpProfileId": jump,
            "noJump": no_jump,
        }))
        .unwrap()
    }

    #[test]
    fn remote_path_and_cwd_validation() {
        assert!(validate_remote_path("/var/log/syslog").is_ok());
        assert!(validate_remote_path("relative/path").is_err());
        assert!(validate_remote_path("/tmp/a\nb").is_err());
        assert!(validate_remote_path(&format!("/{}", "a".repeat(MAX_REMOTE_PATH_BYTES))).is_err());
        assert!(validate_exec_cwd("/var/www/app").is_ok());
        assert!(validate_exec_cwd("/var/www & id").is_err());
        assert!(validate_exec_cwd("/var/www;id").is_err());
        assert!(validate_exec_cwd("/var/www/$(id)").is_err());
    }

    #[test]
    fn append_capped_enforces_exact_limit_and_drops_subsequent_chunks() {
        let mut dst = Vec::new();
        let mut truncated = false;
        append_capped(&mut dst, b"hello", 8, &mut truncated);
        assert_eq!(dst, b"hello");
        assert!(!truncated);

        append_capped(&mut dst, b"123", 8, &mut truncated);
        assert_eq!(dst, b"hello123");
        assert!(!truncated);

        append_capped(&mut dst, b"overflow", 8, &mut truncated);
        assert_eq!(dst, b"hello123");
        assert!(truncated);

        let mut dst2 = Vec::new();
        let mut trunc2 = false;
        append_capped(&mut dst2, b"abcdef", 4, &mut trunc2);
        assert_eq!(dst2, b"abcd");
        assert!(trunc2);
    }

    #[test]
    fn apply_patch_unique_handles_unique_missing_ambiguous_and_empty() {
        assert_eq!(apply_patch_unique("a\nb\nc", "b", "B").unwrap(), "a\nB\nc");
        assert!(apply_patch_unique("a\nb\nc", "", "B").is_err());
        assert!(apply_patch_unique("a\nb\nc", "z", "B").is_err());
        let err = apply_patch_unique("x\nx\n", "x", "y").unwrap_err();
        assert!(err.contains("ambiguous"));
    }

    #[test]
    fn collect_secrets_for_chain_walks_jumps_terminates_on_cycles_and_respects_no_jump() {
        let mut payload = vault::Payload::empty();
        let p_target = test_profile("target", Some("hop1"), false);
        let p_hop1 = test_profile("hop1", Some("hop2"), false);
        let p_hop2 = test_profile("hop2", Some("hop1"), false); // cycle back to hop1
        payload.profiles = vec![p_target.clone(), p_hop1, p_hop2];
        payload
            .secrets
            .insert("target".into(), vault::Secret("pw-target".into()));
        payload
            .proxy_secrets
            .insert("target".into(), vault::Secret("proxy-target".into()));
        payload
            .totp
            .insert("hop1".into(), vault::Secret("totp-hop1".into()));
        payload
            .ssh_keys
            .insert("hop2".into(), vault::Secret("key-hop2".into()));

        let secrets: Vec<String> = collect_secrets_for_chain(&payload, &p_target)
            .into_iter()
            .map(|z| z.to_string())
            .collect();
        assert!(secrets.contains(&"pw-target".to_string()));
        assert!(secrets.contains(&"proxy-target".to_string()));
        assert!(secrets.contains(&"totp-hop1".to_string()));
        assert!(secrets.contains(&"key-hop2".to_string()));
        assert_eq!(secrets.len(), 4);

        // no_jump stops before walking hop1/hop2
        let p_direct = test_profile("target", Some("hop1"), true);
        let direct_secrets: Vec<String> = collect_secrets_for_chain(&payload, &p_direct)
            .into_iter()
            .map(|z| z.to_string())
            .collect();
        assert_eq!(direct_secrets.len(), 2);
        assert!(!direct_secrets.contains(&"totp-hop1".to_string()));
    }

    #[test]
    fn detect_eol_handles_lf_crlf_and_mixed() {
        assert!(matches!(sftp::detect_eol("a\nb\nc"), Eol::Lf));
        assert!(matches!(sftp::detect_eol("a\r\nb\r\n"), Eol::Crlf));
        assert!(matches!(sftp::detect_eol("a\r\nb\nc"), Eol::Mixed));
    }

    fn secrets(list: &[&str]) -> Vec<Zeroizing<String>> {
        list.iter().map(|s| Zeroizing::new(s.to_string())).collect()
    }

    #[test]
    fn a_secret_at_the_cut_of_exec_output_leaks_no_part() {
        let list = secrets(&["correct-horse-battery"]);
        let raw = format!("{}correct-horse-battery and more output", "a".repeat(10));
        for limit in 10..36 {
            let mut buf = Vec::new();
            let mut overflow = false;
            let max = limit + secret_overlap(&list);
            append_capped(&mut buf, raw.as_bytes(), max, &mut overflow);
            let (text, cut) = finish_output(buf, overflow, limit, true, &list);
            assert!(!text.contains("cor"), "{limit}: {text}");
            assert!(text.len() <= limit && cut, "{limit}: {text}");
        }
        let (text, cut) = finish_output(b"short".to_vec(), false, 1024, true, &list);
        assert_eq!((text.as_str(), cut), ("short", false));
    }

    #[test]
    fn a_file_window_is_capped_at_a_character() {
        let window = |content: String| ReadTextWindow {
            returned_lines: content.lines().count(),
            content,
            total_lines: Some(2),
            start_line: Some(1),
            truncated: false,
            file_bytes: 0,
            eol: Eol::Lf,
        };
        let long = "\u{20ac}".repeat(HARD_MAX_BYTES);
        let mut head = window(format!("first\n{long}"));
        cap_window(&mut head, false);
        assert!(
            head.content.starts_with("first\n\u{20ac}") && head.content.len() <= HARD_MAX_BYTES
        );
        assert!(head.truncated);
        let mut tail = window(format!("{long}\nlast"));
        cap_window(&mut tail, true);
        assert!(tail.content.ends_with("\u{20ac}\nlast") && tail.content.len() <= HARD_MAX_BYTES);
        let mut lines = window(format!("{long}\n{}", "b".repeat(HARD_MAX_BYTES)));
        cap_window(&mut lines, true);
        assert_eq!((lines.returned_lines, lines.start_line), (1, Some(2)));
    }

    #[test]
    fn an_edit_keeps_line_endings_and_bom() {
        let file = "\u{feff}a=1\r\nb=2\r\n";
        let patch = Edit::Patch {
            old: "a=1\nb=2",
            new: "a=1\nx=5\nb=2",
        };
        assert_eq!(
            patch.apply(Some(file)).unwrap(),
            "\u{feff}a=1\r\nx=5\r\nb=2\r\n"
        );
        assert_eq!(
            Edit::Full("n\nm\r\n").apply(Some(file)).unwrap(),
            "\u{feff}n\r\nm\r\n"
        );
        assert_eq!(Edit::Full("n\n").apply(Some("a\r\nb\n")).unwrap(), "n\n");
        assert_eq!(Edit::Full("n\n").apply(None).unwrap(), "n\n");
        assert!(patch.apply(None).is_err());
    }

    #[test]
    fn a_write_request_shows_what_a_full_write_replaces() {
        let target = Target {
            profile: test_profile("t", None, false),
            policy: AiAccessPolicy::Ask,
            jit: false,
            secrets: Vec::new(),
        };
        let file = |text: Option<&str>| RemoteText {
            real: "/f".into(),
            text: text.map(String::from),
        };
        let ask = |edit, file: Option<&RemoteText>| {
            let r = write_request(&target, "c", "write /f", false, edit, file);
            (r.replaces_file, r.diff_before, r.read_only)
        };
        let old = file(Some("old"));
        assert_eq!(
            ask(Edit::Full("n"), Some(&old)),
            (true, Some("old".into()), false)
        );
        assert_eq!(ask(Edit::Full("n"), None), (true, None, false));
        assert_eq!(
            ask(Edit::Full("n"), Some(&file(None))),
            (false, None, false)
        );
        let patch = Edit::Patch { old: "o", new: "n" };
        assert_eq!(ask(patch, Some(&old)), (false, Some("o".into()), false));
    }

    #[test]
    fn a_profile_name_must_be_unambiguous() {
        let named = |id: &str, name: &str| ProfileInput {
            name: name.into(),
            ..test_profile(id, None, false)
        };
        let list = [
            named("1", "Web"),
            named("2", "web"),
            named("3", "WEB"),
            named("Web", "db"),
        ];
        let id = |key: &str| find_profile(&list, key).map(|p| p.id.clone());
        assert_eq!(id("2").unwrap(), "2");
        assert_eq!(id("web").unwrap(), "2");
        assert_eq!(id("Web").unwrap(), "Web"); // an id wins over names
        assert_eq!(id("DB").unwrap(), "Web");
        assert!(
            id("wEb")
                .unwrap_err()
                .starts_with("err.broker.targetAmbiguous")
        );
        assert_eq!(id("none").unwrap_err(), "err.profile.notFound");
    }

    #[test]
    fn an_explicit_off_is_never_offered_just_in_time() {
        use AiAccessPolicy::{Ask, Off, Session};
        assert_eq!(effective_access(Some(Off), Off, true), None);
        assert_eq!(effective_access(Some(Off), Session, true), None);
        assert_eq!(effective_access(None, Off, true), Some((Ask, true)));
        assert_eq!(effective_access(None, Off, false), None);
        assert_eq!(
            effective_access(None, Session, true),
            Some((Session, false))
        );
    }

    #[test]
    fn replies_are_scrubbed_everywhere_and_the_summary_shows_the_command() {
        let mut reply = json!({ "entries": [{ "name": "backup-hunter22.tar" }], "total": 1 });
        scrub_value(&mut reply, &secrets(&["hunter22"]));
        assert_eq!(reply["entries"][0]["name"], "backup-[REDACTED].tar");

        let command = format!("{}echo {}", " ".repeat(600), "x".repeat(600));
        let summary = activity_summary("exec", &json!({ "command": command }));
        assert!(summary.starts_with("echo x") && summary.len() == SUMMARY_MAX_CHARS);
    }
}
