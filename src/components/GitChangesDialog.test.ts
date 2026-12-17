import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { flushSync } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GitChange, GitFileDiff } from "../lib/api";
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
    expect(dialog.querySelector("[data-selected-file-path]")?.textContent?.replace(/\s+/g, " ").trim()).toBe("src/ a.ts");
    await within(dialog).findByText("Lines added: 1, removed: 1");
    within(dialog).getByRole("region", { name: "HEAD" });
    within(dialog).getByRole("region", { name: "Working tree" });
    within(dialog).getByText("Only the first 3 files are listed");
    expect(ipc.argsOf("git_changed_files")).toEqual([{ path: "/r", distro: "Ubuntu", base: null }]);

    await fireEvent.click(rows[1]);
    await settle();
    await within(dialog).findByText("Binary file: no line comparison");
    await fireEvent.click(rows[2]);
    await settle();
    await within(dialog).findByText("File too large to compare (over 1 MB)");
    expect(ipc.argsOf("git_file_diff")).toEqual([
      { path: "/r", distro: "Ubuntu", file: "src/a.ts", orig: null, base: null },
      { path: "/r", distro: "Ubuntu", file: "logo.png", orig: null, base: null },
      { path: "/r", distro: "Ubuntu", file: "new.txt", orig: "old.txt", base: null },
    ]);
    expect(rows[2].getAttribute("aria-current")).toBe("true");
    expectAccessibleNames(document.body);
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
    within(dialog).getByRole("region", { name: "aaaaaaa" });
    expect(ipc.argsOf("git_changed_files")).toEqual([{ path: "/r", distro: null, base }]);
    expect(ipc.argsOf("git_file_diff")).toEqual([{ path: "/r", distro: null, file: "src/a.ts", orig: null, base }]);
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
      { termId: "agent-term-1", data: "Regarding src/a.ts:2 (`TWO`): keep lowercase\r" },
    ]);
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
    const livePane = { id: "p-live", termId: "restarted-term-9", exited: false } as never;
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
      const select = within(dialog).getByRole<HTMLSelectElement>("combobox", { name: "Switch branch" });
      await fireEvent.change(select, { target: { value: "feat/x" } });
      await settle();
      expect(ipc.argsOf("git_checkout")).toEqual([{ path: "/r", distro: null, branch: "feat/x", create: false }]);

      // First click arms discard confirmation; second click executes git_discard
      await fireEvent.click(within(dialog).getByRole("button", { name: "Discard changes: src/a.ts" }));
      expect(ipc.argsOf("git_discard")).toEqual([]);
      await fireEvent.click(within(dialog).getByRole("button", { name: "Discard changes?: src/a.ts" }));
      await settle();
      expect(ipc.argsOf("git_discard")).toEqual([{ path: "/r", distro: null, file: "src/a.ts", untracked: false }]);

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
        { termId: "restarted-term-9", data: "Regarding src/a.ts:2 (`TWO`): check\r" },
      ]);
    } finally {
      app.tabs = [];
    }
  });
});
