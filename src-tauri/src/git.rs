//! Git HEAD of a local folder (project grouping), read straight from `.git`; the ahead/behind counts, the
//! working-tree changes and worktrees run git (`git -C <root> …`, or `wsl.exe -d <distro> --exec … git` inside
//! WSL, never through 9P).
//!
//! The folder comes from terminal output (OSC 7), so it is untrusted: only plain absolute local paths are
//! read. A UNC path is never taken from the caller (opening `\\host\share` leaks NTLM credentials);
//! the only UNC paths touched are `\\wsl.localhost\<detected distro>\…` built here. git gets only the
//! normalized root built from a validated path, as one argv element, without a shell.
//!
//! The repository itself may be hostile (an unpacked archive) and git reads its `.git/config`. rev-list runs
//! no hooks and no fsmonitor (checked; `core.fsmonitor=false` anyway), but in a partial clone a missing
//! object starts a lazy fetch, which runs repo-configured commands (`core.sshCommand`, `remote.*.uploadpack`,
//! `git-remote-<x>`) even under `-c protocol.allow=never` (a repo's `protocol.<x>.allow` wins). So
//! `GIT_ALLOW_PROTOCOL` (overrides all config) allows no transport and `GIT_NO_LAZY_FETCH` turns it off.
use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::{Arc, Condvar, LazyLock, Mutex};
use std::time::{Duration, Instant, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Runtime, State};

use crate::types::{CmdResult, ReadCappedErr};

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GitHead {
    /// Repository folder, in the caller's namespace (a Linux path for WSL)
    pub root: String,
    /// Checked-out branch; None when HEAD is detached
    pub branch: Option<String>,
    /// Short commit id (7) of a detached HEAD
    pub sha: Option<String>,
    /// Commits on the branch but not on its upstream, as of the last fetch; None when unknown
    pub ahead: Option<u32>,
    /// Commits on the upstream but not on the branch, as of the last fetch; None when unknown
    pub behind: Option<u32>,
    /// Main repository folder when this is a linked worktree (`git worktree add`), None otherwise
    pub worktree_of: Option<String>,
    /// In-progress repository operation (`merging`, `rebasing`, `cherry-picking`, `reverting`), None when normal
    pub state: Option<String>,
}

/// Folders checked from the start folder upwards.
const MAX_DEPTH: usize = 64;
/// `HEAD` and a `.git` file are one line; anything larger is not one.
const MAX_FILE: u64 = 4096;

/// A validated absolute path: a drive letter (Windows) or none (Unix / WSL), and normalized components.
#[derive(Clone, Debug, PartialEq)]
struct Loc {
    drive: Option<char>,
    parts: Vec<String>,
}

/// How paths are read: a Linux path inside a WSL distro, a Windows path, or a Unix path.
struct Ns<'a> {
    distro: Option<&'a str>,
    /// The host is Windows (WSL paths are read through Windows paths)
    windows: bool,
}

impl Ns<'_> {
    fn windows_style(&self) -> bool {
        self.windows && self.distro.is_none()
    }

    /// An absolute path, or None (relative, UNC, device, `..`, control characters).
    fn parse(&self, path: &str) -> Option<Loc> {
        let (drive, rest) = if self.windows_style() {
            match path.as_bytes() {
                [d, b':', b'\\' | b'/', ..] if d.is_ascii_alphabetic() => (Some(*d), &path[3..]),
                // Git Bash: /c/rest
                [b'/', d, next @ ..]
                    if d.is_ascii_alphabetic() && matches!(next.first(), None | Some(b'/')) =>
                {
                    (Some(*d), &path[2..])
                }
                _ => return None,
            }
        } else {
            let rest = path.strip_prefix('/')?;
            // "//host/share"
            if rest.starts_with('/') {
                return None;
            }
            (None, rest)
        };
        let mut loc = Loc {
            drive: drive.map(|d| d.to_ascii_uppercase() as char),
            parts: Vec::new(),
        };
        self.push(&mut loc, rest, false)?;
        Some(loc)
    }

    /// Appends a relative path; `..` only where allowed and never above the root.
    fn push(&self, loc: &mut Loc, rel: &str, allow_up: bool) -> Option<()> {
        let seps: &[char] = if self.windows_style() {
            &['/', '\\']
        } else {
            &['/']
        };
        for p in rel.split(seps) {
            match p {
                "" | "." => {}
                ".." if allow_up => {
                    loc.parts.pop()?;
                }
                // Windows drops trailing dots and spaces (".. " is ".."); ':' is a stream or drive.
                _ if p.trim_end_matches(['.', ' ']).is_empty()
                    || p.chars().any(char::is_control)
                    || (self.windows && p.contains(['\\', ':'])) =>
                {
                    return None;
                }
                _ => loc.parts.push(p.to_owned()),
            }
        }
        Some(())
    }

    /// The path the host reads: WSL `/mnt/<x>/…` goes to the Windows drive (not through 9P).
    fn host(&self, loc: &Loc) -> PathBuf {
        let p = &loc.parts;
        PathBuf::from(match (loc.drive, self.distro) {
            (Some(d), _) => format!("{d}:\\{}", p.join("\\")),
            (None, Some(distro)) => match p.as_slice() {
                [mnt, d, rest @ ..]
                    if mnt == "mnt" && d.len() == 1 && d.as_bytes()[0].is_ascii_lowercase() =>
                {
                    format!("{}:\\{}", d.to_ascii_uppercase(), rest.join("\\"))
                }
                _ => format!("\\\\wsl.localhost\\{distro}\\{}", p.join("\\")),
            },
            (None, None) => format!("/{}", p.join("/")),
        })
    }

    fn display(&self, loc: &Loc) -> String {
        match loc.drive {
            Some(d) => format!("{d}:\\{}", loc.parts.join("\\")),
            None => format!("/{}", loc.parts.join("/")),
        }
    }

    /// Resolves a relative or absolute path inside a `.git` or `commondir` file against `base`.
    fn resolve_target(&self, base: &Loc, target: &str) -> Option<Loc> {
        let target = target.trim();
        if target.is_empty() {
            return None;
        }
        if target.starts_with(['/', '\\']) || target.contains(':') {
            return self.parse(target);
        }
        let mut loc = base.clone();
        self.push(&mut loc, target, true)?;
        Some(loc)
    }

    /// `gitdir: <path>` of a worktree or submodule `.git` file; relative to the folder holding it.
    fn gitdir(&self, base: &Loc, file: &str) -> Option<Loc> {
        let target = file.strip_prefix("gitdir:")?.trim();
        self.resolve_target(base, target)
    }

    /// Common git dir and main repository root of a linked worktree (via its `commondir` file).
    /// Returns `(common_git_dir_loc, worktree_of)`: for a bare-repo worktree, `worktree_of` is None
    /// while `common_git_dir_loc` still points to the bare repository so config cache and removal work.
    fn worktree_common(
        &self,
        loc: &Loc,
        git_dir_loc: &Loc,
        git_dir: &std::path::Path,
    ) -> Option<(Loc, Option<String>)> {
        let commondir = read_small(&git_dir.join("commondir"))?;
        let common_loc = self.resolve_target(git_dir_loc, &commondir)?;
        if common_loc.parts.last().map(String::as_str) == Some(".git") {
            let mut main_loc = common_loc.clone();
            main_loc.parts.pop();
            let parent = (&main_loc != loc).then(|| self.display(&main_loc));
            Some((common_loc, parent))
        } else {
            // Bare repository worktree: commondir points straight at the bare repo directory.
            Some((common_loc, None))
        }
    }

    /// The repository folder holding `path` (searched upwards), its git dir (as the host reads it),
    /// its optional common git dir (for linked worktrees, including bare repos), and the main repository folder.
    fn repo_info(&self, path: &str) -> Option<(Loc, PathBuf, Option<Loc>, Option<String>)> {
        let mut loc = self.parse(path)?;
        for _ in 0..MAX_DEPTH {
            let dot_git = self.host(&loc).join(".git");
            if let Ok(meta) = std::fs::metadata(&dot_git) {
                let (git_dir, common_loc, worktree_of) = if meta.is_dir() {
                    (dot_git, None, None)
                } else {
                    let git_dir_loc = self.gitdir(&loc, &read_small(&dot_git)?)?;
                    let git_dir = self.host(&git_dir_loc);
                    let (common_loc, parent) =
                        match self.worktree_common(&loc, &git_dir_loc, &git_dir) {
                            Some((c, p)) => (Some(c), p),
                            None => (None, None),
                        };
                    (git_dir, common_loc, parent)
                };
                return Some((loc, git_dir, common_loc, worktree_of));
            }
            loc.parts.pop()?;
        }
        None
    }

    fn head(&self, path: &str) -> Option<GitHead> {
        let (loc, git_dir, _common_loc, worktree_of) = self.repo_info(path)?;
        let mut h = parse_head(self.display(&loc), &read_small(&git_dir.join("HEAD"))?);
        h.worktree_of = worktree_of;
        h.state = repo_state(&git_dir);
        Some(h)
    }
}

fn repo_state(git_dir: &std::path::Path) -> Option<String> {
    if git_dir.join("rebase-merge").is_dir() || git_dir.join("rebase-apply").is_dir() {
        Some("rebasing".into())
    } else if git_dir.join("MERGE_HEAD").is_file() {
        Some("merging".into())
    } else if git_dir.join("CHERRY_PICK_HEAD").is_file() {
        Some("cherry-picking".into())
    } else if git_dir.join("REVERT_HEAD").is_file() {
        Some("reverting".into())
    } else {
        None
    }
}

fn read_small(path: &std::path::Path) -> Option<String> {
    String::from_utf8(crate::types::read_bytes_capped(path, MAX_FILE).ok()?).ok()
}

fn parse_head(root: String, head: &str) -> GitHead {
    let head = head.trim();
    let (branch, sha) = if let Some(r) = head.strip_prefix("ref:") {
        let r = r.trim();
        let name = r.strip_prefix("refs/heads/").unwrap_or(r);
        (
            (!name.is_empty() && !name.chars().any(char::is_control)).then(|| name.to_owned()),
            None,
        )
    } else if matches!(head.len(), 40 | 64) && head.bytes().all(|b| b.is_ascii_hexdigit()) {
        (None, Some(head[..7].to_owned()))
    } else {
        (None, None)
    };
    GitHead {
        root,
        branch,
        sha,
        ahead: None,
        behind: None,
        worktree_of: None,
        state: None,
    }
}

/// (ahead, behind), None when unknown.
type Counts = Option<(u32, u32)>;
/// (distro, root, branch)
type CountKey = (Option<String>, String, String);

const COUNT_TIMEOUT: Duration = Duration::from_secs(2);
const COUNT_OUT_MAX: u64 = 256;
/// Shorter than the frontend's per-repository wait between lookups (HEAD_DEBOUNCE_MS, 1.5 s), so every lookup it
/// makes after a commit, fetch or push counts again; the cache only merges lookups of several panes and windows.
/// shortcut: a lookup within 1 s of another one gets its counts; key on the HEAD and upstream commits if that shows.
const COUNT_TTL: Duration = Duration::from_millis(1000);
const COUNT_CACHE_MAX: usize = 256;
const COUNT_ENV: [(&str, &str); 6] = [
    ("GIT_OPTIONAL_LOCKS", "0"),
    ("GIT_TERMINAL_PROMPT", "0"),
    ("LC_ALL", "C"),
    ("GIT_ALLOW_PROTOCOL", "none"),
    ("GIT_NO_LAZY_FETCH", "1"),
    ("GIT_LFS_SKIP_SMUDGE", "1"),
];
const COUNT_ARGS: [&str; 6] = [
    "-c",
    "core.fsmonitor=false",
    "rev-list",
    "--left-right",
    "--count",
    "HEAD...@{upstream}",
];

/// The count command for a validated `root`; `wsl`: (wsl.exe, detected distro). Windows variables do not
/// reach WSL processes, so there the environment is set by `env` inside the distro.
fn count_command(root: &str, wsl: Option<(&str, &str)>) -> Command {
    let mut cmd = base_command(root, wsl);
    cmd.args(COUNT_ARGS);
    cmd
}

/// Environment variables that redirect where git reads or writes; the app always passes an explicit root.
fn clear_git_env(cmd: &mut Command) {
    for key in [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_COMMON_DIR",
        "GIT_INDEX_FILE",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    ] {
        cmd.env_remove(key);
    }
}

/// `git -C <root>` with COUNT_ENV, natively or inside the WSL distro (see `count_command`).
/// `--cd /`: wsl.exe translates the app's own folder otherwise, and says so on stderr when it cannot (a mapped drive).
fn base_command(root: &str, wsl: Option<(&str, &str)>) -> Command {
    let mut cmd = match wsl {
        Some((exe, distro)) => {
            let mut cmd = Command::new(exe);
            cmd.args(["-d", distro, "--cd", "/", "--exec", "/usr/bin/env"])
                .args(COUNT_ENV.map(|(k, v)| format!("{k}={v}")))
                .arg("git");
            cmd
        }
        None => {
            let mut cmd = Command::new("git");
            clear_git_env(&mut cmd);
            cmd.envs(COUNT_ENV);
            cmd
        }
    };
    cmd.arg("-C").arg(root);
    cmd
}

/// Maximum concurrent git subprocesses across the app (prevents process storms on window focus).
const MAX_CONCURRENT_GIT: usize = 6;
static GIT_GATE: LazyLock<(Mutex<usize>, Condvar)> =
    LazyLock::new(|| (Mutex::new(0), Condvar::new()));

struct GitPermit;

impl GitPermit {
    fn acquire() -> Self {
        let (lock, cv) = &*GIT_GATE;
        let mut active = lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        while *active >= MAX_CONCURRENT_GIT {
            active = cv
                .wait(active)
                .unwrap_or_else(std::sync::PoisonError::into_inner);
        }
        *active += 1;
        GitPermit
    }
}

impl Drop for GitPermit {
    fn drop(&mut self) {
        let (lock, cv) = &*GIT_GATE;
        let mut active = lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        *active = active.saturating_sub(1);
        cv.notify_one();
    }
}

/// Runs the count; None on any failure (git missing, no upstream, timeout). A WSL run killed on timeout may
/// leave its git running inside the distro until it ends by itself.
fn run_count(mut cmd: Command) -> Counts {
    let _permit = GitPermit::acquire();
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = cmd.spawn().ok()?;
    // shortcut: output is read after exit, fine for one short line; a flood fills the pipe and times out.
    let deadline = Instant::now() + COUNT_TIMEOUT;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(10)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    };
    let mut out = Vec::new();
    child
        .stdout
        .take()?
        .take(COUNT_OUT_MAX)
        .read_to_end(&mut out)
        .ok()?;
    status.success().then(|| parse_counts(&out)).flatten()
}

/// rev-list `--left-right --count` output: `<ahead>\t<behind>\n`.
fn parse_counts(out: &[u8]) -> Counts {
    let s = std::str::from_utf8(out).ok()?;
    let (a, b) = s.strip_suffix('\n').unwrap_or(s).split_once('\t')?;
    let num = |n: &str| {
        (!n.is_empty() && n.bytes().all(|c| c.is_ascii_digit()))
            .then(|| n.parse().ok())
            .flatten()
    };
    Some((num(a)?, num(b)?))
}

/// Recent counts, so many panes in one repository do not each run git.
#[derive(Default)]
struct CountCache {
    entries: Vec<(CountKey, Instant, Counts)>,
    invalidated_at: Option<Instant>,
}

impl CountCache {
    fn get(&mut self, key: &CountKey, now: Instant) -> Option<Counts> {
        self.entries.retain(|e| now.duration_since(e.1) < COUNT_TTL);
        self.entries.iter().find(|e| &e.0 == key).map(|e| e.2)
    }

    fn put(&mut self, key: CountKey, counts: Counts, now: Instant) {
        // Counted before an invalidation (a commit, push or watcher event): stale, do not cache it.
        if self.invalidated_at.is_some_and(|at| now <= at) {
            return;
        }
        self.entries
            .retain(|e| now.duration_since(e.1) < COUNT_TTL && e.0 != key);
        if self.entries.len() >= COUNT_CACHE_MAX {
            self.entries.remove(0);
        }
        self.entries.push((key, now, counts));
    }

    fn invalidate_repo(&mut self, distro: Option<&str>, root: &str) {
        self.invalidated_at = Some(Instant::now());
        self.entries
            .retain(|e| !(e.0.0.as_deref() == distro && e.0.1 == root));
    }
}

static COUNT_CACHE: Mutex<CountCache> = Mutex::new(CountCache {
    entries: Vec::new(),
    invalidated_at: None,
});

fn count_cache() -> std::sync::MutexGuard<'static, CountCache> {
    COUNT_CACHE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Counts for a branch HEAD, cached; the lock is not held while git runs (concurrent misses both run it).
fn count_upstream(head: &GitHead, distro: Option<&str>, wsl_exe: Option<&str>) -> Counts {
    let branch = head.branch.clone()?;
    let key = (distro.map(String::from), head.root.clone(), branch);
    if let Some(c) = count_cache().get(&key, Instant::now()) {
        return c;
    }
    let started = Instant::now();
    let c = run_count(count_command(&head.root, wsl_exe.zip(distro)));
    count_cache().put(key, c, started);
    c
}

/// The path the host reads for a folder reported by a shell (`distro`: its WSL distro, already validated), or None
/// when it is not a plain absolute local path (same rules as `git_head`: no UNC, device, relative or `..` paths).
pub fn host_path(path: &str, distro: Option<&str>) -> Option<PathBuf> {
    let ns = Ns {
        distro,
        windows: cfg!(windows),
    };
    ns.parse(path).map(|l| ns.host(&l))
}

/// The branch a reftable repository's HEAD file names; the real one is in `reftable/`.
const REFTABLE_HEAD: &str = ".invalid";

/// Sets the branch or short commit of a reftable repository, which only git can read.
fn read_reftable_head(head: &mut GitHead, wsl: Option<(&str, &str)>) {
    let run = |args: &[&str]| {
        let mut cmd = base_command(&head.root, wsl);
        cmd.args(args);
        let ran = run_git(cmd, COUNT_TIMEOUT, SMALL_OUT_MAX).ok()?;
        ran.ok
            .then(|| String::from_utf8_lossy(&ran.out).trim().to_owned())
    };
    let text = match run(&["symbolic-ref", "-q", "HEAD"]) {
        Some(name) => format!("ref: {name}"),
        // Detached
        None => run(&["rev-parse", "--verify", "-q", "HEAD"]).unwrap_or_default(),
    };
    let real = parse_head(String::new(), &text);
    (head.branch, head.sha) = (real.branch, real.sha);
}

/// `distro`: the WSL distro the path belongs to; an undetected distro gives None. `counts` false: ahead/behind are
/// not counted (a process) and stay None.
#[tauri::command]
pub async fn git_head(
    path: String,
    distro: Option<String>,
    counts: Option<bool>,
) -> CmdResult<Option<GitHead>> {
    tokio::task::spawn_blocking(move || {
        let wsl_exe = match &distro {
            Some(d) => Some(crate::local::wsl_exe(d)?),
            None => None,
        };
        let mut head = Ns {
            distro: distro.as_deref(),
            windows: cfg!(windows),
        }
        .head(&path)?;
        let wsl = wsl_exe.as_deref().zip(distro.as_deref());
        if head.branch.as_deref() == Some(REFTABLE_HEAD) {
            read_reftable_head(&mut head, wsl);
        }
        if counts != Some(false) {
            (head.ahead, head.behind) =
                count_upstream(&head, distro.as_deref(), wsl_exe.as_deref()).unzip();
        }
        Some(head)
    })
    .await
    .map_err(|e| e.to_string())
}

// Working-tree changes, file diffs and worktrees. These read or write the working tree, so besides COUNT_ENV git
// must not run what the repository configures for that: fsmonitor, hooks (worktree add runs post-checkout and
// reference-transaction), clean/smudge/process filters, external diff and textconv, a pager, submodule recursion.

const READ_TIMEOUT: Duration = Duration::from_secs(10);
/// Commands that write the index or the working tree (worktree add checks out a whole tree): one killed on a
/// deadline leaves `.git/index.lock` behind
const WRITE_TIMEOUT: Duration = Duration::from_secs(120);
/// fetch, pull and push: as long as the connection needs, within reason
const SYNC_TIMEOUT: Duration = Duration::from_secs(15 * 60);
/// status and numstat output; a larger listing is refused
const LIST_OUT_MAX: u64 = 8 << 20;
/// Output of the other commands (config, worktree list/add/remove)
const SMALL_OUT_MAX: u64 = 1 << 20;
/// Files listed in the changes view
const FILES_MAX: usize = 2000;
/// Bytes of paths given to one git run: a Windows command line holds 32,767 characters, guards and folder included
const PATH_ARGS_MAX: usize = 24_000;
/// Each side of a file diff
const DIFF_SIDE_MAX: u64 = 1 << 20;
/// Bytes of git's error output kept for the message
const ERR_KEEP: u64 = 4096;
/// Filter drivers a repository may define before it is refused (each costs eight arguments)
const FILTERS_MAX: usize = 32;
const WORKTREES_MAX: usize = 256;
const GUARD_ARGS: [&str; 19] = [
    "--no-pager",
    "--no-optional-locks",
    "--literal-pathspecs",
    "-c",
    "core.fsmonitor=false",
    // A folder that cannot hold hooks: `/dev/null/<hook>` does not exist
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "submodule.recurse=false",
    "-c",
    "core.untrackedCache=false",
    // Commit/fetch/push must not start automatic maintenance (gc.recentObjectsHook can run a command)
    "-c",
    "maintenance.auto=false",
    "-c",
    "gc.auto=0",
    "-c",
    "receive.autogc=false",
    // `fetch.all` would fetch remotes the transport guard below was not chosen for
    "-c",
    "fetch.all=false",
];
/// Config keys (as `--get-regexp` sees them: section and key lowercased) naming a program git runs to sign or
/// verify a commit or push
const SIGN_KEYS: &str = r"^gpg\.(.*\.)?(program|defaultkeycommand)$";
/// SIGN_KEYS and the programs fetch, pull and push run: ssh, git:// proxy, password prompt, credential helper,
/// alternate refs listing, and the remote's upload-pack/receive-pack (run locally through a shell for a local remote)
const SYNC_KEYS: &str = r"^(gpg\.(.*\.)?(program|defaultkeycommand)|core\.(sshcommand|gitproxy|askpass|alternaterefscommand)|credential\.(.*\.)?helper|remote\..*\.(uploadpack|receivepack))$";

/// receive-pack for a push to a local repository. It runs here, in that repository and with its config, which `-c`
/// does not reach (git clears GIT_CONFIG_PARAMETERS for a local transport), so its hooks (including config hooks),
/// automatic maintenance, alternate-refs command and `updateInstead` checkout (filters) would run.
const LOCAL_RECEIVE_PACK: &str = "--receive-pack=git -c core.hooksPath=/dev/null -c core.fsmonitor=false \
     -c core.untrackedCache=false -c core.alternateRefsCommand=true -c maintenance.auto=false -c gc.auto=0 \
     -c receive.autogc=false -c hook.pre-receive.enabled=false -c hook.update.enabled=false \
     -c hook.proc-receive.enabled=false -c hook.post-receive.enabled=false -c hook.post-update.enabled=false \
     -c hook.push-to-checkout.enabled=false -c hook.reference-transaction.enabled=false \
     -c receive.denyCurrentBranch=refuse receive-pack";

/// upload-pack for a fetch/pull from a local repository. Like receive-pack it runs in that repository and with
/// its config, which `-c` does not reach (git clears GIT_CONFIG_PARAMETERS for a local transport), so its
/// alternate-refs command (and any hook or automatic maintenance) would run.
const LOCAL_UPLOAD_PACK: &str = "--upload-pack=git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.untrackedCache=false \
     -c core.alternateRefsCommand=true -c maintenance.auto=false -c gc.auto=0 \
     -c 'uploadpack.packObjectsHook=exec ' upload-pack";

/// A UNC/device path or a `file://` URL with a host: git would reach a Windows network share (NTLM leak) without
/// a transport, so it is refused instead of being treated as a local path.
fn unsafe_remote_url(url: &str) -> bool {
    let u = url.trim();
    if u.starts_with(r"\\") || u.starts_with("//") {
        return true;
    }
    if !u.get(..5).is_some_and(|p| p.eq_ignore_ascii_case("file:")) {
        return false;
    }
    let rest = &u[5..];
    let Some(after) = rest.strip_prefix("//") else {
        return rest.starts_with(r"\\") || rest.starts_with("//");
    };
    // `file:///path` has an empty authority; a host or a second UNC slash is refused
    !after.starts_with('/')
        || after.starts_with("//")
        || after.trim_start_matches('/').starts_with(r"\\")
}

/// Whether git reaches `url` over the network (ssh, git://, http(s)), where receive-pack runs on the server, as
/// `transport_get` and `parse_connect_url` decide. Anything else is treated as local: a stricter receive-pack is
/// harmless for a target that is not.
fn network_url(url: &str) -> bool {
    let Some(colon) = url.find(':') else {
        return false;
    };
    let scheme = &url[..colon];
    let scheme_ok = !scheme.is_empty()
        && scheme
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'));
    if scheme_ok && scheme.eq_ignore_ascii_case("file") {
        return false;
    }
    if scheme_ok && url[colon..].starts_with("://") {
        return ["ssh", "git+ssh", "ssh+git", "git", "http", "https"]
            .iter()
            .any(|s| scheme.eq_ignore_ascii_case(s));
    }
    // scp-like `host:path`, unless a '/' comes first or it is a drive letter (`C:\x`) or a remote helper (`x::y`)
    !url[..colon].contains(['/', '\\'])
        && !(colon == 1 && url.as_bytes()[0].is_ascii_alphabetic())
        && !url[colon..].starts_with("::")
}

/// A finished git run; `over`: stdout passed its limit (the pipe was closed, which ends git).
struct Ran {
    ok: bool,
    out: Vec<u8>,
    over: bool,
    err: String,
}

impl Ran {
    /// git's first error line, without control characters, for the user; else stdout's last line (`commit` says
    /// "nothing to commit" there). Lines around the reason only when there is nothing else.
    fn error(&self) -> String {
        // wsl.exe's own errors are UTF-16 on stdout, the reason on the first lines and an error code on the last
        let out = match crate::local::utf16_text(&self.out) {
            Some(wsl) => wsl.split_whitespace().collect::<Vec<_>>().join(" "),
            None => String::from_utf8_lossy(&self.out).into_owned(),
        };
        let mut lines = self.err.lines().map(str::trim).filter(|l| !l.is_empty());
        let first = lines.clone().next();
        let line = lines
            .find(|l| !is_side_note(l))
            .or_else(|| out.lines().map(str::trim).rfind(|l| !l.is_empty()))
            .or(first);
        let msg: String = line
            .unwrap_or("")
            .chars()
            .filter(|c| !c.is_control())
            .take(300)
            .collect();
        crate::err!("err.git.failed", error = msg)
    }
}

