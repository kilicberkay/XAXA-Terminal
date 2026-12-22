//! Real-repo git torture tests: unborn repos, detached HEAD, conflicts, active
//! rebase/cherry-pick/revert, nested linked worktrees, adversarial filenames,
//! `.git` traversal, symlink escapes, binary files, and concurrent storms.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use tokio::task::JoinSet;

use crate::git::{
    GitChangeKind, git_branches, git_change_summary, git_changed_files, git_checkout, git_commit,
    git_diff_stat, git_discard, git_file_diff, git_head, git_snapshot, git_stage, git_sync,
    git_unstage, git_worktree_add, git_worktree_remove, git_worktrees, host_path,
};

const EMPTY_TREE_SHA: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/// Runs git with deterministic identity and disabled GPG signing so tests pass on any CI OS.
fn git_raw(dir: &Path, args: &[&str]) -> std::process::Output {
    Command::new("git")
        .args([
            "-c",
            "user.name=TortureBot",
            "-c",
            "user.email=torture@example.com",
            "-c",
            "commit.gpgsign=false",
            "-c",
            "core.autocrlf=false",
        ])
        .arg("-C")
        .arg(dir)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .expect("spawn git")
}

fn git_ok(dir: &Path, args: &[&str]) -> bool {
    git_raw(dir, args).status.success()
}

fn git_available(dir: &Path) -> bool {
    Command::new("git")
        .arg("-C")
        .arg(dir)
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

/// Initializes a real temporary repository with repo-local user.name, user.email, and
/// commit.gpgsign=false so `git_commit` (which does not pass `-c` identity flags) works
/// identically on Linux, macOS, and Windows CI environments.
fn init_repo(parent: &Path, name: &str, branch: &str) -> PathBuf {
    let repo = parent.join(name);
    assert!(
        git_ok(parent, &["init", "-q", "-b", branch, name]),
        "git init {name}"
    );
    for (k, v) in [
        ("user.name", "TortureBot"),
        ("user.email", "torture@example.com"),
        ("commit.gpgsign", "false"),
        ("core.autocrlf", "false"),
        ("merge.conflictstyle", "merge"),
    ] {
        assert!(git_ok(&repo, &["config", k, v]), "git config {k}={v}");
    }
    repo
}

fn write_text(path: &Path, content: &str) {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(path, content).unwrap();
}

fn write_bytes(path: &Path, content: &[u8]) {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(path, content).unwrap();
}

fn pstr(path: &Path) -> String {
    path.display().to_string()
}

fn same_path(a: &str, b: &Path) -> bool {
    match (fs::canonicalize(a), fs::canonicalize(b)) {
        (Ok(ca), Ok(cb)) => ca == cb,
        _ => Path::new(a) == b,
    }
}

#[tokio::test]
async fn unborn_repo_full_lifecycle_torture() {
    let tmp = tempfile::tempdir().unwrap();
    if !git_available(tmp.path()) {
        eprintln!("git not available: skipped");
        return;
    }
    let repo = init_repo(tmp.path(), "unborn", "main");
    let root = pstr(&repo);

    // Unborn repository: branch exists in HEAD ref, no commit SHA yet
    let head = git_head(root.clone(), None, None).await.unwrap().unwrap();
    assert!(same_path(&head.root, &repo));
    assert_eq!(head.branch.as_deref(), Some("main"));
    assert_eq!(head.sha, None);
    assert_eq!(head.ahead, None);
    assert_eq!(head.behind, None);
    assert_eq!(head.worktree_of, None);
    assert_eq!(head.state, None);

    let snap0 = git_snapshot(root.clone(), None).await.unwrap().unwrap();
    assert_eq!(snap0.head, None);
    assert!(snap0.files.is_empty());
    assert!(snap0.untracked.is_empty());
    assert!(snap0.fingerprints.is_empty());

    // Create staged text file, staged binary file, and untracked file
    write_text(&repo.join("staged.txt"), "alpha\nbeta\n");
    write_bytes(&repo.join("blob.bin"), &[0x00, 0x01, 0x02, 0xff]);
    write_text(&repo.join("notes.txt"), "untracked note\n");

    git_stage(
        root.clone(),
        None,
        vec!["staged.txt".into(), "blob.bin".into()],
    )
    .await
    .unwrap();

    // Summary: 2 staged tracked files, 1 untracked, 0/0 line counts before first commit
    let sum = git_change_summary(root.clone(), None, None)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        (
            sum.files,
            sum.untracked,
            sum.insertions,
            sum.deletions,
            sum.conflicts,
            sum.worktree
        ),
        (2, 1, 0, 0, 0, false)
    );

    let changed = git_changed_files(root.clone(), None, None).await.unwrap();
    let by_path: std::collections::HashMap<_, _> = changed
        .files
        .iter()
        .map(|f| (f.path.as_str(), (f.kind, f.staged, f.unstaged)))
        .collect();
    assert_eq!(
        by_path.get("staged.txt"),
        Some(&(GitChangeKind::Added, true, false))
    );
    assert_eq!(
        by_path.get("blob.bin"),
        Some(&(GitChangeKind::Added, true, false))
    );
    assert_eq!(
        by_path.get("notes.txt"),
        Some(&(GitChangeKind::Untracked, false, true))
    );

    // Snapshot lists unborn staged files + untracked files + fingerprints
    let snap1 = git_snapshot(root.clone(), None).await.unwrap().unwrap();
    assert_eq!(snap1.head, None);
    assert_eq!(snap1.untracked, vec!["notes.txt".to_string()]);
    assert!(snap1.files.iter().any(|f| f.path == "staged.txt"));
    assert!(snap1.files.iter().any(|f| f.path == "blob.bin"));
    let fp_before = snap1.fingerprints.get("staged.txt").unwrap().clone();
    assert!(snap1.fingerprints.contains_key("blob.bin"));
    assert!(snap1.fingerprints.contains_key("notes.txt"));

    // Modify staged file in working tree (AM state) and verify staged vs unstaged diffs + fingerprint change
    write_text(&repo.join("staged.txt"), "alpha\nbeta\ngamma\n");
    let snap2 = git_snapshot(root.clone(), None).await.unwrap().unwrap();
    assert_ne!(snap2.fingerprints.get("staged.txt"), Some(&fp_before));

    let diff_staged = git_file_diff(
        root.clone(),
        None,
        "staged.txt".into(),
        None,
        None,
        Some(true),
    )
    .await
    .unwrap();
    assert_eq!(diff_staged.before, None);
    assert_eq!(diff_staged.after.as_deref(), Some("alpha\nbeta\n"));

    let diff_unstaged = git_file_diff(
        root.clone(),
        None,
        "staged.txt".into(),
        None,
        None,
        Some(false),
    )
    .await
    .unwrap();
    assert_eq!(diff_unstaged.before.as_deref(), Some("alpha\nbeta\n"));
    assert_eq!(diff_unstaged.after.as_deref(), Some("alpha\nbeta\ngamma\n"));

    let diff_bin = git_file_diff(root.clone(), None, "blob.bin".into(), None, None, None)
        .await
        .unwrap();
    assert!(diff_bin.binary);
    assert_eq!((diff_bin.before, diff_bin.after), (None, None));

    // Unstage on unborn repo (exercises `git rm --cached` fallback path)
    git_unstage(root.clone(), None, vec!["blob.bin".into()])
        .await
        .unwrap();
    let after_unstage = git_changed_files(root.clone(), None, None).await.unwrap();
    assert!(
        after_unstage
            .files
            .iter()
            .any(|f| f.path == "blob.bin" && f.kind == GitChangeKind::Untracked && !f.staged)
    );

    // Discard untracked file + discard newly staged (Added) file on unborn repo
    git_discard(root.clone(), None, "notes.txt".into(), true, None)
        .await
        .unwrap();
    assert!(!repo.join("notes.txt").exists());
    git_discard(root.clone(), None, "staged.txt".into(), false, None)
        .await
        .unwrap();
    assert!(!repo.join("staged.txt").exists());
    git_discard(root.clone(), None, "blob.bin".into(), true, None)
        .await
        .unwrap();
    assert!(!repo.join("blob.bin").exists());

    // First commit on unborn repo -> HEAD materializes -> diff against EMPTY_TREE_SHA works
    write_text(&repo.join("first.txt"), "one\ntwo\nthree\n");
    git_stage(root.clone(), None, vec!["first.txt".into()])
        .await
        .unwrap();
    git_commit(root.clone(), None, "initial commit".into())
        .await
        .unwrap();

    let snap_committed = git_snapshot(root.clone(), None).await.unwrap().unwrap();
    let head_sha = snap_committed.head.expect("HEAD sha after first commit");
    assert_eq!(head_sha.len(), 40);
    assert!(snap_committed.files.is_empty());

    let diff_stat = git_diff_stat(root.clone(), None, EMPTY_TREE_SHA.into())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(diff_stat.len(), 1);
    assert_eq!(diff_stat[0].path, "first.txt");
    assert_eq!((diff_stat[0].insertions, diff_stat[0].deletions), (3, 0));

    let vs_empty = git_changed_files(root, None, Some(EMPTY_TREE_SHA.into()))
        .await
        .unwrap();
    assert_eq!(vs_empty.files.len(), 1);
    assert_eq!(vs_empty.files[0].path, "first.txt");
    assert_eq!(vs_empty.files[0].kind, GitChangeKind::Added);
    assert_eq!(vs_empty.files[0].insertions, Some(3));
}

