import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { flushSync } from "svelte";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { GitChangeSummary } from "../lib/api";
import { app, openLocalIn } from "../lib/app.svelte";
import { folderHead, repoChanges, resetHeads, type Project } from "../lib/projects.svelte";
import { toasts } from "../lib/toast.svelte";
import GitDialogs, { gitMenu } from "./GitDialogs.svelte";
import { clearMocks, mockApi } from "./test-utils";

const project = (o: Partial<Project> = {}): Project => ({ key: "\n/r", name: "r", cwd: "/r", shell: null, branch: "main", rows: [], ...o });
const summary = (o: Partial<GitChangeSummary> = {}): GitChangeSummary => ({
  root: "/r",
  files: 0,
  untracked: 0,
  insertions: 0,
  deletions: 0,
  worktree: false,
  ...o,
});
const settle = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
  flushSync();
};
let sum: GitChangeSummary;
/** What git_worktree_remove returns: a branch deletion error, or null */
let branchError: string | null;
let ipc: ReturnType<typeof mockApi>;
/** The cached changes of /r, as the Projects view reads them */
async function known(s: GitChangeSummary): Promise<void> {
  sum = s;
  resetHeads();
  folderHead("/r", null);
  await settle();
}
const labels = (items: ReturnType<typeof gitMenu>) => items.map((i) => [i.label, !!i.disabled, i.hint ?? null]);
const gitItem = (label: string, name = "feat-x") => gitMenu(project({ name, cwd: "/r" })).find((i) => i.label === label)!;

beforeEach(() => {
  branchError = null;
  ipc = mockApi({
    git_head: () => ({ root: "/r", branch: "main", sha: null, ahead: null, behind: null }),
    git_change_summary: () => sum,
    git_changed_files: () => ({ root: "/r", files: [], truncated: false }),
    git_worktrees: () => [],
    git_worktree_remove: () => branchError,
    term_close: () => null,
  });
});
afterEach(() => {
  app.tabs.splice(0);
  app.order.splice(0);
  clearMocks();
  toasts.splice(0);
});