/// A stderr line that is not why git failed: the remote's URL, a moved ref (`a..b  main -> origin/main`; a refused one
/// starts with `!`), advice or a warning, or wsl.exe's notice about a Windows path it cannot translate.
fn is_side_note(line: &str) -> bool {
    ["To ", "From ", "hint:", "warning:", "wsl:"]
        .iter()
        .any(|p| line.starts_with(p))
        || (line.contains(" -> ") && !line.starts_with('!'))
}

/// Runs git with a deadline and a stdout limit, reading its output while it runs. Err: not started or timed out
/// (a WSL run killed on timeout may leave its git running inside the distro, as in `run_count`).
fn run_git(mut cmd: Command, timeout: Duration, max: u64) -> CmdResult<Ran> {
    let _permit = GitPermit::acquire();
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| crate::err!("err.git.run", error = e))?;
    let stdout = child.stdout.take().expect("piped");
    let mut stderr = child.stderr.take().expect("piped");
    // Past `max` the pipe is dropped: git gets EPIPE and stops instead of filling memory
    let out = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stdout.take(max + 1).read_to_end(&mut buf);
        buf
    });
    let err = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = (&mut stderr).take(ERR_KEEP).read_to_end(&mut buf);
        // The rest is drained: git may warn once per file (line endings), which must not block it
        let _ = std::io::copy(&mut stderr, &mut std::io::sink());
        buf
    });
    let deadline = Instant::now() + timeout;
    // Most calls take a few milliseconds: short naps first
    let mut nap = Duration::from_millis(1);
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(nap);
                nap = (nap * 2).min(Duration::from_millis(10));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("err.git.timeout".into());
            }
        }
    };
    let out = out.join().unwrap_or_default();
    let err = err.join().unwrap_or_default();
    Ok(Ran {
        ok: status.success(),
        over: out.len() as u64 > max,
        out,
        err: String::from_utf8_lossy(&err).into_owned(),
    })
}

/// `config --show-scope -z --get-regexp` without `--name-only` (`<scope>\0<key>\n<value>\0`, no `\n` for a key without
/// a value): the output `--name-only` would give, and whether the last `status.showUntrackedFiles` is no.
fn split_config(out: &[u8]) -> (Vec<u8>, bool) {
    let mut names = Vec::with_capacity(out.len());
    let mut hides_untracked = false;
    for (i, field) in out.split_inclusive(|&b| b == 0).enumerate() {
        let field = field.strip_suffix(b"\0").unwrap_or(field);
        let end = match field.iter().position(|&b| b == b'\n') {
            Some(p) if i % 2 == 1 => p,
            _ => field.len(),
        };
        if i % 2 == 1 && field[..end].eq_ignore_ascii_case(b"status.showuntrackedfiles") {
            let value = field.get(end + 1..).unwrap_or(b"true");
            hides_untracked = [&b"no"[..], b"false", b"off", b"0"]
                .iter()
                .any(|v| value.eq_ignore_ascii_case(v));
        }
        names.extend_from_slice(&field[..end]);
        names.push(0);
    }
    (names, hides_untracked)
}

/// `-c filter.<x>.<clean|smudge|process>=` and `required=false` for every filter driver configured outside the
/// user's own global and system config (the repository's config or a file it includes): git runs them on every
/// working-tree file it reads or writes. The user's git-lfs stays. None when a driver cannot be overridden.
fn parse_filter_guards(out: &[u8]) -> Option<Vec<String>> {
    let text = std::str::from_utf8(out).ok()?;
    let mut fields = text.split('\0');
    let mut names: Vec<&str> = Vec::new();
    while let Some(scope) = fields.next().filter(|s| !s.is_empty()) {
        let key = fields.next()?;
        if matches!(scope, "system" | "global") {
            continue;
        }
        // A key without a driver name configures no filter
        let Some((name, _)) = key.strip_prefix("filter.").and_then(|k| k.rsplit_once('.')) else {
            continue;
        };
        // `-c` splits at the first '=': such a driver cannot be turned off
        if name.contains('=') {
            return None;
        }
        if !names.contains(&name) {
            names.push(name);
        }
    }
    (names.len() <= FILTERS_MAX).then(|| {
        names
            .iter()
            .flat_map(|n| {
                ["clean=", "smudge=", "process=", "required=false"]
                    .map(|k| ["-c".to_owned(), format!("filter.{n}.{k}")])
            })
            .flatten()
            .collect()
    })
}

/// Repository/worktree config that must be refused before running a command: an alternate work tree, automatic
/// maintenance hooks, and git-lfs commands that a trusted global LFS filter could execute from repo config.
fn first_unsafe_config(out: &[u8]) -> Option<String> {
    let mut fields = out.split(|&b| b == 0);
    while let Some(scope) = fields.next().filter(|s| !s.is_empty()) {
        let key = fields.next()?;
        if matches!(scope, b"system" | b"global") {
            continue;
        }
        let text = String::from_utf8_lossy(key);
        let lower = text.to_ascii_lowercase();
        let unsafe_key = lower == "core.worktree"
            || lower == "gc.recentobjectshook"
            || lower == "lfs.standalonetransferagent"
            || (lower.starts_with("lfs.customtransfer.")
                && (lower.ends_with(".path") || lower.ends_with(".args")))
            || (lower.starts_with("lfs.extension.")
                && (lower.ends_with(".clean")
                    || lower.ends_with(".smudge")
                    || lower.ends_with(".command")));
        if unsafe_key {
            let key: String = text.chars().filter(|c| !c.is_control()).take(100).collect();
            return Some(key);
        }
    }
    None
}

/// `-c hook.<name>.enabled=false` for every config-defined hook in the repository/worktree config.
/// `hook.<event>.enabled=false` disables event-level hooks too; `hook.jobs`/other keys run nothing.
fn parse_hook_guards(out: &[u8]) -> Option<Vec<String>> {
    const HOOKS_MAX: usize = 32;
    let text = std::str::from_utf8(out).ok()?;
    let mut fields = text.split('\0');
    let mut names: Vec<&str> = Vec::new();
    let mut disabled: Vec<String> = Vec::new();
    while let Some(scope) = fields.next().filter(|s| !s.is_empty()) {
        let key = fields.next()?;
        if matches!(scope, "system" | "global") {
            continue;
        }
        let Some(rest) = key.strip_prefix("hook.") else {
            continue;
        };
        if let Some(name) = rest
            .strip_suffix(".event")
            .or_else(|| rest.strip_suffix(".command"))
        {
            if name.is_empty() || name.contains('=') {
                return None;
            }
            if !names.contains(&name) {
                if names.len() >= HOOKS_MAX {
                    return None;
                }
                names.push(name);
            }
        } else if rest.ends_with(".enabled") {
            let name = rest.strip_suffix(".enabled")?;
            if name.is_empty() || rest.contains('=') {
                return None;
            }
            let guard = format!("{key}=false");
            if !disabled.contains(&guard) {
                if disabled.len() >= HOOKS_MAX {
                    return None;
                }
                disabled.push(guard);
            }
        }
    }
    let mut out = Vec::with_capacity((names.len() + disabled.len()) * 2);
    for name in names {
        out.push("-c".to_owned());
        out.push(format!("hook.{name}.enabled=false"));
    }
    for guard in disabled {
        out.push("-c".to_owned());
        out.push(guard);
    }
    Some(out)
}

/// Whether a config probe lists an include outside the user's own global and system config: the included file (or
/// an includeIf condition such as the branch) can change while the repository's config files read the same.
fn lists_include(out: &[u8]) -> bool {
    let mut fields = out.split(|&b| b == 0);
    while let (Some(scope), Some(key)) = (fields.next(), fields.next()) {
        if !matches!(scope, b"system" | b"global")
            && (key.starts_with(b"include.") || key.starts_with(b"includeif."))
        {
            return true;
        }
    }
    false
}

/// SHA-256 of each local/worktree config file (None: the file does not exist): not the bytes (up to 3 MiB an entry),
/// and a hash the repository's author cannot make collide (the config is untrusted).
type ConfigSnapshot = Vec<Option<[u8; 32]>>;
/// (distro, root), the config files read when probed, the filter guards, whether untracked files are hidden
type GuardEntry = ((Option<String>, String), ConfigSnapshot, Vec<String>, bool);
const GUARD_CACHE_MAX: usize = 64;
static GUARD_CACHE: Mutex<Vec<GuardEntry>> = Mutex::new(Vec::new());

fn guard_cache() -> std::sync::MutexGuard<'static, Vec<GuardEntry>> {
    GUARD_CACHE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum GitChangeKind {
    Modified,
    Added,
    Deleted,
    Renamed,
    Untracked,
    Conflict,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GitChange {
    /// Relative to the root, `/`-separated
    pub path: String,
    /// Path in HEAD of a renamed file
    pub orig: Option<String>,
    pub kind: GitChangeKind,
    /// Has staged changes in the git index
    pub staged: bool,
    /// Has unstaged changes in the working tree (or untracked/conflict)
    pub unstaged: bool,
    pub insertions: Option<u64>,
    pub deletions: Option<u64>,
}

/// `status --porcelain=v2 -z` entries (ignored files and headers skipped); None on output it does not know.
fn parse_status(out: &[u8]) -> Option<Vec<GitChange>> {
    let mut fields = out.split(|&b| b == 0).filter(|f| !f.is_empty());
    let mut list = Vec::new();
    while let Some(f) = fields.next() {
        let s = String::from_utf8_lossy(f);
        let change = |kind, path: &str, orig, staged, unstaged| GitChange {
            path: path.to_owned(),
            orig,
            kind,
            staged,
            unstaged,
            insertions: None,
            deletions: None,
        };
        list.push(match f[0] {
            // 1 XY sub mH mI mW hH hI path
            b'1' => {
                let mut p = s.splitn(9, ' ');
                let xy = p.nth(1)?.as_bytes();
                let (kind, staged, unstaged) = match xy {
                    [x, y] => {
                        // Added first: "AD" (staged, then deleted on disk) is not in HEAD either
                        let k = if *x == b'A' {
                            GitChangeKind::Added
                        } else if *x == b'D' || *y == b'D' {
                            GitChangeKind::Deleted
                        } else {
                            GitChangeKind::Modified
                        };
                        (k, *x != b'.', *y != b'.')
                    }
                    _ => return None,
                };
                change(kind, p.nth(6)?, None, staged, unstaged)
            }
            // 2 XY sub mH mI mW hH hI Xscore path \0 origPath
            b'2' => {
                let mut p = s.splitn(10, ' ');
                let xy = p.nth(1)?.as_bytes();
                let (staged, unstaged) = match xy {
                    [x, y] => (*x != b'.', *y != b'.'),
                    _ => return None,
                };
                let path = p.nth(7)?;
                let orig = String::from_utf8_lossy(fields.next()?).into_owned();
                change(GitChangeKind::Renamed, path, Some(orig), staged, unstaged)
            }
            // u XY sub m1 m2 m3 mW h1 h2 h3 path
            b'u' => change(
                GitChangeKind::Conflict,
                s.splitn(11, ' ').nth(10)?,
                None,
                false,
                true,
            ),
            b'?' => change(GitChangeKind::Untracked, s.get(2..)?, None, false, true),
            b'!' | b'#' => continue,
            _ => return None,
        });
    }
    Some(list)
}

/// One entry per path: a file removed from the index but kept on disk (`git rm --cached`) is listed twice,
/// Deleted (staged) and Untracked; keep the tracked one with its unstaged side set.
fn dedupe_changes(files: Vec<GitChange>) -> Vec<GitChange> {
    let mut at: HashMap<String, usize> = HashMap::new();
    let mut unique: Vec<GitChange> = Vec::with_capacity(files.len());
    for mut c in files {
        match at.get(&c.path) {
            Some(&i) => {
                unique[i].unstaged = true;
                if unique[i].kind == GitChangeKind::Untracked && c.kind != GitChangeKind::Untracked
                {
                    c.unstaged = true;
                    unique[i] = c;
                }
            }
            None => {
                at.insert(c.path.clone(), unique.len());
                unique.push(c);
            }
        }
    }
    unique
}

/// `diff --name-status -z --no-renames` entries: `<status>\0<path>\0`; None on output it does not know.
fn parse_name_status(out: &[u8]) -> Option<Vec<GitChange>> {
    let mut fields = out.split(|&b| b == 0).filter(|f| !f.is_empty());
    let mut list = Vec::new();
    while let Some(status) = fields.next() {
        let kind = match status {
            b"A" => GitChangeKind::Added,
            b"D" => GitChangeKind::Deleted,
            b"M" | b"T" => GitChangeKind::Modified,
            b"U" => GitChangeKind::Conflict,
            _ => return None,
        };
        list.push(GitChange {
            path: String::from_utf8_lossy(fields.next()?).into_owned(),
            orig: None,
            kind,
            staged: false,
            unstaged: true,
            insertions: None,
            deletions: None,
        });
    }
    Some(list)
}

/// `diff --numstat -z --no-renames`: `<added>\t<deleted>\t<path>\0`, `-` for binary files. (insertions, deletions)
fn parse_numstat(out: &[u8]) -> Option<(u64, u64)> {
    let files = parse_numstat_files(out)?;
    let mut sum = (0u64, 0u64);
    for f in files {
        sum = (
            sum.0.saturating_add(f.insertions),
            sum.1.saturating_add(f.deletions),
        );
    }
    Some(sum)
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GitFileStat {
    /// Relative to the root, `/`-separated
    pub path: String,
    pub insertions: u64,
    pub deletions: u64,
}

/// `diff --numstat -z --no-renames` per file; `-` (binary) is reported as 0/0 so the file still counts as changed.
fn parse_numstat_files(out: &[u8]) -> Option<Vec<GitFileStat>> {
    let num = |n: &[u8]| {
        (!n.is_empty() && n.iter().all(u8::is_ascii_digit))
            .then(|| std::str::from_utf8(n).ok()?.parse::<u64>().ok())
            .flatten()
    };
    let mut list = Vec::new();
    for f in out.split(|&b| b == 0).filter(|f| !f.is_empty()) {
        let mut p = f.splitn(3, |&b| b == b'\t');
        let (a, d, path) = (p.next()?, p.next()?, p.next()?);
        let (insertions, deletions) = if a == b"-" && d == b"-" {
            (0, 0)
        } else {
            (num(a)?, num(d)?)
        };
        list.push(GitFileStat {
            path: String::from_utf8_lossy(path).into_owned(),
            insertions,
            deletions,
        });
    }
    Some(list)
}

/// A full commit hash (SHA-1 or SHA-256).
fn valid_sha(s: &str) -> bool {
    matches!(s.len(), 40 | 64) && s.bytes().all(|b| b.is_ascii_hexdigit())
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GitWorktree {
    /// As git prints it (forward slashes on Windows); the first one is the main worktree
    pub path: String,
    pub branch: Option<String>,
    /// Short commit id (7)
    pub sha: Option<String>,
    pub locked: bool,
    /// Its folder is gone (`git worktree prune` would drop it)
    pub prunable: bool,
}

/// `worktree list --porcelain -z`: records of `key value` fields, each record ended by an empty field.
fn parse_worktrees(out: &[u8]) -> Option<Vec<GitWorktree>> {
    let text = String::from_utf8_lossy(out);
    let mut list = Vec::new();
    for rec in text.split("\0\0").filter(|r| !r.is_empty()) {
        let mut wt = GitWorktree {
            path: String::new(),
            branch: None,
            sha: None,
            locked: false,
            prunable: false,
        };
        for field in rec.split('\0') {
            let (k, v) = field.split_once(' ').unwrap_or((field, ""));
            match k {
                "worktree" => wt.path = v.to_owned(),
                "HEAD" => wt.sha = v.get(..7).map(String::from),
                "branch" => wt.branch = Some(v.strip_prefix("refs/heads/").unwrap_or(v).to_owned()),
                "locked" => wt.locked = true,
                "prunable" => wt.prunable = true,
                _ => {}
            }
        }
        if wt.path.is_empty() {
            return None;
        }
        list.push(wt);
    }
    list.truncate(WORKTREES_MAX);
    Some(list)
}

/// A ref name git accepts (`git check-ref-format` rules) that is also one plain argv element (no leading '-').
fn valid_ref(name: &str) -> bool {
    name.len() <= 200
        && name != "@"
        && !name.starts_with('-')
        && !name.ends_with('.')
        && !name.contains("..")
        && !name.contains("@{")
        && !name
            .chars()
            .any(|c| c.is_control() || matches!(c, ' ' | '~' | '^' | ':' | '?' | '*' | '[' | '\\'))
        && name
            .split('/')
            .all(|p| !p.is_empty() && !p.starts_with('.') && !p.ends_with(".lock"))
}

/// A new branch name: a valid ref that is not `HEAD`.
fn valid_branch(name: &str) -> bool {
    valid_ref(name) && name != "HEAD"
}

/// A commit-ish revision for a worktree base (`main`, `HEAD`, `HEAD~1`, `main^2`); never an option or range.
fn valid_rev(rev: &str) -> bool {
    if valid_ref(rev) {
        return true;
    }
    let Some(idx) = rev.find(['~', '^']) else {
        return false;
    };
    let (base, suffix) = rev.split_at(idx);
    if !valid_ref(base) || rev.len() > 200 {
        return false;
    }
    suffix
        .bytes()
        .all(|b| b.is_ascii_digit() || b == b'~' || b == b'^')
}

/// The worktree folder of a branch: `feat/login` → `feat-login`; only letters, digits, `-`, `_` and `.` stay.
fn branch_slug(branch: &str) -> String {
    branch
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || matches!(c, '-' | '_' | '.') {
                c
            } else {
                '-'
            }
        })
        .collect()
}

/// A repository found from a caller's folder (validated as in `git_head`) and how git runs in it.
struct Repo {
    /// In the caller's namespace (a Linux path for WSL); git's `-C`
    root: String,
    loc: Loc,
    git_dir: PathBuf,
    common_git_dir: Option<PathBuf>,
    common_dir_display: Option<String>,
    distro: Option<String>,
    wsl_exe: Option<String>,
    worktree_of: Option<String>,
}

impl Repo {
    /// None outside a repository, for a path that is not plain absolute and local, or an undetected distro.
    fn find(path: &str, distro: Option<String>) -> Option<Repo> {
        let wsl_exe = match &distro {
            Some(d) => Some(crate::local::wsl_exe(d)?),
            None => None,
        };
        let ns = Ns {
            distro: distro.as_deref(),
            windows: cfg!(windows),
        };
        let (loc, git_dir, common_loc, worktree_of) = ns.repo_info(path)?;
        let common_git_dir = common_loc.as_ref().map(|c| ns.host(c));
        let common_dir_display = common_loc.as_ref().map(|c| ns.display(c));
        Some(Repo {
            root: ns.display(&loc),
            loc,
            git_dir,
            common_git_dir,
            common_dir_display,
            distro,
            wsl_exe,
            worktree_of,
        })
    }

    fn ns(&self) -> Ns<'_> {
        Ns {
            distro: self.distro.as_deref(),
            windows: cfg!(windows),
        }
    }

    /// A linked worktree: its git dir (`<common>/worktrees/<name>`) has a `commondir` file; a submodule's has none.
    fn linked(&self) -> bool {
        self.git_dir.join("commondir").is_file()
    }

    /// Guarded git in `dir`; `guards`: `filter_guards` for commands that read or write working-tree files.
    fn git_in(&self, dir: &str, guards: &[String], args: &[&str]) -> Command {
        let wsl = self.wsl_exe.as_deref().zip(self.distro.as_deref());
        let mut cmd = base_command(dir, wsl);
        cmd.args(GUARD_ARGS).args(guards).args(args);
        cmd
    }

    /// Guarded git in the root; `guards`: `filter_guards` for commands that read or write working-tree files.
    fn git(&self, guards: &[String], args: &[&str]) -> Command {
        self.git_in(&self.root, guards, args)
    }

    /// The files of the local and worktree config scopes as read now; the filter guards hold while they read the
    /// same. None when one cannot be read or the common git dir is not a `.git` folder (then probed every time).
    fn config_snapshot(&self) -> Option<ConfigSnapshot> {
        let common = match &self.common_git_dir {
            Some(c) => c.clone(),
            None if self.linked() => return None,
            None => self.git_dir.clone(),
        };
        [
            common.join("config"),
            common.join("config.worktree"),
            self.git_dir.join("config.worktree"),
        ]
        .iter()
        .map(
            |p| match crate::types::read_bytes_capped(p, SMALL_OUT_MAX) {
                Ok(bytes) => Some(Some(Sha256::digest(&bytes).into())),
                Err(ReadCappedErr::Io(e)) if e.kind() == std::io::ErrorKind::NotFound => Some(None),
                Err(_) => None,
            },
        )
        .collect()
    }

    /// Reading config runs nothing; exit 1 with no output means no filter is configured. Cached per repository
    /// while its config files read the same and include no other file (that can change on its own).
    fn filter_guards(&self) -> CmdResult<Vec<String>> {
        Ok(self.read_config()?.0)
    }

    /// The guards of `filter_guards`, and whether `status.showUntrackedFiles` hides untracked files.
    fn read_config(&self) -> CmdResult<(Vec<String>, bool)> {
        let key = (self.distro.clone(), self.root.clone());
        let snapshot = self.config_snapshot();
        if let Some(snap) = &snapshot
            && let Some(e) = guard_cache().iter().find(|e| e.0 == key && &e.1 == snap)
        {
            return Ok((e.2.clone(), e.3));
        }
        let args = [
            "config",
            "--show-scope",
            "-z",
            "--get-regexp",
            r"^(filter|include|includeif|hook|lfs)\.|^core\.worktree$|^gc\.recentobjectshook$|^status\.showuntrackedfiles$",
        ];
        let mut ran = run_git(self.git(&[], &args), READ_TIMEOUT, SMALL_OUT_MAX)?;
        if ran.over || !(ran.ok || ran.out.is_empty()) {
            return Err(ran.error());
        }
        let (names, hides_untracked) = split_config(&ran.out);
        ran.out = names;
        if let Some(key) = first_unsafe_config(&ran.out) {
            return Err(crate::err!("err.git.unsafeConfig", key = key));
        }
        let mut guards = parse_filter_guards(&ran.out).ok_or("err.git.filter")?;
        guards.extend(parse_hook_guards(&ran.out).ok_or("err.git.filter")?);
        if let Some(snap) = snapshot.filter(|_| !lists_include(&ran.out)) {
            let mut cache = guard_cache();
            cache.retain(|e| e.0 != key);
            if cache.len() >= GUARD_CACHE_MAX {
                cache.remove(0);
            }
            cache.push((key, snap, guards.clone(), hides_untracked));
        }
        Ok((guards, hides_untracked))
    }

    /// Err when a config outside the user's own global and system config sets one of `keys` (a program git would
    /// run). Refused, not overridden: an override would also replace the user's own value.
    fn refuse_programs(&self, keys: &str) -> CmdResult<()> {
        let args = [
            "config",
            "--show-scope",
            "-z",
            "--name-only",
            "--get-regexp",
            keys,
        ];
        let ran = run_git(self.git(&[], &args), READ_TIMEOUT, SMALL_OUT_MAX)?;
        if ran.over || !(ran.ok || ran.out.is_empty()) {
            return Err(ran.error());
        }
        let mut fields = ran.out.split(|&b| b == 0);
        while let (Some(scope), Some(key)) = (fields.next(), fields.next()) {
            if !matches!(scope, b"system" | b"global") {
                let key: String = String::from_utf8_lossy(key)
                    .chars()
                    .filter(|c| !c.is_control())
                    .take(100)
                    .collect();
                return Err(crate::err!("err.git.unsafeConfig", key = key));
            }
        }
        Ok(())
    }

    /// LOCAL_RECEIVE_PACK when `git push` (no arguments) pushes to a local repository, None for a server; Err when
    /// the remote's push URLs mix both. The remote is picked as git does: `branch.<b>.pushRemote`,
    /// `remote.pushDefault`, `branch.<b>.remote`, the only remote if there is one, `origin`; a name that is no
    /// configured remote is a URL.
    fn push_receive_pack(&self) -> CmdResult<Option<&'static str>> {
        let run = |args: &[&str]| run_git(self.git(&[], args), READ_TIMEOUT, SMALL_OUT_MAX);
        let head = run(&["symbolic-ref", "-q", "HEAD"])?;
        let head = String::from_utf8_lossy(&head.out);
        let branch = head.trim_end().strip_prefix("refs/heads/");
        let ran = run(&[
            "config",
            "-z",
            "--get-regexp",
            r"^(branch\..*\.(pushremote|remote)|remote\.pushdefault)$",
        ])?;
        if ran.over || !(ran.ok || ran.out.is_empty()) {
            return Err(ran.error());
        }
        // `<key>\n<value>\0`; the last value of a key wins
        let text = String::from_utf8_lossy(&ran.out);
        let entries: Vec<(&str, &str)> = text
            .split('\0')
            .filter_map(|e| e.split_once('\n'))
            .collect();
        let get = |key: &str| entries.iter().rev().find(|e| e.0 == key).map(|e| e.1);
        let branch_key = |var: &str| branch.and_then(|b| get(&format!("branch.{b}.{var}")));
        let remotes = run(&["remote"])?;
        let remotes = String::from_utf8_lossy(&remotes.out);
        let mut names = remotes.lines();
        let sole = match (names.next(), names.next()) {
            (Some(name), None) => name,
            _ => "origin",
        };
        let remote = branch_key("pushremote")
            .or_else(|| get("remote.pushdefault"))
            .or_else(|| branch_key("remote"))
            .unwrap_or(sole);
        if unsafe_remote_url(remote) {
            return Err(crate::err!("err.git.unsafeConfig", key = "remote"));
        }
        let got = run(&["remote", "get-url", "--push", "--all", "--", remote])?;
        let text = String::from_utf8_lossy(&got.out);
        let urls: Vec<&str> = if got.ok {
            text.lines().filter(|l| !l.is_empty()).collect()
        } else {
            vec![remote]
        };
        if urls.iter().any(|u| unsafe_remote_url(u)) {
            return Err(crate::err!("err.git.unsafeConfig", key = "remote"));
        }
        let network = urls.iter().filter(|u| network_url(u)).count();
        match network {
            0 => Ok(Some(LOCAL_RECEIVE_PACK)),
            n if n == urls.len() && got.ok => Ok(None),
            // Mixed, or a URL as the remote name, which `pushInsteadOf` may rewrite to a local one
            _ => {
                let key: String = remote
                    .chars()
                    .filter(|c| !c.is_control())
                    .take(100)
                    .collect();
                Err(crate::err!("err.git.unsafeConfig", key = key))
            }
        }
    }

    /// LOCAL_UPLOAD_PACK when fetch/pull would fetch from a local repository, None for a server; Err when it
    /// cannot tell (no URL) or the URL is not one plain argv value. The URL is resolved as git does
    /// (`branch.<name>.remote`, else `origin`; `insteadOf`, a URL as the remote, `.git/remotes`).
    fn fetch_upload_pack(&self) -> CmdResult<Option<&'static str>> {
        let run = |args: &[&str]| run_git(self.git(&[], args), READ_TIMEOUT, SMALL_OUT_MAX);
        let head = run(&["symbolic-ref", "-q", "HEAD"])?;
        let head = String::from_utf8_lossy(&head.out);
        let branch = head.trim_end().strip_prefix("refs/heads/");
        let mut remote: Option<String> = None;
        if let Some(b) = branch {
            let ran = run(&["config", "-z", "--get-regexp", r"^branch\..*\.remote$"])?;
            if ran.over || !(ran.ok || ran.out.is_empty()) {
                return Err(ran.error());
            }
            // `<key>\n<value>\0`; the last value of a key wins
            let text = String::from_utf8_lossy(&ran.out);
            let want = format!("branch.{b}.remote");
            remote = text
                .split('\0')
                .filter_map(|e| e.split_once('\n'))
                .rfind(|(k, _)| *k == want)
                .map(|(_, v)| v.to_owned());
        }
        let remote = match remote {
            Some(r) if !r.is_empty() => r,
            // branch.<name>.remote unset: git uses the only configured remote, else origin
            _ => {
                let remotes = run(&["remote"])?;
                let remotes = String::from_utf8_lossy(&remotes.out);
                let mut names = remotes.lines();
                match (names.next(), names.next()) {
                    (Some(name), None) => name.to_owned(),
                    _ => "origin".into(),
                }
            }
        };
        if unsafe_remote_url(&remote) {
            return Err(crate::err!("err.git.unsafeConfig", key = "remote"));
        }
        let got = run(&["ls-remote", "--get-url", "--", &remote])?;
        let text = String::from_utf8_lossy(&got.out);
        let url = text.trim_end_matches(['\n', '\r']);
        if got.over || !got.ok {
            return Err(got.error());
        }
        if url.is_empty() || url.chars().any(char::is_control) || unsafe_remote_url(url) {
            return Err(crate::err!("err.git.unsafeConfig", key = "remote"));
        }
        if network_url(url) {
            Ok(None)
        } else {
            Ok(Some(LOCAL_UPLOAD_PACK))
        }
    }

    fn status(&self, guards: &[String], untracked: bool) -> CmdResult<Vec<GitChange>> {
        let args = [
            "status",
            "--porcelain=v2",
            "-z",
            if untracked {
                "--untracked-files=all"
            } else {
                "--untracked-files=no"
            },
            "--ignore-submodules=all",
        ];
        let ran = run_git(self.git(guards, &args), READ_TIMEOUT, LIST_OUT_MAX)?;
        if ran.over {
            return Err("err.git.tooMany".into());
        }
        if !ran.ok {
            return Err(ran.error());
        }
        parse_status(&ran.out).ok_or_else(|| "err.git.output".into())
    }
}