#[tokio::test]
async fn detached_head_and_real_merge_conflict_torture() {
    let tmp = tempfile::tempdir().unwrap();
    if !git_available(tmp.path()) {
        eprintln!("git not available: skipped");
        return;
    }
    let repo = init_repo(tmp.path(), "conflict-repo", "main");
    let root = pstr(&repo);

    write_text(&repo.join("shared.txt"), "base-line\ncommon\n");
    write_text(&repo.join("second.txt"), "base-second\n");
    write_text(&repo.join("clean.txt"), "untouched\n");
    assert!(git_ok(&repo, &["add", "."]));
    assert!(git_ok(&repo, &["commit", "-q", "-m", "base"]));

    // 1. Detached HEAD checks
    assert!(git_ok(&repo, &["checkout", "-q", "--detach", "HEAD"]));
    let detached = git_head(root.clone(), None, None).await.unwrap().unwrap();
    assert_eq!(detached.branch, None);
    assert_eq!(detached.sha.as_deref().map(str::len), Some(7));
    assert_eq!(detached.ahead, None);
    assert_eq!(detached.behind, None);
    assert_eq!(detached.state, None);

    let snap_det = git_snapshot(root.clone(), None).await.unwrap().unwrap();
    assert!(
        snap_det
            .head
            .as_deref()
            .is_some_and(|h| h.starts_with(detached.sha.as_deref().unwrap()))
    );

    // 2. Re-attach to main and create a real two-file merge conflict
    assert!(git_ok(&repo, &["checkout", "-q", "main"]));
    assert!(git_ok(&repo, &["checkout", "-q", "-b", "feat/diverge"]));
    write_text(&repo.join("shared.txt"), "feat-line\ncommon\n");
    write_text(&repo.join("second.txt"), "feat-second\n");
    assert!(git_ok(&repo, &["add", "."]));
    assert!(git_ok(&repo, &["commit", "-q", "-m", "feat edits"]));

    assert!(git_ok(&repo, &["checkout", "-q", "main"]));
    write_text(&repo.join("shared.txt"), "main-line\ncommon\n");
    write_text(&repo.join("second.txt"), "main-second\n");
    assert!(git_ok(&repo, &["add", "."]));
    assert!(git_ok(&repo, &["commit", "-q", "-m", "main edits"]));

    // Trigger real merge conflict (must exit non-zero)
    let merge_out = git_raw(&repo, &["merge", "--no-edit", "feat/diverge"]);
    assert!(
        !merge_out.status.success(),
        "expected merge conflict, got success"
    );

    let head = git_head(root.clone(), None, None).await.unwrap().unwrap();
    assert_eq!(head.branch.as_deref(), Some("main"));
    assert_eq!(head.state.as_deref(), Some("merging"));

    let sum = git_change_summary(root.clone(), None, None)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(sum.conflicts, 2);
    assert!(sum.files >= 2);
    assert_eq!(sum.untracked, 0);

    let changed = git_changed_files(root.clone(), None, None).await.unwrap();
    let conflict_paths: HashSet<_> = changed
        .files
        .iter()
        .filter(|f| f.kind == GitChangeKind::Conflict && !f.staged && f.unstaged)
        .map(|f| f.path.as_str())
        .collect();
    assert_eq!(conflict_paths, HashSet::from(["shared.txt", "second.txt"]));

    // Working-tree diff of a conflicted file surfaces the conflict markers cleanly
    let diff = git_file_diff(root.clone(), None, "shared.txt".into(), None, None, None)
        .await
        .unwrap();
    assert_eq!(diff.before.as_deref(), Some("main-line\ncommon\n"));
    let after = diff.after.expect("conflicted working tree text");
    assert!(after.contains("<<<<<<<"), "missing conflict start: {after}");
    assert!(after.contains("======="), "missing conflict sep: {after}");
    assert!(after.contains(">>>>>>>"), "missing conflict end: {after}");

    // Abort merge -> repo returns to clean normal state
    assert!(git_ok(&repo, &["merge", "--abort"]));
    let post = git_head(root.clone(), None, None).await.unwrap().unwrap();
    assert_eq!(post.state, None);
    let post_sum = git_change_summary(root, None, None).await.unwrap().unwrap();
    assert_eq!((post_sum.files, post_sum.conflicts), (0, 0));
}

