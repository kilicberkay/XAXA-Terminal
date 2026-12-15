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
    const rows = within(list).getAllByRole("button");
    expect(rows.map((b) => b.textContent?.replace(/\s+/g, " ").trim())).toEqual([
      "M src/a.ts Modified",
      "A logo.png Added",
      "R new.txt Renamed",
    ]);
    expect(rows[0].getAttribute("aria-current")).toBe("true");
    await within(dialog).findByText("Lines added: 1, removed: 1");
    within(dialog).getByRole("region", { name: "HEAD" });
    within(dialog).getByRole("region", { name: "Working tree" });
    within(dialog).getByText("Only the first 3 files are listed");
    expect(ipc.argsOf("git_changed_files")).toEqual([{ path: "/r", distro: "Ubuntu" }]);

    await fireEvent.click(rows[1]);
    await settle();
    await within(dialog).findByText("Binary file: no line comparison");
    await fireEvent.click(rows[2]);
    await settle();
    await within(dialog).findByText("File too large to compare (over 1 MB)");
    expect(ipc.argsOf("git_file_diff")).toEqual([
      { path: "/r", distro: "Ubuntu", file: "src/a.ts", orig: null },
      { path: "/r", distro: "Ubuntu", file: "logo.png", orig: null },
      { path: "/r", distro: "Ubuntu", file: "new.txt", orig: "old.txt" },
    ]);
    expect(rows[2].getAttribute("aria-current")).toBe("true");
    expectAccessibleNames(document.body);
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
});