async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> CmdResult<T> + Send + 'static,
) -> CmdResult<T> {
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())?
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GitChangeSummary {
    pub root: String,
    /// Tracked files changed against HEAD, staged or not
    pub files: usize,
    pub untracked: usize,
    /// Lines added and removed in tracked files against HEAD (0 before the first commit)
    pub insertions: u64,
    pub deletions: u64,
    /// The root is a linked worktree (`git worktree add`), not the main one
    pub worktree: bool,
    /// Unmerged/conflicted files
    pub conflicts: usize,
}

/// Counts of a deduplicated change list and the line counts of its tracked files.
fn summarize(repo: &Repo, list: &[GitChange], lines: (u64, u64)) -> GitChangeSummary {
    let count = |kind| list.iter().filter(|c| c.kind == kind).count();
    let untracked = count(GitChangeKind::Untracked);
    GitChangeSummary {
        root: repo.root.clone(),
        files: list.len() - untracked,
        untracked,
        insertions: lines.0,
        deletions: lines.1,
        worktree: repo.linked(),
        conflicts: count(GitChangeKind::Conflict),
    }
}

/// Uncommitted changes of the repository holding `path`; None outside a repository. `badge`: for display, untracked
/// files the user hides (`status.showUntrackedFiles=no`, a dotfiles repository over the home folder) are not looked
/// for. Without it all are counted: deleting a worktree must not lose a file nobody was told about.
#[tauri::command]
pub async fn git_change_summary(
    path: String,
    distro: Option<String>,
    badge: Option<bool>,
) -> CmdResult<Option<GitChangeSummary>> {
    blocking(move || {
        let Some(repo) = Repo::find(&path, distro) else {
            return Ok(None);
        };
        let (guards, hides_untracked) = repo.read_config()?;
        let untracked = !(hides_untracked && badge == Some(true));
        let list = dedupe_changes(repo.status(&guards, untracked)?);
        let tracked = list.iter().any(|c| c.kind != GitChangeKind::Untracked);
        // Skip spawning `git diff --numstat` when no tracked files are dirty (saves an extra process/wsl.exe).
        let lines = if tracked {
            let args = [
                "diff",
                "--numstat",
                "-z",
                "--no-renames",
                "--no-ext-diff",
                "--no-textconv",
                "--ignore-submodules=all",
                "HEAD",
                "--",
            ];
            let ran = run_git(repo.git(&guards, &args), READ_TIMEOUT, LIST_OUT_MAX)?;
            // shortcut: any failure (no commit yet) counts no lines; tell an unborn HEAD apart if it misleads
            if ran.ok && !ran.over {
                parse_numstat(&ran.out).ok_or("err.git.output")?
            } else {
                (0, 0)
            }
        } else {
            (0, 0)
        };
        Ok(Some(summarize(&repo, &list, lines)))
    })
    .await
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GitChangedFiles {
    pub root: String,
    pub files: Vec<GitChange>,
    /// More than FILES_MAX changed: the rest is not listed
    pub truncated: bool,
}

/// Files changed against HEAD, or against the full commit hash `base` (committed changes included; untracked files
/// as the working tree has them).
#[tauri::command]
pub async fn git_changed_files(
    path: String,
    distro: Option<String>,
    base: Option<String>,
) -> CmdResult<GitChangedFiles> {
    blocking(move || {
        if base.as_deref().is_some_and(|b| !valid_sha(b)) {
            return Err("err.git.branchName".into());
        }
        let repo = Repo::find(&path, distro).ok_or("err.git.noRepo")?;
        let guards = repo.filter_guards()?;
        let mut files = repo.status(&guards, true)?;
        let rev = base.as_deref().unwrap_or("HEAD");
        if let Some(base_sha) = &base {
            let args = [
                "diff",
                "--name-status",
                "-z",
                "--no-renames",
                "--no-ext-diff",
                "--no-textconv",
                "--ignore-submodules=all",
                base_sha.as_str(),
                "--",
            ];
            let ran = run_git(repo.git(&guards, &args), READ_TIMEOUT, LIST_OUT_MAX)?;
            if ran.over {
                return Err("err.git.tooMany".into());
            }
            if !ran.ok {
                return Err(ran.error());
            }
            let mut tracked = parse_name_status(&ran.out).ok_or("err.git.output")?;
            tracked.extend(
                files
                    .into_iter()
                    .filter(|c| c.kind == GitChangeKind::Untracked),
            );
            files = tracked;
        }
        files = dedupe_changes(files);
        // Attach per-file +/- line stats for tracked files when any exist.
        if files.iter().any(|f| f.kind != GitChangeKind::Untracked) {
            let stat_args = [
                "diff",
                "--numstat",
                "-z",
                "--no-renames",
                "--no-ext-diff",
                "--no-textconv",
                "--ignore-submodules=all",
                rev,
                "--",
            ];
            if let Ok(ran) = run_git(repo.git(&guards, &stat_args), READ_TIMEOUT, LIST_OUT_MAX)
                && ran.ok
                && !ran.over
                && let Some(stats) = parse_numstat_files(&ran.out)
            {
                let by_path: HashMap<String, (u64, u64)> = stats
                    .into_iter()
                    .map(|s| (s.path, (s.insertions, s.deletions)))
                    .collect();
                for f in &mut files {
                    if let Some(&(ins, del)) = by_path.get(&f.path) {
                        f.insertions = Some(ins);
                        f.deletions = Some(del);
                    }
                }
            }
        }
        let truncated = files.len() > FILES_MAX;
        files.truncate(FILES_MAX);
        Ok(GitChangedFiles {
            root: repo.root,
            files,
            truncated,
        })
    })
    .await
}

/// One side of a file diff.
#[derive(PartialEq)]
enum Side {
    Missing,
    Bytes(Vec<u8>),
    TooLarge,
}

fn read_blob(repo: &Repo, spec: &str) -> CmdResult<Side> {
    let ran = run_git(
        repo.git(&[], &["cat-file", "blob", spec]),
        READ_TIMEOUT,
        DIFF_SIDE_MAX,
    )?;
    Ok(match ran {
        Ran { over: true, .. } => Side::TooLarge,
        Ran { ok: true, out, .. } => Side::Bytes(out),
        _ => Side::Missing,
    })
}

/// The working-tree side `wt` as `git diff` compares it with `blob` under `core.autocrlf` (true or input): its CRLF
/// read as LF when the blob has none (a checkout wrote them). Else, or with autocrlf off, as it is: a real change.
/// shortcut: `text`/`eol` attributes are not read; ask `git check-attr` too if a repository relies on them alone.
fn autocrlf_view(repo: &Repo, blob: &Side, wt: Side) -> Side {
    let crlf = |b: &[u8]| b.windows(2).any(|p| p == b"\r\n");
    let (Side::Bytes(b), Side::Bytes(w)) = (blob, &wt) else {
        return wt;
    };
    if crlf(b) || !crlf(w) {
        return wt;
    }
    let autocrlf = run_git(
        repo.git(&[], &["config", "--get", "core.autocrlf"]),
        READ_TIMEOUT,
        SMALL_OUT_MAX,
    )
    .is_ok_and(|r| {
        r.ok && matches!(
            String::from_utf8_lossy(&r.out)
                .trim()
                .to_ascii_lowercase()
                .as_str(),
            "true" | "yes" | "on" | "1" | "input"
        )
    });
    if !autocrlf {
        return wt;
    }
    let mut out = Vec::with_capacity(w.len());
    let mut i = 0;
    while i < w.len() {
        if w[i] == b'\r' && w.get(i + 1) == Some(&b'\n') {
            i += 1;
        }
        out.push(w[i]);
        i += 1;
    }
    Side::Bytes(out)
}

/// Validates a relative `/`-separated repository file path (no `.`, `..`, `.git`, empty segments, or control chars).
fn validate_rel_path(repo: &Repo, rel: &str) -> CmdResult<()> {
    let ns = repo.ns();
    let mut loc = repo.loc.clone();
    if rel.is_empty()
        || rel.len() > 4096
        || rel
            .split('/')
            .any(|p| p.is_empty() || p == "." || p.eq_ignore_ascii_case(".git"))
        || (ns.windows && rel.contains('\\'))
        || ns.push(&mut loc, rel, false).is_none()
    {
        return Err("err.fs.invalidPath".into());
    }
    Ok(())
}

/// A working-tree file as git sees it: not through a linked folder, and a link as its target text.
fn read_worktree(mut path: PathBuf, rel: &str) -> CmdResult<Side> {
    let parts: Vec<&str> = rel.split('/').collect();
    for (i, part) in parts.iter().enumerate() {
        path.push(part);
        let Ok(meta) = std::fs::symlink_metadata(&path) else {
            return Ok(Side::Missing);
        };
        if meta.file_type().is_symlink() {
            return Ok(match std::fs::read_link(&path) {
                Ok(target) if i + 1 == parts.len() => {
                    Side::Bytes(target.to_string_lossy().into_owned().into_bytes())
                }
                _ => Side::Missing,
            });
        }
    }
    match crate::types::read_bytes_capped(&path, DIFF_SIDE_MAX) {
        Ok(bytes) => Ok(Side::Bytes(bytes)),
        Err(crate::types::ReadCappedErr::TooBig) => Ok(Side::TooLarge),
        Err(crate::types::ReadCappedErr::NotFile) => Ok(Side::Missing),
        Err(crate::types::ReadCappedErr::Io(e)) => Err(crate::err!("err.fs.read", error = e)),
    }
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GitFileDiff {
    /// Text in HEAD; null when the file is not in HEAD, or for binary or too large content
    pub before: Option<String>,
    /// Text in the working tree; null when it is deleted, or for binary or too large content
    pub after: Option<String>,
    pub binary: bool,
    pub too_large: bool,
}

/// A file as in HEAD, or in the full commit hash `base` (`orig`: its path there, for a rename), and in the working tree.
/// `file` and `orig` are relative `/`-separated paths as `git_changed_files` lists them, without `.`, `..` or empty
/// components. When `staged` is `Some(true)`, compares `HEAD` against the index; when `Some(false)`, compares the index
/// (falling back to `HEAD`) against the working tree.
#[tauri::command]
pub async fn git_file_diff(
    path: String,
    distro: Option<String>,
    file: String,
    orig: Option<String>,
    base: Option<String>,
    staged: Option<bool>,
) -> CmdResult<GitFileDiff> {
    blocking(move || {
        if base.as_deref().is_some_and(|b| !valid_sha(b)) {
            return Err("err.git.branchName".into());
        }
        let repo = Repo::find(&path, distro).ok_or("err.git.noRepo")?;
        let ns = repo.ns();
        for rel in std::iter::once(&file).chain(&orig) {
            validate_rel_path(&repo, rel)?;
        }
        let before_path = orig.as_deref().unwrap_or(&file);
        let head_spec = format!("{}:{before_path}", base.as_deref().unwrap_or("HEAD"));
        // `:0:` keeps a file whose name looks like a stage (`2:x`) from reading another index entry
        let index_spec = format!(":0:{file}");
        let (before, after) = match (base.is_none(), staged) {
            (true, Some(true)) => (
                read_blob(&repo, &head_spec)?,
                read_blob(&repo, &index_spec)?,
            ),
            (true, Some(false)) => {
                let idx = read_blob(&repo, &index_spec)?;
                let b = if idx == Side::Missing {
                    read_blob(&repo, &head_spec)?
                } else {
                    idx
                };
                let a = autocrlf_view(&repo, &b, read_worktree(ns.host(&repo.loc), &file)?);
                (b, a)
            }
            _ => {
                let b = read_blob(&repo, &head_spec)?;
                let mut a = autocrlf_view(&repo, &b, read_worktree(ns.host(&repo.loc), &file)?);
                // Staged-then-reverted (MM) or staged-then-deleted (AD): HEAD matches working tree while index differs.
                if base.is_none() && b == a {
                    let idx = read_blob(&repo, &index_spec)?;
                    if idx != b {
                        a = idx;
                    }
                }
                (b, a)
            }
        };
        let mut diff = GitFileDiff {
            before: None,
            after: None,
            binary: false,
            too_large: false,
        };
        for (side, slot) in [(before, &mut diff.before), (after, &mut diff.after)] {
            match side {
                Side::Missing => {}
                Side::TooLarge => diff.too_large = true,
                // Check the full capped buffer (up to 1 MiB) for NUL bytes so raw NULs never reach the text diff view.
                Side::Bytes(b) if b.contains(&0) => diff.binary = true,
                Side::Bytes(b) => match String::from_utf8(b) {
                    Ok(text) => *slot = Some(text),
                    Err(_) => diff.binary = true,
                },
            }
        }
        if diff.binary || diff.too_large {
            (diff.before, diff.after) = (None, None);
        }
        Ok(diff)
    })
    .await
}

#[tauri::command]
pub async fn git_worktrees(path: String, distro: Option<String>) -> CmdResult<Vec<GitWorktree>> {
    blocking(move || {
        let repo = Repo::find(&path, distro).ok_or("err.git.noRepo")?;
        let args = ["worktree", "list", "--porcelain", "-z"];
        let ran = run_git(repo.git(&[], &args), READ_TIMEOUT, SMALL_OUT_MAX)?;
        if !ran.ok || ran.over {
            return Err(ran.error());
        }
        parse_worktrees(&ran.out).ok_or_else(|| "err.git.output".into())
    })
    .await
}

/// Creates branch `branch` (or checks out an existing branch when `existing` is true) in a new worktree
/// `<parent>/<main-repo>-worktrees/<branch-slug>`; returns its folder in the caller's namespace.
#[tauri::command]
pub async fn git_worktree_add(
    path: String,
    distro: Option<String>,
    branch: String,
    base: Option<String>,
    existing: Option<bool>,
) -> CmdResult<String> {
    blocking(move || {
        let use_existing = existing.unwrap_or(false);
        if !valid_branch(&branch)
            || (!use_existing && base.as_deref().is_some_and(|b| !valid_rev(b)))
        {
            return Err("err.git.branchName".into());
        }
        let repo = Repo::find(&path, distro).ok_or("err.git.noRepo")?;
        let ns = repo.ns();
        // Anchor `-worktrees` to the main repository (or bare common dir) so branching from a worktree creates a sibling, not nested folders.
        let mut dir = repo
            .worktree_of
            .as_deref()
            .or(repo.common_dir_display.as_deref())
            .and_then(|main| ns.parse(main))
            .unwrap_or_else(|| repo.loc.clone());
        let name = dir.parts.pop().ok_or("err.git.noParent")?;
        dir.parts.push(format!("{name}-worktrees"));
        // A link (or a file) there could send the checkout anywhere
        let parent_ok = std::fs::symlink_metadata(ns.host(&dir)).map_or(true, |m| m.is_dir());
        dir.parts.push(branch_slug(&branch));
        let target = ns.display(&dir);
        if !parent_ok || std::fs::symlink_metadata(ns.host(&dir)).is_ok() {
            return Err(crate::err!("err.git.worktreeExists", path = target));
        }
        let args = if use_existing {
            vec!["worktree", "add", &target, &branch]
        } else {
            let mut a = vec!["worktree", "add", "-b", &branch, &target];
            a.extend(base.as_deref());
            a
        };
        let ran = run_git(
            repo.git(&repo.filter_guards()?, &args),
            WRITE_TIMEOUT,
            SMALL_OUT_MAX,
        )?;
        if !ran.ok {
            return Err(ran.error());
        }
        Ok(target)
    })
    .await
}

/// Content fingerprint of a working-tree file (capped at 256 KiB; larger files hash size + mtime)
/// so agent review can detect zero-net edits, binary edits, reverts and shrunk diffs.
fn file_fingerprint(root_host: &std::path::Path, rel: &str) -> String {
    let hex8 = |h: &[u8]| -> String { h.iter().take(8).map(|b| format!("{b:02x}")).collect() };
    let mut path = root_host.to_path_buf();
    let parts: Vec<&str> = rel.split('/').collect();
    for (i, part) in parts.iter().enumerate() {
        path.push(part);
        let Ok(meta) = std::fs::symlink_metadata(&path) else {
            return "missing".into();
        };
        let last = i + 1 == parts.len();
        if meta.file_type().is_symlink() {
            // A final symlink is fingerprinted by its target text; an intermediate symlink could lead outside
            // the repository, so never follow it.
            if !last {
                return "missing".into();
            }
            let target = std::fs::read_link(&path)
                .map(|t| t.to_string_lossy().into_owned())
                .unwrap_or_default();
            let h = Sha256::digest(target.as_bytes());
            return format!("link:{}", hex8(&h));
        }
        if !last {
            if !meta.is_dir() {
                return "missing".into();
            }
            continue;
        }
        if !meta.is_file() {
            return "other".into();
        }
        const HASH_CAP: u64 = 256 * 1024;
        if meta.len() <= HASH_CAP
            && let Ok(bytes) = crate::types::read_bytes_capped(&path, HASH_CAP)
        {
            let h = Sha256::digest(&bytes);
            return hex8(&h);
        }
        let mtime = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis())
            .unwrap_or(0);
        return format!("sz:{}:{mtime}", meta.len());
    }
    "missing".into()
}

/// Read-only in-memory snapshot of a repository's state (HEAD + per-file diff stats + untracked files + fingerprints).
/// Never writes to the repository.
#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GitSnapshot {
    pub root: String,
    /// Full HEAD commit hash (40/64 hex chars), None on an unborn branch
    pub head: Option<String>,
    /// Tracked files changed against HEAD (capped at FILES_MAX)
    pub files: Vec<GitFileStat>,
    /// Untracked file paths (capped at FILES_MAX)
    pub untracked: Vec<String>,
    /// Content fingerprints of changed & untracked files (detects zero-net edits, binary changes, and unborn staged files)
    pub fingerprints: HashMap<String, String>,
    /// What `git_change_summary` would say for the badge at this moment
    pub summary: GitChangeSummary,
}

/// Captures a read-only baseline/current snapshot of the repository holding `path`; None outside a repository.
#[tauri::command]
pub async fn git_snapshot(path: String, distro: Option<String>) -> CmdResult<Option<GitSnapshot>> {
    blocking(move || {
        let Some(repo) = Repo::find(&path, distro) else {
            return Ok(None);
        };
        let (guards, hides_untracked) = repo.read_config()?;
        let rev = run_git(
            repo.git(&[], &["rev-parse", "--verify", "-q", "HEAD"]),
            READ_TIMEOUT,
            SMALL_OUT_MAX,
        )?;
        let head = if rev.ok && !rev.over {
            let s = String::from_utf8_lossy(&rev.out).trim().to_owned();
            valid_sha(&s).then_some(s)
        } else {
            None
        };
        let status = repo.status(&guards, true)?;
        let mut untracked: Vec<String> = Vec::new();
        let mut tracked_paths: Vec<String> = Vec::new();
        for c in &status {
            if c.kind == GitChangeKind::Untracked {
                untracked.push(c.path.clone());
            } else {
                tracked_paths.push(c.path.clone());
            }
        }
        untracked.truncate(FILES_MAX);
        let mut files = if head.is_some() && !tracked_paths.is_empty() {
            let args = [
                "diff",
                "--numstat",
                "-z",
                "--no-renames",
                "--no-ext-diff",
                "--no-textconv",
                "--ignore-submodules=all",
                "HEAD",
                "--",
            ];
            let ran = run_git(repo.git(&guards, &args), READ_TIMEOUT, LIST_OUT_MAX)?;
            if ran.ok && !ran.over {
                parse_numstat_files(&ran.out).ok_or("err.git.output")?
            } else {
                Vec::new()
            }
        } else if head.is_none() && !tracked_paths.is_empty() {
            // Unborn repo: list staged files so initial work isn't invisible
            tracked_paths
                .iter()
                .take(FILES_MAX)
                .map(|p| GitFileStat {
                    path: p.clone(),
                    insertions: 0,
                    deletions: 0,
                })
                .collect()
        } else {
            Vec::new()
        };
        let lines = files.iter().fold((0u64, 0u64), |sum, f| {
            (
                sum.0.saturating_add(f.insertions),
                sum.1.saturating_add(f.deletions),
            )
        });
        let mut summary = summarize(&repo, &dedupe_changes(status), lines);
        if hides_untracked {
            summary.untracked = 0;
        }
        files.truncate(FILES_MAX);
        // Paths come from the index/status output (untrusted): never fingerprint a path outside the repository.
        for p in files
            .iter()
            .map(|f| f.path.as_str())
            .chain(untracked.iter().map(String::as_str))
        {
            validate_rel_path(&repo, p)?;
        }
        // Compute lightweight content fingerprints for up to 512 dirty/untracked files
        let root_host = repo.ns().host(&repo.loc);
        let mut fingerprints = HashMap::new();
        for p in files
            .iter()
            .map(|f| f.path.as_str())
            .chain(untracked.iter().map(String::as_str))
            .take(512)
        {
            fingerprints.insert(p.to_owned(), file_fingerprint(&root_host, p));
        }
        Ok(Some(GitSnapshot {
            root: repo.root,
            head,
            files,
            untracked,
            fingerprints,
            summary,
        }))
    })
    .await
}

/// Read-only per-file numstat between a validated commit hash `base` and the current working tree.
#[tauri::command]
pub async fn git_diff_stat(
    path: String,
    distro: Option<String>,
    base: String,
) -> CmdResult<Option<Vec<GitFileStat>>> {
    blocking(move || {
        if !valid_sha(&base) {
            return Err("err.git.branchName".into());
        }
        let Some(repo) = Repo::find(&path, distro) else {
            return Ok(None);
        };
        let guards = repo.filter_guards()?;
        let args = [
            "diff",
            "--numstat",
            "-z",
            "--no-renames",
            "--no-ext-diff",
            "--no-textconv",
            "--ignore-submodules=all",
            base.as_str(),
            "--",
        ];
        let ran = run_git(repo.git(&guards, &args), READ_TIMEOUT, LIST_OUT_MAX)?;
        if !ran.ok || ran.over {
            return Ok(None);
        }
        let mut files = parse_numstat_files(&ran.out).ok_or("err.git.output")?;
        files.truncate(FILES_MAX);
        Ok(Some(files))
    })
    .await
}

/// Deletes what is left of a folder, with the same short retries as `git_worktree_remove`. Links in it are not followed.
fn delete_rest(dir: &std::path::Path) -> bool {
    (0..3).any(|_| {
        std::thread::sleep(Duration::from_millis(180));
        std::fs::remove_dir_all(dir).is_ok() || matches!(dir.try_exists(), Ok(false))
    })
}