#[tokio::test]
async fn real_rebase_cherry_pick_and_revert_state_torture() {
    let tmp = tempfile::tempdir().unwrap();
    if !git_available(tmp.path()) {
        eprintln!("git not available: skipped");
        return;
    }
    let repo = init_repo(tmp.path(), "state-ops", "main");
    let root = pstr(&repo);

    // Base commit
    write_text(&repo.join("doc.txt"), "v1\n");
    assert!(git_ok(&repo, &["add", "."]));
    assert!(git_ok(&repo, &["commit", "-q", "-m", "v1"]));

    // Diverging topic branch
    assert!(git_ok(&repo, &["checkout", "-q", "-b", "topic"]));
    write_text(&repo.join("doc.txt"), "topic-v2\n");
    assert!(git_ok(&repo, &["add", "."]));
    assert!(git_ok(&repo, &["commit", "-q", "-m", "topic v2"]));

    // Conflicting main commits (v2 then v3 so reverting v2 also conflicts)
    assert!(git_ok(&repo, &["checkout", "-q", "main"]));
    write_text(&repo.join("doc.txt"), "main-v2\n");
    assert!(git_ok(&repo, &["add", "."]));
    assert!(git_ok(&repo, &["commit", "-q", "-m", "main v2"]));
    write_text(&repo.join("doc.txt"), "main-v3\n");
    assert!(git_ok(&repo, &["add", "."]));
    assert!(git_ok(&repo, &["commit", "-q", "-m", "main v3"]));

    // 1. Real rebase conflict (`rebase-merge`)
    assert!(git_ok(&repo, &["checkout", "-q", "topic"]));
    assert!(!git_ok(&repo, &["rebase", "main"]));
    let rebase_head = git_head(root.clone(), None, None).await.unwrap().unwrap();
    assert_eq!(rebase_head.state.as_deref(), Some("rebasing"));
    assert_eq!(rebase_head.branch, None);
    assert!(rebase_head.sha.is_some());
    let rebase_sum = git_change_summary(root.clone(), None, None)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(rebase_sum.conflicts, 1);
    assert!(git_ok(&repo, &["rebase", "--abort"]));
    let after_rebase = git_head(root.clone(), None, None).await.unwrap().unwrap();
    assert_eq!(after_rebase.state, None);
    assert_eq!(after_rebase.branch.as_deref(), Some("topic"));

    // 1b. Real rebase --apply conflict (`rebase-apply`)
    if !git_ok(&repo, &["rebase", "--apply", "main"]) {
        let apply_head = git_head(root.clone(), None, None).await.unwrap().unwrap();
        assert_eq!(apply_head.state.as_deref(), Some("rebasing"));
        assert!(git_ok(&repo, &["rebase", "--abort"]));
    }

    // 2. Real cherry-pick conflict (`CHERRY_PICK_HEAD`)
    assert!(git_ok(&repo, &["checkout", "-q", "main"]));
    assert!(!git_ok(&repo, &["cherry-pick", "topic"]));
    let cp_head = git_head(root.clone(), None, None).await.unwrap().unwrap();
    assert_eq!(cp_head.state.as_deref(), Some("cherry-picking"));
    assert_eq!(cp_head.branch.as_deref(), Some("main"));
    let cp_sum = git_change_summary(root.clone(), None, None)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(cp_sum.conflicts, 1);
    assert!(git_ok(&repo, &["cherry-pick", "--abort"]));
    assert_eq!(
        git_head(root.clone(), None, None)
            .await
            .unwrap()
            .unwrap()
            .state,
        None
    );

    // 3. Real revert conflict (`REVERT_HEAD`)
    assert!(!git_ok(&repo, &["revert", "--no-edit", "HEAD~1"]));
    let rev_head = git_head(root.clone(), None, None).await.unwrap().unwrap();
    assert_eq!(rev_head.state.as_deref(), Some("reverting"));
    assert_eq!(rev_head.branch.as_deref(), Some("main"));
    let rev_sum = git_change_summary(root.clone(), None, None)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(rev_sum.conflicts, 1);
    assert!(git_ok(&repo, &["revert", "--abort"]));
    assert_eq!(
        git_head(root, None, None).await.unwrap().unwrap().state,
        None
    );
}

