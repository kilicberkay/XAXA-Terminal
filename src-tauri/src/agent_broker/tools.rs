//! Concrete execution of the 6 XAXA Agent Broker MCP tools:
//! `list_targets`, `exec`, `read_file`, `list_files`, `write_file`, and `tunnel`.

use std::collections::HashSet;
use std::time::{Duration, Instant};

use russh::ChannelMsg;
use serde_json::{Value, json};
use tauri::{AppHandle, Emitter, Manager};
use zeroize::Zeroizing;

use crate::agent_broker::policy::{self, CommandClass};
use crate::agent_broker::protocol::strip_ansi;
use crate::agent_broker::{AgentBroker, ApprovalRequest, BrokerTunnel};
use crate::forward::{self, ForwardState};
use crate::profiles::{self, AiAccessPolicy, ProfileInput, Protocol};
use crate::sftp::{self, SftpState};
use crate::ssh::SshState;
use crate::types::CmdResult;
use crate::vault;
use crate::vault::versions::{Eol, VersionInput};

const DEFAULT_EXEC_TIMEOUT_SECS: u64 = 30;
const MAX_EXEC_TIMEOUT_SECS: u64 = 300;
const DEFAULT_MAX_BYTES: usize = 32 * 1024;
const HARD_MAX_BYTES: usize = 128 * 1024;
const MAX_REMOTE_PATH_BYTES: usize = 4096;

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

/// Lexically normalizes a POSIX path and checks whether writing to it touches a sensitive
/// authentication, privilege-escalation, cron, or shell-startup file.
fn is_sensitive_remote_path(path: &str) -> bool {
    let mut parts: Vec<&str> = Vec::new();
    for seg in path.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            s => parts.push(s),
        }
    }
    let norm = format!("/{}", parts.join("/"));
    let lower = norm.to_ascii_lowercase();
    let filename = parts.last().copied().unwrap_or("").to_ascii_lowercase();

    if matches!(
        filename.as_str(),
        "authorized_keys"
            | "authorized_keys2"
            | ".bashrc"
            | ".bash_profile"
            | ".bash_login"
            | ".profile"
            | ".zshrc"
            | ".zshenv"
            | ".zprofile"
            | ".cshrc"
    ) {
        return true;
    }
    if filename == "config"
        && parts.len() >= 2
        && parts[parts.len() - 2].eq_ignore_ascii_case(".ssh")
    {
        return true;
    }
    matches!(
        lower.as_str(),
        "/etc/sudoers"
            | "/etc/crontab"
            | "/etc/passwd"
            | "/etc/shadow"
            | "/etc/group"
            | "/etc/gshadow"
            | "/etc/profile"
            | "/etc/bash.bashrc"
            | "/etc/ssh/sshd_config"
            | "/etc/ld.so.preload"
    ) || lower.starts_with("/etc/sudoers.d/")
        || lower.starts_with("/etc/ssh/sshd_config.d/")
        || lower.starts_with("/etc/cron.")
        || lower.starts_with("/var/spool/cron/")
        || lower.starts_with("/etc/profile.d/")
        || lower.starts_with("/etc/pam.d/")
        || lower.starts_with("/etc/systemd/system/")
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