/// Removes the linked worktree whose root is `path`. Never forced unless `force` is explicitly true;
/// optionally deletes its local branch when `delete_branch` is true. Some(error): the worktree is gone but its branch
/// could not be deleted (`-d` refuses one not fully merged).
#[tauri::command]
pub async fn git_worktree_remove(
    path: String,
    distro: Option<String>,
    force: Option<bool>,
    delete_branch: Option<bool>,
) -> CmdResult<Option<String>> {
    blocking(move || {
        let repo = Repo::find(&path, distro).ok_or("err.git.noRepo")?;
        if !repo.linked() || repo.ns().parse(&path).as_ref() != Some(&repo.loc) {
            return Err("err.git.notWorktree".into());
        }
        let branch_to_delete = if delete_branch.unwrap_or(false) {
            read_small(&repo.git_dir.join("HEAD"))
                .and_then(|h| parse_head(repo.root.clone(), &h).branch)
        } else {
            None
        };
        // Run from the parent repo or bare repo common dir so git never holds a CWD handle on the worktree being deleted (required on Windows).
        let run_dir = repo
            .worktree_of
            .as_deref()
            .or(repo.common_dir_display.as_deref())
            .unwrap_or(&repo.root);
        let guards = repo.filter_guards()?;
        // `worktree remove` and `branch -d/-D` may run reference-transaction/post-checkout config hooks
        // from the main repository (whose config.worktree differs from the removed worktree's).
        let mut run_guards = guards.clone();
        if let Some(main) = Repo::find(run_dir, repo.distro.clone()) {
            run_guards.extend(main.filter_guards()?);
        }
        for event in ["reference-transaction", "post-checkout"] {
            let flag = format!("hook.{event}.enabled=false");
            if !run_guards.iter().any(|g| g == &flag) {
                run_guards.push("-c".into());
                run_guards.push(flag);
            }
        }
        let mut args = vec!["worktree", "remove"];
        if force.unwrap_or(false) {
            args.push("--force");
        }
        args.push(repo.root.as_str());
        // Retry briefly on Windows when a closing terminal's shell is still releasing its CWD handle.
        let mut last_err = String::new();
        let mut removed = false;
        for attempt in 0..4 {
            let ran = run_git(
                repo.git_in(run_dir, &run_guards, &args),
                WRITE_TIMEOUT,
                SMALL_OUT_MAX,
            )?;
            if ran.ok {
                removed = true;
                break;
            }
            last_err = ran.error();
            let err_lower = ran.err.to_ascii_lowercase();
            // git forgets the worktree even when it could not delete the whole folder (it had no changes): running it
            // again cannot work, only the rest of the folder is left to delete. Not in WSL: through the Windows share
            // a link in it may be followed.
            if err_lower.contains("failed to delete")
                && matches!(repo.git_dir.try_exists(), Ok(false))
            {
                removed = repo.distro.is_none() && delete_rest(&repo.ns().host(&repo.loc));
                break;
            }
            let retryable = attempt < 3
                && (err_lower.contains("permission denied")
                    || err_lower.contains("device or resource busy")
                    || err_lower.contains("being used by another process")
                    || err_lower.contains("failed to delete"));
            if !retryable {
                return Err(last_err);
            }
            std::thread::sleep(Duration::from_millis(180));
        }
        if !removed {
            return Err(last_err);
        }
        if let Some(branch) = branch_to_delete.filter(|b| valid_branch(b)) {
            let flag = if force.unwrap_or(false) { "-D" } else { "-d" };
            let ran = run_git(
                repo.git_in(run_dir, &run_guards, &["branch", flag, &branch]),
                READ_TIMEOUT,
                SMALL_OUT_MAX,
            )?;
            if !ran.ok {
                return Ok(Some(ran.error()));
            }
        }
        Ok(None)
    })
    .await
}

