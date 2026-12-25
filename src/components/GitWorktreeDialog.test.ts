import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { flushSync } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import { app, notifyPaneReady, setPaneTerm } from "../lib/app.svelte";
import GitWorktreeDialog, { buildAgentCommand, suggestBranchName } from "./GitWorktreeDialog.svelte";
import { clearMocks, expectAccessibleNames, mockApi } from "./test-utils";

const settle = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
  flushSync();
};

afterEach(() => clearMocks());

describe("GitWorktreeDialog", () => {
  it("auto-suggests a clean branch name, creates the worktree, and shows git refusals at the field", async () => {
    const ipc = mockApi({
      git_worktrees: () => [
        { path: "/r", branch: "main", sha: "0123456", locked: false },
        { path: "/r-worktrees/old", branch: "agent/task-1", sha: "89abcde", locked: false },
      ],
      git_worktree_add: (a) => {
        if (a.branch === "a..b") throw "err.git.branchName";
        return "/r-worktrees/feat-x";
      },
    });
    const onclose = vi.fn();
    render(GitWorktreeDialog, { root: "/r", distro: null, shell: null, name: "r", base: "main", onclose });
    await settle();
    const dialog = screen.getByRole("dialog", { name: "New worktree" });
    const branch = within(dialog).getByRole<HTMLInputElement>("textbox", { name: "New branch" });
    expect(branch.value).toBe("agent/task-2");
    expect(within(dialog).getByRole<HTMLInputElement>("textbox", { name: "Start from" }).value).toBe("main");
    within(dialog).getByText("Created in the r-worktrees folder next to the repository and opened in a new tab.");
    within(dialog).getByText("/r-worktrees/old");
    const create = within(dialog).getByRole<HTMLButtonElement>("button", { name: "Create" });
    expect(create.disabled).toBe(false);
    expectAccessibleNames(document.body);

    // Clearing the branch disables Create
    await fireEvent.input(branch, { target: { value: "   " } });
    expect(create.disabled).toBe(true);

    await fireEvent.input(branch, { target: { value: "a..b" } });
    await fireEvent.click(create);
    await settle();
    expect(within(dialog).getByRole("alert").textContent).toBe("Invalid branch name");
    expect(branch.getAttribute("aria-invalid")).toBe("true");
    expect(onclose).not.toHaveBeenCalled();

    const tabs = app.tabs.length;
    await fireEvent.input(branch, { target: { value: " feat/x " } });
    await fireEvent.click(create);
    await settle();
    expect(ipc.argsOf("git_worktree_add").at(-1)).toEqual({ path: "/r", distro: null, branch: "feat/x", base: "main" });
    expect(onclose).toHaveBeenCalledTimes(1);
    expect(app.tabs.length).toBe(tabs + 1);
    expect(app.tabs.at(-1)?.panes[0].localCwd).toBe("/r-worktrees/feat-x");
  });

  it("cannot be closed while git works; a failure is shown in it", async () => {
    let fail!: (e: string) => void;
    mockApi({ git_worktrees: () => [], git_worktree_add: () => new Promise((_, reject) => (fail = reject)) });
    const onclose = vi.fn();
    render(GitWorktreeDialog, { root: "/r", distro: null, shell: null, name: "r", base: "main", onclose });
    await settle();
    await fireEvent.click(screen.getByRole("button", { name: "Create" }));
    const cancel = screen.getByRole<HTMLButtonElement>("button", { name: "Cancel" });
    expect(cancel.disabled).toBe(true);
    await fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onclose).not.toHaveBeenCalled();
    fail("err.git.branchName");
    await settle();
    expect(screen.getByRole("alert").textContent).toBe("Invalid branch name");
    expect(cancel.disabled).toBe(false);
    await fireEvent.click(cancel);
    expect(onclose).toHaveBeenCalledOnce();
  });

  it("an empty base starts from HEAD", async () => {
    const ipc = mockApi({ git_worktrees: () => [], git_worktree_add: () => "/r-worktrees/x" });
    render(GitWorktreeDialog, { root: "/r", distro: "Ubuntu", shell: "wsl:Ubuntu", name: "r", base: "1a2b3c4", onclose: () => {} });
    await fireEvent.input(screen.getByRole("textbox", { name: "New branch" }), { target: { value: "x" } });
    await fireEvent.input(screen.getByRole("textbox", { name: "Start from" }), { target: { value: " " } });
    await fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await settle();
    expect(ipc.argsOf("git_worktree_add")).toEqual([{ path: "/r", distro: "Ubuntu", branch: "x", base: null }]);
  });

  it("launches Claude Code or Codex with an optional initial prompt once the shell reports ready", async () => {
    const ipc = mockApi({
      git_worktrees: () => [],
      git_worktree_add: () => "/r-worktrees/agent-task-1",
      term_write: () => null,
    });
    const onclose = vi.fn();
    render(GitWorktreeDialog, { root: "/r", distro: null, shell: null, name: "r", base: "main", onclose });
    await settle();
    const dialog = screen.getByRole("dialog", { name: "New worktree" });
    await fireEvent.click(within(dialog).getByLabelText("Claude Code"));
    const promptInput = within(dialog).getByRole<HTMLInputElement>("textbox", { name: "Initial prompt (optional)" });
    await fireEvent.input(promptInput, { target: { value: "Fix the auth bug" } });
    await fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    await settle();
    const pane = app.tabs.at(-1)!.panes[0];
    expect(pane.localCwd).toBe("/r-worktrees/agent-task-1");
    setPaneTerm(pane, "wt-term-1");
    expect(ipc.argsOf("term_write")).toEqual([]);
    notifyPaneReady(pane, "prompt");
    await settle();
    expect(ipc.argsOf("term_write")).toEqual([{ termId: "wt-term-1", data: "claude 'Fix the auth bug'\r" }]);
  });

  it("suggestBranchName skips used branches and buildAgentCommand quotes prompts safely per shell", () => {
    expect(
      suggestBranchName([
        { path: "/r", branch: "agent/task-1", sha: null, locked: false, prunable: false },
        { path: "/r2", branch: "agent/task-2", sha: null, locked: false, prunable: false },
      ]),
    ).toBe("agent/task-3");
    expect(buildAgentCommand("terminal", "ignored", null)).toBeUndefined();
    expect(buildAgentCommand("claude", "", null)).toBe("claude");
    expect(buildAgentCommand("codex", "fix it's bug\nrm -rf /", null)).toBe("codex 'fix it'\\''s bug rm -rf /'");
    expect(buildAgentCommand("claude", "it's ok", "pwsh")).toBe("claude 'it''s ok'");
    expect(buildAgentCommand("claude", 'say "hi" %PATH%', "cmd")).toBe(`claude "say 'hi' %%PATH%%"`);
    expect(buildAgentCommand("claude", "keep posix", "/usr/local/cmd-tools/bash")).toBe("claude 'keep posix'");
    expect(buildAgentCommand("antigravity", "audit", null)).toBe("agy 'audit'");
    expect(buildAgentCommand("opencode", "review", null)).toBe("opencode 'review'");
    expect(buildAgentCommand("oh-my-pi", "plan", null)).toBe("omp 'plan'");
    expect(buildAgentCommand("pi", "", null)).toBe("pi");
    expect(buildAgentCommand("command-code", "check", null)).toBe("cmd 'check'");
    expect(buildAgentCommand("gemini", "fix", null)).toBe("gemini 'fix'");
    expect(buildAgentCommand("custom", "task", null, "aider --yes")).toBe("aider --yes 'task'");
  });

  it("a worktree whose folder is gone is dropped from the repository it is listed in", async () => {
    let listed = [
      { path: "/r", branch: "main", sha: "1111111", locked: false, prunable: false },
      { path: "/r-worktrees/gone", branch: "agent/task-1", sha: "2222222", locked: false, prunable: true },
    ];
    const ipc = mockApi({
      git_worktrees: () => listed,
      git_worktree_prune: () => {
        listed = listed.slice(0, 1);
        return null;
      },
    });
    render(GitWorktreeDialog, { root: "/r", distro: null, shell: null, name: "r", base: "main", onclose: () => {} });
    await settle();
    const dialog = screen.getByRole("dialog", { name: "New worktree" });
    // Said, and not openable: a terminal there would start in the home folder
    const row = within(dialog).getByTitle("/r-worktrees/gone") as HTMLButtonElement;
    expect(row.disabled).toBe(true);
    expect(row.textContent).toContain("Folder not found");
    await fireEvent.click(within(dialog).getByRole("button", { name: "Remove: agent/task-1" }));
    await settle();
    expect(ipc.argsOf("git_worktree_prune")).toEqual([{ path: "/r", distro: null, worktree: "/r-worktrees/gone" }]);
    expect(within(dialog).queryByText("/r-worktrees/gone")).toBeNull();
    expect(screen.queryByRole("dialog", { name: "Remove worktree?" })).toBeNull();
  });

  it("has the branch switch and the worktree list in place before git answers", async () => {
    let answer = (_: unknown): void => {};
    mockApi({
      git_worktrees: () => new Promise((r) => (answer = r)),
      git_branches: () => [
        { name: "main", current: true, upstream: null },
        { name: "feat/x", current: false, upstream: null },
      ],
    });
    render(GitWorktreeDialog, { root: "/r", distro: null, shell: null, name: "r", base: "main", onclose: () => {} });
    const dialog = screen.getByRole("dialog", { name: "New worktree" });
    const existing = within(dialog).getByRole<HTMLButtonElement>("button", { name: "Existing branch" });
    const list = within(dialog).getByRole("list", { name: "Existing worktrees" });
    expect(existing.disabled).toBe(true);
    // jsdom has no layout: a set height, whatever the list holds
    expect(list.className).toContain("h-24");
    await settle();
    answer([{ path: "/r", branch: "main", sha: "1111111", locked: false }]);
    await settle();
    expect(within(dialog).getByRole("button", { name: "Existing branch" })).toBe(existing);
    expect(existing.disabled).toBe(false);
    expect(within(dialog).getByRole("list", { name: "Existing worktrees" })).toBe(list);
    within(list).getByTitle("/r");
  });

  it("supports attaching an existing non-checked-out branch to a new worktree", async () => {
    const ipc = mockApi({
      git_worktrees: () => [{ path: "/r", branch: "main", sha: "1111111", locked: false }],
      git_branches: () => [
        { name: "main", current: true, upstream: null },
        { name: "feat/existing", current: false, upstream: null },
      ],
      git_worktree_add: () => "/r-worktrees/feat-existing",
    });
    render(GitWorktreeDialog, { root: "/r", distro: null, shell: null, name: "r", base: "main", onclose: () => {} });
    await settle();
    const dialog = screen.getByRole("dialog", { name: "New worktree" });
    await fireEvent.click(within(dialog).getByRole("button", { name: "Existing branch" }));
    await settle();
    expect(within(dialog).queryByLabelText("Start from")).toBeNull();
    await fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    await settle();
    expect(ipc.argsOf("git_worktree_add")).toEqual([
      { path: "/r", distro: null, branch: "feat/existing", base: null, existing: true },
    ]);
  });
});