#[tokio::test]
async fn nested_linked_worktree_branch_attach_and_removal_torture() {
    let tmp = tempfile::tempdir().unwrap();
    if !git_available(tmp.path()) {
        eprintln!("git not available: skipped");
        return;
    }
    let repo = init_repo(tmp.path(), "alpha", "main");
    let root = pstr(&repo);

    write_text(&repo.join("src/deep/app.rs"), "fn main() {}\n");
    assert!(git_ok(&repo, &["add", "."]));
    assert!(git_ok(&repo, &["commit", "-q", "-m", "init"]));
    assert!(git_ok(&repo, &["branch", "feat/existing"]));

    // Create wt1 from main repo
    let wt1 = git_worktree_add(
        root.clone(),
        None,
        "wt/one".into(),
        Some("HEAD".into()),
        None,
    )
    .await
    .unwrap();
    let expected_wt1 = tmp.path().join("alpha-worktrees").join("wt-one");
    assert!(same_path(&wt1, &expected_wt1));

    // Reading git_head from a deep subdir inside wt1 resolves wt1 root and main worktree_of
    let wt1_deep = Path::new(&wt1).join("src").join("deep");
    let wt1_head = git_head(pstr(&wt1_deep), None, None)
        .await
        .unwrap()
        .unwrap();
    assert!(same_path(&wt1_head.root, Path::new(&wt1)));
    assert_eq!(wt1_head.branch.as_deref(), Some("wt/one"));
    assert!(same_path(wt1_head.worktree_of.as_deref().unwrap(), &repo));

    // Create wt2 from INSIDE wt1's subdirectory -> must anchor to main repo's sibling `-worktrees`, NOT nest!
    let wt2 = git_worktree_add(
        pstr(&wt1_deep),
        None,
        "wt/two".into(),
        Some("HEAD~0".into()),
        None,
    )
    .await
    .unwrap();
    let expected_wt2 = tmp.path().join("alpha-worktrees").join("wt-two");
    assert!(same_path(&wt2, &expected_wt2));
    assert!(!wt2.contains("wt-one-worktrees"));

    let wt2_head = git_head(wt2.clone(), None, None).await.unwrap().unwrap();
    assert_eq!(wt2_head.branch.as_deref(), Some("wt/two"));
    assert!(same_path(wt2_head.worktree_of.as_deref().unwrap(), &repo));

    // Worktree list from inside wt2 lists all 3 worktrees
    let list = git_worktrees(wt2.clone(), None).await.unwrap();
    assert_eq!(list.len(), 3);

    // Commit inside wt2 so wt/two has unmerged work, then leave an untracked file
    write_text(&Path::new(&wt2).join("wt2_only.txt"), "worktree commit\n");
    git_stage(wt2.clone(), None, vec!["wt2_only.txt".into()])
        .await
        .unwrap();
    git_commit(wt2.clone(), None, "commit in wt2".into())
        .await
        .unwrap();
    write_text(&Path::new(&wt2).join("dirty.tmp"), "untracked\n");

    let wt2_sum = git_change_summary(wt2.clone(), None, None)
        .await
        .unwrap()
        .unwrap();
    assert!(wt2_sum.worktree);
    assert_eq!((wt2_sum.files, wt2_sum.untracked), (0, 1));

    // Non-forced removal of dirty worktree MUST fail and preserve worktree + branch
    let err = git_worktree_remove(wt2.clone(), None, Some(false), Some(true))
        .await
        .unwrap_err();
    assert!(err.starts_with("err.git.failed|"), "unexpected err: {err}");
    assert!(Path::new(&wt2).is_dir());
    assert!(git_ok(&repo, &["rev-parse", "--verify", "-q", "wt/two"]));

    // Forced removal with delete_branch=true removes both dirty worktree AND unmerged branch (-D)
    git_worktree_remove(wt2.clone(), None, Some(true), Some(true))
        .await
        .unwrap();
    assert!(!Path::new(&wt2).exists());
    assert!(!git_ok(&repo, &["rev-parse", "--verify", "-q", "wt/two"]));

    // Attach existing branch from inside linked worktree wt1
    let wt_existing = git_worktree_add(wt1.clone(), None, "feat/existing".into(), None, Some(true))
        .await
        .unwrap();
    let expected_ex = tmp.path().join("alpha-worktrees").join("feat-existing");
    assert!(same_path(&wt_existing, &expected_ex));
    let ex_head = git_head(wt_existing.clone(), None, None)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(ex_head.branch.as_deref(), Some("feat/existing"));

    // Duplicate attach refused
    assert!(
        git_worktree_add(root.clone(), None, "feat/existing".into(), None, Some(true))
            .await
            .is_err()
    );

    // Removing main repo or a subdirectory of a worktree is always refused
    assert_eq!(
        git_worktree_remove(root.clone(), None, Some(true), Some(false)).await,
        Err("err.git.notWorktree".into())
    );
    assert_eq!(
        git_worktree_remove(pstr(&wt1_deep), None, Some(true), Some(false)).await,
        Err("err.git.notWorktree".into())
    );

    // Clean removal keeping branch vs deleting merged branch
    git_worktree_remove(wt_existing.clone(), None, Some(false), Some(false))
        .await
        .unwrap();
    assert!(!Path::new(&wt_existing).exists());
    let branches = git_branches(root.clone(), None).await.unwrap();
    assert!(branches.iter().any(|b| b.name == "feat/existing"));

    git_worktree_remove(wt1.clone(), None, Some(false), Some(true))
        .await
        .unwrap();
    assert!(!Path::new(&wt1).exists());
    let branches_after = git_branches(root, None).await.unwrap();
    assert!(!branches_after.iter().any(|b| b.name == "wt/one"));
}