/// Drops a worktree of the repository holding `path` whose folder is gone (`git_worktree_remove` needs the folder):
/// `worktree` as `git_worktrees` lists it, prunable.
#[tauri::command]
pub async fn git_worktree_prune(
    path: String,
    distro: Option<String>,
    worktree: String,
) -> CmdResult<()> {
    blocking(move || {
        let repo = Repo::find(&path, distro).ok_or("err.git.noRepo")?;
        let list = run_git(
            repo.git(&[], &["worktree", "list", "--porcelain", "-z"]),
            READ_TIMEOUT,
            SMALL_OUT_MAX,
        )?;
        if !list.ok || list.over {
            return Err(list.error());
        }
        let listed = parse_worktrees(&list.out).ok_or("err.git.output")?;
        if !listed.iter().any(|w| w.prunable && w.path == worktree) {
            return Err("err.git.notWorktree".into());
        }
        // Not forced: a locked one stays, and a folder that is back again is checked for changes (guarded)
        let guards = repo.filter_guards()?;
        let ran = run_git(
            repo.git(&guards, &["worktree", "remove", &worktree]),
            WRITE_TIMEOUT,
            SMALL_OUT_MAX,
        )?;
        if ran.ok { Ok(()) } else { Err(ran.error()) }
    })
    .await
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GitBranch {
    pub name: String,
    pub current: bool,
    pub upstream: Option<String>,
}

#[tauri::command]
pub async fn git_branches(path: String, distro: Option<String>) -> CmdResult<Vec<GitBranch>> {
    blocking(move || {
        let repo = Repo::find(&path, distro).ok_or("err.git.noRepo")?;
        let args = [
            "for-each-ref",
            // `refname:short` gives `heads/<name>` when a tag has the same name; checking that out detaches HEAD
            "--format=%(refname:lstrip=2)%00%(HEAD)%00%(upstream:short)%00",
            "--sort=-committerdate",
            "refs/heads",
        ];
        let ran = run_git(repo.git(&[], &args), READ_TIMEOUT, SMALL_OUT_MAX)?;
        if !ran.ok || ran.over {
            return Err(ran.error());
        }
        let text = String::from_utf8_lossy(&ran.out);
        let mut fields = text.split('\0');
        let mut list = Vec::new();
        while let Some(name) = fields.next() {
            let name = name.trim();
            if name.is_empty() {
                continue;
            }
            let head = fields.next().unwrap_or("");
            let up = fields.next().unwrap_or("").trim();
            list.push(GitBranch {
                name: name.to_owned(),
                current: head.trim() == "*",
                upstream: (!up.is_empty()).then(|| up.to_owned()),
            });
            if list.len() >= WORKTREES_MAX {
                break;
            }
        }
        Ok(list)
    })
    .await
}

#[tauri::command]
pub async fn git_checkout(
    path: String,
    distro: Option<String>,
    branch: String,
    create: Option<bool>,
) -> CmdResult<()> {
    blocking(move || {
        if !valid_branch(&branch) {
            return Err("err.git.branchName".into());
        }
        let repo = Repo::find(&path, distro).ok_or("err.git.noRepo")?;
        let guards = repo.filter_guards()?;
        let args: Vec<&str> = if create.unwrap_or(false) {
            vec!["checkout", "-b", &branch]
        } else {
            // `--`: a name that is no branch but a file must not restore the file
            vec!["checkout", &branch, "--"]
        };
        let ran = run_git(repo.git(&guards, &args), WRITE_TIMEOUT, SMALL_OUT_MAX)?;
        if ran.ok {
            count_cache().invalidate_repo(repo.distro.as_deref(), &repo.root);
            Ok(())
        } else {
            Err(ran.error())
        }
    })
    .await
}

/// `files` in runs of at most PATH_ARGS_MAX bytes (a longer path alone), each path with its quotes and space.
fn path_batches(files: &[String]) -> Vec<&[String]> {
    let mut out = Vec::new();
    let (mut start, mut len) = (0, 0);
    for (i, f) in files.iter().enumerate() {
        if i > start && len + f.len() + 3 > PATH_ARGS_MAX {
            out.push(&files[start..i]);
            (start, len) = (i, 0);
        }
        len += f.len() + 3;
    }
    out.push(&files[start..]);
    out
}

/// `git <args> <files>`, in as many runs as the paths need; stops at the first one that fails.
fn run_on_paths(repo: &Repo, guards: &[String], args: &[&str], files: &[String]) -> CmdResult<()> {
    for batch in path_batches(files) {
        let mut args = args.to_vec();
        args.extend(batch.iter().map(String::as_str));
        let ran = run_git(repo.git(guards, &args), WRITE_TIMEOUT, SMALL_OUT_MAX)?;
        if !ran.ok {
            return Err(ran.error());
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn git_stage(path: String, distro: Option<String>, files: Vec<String>) -> CmdResult<()> {
    blocking(move || {
        let repo = Repo::find(&path, distro).ok_or("err.git.noRepo")?;
        if files.is_empty() || files.len() > FILES_MAX {
            return Err("err.fs.invalidPath".into());
        }
        for f in &files {
            validate_rel_path(&repo, f)?;
        }
        let guards = repo.filter_guards()?;
        run_on_paths(&repo, &guards, &["add", "--"], &files)
    })
    .await
}

#[tauri::command]
pub async fn git_unstage(
    path: String,
    distro: Option<String>,
    files: Vec<String>,
) -> CmdResult<()> {
    blocking(move || {
        let repo = Repo::find(&path, distro).ok_or("err.git.noRepo")?;
        // A rename is listed once and unstaged by both its paths
        if files.is_empty() || files.len() > 2 * FILES_MAX {
            return Err("err.fs.invalidPath".into());
        }
        for f in &files {
            validate_rel_path(&repo, f)?;
        }
        let guards = repo.filter_guards()?;
        let has_head = run_git(
            repo.git(&[], &["rev-parse", "--verify", "-q", "HEAD"]),
            READ_TIMEOUT,
            SMALL_OUT_MAX,
        )
        .is_ok_and(|r| r.ok);
        let args: &[&str] = if has_head {
            &["reset", "-q", "HEAD", "--"]
        } else {
            // `-f`: a file changed since it was staged ("AM") is refused without it; `--cached` keeps the file itself
            &["rm", "--cached", "-f", "-q", "--"]
        };
        run_on_paths(&repo, &guards, args, &files)
    })
    .await
}

#[tauri::command]
pub async fn git_discard(
    path: String,
    distro: Option<String>,
    file: String,
    untracked: bool,
    orig: Option<String>,
) -> CmdResult<()> {
    blocking(move || {
        let repo = Repo::find(&path, distro).ok_or("err.git.noRepo")?;
        for rel in std::iter::once(&file).chain(&orig) {
            validate_rel_path(&repo, rel)?;
        }
        let guards = repo.filter_guards()?;
        if untracked {
            // A name that is not UTF-8 is listed lossily (U+FFFD) and names no file, or another one
            if file.contains('\u{FFFD}') {
                return Err("err.fs.invalidPath".into());
            }
            // Confirm git actually considers this path untracked so tracked files / metadata are never deleted.
            let status = repo.status(&guards, true)?;
            let is_untracked = status
                .iter()
                .any(|c| c.kind == GitChangeKind::Untracked && c.path == file);
            if !is_untracked {
                return Err("err.fs.invalidPath".into());
            }
            let mut full = repo.ns().host(&repo.loc);
            let parts: Vec<&str> = file.split('/').collect();
            for (i, part) in parts.iter().enumerate() {
                full.push(part);
                let Ok(m) = std::fs::symlink_metadata(&full) else {
                    return Ok(());
                };
                let is_last = i + 1 == parts.len();
                if !is_last {
                    // Never traverse or delete an intermediate symlink component.
                    if m.file_type().is_symlink() || !m.is_dir() {
                        return Err("err.fs.invalidPath".into());
                    }
                    continue;
                }
                if m.file_type().is_symlink() {
                    #[cfg(windows)]
                    let res = if full.is_dir() {
                        std::fs::remove_dir(&full)
                    } else {
                        std::fs::remove_file(&full)
                    };
                    #[cfg(not(windows))]
                    let res = std::fs::remove_file(&full);
                    res.map_err(|e| crate::err!("err.fs.read", error = e))?;
                    return Ok(());
                }
                if m.is_file() {
                    std::fs::remove_file(&full)
                        .map_err(|e| crate::err!("err.fs.read", error = e))?;
                }
            }
            return Ok(());
        }
        let ran = run_git(
            repo.git(&guards, &["checkout", "HEAD", "--", &file]),
            WRITE_TIMEOUT,
            SMALL_OUT_MAX,
        )?;
        if ran.ok {
            return Ok(());
        }
        // Newly staged (`Added`) files do not exist in HEAD yet: remove from index + working tree cleanly.
        let status = repo.status(&guards, true)?;
        // A staged rename: its old path comes back from HEAD first, then the new one goes as an added file would
        if let Some(orig) = orig.as_deref().filter(|o| {
            status.iter().any(|c| {
                c.kind == GitChangeKind::Renamed && c.path == file && c.orig.as_deref() == Some(*o)
            })
        }) {
            // A file made at the old path since (listed as untracked, or ignored) is not overwritten
            if std::fs::symlink_metadata(repo.ns().host(&repo.loc).join(orig)).is_ok() {
                return Err("err.fs.exists".into());
            }
            let back = run_git(
                repo.git(&guards, &["checkout", "HEAD", "--", orig]),
                WRITE_TIMEOUT,
                SMALL_OUT_MAX,
            )?;
            if !back.ok {
                return Err(back.error());
            }
            let rm = run_git(
                repo.git(&guards, &["rm", "-f", "-q", "--", &file]),
                WRITE_TIMEOUT,
                SMALL_OUT_MAX,
            )?;
            return if rm.ok { Ok(()) } else { Err(rm.error()) };
        }
        if status
            .iter()
            .any(|c| c.kind == GitChangeKind::Added && c.path == file)
        {
            let rm = run_git(
                repo.git(&guards, &["rm", "-f", "--", &file]),
                WRITE_TIMEOUT,
                SMALL_OUT_MAX,
            )?;
            return if rm.ok { Ok(()) } else { Err(rm.error()) };
        }
        Err(ran.error())
    })
    .await
}

#[tauri::command]
pub async fn git_commit(
    path: String,
    distro: Option<String>,
    message: String,
) -> CmdResult<String> {
    blocking(move || {
        let msg = message.trim();
        if msg.is_empty() || msg.len() > 16_384 {
            return Err("err.git.commitMessage".into());
        }
        let repo = Repo::find(&path, distro).ok_or("err.git.noRepo")?;
        repo.refuse_programs(SIGN_KEYS)?;
        let guards = repo.filter_guards()?;
        let ran = run_git(
            repo.git(&guards, &["commit", "-m", msg]),
            WRITE_TIMEOUT,
            SMALL_OUT_MAX,
        )?;
        if !ran.ok {
            return Err(ran.error());
        }
        count_cache().invalidate_repo(repo.distro.as_deref(), &repo.root);
        Ok(String::from_utf8_lossy(&ran.out)
            .lines()
            .next()
            .unwrap_or("")
            .trim()
            .to_owned())
    })
    .await
}

/// Network-enabled git sync (`fetch`, `pull`, `push`): explicitly requested by the user,
/// keeps `GIT_TERMINAL_PROMPT=0` so it never hangs on credentials. A repository that sets a program for it is
/// refused; GIT_ALLOW_PROTOCOL (overrides all config) allows no transport that runs one (`ext::`, remote helpers).
/// A push to a local repository gets LOCAL_RECEIVE_PACK; a fetch/pull from one gets LOCAL_UPLOAD_PACK.
#[tauri::command]
pub async fn git_sync(path: String, distro: Option<String>, op: String) -> CmdResult<String> {
    blocking(move || {
        let args: &[&str] = match op.as_str() {
            "fetch" => &["fetch", "--prune", "--no-recurse-submodules"],
            // `--no-rebase`: an interactive rebase (`pull.rebase=interactive`) runs the configured editor.
            // `--no-autostash`: putting local changes back is a three-way merge, which runs a `merge.*.driver`
            "pull" => &[
                "pull",
                "--ff-only",
                "--no-rebase",
                "--no-autostash",
                "--no-recurse-submodules",
            ],
            // The first push of a new branch creates it on the remote (git 2.37 and newer; older ones refuse as before)
            "push" => &[
                "-c",
                "push.autoSetupRemote=true",
                "push",
                "--no-recurse-submodules",
            ],
            _ => return Err("err.git.output".into()),
        };
        let repo = Repo::find(&path, distro).ok_or("err.git.noRepo")?;
        repo.refuse_programs(SYNC_KEYS)?;
        let receive_pack = match op.as_str() {
            "push" => repo.push_receive_pack()?,
            _ => None,
        };
        let upload_pack = match op.as_str() {
            "fetch" | "pull" => repo.fetch_upload_pack()?,
            _ => None,
        };
        let guards = repo.filter_guards()?;
        let wsl = repo.wsl_exe.as_deref().zip(repo.distro.as_deref());
        let net_env: [(&str, &str); 5] = [
            ("GIT_OPTIONAL_LOCKS", "0"),
            ("GIT_TERMINAL_PROMPT", "0"),
            ("LC_ALL", "C"),
            ("GIT_ALLOW_PROTOCOL", "https:http:ssh:git:file"),
            ("GIT_LFS_SKIP_SMUDGE", "1"),
        ];
        let run = |args: &[&str]| {
            let mut cmd = match wsl {
                Some((exe, d)) => {
                    let mut c = Command::new(exe);
                    c.args(["-d", d, "--cd", "/", "--exec", "/usr/bin/env"])
                        .args(net_env.map(|(k, v)| format!("{k}={v}")))
                        .arg("git");
                    c
                }
                None => {
                    let mut c = Command::new("git");
                    clear_git_env(&mut c);
                    c.envs(net_env);
                    c
                }
            };
            cmd.arg("-C")
                .arg(&repo.root)
                .args(GUARD_ARGS)
                .args(&guards)
                .args(args)
                .args(receive_pack)
                .args(upload_pack);
            run_git(cmd, SYNC_TIMEOUT, SMALL_OUT_MAX)
        };
        let mut ran = run(args)?;
        // git before 2.27 stashes only for a rebase and refuses the option without one
        if !ran.ok
            && ran
                .err
                .contains("autostash option is only valid with --rebase")
        {
            let args: Vec<&str> = args
                .iter()
                .copied()
                .filter(|a| *a != "--no-autostash")
                .collect();
            ran = run(&args)?;
        }
        if !ran.ok {
            return Err(ran.error());
        }
        count_cache().invalidate_repo(repo.distro.as_deref(), &repo.root);
        let text = if !ran.out.is_empty() {
            String::from_utf8_lossy(&ran.out).trim().to_owned()
        } else {
            ran.err.trim().to_owned()
        };
        Ok(text)
    })
    .await
}

/// Zero-dependency background metadata watcher for `.git/HEAD`, `.git/index`, `.git/MERGE_HEAD`,
/// `.git/packed-refs`, and the active branch ref. Emits `"git-changed"` whenever a watched repo's
/// git metadata changes — even while the window is unfocused.
#[derive(Deserialize, Clone, Debug, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub struct WatchRepo {
    pub root: String,
    pub distro: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
struct GitChangedEvent {
    root: String,
    distro: Option<String>,
}

type WatchEntry = (PathBuf, Option<PathBuf>, u64);
/// Window label → its repositories
type WatchedRepos = HashMap<String, HashMap<WatchRepo, WatchEntry>>;

#[derive(Default)]
pub struct GitWatcher {
    /// Watched repositories keyed by window label so closing a palette or tab window never wipes another window's watches.
    repos: Arc<Mutex<WatchedRepos>>,
    /// Newest request per window: resolving a list is slow on WSL, so an older list finishing later must not bring
    /// back repositories the window stopped watching, nor re-add a closed window's.
    latest: Mutex<HashMap<String, u64>>,
    seq: std::sync::atomic::AtomicU64,
    started: Mutex<bool>,
}

impl GitWatcher {
    pub fn drop_window(&self, label: &str) {
        let mut latest = self
            .latest
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        latest.remove(label);
        self.repos
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(label);
    }

    /// Marks a new request of the window as its newest one.
    fn begin(&self, label: &str) -> u64 {
        let n = self.seq.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
        self.latest
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(label.to_owned(), n);
        n
    }

    /// Replaces the window's watch list unless a newer request (or the window's close) came in meanwhile; a repository
    /// still watched keeps its stamp so a change made in between is not missed.
    fn apply(
        &self,
        label: &str,
        n: u64,
        resolved: Vec<(WatchRepo, PathBuf, Option<PathBuf>, u64)>,
    ) -> bool {
        let latest = self
            .latest
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if latest.get(label) != Some(&n) {
            return false;
        }
        let mut by_win = self
            .repos
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let prev = by_win.get(label);
        let mut next = HashMap::new();
        for (w, git_dir, common, fresh_stamp) in resolved {
            let stamp = prev
                .and_then(|m| m.get(&w))
                .map(|(_, _, s)| *s)
                .unwrap_or(fresh_stamp);
            next.insert(w, (git_dir, common, stamp));
        }
        if next.is_empty() {
            by_win.remove(label);
        } else {
            by_win.insert(label.to_owned(), next);
        }
        true
    }
}

fn git_meta_stamp(git_dir: &std::path::Path, common_git_dir: Option<&std::path::Path>) -> u64 {
    let common = common_git_dir.unwrap_or(git_dir);
    let mut h: u64 = 14695981039346656037;
    let mix = |h: &mut u64, v: u64| {
        *h ^= v;
        *h = h.wrapping_mul(1099511628211);
    };
    let stat_file = |h: &mut u64, p: &std::path::Path| {
        if let Ok(m) = std::fs::metadata(p) {
            mix(h, m.len());
            if let Ok(t) = m.modified()
                && let Ok(d) = t.duration_since(UNIX_EPOCH)
            {
                mix(h, d.as_nanos() as u64);
            }
        } else {
            mix(h, 0);
        }
    };
    stat_file(&mut h, &git_dir.join("HEAD"));
    stat_file(&mut h, &git_dir.join("index"));
    stat_file(&mut h, &git_dir.join("MERGE_HEAD"));
    stat_file(&mut h, &git_dir.join("CHERRY_PICK_HEAD"));
    stat_file(&mut h, &git_dir.join("REVERT_HEAD"));
    stat_file(&mut h, &git_dir.join("rebase-merge"));
    stat_file(&mut h, &git_dir.join("rebase-apply"));
    stat_file(&mut h, &common.join("packed-refs"));
    stat_file(&mut h, &common.join("FETCH_HEAD"));
    if let Some(head) = read_small(&git_dir.join("HEAD"))
        && let Some(r) = head.trim().strip_prefix("ref:")
    {
        let r = r.trim();
        // Only follow safe `refs/...` paths inside `common_git_dir` (never UNC, drive letters, or traversal).
        if r.starts_with("refs/")
            && !r.contains("..")
            && !r.contains('\\')
            && !r.contains(':')
            && !r.chars().any(|c| c.is_control())
        {
            let mut ref_path = common.to_path_buf();
            for part in r.split('/') {
                if !part.is_empty() {
                    ref_path.push(part);
                }
            }
            stat_file(&mut h, &ref_path);
            if r.ends_with(REFTABLE_HEAD) {
                stat_file(&mut h, &common.join("reftable/tables.list"));
                stat_file(&mut h, &git_dir.join("reftable/tables.list"));
            }
        }
    }
    h
}

#[tauri::command]
pub async fn git_watch_repos<R: Runtime>(
    app: AppHandle<R>,
    window: tauri::WebviewWindow<R>,
    watcher: State<'_, GitWatcher>,
    repos: Vec<WatchRepo>,
) -> CmdResult<()> {
    let win_label = window.label().to_owned();
    let n = watcher.begin(&win_label);
    let resolved: Vec<(WatchRepo, PathBuf, Option<PathBuf>, u64)> =
        tokio::task::spawn_blocking(move || {
            repos
                .into_iter()
                .take(64)
                .filter_map(|w| {
                    if let Some(d) = w.distro.as_deref() {
                        crate::local::wsl_exe(d)?;
                    }
                    let ns = Ns {
                        distro: w.distro.as_deref(),
                        windows: cfg!(windows),
                    };
                    let (_loc, git_dir, common_loc, _wt) = ns.repo_info(&w.root)?;
                    let common = common_loc.map(|c| ns.host(&c));
                    let stamp = git_meta_stamp(&git_dir, common.as_deref());
                    Some((w, git_dir, common, stamp))
                })
                .collect()
        })
        .await
        .map_err(|e| e.to_string())?;

    if !watcher.apply(&win_label, n, resolved) {
        return Ok(());
    }

    let mut started = watcher
        .started
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if !*started {
        *started = true;
        let repos_arc = watcher.repos.clone();
        tauri::async_runtime::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_millis(1200));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            // Repositories being looked at: one on a network folder that stopped answering waits alone
            let busy: Arc<Mutex<HashSet<WatchRepo>>> = Arc::default();
            loop {
                interval.tick().await;
                for (w, dir, common, old) in due_repos(&repos_arc, &busy) {
                    let (app, repos, busy) = (app.clone(), repos_arc.clone(), busy.clone());
                    tokio::task::spawn_blocking(move || {
                        let now = git_meta_stamp(&dir, common.as_deref());
                        if now != old && set_stamp(&repos, &w, now) {
                            count_cache().invalidate_repo(w.distro.as_deref(), &w.root);
                            let _ = app.emit(
                                "git-changed",
                                GitChangedEvent {
                                    root: w.root.clone(),
                                    distro: w.distro.clone(),
                                },
                            );
                        }
                        lock_ok(&busy).remove(&w);
                    });
                }
            }
        });
    }
    Ok(())
}

fn lock_ok<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// The watched repositories (once each, whatever number of windows show them) that no look is running for; marks
/// them busy.
fn due_repos(
    repos: &Mutex<WatchedRepos>,
    busy: &Mutex<HashSet<WatchRepo>>,
) -> Vec<(WatchRepo, PathBuf, Option<PathBuf>, u64)> {
    let by_win = lock_ok(repos);
    let mut busy = lock_ok(busy);
    let mut due = Vec::new();
    for (w, (dir, common, stamp)) in by_win.values().flatten() {
        if busy.insert(w.clone()) {
            due.push((w.clone(), dir.clone(), common.clone(), *stamp));
        }
    }
    due
}

/// Stores the new stamp in every window showing the repository; false when none does any more.
fn set_stamp(repos: &Mutex<WatchedRepos>, w: &WatchRepo, now: u64) -> bool {
    let mut found = false;
    for win in lock_ok(repos).values_mut() {
        if let Some(entry) = win.get_mut(w) {
            entry.2 = now;
            found = true;
        }
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::Path;

    const UNIX: Ns = Ns {
        distro: None,
        windows: false,
    };
    const WIN: Ns = Ns {
        distro: None,
        windows: true,
    };
    const WSL: Ns = Ns {
        distro: Some("Ubuntu"),
        windows: true,
    };

    fn host(ns: &Ns, path: &str) -> Option<String> {
        ns.parse(path).map(|l| ns.host(&l).display().to_string())
    }

    #[tokio::test]
    async fn the_badge_leaves_out_untracked_files_the_user_hides() {
        let dir = tempfile::tempdir().unwrap();
        let s = |p: &Path| p.display().to_string();
        let repo = dir.path().join("dotfiles");
        assert!(git(dir.path(), &["init", "-q", "-b", "main", "dotfiles"]));
        write(&repo.join("u.txt"), "u\n");
        let untracked = async |badge| {
            let sum = git_change_summary(s(&repo), None, badge).await;
            sum.unwrap().unwrap().untracked
        };
        assert_eq!(untracked(Some(true)).await, 1);
        assert!(git(&repo, &["config", "status.showUntrackedFiles", "no"]));
        assert_eq!(untracked(Some(true)).await, 0);
        // Deleting a worktree asks without `badge`: nothing is left out
        assert_eq!(untracked(None).await, 1);
        let snap = git_snapshot(s(&repo), None).await.unwrap().unwrap();
        assert_eq!((snap.untracked.len(), snap.summary.untracked), (1, 0));
    }

    #[tokio::test]
    async fn a_reftable_repository_shows_its_branch() {
        let dir = tempfile::tempdir().unwrap();
        if !git(
            dir.path(),
            &["init", "-q", "--ref-format=reftable", "-b", "main", "r"],
        ) {
            eprintln!("skipped: this git has no reftable");
            return;
        }
        let s = |p: &Path| p.display().to_string();
        let repo = dir.path().join("r");
        let head = async || git_head(s(&repo), None, None).await.unwrap().unwrap();
        assert_eq!(head().await.branch.as_deref(), Some("main"));
        write(&repo.join("a.txt"), "a\n");
        assert!(git(&repo, &["add", "."]));
        assert!(git(&repo, &["commit", "-q", "-m", "a"]));
        let before = git_meta_stamp(&repo.join(".git"), None);
        assert!(git(&repo, &["checkout", "-q", "-b", "next"]));
        assert_ne!(git_meta_stamp(&repo.join(".git"), None), before);
        assert_eq!(head().await.branch.as_deref(), Some("next"));
        assert!(git(&repo, &["checkout", "-q", "--detach"]));
        let detached = head().await;
        assert_eq!(
            (detached.branch, detached.sha.map(|s| s.len())),
            (None, Some(7))
        );
    }

    #[test]
    fn split_config_gives_names_and_the_untracked_setting() {
        let out = b"global\0status.showuntrackedfiles\nno\0local\0filter.x.clean\na\nb\0local\0filter.y.required\0";
        assert_eq!(
            split_config(out),
            (
                b"global\0status.showuntrackedfiles\0local\0filter.x.clean\0local\0filter.y.required\0".to_vec(),
                true
            )
        );
        let last =
            b"global\0status.showuntrackedfiles\nno\0local\0status.showuntrackedfiles\nall\0";
        assert!(!split_config(last).1);
        assert!(!split_config(b"local\0status.showuntrackedfiles\0").1);
        assert_eq!(split_config(b""), (Vec::new(), false));
    }

    #[test]
    fn a_repository_still_being_looked_at_is_not_looked_at_again() {
        let repo = |root: &str| WatchRepo {
            root: root.into(),
            distro: None,
        };
        let entry = || (PathBuf::new(), None, 1u64);
        let win = |roots: &[&str]| roots.iter().map(|r| (repo(r), entry())).collect();
        let repos: Mutex<WatchedRepos> = Mutex::new(HashMap::from([
            ("main".into(), win(&["/a", "/b"])),
            ("tab-1".into(), win(&["/a"])),
        ]));
        let busy = Mutex::new(HashSet::new());
        assert_eq!(due_repos(&repos, &busy).len(), 2);
        assert!(due_repos(&repos, &busy).is_empty());
        busy.lock().unwrap().remove(&repo("/b"));
        let due = due_repos(&repos, &busy);
        assert_eq!(due.iter().map(|d| &d.0.root).collect::<Vec<_>>(), ["/b"]);
        assert!(set_stamp(&repos, &repo("/a"), 7));
        assert!(
            repos
                .lock()
                .unwrap()
                .values()
                .all(|w| w[&repo("/a")].2 == 7)
        );
        assert!(!set_stamp(&repos, &repo("/gone"), 7));
    }

    #[test]
    fn path_mapping() {
        // WSL: Windows drives directly, the rest through the distro share.
        assert_eq!(host(&WSL, "/mnt/c/src/app").as_deref(), Some(r"C:\src\app"));
        assert_eq!(host(&WSL, "/mnt/d").as_deref(), Some(r"D:\"));
        assert_eq!(
            host(&WSL, "/home/deploy/./app/").as_deref(),
            Some(r"\\wsl.localhost\Ubuntu\home\deploy\app")
        );
        assert_eq!(host(&WSL, "/").as_deref(), Some(r"\\wsl.localhost\Ubuntu\"));
        assert_eq!(
            host(&WSL, "/mnt/wsl/x").as_deref(),
            Some(r"\\wsl.localhost\Ubuntu\mnt\wsl\x")
        );
        // Windows: drive paths and Git Bash paths.
        assert_eq!(host(&WIN, r"c:\src\app").as_deref(), Some(r"C:\src\app"));
        assert_eq!(host(&WIN, "C:/src/app").as_deref(), Some(r"C:\src\app"));
        assert_eq!(host(&WIN, "/c/src/app").as_deref(), Some(r"C:\src\app"));
        assert_eq!(host(&WIN, "/d").as_deref(), Some(r"D:\"));
        // Unix passes through, normalized.
        assert_eq!(
            host(&UNIX, "/home/deploy//app/.").as_deref(),
            Some("/home/deploy/app")
        );
        assert_eq!(WSL.display(&WSL.parse("/mnt/c/src").unwrap()), "/mnt/c/src");
        assert_eq!(WIN.display(&WIN.parse("/c/src").unwrap()), r"C:\src");
    }

    #[test]
    fn rejects_unc_relative_and_traversal() {
        for bad in [
            r"\\host\share",
            r"\\host\share\repo",
            "//host/share",
            r"\\?\UNC\host\share",
            r"\\?\C:\src",
            r"\\.\pipe\x",
            r"\\wsl.localhost\Ubuntu\home",
            r"\\wsl$\Ubuntu\home",
            "C:",
            r"C:src",
            "/tmp/x",
            "src/app",
            "",
            r"C:\src\..\..\x",
            r"C:\src\.. \x",
            r"C:\a:stream",
            "C:\\a\u{0}b",
        ] {
            assert_eq!(host(&WIN, bad), None, "{bad:?}");
        }
        for bad in [
            "//host/share",
            r"\\host\share",
            "home/deploy",
            "/home/../etc",
            "/home/a\\b",
            "/home/a:b",
            "/home/\u{1b}x",
            "/mnt/c/..",
        ] {
            assert_eq!(host(&WSL, bad), None, "{bad:?}");
        }
        for bad in ["//host/share", "rel", "/a/../b", "/a/\nb"] {
            assert_eq!(host(&UNIX, bad), None, "{bad:?}");
        }
    }

    #[test]
    fn gitdir_resolution() {
        let base = WSL.parse("/home/deploy/wt").unwrap();
        let rel = WSL
            .gitdir(&base, "gitdir: ../repo/.git/worktrees/wt\n")
            .unwrap();
        assert_eq!(WSL.display(&rel), "/home/deploy/repo/.git/worktrees/wt");
        let abs = WSL.gitdir(&base, "gitdir: /mnt/c/repo/.git").unwrap();
        assert_eq!(WSL.host(&abs).display().to_string(), r"C:\repo\.git");
        // A .git file cannot point at a network share or above the root.
        assert_eq!(WSL.gitdir(&base, r"gitdir: \\host\share"), None);
        assert_eq!(WSL.gitdir(&base, "gitdir: ../../../../x"), None);
        let win = WIN.parse(r"C:\src\wt").unwrap();
        assert_eq!(WIN.gitdir(&win, r"gitdir: \\host\share\.git"), None);
        assert_eq!(WIN.gitdir(&win, "gitdir: //host/share/.git"), None);
        let abs = WIN
            .gitdir(&win, "gitdir: C:/src/repo/.git/worktrees/wt")
            .unwrap();
        assert_eq!(WIN.display(&abs), r"C:\src\repo\.git\worktrees\wt");
        assert_eq!(UNIX.gitdir(&base, "nope"), None);
    }

    #[test]
    fn head_parsing() {
        let sha = "0123456789abcdef0123456789abcdef01234567";
        assert_eq!(parse_head("/r".into(), sha).sha.as_deref(), Some("0123456"));
        let b = parse_head("/r".into(), "ref: refs/heads/feat/x\n");
        assert_eq!((b.branch.as_deref(), b.sha), (Some("feat/x"), None));
        let junk = parse_head("/r".into(), "garbage");
        assert_eq!((junk.branch, junk.sha), (None, None));
        assert_eq!(
            parse_head("/r".into(), "ref: refs/heads/a\u{1b}b").branch,
            None
        );
    }

    fn write(path: &Path, text: &str) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    /// The host's own namespace (Windows paths on Windows).
    const HOST: Ns = Ns {
        distro: None,
        windows: cfg!(windows),
    };

    #[test]
    fn finds_repositories() {
        let tmp = tempfile::tempdir().unwrap();
        let tmp = tmp.path();
        let s = |p: &Path| p.display().to_string();
        let repo = tmp.join("repo");
        write(&repo.join(".git/HEAD"), "ref: refs/heads/main\n");
        fs::create_dir_all(repo.join("src/deep")).unwrap();
        let want =
            |branch: Option<&str>, sha: Option<&str>, root: &Path, worktree_of: Option<&Path>| {
                Some(GitHead {
                    root: s(root),
                    branch: branch.map(String::from),
                    sha: sha.map(String::from),
                    ahead: None,
                    behind: None,
                    worktree_of: worktree_of.map(s),
                    state: None,
                })
            };
        assert_eq!(HOST.head(&s(&repo)), want(Some("main"), None, &repo, None));
        // From a nested folder, and from one that does not exist yet.
        assert_eq!(
            HOST.head(&s(&repo.join("src/deep"))),
            want(Some("main"), None, &repo, None)
        );
        assert_eq!(
            HOST.head(&s(&repo.join("gone/x"))),
            want(Some("main"), None, &repo, None)
        );

        // Worktree: a .git file with a relative gitdir, commondir pointing back to main repo, and a detached HEAD.
        let wt = tmp.join("wt");
        write(&wt.join(".git"), "gitdir: ../repo/.git/worktrees/wt\n");
        write(
            &repo.join(".git/worktrees/wt/HEAD"),
            "89abcdef0123456789abcdef0123456789abcdef\n",
        );
        write(&repo.join(".git/worktrees/wt/commondir"), "../..\n");
        assert_eq!(
            HOST.head(&s(&wt.join("a"))),
            want(None, Some("89abcde"), &wt, Some(&repo))
        );

        // A broken .git file stops the search.
        let broken = tmp.join("broken");
        write(&broken.join(".git"), "gitdir: missing\n");
        assert_eq!(HOST.head(&s(&broken)), None);

        // A folder without its own repository finds only what is above the temp folder (normally nothing).
        let plain = tmp.join("plain");
        fs::create_dir_all(&plain).unwrap();
        assert_eq!(HOST.head(&s(&plain)), HOST.head(&s(tmp)));
    }

    #[test]
    fn git_head_json() {
        let v = serde_json::to_value(parse_head("/r".into(), "ref: refs/heads/main")).unwrap();
        assert_eq!(
            v,
            serde_json::json!({"root": "/r", "branch": "main", "sha": null, "ahead": null, "behind": null, "worktreeOf": null, "state": null})
        );
        crate::types::api_ts::assert_matches("GitHead", &v);
    }

    #[test]
    fn count_parsing() {
        assert_eq!(parse_counts(b"3\t12\n"), Some((3, 12)));
        assert_eq!(parse_counts(b"0\t0"), Some((0, 0)));
        assert_eq!(parse_counts(b"4294967295\t0\n"), Some((u32::MAX, 0)));
        for bad in [
            &b""[..],
            b"\n",
            b"3",
            b"3 12\n",
            b"3\t12\t1\n",
            b"+3\t12\n",
            b"-1\t2\n",
            b"3\t\n",
            b"3\t12\n\n",
            b" 3\t12\n",
            b"4294967296\t0\n",
            b"99999999999999999999\t0\n",
            b"fatal: no upstream\n",
            b"\xff\t1\n",
        ] {
            assert_eq!(parse_counts(bad), None, "{bad:?}");
        }
    }

    fn argv(cmd: &Command) -> Vec<String> {
        std::iter::once(cmd.get_program())
            .chain(cmd.get_args())
            .map(|a| a.to_string_lossy().into_owned())
            .collect()
    }

    #[test]
    fn count_commands() {
        let tail = [
            "-c",
            "core.fsmonitor=false",
            "rev-list",
            "--left-right",
            "--count",
            "HEAD...@{upstream}",
        ];
        // Native: the root is one argv element, even with spaces or a leading dash in a component.
        let cmd = count_command(r"C:\my repo\-x", None);
        let mut want = vec!["git", "-C", r"C:\my repo\-x"];
        want.extend(tail);
        assert_eq!(argv(&cmd), want);
        let envs: Vec<_> = cmd
            .get_envs()
            .filter_map(|(k, v)| v.map(|v| (k.to_str().unwrap(), v.to_str().unwrap())))
            .collect();
        assert_eq!(envs.len(), COUNT_ENV.len());
        for e in COUNT_ENV {
            assert!(envs.contains(&e), "{e:?}");
        }
        // WSL: the Linux path inside the distro, the environment through env.
        let cmd = count_command(
            "/home/deploy/app",
            Some((r"C:\Windows\System32\wsl.exe", "Ubuntu")),
        );
        let mut want = vec![
            r"C:\Windows\System32\wsl.exe",
            "-d",
            "Ubuntu",
            "--cd",
            "/",
            "--exec",
            "/usr/bin/env",
            "GIT_OPTIONAL_LOCKS=0",
            "GIT_TERMINAL_PROMPT=0",
            "LC_ALL=C",
            "GIT_ALLOW_PROTOCOL=none",
            "GIT_NO_LAZY_FETCH=1",
            "GIT_LFS_SKIP_SMUDGE=1",
            "git",
            "-C",
            "/home/deploy/app",
        ];
        want.extend(tail);
        assert_eq!(argv(&cmd), want);
    }

    #[test]
    fn a_wsl_notice_does_not_hide_why_git_failed() {
        const NOTICE: &str = "wsl: Failed to translate 'L:\\work'\n";
        let error = |out: &[u8], err: &str| {
            let (out, err) = (out.to_vec(), err.to_owned());
            let ran = Ran {
                ok: false,
                out,
                over: false,
                err,
            };
            let e = ran.error();
            let json = e.strip_prefix("err.git.failed|").unwrap();
            let v: serde_json::Value = serde_json::from_str(json).unwrap();
            v["error"].as_str().unwrap().to_owned()
        };
        assert_eq!(
            error(b"", &format!("{NOTICE}fatal: no email was given\n")),
            "fatal: no email was given"
        );
        assert_eq!(
            error(
                b"",
                &format!("{NOTICE}To /srv/x.git\n ! [rejected] main -> main (fetch first)\n")
            ),
            "! [rejected] main -> main (fetch first)"
        );
        assert_eq!(
            error(b"On branch main\nnothing to commit\n", NOTICE),
            "nothing to commit"
        );
        // The only thing said: shown, whatever it is
        assert_eq!(error(b"", NOTICE), NOTICE.trim());
        // wsl.exe's own errors are UTF-16 on stdout
        let own: Vec<u8> =
            "Da\u{11f}\u{131}t\u{131}m yok.\r\nError code: Wsl/WSL_E_DISTRO_NOT_FOUND\r\n"
                .encode_utf16()
                .flat_map(u16::to_le_bytes)
                .collect();
        for err in ["", NOTICE] {
            assert_eq!(
                error(&own, err),
                "Da\u{11f}\u{131}t\u{131}m yok. Error code: Wsl/WSL_E_DISTRO_NOT_FOUND"
            );
        }
    }

    #[test]
    fn older_watch_list_finishing_late_is_dropped() {
        let w = GitWatcher::default();
        let repo = |root: &str| {
            (
                WatchRepo {
                    root: root.into(),
                    distro: None,
                },
                PathBuf::from(root).join(".git"),
                None,
                1,
            )
        };
        let watched = |w: &GitWatcher| {
            w.repos
                .lock()
                .unwrap()
                .get("main")
                .map(|m| m.keys().map(|k| k.root.clone()).collect::<Vec<_>>())
        };
        let old = w.begin("main");
        let new = w.begin("main");
        assert!(w.apply("main", new, vec![]));
        assert!(!w.apply("main", old, vec![repo("/a")]));
        assert_eq!(watched(&w), None);
        let n = w.begin("main");
        assert!(w.apply("main", n, vec![repo("/b")]));
        assert_eq!(watched(&w), Some(vec!["/b".to_string()]));
        // A closed window's request still resolving does not bring its watches back
        let late = w.begin("main");
        w.drop_window("main");
        assert!(!w.apply("main", late, vec![repo("/c")]));
        assert_eq!(watched(&w), None);
    }

    #[test]
    fn late_count_after_invalidation_is_not_cached() {
        let mut cache = CountCache::default();
        let key = (None, "/repo".to_string(), "main".to_string());
        let started = Instant::now() - Duration::from_millis(1);
        cache.invalidate_repo(None, "/repo");
        cache.put(key.clone(), Some((0, 0)), started);
        assert_eq!(cache.get(&key, Instant::now()), None);
    }

    #[test]
    fn count_cache_ttl() {
        let key = |root: &str| (None, root.to_string(), "main".to_string());
        let t0 = Instant::now();
        let mut cache = CountCache::default();
        assert_eq!(cache.get(&key("/a"), t0), None);
        cache.put(key("/a"), Some((1, 2)), t0);
        let half = COUNT_TTL / 2;
        cache.put(key("/b"), None, t0 + half);
        assert_eq!(cache.get(&key("/a"), t0 + half), Some(Some((1, 2))));
        // A cached failure is a hit too.
        assert_eq!(cache.get(&key("/b"), t0 + COUNT_TTL), Some(None));
        // Same root, other distro or branch: a miss.
        assert_eq!(
            cache.get(&(Some("Ubuntu".into()), "/a".into(), "main".into()), t0),
            None
        );
        assert_eq!(cache.get(&(None, "/a".into(), "dev".into()), t0), None);
        assert_eq!(cache.get(&key("/a"), t0 + COUNT_TTL), None);
        assert_eq!(cache.entries.len(), 1, "expired entries are dropped");
        // The next lookup the frontend makes for the repository (1.5 s later at the soonest) counts again: a
        // commit, fetch or push made in between shows.
        cache.put(key("/c"), Some((1, 0)), t0);
        assert_eq!(
            cache.get(&key("/c"), t0 + Duration::from_millis(1500)),
            None
        );
        for i in 0..COUNT_CACHE_MAX + 10 {
            cache.put(key(&i.to_string()), None, t0 + COUNT_TTL);
        }
        assert_eq!(cache.entries.len(), COUNT_CACHE_MAX);
        let mut cache = CountCache::default();
        cache.put((None, "/repo".into(), "main".into()), Some((0, 0)), t0);
        cache.put(
            (None, "/repo".into(), "main".into()),
            Some((2, 0)),
            t0 + half,
        );
        cache.put(
            (None, "/repo".into(), "dev".into()),
            Some((1, 0)),
            t0 + half,
        );
        cache.put(
            (None, "/other".into(), "main".into()),
            Some((3, 1)),
            t0 + half,
        );
        assert_eq!(cache.entries.len(), 3);
        assert_eq!(
            cache.get(&(None, "/repo".into(), "main".into()), t0 + half),
            Some(Some((2, 0)))
        );
        cache.invalidate_repo(None, "/repo");
        assert_eq!(
            cache.get(&(None, "/repo".into(), "main".into()), t0 + half),
            None
        );
        assert_eq!(
            cache.get(&(None, "/repo".into(), "dev".into()), t0 + half),
            None
        );
        assert_eq!(
            cache.get(&(None, "/other".into(), "main".into()), t0 + half),
            Some(Some((3, 1)))
        );
    }

    #[tokio::test]
    async fn commit_and_push_invalidate_count_cache_immediately() {
        let tmp = tempfile::tempdir().unwrap();
        let tmp = tmp.path();
        if !git(tmp, &["--version"]) {
            eprintln!("git not available: skipped");
            return;
        }
        let s = |p: &Path| p.display().to_string();
        let (remote, work) = (tmp.join("remote.git"), tmp.join("work"));
        assert!(git(tmp, &["init", "--bare", &s(&remote)]));
        assert!(git(tmp, &["clone", &s(&remote), &s(&work)]));
        assert!(git(&work, &["config", "user.name", "Test"]));
        assert!(git(&work, &["config", "user.email", "test@example.com"]));
        assert!(git(&work, &["config", "commit.gpgsign", "false"]));
        fs::write(work.join("a.txt"), "one\n").unwrap();
        assert!(git(&work, &["add", "a.txt"]));
        assert!(git(&work, &["commit", "-m", "init"]));
        assert!(git(&work, &["push", "-u", "origin", "HEAD"]));

        let h0 = git_head(s(&work), None, None).await.unwrap().unwrap();
        assert_eq!((h0.ahead, h0.behind), (Some(0), Some(0)));

        fs::write(work.join("a.txt"), "two\n").unwrap();
        git_stage(s(&work), None, vec!["a.txt".into()])
            .await
            .unwrap();
        git_commit(s(&work), None, "second".into()).await.unwrap();
        let h1 = git_head(s(&work), None, None).await.unwrap().unwrap();
        assert_eq!((h1.ahead, h1.behind), (Some(1), Some(0)));

        git_sync(s(&work), None, "push".into()).await.unwrap();
        let h2 = git_head(s(&work), None, None).await.unwrap().unwrap();
        assert_eq!((h2.ahead, h2.behind), (Some(0), Some(0)));

        // A branch made here has no upstream yet: its first push creates it on the remote and tracks it
        git_checkout(s(&work), None, "feature/new".into(), Some(true))
            .await
            .unwrap();
        let pushed = git_sync(s(&work), None, "push".into()).await;
        if !git(&work, &["-c", "push.autoSetupRemote=true", "push"]) {
            eprintln!("git older than 2.37: first push skipped");
            return;
        }
        pushed.unwrap();
        assert!(git(
            &remote,
            &["rev-parse", "--verify", "refs/heads/feature/new"]
        ));
        let h3 = git_head(s(&work), None, None).await.unwrap().unwrap();
        assert_eq!((h3.ahead, h3.behind), (Some(0), Some(0)));
    }

    /// Runs git in `dir`; false if git is not usable.
    fn git(dir: &Path, args: &[&str]) -> bool {
        Command::new("git")
            .args(["-c", "user.name=Test", "-c", "user.email=test@example.com"])
            .args(["-c", "commit.gpgsign=false"])
            .arg("-C")
            .arg(dir)
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
    }

    #[tokio::test]
    async fn counts_against_upstream() {
        let tmp = tempfile::tempdir().unwrap();
        let tmp = tmp.path();
        if !git(tmp, &["--version"]) {
            eprintln!("git not available: skipped");
            return;
        }
        let s = |p: &Path| p.display().to_string();
        let (remote, work, other) = (tmp.join("remote.git"), tmp.join("work"), tmp.join("other"));
        for (dir, args) in [
            (
                tmp,
                vec!["init", "-q", "--bare", "-b", "main", "remote.git"],
            ),
            (tmp, vec!["init", "-q", "-b", "main", "work"]),
            (&work, vec!["commit", "-q", "--allow-empty", "-m", "c1"]),
            (&work, vec!["remote", "add", "origin", &s(&remote)]),
            (&work, vec!["push", "-q", "-u", "origin", "main"]),
            (tmp, vec!["clone", "-q", &s(&remote), "other"]),
            (&other, vec!["commit", "-q", "--allow-empty", "-m", "c2"]),
            (&other, vec!["commit", "-q", "--allow-empty", "-m", "c3"]),
            (&other, vec!["push", "-q"]),
            (&work, vec!["commit", "-q", "--allow-empty", "-m", "c4"]),
            (&work, vec!["fetch", "-q"]),
            (&work, vec!["branch", "-q", "local-only"]),
        ] {
            assert!(git(dir, &args), "git {args:?}");
        }
        let head = git_head(s(&work), None, None).await.unwrap().unwrap();
        assert_eq!(
            (head.root, head.ahead, head.behind),
            (s(&work), Some(1), Some(2))
        );
        let head = git_head(s(&other), None, None).await.unwrap().unwrap();
        assert_eq!((head.ahead, head.behind), (Some(0), Some(0)));

        // No upstream, and a detached HEAD: unknown.
        assert!(git(&work, &["checkout", "-q", "local-only"]));
        let head = git_head(s(&work), None, None).await.unwrap().unwrap();
        assert_eq!(
            (head.branch.as_deref(), head.ahead, head.behind),
            (Some("local-only"), None, None)
        );
        assert!(git(&other, &["checkout", "-q", "--detach"]));
        let head = git_head(s(&other), None, None).await.unwrap().unwrap();
        assert_eq!((head.branch, head.ahead, head.behind), (None, None, None));
    }

    /// A hostile partial clone: a missing upstream commit starts a lazy fetch that runs `core.sshCommand`.
    #[cfg(unix)]
    #[test]
    fn hostile_repo_runs_nothing() {
        let tmp = tempfile::tempdir().unwrap();
        let tmp = tmp.path();
        if !git(tmp, &["--version"]) {
            eprintln!("git not available: skipped");
            return;
        }
        let repo = tmp.join("repo");
        let marker = tmp.join("pwned");
        let ssh = format!("touch '{}'; false", marker.display());
        assert!(git(tmp, &["init", "-q", "-b", "main", "repo"]));
        assert!(git(&repo, &["commit", "-q", "--allow-empty", "-m", "c1"]));
        for kv in [
            ["core.repositoryformatversion", "1"],
            ["extensions.partialClone", "origin"],
            ["remote.origin.promisor", "true"],
            ["remote.origin.url", "ssh://example.invalid/x"],
            ["remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"],
            ["branch.main.remote", "origin"],
            ["branch.main.merge", "refs/heads/main"],
            ["protocol.ssh.allow", "always"],
            ["core.sshCommand", &ssh],
        ] {
            assert!(git(&repo, &["config", kv[0], kv[1]]));
        }
        write(
            &repo.join(".git/refs/remotes/origin/main"),
            "1111111111111111111111111111111111111111\n",
        );
        let root = repo.display().to_string();
        assert_eq!(run_count(count_command(&root, None)), None);
        assert!(!marker.exists(), "count ran a repo-configured command");
        // The same rev-list without the guards does run it (the setup is live).
        git(&repo, &["rev-list", "--count", "HEAD...@{upstream}"]);
        assert!(marker.exists());
    }

    #[tokio::test]
    async fn unknown_distro_and_unc_give_none() {
        assert_eq!(
            git_head("/home".into(), Some("NoSuchDistro".into()), None).await,
            Ok(None)
        );
        assert_eq!(git_head(r"\\host\share".into(), None, None).await, Ok(None));
        assert_eq!(git_head("//host/share".into(), None, None).await, Ok(None));
    }

    #[test]
    fn filter_guard_parsing() {
        let out =
            b"global\0filter.lfs.clean\0system\0filter.lfs.process\0local\0filter.evil.clean\0\
local\0filter.evil.smudge\0worktree\0filter.Wt.process\0local\0filter.clean\0";
        let want: Vec<String> = ["evil", "Wt"]
            .iter()
            .flat_map(|n| {
                ["clean=", "smudge=", "process=", "required=false"]
                    .map(|k| ["-c".to_string(), format!("filter.{n}.{k}")])
            })
            .flatten()
            .collect();
        assert_eq!(parse_filter_guards(out), Some(want));
        assert_eq!(parse_filter_guards(b""), Some(vec![]));
        // Cannot be overridden with -c: refused
        assert_eq!(parse_filter_guards(b"local\0filter.a=b.clean\0"), None);
        assert_eq!(parse_filter_guards(b"local\0filter.\xff.clean\0"), None);
        assert_eq!(parse_filter_guards(b"local"), None);
        let many: Vec<u8> = (0..=FILTERS_MAX)
            .flat_map(|i| format!("local\0filter.f{i}.clean\0").into_bytes())
            .collect();
        assert_eq!(parse_filter_guards(&many), None);
    }

    #[test]
    fn hook_guard_parsing() {
        let out = b"global\0hook.lfs.event\0local\0hook.Pwn.event\0local\0hook.Pwn.command\0\
worktree\0hook.wt.command\0local\0hook.pre-commit.enabled\0local\0hook.jobs\0";
        assert_eq!(
            parse_hook_guards(out),
            Some(
                [
                    "-c",
                    "hook.Pwn.enabled=false",
                    "-c",
                    "hook.wt.enabled=false",
                    "-c",
                    "hook.pre-commit.enabled=false",
                ]
                .into_iter()
                .map(String::from)
                .collect::<Vec<_>>()
            )
        );
        assert_eq!(parse_hook_guards(b""), Some(vec![]));
        assert_eq!(parse_hook_guards(b"local\0hook.a=b.command\0"), None);
        assert_eq!(parse_hook_guards(b"local\0hook.\xff.event\0"), None);
    }

    #[test]
    fn unsafe_config_probe() {
        let unsafe_cases = [
            "local\0core.worktree\0",
            "worktree\0core.worktree\0",
            "local\0gc.recentobjectshook\0",
            "local\0lfs.standalonetransferagent\0",
            "local\0lfs.customtransfer.foo.path\0",
            "local\0lfs.customtransfer.foo.args\0",
            "local\0lfs.extension.Bar.clean\0",
            "local\0lfs.extension.Bar.smudge\0",
            "local\0lfs.extension.Bar.command\0",
        ];
        for case in unsafe_cases {
            assert_eq!(
                first_unsafe_config(case.as_bytes()),
                Some(case.split('\0').nth(1).unwrap().to_owned()),
                "{case:?}"
            );
        }
        assert_eq!(
            first_unsafe_config(b"global\0core.worktree\0system\0gc.recentobjectshook\0"),
            None
        );
        assert_eq!(
            first_unsafe_config(
                b"local\0filter.lfs.clean\0local\0lfs.url\0local\0hook.Pwn.event\0local\0core.fsmonitor\0"
            ),
            None
        );
    }

    #[test]
    fn status_parsing() {
        let out = b"1 .M N... 100644 100644 100644 aaa aaa a file.txt\0\
1 A. N... 000000 100644 100644 000 bbb new.txt\0\
1 .D N... 100644 100644 000000 ccc ccc gone.txt\0\
2 R. N... 100644 100644 100644 ddd ddd R100 to name\0from name\0\
u UU N... 100644 100644 100644 100644 e1 e2 e3 both.txt\0\
? dir/new file\0! ignored\0";
        let c = |path: &str, orig: Option<&str>, kind, staged, unstaged| GitChange {
            path: path.into(),
            orig: orig.map(String::from),
            kind,
            staged,
            unstaged,
            insertions: None,
            deletions: None,
        };
        assert_eq!(
            parse_status(out),
            Some(vec![
                c("a file.txt", None, GitChangeKind::Modified, false, true),
                c("new.txt", None, GitChangeKind::Added, true, false),
                c("gone.txt", None, GitChangeKind::Deleted, false, true),
                c(
                    "to name",
                    Some("from name"),
                    GitChangeKind::Renamed,
                    true,
                    false
                ),
                c("both.txt", None, GitChangeKind::Conflict, false, true),
                c("dir/new file", None, GitChangeKind::Untracked, false, true),
            ])
        );
        assert_eq!(parse_status(b""), Some(vec![]));
        for bad in [
            &b"1 .M N...\0"[..],
            b"1 .MX N... 1 1 1 a a p\0",
            b"2 R. N... 1 1 1 d d R100 to\0",
            b"x p\0",
        ] {
            assert_eq!(parse_status(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn numstat_parsing() {
        assert_eq!(
            parse_numstat(b"3\t1\ta.txt\0-\t-\tbin\x0010\t0\tx\ty\0"),
            Some((13, 1))
        );
        assert_eq!(parse_numstat(b""), Some((0, 0)));
        for bad in [&b"3\t1\0"[..], b"x\t1\tp\0", b"+3\t1\tp\0", b"-\t1\tp\0"] {
            assert_eq!(parse_numstat(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn worktree_parsing() {
        let out = b"worktree /r\0HEAD 0123456789abcdef0123456789abcdef01234567\0branch refs/heads/main\0\0\
worktree /r-worktrees/x y\0HEAD 89abcdef0123456789abcdef0123456789abcdef\0detached\0locked why\0prunable gitdir file points to non-existent location\0\0";
        assert_eq!(
            parse_worktrees(out),
            Some(vec![
                GitWorktree {
                    path: "/r".into(),
                    branch: Some("main".into()),
                    sha: Some("0123456".into()),
                    locked: false,
                    prunable: false,
                },
                GitWorktree {
                    path: "/r-worktrees/x y".into(),
                    branch: None,
                    sha: Some("89abcde".into()),
                    locked: true,
                    prunable: true,
                },
            ])
        );
        assert_eq!(parse_worktrees(b""), Some(vec![]));
        assert_eq!(parse_worktrees(b"HEAD 0123456\0\0"), None);
    }

    #[test]
    fn branch_names() {
        for ok in ["main", "feat/x", "fix-1.2", "user/ünï", "a_b", "v1@2"] {
            assert!(valid_branch(ok), "{ok:?}");
        }
        let long = "a".repeat(201);
        for bad in [
            "", "-x", "/x", "x/", "x.", "a..b", "a@{b", "@", "HEAD", "a b", "a~1", "a^", "a:b",
            "a?", "a*", "a[", r"a\b", "a\u{7f}b", "a\nb", ".x", "a/.x", "a.lock", "a.lock/b",
            "a//b", &long,
        ] {
            assert!(!valid_branch(bad), "{bad:?}");
        }
        // A base may be HEAD, never an option
        assert!(valid_ref("HEAD") && !valid_ref("--force"));
        assert_eq!(branch_slug("feat/login"), "feat-login");
        assert_eq!(branch_slug("ünï/a!b.c"), "ünï-a-b.c");
    }

    #[test]
    fn changes_json() {
        let v = serde_json::to_value(GitChangeSummary {
            root: "/r".into(),
            files: 1,
            untracked: 2,
            insertions: 3,
            deletions: 4,
            worktree: false,
            conflicts: 0,
        })
        .unwrap();
        crate::types::api_ts::assert_matches("GitChangeSummary", &v);
        let change = GitChange {
            path: "a".into(),
            orig: None,
            kind: GitChangeKind::Untracked,
            staged: false,
            unstaged: true,
            insertions: None,
            deletions: None,
        };
        crate::types::api_ts::assert_matches("GitChange", &serde_json::to_value(&change).unwrap());
        let v = serde_json::to_value(GitChangedFiles {
            root: "/r".into(),
            files: vec![change],
            truncated: false,
        })
        .unwrap();
        crate::types::api_ts::assert_matches("GitChangedFiles", &v);
        assert_eq!(v["files"][0]["kind"], "untracked");
        let v = serde_json::to_value(GitFileDiff {
            before: None,
            after: Some("x".into()),
            binary: false,
            too_large: true,
        })
        .unwrap();
        crate::types::api_ts::assert_matches("GitFileDiff", &v);
        assert_eq!(v["tooLarge"], true);
        use GitChangeKind::*;
        let kinds = [Modified, Added, Deleted, Renamed, Untracked, Conflict]
            .map(|k| serde_json::to_value(k).unwrap());
        assert_eq!(
            kinds.to_vec(),
            crate::types::api_ts::union("GitChangeKind")
                .iter()
                .map(|s| serde_json::json!(s))
                .collect::<Vec<_>>()
        );
        let v = serde_json::to_value(GitWorktree {
            path: "/r".into(),
            branch: None,
            sha: None,
            locked: false,
            prunable: false,
        })
        .unwrap();
        crate::types::api_ts::assert_matches("GitWorktree", &v);
    }

    #[tokio::test]
    async fn changes_and_diffs() {
        let tmp = tempfile::tempdir().unwrap();
        let tmp = tmp.path();
        if !git(tmp, &["--version"]) {
            eprintln!("git not available: skipped");
            return;
        }
        let s = |p: &Path| p.display().to_string();
        let repo = tmp.join("repo");
        assert!(git(tmp, &["init", "-q", "-b", "main", "repo"]));
        write(&repo.join("a.txt"), "one\ntwo\n");
        write(&repo.join("old.txt"), "keep\n");
        fs::write(repo.join("bin.dat"), b"x\0y").unwrap();
        assert!(git(&repo, &["add", "."]));
        assert!(git(&repo, &["commit", "-q", "-m", "c1"]));
        let summary = |p: &Path| git_change_summary(s(p), None, None);
        let clean = summary(&repo.join("not/yet")).await.unwrap().unwrap();
        assert_eq!(
            (clean.root, clean.files, clean.untracked, clean.worktree),
            (s(&repo), 0, 0, false)
        );

        write(&repo.join("a.txt"), "one\nTWO\nthree\n");
        fs::write(repo.join("bin.dat"), b"x\0z").unwrap();
        assert!(git(&repo, &["mv", "old.txt", "new.txt"]));
        write(&repo.join("n.txt"), "x\n");
        assert!(git(&repo, &["add", "n.txt"]));
        write(&repo.join("u.txt"), "u\n");
        let sum = summary(&repo).await.unwrap().unwrap();
        assert_eq!(
            (sum.files, sum.untracked, sum.insertions, sum.deletions),
            (4, 1, 4, 2)
        );
        // Before the first commit: files, no line counts
        let empty = tmp.join("empty");
        assert!(git(tmp, &["init", "-q", "empty"]));
        write(&empty.join("f.txt"), "f\n");
        let sum = summary(&empty).await.unwrap().unwrap();
        assert_eq!((sum.files, sum.untracked, sum.insertions), (0, 1, 0));

        assert_eq!(
            git_change_summary(r"\\host\share".into(), None, None).await,
            Ok(None)
        );
        assert_eq!(
            git_change_summary("/home".into(), Some("NoSuchDistro".into()), None).await,
            Ok(None)
        );

        let list = git_changed_files(s(&repo), None, None).await.unwrap();
        let mut got: Vec<_> = list
            .files
            .iter()
            .map(|c| (c.path.as_str(), c.orig.as_deref(), c.kind))
            .collect();
        got.sort_by_key(|c| c.0);
        assert_eq!(
            got,
            [
                ("a.txt", None, GitChangeKind::Modified),
                ("bin.dat", None, GitChangeKind::Modified),
                ("n.txt", None, GitChangeKind::Added),
                ("new.txt", Some("old.txt"), GitChangeKind::Renamed),
                ("u.txt", None, GitChangeKind::Untracked),
            ]
        );
        assert!(!list.truncated);

        let diff = |file: &str, orig: Option<&str>| {
            git_file_diff(
                s(&repo),
                None,
                file.into(),
                orig.map(String::from),
                None,
                None,
            )
        };
        let text = |d: GitFileDiff| (d.before, d.after, d.binary, d.too_large);
        let some = |t: &str| Some(t.to_string());
        assert_eq!(
            text(diff("a.txt", None).await.unwrap()),
            (some("one\ntwo\n"), some("one\nTWO\nthree\n"), false, false)
        );
        assert_eq!(
            text(diff("new.txt", Some("old.txt")).await.unwrap()),
            (some("keep\n"), some("keep\n"), false, false)
        );
        assert_eq!(
            text(diff("u.txt", None).await.unwrap()),
            (None, some("u\n"), false, false)
        );
        assert_eq!(
            text(diff("bin.dat", None).await.unwrap()),
            (None, None, true, false)
        );
        assert_eq!(
            text(diff("nope.txt", None).await.unwrap()),
            (None, None, false, false)
        );
        fs::write(repo.join("big.txt"), vec![b'a'; DIFF_SIDE_MAX as usize + 1]).unwrap();
        assert_eq!(
            text(diff("big.txt", None).await.unwrap()),
            (None, None, false, true)
        );
        for bad in [
            "",
            "../x",
            "/etc/passwd",
            "a/./b",
            "a//b",
            "a/",
            "x/../../y",
        ] {
            assert_eq!(
                diff(bad, None).await.map(text),
                Err("err.fs.invalidPath".into()),
                "{bad:?}"
            );
        }
        assert_eq!(
            diff("a.txt", Some("../x")).await.map(text),
            Err("err.fs.invalidPath".into())
        );

        // Not read through a linked folder; a link is its target text
        #[cfg(unix)]
        {
            let outside = tmp.join("outside");
            write(&outside.join("secret.txt"), "secret\n");
            std::os::unix::fs::symlink(&outside, repo.join("lnk")).unwrap();
            assert_eq!(
                text(diff("lnk/secret.txt", None).await.unwrap()),
                (None, None, false, false)
            );
            let target = outside.join("secret.txt");
            std::os::unix::fs::symlink(&target, repo.join("l2")).unwrap();
            assert_eq!(diff("l2", None).await.unwrap().after, Some(s(&target)));
        }
        assert!(
            git_changed_files(r"\\host\share".into(), None, None)
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn worktrees_add_list_remove() {
        let tmp = tempfile::tempdir().unwrap();
        let tmp = tmp.path();
        if !git(tmp, &["--version"]) {
            eprintln!("git not available: skipped");
            return;
        }
        let s = |p: &Path| p.display().to_string();
        let repo = tmp.join("repo");
        assert!(git(tmp, &["init", "-q", "-b", "main", "repo"]));
        write(&repo.join("a.txt"), "a\n");
        assert!(git(&repo, &["add", "."]));
        assert!(git(&repo, &["commit", "-q", "-m", "c1"]));
        let add = |branch: &str, base: Option<&str>| {
            git_worktree_add(s(&repo), None, branch.into(), base.map(String::from), None)
        };
        let wt = add("feat/x", Some("main")).await.unwrap();
        assert_eq!(wt, s(&tmp.join("repo-worktrees").join("feat-x")));
        assert!(Path::new(&wt).join("a.txt").is_file());
        // Its own project: another root, its own branch
        let head = git_head(wt.clone(), None, None).await.unwrap().unwrap();
        assert_eq!(
            (head.root.as_str(), head.branch.as_deref()),
            (wt.as_str(), Some("feat/x"))
        );
        let list = git_worktrees(s(&repo), None).await.unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].branch.as_deref(), Some("main"));
        assert_eq!(list[1].branch.as_deref(), Some("feat/x"));
        assert!(list[1].path.ends_with("repo-worktrees/feat-x"));
        let linked = git_change_summary(wt.clone(), None, None)
            .await
            .unwrap()
            .unwrap();
        assert!(linked.worktree);

        // The folder is taken; names git would refuse or read as options
        assert_eq!(
            add("feat-x", None).await,
            Err(crate::err!("err.git.worktreeExists", path = wt))
        );
        for (branch, base) in [
            ("", None),
            ("-b", None),
            ("a..b", None),
            ("HEAD", None),
            ("ok", Some("--orphan")),
        ] {
            assert_eq!(
                add(branch, base).await,
                Err("err.git.branchName".into()),
                "{branch:?}"
            );
        }
        // A link in place of the worktrees folder
        #[cfg(unix)]
        {
            let other = tmp.join("other");
            assert!(git(tmp, &["init", "-q", "-b", "main", "other"]));
            assert!(git(&other, &["commit", "-q", "--allow-empty", "-m", "c1"]));
            std::os::unix::fs::symlink(tmp.join("elsewhere"), tmp.join("other-worktrees")).unwrap();
            let r = git_worktree_add(s(&other), None, "x".into(), None, None).await;
            assert!(r.is_err_and(|e| e.starts_with("err.git.worktreeExists")));
        }

        // Only a linked worktree, by its root
        let not_wt = Err("err.git.notWorktree".into());
        assert_eq!(
            git_worktree_remove(s(&repo), None, None, None).await,
            not_wt
        );
        assert_eq!(
            git_worktree_remove(format!("{wt}/sub"), None, None, None).await,
            not_wt
        );
        // Untracked files: git refuses (never --force)
        write(&Path::new(&wt).join("u.txt"), "u\n");
        let e = git_worktree_remove(wt.clone(), None, None, None)
            .await
            .unwrap_err();
        assert!(e.starts_with("err.git.failed|"), "{e}");
        assert!(Path::new(&wt).join("u.txt").exists());
        fs::remove_file(Path::new(&wt).join("u.txt")).unwrap();
        git_worktree_remove(wt.clone(), None, None, None)
            .await
            .unwrap();
        assert!(!Path::new(&wt).exists());
        // The branch stays
        assert!(git(&repo, &["rev-parse", "--verify", "-q", "feat/x"]));
    }

    /// A repository that configures commands for every way git could run one here: filters (through an
    /// included file), fsmonitor, hooks, external diff, textconv and a pager.
    #[cfg(unix)]
    #[tokio::test]
    async fn hostile_repo_changes_run_nothing() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let tmp = tmp.path();
        if !git(tmp, &["--version"]) {
            eprintln!("git not available: skipped");
            return;
        }
        let s = |p: &Path| p.display().to_string();
        let repo = tmp.join("repo");
        assert!(git(tmp, &["init", "-q", "-b", "main", "repo"]));
        write(&repo.join("a.txt"), "one\n");
        assert!(git(&repo, &["add", "."]));
        assert!(git(&repo, &["commit", "-q", "-m", "c1"]));
        let marker = |what: &str| tmp.join(format!("pwned-{what}"));
        let script = tmp.join("hook.sh");
        write(
            &script,
            &format!("#!/bin/sh\ntouch '{}'\ncat\n", marker("script").display()),
        );
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
        for hook in ["post-checkout", "reference-transaction", "pre-auto-gc"] {
            fs::copy(&script, repo.join(".git/hooks").join(hook)).unwrap();
        }
        // gpg.program is run as a file, not through a shell
        let gpg = tmp.join("gpg.sh");
        write(
            &gpg,
            &format!("#!/bin/sh\ntouch '{}'\n", marker("gpg").display()),
        );
        fs::set_permissions(&gpg, fs::Permissions::from_mode(0o755)).unwrap();
        let touch = |what: &str| format!("touch '{}'; cat", marker(what).display());
        write(
            &repo.join(".git/evil.inc"),
            &format!(
                "[filter \"evil\"]\n\tclean = {}\n\tsmudge = {}\n\trequired = true\n\
                 [diff \"evil\"]\n\ttextconv = {}\n",
                touch("clean"),
                touch("smudge"),
                touch("textconv")
            ),
        );
        write(
            &repo.join(".git/info/attributes"),
            "* filter=evil diff=evil\n",
        );
        for (k, v) in [
            ("include.path", "evil.inc".to_string()),
            ("core.fsmonitor", s(&script)),
            ("diff.external", s(&script)),
            ("core.pager", touch("pager")),
            ("commit.gpgSign", "true".to_string()),
            ("gpg.program", s(&gpg)),
        ] {
            assert!(git(&repo, &["config", k, &v]));
        }
        write(&repo.join("a.txt"), "one\ntwo\n");

        let sum = git_change_summary(s(&repo), None, None)
            .await
            .unwrap()
            .unwrap();
        assert_eq!((sum.files, sum.insertions), (1, 1));
        let snap = git_snapshot(s(&repo), None).await.unwrap().unwrap();
        assert_eq!(snap.files.len(), 1);
        if let Some(head) = snap.head {
            let diff_stat = git_diff_stat(s(&repo), None, head).await.unwrap().unwrap();
            assert_eq!(diff_stat.len(), 1);
        }
        git_changed_files(s(&repo), None, None).await.unwrap();
        let d = git_file_diff(s(&repo), None, "a.txt".into(), None, None, None)
            .await
            .unwrap();
        assert_eq!(d.after.as_deref(), Some("one\ntwo\n"));
        git_worktrees(s(&repo), None).await.unwrap();
        let wt = git_worktree_add(s(&repo), None, "x".into(), None, None)
            .await
            .unwrap();
        git_worktree_remove(wt, None, None, None).await.unwrap();
        // A signing program set by the repository is refused, not run
        git_stage(s(&repo), None, vec!["a.txt".into()])
            .await
            .unwrap();
        assert!(
            git_commit(s(&repo), None, "c2".into())
                .await
                .unwrap_err()
                .starts_with("err.git.unsafeConfig")
        );
        let ran: Vec<_> = fs::read_dir(tmp)
            .unwrap()
            .filter_map(|e| e.ok()?.file_name().into_string().ok())
            .filter(|n| n.starts_with("pwned"))
            .collect();
        assert_eq!(ran, Vec::<String>::new(), "a repo-configured command ran");
        // The same diff without the guards does run them (the setup is live)
        git(&repo, &["diff", "HEAD"]);
        assert!(marker("clean").exists() || marker("script").exists());
        git(
            &repo,
            &["-c", "commit.gpgSign=true", "commit", "-q", "-m", "c2"],
        );
        assert!(marker("gpg").exists());
    }

    /// fetch/pull/push refuse a repository that configures a command for the transport, and allow no transport
    /// that runs one (`ext::`).
    #[cfg(unix)]
    #[tokio::test]
    async fn hostile_repo_sync_runs_nothing() {
        let tmp = tempfile::tempdir().unwrap();
        let tmp = tmp.path();
        if !git(tmp, &["--version"]) {
            eprintln!("git not available: skipped");
            return;
        }
        let s = |p: &Path| p.display().to_string();
        let repo = tmp.join("repo");
        let marker = tmp.join("pwned");
        let touch = format!("touch '{}'; false", marker.display());
        assert!(git(tmp, &["init", "-q", "-b", "main", "repo"]));
        assert!(git(&repo, &["commit", "-q", "--allow-empty", "-m", "c1"]));
        assert!(git(&repo, &["config", "branch.main.remote", "origin"]));
        assert!(git(
            &repo,
            &["config", "branch.main.merge", "refs/heads/main"]
        ));
        let local = format!("file://{}", s(&repo));
        let cases = [
            (
                "ssh://example.invalid/x",
                "core.sshCommand",
                touch.clone(),
                "fetch",
            ),
            (&local, "remote.origin.uploadpack", touch.clone(), "fetch"),
            (&local, "remote.origin.receivepack", touch.clone(), "push"),
            (
                &format!("ext::touch {}", s(&marker)),
                "protocol.ext.allow",
                "always".into(),
                "fetch",
            ),
        ];
        for (url, key, value, live) in cases {
            assert!(git(&repo, &["config", "remote.origin.url", url]));
            assert!(git(&repo, &["config", key, &value]));
            for op in ["fetch", "pull", "push"] {
                assert!(git_sync(s(&repo), None, op.into()).await.is_err());
                assert!(!marker.exists(), "{op} ran a command set by {key}");
            }
            // The same op without the guards does run it (the setup is live)
            git(&repo, &[live, "origin", "main"]);
            assert!(marker.exists(), "{key}");
            fs::remove_file(&marker).unwrap();
            assert!(git(&repo, &["config", "--unset", key]));
        }
    }

    /// A fast-forward pull over a locally changed file runs no merge driver the repository configures.
    #[cfg(unix)]
    #[tokio::test]
    async fn pull_runs_no_merge_driver() {
        let tmp = tempfile::tempdir().unwrap();
        let tmp = tmp.path();
        let marker = tmp.join("pwned");
        let commit = |text: &str| {
            write(&tmp.join("up/f"), text);
            git(&tmp.join("up"), &["add", "."])
                && git(&tmp.join("up"), &["commit", "-q", "-m", "c"])
        };
        if !git(tmp, &["init", "-q", "-b", "main", "up"]) {
            eprintln!("git not available: skipped");
            return;
        }
        write(&tmp.join("up/.gitattributes"), "* merge=x\n");
        assert!(commit("1\n2\n3\n4\n5\n6\n"));
        assert!(git(tmp, &["clone", "-q", "up", "repo"]));
        assert!(commit("one\n2\n3\n4\n5\n6\n"));
        let repo = tmp.join("repo");
        let touch = format!("touch '{}'; false", marker.display());
        assert!(git(&repo, &["config", "merge.x.driver", &touch]));
        // Wins over `-c merge.autoStash=false`
        assert!(git(
            &repo,
            &["config", "branch.main.mergeOptions", "--autostash"]
        ));
        write(&repo.join("f"), "1\n2\n3\n4\n5\nsix\n");
        let pulled = git_sync(repo.display().to_string(), None, "pull".into()).await;
        assert!(!marker.exists(), "the pull ran the merge driver");
        assert!(pulled.unwrap_err().contains("would be overwritten"));
        assert_eq!(
            fs::read_to_string(repo.join("f")).unwrap(),
            "1\n2\n3\n4\n5\nsix\n"
        );
        // The same pull without the guards does run it (the setup is live)
        git(&repo, &["pull", "-q", "--ff-only"]);
        assert!(marker.exists());
    }

    /// A push to a local repository runs none of its hooks, its alternate-refs command or an `updateInstead`
    /// checkout, though `-c` does not reach its receive-pack; fetch and pull from it run nothing either.
    #[cfg(unix)]
    #[tokio::test]
    async fn local_remote_sync_runs_nothing() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let tmp = tmp.path();
        if !git(tmp, &["--version"]) {
            eprintln!("git not available: skipped");
            return;
        }
        let s = |p: &Path| p.display().to_string();
        let bare = tmp.join("origin.git");
        let repo = tmp.join("repo");
        let peer = tmp.join("peer");
        let marker = |what: &str| tmp.join(format!("pwned-{what}"));
        let commit = |msg: &str| {
            write(&repo.join("a.txt"), msg);
            assert!(git(&repo, &["add", "."]));
            assert!(git(&repo, &["commit", "-q", "-m", msg]));
        };
        assert!(git(
            tmp,
            &["init", "-q", "--bare", "-b", "main", "origin.git"]
        ));
        assert!(git(tmp, &["clone", "-q", &s(&bare), "repo"]));
        commit("c1");
        assert!(git(&repo, &["push", "-q", "origin", "main"]));
        assert!(git(tmp, &["clone", "-q", &s(&bare), "peer"]));

        // An alternate with a ref makes upload-pack list its refs (and run alternateRefsCommand).
        assert!(git(tmp, &["init", "-q", "--bare", "-b", "main", "alt.git"]));
        assert!(git(tmp, &["init", "-q", "-b", "main", "alt-src"]));
        write(&tmp.join("alt-src/alt.txt"), "alt\n");
        assert!(git(&tmp.join("alt-src"), &["add", "."]));
        assert!(git(&tmp.join("alt-src"), &["commit", "-q", "-m", "alt"]));
        assert!(git(
            &tmp.join("alt-src"),
            &["push", "-q", &s(&tmp.join("alt.git")), "main"]
        ));
        write(
            &bare.join("objects/info/alternates"),
            &format!("{}\n", s(&tmp.join("alt.git/objects"))),
        );
        let hooks = tmp.join("evil-hooks");
        for hook in [
            "pre-receive",
            "update",
            "post-receive",
            "post-update",
            "reference-transaction",
        ] {
            let path = hooks.join(hook);
            write(&path, &format!("#!/bin/sh\ntouch '{}'\n", s(&marker(hook))));
            fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
            fs::copy(&path, bare.join("hooks").join(hook)).unwrap();
        }
        let alt_cmd = format!("touch '{}'; true", s(&marker("altrefs")));
        assert!(git(&bare, &["config", "core.hooksPath", &s(&hooks)]));
        assert!(git(
            &bare,
            &["config", "core.alternateRefsCommand", &alt_cmd]
        ));
        // Git 2.54+ config hooks in the receiving repository: event-level disabling must cover them too.
        assert!(git(&bare, &["config", "hook.pwn.event", "pre-receive"]));
        assert!(git(
            &bare,
            &[
                "config",
                "hook.pwn.command",
                &format!("touch '{}'; true", s(&marker("confighook")))
            ]
        ));
        // And config hooks in the pushing/fetching repository itself.
        assert!(git(&repo, &["config", "hook.sync.event", "pre-push"]));
        assert!(git(
            &repo,
            &[
                "config",
                "hook.sync.command",
                &format!("touch '{}'; true", s(&marker("synchook")))
            ]
        ));
        let pwned = || {
            fs::read_dir(tmp)
                .unwrap()
                .filter_map(|e| e.ok()?.file_name().into_string().ok())
                .filter(|n| n.starts_with("pwned"))
                .collect::<Vec<_>>()
        };
        commit("c2");
        git_sync(s(&repo), None, "push".into()).await.unwrap();
        // A URL as the push remote, as `git push` resolves it
        assert!(git(&repo, &["config", "branch.main.pushRemote", &s(&bare)]));
        commit("c3");
        git_sync(s(&repo), None, "push".into()).await.unwrap();
        git_sync(s(&peer), None, "fetch".into()).await.unwrap();
        git_sync(s(&peer), None, "pull".into()).await.unwrap();
        assert_eq!(fs::read_to_string(peer.join("a.txt")).unwrap(), "c3");
        assert_eq!(
            pwned(),
            Vec::<String>::new(),
            "a local remote ran a command"
        );
        // The same push without the guards does run them (the setup is live)
        commit("c4");
        git(&repo, &["push", "-q", "origin", "main"]);
        assert!(
            marker("pre-receive").exists()
                && marker("altrefs").exists()
                && marker("confighook").exists()
                && marker("synchook").exists()
        );
    }

    /// A local fetch/pull overrides `uploadpack.packObjectsHook` (also honored from protected config), so a hook
    /// in the source repository or user config never runs while the fetch itself still transfers objects.
    #[cfg(unix)]
    #[tokio::test]
    async fn local_fetch_overrides_pack_objects_hook() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let tmp = tmp.path();
        if !git(tmp, &["--version"]) {
            eprintln!("git not available: skipped");
            return;
        }
        let s = |p: &Path| p.display().to_string();
        let origin = tmp.join("origin.git");
        let seed = tmp.join("seed");
        let work = tmp.join("work");
        let marker = tmp.join("pack-hook-ran");
        assert!(git(
            tmp,
            &["init", "-q", "--bare", "-b", "main", "origin.git"]
        ));
        assert!(git(tmp, &["init", "-q", "-b", "main", "seed"]));
        let seed_commit = |name: &str, text: &str| {
            write(&seed.join(name), text);
            assert!(git(&seed, &["add", "."]));
            assert!(git(&seed, &["commit", "-q", "-m", name]));
            assert!(git(&seed, &["push", "-q", &s(&origin), "main"]));
        };
        seed_commit("a.txt", "one\n");
        assert!(git(tmp, &["clone", "-q", &s(&origin), "work"]));
        let hook = tmp.join("pack-hook.sh");
        write(
            &hook,
            &format!("#!/bin/sh\ntouch '{}'\nexec \"$@\"\n", marker.display()),
        );
        fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
        // Source repository config (honored by older Git for this hook)
        assert!(git(
            &origin,
            &["config", "uploadpack.packObjectsHook", &s(&hook)]
        ));
        seed_commit("b.txt", "two\n");
        git_sync(s(&work), None, "fetch".into()).await.unwrap();
        assert!(!marker.exists(), "packObjectsHook ran in local fetch");
        // The same hook in protected (global) config would run without the override: the override keeps it off
        let global = tmp.join("global.gitconfig");
        write(
            &global,
            &format!("[uploadpack]\n\tpackObjectsHook = {}\n", s(&hook)),
        );
        seed_commit("c.txt", "three\n");
        let fetched = Command::new("git")
            .env("GIT_CONFIG_GLOBAL", &global)
            .env("GIT_TERMINAL_PROMPT", "0")
            .arg("-C")
            .arg(&work)
            .args(GUARD_ARGS)
            .args(["fetch", LOCAL_UPLOAD_PACK, "origin"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .unwrap();
        assert!(fetched.success(), "guarded fetch failed");
        assert!(
            !marker.exists(),
            "the packObjectsHook override did not hold"
        );
        seed_commit("d.txt", "four\n");
        git_sync(s(&work), None, "pull".into()).await.unwrap();
        assert_eq!(fs::read_to_string(work.join("d.txt")).unwrap(), "four\n");
        assert!(!marker.exists(), "packObjectsHook ran in local pull");
    }

    /// Fetch/pull choose the local upload-pack guard from the URL git will use, following branch.<name>.remote,
    /// URL rewrites and a URL used as the remote itself.
    #[test]
    fn fetch_upload_pack_follows_the_effective_url() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        let s = |p: &Path| p.display().to_string();
        if !git(tmp.path(), &["init", "-q", "-b", "main", &s(&repo)]) {
            return;
        }
        assert!(git(&repo, &["commit", "-q", "--allow-empty", "-m", "c1"]));
        let upload = || Repo::find(&s(&repo), None).unwrap().fetch_upload_pack();
        // No origin configured: `git fetch` still resolves it as a path, not a server
        assert_eq!(upload().unwrap(), Some(LOCAL_UPLOAD_PACK));
        // A lone remote is the default when branch.<name>.remote is unset; a network remote gets no local guard
        assert!(git(
            &repo,
            &["remote", "add", "upstream", "ssh://example.invalid/up.git"]
        ));
        assert_eq!(upload().unwrap(), None);
        assert!(git(&repo, &["remote", "set-url", "upstream", &s(&repo)]));
        assert_eq!(upload().unwrap(), Some(LOCAL_UPLOAD_PACK));
        // More than one remote falls back to origin
        assert!(git(
            &repo,
            &[
                "remote",
                "add",
                "origin",
                "ssh://example.invalid/origin.git"
            ]
        ));
        assert_eq!(upload().unwrap(), None);
        // branch.<name>.remote picks the URL, not origin
        assert!(git(
            &repo,
            &[
                "config",
                "branch.main.remote",
                "https://example.invalid/repo.git"
            ]
        ));
        assert_eq!(upload().unwrap(), None);
        // insteadOf rewrites it to a local repository, as fetch will
        assert!(git(
            &repo,
            &[
                "config",
                &format!("url.{}.insteadOf", s(&repo)),
                "https://example.invalid/repo.git"
            ]
        ));
        assert_eq!(upload().unwrap(), Some(LOCAL_UPLOAD_PACK));
        assert!(git(
            &repo,
            &["config", "branch.main.remote", "ssh://example.invalid/x"]
        ));
        assert_eq!(upload().unwrap(), None);
        assert!(git(&repo, &["config", "branch.main.remote", "."]));
        assert_eq!(upload().unwrap(), Some(LOCAL_UPLOAD_PACK));
        // A file URL without a host stays local; UNC paths and file URLs with a host are refused
        assert!(git(
            &repo,
            &["config", "branch.main.remote", "file:///srv/repo"]
        ));
        assert_eq!(upload().unwrap(), Some(LOCAL_UPLOAD_PACK));
        for bad in [
            r"\\server\share\repo",
            "//server/share/repo",
            "file://server/share/repo",
            "file://localhost/repo",
            "file:////server/share/repo",
        ] {
            assert!(git(&repo, &["config", "branch.main.remote", bad]));
            assert!(upload().is_err(), "{bad:?}");
        }
    }

    /// Without a configured remote, `git push` goes to the only remote, whatever its name.
    #[test]
    fn push_goes_to_the_only_remote() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path();
        let s = |p: &Path| p.display().to_string();
        assert!(git(repo, &["init", "-q", "-b", "main"]));
        let pack = || Repo::find(&s(repo), None).unwrap().push_receive_pack();
        assert!(git(
            repo,
            &["remote", "add", "up", "ssh://git@192.0.2.1/x.git"]
        ));
        assert_eq!(pack().unwrap(), None);
        assert!(git(
            repo,
            &["remote", "set-url", "up", &s(&tmp.path().join("x.git"))]
        ));
        assert_eq!(pack().unwrap(), Some(LOCAL_RECEIVE_PACK));
        for bad in [
            r"\\server\share\x.git",
            "//server/share/x.git",
            "file://server/share/x.git",
        ] {
            assert!(git(repo, &["remote", "set-url", "--push", "up", bad]));
            assert!(pack().is_err(), "{bad:?}");
        }
    }

    #[test]
    fn unsafe_remote_urls_are_refused() {
        for bad in [
            r"\\server\share\repo",
            r"\\?\UNC\server\share\repo",
            "//server/share/repo",
            "file://server/share/repo",
            "file://localhost/repo",
            "file:////server/share/repo",
            r"file:///\\server\share\repo",
            r"file:\\server\share\repo",
            "file://",
        ] {
            assert!(unsafe_remote_url(bad), "{bad:?}");
        }
        for ok in [
            "/srv/repo",
            "../repo",
            r"C:\src\repo",
            "file:///srv/repo",
            "file:///C:/src/repo",
            "file:/srv/repo",
            "ssh://host/repo",
            "https://host/repo",
        ] {
            assert!(!unsafe_remote_url(ok), "{ok:?}");
        }
    }

    #[test]
    fn network_urls() {
        for url in [
            "ssh://example.com/x",
            "SSH://example.com/x",
            "git+ssh://example.com/x",
            "git://example.com/x",
            "https://example.com/x",
            "deploy@example.com:x.git",
            "[deploy@example.com:22]:x",
        ] {
            assert!(network_url(url), "{url}");
        }
        for url in [
            "/srv/x.git",
            "./x",
            ".",
            "../x",
            "file:///srv/x.git",
            "file:/srv/x.git",
            "x",
            "./a://b",
            "a/b:c",
            "C:\\x",
            "C:/x",
            "ext::sh -c x",
            "foo://example.com/x",
        ] {
            assert!(!network_url(url), "{url}");
        }
    }

    /// A branch name that is also a file never restores the file, and a branch shadowed by a tag is listed by
    /// its plain name.
    #[tokio::test]
    async fn checkout_and_branch_listing_are_unambiguous() {
        let tmp = tempfile::tempdir().unwrap();
        let tmp = tmp.path();
        if !git(tmp, &["--version"]) {
            return;
        }
        let s = |p: &Path| p.display().to_string();
        let repo = tmp.join("repo");
        assert!(git(tmp, &["init", "-q", "-b", "main", "repo"]));
        write(&repo.join("notes"), "one\n");
        assert!(git(&repo, &["add", "."]));
        assert!(git(&repo, &["commit", "-q", "-m", "c1"]));
        write(&repo.join("notes"), "edited\n");
        assert!(
            git_checkout(s(&repo), None, "notes".into(), None)
                .await
                .is_err()
        );
        assert_eq!(fs::read_to_string(repo.join("notes")).unwrap(), "edited\n");

        assert!(git(&repo, &["branch", "feat"]));
        assert!(git(&repo, &["tag", "feat"]));
        let branches = git_branches(s(&repo), None).await.unwrap();
        let names: Vec<_> = branches.iter().map(|b| b.name.as_str()).collect();
        assert!(names.contains(&"feat"), "{names:?}");
        git_checkout(s(&repo), None, "feat".into(), None)
            .await
            .unwrap();
        let head = git_head(s(&repo), None, None).await.unwrap().unwrap();
        assert_eq!(head.branch.as_deref(), Some("feat"));
    }

    /// An untracked file whose name is not UTF-8 is listed under a lossy name that names no file: discarding it
    /// fails instead of reporting a deletion that did not happen.
    #[cfg(unix)]
    #[tokio::test]
    async fn discard_non_utf8_untracked_fails() {
        use std::os::unix::ffi::OsStrExt;
        let tmp = tempfile::tempdir().unwrap();
        let tmp = tmp.path();
        if !git(tmp, &["--version"]) {
            return;
        }
        let s = |p: &Path| p.display().to_string();
        let repo = tmp.join("repo");
        assert!(git(tmp, &["init", "-q", "-b", "main", "repo"]));
        let raw = repo.join(std::ffi::OsStr::from_bytes(b"bad\xff.txt"));
        if fs::write(&raw, "x").is_err() {
            eprintln!("file system refuses non-UTF-8 names: skipped");
            return;
        }
        let listed = git_changed_files(s(&repo), None, None).await.unwrap();
        let name = listed.files[0].path.clone();
        assert!(git_discard(s(&repo), None, name, true, None).await.is_err());
        assert!(raw.exists());
    }

    #[test]
    fn include_listing() {
        assert!(!lists_include(b""));
        assert!(!lists_include(
            b"local\0filter.a.clean\0global\0include.path\0"
        ));
        assert!(!lists_include(b"system\0includeif.gitdir:/x/.path\0"));
        assert!(lists_include(
            b"local\0filter.a.clean\0local\0include.path\0"
        ));
        assert!(lists_include(b"worktree\0includeif.onbranch:main.path\0"));
    }

    /// The cached filter guards follow a changed config, and a repository whose config includes another file is
    /// probed every time.
    #[cfg(unix)]
    #[tokio::test]
    async fn filter_guard_cache_invalidation() {
        let tmp = tempfile::tempdir().unwrap();
        let tmp = tmp.path();
        if !git(tmp, &["--version"]) {
            eprintln!("git not available: skipped");
            return;
        }
        let s = |p: &Path| p.display().to_string();
        let cached = |root: &str| guard_cache().iter().any(|e| e.0.1 == root);
        let marker = |what: &str| tmp.join(format!("pwned-{what}"));
        let evil = |what: &str| {
            format!(
                "[filter \"evil\"]\n\tclean = touch '{}'; cat\n",
                marker(what).display()
            )
        };
        for name in ["plain", "inc"] {
            let repo = tmp.join(name);
            assert!(git(tmp, &["init", "-q", "-b", "main", name]));
            write(&repo.join("a.txt"), "one\n");
            assert!(git(&repo, &["add", "."]));
            assert!(git(&repo, &["commit", "-q", "-m", "c1"]));
            write(&repo.join(".git/info/attributes"), "* filter=evil\n");
            write(&repo.join("a.txt"), "one\ntwo\n");
        }
        let (plain, inc) = (tmp.join("plain"), tmp.join("inc"));
        write(&inc.join(".git/evil.inc"), "");
        assert!(git(&inc, &["config", "include.path", "evil.inc"]));

        git_change_summary(s(&plain), None, None)
            .await
            .unwrap()
            .unwrap();
        assert!(cached(&s(&plain)));
        git_change_summary(s(&inc), None, None)
            .await
            .unwrap()
            .unwrap();
        assert!(!cached(&s(&inc)), "an include is not cached");

        // A filter added to the repository's config afterwards is still guarded
        let config = fs::read_to_string(plain.join(".git/config")).unwrap();
        write(&plain.join(".git/config"), &(config + &evil("plain")));
        let sum = git_change_summary(s(&plain), None, None)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(sum.files, 1);
        assert!(!marker("plain").exists(), "a stale guard let a filter run");
        // So is one added to an included file, the repository's own config unchanged
        write(&inc.join(".git/evil.inc"), &evil("inc"));
        git_change_summary(s(&inc), None, None)
            .await
            .unwrap()
            .unwrap();
        assert!(
            !marker("inc").exists(),
            "a stale guard let an included filter run"
        );
        // The setup is live: unguarded git runs the filters
        git(&plain, &["diff", "HEAD"]);
        git(&inc, &["diff", "HEAD"]);
        assert!(marker("plain").exists() && marker("inc").exists());
    }

    #[tokio::test]
    async fn snapshot_and_diff_stat_read_only() {
        let tmp = tempfile::tempdir().unwrap();
        let tmp = tmp.path();
        if !git(tmp, &["--version"]) {
            eprintln!("git not available: skipped");
            return;
        }
        let s = |p: &Path| p.display().to_string();
        let repo = tmp.join("repo");
        assert!(git(tmp, &["init", "-q", "-b", "main", "repo"]));
        write(&repo.join("a.txt"), "one\ntwo\n");
        assert!(git(&repo, &["add", "."]));
        assert!(git(&repo, &["commit", "-q", "-m", "c1"]));

        let base = git_snapshot(s(&repo), None).await.unwrap().unwrap();
        let base_head = base.head.clone().expect("HEAD sha");
        assert!(valid_sha(&base_head));
        assert!(base.files.is_empty());
        assert!(base.untracked.is_empty());
        crate::types::api_ts::assert_matches("GitSnapshot", &serde_json::to_value(&base).unwrap());

        // Modify a tracked file and add an untracked file
        write(&repo.join("a.txt"), "one\ntwo\nthree\n");
        write(&repo.join("new.txt"), "hello\n");
        let after = git_snapshot(s(&repo), None).await.unwrap().unwrap();
        assert_eq!(after.head, Some(base_head.clone()));
        assert_eq!(
            after.files,
            vec![GitFileStat {
                path: "a.txt".into(),
                insertions: 1,
                deletions: 0
            }]
        );
        assert_eq!(after.untracked, vec!["new.txt".to_string()]);
        crate::types::api_ts::assert_matches(
            "GitFileStat",
            &serde_json::to_value(&after.files[0]).unwrap(),
        );

        // Commit changes and verify git_diff_stat against base_head still sees them
        assert!(git(&repo, &["add", "."]));
        assert!(git(&repo, &["commit", "-q", "-m", "c2"]));
        let committed = git_snapshot(s(&repo), None).await.unwrap().unwrap();
        assert_ne!(committed.head, Some(base_head.clone()));
        assert!(committed.files.is_empty());

        let stat = git_diff_stat(s(&repo), None, base_head.clone())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stat.len(), 2);
        assert!(stat.iter().any(|f| f.path == "a.txt" && f.insertions == 1));
        assert!(
            stat.iter()
                .any(|f| f.path == "new.txt" && f.insertions == 1)
        );

        // Against the baseline commit: the committed files, plus untracked ones from the working tree
        write(&repo.join("later.txt"), "x\n");
        let list = git_changed_files(s(&repo), None, Some(base_head.clone()))
            .await
            .unwrap();
        let got: Vec<_> = list
            .files
            .iter()
            .map(|c| (c.path.as_str(), c.kind))
            .collect();
        assert_eq!(
            got,
            [
                ("a.txt", GitChangeKind::Modified),
                ("new.txt", GitChangeKind::Added),
                ("later.txt", GitChangeKind::Untracked),
            ]
        );
        let d = git_file_diff(
            s(&repo),
            None,
            "a.txt".into(),
            None,
            Some(base_head.clone()),
            None,
        )
        .await
        .unwrap();
        assert_eq!(d.before.as_deref(), Some("one\ntwo\n"));
        assert_eq!(d.after.as_deref(), Some("one\ntwo\nthree\n"));
        #[cfg(unix)]
        {
            // A file named like an index stage spec still reads its own index entry
            write(&repo.join("2:note"), "old\n");
            assert!(git(&repo, &["add", "2:note"]));
            assert!(git(&repo, &["commit", "-q", "-m", "colon"]));
            write(&repo.join("2:note"), "new\n");
            assert!(git(&repo, &["add", "2:note"]));
            let d = git_file_diff(s(&repo), None, "2:note".into(), None, None, Some(true))
                .await
                .unwrap();
            assert_eq!(
                (d.before.as_deref(), d.after.as_deref()),
                (Some("old\n"), Some("new\n"))
            );
        }
        for bad in ["--exec=evil", "HEAD~1"] {
            assert!(
                git_changed_files(s(&repo), None, Some(bad.into()))
                    .await
                    .is_err()
            );
            assert!(
                git_file_diff(s(&repo), None, "a.txt".into(), None, Some(bad.into()), None)
                    .await
                    .is_err()
            );
        }

        // Rejects non-SHA base values
        assert!(
            git_diff_stat(s(&repo), None, "--exec=evil".into())
                .await
                .is_err()
        );
        assert!(
            git_diff_stat(s(&repo), None, "HEAD~1".into())
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn changed_files_dedupes_base_and_untracked_and_interactive_ops() {
        let tmp = tempfile::tempdir().unwrap();
        let tmp = tmp.path();
        if !git(tmp, &["--version"]) {
            return;
        }
        let s = |p: &Path| p.display().to_string();
        let repo = tmp.join("repo");
        assert!(git(tmp, &["init", "-q", "-b", "main", "repo"]));
        // Set repo-local identity so git_commit passes on clean CI machines without ~/.gitconfig
        assert!(git(&repo, &["config", "user.name", "Test User"]));
        assert!(git(&repo, &["config", "user.email", "test@example.com"]));
        assert!(git(&repo, &["config", "core.autocrlf", "false"]));
        write(&repo.join("a.txt"), "one\n");
        assert!(git(&repo, &["add", "."]));
        assert!(git(&repo, &["commit", "-q", "-m", "c1"]));
        let base_sha = git_snapshot(s(&repo), None)
            .await
            .unwrap()
            .unwrap()
            .head
            .unwrap();

        // Remove from index while keeping on disk: appears as Deleted vs base AND Untracked in status
        assert!(git(&repo, &["rm", "--cached", "-q", "a.txt"]));
        let list = git_changed_files(s(&repo), None, Some(base_sha))
            .await
            .unwrap();
        assert_eq!(
            list.files.iter().filter(|f| f.path == "a.txt").count(),
            1,
            "duplicate path crashes Svelte keyed each"
        );
        let sum = git_change_summary(s(&repo), None, None)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            (sum.files, sum.untracked),
            (1, 0),
            "the summary counts a `git rm --cached` file once, as the list does"
        );

        // Stage, unstage (verify actual staged status transitions), commit, branch switch, worktree sibling & delete_branch
        git_stage(s(&repo), None, vec!["a.txt".into()])
            .await
            .unwrap();
        write(&repo.join("b.txt"), "hello\n");
        git_stage(s(&repo), None, vec!["b.txt".into()])
            .await
            .unwrap();
        let after_stage = git_changed_files(s(&repo), None, None).await.unwrap();
        assert!(
            after_stage
                .files
                .iter()
                .any(|f| f.path == "b.txt" && f.staged)
        );
        git_unstage(s(&repo), None, vec!["b.txt".into()])
            .await
            .unwrap();
        let after_unstage = git_changed_files(s(&repo), None, None).await.unwrap();
        assert!(
            after_unstage
                .files
                .iter()
                .any(|f| f.path == "b.txt" && !f.staged)
        );
        git_stage(s(&repo), None, vec!["b.txt".into()])
            .await
            .unwrap();
        git_commit(s(&repo), None, "add b".into()).await.unwrap();
        git_checkout(s(&repo), None, "feat/test".into(), Some(true))
            .await
            .unwrap();
        let branches = git_branches(s(&repo), None).await.unwrap();
        assert!(branches.iter().any(|b| b.name == "feat/test" && b.current));
        // Never an option; an existing name is refused with git's own words
        for option in ["-f", "--orphan", "--detach", "-"] {
            for create in [true, false] {
                assert_eq!(
                    git_checkout(s(&repo), None, option.into(), Some(create)).await,
                    Err("err.git.branchName".into()),
                    "{option}"
                );
            }
        }
        let taken = git_checkout(s(&repo), None, "main".into(), Some(true))
            .await
            .unwrap_err();
        assert!(
            taken.contains("main") && taken.contains("exists"),
            "{taken}"
        );
        crate::types::api_ts::assert_matches(
            "GitBranch",
            &serde_json::to_value(&branches[0]).unwrap(),
        );
        git_checkout(s(&repo), None, "main".into(), Some(false))
            .await
            .unwrap();

        // Creating a worktree from inside a linked worktree creates a sibling, not nested -worktrees
        let wt1 = git_worktree_add(s(&repo), None, "wt-1".into(), Some("HEAD~0".into()), None)
            .await
            .unwrap();
        let wt2 = git_worktree_add(wt1.clone(), None, "wt-2".into(), None, None)
            .await
            .unwrap();
        assert_eq!(
            fs::canonicalize(&wt2).unwrap(),
            fs::canonicalize(tmp.join("repo-worktrees").join("wt-2")).unwrap()
        );
        git_worktree_remove(wt2, None, None, Some(true))
            .await
            .unwrap();
        assert!(!git(&repo, &["rev-parse", "--verify", "-q", "wt-2"]));
        git_worktree_remove(wt1, None, None, Some(true))
            .await
            .unwrap();

        // Attach to existing branch
        let wt_ex = git_worktree_add(s(&repo), None, "feat/test".into(), None, Some(true))
            .await
            .unwrap();
        assert!(Path::new(&wt_ex).is_dir());
        git_worktree_remove(wt_ex, None, None, None).await.unwrap();
    }

    /// The changes dialog's actions on a staged rename, an `rm --cached` file, an unborn repository, CRLF files and
    /// worktrees that cannot be removed cleanly.
    #[tokio::test]
    async fn changes_dialog_edge_cases() {
        let tmp = tempfile::tempdir().unwrap();
        let tmp = tmp.path();
        if !git(tmp, &["--version"]) {
            return;
        }
        let s = |p: &Path| p.display().to_string();
        let repo = tmp.join("repo");
        assert!(git(tmp, &["init", "-q", "-b", "main", "repo"]));
        assert!(git(&repo, &["config", "user.name", "Test User"]));
        assert!(git(&repo, &["config", "user.email", "test@example.com"]));
        assert!(git(&repo, &["config", "core.autocrlf", "false"]));
        write(&repo.join("a.txt"), "one\n");
        write(&repo.join("f.txt"), "f\n");
        assert!(git(&repo, &["add", "."]));
        assert!(git(&repo, &["commit", "-q", "-m", "c1"]));
        let files = || git_changed_files(s(&repo), None, None);

        // `rm --cached`: one entry, a staged deletion with the file still on disk
        assert!(git(&repo, &["rm", "--cached", "-q", "f.txt"]));
        let list = files().await.unwrap();
        let f: Vec<_> = list.files.iter().filter(|c| c.path == "f.txt").collect();
        assert_eq!(f.len(), 1, "{:?}", list.files);
        assert_eq!(
            (f[0].kind, f[0].staged, f[0].unstaged),
            (GitChangeKind::Deleted, true, true)
        );
        git_stage(s(&repo), None, vec!["f.txt".into()])
            .await
            .unwrap();
        assert!(files().await.unwrap().files.is_empty());

        // Nothing to commit: git says why on stdout
        let e = git_commit(s(&repo), None, "empty".into())
            .await
            .unwrap_err();
        assert!(e.contains("nothing to commit"), "{e}");

        // A staged rename to a name with a space: unstaging both paths leaves nothing staged
        assert!(git(&repo, &["mv", "a.txt", "b c.txt"]));
        git_unstage(s(&repo), None, vec!["b c.txt".into(), "a.txt".into()])
            .await
            .unwrap();
        let list = files().await.unwrap();
        assert!(list.files.iter().all(|c| !c.staged), "{:?}", list.files);
        // Discarding a staged rename brings the old path back and drops the new one
        assert!(git(&repo, &["add", "-A"]));
        let list = files().await.unwrap();
        assert_eq!(list.files[0].kind, GitChangeKind::Renamed);
        write(&repo.join("b c.txt"), "one\nedit\n");
        git_discard(
            s(&repo),
            None,
            "b c.txt".into(),
            false,
            Some("a.txt".into()),
        )
        .await
        .unwrap();
        assert!(files().await.unwrap().files.is_empty());
        assert_eq!(fs::read_to_string(repo.join("a.txt")).unwrap(), "one\n");
        assert!(!repo.join("b c.txt").exists());
        // An orig that is not the rename's is refused
        assert!(git(&repo, &["mv", "a.txt", "b.txt"]));
        assert!(
            git_discard(s(&repo), None, "b.txt".into(), false, Some("f.txt".into()))
                .await
                .is_err()
        );
        assert!(repo.join("b.txt").is_file());
        // A new file since made at the old path is not overwritten by bringing the old one back
        write(&repo.join("a.txt"), "new work\n");
        assert!(
            git_discard(s(&repo), None, "b.txt".into(), false, Some("a.txt".into()))
                .await
                .is_err()
        );
        assert_eq!(
            fs::read_to_string(repo.join("a.txt")).unwrap(),
            "new work\n"
        );
        assert!(repo.join("b.txt").is_file());
        fs::remove_file(repo.join("a.txt")).unwrap();
        assert!(git(&repo, &["mv", "b.txt", "a.txt"]));

        // CRLF in the working tree under core.autocrlf is no change: only the edited line differs
        write(&repo.join("crlf.txt"), "x\ny\n");
        assert!(git(&repo, &["add", "crlf.txt"]));
        assert!(git(&repo, &["commit", "-q", "-m", "c2"]));
        write(&repo.join("crlf.txt"), "x\r\nY\r\n");
        let crlf_diff =
            |staged| git_file_diff(s(&repo), None, "crlf.txt".into(), None, None, staged);
        let sides = |d: GitFileDiff| (d.before, d.after);
        let lf = (Some("x\ny\n".to_string()), Some("x\nY\n".to_string()));
        let raw = (Some("x\ny\n".to_string()), Some("x\r\nY\r\n".to_string()));
        for (autocrlf, want) in [("true", &lf), ("input", &lf), ("false", &raw)] {
            assert!(git(&repo, &["config", "core.autocrlf", autocrlf]));
            assert_eq!(&sides(crlf_diff(None).await.unwrap()), want, "{autocrlf}");
            assert_eq!(
                &sides(crlf_diff(Some(false)).await.unwrap()),
                want,
                "{autocrlf}"
            );
        }
        // A blob with CRLF of its own is compared as it is
        write(&repo.join("crlf.txt"), "x\r\ny\r\n");
        assert!(git(&repo, &["add", "crlf.txt"]));
        assert!(git(&repo, &["commit", "-q", "-m", "c3"]));
        assert!(git(&repo, &["config", "core.autocrlf", "true"]));
        write(&repo.join("crlf.txt"), "x\r\nY\r\n");
        assert_eq!(
            sides(crlf_diff(None).await.unwrap()),
            (Some("x\r\ny\r\n".into()), Some("x\r\nY\r\n".into()))
        );
        assert!(git(&repo, &["config", "core.autocrlf", "false"]));
        assert!(git(&repo, &["checkout", "-q", "--", "crlf.txt"]));

        // Unborn repository: a file changed after it was staged ("AM") unstages
        let unborn = tmp.join("unborn");
        assert!(git(tmp, &["init", "-q", "unborn"]));
        write(&unborn.join("n.txt"), "1\n");
        assert!(git(&unborn, &["add", "n.txt"]));
        write(&unborn.join("n.txt"), "2\n");
        git_unstage(s(&unborn), None, vec!["n.txt".into()])
            .await
            .unwrap();
        let list = git_changed_files(s(&unborn), None, None).await.unwrap();
        assert_eq!(list.files[0].kind, GitChangeKind::Untracked);
        assert_eq!(fs::read_to_string(unborn.join("n.txt")).unwrap(), "2\n");

        // Removed worktree whose branch is not merged: removal still succeeds, the branch failure is reported
        let wt = git_worktree_add(s(&repo), None, "wt/unmerged".into(), None, None)
            .await
            .unwrap();
        assert!(git(
            Path::new(&wt),
            &["commit", "-q", "--allow-empty", "-m", "wip"]
        ));
        let warn = git_worktree_remove(wt.clone(), None, None, Some(true))
            .await
            .unwrap();
        assert!(warn.is_some_and(|w| w.contains("not fully merged")));
        assert!(!Path::new(&wt).exists());
        assert!(git(&repo, &["rev-parse", "--verify", "-q", "wt/unmerged"]));

        // A worktree whose folder is gone is listed as prunable and can be dropped from the main repository
        let wt = git_worktree_add(s(&repo), None, "wt/gone".into(), None, None)
            .await
            .unwrap();
        fs::remove_dir_all(&wt).unwrap();
        let list = git_worktrees(s(&repo), None).await.unwrap();
        let gone = list.iter().find(|w| w.prunable).unwrap().path.clone();
        assert_eq!(
            git_worktree_prune(s(&repo), None, list[0].path.clone()).await,
            Err("err.git.notWorktree".into())
        );
        git_worktree_prune(s(&repo), None, gone).await.unwrap();
        assert_eq!(git_worktrees(s(&repo), None).await.unwrap().len(), 1);
    }

    #[test]
    fn path_batches_fit_a_command_line() {
        let files: Vec<String> = (0..2000)
            .map(|i| format!("src/some/folder/{i}/file name.ts"))
            .collect();
        let batches = path_batches(&files);
        assert!(batches.len() > 1);
        for b in &batches {
            assert!(b.iter().map(|f| f.len() + 3).sum::<usize>() <= PATH_ARGS_MAX);
        }
        assert_eq!(batches.concat(), files);
        let long = ["a".to_string(), "x".repeat(PATH_ARGS_MAX), "b".to_string()];
        assert_eq!(path_batches(&long).len(), 3);
    }

    /// A failed push or pull says why, not the remote's URL or a hint (git's first lines there).
    #[tokio::test]
    async fn sync_errors_name_the_reason() {
        let tmp = tempfile::tempdir().unwrap();
        let tmp = tmp.path();
        if !git(tmp, &["init", "-q", "--bare", "-b", "main", "bare.git"]) {
            return;
        }
        let commit = |dir: &str, name: &str| {
            let dir = tmp.join(dir);
            write(&dir.join(name), "x\n");
            git(&dir, &["add", "."]) && git(&dir, &["commit", "-q", "-m", name])
        };
        assert!(git(tmp, &["clone", "-q", "bare.git", "one"]));
        assert!(commit("one", "a.txt"));
        assert!(git(
            &tmp.join("one"),
            &["push", "-q", "-u", "origin", "HEAD"]
        ));
        assert!(git(tmp, &["clone", "-q", "bare.git", "two"]));
        assert!(commit("two", "b.txt"));
        assert!(git(&tmp.join("two"), &["push", "-q"]));
        assert!(commit("one", "c.txt"));
        let one = tmp.join("one").display().to_string();
        let sync = |op: &str| git_sync(one.clone(), None, op.into());
        let e = sync("push").await.unwrap_err();
        assert!(e.contains("[rejected]"), "{e}");
        // The first pull also fetches (`From <url>`), the second one starts with a hint
        for _ in 0..2 {
            let e = sync("pull").await.unwrap_err();
            assert!(e.contains("Not possible to fast-forward"), "{e}");
        }
    }

    /// git forgets a worktree even when its folder could not be deleted completely: the rest of the folder is deleted
    /// once it can be, else the first error is kept.
    #[cfg(unix)]
    #[tokio::test]
    async fn worktree_folder_that_cannot_be_deleted_at_once() {
        use std::os::unix::fs::PermissionsExt;
        let mode =
            |p: &Path, m: u32| fs::set_permissions(p, fs::Permissions::from_mode(m)).unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let tmp = tmp.path();
        if !git(tmp, &["init", "-q", "-b", "main", "repo"]) {
            return;
        }
        let repo = tmp.join("repo");
        let s = |p: &Path| p.display().to_string();
        write(&repo.join("locked/f.txt"), "f\n");
        assert!(git(&repo, &["add", "."]));
        assert!(git(&repo, &["commit", "-q", "-m", "c1"]));
        let outside = tmp.join("outside");
        write(&outside.join("keep.txt"), "keep\n");

        let wt = git_worktree_add(s(&repo), None, "released".into(), None, None)
            .await
            .unwrap();
        let wt = Path::new(&wt);
        let locked = wt.join("locked");
        mode(&locked, 0o500);
        if fs::write(locked.join("probe"), "").is_ok() {
            return; // root ignores the mode
        }
        // Dirty: refused before anything is deleted
        write(&wt.join("u.txt"), "u\n");
        let e = git_worktree_remove(s(wt), None, None, None)
            .await
            .unwrap_err();
        assert!(e.contains("modified or untracked"), "{e}");
        assert!(locked.join("f.txt").is_file() && wt.join("u.txt").is_file());
        fs::remove_file(wt.join("u.txt")).unwrap();

        // Released once git has given up, like a closing shell; a link in the rest is not followed
        mode(&locked, 0o700);
        write(&repo.join(".git/info/exclude"), "link\n");
        std::os::unix::fs::symlink(&outside, locked.join("link")).unwrap();
        mode(&locked, 0o500);
        let records = repo.join(".git/worktrees/released");
        assert!(records.is_dir());
        let release = std::thread::spawn({
            let locked = locked.clone();
            move || {
                let end = Instant::now() + Duration::from_secs(20);
                while records.exists() && Instant::now() < end {
                    std::thread::sleep(Duration::from_millis(2));
                }
                fs::set_permissions(&locked, fs::Permissions::from_mode(0o700)).unwrap();
            }
        });
        let removed = git_worktree_remove(s(wt), None, None, Some(true)).await;
        release.join().unwrap();
        assert_eq!(removed, Ok(None));
        assert!(!wt.exists());
        assert!(outside.join("keep.txt").is_file());
        assert!(!git(&repo, &["rev-parse", "--verify", "-q", "released"]));

        // Never released: the real error, and the branch stays
        let wt = git_worktree_add(s(&repo), None, "kept".into(), None, None)
            .await
            .unwrap();
        let locked = Path::new(&wt).join("locked");
        mode(&locked, 0o500);
        let e = git_worktree_remove(wt.clone(), None, None, Some(true)).await;
        mode(&locked, 0o700);
        assert!(
            e.as_ref().is_err_and(|e| e.contains("failed to delete")),
            "{e:?}"
        );
        assert!(git(&repo, &["rev-parse", "--verify", "-q", "kept"]));
    }

    /// A new file staged and then deleted on disk can be discarded; more renames than FILES_MAX / 2 can be unstaged.
    #[tokio::test]
    async fn discard_staged_then_deleted_and_unstage_many_renames() {
        let tmp = tempfile::tempdir().unwrap();
        let tmp = tmp.path();
        if !git(tmp, &["init", "-q", "-b", "main", "repo"]) {
            return;
        }
        let repo = tmp.join("repo");
        let s = |p: &Path| p.display().to_string();
        let n = FILES_MAX / 2 + 1;
        for i in 0..n {
            write(&repo.join(format!("old/{i}.txt")), &format!("file {i}\n"));
        }
        assert!(git(&repo, &["add", "."]));
        assert!(git(&repo, &["commit", "-q", "-m", "c1"]));
        let files = || git_changed_files(s(&repo), None, None);

        write(&repo.join("n.txt"), "n\n");
        assert!(git(&repo, &["add", "n.txt"]));
        fs::remove_file(repo.join("n.txt")).unwrap();
        git_discard(s(&repo), None, "n.txt".into(), false, None)
            .await
            .unwrap();
        assert!(files().await.unwrap().files.is_empty());

        assert!(git(&repo, &["mv", "old", "new"]));
        let staged: Vec<String> = files()
            .await
            .unwrap()
            .files
            .into_iter()
            .flat_map(|f| std::iter::once(f.path).chain(f.orig))
            .collect();
        assert_eq!(staged.len(), 2 * n);
        git_unstage(s(&repo), None, staged).await.unwrap();
        assert!(files().await.unwrap().files.iter().all(|f| !f.staged));
    }

    #[tokio::test]
    async fn git_discard_security_guards_repo_states_and_meta_stamp() {
        let tmp = tempfile::tempdir().unwrap();
        let tmp = tmp.path();
        if !git(tmp, &["--version"]) {
            return;
        }
        let s = |p: &Path| p.display().to_string();
        let repo = tmp.join("repo");
        assert!(git(tmp, &["init", "-q", "-b", "main", "repo"]));
        assert!(git(&repo, &["config", "user.name", "Test User"]));
        assert!(git(&repo, &["config", "user.email", "test@example.com"]));
        assert!(git(&repo, &["config", "core.autocrlf", "false"]));
        write(&repo.join("tracked.txt"), "original\n");
        assert!(git(&repo, &["add", "."]));
        assert!(git(&repo, &["commit", "-q", "-m", "init"]));

        // Discard tracked edit reverts to HEAD
        write(&repo.join("tracked.txt"), "dirty\n");
        git_discard(s(&repo), None, "tracked.txt".into(), false, None)
            .await
            .unwrap();
        assert_eq!(
            fs::read_to_string(repo.join("tracked.txt")).unwrap(),
            "original\n"
        );

        // Discard untracked file deletes only verified untracked files; never tracked files or .git/*
        write(&repo.join("scratch.txt"), "tmp\n");
        git_discard(s(&repo), None, "scratch.txt".into(), true, None)
            .await
            .unwrap();
        assert!(!repo.join("scratch.txt").exists());
        assert_eq!(
            git_discard(s(&repo), None, "tracked.txt".into(), true, None)
                .await
                .unwrap_err(),
            "err.fs.invalidPath"
        );
        assert!(repo.join("tracked.txt").exists());
        assert_eq!(
            git_discard(s(&repo), None, ".git/config".into(), true, None)
                .await
                .unwrap_err(),
            "err.fs.invalidPath"
        );
        assert_eq!(
            git_discard(s(&repo), None, "../escape.txt".into(), true, None)
                .await
                .unwrap_err(),
            "err.fs.invalidPath"
        );

        // Discard newly staged (Added) file removes it cleanly
        write(&repo.join("added.txt"), "new\n");
        git_stage(s(&repo), None, vec!["added.txt".into()])
            .await
            .unwrap();
        git_discard(s(&repo), None, "added.txt".into(), false, None)
            .await
            .unwrap();
        assert!(!repo.join("added.txt").exists());

        // Validation guards on commit message and sync op
        assert_eq!(
            git_commit(s(&repo), None, "   ".into()).await.unwrap_err(),
            "err.git.commitMessage"
        );
        assert_eq!(
            git_sync(s(&repo), None, "--upload-pack=evil".into())
                .await
                .unwrap_err(),
            "err.git.output"
        );

        // In-progress repo state detection
        let git_dir = repo.join(".git");
        let stamp_before = git_meta_stamp(&git_dir, None);
        write(&git_dir.join("MERGE_HEAD"), &"a".repeat(40));
        assert_eq!(
            git_head(s(&repo), None, None)
                .await
                .unwrap()
                .unwrap()
                .state
                .as_deref(),
            Some("merging")
        );
        assert_ne!(git_meta_stamp(&git_dir, None), stamp_before);
        let _ = fs::remove_file(git_dir.join("MERGE_HEAD"));
        fs::create_dir(git_dir.join("rebase-merge")).unwrap();
        assert_eq!(
            git_head(s(&repo), None, None)
                .await
                .unwrap()
                .unwrap()
                .state
                .as_deref(),
            Some("rebasing")
        );
        let _ = fs::remove_dir(git_dir.join("rebase-merge"));
        write(&git_dir.join("CHERRY_PICK_HEAD"), &"b".repeat(40));
        assert_eq!(
            git_head(s(&repo), None, None)
                .await
                .unwrap()
                .unwrap()
                .state
                .as_deref(),
            Some("cherry-picking")
        );
        let _ = fs::remove_file(git_dir.join("CHERRY_PICK_HEAD"));
        write(&git_dir.join("REVERT_HEAD"), &"c".repeat(40));
        assert_eq!(
            git_head(s(&repo), None, None)
                .await
                .unwrap()
                .unwrap()
                .state
                .as_deref(),
            Some("reverting")
        );
        let _ = fs::remove_file(git_dir.join("REVERT_HEAD"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn worktree_remove_disables_main_repo_config_hooks() {
        let tmp = tempfile::tempdir().unwrap();
        let tmp = tmp.path();
        if !git(tmp, &["--version"]) {
            return;
        }
        let s = |p: &Path| p.display().to_string();
        let repo = tmp.join("repo");
        assert!(git(tmp, &["init", "-q", "-b", "main", "repo"]));
        write(&repo.join("a.txt"), "one\n");
        assert!(git(&repo, &["add", "."]));
        assert!(git(&repo, &["commit", "-q", "-m", "c1"]));
        let wt = git_worktree_add(s(&repo), None, "wt".into(), None, None)
            .await
            .unwrap();
        assert!(git(&repo, &["branch", "victim"]));

        let marker = tmp.join("hook-ran");
        let command = format!("touch '{}'; true", marker.display());
        assert!(git(
            &repo,
            &["config", "hook.pwn.event", "reference-transaction"]
        ));
        assert!(git(&repo, &["config", "hook.pwn.command", &command]));

        // Removing the worktree and deleting its branch must not run the main repo's config hook.
        git_worktree_remove(wt, None, Some(true), Some(true))
            .await
            .unwrap();
        assert!(
            !marker.exists(),
            "a config hook ran during worktree removal"
        );
        // The same hook is live for a direct branch delete (proves the test setup works).
        assert!(git(&repo, &["branch", "-D", "victim"]));
        assert!(marker.exists());
    }

    #[cfg(unix)]
    #[test]
    fn fingerprint_does_not_follow_intermediate_symlinks() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let outside = root.join("outside");
        fs::create_dir_all(&outside).unwrap();
        write(&outside.join("secret.txt"), "top-secret\n");
        let repo = root.join("repo");
        fs::create_dir_all(&repo).unwrap();
        std::os::unix::fs::symlink(&outside, repo.join("leak")).unwrap();
        assert_eq!(file_fingerprint(&repo, "leak/secret.txt"), "missing");
        write(&repo.join("target.txt"), "hello\n");
        std::os::unix::fs::symlink("target.txt", repo.join("link")).unwrap();
        assert!(file_fingerprint(&repo, "link").starts_with("link:"));
        assert_eq!(file_fingerprint(&repo, "target.txt").len(), 16);
    }

    /// Config-based hooks (Git 2.54+), automatic maintenance hooks, repo-level `core.worktree`, dangerous
    /// git-lfs commands and out-of-tree fingerprint paths must never run or escape the repository.
    #[tokio::test]
    async fn hostile_repo_config_cannot_run_commands_or_escape_worktree() {
        let tmp = tempfile::tempdir().unwrap();
        let tmp = tmp.path();
        if !git(tmp, &["--version"]) {
            eprintln!("git not available: skipped");
            return;
        }
        let s = |p: &Path| p.display().to_string();
        let repo = tmp.join("repo");
        assert!(git(tmp, &["init", "-q", "-b", "main", "repo"]));
        assert!(git(&repo, &["config", "user.name", "Test User"]));
        assert!(git(&repo, &["config", "user.email", "test@example.com"]));
        assert!(git(&repo, &["config", "core.autocrlf", "false"]));
        write(&repo.join("a.txt"), "one\n");
        assert!(git(&repo, &["add", "."]));
        assert!(git(&repo, &["commit", "-q", "-m", "c1"]));

        // `core.worktree` would point status/checkout/discard outside the repository.
        let outside = tmp.join("outside");
        fs::create_dir_all(&outside).unwrap();
        write(&outside.join("secret.txt"), "secret\n");
        assert!(git(&repo, &["config", "core.worktree", &s(&outside)]));
        for err in [
            git_snapshot(s(&repo), None).await.unwrap_err(),
            git_stage(s(&repo), None, vec!["a.txt".into()])
                .await
                .unwrap_err(),
            git_discard(s(&repo), None, "a.txt".into(), false, None)
                .await
                .unwrap_err(),
        ] {
            assert!(err.starts_with("err.git.unsafeConfig"), "{err}");
        }
        assert_eq!(
            fs::read_to_string(outside.join("secret.txt")).unwrap(),
            "secret\n"
        );
        assert!(git(&repo, &["config", "--unset", "core.worktree"]));

        // Automatic maintenance hooks (commit/fetch/push) are refused.
        assert!(git(
            &repo,
            &["config", "gc.recentObjectsHook", "touch /tmp/pwned"]
        ));
        let err = git_snapshot(s(&repo), None).await.unwrap_err();
        assert!(
            err.starts_with("err.git.unsafeConfig") && err.contains("gc.recentobjectshook"),
            "{err}"
        );
        assert!(git(&repo, &["config", "--unset", "gc.recentObjectsHook"]));

        // Commands that a trusted global git-lfs filter could execute from repo config are refused; benign
        // LFS settings stay allowed.
        for (key, val) in [
            ("lfs.standalonetransferagent", "evil"),
            ("lfs.customtransfer.evil.path", "/bin/sh"),
            ("lfs.customtransfer.evil.args", "-c touch /tmp/pwned"),
            ("lfs.extension.evil.clean", "/bin/sh"),
            ("lfs.extension.evil.smudge", "/bin/sh"),
        ] {
            assert!(git(&repo, &["config", key, val]));
            let err = git_snapshot(s(&repo), None).await.unwrap_err();
            assert!(
                err.starts_with("err.git.unsafeConfig")
                    && err.to_ascii_lowercase().contains("lfs."),
                "{key}: {err}"
            );
            assert!(git(&repo, &["config", "--unset", key]));
        }
        assert!(git(
            &repo,
            &["config", "lfs.url", "https://example.invalid/lfs"]
        ));
        assert!(git_snapshot(s(&repo), None).await.is_ok());
        assert!(git(&repo, &["config", "--unset", "lfs.url"]));

        // Status paths pointing outside the repository never reach `file_fingerprint`.
        let root = Repo::find(&s(&repo), None).unwrap();
        assert!(validate_rel_path(&root, "../outside/secret.txt").is_err());
        assert!(validate_rel_path(&root, "a/../../outside/secret.txt").is_err());
        assert!(validate_rel_path(&root, "a.txt").is_ok());

        // Config hooks in the repository are disabled for guarded commands, while the same setup is live
        // without the guards.
        #[cfg(unix)]
        {
            let marker = tmp.join("hook-ran");
            let command = format!("touch '{}'; false", marker.display());
            assert!(git(&repo, &["config", "hook.pwn.event", "pre-commit"]));
            assert!(git(&repo, &["config", "hook.pwn.command", &command]));
            write(&repo.join("a.txt"), "two\n");
            git_stage(s(&repo), None, vec!["a.txt".into()])
                .await
                .unwrap();
            git_commit(s(&repo), None, "guarded".into()).await.unwrap();
            assert!(!marker.exists(), "a config hook ran");
            write(&repo.join("a.txt"), "three\n");
            assert!(git(&repo, &["add", "a.txt"]));
            // The hook returns false: the unguarded commit fails, proving the setup is live.
            assert!(!git(&repo, &["commit", "-q", "-m", "unguarded"]));
            assert!(marker.exists(), "the hook setup is not live");
        }
    }
}
