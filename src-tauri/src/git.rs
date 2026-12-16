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
use std::io::Read;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Serialize;
use sha2::{Digest, Sha256};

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

    /// Main repository root of a linked worktree (via its `commondir` file), or None.
    fn worktree_parent(
        &self,
        loc: &Loc,
        git_dir_loc: &Loc,
        git_dir: &std::path::Path,
    ) -> Option<String> {
        let commondir = read_small(&git_dir.join("commondir"))?;
        let mut common_loc = self.resolve_target(git_dir_loc, &commondir)?;
        if common_loc.parts.last().map(String::as_str) != Some(".git") {
            return None;
        }
        common_loc.parts.pop();
        if &common_loc == loc {
            return None;
        }
        Some(self.display(&common_loc))
    }

    /// The repository folder holding `path` (searched upwards), its git dir (as the host reads it), and the
    /// main repository folder when it is a linked worktree.
    fn repo_info(&self, path: &str) -> Option<(Loc, PathBuf, Option<String>)> {
        let mut loc = self.parse(path)?;
        for _ in 0..MAX_DEPTH {
            let dot_git = self.host(&loc).join(".git");
            if let Ok(meta) = std::fs::metadata(&dot_git) {
                let (git_dir, worktree_of) = if meta.is_dir() {
                    (dot_git, None)
                } else {
                    let git_dir_loc = self.gitdir(&loc, &read_small(&dot_git)?)?;
                    let git_dir = self.host(&git_dir_loc);
                    let parent = self.worktree_parent(&loc, &git_dir_loc, &git_dir);
                    (git_dir, parent)
                };
                return Some((loc, git_dir, worktree_of));
            }
            loc.parts.pop()?;
        }
        None
    }

    fn head(&self, path: &str) -> Option<GitHead> {
        let (loc, git_dir, worktree_of) = self.repo_info(path)?;
        let mut h = parse_head(self.display(&loc), &read_small(&git_dir.join("HEAD"))?);
        h.worktree_of = worktree_of;
        Some(h)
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
const COUNT_ENV: [(&str, &str); 5] = [
    ("GIT_OPTIONAL_LOCKS", "0"),
    ("GIT_TERMINAL_PROMPT", "0"),
    ("LC_ALL", "C"),
    ("GIT_ALLOW_PROTOCOL", "none"),
    ("GIT_NO_LAZY_FETCH", "1"),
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

/// `git -C <root>` with COUNT_ENV, natively or inside the WSL distro (see `count_command`).
fn base_command(root: &str, wsl: Option<(&str, &str)>) -> Command {
    let mut cmd = match wsl {
        Some((exe, distro)) => {
            let mut cmd = Command::new(exe);
            cmd.args(["-d", distro, "--exec", "/usr/bin/env"])
                .args(COUNT_ENV.map(|(k, v)| format!("{k}={v}")))
                .arg("git");
            cmd
        }
        None => {
            let mut cmd = Command::new("git");
            cmd.envs(COUNT_ENV);
            cmd
        }
    };
    cmd.arg("-C").arg(root);
    cmd
}

/// Runs the count; None on any failure (git missing, no upstream, timeout). A WSL run killed on timeout may
/// leave its git running inside the distro until it ends by itself.
fn run_count(mut cmd: Command) -> Counts {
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
struct CountCache(Vec<(CountKey, Instant, Counts)>);

impl CountCache {
    fn get(&mut self, key: &CountKey, now: Instant) -> Option<Counts> {
        self.0.retain(|e| now.duration_since(e.1) < COUNT_TTL);
        self.0.iter().find(|e| &e.0 == key).map(|e| e.2)
    }

    fn put(&mut self, key: CountKey, counts: Counts, now: Instant) {
        if self.0.len() < COUNT_CACHE_MAX {
            self.0.push((key, now, counts));
        }
    }
}

static COUNT_CACHE: Mutex<CountCache> = Mutex::new(CountCache(Vec::new()));

fn count_cache() -> std::sync::MutexGuard<'static, CountCache> {
    COUNT_CACHE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Counts for a branch HEAD, cached; the lock is not held while git runs (concurrent misses both run it).
fn counts(head: &GitHead, distro: Option<&str>, wsl_exe: Option<&str>) -> Counts {
    let branch = head.branch.clone()?;
    let key = (distro.map(String::from), head.root.clone(), branch);
    if let Some(c) = count_cache().get(&key, Instant::now()) {
        return c;
    }
    let c = run_count(count_command(&head.root, wsl_exe.zip(distro)));
    count_cache().put(key, c, Instant::now());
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

/// `distro`: the WSL distro the path belongs to; an undetected distro gives None.
#[tauri::command]
pub async fn git_head(path: String, distro: Option<String>) -> CmdResult<Option<GitHead>> {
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
        (head.ahead, head.behind) = counts(&head, distro.as_deref(), wsl_exe.as_deref()).unzip();
        Some(head)
    })
    .await
    .map_err(|e| e.to_string())
}

// Working-tree changes, file diffs and worktrees. These read or write the working tree, so besides COUNT_ENV git
// must not run what the repository configures for that: fsmonitor, hooks (worktree add runs post-checkout and
// reference-transaction), clean/smudge/process filters, external diff and textconv, a pager, submodule recursion.

const READ_TIMEOUT: Duration = Duration::from_secs(10);
/// worktree add checks out a whole tree
const WRITE_TIMEOUT: Duration = Duration::from_secs(120);
/// status and numstat output; a larger listing is refused
const LIST_OUT_MAX: u64 = 8 << 20;
/// Output of the other commands (config, worktree list/add/remove)
const SMALL_OUT_MAX: u64 = 1 << 20;
/// Files listed in the changes view
const FILES_MAX: usize = 2000;
/// Each side of a file diff
const DIFF_SIDE_MAX: u64 = 1 << 20;
/// Bytes of git's error output kept for the message
const ERR_KEEP: u64 = 4096;
/// Filter drivers a repository may define before it is refused (each costs eight arguments)
const FILTERS_MAX: usize = 32;
const WORKTREES_MAX: usize = 256;
const GUARD_ARGS: [&str; 8] = [
    "--no-pager",
    "--no-optional-locks",
    "-c",
    "core.fsmonitor=false",
    // A folder that cannot hold hooks: `/dev/null/<hook>` does not exist
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "submodule.recurse=false",
];

/// A finished git run; `over`: stdout passed its limit (the pipe was closed, which ends git).
struct Ran {
    ok: bool,
    out: Vec<u8>,
    over: bool,
    err: String,
}

impl Ran {
    /// git's first error line, without control characters, for the user.
    fn error(&self) -> String {
        let line = self.err.lines().map(str::trim).find(|l| !l.is_empty());
        let msg: String = line
            .unwrap_or("")
            .chars()
            .filter(|c| !c.is_control())
            .take(300)
            .collect();
        crate::err!("err.git.failed", error = msg)
    }
}

/// Runs git with a deadline and a stdout limit, reading its output while it runs. Err: not started or timed out
/// (a WSL run killed on timeout may leave its git running inside the distro, as in `run_count`).
fn run_git(mut cmd: Command, timeout: Duration, max: u64) -> CmdResult<Ran> {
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
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(10)),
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
/// (distro, root), the config files read when probed, the filter guards
type GuardEntry = ((Option<String>, String), ConfigSnapshot, Vec<String>);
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
}

/// `status --porcelain=v2 -z` entries (ignored files and headers skipped); None on output it does not know.
fn parse_status(out: &[u8]) -> Option<Vec<GitChange>> {
    let mut fields = out.split(|&b| b == 0).filter(|f| !f.is_empty());
    let mut list = Vec::new();
    while let Some(f) = fields.next() {
        let s = String::from_utf8_lossy(f);
        let change = |kind, path: &str, orig| GitChange {
            path: path.to_owned(),
            orig,
            kind,
        };
        list.push(match f[0] {
            // 1 XY sub mH mI mW hH hI path
            b'1' => {
                let mut p = s.splitn(9, ' ');
                let xy = p.nth(1)?.as_bytes();
                let kind = match xy {
                    [x, y] if *x == b'D' || *y == b'D' => GitChangeKind::Deleted,
                    [b'A', _] => GitChangeKind::Added,
                    [_, _] => GitChangeKind::Modified,
                    _ => return None,
                };
                change(kind, p.nth(6)?, None)
            }
            // 2 XY sub mH mI mW hH hI Xscore path \0 origPath
            b'2' => {
                let path = s.splitn(10, ' ').nth(9)?;
                let orig = String::from_utf8_lossy(fields.next()?).into_owned();
                change(GitChangeKind::Renamed, path, Some(orig))
            }
            // u XY sub m1 m2 m3 mW h1 h2 h3 path
            b'u' => change(GitChangeKind::Conflict, s.splitn(11, ' ').nth(10)?, None),
            b'?' => change(GitChangeKind::Untracked, s.get(2..)?, None),
            b'!' | b'#' => continue,
            _ => return None,
        });
    }
    Some(list)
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
        };
        for field in rec.split('\0') {
            let (k, v) = field.split_once(' ').unwrap_or((field, ""));
            match k {
                "worktree" => wt.path = v.to_owned(),
                "HEAD" => wt.sha = v.get(..7).map(String::from),
                "branch" => wt.branch = Some(v.strip_prefix("refs/heads/").unwrap_or(v).to_owned()),
                "locked" => wt.locked = true,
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
        let (loc, git_dir, worktree_of) = ns.repo_info(path)?;
        Some(Repo {
            root: ns.display(&loc),
            loc,
            git_dir,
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
        let common = match &self.worktree_of {
            Some(main) => {
                let ns = self.ns();
                ns.host(&ns.parse(main)?).join(".git")
            }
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
        let key = (self.distro.clone(), self.root.clone());
        let snapshot = self.config_snapshot();
        if let Some(snap) = &snapshot
            && let Some(e) = guard_cache().iter().find(|e| e.0 == key && &e.1 == snap)
        {
            return Ok(e.2.clone());
        }
        let args = [
            "config",
            "--show-scope",
            "-z",
            "--name-only",
            "--get-regexp",
            r"^(filter|include|includeif)\.",
        ];
        let ran = run_git(self.git(&[], &args), READ_TIMEOUT, SMALL_OUT_MAX)?;
        if ran.over || !(ran.ok || ran.out.is_empty()) {
            return Err(ran.error());
        }
        let guards = parse_filter_guards(&ran.out).ok_or("err.git.filter")?;
        if let Some(snap) = snapshot.filter(|_| !lists_include(&ran.out)) {
            let mut cache = guard_cache();
            cache.retain(|e| e.0 != key);
            if cache.len() >= GUARD_CACHE_MAX {
                cache.remove(0);
            }
            cache.push((key, snap, guards.clone()));
        }
        Ok(guards)
    }

    fn status(&self, guards: &[String]) -> CmdResult<Vec<GitChange>> {
        let args = [
            "status",
            "--porcelain=v2",
            "-z",
            "--untracked-files=all",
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
}

/// Uncommitted changes of the repository holding `path`; None outside a repository.
#[tauri::command]
pub async fn git_change_summary(
    path: String,
    distro: Option<String>,
) -> CmdResult<Option<GitChangeSummary>> {
    blocking(move || {
        let Some(repo) = Repo::find(&path, distro) else {
            return Ok(None);
        };
        let guards = repo.filter_guards()?;
        let list = repo.status(&guards)?;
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
        let (insertions, deletions) = if ran.ok && !ran.over {
            parse_numstat(&ran.out).ok_or("err.git.output")?
        } else {
            (0, 0)
        };
        let untracked = list
            .iter()
            .filter(|c| c.kind == GitChangeKind::Untracked)
            .count();
        Ok(Some(GitChangeSummary {
            files: list.len() - untracked,
            untracked,
            insertions,
            deletions,
            worktree: repo.linked(),
            root: repo.root,
        }))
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
        let mut files = repo.status(&guards)?;
        if let Some(base) = &base {
            let args = [
                "diff",
                "--name-status",
                "-z",
                "--no-renames",
                "--no-ext-diff",
                "--no-textconv",
                "--ignore-submodules=all",
                base.as_str(),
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
enum Side {
    Missing,
    Bytes(Vec<u8>),
    TooLarge,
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
/// components.
#[tauri::command]
pub async fn git_file_diff(
    path: String,
    distro: Option<String>,
    file: String,
    orig: Option<String>,
    base: Option<String>,
) -> CmdResult<GitFileDiff> {
    blocking(move || {
        if base.as_deref().is_some_and(|b| !valid_sha(b)) {
            return Err("err.git.branchName".into());
        }
        let repo = Repo::find(&path, distro).ok_or("err.git.noRepo")?;
        let ns = repo.ns();
        for rel in std::iter::once(&file).chain(&orig) {
            let mut loc = repo.loc.clone();
            if rel.len() > 4096
                || rel.split('/').any(|p| p.is_empty() || p == ".")
                || (ns.windows && rel.contains('\\'))
                || ns.push(&mut loc, rel, false).is_none()
            {
                return Err("err.fs.invalidPath".into());
            }
        }
        // cat-file prints the stored blob: no filter or textconv runs
        let spec = format!(
            "{}:{}",
            base.as_deref().unwrap_or("HEAD"),
            orig.as_deref().unwrap_or(&file)
        );
        let ran = run_git(
            repo.git(&[], &["cat-file", "blob", &spec]),
            READ_TIMEOUT,
            DIFF_SIDE_MAX,
        )?;
        let before = match ran {
            Ran { over: true, .. } => Side::TooLarge,
            Ran { ok: true, out, .. } => Side::Bytes(out),
            _ => Side::Missing,
        };
        let after = read_worktree(ns.host(&repo.loc), &file)?;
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
                // Binary as git decides it: a NUL byte in the first 8000 bytes; or not UTF-8
                Side::Bytes(b) if b.iter().take(8000).any(|&c| c == 0) => diff.binary = true,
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

/// Creates branch `branch` (from `base`, else HEAD) in a new worktree `<parent>/<repo>-worktrees/<branch-slug>`;
/// returns its folder in the caller's namespace.
#[tauri::command]
pub async fn git_worktree_add(
    path: String,
    distro: Option<String>,
    branch: String,
    base: Option<String>,
) -> CmdResult<String> {
    blocking(move || {
        if !valid_branch(&branch) || base.as_deref().is_some_and(|b| !valid_ref(b)) {
            return Err("err.git.branchName".into());
        }
        let repo = Repo::find(&path, distro).ok_or("err.git.noRepo")?;
        let ns = repo.ns();
        let mut dir = repo.loc.clone();
        let name = dir.parts.pop().ok_or("err.git.noParent")?;
        dir.parts.push(format!("{name}-worktrees"));
        // A link (or a file) there could send the checkout anywhere
        let parent_ok = std::fs::symlink_metadata(ns.host(&dir)).map_or(true, |m| m.is_dir());
        dir.parts.push(branch_slug(&branch));
        let target = ns.display(&dir);
        if !parent_ok || std::fs::symlink_metadata(ns.host(&dir)).is_ok() {
            return Err(crate::err!("err.git.worktreeExists", path = target));
        }
        let mut args = vec!["worktree", "add", "-b", &branch, &target];
        args.extend(base.as_deref());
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

/// Read-only in-memory snapshot of a repository's state (HEAD + per-file diff stats + untracked files).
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
}

/// Captures a read-only baseline/current snapshot of the repository holding `path`; None outside a repository.
#[tauri::command]
pub async fn git_snapshot(path: String, distro: Option<String>) -> CmdResult<Option<GitSnapshot>> {
    blocking(move || {
        let Some(repo) = Repo::find(&path, distro) else {
            return Ok(None);
        };
        let guards = repo.filter_guards()?;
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
        let status = repo.status(&guards)?;
        let mut untracked: Vec<String> = status
            .into_iter()
            .filter(|c| c.kind == GitChangeKind::Untracked)
            .map(|c| c.path)
            .collect();
        untracked.truncate(FILES_MAX);
        let mut files = if head.is_some() {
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
        } else {
            Vec::new()
        };
        files.truncate(FILES_MAX);
        Ok(Some(GitSnapshot {
            root: repo.root,
            head,
            files,
            untracked,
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

/// Removes the linked worktree whose root is `path`. Never forced: git refuses one with changes or untracked
/// files, or a locked one; its ignored files are deleted with it. The branch stays.
#[tauri::command]
pub async fn git_worktree_remove(path: String, distro: Option<String>) -> CmdResult<()> {
    blocking(move || {
        let repo = Repo::find(&path, distro).ok_or("err.git.noRepo")?;
        if !repo.linked() || repo.ns().parse(&path).as_ref() != Some(&repo.loc) {
            return Err("err.git.notWorktree".into());
        }
        // Run from the parent repository so git does not hold a CWD handle on the worktree being deleted (required on Windows).
        let run_dir = repo.worktree_of.as_deref().unwrap_or(&repo.root);
        let args = ["worktree", "remove", repo.root.as_str()];
        let ran = run_git(
            repo.git_in(run_dir, &repo.filter_guards()?, &args),
            WRITE_TIMEOUT,
            SMALL_OUT_MAX,
        )?;
        if ran.ok { Ok(()) } else { Err(ran.error()) }
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsStr;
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
            serde_json::json!({"root": "/r", "branch": "main", "sha": null, "ahead": null, "behind": null, "worktreeOf": null})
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
            .map(|(k, v)| (k.to_str().unwrap(), v.and_then(OsStr::to_str).unwrap()))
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
            "--exec",
            "/usr/bin/env",
            "GIT_OPTIONAL_LOCKS=0",
            "GIT_TERMINAL_PROMPT=0",
            "LC_ALL=C",
            "GIT_ALLOW_PROTOCOL=none",
            "GIT_NO_LAZY_FETCH=1",
            "git",
            "-C",
            "/home/deploy/app",
        ];
        want.extend(tail);
        assert_eq!(argv(&cmd), want);
    }

    #[test]
    fn count_cache_ttl() {
        let key = |root: &str| (None, root.to_string(), "main".to_string());
        let t0 = Instant::now();
        let mut cache = CountCache(Vec::new());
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
        assert_eq!(cache.0.len(), 1, "expired entries are dropped");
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
        assert_eq!(cache.0.len(), COUNT_CACHE_MAX);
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
        let head = git_head(s(&work), None).await.unwrap().unwrap();
        assert_eq!(
            (head.root, head.ahead, head.behind),
            (s(&work), Some(1), Some(2))
        );
        let head = git_head(s(&other), None).await.unwrap().unwrap();
        assert_eq!((head.ahead, head.behind), (Some(0), Some(0)));

        // No upstream, and a detached HEAD: unknown.
        assert!(git(&work, &["checkout", "-q", "local-only"]));
        let head = git_head(s(&work), None).await.unwrap().unwrap();
        assert_eq!(
            (head.branch.as_deref(), head.ahead, head.behind),
            (Some("local-only"), None, None)
        );
        assert!(git(&other, &["checkout", "-q", "--detach"]));
        let head = git_head(s(&other), None).await.unwrap().unwrap();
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
            git_head("/home".into(), Some("NoSuchDistro".into())).await,
            Ok(None)
        );
        assert_eq!(git_head(r"\\host\share".into(), None).await, Ok(None));
        assert_eq!(git_head("//host/share".into(), None).await, Ok(None));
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
    fn status_parsing() {
        let out = b"1 .M N... 100644 100644 100644 aaa aaa a file.txt\0\
1 A. N... 000000 100644 100644 000 bbb new.txt\0\
1 .D N... 100644 100644 000000 ccc ccc gone.txt\0\
2 R. N... 100644 100644 100644 ddd ddd R100 to name\0from name\0\
u UU N... 100644 100644 100644 100644 e1 e2 e3 both.txt\0\
? dir/new file\0! ignored\0";
        let c = |path: &str, orig: Option<&str>, kind| GitChange {
            path: path.into(),
            orig: orig.map(String::from),
            kind,
        };
        assert_eq!(
            parse_status(out),
            Some(vec![
                c("a file.txt", None, GitChangeKind::Modified),
                c("new.txt", None, GitChangeKind::Added),
                c("gone.txt", None, GitChangeKind::Deleted),
                c("to name", Some("from name"), GitChangeKind::Renamed),
                c("both.txt", None, GitChangeKind::Conflict),
                c("dir/new file", None, GitChangeKind::Untracked),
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
worktree /r-worktrees/x y\0HEAD 89abcdef0123456789abcdef0123456789abcdef\0detached\0locked why\0\0";
        assert_eq!(
            parse_worktrees(out),
            Some(vec![
                GitWorktree {
                    path: "/r".into(),
                    branch: Some("main".into()),
                    sha: Some("0123456".into()),
                    locked: false,
                },
                GitWorktree {
                    path: "/r-worktrees/x y".into(),
                    branch: None,
                    sha: Some("89abcde".into()),
                    locked: true,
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
        })
        .unwrap();
        crate::types::api_ts::assert_matches("GitChangeSummary", &v);
        let change = GitChange {
            path: "a".into(),
            orig: None,
            kind: GitChangeKind::Untracked,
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
        let summary = |p: &Path| git_change_summary(s(p), None);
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
            git_change_summary(r"\\host\share".into(), None).await,
            Ok(None)
        );
        assert_eq!(
            git_change_summary("/home".into(), Some("NoSuchDistro".into())).await,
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
            git_file_diff(s(&repo), None, file.into(), orig.map(String::from), None)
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
            git_worktree_add(s(&repo), None, branch.into(), base.map(String::from))
        };
        let wt = add("feat/x", Some("main")).await.unwrap();
        assert_eq!(wt, s(&tmp.join("repo-worktrees").join("feat-x")));
        assert!(Path::new(&wt).join("a.txt").is_file());
        // Its own project: another root, its own branch
        let head = git_head(wt.clone(), None).await.unwrap().unwrap();
        assert_eq!(
            (head.root.as_str(), head.branch.as_deref()),
            (wt.as_str(), Some("feat/x"))
        );
        let list = git_worktrees(s(&repo), None).await.unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].branch.as_deref(), Some("main"));
        assert_eq!(list[1].branch.as_deref(), Some("feat/x"));
        assert!(list[1].path.ends_with("repo-worktrees/feat-x"));
        let linked = git_change_summary(wt.clone(), None).await.unwrap().unwrap();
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
            let r = git_worktree_add(s(&other), None, "x".into(), None).await;
            assert!(r.is_err_and(|e| e.starts_with("err.git.worktreeExists")));
        }

        // Only a linked worktree, by its root
        let not_wt = Err("err.git.notWorktree".into());
        assert_eq!(git_worktree_remove(s(&repo), None).await, not_wt);
        assert_eq!(git_worktree_remove(format!("{wt}/sub"), None).await, not_wt);
        // Untracked files: git refuses (never --force)
        write(&Path::new(&wt).join("u.txt"), "u\n");
        let e = git_worktree_remove(wt.clone(), None).await.unwrap_err();
        assert!(e.starts_with("err.git.failed|"), "{e}");
        assert!(Path::new(&wt).join("u.txt").exists());
        fs::remove_file(Path::new(&wt).join("u.txt")).unwrap();
        git_worktree_remove(wt.clone(), None).await.unwrap();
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
        ] {
            assert!(git(&repo, &["config", k, &v]));
        }
        write(&repo.join("a.txt"), "one\ntwo\n");

        let sum = git_change_summary(s(&repo), None).await.unwrap().unwrap();
        assert_eq!((sum.files, sum.insertions), (1, 1));
        let snap = git_snapshot(s(&repo), None).await.unwrap().unwrap();
        assert_eq!(snap.files.len(), 1);
        if let Some(head) = snap.head {
            let diff_stat = git_diff_stat(s(&repo), None, head).await.unwrap().unwrap();
            assert_eq!(diff_stat.len(), 1);
        }
        git_changed_files(s(&repo), None, None).await.unwrap();
        let d = git_file_diff(s(&repo), None, "a.txt".into(), None, None)
            .await
            .unwrap();
        assert_eq!(d.after.as_deref(), Some("one\ntwo\n"));
        git_worktrees(s(&repo), None).await.unwrap();
        let wt = git_worktree_add(s(&repo), None, "x".into(), None)
            .await
            .unwrap();
        git_worktree_remove(wt, None).await.unwrap();
        let ran: Vec<_> = fs::read_dir(tmp)
            .unwrap()
            .filter_map(|e| e.ok()?.file_name().into_string().ok())
            .filter(|n| n.starts_with("pwned"))
            .collect();
        assert_eq!(ran, Vec::<String>::new(), "a repo-configured command ran");
        // The same diff without the guards does run them (the setup is live)
        git(&repo, &["diff", "HEAD"]);
        assert!(marker("clean").exists() || marker("script").exists());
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

        git_change_summary(s(&plain), None).await.unwrap().unwrap();
        assert!(cached(&s(&plain)));
        git_change_summary(s(&inc), None).await.unwrap().unwrap();
        assert!(!cached(&s(&inc)), "an include is not cached");

        // A filter added to the repository's config afterwards is still guarded
        let config = fs::read_to_string(plain.join(".git/config")).unwrap();
        write(&plain.join(".git/config"), &(config + &evil("plain")));
        let sum = git_change_summary(s(&plain), None).await.unwrap().unwrap();
        assert_eq!(sum.files, 1);
        assert!(!marker("plain").exists(), "a stale guard let a filter run");
        // So is one added to an included file, the repository's own config unchanged
        write(&inc.join(".git/evil.inc"), &evil("inc"));
        git_change_summary(s(&inc), None).await.unwrap().unwrap();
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
        )
        .await
        .unwrap();
        assert_eq!(d.before.as_deref(), Some("one\ntwo\n"));
        assert_eq!(d.after.as_deref(), Some("one\ntwo\nthree\n"));
        for bad in ["--exec=evil", "HEAD~1"] {
            assert!(
                git_changed_files(s(&repo), None, Some(bad.into()))
                    .await
                    .is_err()
            );
            assert!(
                git_file_diff(s(&repo), None, "a.txt".into(), None, Some(bad.into()))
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
}
