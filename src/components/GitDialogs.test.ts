import { fireEvent, render, screen } from "@testing-library/svelte";
import { flushSync } from "svelte";
import { afterEach, describe, expect, it } from "vitest";
import type { Project } from "../lib/projects.svelte";
import GitDialogs, { gitMenu } from "./GitDialogs.svelte";
import { clearMocks, mockApi } from "./test-utils";

const project = (o: Partial<Project> = {}): Project => ({ key: "\n/r", name: "r", cwd: "/r", shell: null, branch: "main", rows: [], ...o });
const settle = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
  flushSync();
};

afterEach(() => clearMocks());

describe("project git menu", () => {
  it("none outside a repository (no branch)", () => {
    expect(gitMenu(project({ branch: undefined }))).toEqual([]);
    expect(gitMenu(project({ cwd: undefined }))).toEqual([]);
  });

  it("Show changes opens the changes dialog of the project's repository", async () => {
    const ipc = mockApi({ git_changed_files: () => ({ root: "/r", files: [], truncated: false }) });
    render(GitDialogs);
    const [changes] = gitMenu(project({ name: "feat-x", shell: "wsl:Ubuntu" }));
    expect(changes.label).toBe("Show changes");
    changes.run!();
    await settle();
    screen.getByRole("dialog", { name: "Changes in feat-x" });
    expect(ipc.argsOf("git_changed_files")).toEqual([{ path: "/r", distro: "Ubuntu" }]);
    await fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
