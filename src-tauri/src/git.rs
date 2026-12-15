//! Git HEAD of a local folder (project grouping), read straight from `.git`: never runs git or wsl.exe.
//!
//! The folder comes from terminal output (OSC 7), so it is untrusted: only plain absolute local paths are
//! read. A UNC path is never taken from the caller (opening `\\host\share` leaks NTLM credentials);
//! the only UNC paths touched are `\\wsl.localhost\<detected distro>\…` built here.
use std::path::PathBuf;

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
    GitHead { root, branch, sha }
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
        if let Some(d) = &distro
            && !crate::local::is_wsl_distro(d)
        {
            return None;
        }
        Ns {
            distro: distro.as_deref(),
            windows: cfg!(windows),
        }
        .head(&path)
    })
    .await
    .map_err(|e| e.to_string())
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
            serde_json::json!({"root": "/r", "branch": "main", "sha": null})
        );
        crate::types::api_ts::assert_matches("GitHead", &v);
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
