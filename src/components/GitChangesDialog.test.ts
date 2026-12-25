import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { emit } from "@tauri-apps/api/event";
import { flushSync } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GitChange, GitFileDiff } from "../lib/api";
import { toasts } from "../lib/toast.svelte";
import GitChangesDialog from "./GitChangesDialog.svelte";
import { clearMocks, expectAccessibleNames, mockApi } from "./test-utils";

const FILES: GitChange[] = [
  { path: "src/a.ts", orig: null, kind: "modified" },
  { path: "logo.png", orig: null, kind: "added" },
  { path: "new.txt", orig: "old.txt", kind: "renamed" },
];
const DIFFS: Record<string, GitFileDiff> = {
  "src/a.ts": { before: "one\ntwo\n", after: "one\nTWO\n", binary: false, tooLarge: false },
  "logo.png": { before: null, after: null, binary: true, tooLarge: false },
  "new.txt": { before: null, after: null, binary: false, tooLarge: true },
};
const settle = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
  flushSync();
};

/** A pane where an agent reports itself (OSC 7501) */
const agentPaneOf = (id: string, termId: string, state = "idle") =>
  ({ id, termId, exited: false, agent: { app: "claude-code", state, since: 0, source: "osc7501" } }) as never;

afterEach(() => clearMocks());

