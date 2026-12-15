import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { flushSync } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import { app } from "../lib/app.svelte";
import GitWorktreeDialog from "./GitWorktreeDialog.svelte";
import { clearMocks, expectAccessibleNames, mockApi } from "./test-utils";

const settle = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
  flushSync();
};

afterEach(() => clearMocks());

describe("GitWorktreeDialog", () => {
  it("creates the branch in a worktree from the current branch and opens a tab there; git's refusal shows at the field", async () => {
    const ipc = mockApi({
      git_worktrees: () => [
        { path: "/r", branch: "main", sha: "0123456", locked: false },
        { path: "/r-worktrees/old", branch: "old", sha: "89abcde", locked: false },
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
    const branch = within(dialog).getByRole("textbox", { name: "New branch" });
    expect(within(dialog).getByRole<HTMLInputElement>("textbox", { name: "Start from" }).value).toBe("main");
    within(dialog).getByText("Created in the r-worktrees folder next to the repository and opened in a new tab.");
    within(dialog).getByText("/r-worktrees/old");
    const create = within(dialog).getByRole<HTMLButtonElement>("button", { name: "Create" });
    expect(create.disabled).toBe(true);
    expectAccessibleNames(document.body);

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

  it("an empty base starts from HEAD", async () => {
    const ipc = mockApi({ git_worktrees: () => [], git_worktree_add: () => "/r-worktrees/x" });
    render(GitWorktreeDialog, { root: "/r", distro: "Ubuntu", shell: "wsl:Ubuntu", name: "r", base: "1a2b3c4", onclose: () => {} });
    await fireEvent.input(screen.getByRole("textbox", { name: "New branch" }), { target: { value: "x" } });
    await fireEvent.input(screen.getByRole("textbox", { name: "Start from" }), { target: { value: " " } });
    await fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await settle();
    expect(ipc.argsOf("git_worktree_add")).toEqual([{ path: "/r", distro: "Ubuntu", branch: "x", base: null }]);
  });
});
