import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agentReview,
  clearAgentReview,
  computeReviewDelta,
  formatAgentFeedback,
  handleAgentStateChange,
  migrateAgentReview,
  resetAgentReviews,
} from "./agentReview.svelte";
import type { GitSnapshot } from "./api";
import {
  app,
  applySignalAgent,
  cancelPaneCommand,
  closePane,
  COMMAND_OUTPUT_SETTLE_MS,
  COMMAND_READY_FALLBACK_MS,
  notifyPaneReady,
  openLocalIn,
  queuePaneCommand,
  setPaneTerm,
  setProcessAgent,
} from "./app.svelte";
import { clearMocks, mockApi } from "../components/test-utils";

const settle = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
};

beforeEach(() => {
  resetAgentReviews();
});

afterEach(() => {
  vi.useRealTimers();
  app.tabs.splice(0);
  app.order.splice(0);
  clearMocks();
  resetAgentReviews();
});

describe("computeReviewDelta & formatAgentFeedback", () => {
  it("subtracts pre-existing dirty baseline and counts only agent edits and new untracked files", () => {
    const before: GitSnapshot = {
      root: "/repo",
      head: "a".repeat(40),
      files: [
        { path: "dirty.ts", insertions: 10, deletions: 2 },
        { path: "edited.ts", insertions: 5, deletions: 1 },
      ],
      untracked: ["preexisting.txt"],
    };
    const after: GitSnapshot = {
      root: "/repo",
      head: "a".repeat(40),
      files: [
        { path: "dirty.ts", insertions: 10, deletions: 2 }, // unchanged from baseline
        { path: "edited.ts", insertions: 18, deletions: 4 }, // +13 -3
        { path: "added.ts", insertions: 20, deletions: 0 }, // +20 -0
      ],
      untracked: ["preexisting.txt", "new.txt"], // 1 new untracked
    };
    expect(computeReviewDelta(before, after)).toEqual({
      insertions: 33,
      deletions: 3,
      files: 3,
      paths: ["new.txt", "edited.ts", "added.ts"],
    });
  });

  it("uses committedDiff when HEAD moves during the agent run", () => {
    const before: GitSnapshot = {
      root: "/repo",
      head: "a".repeat(40),
      files: [],
      untracked: [],
    };
    const after: GitSnapshot = {
      root: "/repo",
      head: "b".repeat(40),
      files: [],
      untracked: [],
    };
    const committed = [{ path: "src/app.ts", insertions: 42, deletions: 7 }];
    expect(computeReviewDelta(before, after, committed)).toEqual({
      insertions: 42,
      deletions: 7,
      files: 1,
      paths: ["src/app.ts"],
    });
  });

  it("formats agent feedback as a single clean line without control characters", () => {
    expect(formatAgentFeedback("src/a.ts", 12, "  const x = 1;\n", "rename\nto count")).toBe(
      'Regarding src/a.ts:12 ("const x = 1;"): rename to count',
    );
    expect(formatAgentFeedback("src/a.ts", 5, "", "")).toBe("Please check src/a.ts:5");
    // Code from the diff is no command substitution, operator or open quote should it reach a shell
    expect(formatAgentFeedback("a.sh", 3, 'echo "`id`" $(whoami) | tee x \\', "")).toBe(
      `Please check a.sh:3 ("echo ''id'' $ (whoami) | tee x")`,
    );
  });
});