describe("project git menu", () => {
  it("none outside a repository (no branch)", () => {
    expect(gitMenu(project({ branch: undefined }))).toEqual([]);
    expect(gitMenu(project({ cwd: undefined }))).toEqual([]);
  });

  it("New branch creates it and switches to it; git's refusal stays in the dialog", async () => {
    await known(summary());
    let refuse = true;
    ipc = mockApi({
      git_head: () => ({ root: "/r", branch: "main", sha: null, ahead: null, behind: null }),
      git_change_summary: () => sum,
      git_checkout: () => (refuse ? Promise.reject("fatal: a branch named 'feature/x' already exists") : new Promise<void>((done) => (answer = done))),
    });
    let answer = () => {};
    render(GitDialogs);
    gitItem("New branch", "api").run!();
    await settle();
    const dialog = screen.getByRole("dialog", { name: "New branch" });
    const field = screen.getByRole("textbox", { name: "Branch name" });
    expect(document.activeElement).toBe(field);
    await fireEvent.input(field, { target: { value: " feature/x " } });
    await fireEvent.submit(dialog.querySelector("form")!);
    await settle();
    expect(screen.getByRole("alert").textContent).toBe("fatal: a branch named 'feature/x' already exists");
    refuse = false;
    await fireEvent.submit(dialog.querySelector("form")!);
    await settle();
    // Not while git works: its answer would have no place
    await fireEvent.keyDown(field, { key: "Escape" });
    await fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await settle();
    expect(screen.queryByRole("dialog", { name: "New branch" })).toBeTruthy();
    answer();
    await settle();
    expect(ipc.argsOf("git_checkout").at(-1)).toEqual({ path: "/r", distro: null, branch: "feature/x", create: true });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(toasts.map((t) => t.message)).toEqual(["api: now on the new branch feature/x"]);
  });

  it("Remove worktree only for a linked worktree, disabled while it has changes", async () => {
    await known(summary());
    expect(labels(gitMenu(project()))).toEqual([
      ["Show changes", false, null],
      ["Pull", false, null],
      ["Push", false, null],
      ["New branch", false, null],
      ["New worktree…", false, null],
    ]);
    await known(summary({ worktree: true, untracked: 1 }));
    expect(labels(gitMenu(project())).at(-1)).toEqual(["Remove worktree…", true, "has changes"]);
    await known(summary({ worktree: true }));
    expect(labels(gitMenu(project())).at(-1)).toEqual(["Remove worktree…", false, null]);
  });

  it("each item opens its dialog; confirming the removal removes the worktree", async () => {
    await known(summary({ worktree: true }));
    render(GitDialogs);
    const [changes, worktree, remove] = ["Show changes", "New worktree…", "Remove worktree…"].map((label) => gitItem(label));
    changes.run!();
    await settle();
    screen.getByRole("dialog", { name: "Changes in feat-x" });
    await fireEvent.click(screen.getByRole("button", { name: "Close" }));
    worktree.run!();
    await settle();
    screen.getByRole("dialog", { name: "New worktree" });
    await fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    remove.run!();
    await settle();
    screen.getByRole("dialog", { name: "Remove worktree?" });
    screen.getByText(/The folder feat-x is deleted, with its ignored files/);
    await fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    await settle();
    expect(ipc.argsOf("git_worktree_remove")).toEqual([{ path: "/r", distro: null }]);
    expect(toasts.map((t) => t.message)).toEqual(["Worktree removed"]);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("warns about open terminals inside the worktree and closes them cleanly before removing", async () => {
    await known(summary({ worktree: true }));
    openLocalIn(null, "/r/sub");
    const wtTab = app.tabs.at(-1)!;
    wtTab.panes[0].termId = "term-wt-1";
    openLocalIn(null, "/other");
    const otherTab = app.tabs.at(-1)!;
    otherTab.panes[0].termId = "term-other";

    render(GitDialogs);
    const remove = gitItem("Remove worktree…");
    remove.run!();
    await settle();

    screen.getByRole("dialog", { name: "Remove worktree?" });
    screen.getByText(/1 open terminal is inside this worktree and will be closed/);
    const btn = screen.getByRole("button", { name: "Close terminals and remove" });
    await fireEvent.click(btn);
    await settle();
    await settle();

    expect(ipc.argsOf("term_close")).toEqual([{ termId: "term-wt-1" }]);
    expect(ipc.argsOf("git_worktree_remove")).toEqual([{ path: "/r", distro: null }]);
    expect(app.tabs.map((t) => t.id)).toEqual([otherTab.id]);
    expect(toasts.map((t) => t.message)).toEqual(["Worktree removed"]);
  });

  it("a failed removal names the worktree and says that its terminals are closed", async () => {
    await known(summary({ worktree: true }));
    openLocalIn(null, "/r");
    app.tabs.at(-1)!.panes[0].termId = "term-agent";
    ipc = mockApi({
      git_change_summary: () => sum,
      git_worktree_remove: () => Promise.reject("file in use"),
      term_close: () => null,
    });
    render(GitDialogs);
    const remove = gitItem("Remove worktree…");
    remove.run!();
    await settle();
    await fireEvent.click(screen.getByRole("button", { name: "Close terminals and remove" }));
    await settle();
    await settle();
    expect(toasts.map((t) => t.message)).toEqual(['"feat-x" was not removed, but its terminals were closed: file in use']);
  });

  it("a worktree that got changes meanwhile is not removed and its terminals stay open", async () => {
    await known(summary({ worktree: true }));
    openLocalIn(null, "/r");
    const wtTab = app.tabs.at(-1)!;
    wtTab.panes[0].termId = "term-agent";
    render(GitDialogs);
    const remove = gitItem("Remove worktree…");
    remove.run!();
    await settle();
    // The agent writes a file after the menu was opened
    sum = summary({ worktree: true, untracked: 1 });
    await fireEvent.click(screen.getByRole("button", { name: "Close terminals and remove" }));
    await settle();
    await settle();
    expect(ipc.argsOf("term_close")).toEqual([]);
    expect(ipc.argsOf("git_worktree_remove")).toEqual([]);
    expect(app.tabs).toContain(wtTab);
    expect(toasts.map((t) => t.message)).toEqual([
      "feat-x has uncommitted changes: commit or discard them first. No terminal was closed.",
    ]);
  });

  it("a branch that could not be deleted is a warning: the removed worktree is still forgotten", async () => {
    await known(summary({ worktree: true }));
    branchError = "err.git.failed|" + JSON.stringify({ error: "error: the branch 'feat-x' is not fully merged." });
    render(GitDialogs);
    const remove = gitItem("Remove worktree…");
    remove.run!();
    await settle();
    await fireEvent.click(screen.getByRole("checkbox", { name: "Also delete local branch" }));
    await fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    await settle();
    await settle();
    expect(ipc.argsOf("git_worktree_remove")).toEqual([{ path: "/r", distro: null, deleteBranch: true }]);
    expect(repoChanges("/r", null)).toBeNull();
    expect(toasts.map((t) => t.message)).toEqual([
      "Worktree removed",
      "The branch was kept: git error: error: the branch 'feat-x' is not fully merged.",
    ]);
  });
});