describe("GitChangesDialog", () => {
  it("lists the changed files and shows the first one's diff against HEAD; binary and large files get a notice", async () => {
    const ipc = mockApi({
      git_changed_files: () => ({ root: "/r", files: FILES, truncated: true }),
      git_file_diff: (a) => DIFFS[a.file as string],
    });
    render(GitChangesDialog, { root: "/r", distro: "Ubuntu", name: "app", onclose: () => {} });
    await settle();
    const dialog = screen.getByRole("dialog", { name: "Changes in app" });
    const list = within(dialog).getByRole("list", { name: "Changed files" });
    const rows = [...list.querySelectorAll<HTMLButtonElement>("[data-file-row]")];
    expect(rows.map((b) => b.textContent?.replace(/\s+/g, " ").trim())).toEqual([
      "M a.ts src Modified",
      "A logo.png Added",
      "R new.txt ← old.txt Renamed",
    ]);
    expect(rows[0].getAttribute("aria-current")).toBe("true");
    // Selected file header displays the full readable path without truncation
    expect(dialog.querySelector("[data-selected-file-path]")?.textContent?.trim()).toBe("src/a.ts");
    await within(dialog).findByText("Lines added: 1, removed: 1");
    // Fresh dialogs start in Unified view with Wrap on
    expect(within(dialog).getByRole("button", { name: "Unified" }).getAttribute("aria-pressed")).toBe("true");
    expect(within(dialog).getByRole("button", { name: "Wrap" }).getAttribute("aria-pressed")).toBe("true");
    within(dialog).getByRole("region", { name: "HEAD → Working tree" });
    within(dialog).getByText("Only the first 3 files are listed");
    expect(ipc.argsOf("git_changed_files")).toEqual([{ path: "/r", distro: "Ubuntu", base: null }]);

    await fireEvent.click(rows[1]);
    await settle();
    await within(dialog).findByText("Binary file: no line comparison");
    await fireEvent.click(rows[2]);
    await settle();
    await within(dialog).findByText("File too large to compare (over 1 MB)");
    for (const [file, orig] of [["src/a.ts", null], ["logo.png", null], ["new.txt", "old.txt"]])
      expect(ipc.argsOf("git_file_diff")).toContainEqual({ path: "/r", distro: "Ubuntu", file, orig, base: null });
    expect(rows[2].getAttribute("aria-current")).toBe("true");
    expectAccessibleNames(document.body);
  });

  it("Copy path copies the selected file's path and says so", async () => {
    mockApi({
      git_changed_files: () => ({ root: "/r", files: FILES, truncated: false }),
      git_file_diff: (a) => DIFFS[a.file as string],
    });
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    toasts.splice(0);
    render(GitChangesDialog, { root: "/r", distro: null, name: "app", onclose: () => {} });
    await settle();
    await fireEvent.click(screen.getByRole("button", { name: "Copy path" }));
    await settle();
    expect(writeText).toHaveBeenCalledWith("src/a.ts");
    expect(toasts.map((t) => t.message)).toEqual(["Path copied"]);
  });

  it("an agent review lists only its files, against the commit it started from", async () => {
    const base = "a".repeat(40);
    const ipc = mockApi({
      git_changed_files: () => ({
        root: "/r",
        files: [...FILES, { path: "shots.html", orig: null, kind: "untracked" }],
        truncated: false,
      }),
      git_file_diff: (a) => DIFFS[a.file as string],
    });
    render(GitChangesDialog, {
      root: "/r",
      distro: null,
      name: "app",
      review: { base, paths: ["src/a.ts", "old.txt"] },
      onclose: () => {},
    });
    await settle();
    const dialog = screen.getByRole("dialog", { name: "Changes in app" });
    const rows = [...within(dialog).getByRole("list", { name: "Changed files" }).querySelectorAll<HTMLButtonElement>("[data-file-row]")];
    expect(rows.map((b) => b.title)).toEqual(["src/a.ts", "old.txt → new.txt"]);
    await within(dialog).findByText("Lines added: 1, removed: 1");
    within(dialog).getByRole("region", { name: "aaaaaaa → Working tree" });
    expect(ipc.argsOf("git_changed_files")).toEqual([{ path: "/r", distro: null, base }]);
    // The second one is read ahead
    expect(ipc.argsOf("git_file_diff")).toEqual([
      { path: "/r", distro: null, file: "src/a.ts", orig: null, base },
      { path: "/r", distro: null, file: "new.txt", orig: "old.txt", base },
    ]);
  });

  it("no changes, and an error, are said; closing calls onclose", async () => {
    mockApi({ git_changed_files: () => ({ root: "/r", files: [], truncated: false }) });
    const onclose = vi.fn();
    const first = render(GitChangesDialog, { root: "/r", distro: null, name: "app", onclose });
    await settle();
    screen.getByText("No uncommitted changes");
    await fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onclose).toHaveBeenCalledTimes(1);
    first.unmount();
    mockApi({
      git_changed_files: () => {
        throw "err.git.noRepo";
      },
    });
    render(GitChangesDialog, { root: "/r", distro: null, name: "app", onclose });
    await settle();
    expect(screen.getByRole("alert").textContent).toBe("Not in a git repository");
  });

  it("allows clicking a diff line to select it and sending a review note to the agent pane", async () => {
    const ipc = mockApi({
      git_changed_files: () => ({ root: "/r", files: [FILES[0]], truncated: false }),
      git_file_diff: () => DIFFS["src/a.ts"],
      term_write: () => null,
    });
    const { app } = await import("../lib/app.svelte");
    app.tabs = [{ id: "t1", panes: [agentPaneOf("p1", "agent-term-1")] } as never];
    render(GitChangesDialog, {
      root: "/r",
      distro: null,
      name: "app",
      agentPane: { paneId: "p1", termId: "agent-term-1", label: "Claude Code" },
      onclose: () => {},
    });
    await settle();
    const dialog = screen.getByRole("dialog", { name: "Changes in app" });
    await within(dialog).findByText("Click any line in the diff to send a note to Claude Code.");

    const lineBtn = dialog.querySelector<HTMLButtonElement>('[data-diff-line="right:2"]')!;
    expect(lineBtn).toBeTruthy();
    await fireEvent.click(lineBtn);
    await settle();

    within(dialog).getByText("src/a.ts:2");
    const noteInput = within(dialog).getByRole<HTMLInputElement>("textbox", { name: "Note for agent" });
    await fireEvent.input(noteInput, { target: { value: "keep lowercase" } });
    await fireEvent.click(within(dialog).getByRole("button", { name: "Send" }));
    await settle();

    expect(ipc.argsOf("term_write")).toEqual([
      { termId: "agent-term-1", data: 'Regarding src/a.ts:2 ("TWO"): keep lowercase\r' },
    ]);
    app.tabs = [];
  });

  it("filters files, stages changes, and creates a commit", async () => {
    let staged = false;
    const manyFiles = (): GitChange[] => [
      { path: "src/a.ts", orig: null, kind: "modified", staged, unstaged: !staged, insertions: 2, deletions: 1 },
      FILES[1],
      FILES[2],
      { path: "docs/1.md", orig: null, kind: "modified" },
      { path: "docs/2.md", orig: null, kind: "modified" },
      { path: "docs/3.md", orig: null, kind: "modified" },
    ];
    const ipc = mockApi({
      git_changed_files: () => ({ root: "/r", files: manyFiles(), truncated: false }),
      git_file_diff: (a) => DIFFS[a.file as string] ?? DIFFS["src/a.ts"],
      git_stage: () => {
        staged = true;
        return null;
      },
      git_commit: () => "abc1234",
    });
    render(GitChangesDialog, { root: "/r", distro: null, name: "app", onclose: () => {} });
    await settle();
    const dialog = screen.getByRole("dialog", { name: "Changes in app" });
    const filter = within(dialog).getByRole<HTMLInputElement>("searchbox", { name: /Filter files/ });
    await fireEvent.input(filter, { target: { value: "src/" } });
    await settle();
    const rows = [...within(dialog).getByRole("list", { name: "Changed files" }).querySelectorAll<HTMLButtonElement>("[data-file-row]")];
    expect(rows).toHaveLength(1);

    await fireEvent.click(within(dialog).getByRole("button", { name: "Stage file: src/a.ts" }));
    await settle();
    expect(ipc.argsOf("git_stage")).toEqual([{ path: "/r", distro: null, files: ["src/a.ts"] }]);

    const msg = within(dialog).getByRole<HTMLInputElement>("textbox", { name: /Commit message/ });
    // The diff can be taller than the window: the commit form stays in view
    expect(msg.form!.classList).toContain("sticky");
    await fireEvent.input(msg, { target: { value: "fix: sample" } });
    await fireEvent.click(within(dialog).getByRole("button", { name: /Commit \(1 staged\)/ }));
    await settle();
    expect(ipc.argsOf("git_commit")).toEqual([{ path: "/r", distro: null, message: "fix: sample" }]);
  });

  it("switches branches, requires two clicks to discard, and uses live pane termId when sending feedback", async () => {
    const { app } = await import("../lib/app.svelte");
    const ipc = mockApi({
      git_branches: () => [
        { name: "main", current: true, upstream: "origin/main" },
        { name: "feat/x", current: false, upstream: null },
      ],
      git_changed_files: () => ({
        root: "/r",
        files: [{ path: "src/a.ts", orig: null, kind: "modified", staged: false, unstaged: true }],
        truncated: false,
      }),
      git_file_diff: () => DIFFS["src/a.ts"],
      git_checkout: () => null,
      git_discard: () => null,
      term_write: () => null,
    });
    const livePane = agentPaneOf("p-live", "restarted-term-9", "working");
    app.tabs = [{ id: "t-live", panes: [livePane] } as never];
    try {
      render(GitChangesDialog, {
        root: "/r",
        distro: null,
        name: "app",
        agentPane: { paneId: "p-live", termId: "stale-term-1", label: "Claude Code" },
        onclose: () => {},
      });
      await settle();
      const dialog = screen.getByRole("dialog", { name: "Changes in app" });
      await fireEvent.click(within(dialog).getByRole("button", { name: /^Switch branch: / }));
      await fireEvent.click(within(dialog).getByRole("menuitemradio", { name: "feat/x" }));
      await settle();
      expect(ipc.argsOf("git_checkout")).toEqual([{ path: "/r", distro: null, branch: "feat/x", create: false }]);

      // The selected file header always shows a Discard changes button; two clicks arm and execute it
      await fireEvent.click(within(dialog).getByRole("button", { name: "Discard changes" }));
      expect(ipc.argsOf("git_discard")).toEqual([]);
      await fireEvent.click(within(dialog).getByRole("button", { name: "Discard changes?" }));
      await settle();
      expect(ipc.argsOf("git_discard")).toEqual([{ path: "/r", distro: null, file: "src/a.ts", untracked: false, orig: null }]);

      // Feedback resolves live termId from app.tabs instead of stale snapshot termId
      await within(dialog).findByText("Lines added: 1, removed: 1");
      const lineBtn = dialog.querySelector<HTMLButtonElement>('[data-diff-line="right:2"]')!;
      await fireEvent.click(lineBtn);
      await settle();
      const note = within(dialog).getByRole<HTMLInputElement>("textbox", { name: "Note for agent" });
      await fireEvent.input(note, { target: { value: "check" } });
      await fireEvent.click(within(dialog).getByRole("button", { name: "Send" }));
      await settle();
      expect(ipc.argsOf("term_write")).toEqual([
        { termId: "restarted-term-9", data: 'Regarding src/a.ts:2 ("TWO"): check\r' },
      ]);
    } finally {
      app.tabs = [];
    }
  });
  it("sends review notes only while the agent itself runs in the pane and is not waiting on a prompt", async () => {
    const { app } = await import("../lib/app.svelte");
    const ipc = mockApi({
      git_changed_files: () => ({ root: "/r", files: [FILES[0]], truncated: false }),
      git_file_diff: () => ({ before: "a\n", after: "x = `id` ; $(id)\n", binary: false, tooLarge: false }),
      term_write: () => null,
    });
    const pane = { id: "p1", termId: "t-1", exited: false, agent: null } as {
      id: string;
      termId: string;
      exited: boolean;
      agent: unknown;
    };
    app.tabs = [{ id: "t1", panes: [pane] } as never];
    const live = app.tabs[0].panes[0] as unknown as typeof pane;
    try {
      render(GitChangesDialog, {
        root: "/r",
        distro: null,
        name: "app",
        agentPane: { paneId: "p1", termId: "t-1", label: "Claude Code" },
        onclose: () => {},
      });
      await settle();
      const dialog = screen.getByRole("dialog", { name: "Changes in app" });
      await within(dialog).findByText("Lines added: 1, removed: 1");
      // The agent exited (a shell runs there now): no line picking, no note form
      expect(within(dialog).queryByText(/Click any line in the diff/)).toBeNull();
      expect(dialog.querySelector("[data-diff-line]")).toBeNull();

      live.agent = { app: "claude-code", state: "blocked", kind: "permission", since: 0, source: "osc7501" };
      flushSync();
      expect(within(dialog).queryByText(/Click any line in the diff/)).toBeNull();
      // A long shell command's result is no agent either
      live.agent = { app: null, state: "done", since: 0, source: "command" };
      flushSync();
      expect(within(dialog).queryByText(/Click any line in the diff/)).toBeNull();
      // Its result, after it exited and a shell prompt came back
      live.agent = { app: "claude-code", state: "done", since: 0, source: "osc7501", ended: true };
      flushSync();
      expect(within(dialog).queryByText(/Click any line in the diff/)).toBeNull();

      live.agent = { app: "claude-code", state: "working", since: 0, source: "osc7501" };
      flushSync();
      within(dialog).getByText("Click any line in the diff to send a note to Claude Code.");
      await fireEvent.click(dialog.querySelector<HTMLButtonElement>('[data-diff-line="right:1"]')!);
      await settle();
      // It asks for permission while the note is being written: the note is not sent
      live.agent = { app: "claude-code", state: "blocked", kind: "permission", since: 0, source: "osc7501" };
      flushSync();
      expect(within(dialog).queryByRole("button", { name: "Send" })).toBeNull();
      live.agent = { app: "claude-code", state: "idle", since: 0, source: "osc7501" };
      flushSync();
      await fireEvent.click(within(dialog).getByRole("button", { name: "Send" }));
      await settle();
      const sent = ipc.argsOf("term_write").map((a) => a.data);
      expect(sent).toEqual([`Please check src/a.ts:1 ("x = 'id' ; $ (id)")\r`]);
    } finally {
      app.tabs = [];
    }
  });

  it("a failed branch switch shows the branch HEAD is still on", async () => {
    mockApi({
      git_branches: () => [
        { name: "main", current: true, upstream: null },
        { name: "feat/x", current: false, upstream: null },
      ],
      git_changed_files: () => ({ root: "/r", files: [FILES[0]], truncated: false }),
      git_file_diff: () => DIFFS["src/a.ts"],
      git_checkout: () => {
        throw "err.git.failed|" + JSON.stringify({ error: "fatal: 'feat/x' is already checked out at '/r-worktrees/feat-x'" });
      },
    });
    render(GitChangesDialog, { root: "/r", distro: null, name: "app", onclose: () => {} });
    await settle();
    await fireEvent.click(screen.getByRole("button", { name: "Switch branch: main" }));
    await fireEvent.click(screen.getByRole("menuitemradio", { name: "feat/x" }));
    await settle();
    screen.getByRole("button", { name: "Switch branch: main" });
  });

  it("a commit message survives closing the dialog, per repository, until it is committed", async () => {
    mockApi({
      git_changed_files: () => ({ root: "/draft", files: [{ path: "a.ts", orig: null, kind: "modified", staged: true, unstaged: false }], truncated: false }),
      git_file_diff: () => DIFFS["src/a.ts"],
      git_commit: () => null,
    });
    const open = async (root: string) => {
      const { unmount } = render(GitChangesDialog, { root, distro: null, name: "app", onclose: () => {} });
      await settle();
      return { unmount, msg: screen.getByRole<HTMLInputElement>("textbox", { name: /Commit message/ }) };
    };
    const first = await open("/draft");
    await fireEvent.input(first.msg, { target: { value: "fix: half typed" } });
    first.unmount();
    const other = await open("/other");
    expect(other.msg.value).toBe("");
    other.unmount();
    const again = await open("/draft");
    expect(again.msg.value).toBe("fix: half typed");
    await fireEvent.click(screen.getByRole("button", { name: /Commit \(1 staged\)/ }));
    await settle();
    again.unmount();
    expect((await open("/draft")).msg.value).toBe("");
  });

  it("a double click on Discard only asks; the file stays until a separate click", async () => {
    const ipc = mockApi({
      git_changed_files: () => ({ root: "/r", files: [{ path: "u.txt", orig: null, kind: "untracked", staged: false, unstaged: true }], truncated: false }),
      git_file_diff: () => DIFFS["src/a.ts"],
      git_discard: () => null,
    });
    render(GitChangesDialog, { root: "/r", distro: null, name: "app", onclose: () => {} });
    await settle();
    await fireEvent.click(screen.getByRole("button", { name: "Discard changes: u.txt" }), { detail: 1 });
    await fireEvent.click(screen.getByRole("button", { name: "Discard changes?: u.txt" }), { detail: 2 });
    await settle();
    expect(ipc.argsOf("git_discard")).toEqual([]);
    await fireEvent.click(screen.getByRole("button", { name: "Discard changes?: u.txt" }), { detail: 1 });
    await settle();
    expect(ipc.argsOf("git_discard")).toHaveLength(1);
  });

  it("renames unstage and discard with their old path; Stage all leaves conflicts out", async () => {
    const files: GitChange[] = [
      { path: "b c.txt", orig: "a.txt", kind: "renamed", staged: true, unstaged: false },
      { path: "m.txt", orig: null, kind: "conflict", staged: false, unstaged: true },
      { path: "u.txt", orig: null, kind: "untracked", staged: false, unstaged: true },
    ];
    const ipc = mockApi({
      git_changed_files: () => ({ root: "/r", files, truncated: false }),
      git_file_diff: () => DIFFS["src/a.ts"],
      git_unstage: () => null,
      git_stage: () => null,
      git_discard: () => null,
    });
    render(GitChangesDialog, { root: "/r", distro: null, name: "app", onclose: () => {} });
    await settle();
    const dialog = screen.getByRole("dialog", { name: "Changes in app" });
    await fireEvent.click(within(dialog).getByRole("button", { name: "Unstage file: b c.txt" }));
    await settle();
    await fireEvent.click(within(dialog).getByRole("button", { name: "Unstage all" }));
    await settle();
    expect(ipc.argsOf("git_unstage").map((a) => a.files)).toEqual([
      ["b c.txt", "a.txt"],
      ["b c.txt", "a.txt"],
    ]);
    await fireEvent.click(within(dialog).getByRole("button", { name: "Discard changes: b c.txt" }));
    await fireEvent.click(within(dialog).getByRole("button", { name: "Discard changes?: b c.txt" }));
    await settle();
    expect(ipc.argsOf("git_discard")).toEqual([{ path: "/r", distro: null, file: "b c.txt", untracked: false, orig: "a.txt" }]);
    await fireEvent.click(within(dialog).getByRole("button", { name: "Stage all" }));
    await settle();
    expect(ipc.argsOf("git_stage").map((a) => a.files)).toEqual([["u.txt"]]);
    // Commit stays off while a file is in conflict, and says why
    const commit = dialog.querySelector<HTMLButtonElement>("form button[type=submit]")!;
    expect(commit.disabled).toBe(true);
    expect(document.getElementById(commit.getAttribute("aria-describedby") ?? "")?.textContent).toBe(
      "Resolve the conflicts and stage those files to commit.",
    );
  });

  it("an outside change reads the files again, the branches only when HEAD moved to another one", async () => {
    const { forceRefreshRepo } = await import("../lib/projects.svelte");
    let branch = "main";
    const ipc = mockApi({
      git_changed_files: () => ({ root: "/r2", files: [], truncated: false }),
      git_branches: () => [{ name: "main", current: branch === "main" }, { name: "next", current: branch === "next" }],
      git_head: () => ({ root: "/r2", branch, sha: null, ahead: null, behind: null }),
      git_change_summary: () => null,
    });
    render(GitChangesDialog, { root: "/r2", distro: null, name: "app", onclose: () => {} });
    await settle();
    await emit("git-changed", { root: "/r2", distro: null });
    await settle();
    expect([ipc.argsOf("git_changed_files").length, ipc.argsOf("git_branches").length]).toEqual([2, 1]);
    branch = "next";
    forceRefreshRepo("/r2", null); // the Projects view does this on git-changed
    await settle();
    await settle();
    expect(ipc.argsOf("git_branches")).toHaveLength(2);
    screen.getByRole("button", { name: "Switch branch: next" });
  });

  it("reloads on outside changes keeping the shown file, and Commit all stages the files as they are now", async () => {
    let files: GitChange[] = [{ path: "src/a.ts", orig: null, kind: "modified", staged: false, unstaged: true }];
    const ipc = mockApi({
      git_changed_files: () => ({ root: "/r", files, truncated: false }),
      git_file_diff: () => DIFFS["src/a.ts"],
      git_stage: () => null,
      git_commit: () => "abc1234",
    });
    render(GitChangesDialog, { root: "/r", distro: null, name: "app", onclose: () => {} });
    await settle();
    const dialog = screen.getByRole("dialog", { name: "Changes in app" });
    files = [...files, { path: "new.ts", orig: null, kind: "untracked", staged: false, unstaged: true }];
    await emit("git-changed", { root: "/elsewhere", distro: null });
    await settle();
    expect(ipc.argsOf("git_changed_files")).toHaveLength(1);
    await emit("git-changed", { root: "/r/", distro: null });
    await settle();
    expect(ipc.argsOf("git_changed_files")).toHaveLength(2);
    const rows = [...dialog.querySelectorAll<HTMLButtonElement>("[data-file-row]")];
    expect(rows.map((r) => r.title)).toEqual(["src/a.ts", "new.ts"]);
    expect(rows[0].getAttribute("aria-current")).toBe("true");

    // A file appears after the last listing: committing all includes it, a conflicted one stays out
    files = [...files, { path: "late.ts", orig: null, kind: "untracked", staged: false, unstaged: true }];
    files.push({ path: "c.ts", orig: null, kind: "conflict", staged: false, unstaged: true });
    const msg = within(dialog).getByRole<HTMLInputElement>("textbox", { name: /Commit message/ });
    await fireEvent.input(msg, { target: { value: "feat: sample" } });
    await fireEvent.click(within(dialog).getByRole("button", { name: "Stage all & commit" }));
    await settle();
    expect(ipc.argsOf("git_stage").map((a) => a.files)).toEqual([["src/a.ts", "new.ts", "late.ts"]]);
    expect(ipc.argsOf("git_commit")).toHaveLength(1);
  });

  it("Stage all and Commit all leave out a nested repository and a name that is not UTF-8", async () => {
    const untracked = (path: string): GitChange => ({ path, orig: null, kind: "untracked", staged: false, unstaged: true });
    const ipc = mockApi({
      git_changed_files: () => ({
        root: "/r",
        files: [untracked("a.txt"), untracked(".claude/worktrees/x/"), untracked("bad\uFFFD")],
        truncated: false,
      }),
      git_file_diff: () => DIFFS["src/a.ts"],
      git_stage: () => null,
      git_commit: () => "abc1234",
    });
    render(GitChangesDialog, { root: "/r", distro: null, name: "app", onclose: () => {} });
    await settle();
    const dialog = screen.getByRole("dialog", { name: "Changes in app" });
    // The nested repository is listed by its folder name, without actions that cannot work on it
    const rows = [...dialog.querySelectorAll<HTMLButtonElement>("[data-file-row]")];
    expect(rows[1].textContent?.replace(/\s+/g, " ").trim()).toBe("U x/ .claude/worktrees Untracked");
    expect(within(dialog).queryByRole("button", { name: "Stage file: .claude/worktrees/x/" })).toBeNull();
    await fireEvent.click(within(dialog).getByRole("button", { name: "Stage all" }));
    await settle();
    await fireEvent.input(within(dialog).getByRole("textbox", { name: /Commit message/ }), { target: { value: "feat: sample" } });
    await fireEvent.click(within(dialog).getByRole("button", { name: "Stage all & commit" }));
    await settle();
    expect(ipc.argsOf("git_stage").map((a) => a.files)).toEqual([["a.txt"], ["a.txt"]]);
    expect(ipc.argsOf("git_commit")).toHaveLength(1);
  });

  it("Commit all does not commit a part of a truncated list; a failed action reloads the list", async () => {
    let files: GitChange[] = [{ path: "src/a.ts", orig: null, kind: "modified", staged: false, unstaged: true }];
    const ipc = mockApi({
      git_changed_files: () => ({ root: "/r", files, truncated: true }),
      git_file_diff: () => DIFFS["src/a.ts"],
      git_stage: () => {
        files = [{ ...files[0], staged: true, unstaged: false }, { ...files[0], path: "b.ts" }];
        throw "err.git.timeout";
      },
      git_commit: () => "abc1234",
    });
    toasts.splice(0);
    render(GitChangesDialog, { root: "/r", distro: null, name: "app", onclose: () => {} });
    await settle();
    const dialog = screen.getByRole("dialog", { name: "Changes in app" });
    await fireEvent.input(within(dialog).getByRole("textbox", { name: /Commit message/ }), { target: { value: "feat: sample" } });
    await fireEvent.click(within(dialog).getByRole("button", { name: "Stage all & commit" }));
    await settle();
    expect(ipc.argsOf("git_stage")).toEqual([]);
    expect(ipc.argsOf("git_commit")).toEqual([]);
    expect(toasts.map((t) => t.message)).toEqual(["Only the first 1 files are listed"]);
    // Staging stopped half way: the list shows what is staged now, so the next commit says what it holds
    await fireEvent.click(within(dialog).getByRole("button", { name: "Stage all" }));
    await settle();
    within(dialog).getByRole("button", { name: /Commit \(1 staged\)/ });
  });

  it("Commit all commits only what was staged elsewhere since the last listing", async () => {
    let files: GitChange[] = [
      { path: "a.ts", orig: null, kind: "modified", staged: false, unstaged: true },
      { path: "b.ts", orig: null, kind: "modified", staged: false, unstaged: true },
    ];
    const ipc = mockApi({
      git_changed_files: () => ({ root: "/r", files, truncated: false }),
      git_file_diff: () => DIFFS["src/a.ts"],
      git_stage: () => null,
      git_commit: () => "abc1234",
    });
    render(GitChangesDialog, { root: "/r", distro: null, name: "app", onclose: () => {} });
    await settle();
    const dialog = screen.getByRole("dialog", { name: "Changes in app" });
    files = [{ ...files[0], staged: true, unstaged: false }, files[1]];
    await fireEvent.input(within(dialog).getByRole("textbox", { name: /Commit message/ }), { target: { value: "feat: sample" } });
    await fireEvent.click(within(dialog).getByRole("button", { name: "Stage all & commit" }));
    await settle();
    expect(ipc.argsOf("git_stage")).toEqual([]);
    expect(ipc.argsOf("git_commit")).toHaveLength(1);
  });

  it("the file filter ignores case and diacritics (a Turkish capital dotted I)", async () => {
    mockApi({
      git_changed_files: () => ({
        root: "/r",
        files: [
          // The filter shows from six files on
          ...["1", "2", "3", "4", "5"].map((n): GitChange => ({ path: `src/${n}.ts`, orig: null, kind: "modified" })),
          { path: "docs/\u0130ndirme.md", orig: null, kind: "modified" },
        ],
        truncated: false,
      }),
      git_file_diff: () => DIFFS["src/a.ts"],
    });
    render(GitChangesDialog, { root: "/r", distro: null, name: "app", onclose: () => {} });
    await settle();
    const dialog = screen.getByRole("dialog", { name: "Changes in app" });
    await fireEvent.input(within(dialog).getByRole("searchbox", { name: /Filter files/ }), { target: { value: "indirme" } });
    await settle();
    expect([...dialog.querySelectorAll<HTMLButtonElement>("[data-file-row]")].map((r) => r.title)).toEqual(["docs/\u0130ndirme.md"]);
  });

  it("keeps its size in every state: loading, an error, the files, none left", async () => {
    let answer: () => unknown = () => ({ root: "/r", files: [FILES[0]], truncated: false });
    mockApi({ git_changed_files: () => answer(), git_file_diff: () => DIFFS["src/a.ts"] });
    render(GitChangesDialog, { root: "/r", distro: null, name: "app", onclose: () => {} });
    const dialog = screen.getByRole("dialog", { name: "Changes in app" });
    const content = dialog.querySelector<HTMLElement>("[data-changes]")!;
    // jsdom has no layout: the height is set on the one element around all states, whatever it holds
    expect([...content.classList]).toEqual(expect.arrayContaining(["min-h-[calc(90vh-5rem)]", "md:h-[calc(90vh-5rem)]"]));
    expect(within(content).getByRole("status").textContent).toBe("Loading…");
    await settle();
    expect(within(content).getByRole("list", { name: "Changed files" })).toBeTruthy();
    answer = () => ({ root: "/r", files: [], truncated: false });
    await emit("git-changed", { root: "/r", distro: null });
    await settle();
    within(content).getByText("No uncommitted changes");
    answer = () => {
      throw "err.git.timeout";
    };
    await emit("git-changed", { root: "/r", distro: null });
    await settle();
    within(content).getByRole("alert");
    expect(dialog.querySelector("[data-changes]")).toBe(content);
  });

  it("the files next to the shown one, and one under the pointer, are read ahead: going there shows them at once, then reads again", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const files = ["a.ts", "b.ts", "c.ts", "d.ts"].map((path): GitChange => ({ path, orig: null, kind: "modified", staged: false, unstaged: true }));
      let answer: (file: string) => GitFileDiff | Promise<GitFileDiff> = (file) => ({ before: "", after: `old ${file}\n`, binary: false, tooLarge: false });
      const ipc = mockApi({
        git_changed_files: () => ({ root: "/r", files, truncated: false }),
        git_file_diff: (a) => answer(a.file as string),
      });
      render(GitChangesDialog, { root: "/r", distro: null, name: "app", onclose: () => {} });
      for (let i = 0; i < 4; i++) await settle();
      const read = () => ipc.argsOf("git_file_diff").map((a) => a.file);
      expect(read()).toEqual(["a.ts", "b.ts"]);
      const dialog = screen.getByRole("dialog", { name: "Changes in app" });
      const rows = [...dialog.querySelectorAll<HTMLButtonElement>("[data-file-row]")];

      await fireEvent.pointerEnter(rows[3].closest("li")!);
      vi.advanceTimersByTime(100);
      for (let i = 0; i < 4; i++) await settle();
      expect(read()).toEqual(["a.ts", "b.ts", "d.ts"]);

      let done: (d: GitFileDiff) => void = () => {};
      answer = () => new Promise((r) => (done = r));
      await fireEvent.click(rows[3]);
      await settle();
      within(dialog).getByText("old d.ts");
      done({ before: "", after: "new d.ts\n", binary: false, tooLarge: false });
      for (let i = 0; i < 4; i++) await settle();
      within(dialog).getByText("new d.ts");
      expect(within(dialog).queryByText("old d.ts")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows the last diff under its own name until the next one is there; no line of it can be picked", async () => {
    const files = ["a.ts", "b.ts"].map((path): GitChange => ({ path, orig: null, kind: "modified", staged: false, unstaged: true }));
    const answers: Record<string, (d: GitFileDiff) => void> = {};
    const ipc = mockApi({
      git_changed_files: () => ({ root: "/r", files, truncated: false }),
      git_file_diff: (a) => new Promise<GitFileDiff>((r) => (answers[a.file as string] = r)),
      git_discard: () => null,
    });
    const { app } = await import("../lib/app.svelte");
    app.tabs = [{ id: "t1", panes: [agentPaneOf("p1", "t-1")] } as never];
    try {
      render(GitChangesDialog, {
        root: "/r",
        distro: null,
        name: "app",
        agentPane: { paneId: "p1", termId: "t-1", label: "Claude Code" },
        onclose: () => {},
      });
      await settle();
      const dialog = screen.getByRole("dialog", { name: "Changes in app" });
      const named = () => dialog.querySelector("[data-selected-file-path]")?.textContent?.trim();
      const line = () => dialog.querySelector<HTMLButtonElement>('[data-diff-line="right:1"]')!;
      const rows = [...dialog.querySelectorAll<HTMLButtonElement>("[data-file-row]")];
      answers["a.ts"]({ before: "", after: "in a\n", binary: false, tooLarge: false });
      await settle();
      await settle();
      const pane = line().parentElement;

      await fireEvent.click(rows[1]);
      await settle();
      expect(rows[1].getAttribute("aria-current")).toBe("true");
      expect([named(), line().textContent]).toEqual(["a.ts", expect.stringContaining("in a")]);
      expect(within(dialog).queryByText("Loading…")).toBeNull();
      await fireEvent.click(line());
      expect(dialog.querySelector("[data-send-to-agent]")).toBeNull();
      // Discard belongs to the name beside it
      await fireEvent.click(within(dialog).getByRole("button", { name: "Discard changes" }));
      await fireEvent.click(within(dialog).getByRole("button", { name: "Discard changes?" }));
      await settle();
      expect(ipc.argsOf("git_discard").map((a) => a.file)).toEqual(["a.ts"]);

      answers["b.ts"]({ before: "", after: "in b\n", binary: false, tooLarge: false });
      await settle();
      await settle();
      expect([named(), line().textContent]).toEqual(["b.ts", expect.stringContaining("in b")]);
      // Another file starts at the top (a new pane), the same one read again keeps its place, the picked line and the note
      const shown = line().parentElement;
      expect(shown).not.toBe(pane);
      await fireEvent.click(line());
      await fireEvent.input(within(dialog).getByRole("textbox", { name: "Note for agent" }), { target: { value: "why?" } });
      await fireEvent.click(within(dialog).getByRole("button", { name: "Refresh" }));
      await settle();
      answers["b.ts"]({ before: "", after: "in b\n", binary: false, tooLarge: false });
      await settle();
      expect(line().parentElement).toBe(shown);
      expect(within(dialog).getByRole<HTMLInputElement>("textbox", { name: "Note for agent" }).value).toBe("why?");
    } finally {
      app.tabs = [];
    }
  });

  it("a refresh that fails says so and keeps the files, the diff and the commit message", async () => {
    let fail = false;
    mockApi({
      git_changed_files: () => {
        if (fail) throw "err.git.timeout";
        return { root: "/r", files: [FILES[0]], truncated: false };
      },
      git_file_diff: () => DIFFS["src/a.ts"],
    });
    render(GitChangesDialog, { root: "/r", distro: null, name: "app", onclose: () => {} });
    await settle();
    const dialog = screen.getByRole("dialog", { name: "Changes in app" });
    const list = within(dialog).getByRole("list", { name: "Changed files" });
    const msg = within(dialog).getByRole<HTMLInputElement>("textbox", { name: /Commit message/ });
    await fireEvent.input(msg, { target: { value: "feat: sample" } });
    fail = true;
    await emit("git-changed", { root: "/r", distro: null });
    await settle();
    within(dialog).getByRole("alert");
    expect(within(dialog).getByRole("list", { name: "Changed files" })).toBe(list);
    expect(within(dialog).getByRole("textbox", { name: /Commit message/ })).toBe(msg);
    within(dialog).getByText("Lines added: 1, removed: 1");
    fail = false;
    await emit("git-changed", { root: "/r", distro: null });
    await settle();
    expect(within(dialog).queryByRole("alert")).toBeNull();
    expect(msg.value).toBe("feat: sample");
  });

  it("gives the focus back after an action: its button, else the selected file", async () => {
    let files = ["a.ts", "b.ts"].map((path): GitChange => ({ path, orig: null, kind: "modified", staged: false, unstaged: true }));
    // A browser takes the focus off a button that gets disabled, jsdom does not
    const blur = () => (document.activeElement as HTMLElement).blur();
    mockApi({
      git_changed_files: () => ({ root: "/r", files, truncated: false }),
      git_file_diff: () => DIFFS["src/a.ts"],
      git_stage: () => blur(),
      git_discard: () => {
        blur();
        files = [files[0]];
      },
    });
    render(GitChangesDialog, { root: "/r", distro: null, name: "app", onclose: () => {} });
    await settle();
    const dialog = screen.getByRole("dialog", { name: "Changes in app" });
    const click = async (name: string) => {
      const b = within(dialog).getByRole("button", { name });
      b.focus();
      await fireEvent.click(b);
      await settle();
      await settle();
      return b;
    };
    const stage = await click("Stage file: b.ts");
    expect(document.activeElement).toBe(stage);
    await click("Discard changes: b.ts");
    await click("Discard changes?: b.ts");
    expect(document.activeElement).toBe(dialog.querySelector("[data-file-row]"));
  });

  it("the filter stays while it holds text, also when only a few files are left", async () => {
    let files = [1, 2, 3, 4, 5, 6].map((n): GitChange => ({ path: `src/${n}.ts`, orig: null, kind: "modified" }));
    mockApi({ git_changed_files: () => ({ root: "/r", files, truncated: false }), git_file_diff: () => DIFFS["src/a.ts"] });
    render(GitChangesDialog, { root: "/r", distro: null, name: "app", onclose: () => {} });
    await settle();
    const dialog = screen.getByRole("dialog", { name: "Changes in app" });
    const filter = () => within(dialog).queryByRole<HTMLInputElement>("searchbox", { name: /Filter files/ });
    await fireEvent.input(filter()!, { target: { value: "6.ts" } });
    files = files.slice(0, 5);
    await emit("git-changed", { root: "/r", distro: null });
    await settle();
    expect(dialog.querySelectorAll("[data-file-row]")).toHaveLength(0);
    expect(filter()?.value).toBe("6.ts");
    await fireEvent.input(filter()!, { target: { value: "" } });
    await settle();
    expect(dialog.querySelectorAll("[data-file-row]")).toHaveLength(5);
  });

  describe("by keyboard", () => {
    const file = (path: string, o: Partial<GitChange> = {}): GitChange => ({ path, orig: null, kind: "modified", staged: false, unstaged: true, ...o });
    const open = async (props: Record<string, unknown> = {}, files = ["a.ts", "b.ts", "c.ts"].map((p) => file(p)), handlers: Record<string, (a: Record<string, unknown>) => unknown> = {}) => {
      const ipc = mockApi({
        git_changed_files: () => ({ root: "/r", files, truncated: false }),
        git_file_diff: () => DIFFS["src/a.ts"],
        git_branches: () => [{ name: "main", current: true }, { name: "dev", current: false }],
        ...handlers,
      });
      render(GitChangesDialog, { root: "/r", distro: null, name: "app", onclose: () => {}, ...props });
      await settle();
      await settle();
      return ipc;
    };
    const press = async (key: string, init: KeyboardEventInit = {}) => {
      const e = new KeyboardEvent("keydown", { key, code: /^[a-z]$/i.test(key) ? `Key${key.toUpperCase()}` : key, bubbles: true, cancelable: true, ...init });
      document.activeElement!.dispatchEvent(e);
      for (let i = 0; i < 4; i++) await settle();
      return e;
    };
    const at = () => (document.activeElement as HTMLElement).closest<HTMLElement>("[data-file]")?.dataset.file;
    const button = (name: string) => screen.getByRole("button", { name });

    it("the file list is one Tab stop; arrows show the files, Space stages, Enter goes into the diff", async () => {
      const ipc = await open();
      expect(at()).toBe("a.ts");
      const list = screen.getByRole("list", { name: "Changed files" });
      const stops = () => [...list.querySelectorAll("button")].filter((b) => b.tabIndex === 0).map((b) => b.closest<HTMLElement>("li")!.dataset.file);
      expect(stops()).toEqual(["a.ts"]);
      await press("ArrowDown");
      expect(at()).toBe("b.ts");
      expect(stops()).toEqual(["b.ts"]);
      expect(screen.getByRole("dialog").querySelector("[data-selected-file-path]")?.textContent?.trim()).toBe("b.ts");
      await press("End");
      expect(at()).toBe("c.ts");
      await press("ArrowDown");
      expect(at()).toBe("c.ts");
      await press(" ");
      expect(ipc.argsOf("git_stage")).toMatchObject([{ files: ["c.ts"] }]);
      expect(at()).toBe("c.ts");
      await press("Enter");
      await settle();
      expect(document.activeElement!.closest("[data-diff]")).toBeTruthy();
    });

    it("a held arrow reads only the file it stops at", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const ipc = await open();
        const read = ipc.argsOf("git_file_diff").length;
        await press("ArrowDown", { repeat: true });
        await press("ArrowDown", { repeat: true });
        expect(at()).toBe("c.ts");
        expect(ipc.argsOf("git_file_diff")).toHaveLength(read);
        vi.advanceTimersByTime(200);
        await settle();
        expect(ipc.argsOf("git_file_diff").slice(read)).toMatchObject([{ file: "c.ts" }]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("D only asks, however often or long it is pressed; Enter on the question answers it, Esc takes it back", async () => {
      const ipc = await open();
      await press("ArrowDown");
      await press("d");
      await press("d", { repeat: true });
      await press("d");
      expect(ipc.called("git_discard")).toBe(false);
      expect(document.activeElement).toBe(button("Discard changes?: b.ts"));
      // The question goes, the dialog stays
      expect((await press("Escape")).defaultPrevented).toBe(true);
      expect(at()).toBe("b.ts");
      button("Discard changes: b.ts").focus();
      // A held Enter would press the button again and answer its own question: the browser's click is prevented
      expect((await press("Enter")).defaultPrevented).toBe(false);
      await fireEvent.click(document.activeElement!);
      expect((await press("Enter", { repeat: true })).defaultPrevented).toBe(true);
      expect(ipc.called("git_discard")).toBe(false);
      await fireEvent.click(button("Discard changes?: b.ts"));
      await settle();
      expect(ipc.argsOf("git_discard")).toMatchObject([{ file: "b.ts" }]);
    });

    it("the key menu's git letters work alone, except in a text field; Ctrl+Enter commits from the message", async () => {
      const ipc = await open();
      await press("p");
      await press("P", { shiftKey: true });
      await press("f");
      await press("a");
      expect(ipc.argsOf("git_sync").map((a) => a.op)).toEqual(["pull", "push", "fetch"]);
      expect(ipc.argsOf("git_stage")).toMatchObject([{ files: ["a.ts", "b.ts", "c.ts"] }]);
      // In the branch menu the arrows only move and the letters are the menu's; Enter (a click) would switch
      await press("b");
      expect(document.activeElement).toBe(screen.getByRole("menuitemradio", { name: "main" }));
      await press("ArrowDown");
      expect(document.activeElement).toBe(screen.getByRole("menuitemradio", { name: "dev" }));
      await press("p");
      expect(ipc.called("git_checkout")).toBe(false);
      await press("Escape");
      expect(screen.queryByRole("menu")).toBeNull();
      button("Fetch").focus();
      await press("c");
      const message = screen.getByRole("textbox", { name: "Commit message…" });
      expect(document.activeElement).toBe(message);
      for (const key of ["p", "d", "a", " "]) expect((await press(key)).defaultPrevented).toBe(false);
      expect(ipc.argsOf("git_sync")).toHaveLength(3);
      await fireEvent.input(message, { target: { value: "fix: x" } });
      await press("Enter", { ctrlKey: true });
      await settle();
      expect(ipc.argsOf("git_commit")).toMatchObject([{ message: "fix: x" }]);
    });

    it("N opens the new branch dialog on top, whose keys are its own", async () => {
      const ipc = await open();
      await press("n");
      const field = screen.getByRole("textbox", { name: "Branch name" });
      expect(document.activeElement).toBe(field);
      within(screen.getByRole("dialog", { name: "New branch" })).getByRole("button", { name: "Cancel" }).focus();
      await press("p");
      expect(ipc.called("git_sync")).toBe(false);
    });

    it.each([
      ["commit", () => screen.getByRole("textbox", { name: "Commit message…" })],
      ["stageAll", () => button("Stage all")],
      ["switchBranch", () => screen.getByRole("menuitemradio", { name: "main" })],
    ] as const)("opened for %s it starts there", async (start, target) => {
      const ipc = await open({ start });
      expect(document.activeElement).toBe(target());
      expect(ipc.called("git_stage")).toBe(false);
    });

    it("an agent's review has the arrows, but nothing that changes files", async () => {
      const ipc = await open({ review: { base: null, paths: ["a.ts", "b.ts"] } });
      await press("ArrowDown");
      expect(at()).toBe("b.ts");
      for (const key of [" ", "d", "a", "p"]) await press(key);
      expect(["git_stage", "git_discard", "git_sync"].filter((c) => ipc.called(c))).toEqual([]);
    });
  });
});