describe("agentReview lifecycle", () => {
  it("captures read-only baseline on working and computes delta on done", async () => {
    let call = 0;
    mockApi({
      git_snapshot: () =>
        ++call === 1
          ? { root: "/repo", head: "a".repeat(40), files: [], untracked: [] }
          : {
              root: "/repo",
              head: "a".repeat(40),
              files: [{ path: "src/x.ts", insertions: 12, deletions: 3 }],
              untracked: [],
            },
    });
    openLocalIn(null, "/repo");
    const pane = app.tabs[0].panes[0];
    handleAgentStateChange(pane, null, "working");
    await settle();
    expect(agentReview(pane.id)).toBeNull();

    handleAgentStateChange(pane, "working", "done");
    await settle();
    expect(agentReview(pane.id)).toMatchObject({
      paneId: pane.id,
      root: "/repo",
      insertions: 12,
      deletions: 3,
      files: 1,
      base: null,
      paths: ["src/x.ts"],
    });

    clearAgentReview(pane.id);
    expect(agentReview(pane.id)).toBeNull();
  });

  it("reviews the first task of an agent known only by its process, which never reports working", async () => {
    let call = 0;
    mockApi({
      git_snapshot: () => ({
        root: "/repo",
        head: "a".repeat(40),
        files: ++call === 1 ? [] : [{ path: "src/x.ts", insertions: 4, deletions: 1 }],
        untracked: [],
      }),
    });
    openLocalIn(null, "/repo");
    const pane = app.tabs[0].panes[0];
    setProcessAgent(pane, "pi");
    await settle();
    applySignalAgent(pane, "done");
    await settle();
    expect(agentReview(pane.id)).toMatchObject({ insertions: 4, deletions: 1, paths: ["src/x.ts"] });
  });

  it("reviews a committing agent against its baseline commit, leaving out files it did not touch", async () => {
    let call = 0;
    mockApi({
      git_snapshot: () =>
        ++call === 1
          ? { root: "/repo", head: "a".repeat(40), files: [], untracked: ["shots.html"] }
          : { root: "/repo", head: "b".repeat(40), files: [], untracked: ["shots.html"] },
      git_diff_stat: () => [
        { path: "src/a.ts", insertions: 5, deletions: 3 },
        { path: "src/b.ts", insertions: 2, deletions: 0 },
      ],
    });
    openLocalIn(null, "/repo");
    const pane = app.tabs[0].panes[0];
    handleAgentStateChange(pane, null, "working");
    await settle();
    handleAgentStateChange(pane, "working", "done");
    await settle();
    expect(agentReview(pane.id)).toMatchObject({
      insertions: 7,
      deletions: 3,
      files: 2,
      base: "a".repeat(40),
      paths: ["src/a.ts", "src/b.ts"],
    });
  });

  it("sanitizes control characters and newlines from hostile filenames in formatAgentFeedback", () => {
    const out = formatAgentFeedback("evil\r\n\x1b[31mfile.ts", 12, "const x = 1;\n", "check\r\nthis");
    expect(out).not.toMatch(/[\r\n\u0000-\u001f\u007f]/);
    expect(out).toContain("evil [31mfile.ts:12");
  });

  it("preserves original task baseline across working -> blocked -> working -> done", async () => {
    let call = 0;
    const snaps: GitSnapshot[] = [
      { root: "/repo", head: "a".repeat(40), files: [], untracked: [] },
      { root: "/repo", head: "a".repeat(40), files: [{ path: "src/a.ts", insertions: 10, deletions: 0 }], untracked: [] },
      { root: "/repo", head: "a".repeat(40), files: [{ path: "src/a.ts", insertions: 10, deletions: 0 }, { path: "src/b.ts", insertions: 5, deletions: 2 }], untracked: [] },
    ];
    mockApi({ git_snapshot: () => snaps[Math.min(call++, snaps.length - 1)] });
    openLocalIn(null, "/repo");
    const pane = app.tabs[0].panes[0];
    handleAgentStateChange(pane, null, "working");
    await settle();
    expect(call).toBe(1);
    handleAgentStateChange(pane, "working", "blocked");
    await settle();
    expect(call).toBe(2); // preview snapshot while blocked, keeping original baseline
    // Resuming after approval must NOT take a new baseline snapshot
    handleAgentStateChange(pane, "blocked", "working");
    await settle();
    expect(call).toBe(2);
    handleAgentStateChange(pane, "working", "done");
    await settle();
    expect(call).toBe(3);
    expect(agentReview(pane.id)).toMatchObject({
      files: 2,
      insertions: 15,
      deletions: 2,
      paths: ["src/a.ts", "src/b.ts"],
    });
  });

  it("detects zero-net edits, reverted files, shrunk diffs, and edits to pre-existing untracked files via fingerprints", () => {
    const before: GitSnapshot = {
      root: "/repo",
      head: "a".repeat(40),
      files: [
        { path: "src/same-count.ts", insertions: 3, deletions: 1 },
        { path: "src/shrunk.ts", insertions: 10, deletions: 0 },
        { path: "src/reverted.ts", insertions: 4, deletions: 2 },
      ],
      untracked: ["notes.txt"],
      fingerprints: {
        "src/same-count.ts": "fp-old-1",
        "src/shrunk.ts": "fp-old-2",
        "src/reverted.ts": "fp-old-3",
        "notes.txt": "fp-old-4",
      },
    };
    const after: GitSnapshot = {
      root: "/repo",
      head: "a".repeat(40),
      files: [
        { path: "src/same-count.ts", insertions: 3, deletions: 1 },
        { path: "src/shrunk.ts", insertions: 4, deletions: 0 },
      ],
      untracked: ["notes.txt"],
      fingerprints: {
        "src/same-count.ts": "fp-new-1",
        "src/shrunk.ts": "fp-new-2",
        "notes.txt": "fp-new-4",
      },
    };
    const delta = computeReviewDelta(before, after, null);
    expect(new Set(delta?.paths)).toEqual(new Set(["src/same-count.ts", "src/shrunk.ts", "src/reverted.ts", "notes.txt"]));
  });

  it("migrates stored review and baseline when a pane moves to a new id", async () => {
    let n = 0;
    mockApi({
      git_snapshot: () =>
        ++n === 1
          ? { root: "/repo", head: "a".repeat(40), files: [], untracked: [] }
          : { root: "/repo", head: "a".repeat(40), files: [{ path: "src/x.ts", insertions: 3, deletions: 1 }], untracked: [] },
    });
    openLocalIn(null, "/repo");
    const pane = app.tabs[0].panes[0];
    handleAgentStateChange(pane, null, "working");
    await settle();
    handleAgentStateChange(pane, "working", "done");
    await settle();
    expect(agentReview(pane.id)?.paths).toEqual(["src/x.ts"]);
    migrateAgentReview(pane.id, "moved-pane-id");
    expect(agentReview(pane.id)).toBeNull();
    expect(agentReview("moved-pane-id")?.paths).toEqual(["src/x.ts"]);
  });
});

