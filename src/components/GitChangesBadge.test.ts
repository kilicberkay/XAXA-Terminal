// Uncommitted changes: read with the HEAD lookups of the Projects view, shown as a badge in the project header
import { render } from "@testing-library/svelte";
import { flushSync } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, type GitChangeSummary, type GitHead } from "../lib/api";
import { folderHead, refreshHead, repoChanges, resetHeads } from "../lib/projects.svelte";
import GitChangesBadge from "./GitChangesBadge.svelte";

const HEAD: GitHead = { root: "/r", branch: "main", sha: null, ahead: null, behind: null };
const summary = (o: Partial<GitChangeSummary> = {}): GitChangeSummary => ({
  root: "/r",
  files: 2,
  untracked: 1,
  insertions: 42,
  deletions: 7,
  worktree: false,
  ...o,
});
const settle = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
  flushSync();
};

let read: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  resetHeads();
  vi.spyOn(api, "gitHead").mockImplementation(async (path) => (path.startsWith("/r") ? HEAD : null));
  read = vi.spyOn(api, "gitChangeSummary").mockImplementation(async () => summary());
});
afterEach(() => vi.restoreAllMocks());

describe("uncommitted changes", () => {
  it("are read for the repository root with its HEAD lookup, one read at a time per repository", async () => {
    folderHead("/r/src", null);
    await settle();
    expect(read.mock.calls).toEqual([["/r", null, true]]);
    expect(repoChanges("/r", null)).toEqual(summary());
    // A slow repository: another folder's lookup does not start a second read, even after a prompt asked for one
    let finish!: (s: GitChangeSummary) => void;
    read.mockImplementation(() => new Promise((r) => (finish = r)));
    refreshHead("/r/src", null);
    folderHead("/r/a", null);
    await settle();
    refreshHead("/r/src", null);
    folderHead("/r/b", null);
    await settle();
    expect(read).toHaveBeenCalledTimes(2);
    finish(summary({ files: 0 }));
    await settle();
    expect(repoChanges("/r", null)?.files).toBe(0);
  });

  it("nothing is read outside a repository; a failed read is unknown", async () => {
    folderHead("/tmp", null);
    await settle();
    expect(read).not.toHaveBeenCalled();
    read.mockRejectedValue("err.git.timeout");
    folderHead("/r", null);
    await settle();
    expect(repoChanges("/r", null)).toBeNull();
  });
});

describe("GitChangesBadge", () => {
  const text = (el: Element) => el.textContent?.replace(/\s+/g, " ").trim();

  it("shows files and lines with an accessible label once known", async () => {
    const { container } = render(GitChangesBadge, { root: "/r", distro: null });
    expect(text(container)).toBe("");
    folderHead("/r", null);
    await settle();
    const label = "Uncommitted changes — files: 3, lines added: 42, removed: 7";
    expect(container.querySelector("[title]")?.getAttribute("title")).toBe(label);
    expect(container.querySelector(".sr-only")?.textContent).toBe(label);
    expect(text(container)).toBe(`3 files +42 −7 ${label}`);
  });

  it("conflicts are in the accessible label, not only in the hidden !n mark", async () => {
    read.mockResolvedValue({ ...summary(), conflicts: 2 });
    const { container } = render(GitChangesBadge, { root: "/r", distro: null });
    folderHead("/r", null);
    await settle();
    const label = "Uncommitted changes — files: 3, lines added: 42, removed: 7 · Conflict: 2";
    expect(container.querySelector("[title]")?.getAttribute("title")).toBe(label);
    expect(container.querySelector(".sr-only")?.textContent).toBe(label);
    expect(text(container)).toBe(`3 files +42 −7 !2 ${label}`);
  });

  it("only untracked files: no line counts; clean: nothing", async () => {
    read.mockResolvedValue(summary({ files: 0, untracked: 1, insertions: 0, deletions: 0 }));
    const first = render(GitChangesBadge, { root: "/r", distro: null });
    folderHead("/r", null);
    await settle();
    expect(text(first.container)).toMatch(/^1 file Uncommitted/);
    first.unmount();
    resetHeads();
    read.mockResolvedValue(summary({ files: 0, untracked: 0, insertions: 0, deletions: 0 }));
    const { container } = render(GitChangesBadge, { root: "/r", distro: null });
    folderHead("/r", null);
    await settle();
    expect(repoChanges("/r", null)?.files).toBe(0);
    expect(text(container)).toBe("");
  });
});
