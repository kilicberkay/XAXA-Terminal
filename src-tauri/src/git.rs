//! Git HEAD of a local folder (project grouping), read straight from `.git`; only the ahead/behind counts
//! run git (`git -C <root> rev-list`, or `wsl.exe -d <distro> --exec … git` inside WSL, never through 9P).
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

use crate::types::CmdResult;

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

    /// `gitdir: <path>` of a worktree or submodule `.git` file; relative to the folder holding it.
    fn gitdir(&self, base: &Loc, file: &str) -> Option<Loc> {
        let target = file.strip_prefix("gitdir:")?.trim();
        if target.starts_with(['/', '\\']) || target.contains(':') {
            return self.parse(target);
        }
        let mut loc = base.clone();
        self.push(&mut loc, target, true)?;
        Some(loc)
    }

    fn head(&self, path: &str) -> Option<GitHead> {
        let mut loc = self.parse(path)?;
        for _ in 0..MAX_DEPTH {
            let dot_git = self.host(&loc).join(".git");
            if let Ok(meta) = std::fs::metadata(&dot_git) {
                let git_dir = if meta.is_dir() {
                    dot_git
                } else {
                    self.host(&self.gitdir(&loc, &read_small(&dot_git)?)?)
                };
                return Some(parse_head(
                    self.display(&loc),
                    &read_small(&git_dir.join("HEAD"))?,
                ));
            }
            loc.parts.pop()?;
        }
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
    cmd.arg("-C").arg(root).args(COUNT_ARGS);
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
        let want = |branch: Option<&str>, sha: Option<&str>, root: &Path| {
            Some(GitHead {
                root: s(root),
                branch: branch.map(String::from),
                sha: sha.map(String::from),
                ahead: None,
                behind: None,
            })
        };
        assert_eq!(HOST.head(&s(&repo)), want(Some("main"), None, &repo));
        // From a nested folder, and from one that does not exist yet.
        assert_eq!(
            HOST.head(&s(&repo.join("src/deep"))),
            want(Some("main"), None, &repo)
        );
        assert_eq!(
            HOST.head(&s(&repo.join("gone/x"))),
            want(Some("main"), None, &repo)
        );

        // Worktree: a .git file with a relative gitdir and a detached HEAD.
        let wt = tmp.join("wt");
        write(&wt.join(".git"), "gitdir: ../repo/.git/worktrees/wt\n");
        write(
            &repo.join(".git/worktrees/wt/HEAD"),
            "89abcdef0123456789abcdef0123456789abcdef\n",
        );
        assert_eq!(
            HOST.head(&s(&wt.join("a"))),
            want(None, Some("89abcde"), &wt)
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
            serde_json::json!({"root": "/r", "branch": "main", "sha": null, "ahead": null, "behind": null})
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
        assert_eq!(cache.get(&key("/c"), t0 + Duration::from_millis(1500)), None);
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
}