describe("prompt-aware command sender", () => {
  it("waits for OSC 133;A, settles on initial output, falls back on timeout, and cancels on pane close", async () => {
    vi.useFakeTimers();
    const ipc = mockApi({ term_write: () => null });

    // 1. Prompt readiness (OSC 133;A) flushes immediately
    openLocalIn(null, "/a");
    const p1 = app.tabs.at(-1)!.panes[0];
    queuePaneCommand(p1, "claude");
    setPaneTerm(p1, "t1");
    expect(ipc.argsOf("term_write")).toEqual([]);
    notifyPaneReady(p1, "prompt");
    expect(ipc.argsOf("term_write")).toEqual([{ termId: "t1", data: "claude\r" }]);

    // 2. Initial output flushes after short settle delay
    openLocalIn(null, "/b");
    const p2 = app.tabs.at(-1)!.panes[0];
    queuePaneCommand(p2, "codex");
    setPaneTerm(p2, "t2");
    notifyPaneReady(p2, "output");
    expect(ipc.argsOf("term_write").length).toBe(1);
    vi.advanceTimersByTime(COMMAND_OUTPUT_SETTLE_MS);
    expect(ipc.argsOf("term_write").at(-1)).toEqual({ termId: "t2", data: "codex\r" });

    // 3. Fallback timeout fires if shell emits neither
    openLocalIn(null, "/c");
    const p3 = app.tabs.at(-1)!.panes[0];
    queuePaneCommand(p3, "claude --continue");
    setPaneTerm(p3, "t3");
    vi.advanceTimersByTime(COMMAND_READY_FALLBACK_MS - 10);
    expect(ipc.argsOf("term_write").length).toBe(2);
    vi.advanceTimersByTime(20);
    expect(ipc.argsOf("term_write").at(-1)).toEqual({ termId: "t3", data: "claude --continue\r" });

    // 4. Closing the pane cancels the queued command
    openLocalIn(null, "/d");
    const tab4 = app.tabs.at(-1)!;
    const p4 = tab4.panes[0];
    queuePaneCommand(p4, "claude");
    setPaneTerm(p4, "t4");
    closePane(tab4, p4.id);
    vi.advanceTimersByTime(COMMAND_READY_FALLBACK_MS + 100);
    expect(ipc.argsOf("term_write").length).toBe(3);

    cancelPaneCommand(p1.id);
    cancelPaneCommand(p2.id);
    cancelPaneCommand(p3.id);
  });
});

describe("the Projects badge after an agent's work", () => {
  it("takes the changes from the review's snapshot; without a baseline the folder is read", async () => {
    const { repoChanges, folderHead, resetHeads } = await import("./projects.svelte");
    resetHeads();
    const change = (files: number) =>
      ({ root: "/repo", files, untracked: 0, insertions: files, deletions: 0, worktree: false, conflicts: 0 });
    let n = 0;
    const ipc = mockApi({
      git_snapshot: () => ({ root: "/repo", head: "a".repeat(40), files: [], untracked: [], summary: change(++n) }),
      git_change_summary: () => change(9),
      git_head: () => ({ root: "/repo", branch: "main", sha: null, ahead: null, behind: null }),
    });
    openLocalIn(null, "/repo");
    const pane = app.tabs[0].panes[0];
    folderHead("/repo", null);
    await settle();
    await settle();
    const reads = ipc.argsOf("git_change_summary").length;
    handleAgentStateChange(pane, null, "working");
    await settle();
    handleAgentStateChange(pane, "working", "done");
    await settle();
    await settle();
    expect(repoChanges("/repo", null)?.files).toBe(2);
    expect(ipc.argsOf("git_change_summary")).toHaveLength(reads);
    resetHeads();
  });
});