/// Resolves an accessible profile by exact `id` or case-insensitive `name` and collects its scrub secrets
/// in a single blocking vault read lock, returning `(resolved_profile, effective_policy, is_jit, secrets)`.
async fn resolve_profile_and_secrets(
    broker: &AgentBroker,
    target: &str,
) -> CmdResult<(ProfileInput, AiAccessPolicy, bool, Vec<Zeroizing<String>>)> {
    let key = target.trim().to_owned();
    if key.is_empty() {
        return Err("err.broker.targetRequired".into());
    }
    let default_policy = broker.default_policy();
    let jit_ask = broker.jit_ask();
    tokio::task::spawn_blocking(move || {
        vault::read(|d| {
            let found = d
                .profiles
                .iter()
                .find(|p| p.id == key)
                .or_else(|| {
                    d.profiles
                        .iter()
                        .find(|p| p.name.eq_ignore_ascii_case(&key))
                })
                .cloned()
                .ok_or_else(|| "err.profile.notFound".to_string())?;
            let effective = found.ai_access.unwrap_or(default_policy);
            let (policy, jit) = if effective == AiAccessPolicy::Off {
                if jit_ask {
                    (AiAccessPolicy::Ask, true)
                } else {
                    return Err("err.broker.accessDenied".into());
                }
            } else {
                (effective, false)
            };
            let resolved = profiles::resolve(d, found);
            let secrets = collect_secrets_for_chain(d, &resolved);
            Ok((resolved, policy, jit, secrets))
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

pub async fn dispatch_tool(
    app: &AppHandle,
    broker: &AgentBroker,
    client_name: &str,
    tool_name: &str,
    args: &Value,
) -> CmdResult<Value> {
    if !vault::is_unlocked() {
        return Err("err.vault.locked".into());
    }
    let started = Instant::now();
    let res = match tool_name {
        "list_targets" => tool_list_targets(app, broker).await,
        "exec" => tool_exec(app, broker, client_name, args).await,
        "read_file" => tool_read_file(app, broker, client_name, args).await,
        "list_files" => tool_list_files(app, broker, client_name, args).await,
        "write_file" => tool_write_file(app, broker, client_name, args).await,
        "tunnel" => tool_tunnel(app, broker, client_name, args).await,
        _ => Err(format!("Unknown tool: {tool_name}")),
    };
    let duration_ms = started.elapsed().as_millis() as u64;
    let target_label = args
        .get("target")
        .and_then(Value::as_str)
        .unwrap_or("-")
        .to_owned();
    let summary = match tool_name {
        "exec" => args
            .get("command")
            .and_then(Value::as_str)
            .unwrap_or("")
            .chars()
            .take(120)
            .collect::<String>(),
        "read_file" | "list_files" | "write_file" => args
            .get("path")
            .and_then(Value::as_str)
            .unwrap_or("/")
            .chars()
            .take(120)
            .collect::<String>(),
        "tunnel" => args
            .get("action")
            .and_then(Value::as_str)
            .unwrap_or("list")
            .to_owned(),
        _ => String::new(),
    };
    broker.record_activity(
        app,
        client_name,
        &target_label,
        tool_name,
        &summary,
        res.is_ok(),
        duration_ms,
    );
    res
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
                    let effective = p.ai_access.unwrap_or(default_policy);
                    if effective == AiAccessPolicy::Off && !jit {
                        return None;
                    }
                    let access_label = if effective == AiAccessPolicy::Off {
                        json!("ask-jit")
                    } else {
                        json!(effective)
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

async fn tool_exec(
    app: &AppHandle,
    broker: &AgentBroker,
    client_name: &str,
    args: &Value,
) -> CmdResult<Value> {
    let target = args
        .get("target")
        .and_then(Value::as_str)
        .ok_or("err.broker.targetRequired")?;
    let command = args
        .get("command")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or("err.broker.commandRequired")?;
    if command.len() > 8192 {
        return Err("err.broker.commandTooLong".into());
    }
    let cwd = match args
        .get("cwd")
        .and_then(Value::as_str)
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

    let (profile, effective_policy, is_jit, secrets) =
        resolve_profile_and_secrets(broker, target).await?;
    if profile.protocol != Protocol::Ssh {
        return Err("err.broker.sshOnly".into());
    }

    let class = policy::classify_command(command);
    let has_lease = broker.has_active_lease(&profile.id);
    let is_read_only = class == CommandClass::ReadOnly;
    let ask = policy::needs_approval(
        effective_policy,
        is_read_only,
        class == CommandClass::Risky,
        has_lease,
    )?;
    if ask {
        let detail = if let Some(dir) = cwd {
            format!("(in {dir}) {command}")
        } else {
            command.to_owned()
        };
        broker
            .request_approval(
                app,
                ApprovalRequest {
                    client: client_name,
                    profile_id: &profile.id,
                    profile_name: &profile.name,
                    profile_color: profile.color.clone(),
                    profile_tags: profile.tags.clone(),
                    tool: "exec",
                    detail: &detail,
                    risky: class == CommandClass::Risky,
                    jit: is_jit,
                    read_only: is_read_only,
                    diff_before: None,
                    diff_after: None,
                },
            )
            .await?;
    }

    let full_cmd = if let Some(dir) = cwd {
        let quoted = format!("'{}'", dir.replace('\'', "'\\''"));
        format!("cd {quoted} && {command}")
    } else {
        command.to_owned()
    };

    let started = Instant::now();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(timeout_secs);

    // Open exec channel; if a pooled connection went stale, evict and retry once on a fresh handle.
    let profile_id = profile.id.clone();
    let mut acquired = broker.pool().acquire_ssh(app, profile.clone()).await?;
    let mut ch = match tokio::time::timeout_at(deadline, acquired.handle.channel_open_session())
        .await
        .map_err(|_| "err.broker.timeout".to_string())?
    {
        Ok(c) => c,
        Err(first_err) if !acquired.reused_tab => {
            broker.pool().evict(app, &profile_id, &acquired.conn_id);
            acquired = broker.pool().acquire_ssh(app, profile).await?;
            tokio::time::timeout_at(deadline, acquired.handle.channel_open_session())
                .await
                .map_err(|_| "err.broker.timeout".to_string())?
                .map_err(|_| crate::err!("err.ssh.channel", error = first_err))?
        }
        Err(e) => return Err(crate::err!("err.ssh.channel", error = e)),
    };

    tokio::time::timeout_at(deadline, ch.exec(true, full_cmd.as_bytes()))
        .await
        .map_err(|_| "err.broker.timeout".to_string())?
        .map_err(|e| crate::err!("err.ssh.channel", error = e))?;

    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    let mut truncated = false;
    let mut discarded_bytes: usize = 0;
    let max_discard = max_bytes.saturating_mul(4).max(256 * 1024);
    let mut exit_code: Option<u32> = None;
    let mut exit_signal: Option<String> = None;
    let mut timed_out = false;

    loop {
        match tokio::time::timeout_at(deadline, ch.wait()).await {
            Ok(Some(ChannelMsg::Data { data })) => {
                discarded_bytes = discarded_bytes.saturating_add(append_capped(
                    &mut stdout,
                    &data,
                    max_bytes,
                    &mut truncated,
                ));
                if discarded_bytes >= max_discard {
                    break;
                }
            }
            Ok(Some(ChannelMsg::ExtendedData { data, ext: 1 })) => {
                discarded_bytes = discarded_bytes.saturating_add(append_capped(
                    &mut stderr,
                    &data,
                    max_bytes / 2,
                    &mut truncated,
                ));
                if discarded_bytes >= max_discard {
                    break;
                }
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
            // Do NOT break on `ChannelMsg::Eof`: OpenSSH often sends `Eof` before `ExitStatus` + `Close`.
            Ok(Some(ChannelMsg::Close)) | Ok(None) => break,
            Ok(Some(_)) => {}
            Err(_) => {
                timed_out = true;
                break;
            }
        }
    }
    let _ = tokio::time::timeout(Duration::from_secs(1), ch.close()).await;

    let mut out_str = String::from_utf8(stdout)
        .unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned());
    let mut err_str = String::from_utf8(stderr)
        .unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned());
    if strip {
        out_str = strip_ansi(&out_str);
        err_str = strip_ansi(&err_str);
    }
    let secret_refs: Vec<&str> = secrets.iter().map(|s| s.as_str()).collect();
    out_str = policy::scrub_secrets_owned(out_str, &secret_refs);
    err_str = policy::scrub_secrets_owned(err_str, &secret_refs);

    let mut result = json!({
        "exitCode": exit_code,
        "stdout": out_str,
        "stderr": err_str,
        "truncated": truncated,
        "timedOut": timed_out,
        "durationMs": started.elapsed().as_millis() as u64,
        "reusedTab": acquired.reused_tab,
    });
    if let Some(sig) = exit_signal {
        result["exitSignal"] = json!(sig);
    }
    Ok(result)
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

/// Detects EOL style in a single zero-allocation byte pass.
fn detect_eol(text: &str) -> Eol {
    let bytes = text.as_bytes();
    let mut has_crlf = false;
    let mut has_lf = false;
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\n' {
            if i > 0 && bytes[i - 1] == b'\r' {
                has_crlf = true;
            } else {
                has_lf = true;
            }
            if has_crlf && has_lf {
                return Eol::Mixed;
            }
        }
        i += 1;
    }
    if has_crlf { Eol::Crlf } else { Eol::Lf }
}

async fn tool_read_file(
    app: &AppHandle,
    broker: &AgentBroker,
    client_name: &str,
    args: &Value,
) -> CmdResult<Value> {
    let target = args
        .get("target")
        .and_then(Value::as_str)
        .ok_or("err.broker.targetRequired")?;
    let raw_path = args
        .get("path")
        .and_then(Value::as_str)
        .ok_or("err.fs.invalidPath")?;
    let path = validate_remote_path(raw_path)?;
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

    let (profile, effective_policy, is_jit, secrets) =
        resolve_profile_and_secrets(broker, target).await?;
    if profile.protocol != Protocol::Ssh {
        return Err("err.broker.unsupportedProtocol".into());
    }
    let has_lease = broker.has_active_lease(&profile.id);
    if policy::needs_approval(effective_policy, true, false, has_lease)? {
        broker
            .request_approval(
                app,
                ApprovalRequest {
                    client: client_name,
                    profile_id: &profile.id,
                    profile_name: &profile.name,
                    profile_color: profile.color.clone(),
                    profile_tags: profile.tags.clone(),
                    tool: "read_file",
                    detail: path,
                    risky: false,
                    jit: is_jit,
                    read_only: true,
                    diff_before: None,
                    diff_after: None,
                },
            )
            .await?;
    }

    let acquired = broker.pool().acquire_ssh(app, profile).await?;
    let ssh_state = app.state::<SshState>();
    let sftp_state = app.state::<SftpState>();
    let window = sftp::read_text_window_on(
        &ssh_state,
        &sftp_state,
        &acquired.conn_id,
        path,
        tail_lines,
        offset_lines,
        max_lines,
    )
    .await?;

    let secret_refs: Vec<&str> = secrets.iter().map(|s| s.as_str()).collect();
    let content = policy::scrub_secrets_owned(window.content, &secret_refs);
    let mut res = json!({
        "path": path,
        "returnedLines": window.returned_lines,
        "truncated": window.truncated,
        "content": content,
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

async fn tool_list_files(
    app: &AppHandle,
    broker: &AgentBroker,
    client_name: &str,
    args: &Value,
) -> CmdResult<Value> {
    let target = args
        .get("target")
        .and_then(Value::as_str)
        .ok_or("err.broker.targetRequired")?;
    let raw_path = args
        .get("path")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("/");
    let path = validate_remote_path(raw_path)?;
    let limit = args
        .get("limit")
        .and_then(Value::as_u64)
        .unwrap_or(200)
        .clamp(1, 500) as usize;

    let (profile, effective_policy, is_jit, _secrets) =
        resolve_profile_and_secrets(broker, target).await?;
    if profile.protocol != Protocol::Ssh {
        return Err("err.broker.unsupportedProtocol".into());
    }
    let has_lease = broker.has_active_lease(&profile.id);
    if policy::needs_approval(effective_policy, true, false, has_lease)? {
        broker
            .request_approval(
                app,
                ApprovalRequest {
                    client: client_name,
                    profile_id: &profile.id,
                    profile_name: &profile.name,
                    profile_color: profile.color.clone(),
                    profile_tags: profile.tags.clone(),
                    tool: "list_files",
                    detail: path,
                    risky: false,
                    jit: is_jit,
                    read_only: true,
                    diff_before: None,
                    diff_after: None,
                },
            )
            .await?;
    }

    let acquired = broker.pool().acquire_ssh(app, profile).await?;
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

async fn tool_write_file(
    app: &AppHandle,
    broker: &AgentBroker,
    client_name: &str,
    args: &Value,
) -> CmdResult<Value> {
    let target = args
        .get("target")
        .and_then(Value::as_str)
        .ok_or("err.broker.targetRequired")?;
    let raw_path = args
        .get("path")
        .and_then(Value::as_str)
        .ok_or("err.fs.invalidPath")?;
    let path = validate_remote_path(raw_path)?;
    let direct_content = args.get("content").and_then(Value::as_str);
    let patch_obj = args.get("patch").and_then(Value::as_object);
    if direct_content.is_some() == patch_obj.is_some() {
        return Err("Specify exactly one of `content` or `patch`".into());
    }
    if let Some(patch) = patch_obj {
        let old_text = patch
            .get("oldText")
            .and_then(Value::as_str)
            .ok_or("patch.oldText required")?;
        if old_text.is_empty() {
            return Err("patch.oldText must not be empty".into());
        }
        if patch.get("newText").and_then(Value::as_str).is_none() {
            return Err("patch.newText required".into());
        }
    }

    let (profile, effective_policy, is_jit, _secrets) =
        resolve_profile_and_secrets(broker, target).await?;
    if profile.protocol != Protocol::Ssh {
        return Err("err.broker.unsupportedProtocol".into());
    }
    let has_lease = broker.has_active_lease(&profile.id);
    let risky = is_sensitive_remote_path(path);
    let detail = if patch_obj.is_some() {
        format!("patch {path}")
    } else {
        format!("write {path}")
    };
    let diff_before = patch_obj
        .and_then(|p| p.get("oldText"))
        .and_then(Value::as_str)
        .map(|s| s.chars().take(4001).collect());
    let diff_after = patch_obj
        .and_then(|p| p.get("newText"))
        .and_then(Value::as_str)
        .map(|s| s.chars().take(4001).collect())
        .or_else(|| direct_content.map(|c| c.chars().take(4001).collect()));

    // File writes are always mutating; sensitive system/auth paths are flagged `risky` (always prompt).
    if policy::needs_approval(effective_policy, false, risky, has_lease)? {
        broker
            .request_approval(
                app,
                ApprovalRequest {
                    client: client_name,
                    profile_id: &profile.id,
                    profile_name: &profile.name,
                    profile_color: profile.color.clone(),
                    profile_tags: profile.tags.clone(),
                    tool: "write_file",
                    detail: &detail,
                    risky,
                    jit: is_jit,
                    read_only: false,
                    diff_before,
                    diff_after,
                },
            )
            .await?;
    }

    let host_label = format!("{}@{}:{}", profile.username, profile.host, profile.port);
    let profile_id = profile.id.clone();
    let acquired = broker.pool().acquire_ssh(app, profile).await?;
    let ssh_state = app.state::<SshState>();
    let sftp_state = app.state::<SftpState>();

    // Read existing content first; only `err.fs.notFound` means new file (propagate binary/tooBig/IO errors).
    let before = match sftp::read_text_on(&ssh_state, &sftp_state, &acquired.conn_id, path).await {
        Ok(text) => Some(text),
        Err(e) if e == "err.fs.notFound" || e.starts_with("err.fs.notFound|") => None,
        Err(e) => return Err(e),
    };

    let after = if let Some(c) = direct_content {
        c.to_owned()
    } else {
        let patch = patch_obj.unwrap();
        let old_text = patch.get("oldText").and_then(Value::as_str).unwrap();
        let new_text = patch.get("newText").and_then(Value::as_str).unwrap();
        let cur = before
            .as_deref()
            .ok_or("Cannot patch file: remote file does not exist")?;
        apply_patch_unique(cur, old_text, new_text)?
    };

    // Pass `expected_baseline` when overwriting/patching an existing file so concurrent changes fail with conflict.
    sftp::write_text_on(
        &ssh_state,
        &sftp_state,
        &acquired.conn_id,
        path,
        &after,
        before.as_deref(),
    )
    .await?;

    let bytes_written = after.len();
    // Automatic encrypted snapshot in XAXA's `versions/` store so edits are one-click reversible.
    let mut snapshot_id: Option<String> = None;
    if let Some(prev) = before {
        let eol = detect_eol(&prev);
        let input = VersionInput {
            session_id: format!("agent-broker:{client_name}"),
            profile_id: Some(profile_id),
            protocol: "sftp".into(),
            host: host_label,
            path: path.to_owned(),
            before: prev,
            after,
            sudo: false,
            eol,
            bom: false,
        };
        if let Ok(meta) = vault::versions::versions_put(input).await {
            snapshot_id = Some(meta.id);
        }
    }

    Ok(json!({
        "path": path,
        "bytesWritten": bytes_written,
        "versionSnapshotId": snapshot_id,
    }))
}

async fn tool_tunnel(
    app: &AppHandle,
    broker: &AgentBroker,
    client_name: &str,
    args: &Value,
) -> CmdResult<Value> {
    let action = args
        .get("action")
        .and_then(Value::as_str)
        .ok_or("action required: open | close | list")?;
    match action {
        "list" => Ok(json!({ "tunnels": broker.list_tunnels() })),
        "close" => {
            let tid = args
                .get("tunnelId")
                .and_then(Value::as_str)
                .ok_or("tunnelId required")?;
            broker.close_tunnel(app, tid).await?;
            Ok(json!({ "closed": tid }))
        }
        "open" => {
            let target = args
                .get("target")
                .and_then(Value::as_str)
                .ok_or("err.broker.targetRequired")?;
            let remote_host = args
                .get("remoteHost")
                .and_then(Value::as_str)
                .unwrap_or("127.0.0.1")
                .to_owned();
            let remote_port = args
                .get("remotePort")
                .and_then(Value::as_u64)
                .and_then(|p| u16::try_from(p).ok())
                .filter(|&p| p >= 1)
                .ok_or("remotePort required (1..=65535)")?;
            let local_port = args
                .get("localPort")
                .and_then(Value::as_u64)
                .and_then(|p| u16::try_from(p).ok())
                .unwrap_or(0);

            let (profile, effective_policy, is_jit, _secrets) =
                resolve_profile_and_secrets(broker, target).await?;
            if profile.protocol != Protocol::Ssh {
                return Err("err.broker.sshOnly".into());
            }
            let has_lease = broker.has_active_lease(&profile.id);
            let detail = format!("127.0.0.1:{local_port} -> {remote_host}:{remote_port}");
            if policy::needs_approval(effective_policy, false, false, has_lease)? {
                broker
                    .request_approval(
                        app,
                        ApprovalRequest {
                            client: client_name,
                            profile_id: &profile.id,
                            profile_name: &profile.name,
                            profile_color: profile.color.clone(),
                            profile_tags: profile.tags.clone(),
                            tool: "tunnel",
                            detail: &detail,
                            risky: false,
                            jit: is_jit,
                            read_only: false,
                            diff_before: None,
                            diff_after: None,
                        },
                    )
                    .await?;
            }
            let profile_name = profile.name.clone();
            let profile_id = profile.id.clone();
            let epoch = broker.kill_epoch();
            let acquired = broker.pool().acquire_ssh(app, profile).await?;
            let (fwd_id, actual_port) = forward::start_local_for_broker(
                app,
                &acquired.conn_id,
                local_port,
                remote_host.clone(),
                remote_port,
            )
            .await?;
            if broker.kill_epoch() != epoch || !vault::is_unlocked() {
                let fwd_state = app.state::<ForwardState>();
                let _ = forward::stop_for_broker(&fwd_state, fwd_id).await;
                return Err("err.broker.denied".into());
            }
            let info = BrokerTunnel {
                id: fwd_id.clone(),
                profile_id,
                profile_name,
                local_host: "127.0.0.1".into(),
                local_port: actual_port,
                remote_host,
                remote_port,
            };
            broker.register_tunnel(info.clone());
            let _ = app.emit("broker-status-changed", ());
            Ok(json!({ "tunnel": info }))
        }
        _ => Err("action must be open, close, or list".into()),
    }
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
    fn sensitive_remote_paths_are_detected() {
        assert!(is_sensitive_remote_path("/home/alice/.ssh/authorized_keys"));
        assert!(is_sensitive_remote_path("/home/alice/.ssh/config"));
        assert!(is_sensitive_remote_path("/home/alice/.SSH/CONFIG"));
        assert!(is_sensitive_remote_path("/etc/ssh/sshd_config.d/99-custom.conf"));
        assert!(is_sensitive_remote_path("/etc/ld.so.preload"));
        assert!(is_sensitive_remote_path("/etc/sudoers.d/wheel"));
        assert!(is_sensitive_remote_path("/etc/cron.d/backup"));
        assert!(is_sensitive_remote_path("/var/spool/cron/crontabs/root"));
        assert!(is_sensitive_remote_path("/etc/systemd/system/backdoor.service"));
        assert!(is_sensitive_remote_path("/etc/a/../sudoers"));
        assert!(is_sensitive_remote_path("/tmp/../../etc/shadow"));
        assert!(is_sensitive_remote_path("/ETC/SUDOERS"));
        assert!(is_sensitive_remote_path("/root/.bashrc"));
        assert!(!is_sensitive_remote_path("/var/www/app/config.yaml"));
        assert!(!is_sensitive_remote_path("/var/www/app/config"));
        assert!(!is_sensitive_remote_path("/etc/nginx/sites-available/app.conf"));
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
        assert_eq!(
            apply_patch_unique("a\nb\nc", "b", "B").unwrap(),
            "a\nB\nc"
        );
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
        payload.secrets.insert("target".into(), vault::Secret("pw-target".into()));
        payload.proxy_secrets.insert("target".into(), vault::Secret("proxy-target".into()));
        payload.totp.insert("hop1".into(), vault::Secret("totp-hop1".into()));
        payload.ssh_keys.insert("hop2".into(), vault::Secret("key-hop2".into()));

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
        assert!(matches!(detect_eol("a\nb\nc"), Eol::Lf));
        assert!(matches!(detect_eol("a\r\nb\r\n"), Eol::Crlf));
        assert!(matches!(detect_eol("a\r\nb\nc"), Eol::Mixed));
    }
}