#[tokio::test]
async fn adversarial_filenames_dotgit_symlinks_and_binary_torture() {
    let tmp = tempfile::tempdir().unwrap();
    if !git_available(tmp.path()) {
        eprintln!("git not available: skipped");
        return;
    }
    let repo = init_repo(tmp.path(), "adversarial", "main");
    let root = pstr(&repo);

    write_text(&repo.join("base.txt"), "base\n");
    assert!(git_ok(&repo, &["add", "."]));
    assert!(git_ok(&repo, &["commit", "-q", "-m", "base"]));

    // 1. Adversarial filenames: spaces, single quotes, unicode/emoji, leading-dash flags
    #[allow(unused_mut)]
    let mut tricky: Vec<&str> = vec![
        "dir with spaces/file 'quoted' (1).txt",
        "ünïcödé/日本語 🚀.txt",
        "-f",
        "--exec=touch_pwned",
        "--all",
        "sub/--cached",
    ];
    #[cfg(unix)]
    tricky.extend(["quote\"file.txt", "star*glob?.txt"]);

    for (i, rel) in tricky.iter().enumerate() {
        write_text(&repo.join(rel), &format!("v1-{i}\n"));
    }

    // Stage all tricky files (must not treat `--exec=...`, `-f`, `--all`, or `*`/`?` as flags/globs)
    git_stage(
        root.clone(),
        None,
        tricky.iter().map(|s| (*s).to_string()).collect(),
    )
    .await
    .unwrap();

    let listed = git_changed_files(root.clone(), None, None).await.unwrap();
    let listed_paths: HashSet<_> = listed.files.iter().map(|f| f.path.as_str()).collect();
    for rel in &tricky {
        assert!(listed_paths.contains(rel), "missing tricky path: {rel}");
    }

    // Unstage leading-dash files safely, then re-stage and commit
    git_unstage(
        root.clone(),
        None,
        vec!["-f".into(), "--exec=touch_pwned".into()],
    )
    .await
    .unwrap();
    let after_unstage = git_changed_files(root.clone(), None, None).await.unwrap();
    assert!(
        after_unstage
            .files
            .iter()
            .any(|f| f.path == "-f" && f.kind == GitChangeKind::Untracked)
    );
    assert!(
        after_unstage
            .files
            .iter()
            .any(|f| f.path == "--exec=touch_pwned" && f.kind == GitChangeKind::Untracked)
    );

    git_stage(
        root.clone(),
        None,
        vec!["-f".into(), "--exec=touch_pwned".into()],
    )
    .await
    .unwrap();
    git_commit(root.clone(), None, "add adversarial filenames".into())
        .await
        .unwrap();

    // Modify leading-dash and unicode files, diff them, and discard them cleanly
    write_text(&repo.join("-f"), "modified-dash-f\n");
    write_text(&repo.join("--exec=touch_pwned"), "modified-exec\n");
    write_text(&repo.join("ünïcödé/日本語 🚀.txt"), "modified-unicode\n");

    let diff_dash = git_file_diff(root.clone(), None, "-f".into(), None, None, None)
        .await
        .unwrap();
    assert_eq!(diff_dash.before.as_deref(), Some("v1-2\n"));
    assert_eq!(diff_dash.after.as_deref(), Some("modified-dash-f\n"));

    let diff_exec = git_file_diff(
        root.clone(),
        None,
        "--exec=touch_pwned".into(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    assert_eq!(diff_exec.before.as_deref(), Some("v1-3\n"));
    assert_eq!(diff_exec.after.as_deref(), Some("modified-exec\n"));

    git_discard(root.clone(), None, "-f".into(), false, None)
        .await
        .unwrap();
    git_discard(root.clone(), None, "--exec=touch_pwned".into(), false, None)
        .await
        .unwrap();
    git_discard(
        root.clone(),
        None,
        "ünïcödé/日本語 🚀.txt".into(),
        false,
        None,
    )
    .await
    .unwrap();
    assert_eq!(fs::read_to_string(repo.join("-f")).unwrap(), "v1-2\n");
    assert_eq!(
        fs::read_to_string(repo.join("--exec=touch_pwned")).unwrap(),
        "v1-3\n"
    );

    // Untracked leading-dash discard removes only that file
    write_text(&repo.join("--delete-all"), "scratch\n");
    git_discard(root.clone(), None, "--delete-all".into(), true, None)
        .await
        .unwrap();
    assert!(!repo.join("--delete-all").exists());
    assert!(repo.join("base.txt").exists());

    // 2. `.git` and path-traversal rejection across diff, stage, unstage, and discard
    let bad_paths = [
        "",
        ".git",
        ".git/config",
        ".git/HEAD",
        ".GIT/config",
        ".Git/hooks/pre-commit",
        "sub/.git/config",
        "../outside.txt",
        "sub/../../outside.txt",
        "a//b",
        "a/./b",
        "/etc/passwd",
        "bad\0name",
        "bad\nname",
        ".. /escape",
    ];
    for bad in bad_paths {
        assert_eq!(
            git_file_diff(root.clone(), None, bad.into(), None, None, None).await,
            Err("err.fs.invalidPath".into()),
            "git_file_diff accepted {bad:?}"
        );
        assert_eq!(
            git_stage(root.clone(), None, vec![bad.into()]).await,
            Err("err.fs.invalidPath".into()),
            "git_stage accepted {bad:?}"
        );
        assert_eq!(
            git_unstage(root.clone(), None, vec![bad.into()]).await,
            Err("err.fs.invalidPath".into()),
            "git_unstage accepted {bad:?}"
        );
        assert_eq!(
            git_discard(root.clone(), None, bad.into(), true, None).await,
            Err("err.fs.invalidPath".into()),
            "git_discard(untracked) accepted {bad:?}"
        );
        assert_eq!(
            git_discard(root.clone(), None, bad.into(), false, None).await,
            Err("err.fs.invalidPath".into()),
            "git_discard(tracked) accepted {bad:?}"
        );
    }
    assert!(repo.join(".git/config").is_file());

    // Host path rejects UNC, traversal, and control chars
    assert_eq!(host_path("//evil/share/repo", None), None);
    assert_eq!(host_path("/tmp/../etc", None), None);
    assert_eq!(host_path("/tmp/a\0b", None), None);

    // 3. Symlink escape refusal (Unix)
    #[cfg(unix)]
    {
        let outside = tmp.path().join("outside_secret_zone");
        write_text(&outside.join("secret.txt"), "TOP_SECRET_VALUE\n");

        std::os::unix::fs::symlink(&outside, repo.join("escape_dir")).unwrap();
        let target_secret = outside.join("secret.txt");
        std::os::unix::fs::symlink(&target_secret, repo.join("escape_file")).unwrap();

        // Reading through a symlinked directory must NOT leak external file content
        let dir_diff = git_file_diff(
            root.clone(),
            None,
            "escape_dir/secret.txt".into(),
            None,
            None,
            None,
        )
        .await
        .unwrap();
        assert_eq!((dir_diff.before, dir_diff.after), (None, None));

        // Reading a file symlink returns only its link target text, NEVER the external file content
        let file_diff = git_file_diff(root.clone(), None, "escape_file".into(), None, None, None)
            .await
            .unwrap();
        assert_eq!(
            file_diff.after.as_deref(),
            Some(pstr(&target_secret).as_str())
        );
        assert!(!file_diff.after.unwrap().contains("TOP_SECRET_VALUE"));

        // Discarding through a symlinked directory is refused; external file survives
        assert_eq!(
            git_discard(
                root.clone(),
                None,
                "escape_dir/secret.txt".into(),
                true,
                None
            )
            .await,
            Err("err.fs.invalidPath".into())
        );
        assert_eq!(
            fs::read_to_string(&target_secret).unwrap(),
            "TOP_SECRET_VALUE\n"
        );

        // Discarding the untracked symlink itself deletes ONLY the symlink, leaving external target intact
        git_discard(root.clone(), None, "escape_file".into(), true, None)
            .await
            .unwrap();
        assert!(fs::symlink_metadata(repo.join("escape_file")).is_err());
        assert_eq!(
            fs::read_to_string(&target_secret).unwrap(),
            "TOP_SECRET_VALUE\n"
        );

        // Clean up directory symlink before binary checks
        fs::remove_file(repo.join("escape_dir")).unwrap();
    }

    // 4. Binary files, invalid UTF-8, and late-offset NUL detection (>8 KiB)
    write_bytes(&repo.join("img.bin"), &[0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]);
    write_bytes(&repo.join("bad_utf8.dat"), &[0xff, 0xfe, 0xfd, 0x80]);
    let mut late_nul = vec![b'A'; 65_536];
    late_nul[60_000] = 0;
    write_bytes(&repo.join("late_nul.bin"), &late_nul);

    assert!(git_ok(
        &repo,
        &["add", "img.bin", "bad_utf8.dat", "late_nul.bin"]
    ));
    assert!(git_ok(&repo, &["commit", "-q", "-m", "add binaries"]));

    // Modify binary files and verify snapshots + fingerprints + binary diff flags
    write_bytes(&repo.join("img.bin"), &[0x89, 0x50, 0x4e, 0x47, 0x00, 0x99]);
    let snap_bin_1 = git_snapshot(root.clone(), None).await.unwrap().unwrap();
    let fp1 = snap_bin_1.fingerprints.get("img.bin").unwrap().clone();
    assert!(
        snap_bin_1
            .files
            .iter()
            .any(|f| f.path == "img.bin" && f.insertions == 0 && f.deletions == 0)
    );

    write_bytes(&repo.join("img.bin"), &[0x89, 0x50, 0x4e, 0x47, 0x00, 0xaa]);
    let snap_bin_2 = git_snapshot(root.clone(), None).await.unwrap().unwrap();
    let fp2 = snap_bin_2.fingerprints.get("img.bin").unwrap().clone();
    assert_ne!(fp1, fp2, "binary edit must change snapshot fingerprint");

    write_bytes(&repo.join("bad_utf8.dat"), &[0xff, 0xfe, 0x01]);
    late_nul[60_001] = b'B';
    write_bytes(&repo.join("late_nul.bin"), &late_nul);

    for bin_name in ["img.bin", "bad_utf8.dat", "late_nul.bin"] {
        let d = git_file_diff(root.clone(), None, bin_name.into(), None, None, None)
            .await
            .unwrap();
        assert!(d.binary, "{bin_name} should be flagged binary");
        assert!(!d.too_large, "{bin_name} should not be flagged too_large");
        assert_eq!((d.before, d.after), (None, None));
    }

    // 5. Commit/sync input validation guards
    assert_eq!(
        git_commit(root.clone(), None, "x".repeat(16_385)).await,
        Err("err.git.commitMessage".into())
    );
    assert_eq!(
        git_sync(root, None, "push --force".into()).await,
        Err("err.git.output".into())
    );
}

#[tokio::test]
async fn staged_vs_unstaged_mm_ad_and_rename_diff_torture() {
    let tmp = tempfile::tempdir().unwrap();
    if !git_available(tmp.path()) {
        eprintln!("git not available: skipped");
        return;
    }
    let repo = init_repo(tmp.path(), "index-modes", "main");
    let root = pstr(&repo);

    write_text(&repo.join("mm.txt"), "head\n");
    write_text(&repo.join("reverted.txt"), "head-rev\n");
    write_text(&repo.join("old_name.txt"), "rename-base\n");
    assert!(git_ok(&repo, &["add", "."]));
    assert!(git_ok(&repo, &["commit", "-q", "-m", "c1"]));

    // MM: staged != HEAD, worktree != staged
    write_text(&repo.join("mm.txt"), "staged\n");
    git_stage(root.clone(), None, vec!["mm.txt".into()])
        .await
        .unwrap();
    write_text(&repo.join("mm.txt"), "worktree\n");

    let mm_staged = git_file_diff(root.clone(), None, "mm.txt".into(), None, None, Some(true))
        .await
        .unwrap();
    assert_eq!(
        (mm_staged.before.as_deref(), mm_staged.after.as_deref()),
        (Some("head\n"), Some("staged\n"))
    );
    let mm_unstaged = git_file_diff(root.clone(), None, "mm.txt".into(), None, None, Some(false))
        .await
        .unwrap();
    assert_eq!(
        (mm_unstaged.before.as_deref(), mm_unstaged.after.as_deref()),
        (Some("staged\n"), Some("worktree\n"))
    );
    let mm_combined = git_file_diff(root.clone(), None, "mm.txt".into(), None, None, None)
        .await
        .unwrap();
    assert_eq!(
        (mm_combined.before.as_deref(), mm_combined.after.as_deref()),
        (Some("head\n"), Some("worktree\n"))
    );

    // Staged-then-reverted: worktree matches HEAD while index differs
    write_text(&repo.join("reverted.txt"), "staged-only\n");
    git_stage(root.clone(), None, vec!["reverted.txt".into()])
        .await
        .unwrap();
    write_text(&repo.join("reverted.txt"), "head-rev\n");
    let rev_combined = git_file_diff(root.clone(), None, "reverted.txt".into(), None, None, None)
        .await
        .unwrap();
    assert_eq!(
        (
            rev_combined.before.as_deref(),
            rev_combined.after.as_deref()
        ),
        (Some("head-rev\n"), Some("staged-only\n"))
    );

    // AD: staged new file, then deleted from disk
    write_text(&repo.join("ad.txt"), "staged-ghost\n");
    git_stage(root.clone(), None, vec!["ad.txt".into()])
        .await
        .unwrap();
    fs::remove_file(repo.join("ad.txt")).unwrap();
    let ad_combined = git_file_diff(root.clone(), None, "ad.txt".into(), None, None, None)
        .await
        .unwrap();
    assert_eq!(
        (ad_combined.before, ad_combined.after.as_deref()),
        (None, Some("staged-ghost\n"))
    );

    // Renamed + edited file
    assert!(git_ok(&repo, &["mv", "old_name.txt", "new_name.txt"]));
    write_text(&repo.join("new_name.txt"), "rename-base\nappended\n");
    let ren_diff = git_file_diff(
        root,
        None,
        "new_name.txt".into(),
        Some("old_name.txt".into()),
        None,
        None,
    )
    .await
    .unwrap();
    assert_eq!(
        (ren_diff.before.as_deref(), ren_diff.after.as_deref()),
        (Some("rename-base\n"), Some("rename-base\nappended\n"))
    );
}

#[tokio::test]
async fn concurrent_git_storm_respects_gate_without_corruption() {
    let tmp = tempfile::tempdir().unwrap();
    if !git_available(tmp.path()) {
        eprintln!("git not available: skipped");
        return;
    }

    // Build 4 distinct repositories with known ground-truth states
    let mut repos: Vec<(String, String, usize, usize, u64)> = Vec::new();
    for i in 0..4usize {
        let name = format!("storm-repo-{i}");
        let branch = format!("branch-{i}");
        let repo = init_repo(tmp.path(), &name, &branch);
        write_text(&repo.join("tracked.txt"), "line1\nline2\n");
        assert!(git_ok(&repo, &["add", "."]));
        assert!(git_ok(&repo, &["commit", "-q", "-m", "base"]));
        let base_sha = String::from_utf8(git_raw(&repo, &["rev-parse", "HEAD"]).stdout)
            .unwrap()
            .trim()
            .to_owned();

        // Add (i + 1) new lines to tracked.txt and (i + 1) untracked files
        let mut content = String::from("line1\nline2\n");
        for line in 0..=i {
            content.push_str(&format!("added-{i}-{line}\n"));
        }
        write_text(&repo.join("tracked.txt"), &content);
        for u in 0..=i {
            write_text(&repo.join(format!("untracked-{u}.txt")), "u\n");
        }
        repos.push((pstr(&repo), base_sha, 1, i + 1, (i + 1) as u64));
    }

    // Launch a 56-task concurrent storm well above MAX_CONCURRENT_GIT (6)
    let mut tasks = JoinSet::new();
    for round in 0..2usize {
        for (idx, (root, base_sha, want_files, want_untracked, want_ins)) in
            repos.iter().enumerate()
        {
            let root = root.clone();
            let base_sha = base_sha.clone();
            let want_branch = format!("branch-{idx}");
            let want_files = *want_files;
            let want_untracked = *want_untracked;
            let want_ins = *want_ins;

            // 1. git_head
            {
                let r = root.clone();
                let b = want_branch.clone();
                tasks.spawn(async move {
                    let h = git_head(r.clone(), None, None)
                        .await
                        .unwrap_or_else(|e| panic!("head err r={round} idx={idx}: {e}"))
                        .expect("head some");
                    assert_eq!(h.branch.as_deref(), Some(b.as_str()));
                    assert!(same_path(&h.root, Path::new(&r)));
                });
            }
            // 2. git_change_summary
            {
                let r = root.clone();
                tasks.spawn(async move {
                    let s = git_change_summary(r, None, None)
                        .await
                        .unwrap_or_else(|e| panic!("summary err r={round} idx={idx}: {e}"))
                        .expect("summary some");
                    assert_eq!(
                        (s.files, s.untracked, s.insertions, s.deletions, s.conflicts),
                        (want_files, want_untracked, want_ins, 0, 0)
                    );
                });
            }
            // 3. git_changed_files
            {
                let r = root.clone();
                tasks.spawn(async move {
                    let cf = git_changed_files(r, None, None)
                        .await
                        .unwrap_or_else(|e| panic!("changed err r={round} idx={idx}: {e}"));
                    assert_eq!(cf.files.len(), want_files + want_untracked);
                    let tracked = cf.files.iter().find(|f| f.path == "tracked.txt").unwrap();
                    assert_eq!(tracked.insertions, Some(want_ins));
                });
            }
            // 4. git_snapshot
            {
                let r = root.clone();
                let sha = base_sha.clone();
                tasks.spawn(async move {
                    let snap = git_snapshot(r, None)
                        .await
                        .unwrap_or_else(|e| panic!("snap err r={round} idx={idx}: {e}"))
                        .expect("snap some");
                    assert_eq!(snap.head.as_deref(), Some(sha.as_str()));
                    assert_eq!(snap.files.len(), want_files);
                    assert_eq!(snap.untracked.len(), want_untracked);
                    assert!(snap.fingerprints.contains_key("tracked.txt"));
                });
            }
            // 5. git_diff_stat
            {
                let r = root.clone();
                let sha = base_sha.clone();
                tasks.spawn(async move {
                    let stat = git_diff_stat(r, None, sha)
                        .await
                        .unwrap_or_else(|e| panic!("stat err r={round} idx={idx}: {e}"))
                        .expect("stat some");
                    assert_eq!(stat.len(), 1);
                    assert_eq!(stat[0].insertions, want_ins);
                });
            }
            // 6. git_file_diff
            {
                let r = root.clone();
                tasks.spawn(async move {
                    let d = git_file_diff(r, None, "tracked.txt".into(), None, None, None)
                        .await
                        .unwrap_or_else(|e| panic!("diff err r={round} idx={idx}: {e}"));
                    assert_eq!(d.before.as_deref(), Some("line1\nline2\n"));
                    assert!(
                        d.after
                            .as_deref()
                            .unwrap()
                            .contains(&format!("added-{idx}-0"))
                    );
                });
            }
            // 7. git_branches & git_worktrees
            {
                let r = root.clone();
                let b = want_branch.clone();
                tasks.spawn(async move {
                    let br = git_branches(r.clone(), None).await.unwrap();
                    assert!(br.iter().any(|x| x.name == b && x.current));
                    let wt = git_worktrees(r, None).await.unwrap();
                    assert_eq!(wt.len(), 1);
                    assert_eq!(wt[0].branch.as_deref(), Some(b.as_str()));
                });
            }
        }
    }

    let mut completed = 0usize;
    while let Some(res) = tasks.join_next().await {
        res.expect("concurrent git task panicked");
        completed += 1;
    }
    assert_eq!(completed, 56);

    // Also hammer ahead/behind counts concurrently on a repo with a real local bare upstream
    let remote = tmp.path().join("upstream.git");
    assert!(git_ok(
        tmp.path(),
        &["init", "-q", "--bare", "-b", "main", "upstream.git"]
    ));
    let work = init_repo(tmp.path(), "work-sync", "main");
    assert!(git_ok(
        &work,
        &["commit", "-q", "--allow-empty", "-m", "c1"]
    ));
    assert!(git_ok(&work, &["remote", "add", "origin", &pstr(&remote)]));
    assert!(git_ok(&work, &["push", "-q", "-u", "origin", "main"]));
    let peer = tmp.path().join("peer");
    assert!(git_ok(tmp.path(), &["clone", "-q", &pstr(&remote), "peer"]));
    assert!(git_ok(
        &peer,
        &["commit", "-q", "--allow-empty", "-m", "p1"]
    ));
    assert!(git_ok(&peer, &["push", "-q"]));
    assert!(git_ok(
        &work,
        &["commit", "-q", "--allow-empty", "-m", "w1"]
    ));
    assert!(git_ok(
        &work,
        &["commit", "-q", "--allow-empty", "-m", "w2"]
    ));
    assert!(git_ok(&work, &["fetch", "-q"]));

    let mut count_tasks = JoinSet::new();
    for _ in 0..16 {
        let r = pstr(&work);
        count_tasks.spawn(async move {
            let h = git_head(r, None, None).await.unwrap().unwrap();
            assert_eq!((h.ahead, h.behind), (Some(2), Some(1)));
        });
    }
    while let Some(res) = count_tasks.join_next().await {
        res.expect("concurrent ahead/behind task panicked");
    }
}

#[tokio::test]
async fn bare_repo_worktree_checkout_and_local_sync_torture() {
    let tmp = tempfile::tempdir().unwrap();
    if !git_available(tmp.path()) {
        eprintln!("git not available: skipped");
        return;
    }

    // Set up bare origin + local clone
    let bare = tmp.path().join("origin.git");
    assert!(git_ok(
        tmp.path(),
        &["init", "-q", "--bare", "-b", "main", "origin.git"]
    ));
    let work = init_repo(tmp.path(), "work", "main");
    write_text(&work.join("README.md"), "v1\n");
    assert!(git_ok(&work, &["add", "."]));
    assert!(git_ok(&work, &["commit", "-q", "-m", "v1"]));
    assert!(git_ok(&work, &["remote", "add", "origin", &pstr(&bare)]));
    assert!(git_ok(&work, &["push", "-q", "-u", "origin", "main"]));

    // 1. Checkout create & switch + branch name injection refusal
    let root = pstr(&work);
    assert_eq!(
        git_checkout(root.clone(), None, "--detach".into(), Some(false)).await,
        Err("err.git.branchName".into())
    );
    assert_eq!(
        git_checkout(root.clone(), None, "HEAD".into(), Some(true)).await,
        Err("err.git.branchName".into())
    );
    git_checkout(root.clone(), None, "feat/checkout-test".into(), Some(true))
        .await
        .unwrap();
    let head = git_head(root.clone(), None, None).await.unwrap().unwrap();
    assert_eq!(head.branch.as_deref(), Some("feat/checkout-test"));
    git_checkout(root.clone(), None, "main".into(), Some(false))
        .await
        .unwrap();

    // 2. Local sync: commit -> push -> peer fetch & pull --ff-only
    let peer = tmp.path().join("peer");
    assert!(git_ok(
        tmp.path(),
        &[
            "clone",
            "-q",
            "-c",
            "core.autocrlf=false",
            &pstr(&bare),
            "peer"
        ]
    ));
    write_text(&work.join("README.md"), "v1\nv2\n");
    git_stage(root.clone(), None, vec!["README.md".into()])
        .await
        .unwrap();
    git_commit(root.clone(), None, "v2".into()).await.unwrap();
    git_sync(root.clone(), None, "push".into()).await.unwrap();

    let peer_root = pstr(&peer);
    git_sync(peer_root.clone(), None, "fetch".into())
        .await
        .unwrap();
    let peer_head = git_head(peer_root.clone(), None, None)
        .await
        .unwrap()
        .unwrap();
    assert_eq!((peer_head.ahead, peer_head.behind), (Some(0), Some(1)));
    git_sync(peer_root.clone(), None, "pull".into())
        .await
        .unwrap();
    assert_eq!(
        fs::read_to_string(peer.join("README.md"))
            .unwrap()
            .replace("\r\n", "\n"),
        "v1\nv2\n"
    );

    // 3. Bare-repo linked worktree: worktree_of is None, worktree=true, sibling creation & clean removal work
    let bare_wt = tmp.path().join("bare-wt");
    assert!(git_ok(
        &bare,
        &["worktree", "add", "-q", &pstr(&bare_wt), "main"]
    ));
    let bwt_head = git_head(pstr(&bare_wt), None, None).await.unwrap().unwrap();
    assert_eq!(bwt_head.branch.as_deref(), Some("main"));
    assert_eq!(bwt_head.worktree_of, None);
    let bwt_sum = git_change_summary(pstr(&bare_wt), None, None)
        .await
        .unwrap()
        .unwrap();
    assert!(bwt_sum.worktree);

    // Creating another worktree from a bare-repo worktree anchors to origin.git-worktrees and removes cleanly
    let bwt2 = git_worktree_add(pstr(&bare_wt), None, "bare-sibling".into(), None, None)
        .await
        .unwrap();
    assert!(same_path(
        &bwt2,
        &tmp.path().join("origin.git-worktrees").join("bare-sibling")
    ));
    git_worktree_remove(bwt2.clone(), None, Some(false), Some(true))
        .await
        .unwrap();
    assert!(!Path::new(&bwt2).exists());
    git_worktree_remove(pstr(&bare_wt), None, Some(false), Some(false))
        .await
        .unwrap();
    assert!(!bare_wt.exists());
}
