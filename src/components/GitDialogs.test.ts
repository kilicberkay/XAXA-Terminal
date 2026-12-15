import { fireEvent, render, screen } from "@testing-library/svelte";
import { flushSync } from "svelte";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { GitChangeSummary } from "../lib/api";
import { folderHead, resetHeads, type Project } from "../lib/projects.svelte";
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
let ipc: ReturnType<typeof mockApi>;
/** The cached changes of /r, as the Projects view reads them */
async function known(s: GitChangeSummary): Promise<void> {
  sum = s;
  resetHeads();
  folderHead("/r", null);
  await settle();
}
const labels = (items: ReturnType<typeof gitMenu>) => items.map((i) => [i.label, !!i.disabled, i.hint ?? null]);

beforeEach(() => {
  ipc = mockApi({
    git_head: () => ({ root: "/r", branch: "main", sha: null, ahead: null, behind: null }),
    git_change_summary: () => sum,
    git_changed_files: () => ({ root: "/r", files: [], truncated: false }),
    git_worktrees: () => [],
    git_worktree_remove: () => null,
  });
});
afterEach(() => {
  clearMocks();
  toasts.splice(0);
});

describe("project git menu", () => {
  it("none outside a repository (no branch)", () => {
    expect(gitMenu(project({ branch: undefined }))).toEqual([]);
    expect(gitMenu(project({ cwd: undefined }))).toEqual([]);
  });

  it("Remove worktree only for a linked worktree, disabled while it has changes", async () => {
    await known(summary());
    expect(labels(gitMenu(project()))).toEqual([
      ["Show changes", false, null],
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
    const [changes, worktree, remove] = gitMenu(project({ name: "feat-x", cwd: "/r" }));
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
});
