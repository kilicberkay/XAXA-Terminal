/**
 * Agent Cockpit & OSC 7501 Torture Tests:
 * - 600+ rapid OSC 7501 payloads, URL-safe & unpadded base64, adversarial/huge/malformed inputs
 * - Nested child shell vs root `done` precedence, LRU record eviction, ancestor `app` inheritance
 * - Multi-agent concurrent transitions across panes, tabs, and projects
 * - Task-scoped `agentReview` baseline survival across repeated `working -> blocked -> working` loops
 * - In-flight async races, pane moves between tabs, unborn repo first commit, zero-net/binary/reverted edits
 * - `projects.svelte` worktree nesting, `gitState` propagation, busy change-summary re-runs, and `peek` stress
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agentName,
  applyReport,
  countAgents,
  idleRecords,
  MSG_MAX,
  parseProgramStatus,
  recordsAgent,
  rollUp,
  STATUS_QUERY_REPLY,
  tabAgentState,
  type AgentState,
  type StatusRecords,
  type StatusReport,
} from "./agentStatus";
import {
  agentReview,
  clearAgentReview,
  computeReviewDelta,
  concurrentAgentsInRepo,
  formatAgentFeedback,
  handleAgentStateChange,
  migrateAgentReview,
  resetAgentReviews,
} from "./agentReview.svelte";
import { api, type GitChangeSummary, type GitFileStat, type GitHead, type GitSnapshot } from "./api";
import {
  app,
  applyStatusReport,
  clearAgentStatus,
  endAgentWork,
  markAgentSeen,
  movePaneToTab,
  openLocalIn,
  paneActions,
  setCommandResult,
  setPaneTerm,
  type Pane,
  type Tab,
} from "./app.svelte";
import { extractTailLines, paneTailLines } from "./peek";
import {
  folderHead,
  forceRefreshRepo,
  forgetRepoCache,
  groupProjects,
  HEAD_DEBOUNCE_MS,
  repoChanges,
  resetHeads,
  separateTab,
  worktreePanes,
} from "./projects.svelte";
import { clearMocks, mockApi } from "../components/test-utils";
import { deferred, settle, stubMatchMedia } from "./test-utils";

stubMatchMedia();

const EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

const b64Std = (text: string): string => btoa(String.fromCharCode(...new TextEncoder().encode(text)));
const b64UrlUnpadded = (text: string): string => b64Std(text).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const b64UrlPadded = (text: string): string => b64Std(text).replaceAll("+", "-").replaceAll("/", "_");

const dummyPaneActions = (text = "shell output\n") => ({
  clear: vi.fn(),
  reset: vi.fn(),
  jumpCommand: vi.fn(() => false),
  copyLastOutput: vi.fn(),
  hasCommands: vi.fn(() => false),
  text: vi.fn(async () => text),
  reattach: vi.fn(async () => {}),
});

beforeEach(() => {
  resetAgentReviews();
  resetHeads();
  paneActions.clear();
});

afterEach(async () => {
  await Promise.resolve();
  vi.useRealTimers();
  vi.restoreAllMocks();
  app.tabs.splice(0);
  app.order.splice(0);
  app.activeId = null;
  paneActions.clear();
  clearMocks();
  resetAgentReviews();
  resetHeads();
});

describe("OSC 7501 parser & record state machine torture", () => {
  it("survives a rapid burst of 600+ OSC 7501 payloads with standard, URL-safe & unpadded base64 and enforces LRU cap", () => {
    const records: StatusRecords = new Map();
    const cycle: readonly (AgentState)[] = ["working", "blocked", "working", "error", "done", "idle"];
    const kinds = ["permission", "question", "auth"] as const;
    // Strings crafted so base64 produces '+' and '/' (bytes 0xfb, 0xff) and lengths mod 4 in {0, 2, 3}
    const messages = [
      "?>?>>? Run `git push`?",
      "Build ünïcödé 日本語 🚀",
      "A",
      "AB",
      "ABC",
      "Apply 14 changes to prod?",
    ];

    let parsedCount = 0;
    let now = 10_000;

    // Seed root record first so we verify it is NEVER evicted under 600+ child churn
    const rootInit = parseProgramStatus("state=working:app=claude-code") as StatusReport;
    applyReport(records, rootInit, now);

    for (let i = 0; i < 600; i++) {
      now += 7;
      const state = cycle[i % cycle.length];
      const msgRaw = messages[i % messages.length];
      const enc = i % 3 === 0 ? b64UrlUnpadded(msgRaw) : i % 3 === 1 ? b64UrlPadded(msgRaw) : b64Std(msgRaw);
      // Mix root updates (every 5th) and 150 distinct child IDs (well past MAX_RECORDS = 64)
      const idPart = i % 5 === 0 ? "" : `:id=sub${i % 150}/step${i % 4}`;
      const kindPart = state === "blocked" ? `:kind=${kinds[i % kinds.length]}` : "";
      const appPart = i % 5 === 0 ? ":app=claude-code" : "";
      const payload = `state=${state}${appPart}${idPart}${kindPart}:msg=${enc}`;

      const report = parseProgramStatus(payload);
      expect(report, `payload #${i}: ${payload}`).not.toBeNull();
      expect(report).not.toBe("query");
      const r = report as StatusReport;
      expect(r.state).toBe(state);
      expect(r.msg).toBe(msgRaw);
      if (state === "blocked") expect(r.kind).toBe(kinds[i % kinds.length]);
      else expect(r.kind).toBeUndefined();

      applyReport(records, r, now);
      parsedCount++;

      // Invariant: record map NEVER exceeds 64 and NEVER evicts root ""
      expect(records.size).toBeLessThanOrEqual(64);
      expect(records.has("")).toBe(true);

      const active = recordsAgent(records);
      expect(active).not.toBeNull();
      expect(active!.app).toBe("claude-code");
      expect(active!.source).toBe("osc7501");
    }

    expect(parsedCount).toBe(600);
    expect(records.size).toBe(64);

    // LRU recency check: touch oldest remaining child, then add 62 new children -> touched child MUST survive
    const oldestChild = [...records.keys()].find((k) => k !== "")!;
    applyReport(records, parseProgramStatus(`state=idle:id=${oldestChild}`) as StatusReport, ++now);
    for (let j = 0; j < 62; j++) {
      applyReport(records, parseProgramStatus(`state=idle:id=fresh/c${j}`) as StatusReport, ++now);
    }
    expect(records.size).toBe(64);
    expect(records.has("")).toBe(true);
    expect(records.has(oldestChild)).toBe(true);
  });

  it("enforces exact protocol boundaries and rejects malformed, truncated, control-smuggling, and oversized payloads", () => {
    expect(parseProgramStatus("?")).toBe("query");
    expect(STATUS_QUERY_REPLY).toBe("\x1b]7501;?\x1b\\");
    expect(parseProgramStatus("?:foo=bar")).toBeNull();
    // Malformed pair `?` is skipped while valid pairs in the same report still count
    expect(parseProgramStatus("?:state=working")).toMatchObject({ state: "working" });

    // Total payload limit: 4096 accepted, 4097 rejected
    const exactBase = "state=working:x=";
    expect(parseProgramStatus(exactBase + "a".repeat(4096 - exactBase.length))).toMatchObject({ state: "working" });
    expect(parseProgramStatus(exactBase + "a".repeat(4097 - exactBase.length))).toBeNull();

    // Key length limit: 16 accepted, 17 rejected whole report
    expect(parseProgramStatus(`state=working:${"k".repeat(16)}=1`)).toMatchObject({ state: "working" });
    expect(parseProgramStatus(`state=working:${"k".repeat(17)}=1`)).toBeNull();

    // App length limit: 32 accepted, 33 rejected; prototype-pollution keys stay safe in agentName()
    expect(parseProgramStatus(`state=working:app=${"a".repeat(32)}`)).toMatchObject({ app: "a".repeat(32) });
    expect(parseProgramStatus(`state=working:app=${"a".repeat(33)}`)).toBeNull();
    expect(agentName("__proto__")).toBe("__proto__");
    expect(agentName("constructor")).toBe("constructor");
    expect(agentName("CLAUDE-CODE")).toBe("Claude Code");
    expect(agentName("AGY")).toBe("Antigravity");

    // ID limits: 8 segments OK, 9 segments rejected; 32-char segment OK, 33-char rejected; >128 chars rejected
    const ok8 = Array.from({ length: 8 }, (_, i) => `s${i}`).join("/");
    expect(parseProgramStatus(`state=idle:id=${ok8}`)).toMatchObject({ id: ok8 });
    expect(parseProgramStatus(`state=idle:id=${ok8}/s8`)).toBeNull();
    expect(parseProgramStatus(`state=idle:id=${"z".repeat(32)}`)).toMatchObject({ id: "z".repeat(32) });
    expect(parseProgramStatus(`state=idle:id=${"z".repeat(33)}`)).toBeNull();
    // 5 segments of 26 chars = 130 + 4 slashes = 134 > 128 -> rejected
    const over128 = Array.from({ length: 5 }, () => "a".repeat(26)).join("/");
    expect(parseProgramStatus(`state=idle:id=${over128}`)).toBeNull();
    for (const badId of ["/leading", "trailing/", "a//b", "a,b", "a=b"]) {
      expect(parseProgramStatus(`state=idle:id=${badId}`), badId).toBeNull();
    }

    // Decoded msg limit (2048 bytes OK -> clipped to MSG_MAX; 2049 bytes rejected)
    const msg2048 = b64Std("x".repeat(2048));
    const parsed2048 = parseProgramStatus(`state=done:msg=${msg2048}`) as StatusReport;
    expect(parsed2048).not.toBeNull();
    expect(Array.from(parsed2048.msg!)).toHaveLength(MSG_MAX);
    expect(parsed2048.msg!.endsWith("…")).toBe(true);
    expect(parseProgramStatus(`state=done:msg=${b64Std("x".repeat(2049))}`)).toBeNull();

    // Decoded title limit (192 bytes OK; 193 bytes rejected; encoded > 256 rejected)
    expect(parseProgramStatus(`state=working:title=${b64Std("t".repeat(192))}`)).not.toBeNull();
    expect(parseProgramStatus(`state=working:title=${b64Std("t".repeat(193))}`)).toBeNull();

    // Control characters (C0, DEL, C1) smuggled inside base64 MUST drop the whole report
    for (const badChar of ["\u0000", "\u0007", "\u001b", "\r", "\n", "\t", "\u007f", "\u0080", "\u009b"]) {
      expect(parseProgramStatus(`state=done:msg=${b64Std(`ok${badChar}bad`)}`), JSON.stringify(badChar)).toBeNull();
      expect(parseProgramStatus(`state=working:title=${b64Std(`ok${badChar}bad`)}`), JSON.stringify(badChar)).toBeNull();
    }

    // Truncated / broken base64 and invalid UTF-8 bytes
    for (const badB64 of ["a", "abc=", "====", "a=bc", "YWJj,ZA", btoa("\xff\xfe"), btoa("\xc0\xaf")]) {
      expect(parseProgramStatus(`state=done:msg=${badB64}`), badB64).toBeNull();
    }

    // Bidi overrides, zero-width chars, BOM stripped; line/paragraph separators become spaces; empty after strip omitted
    const tricky = "\u202e\u2066hello\u200b\ufeff\u2028world\u2029!\u2069";
    expect(parseProgramStatus(`state=done:msg=${b64UrlUnpadded(tricky)}`)).toMatchObject({ msg: "hello world !" });
    const invisibleOnly = parseProgramStatus(`state=done:msg=${b64Std("\u202e\u200b   \ufeff")}`) as StatusReport;
    expect(invisibleOnly.msg).toBeUndefined();
  });

  it("enforces nested child shell vs root done precedence, tie-breaking, ancestor app inheritance, seen dedup, and scoped clear", () => {
    const records: StatusRecords = new Map();
    const apply = (raw: string, now: number) => applyReport(records, parseProgramStatus(raw) as StatusReport, now);

    // Build deep hierarchy: root -> worker -> worker/shell -> worker/shell/dev & worker/shell2
    apply("state=working:app=claude-code", 100);
    apply(`state=working:id=worker/shell/dev:title=${b64UrlUnpadded("vite --port 5173")}`, 110);
    apply(`state=working:id=worker/shell2:title=${b64UrlUnpadded("tsc --watch")}`, 115);
    expect(recordsAgent(records)).toMatchObject({ app: "claude-code", state: "working", since: 100 });

    // Repeating root working preserves original `since`
    apply("state=working:app=claude-code", 150);
    expect(recordsAgent(records)?.since).toBe(100);

    // Root finishes -> root `done` (rank 3) MUST beat background child `working` (rank 4)
    apply(`state=done:app=claude-code:msg=${b64UrlUnpadded("Implemented auth")}`, 200);
    expect(recordsAgent(records)).toMatchObject({
      app: "claude-code",
      state: "done",
      msg: "Implemented auth",
      since: 200,
    });

    // User answers root `done` -> becomes idle with `seen` -> repeated identical `done` is ignored!
    idleRecords(records, ["done", "error"], true, 250);
    apply(`state=done:app=claude-code:msg=${b64UrlUnpadded("Implemented auth")}`, 260);
    // Background child `working` (most recently updated: worker/shell2) now surfaces with inherited root app + title fallback!
    expect(recordsAgent(records)).toMatchObject({
      app: "claude-code",
      state: "working",
      msg: "tsc --watch",
      since: 115,
    });

    // A NEW root `done` with different msg IS NOT suppressed by `seen`
    apply(`state=done:app=claude-code:msg=${b64UrlUnpadded("Tests fixed")}`, 300);
    expect(recordsAgent(records)).toMatchObject({ state: "done", msg: "Tests fixed", since: 300 });

    // Child `error` (rank 1) beats root `done` (rank 3) and root `working` (rank 2)
    apply(`state=error:id=worker/build:msg=${b64UrlUnpadded("Build failed")}`, 310);
    expect(recordsAgent(records)).toMatchObject({ app: "claude-code", state: "error", msg: "Build failed" });

    // Child `blocked` (rank 0) beats child `error` (rank 1)
    apply("state=blocked:id=worker/shell/dev:kind=permission", 320);
    expect(recordsAgent(records)).toMatchObject({ app: "claude-code", state: "blocked", kind: "permission" });

    // Tie-breaking: a newer `blocked` child with its own app wins over the older `blocked` child
    apply("state=blocked:id=other/auth:app=codex:kind=auth", 330);
    expect(recordsAgent(records)).toMatchObject({ app: "codex", state: "blocked", kind: "auth", since: 330 });

    // Scoped clear of `worker/shell` clears `worker/shell/dev`, NOT `worker/shell2`, NOT `worker/build`, NOT root
    apply("state=clear:id=worker/shell", 340);
    expect(records.has("worker/shell/dev")).toBe(false);
    expect(records.has("worker/shell2")).toBe(true);
    expect(records.has("worker/build")).toBe(true);
    expect(records.has("")).toBe(true);

    // Clear `other` -> child `error` (`worker/build`) surfaces again
    apply("state=clear:id=other", 350);
    expect(recordsAgent(records)).toMatchObject({ app: "claude-code", state: "error", msg: "Build failed" });

    // Root clear wipes all records
    apply("state=clear", 360);
    expect(records.size).toBe(0);
    expect(recordsAgent(records)).toBeNull();
  });
});

describe("Multi-agent cockpit concurrency, task-scoped review survival & pane moves", () => {
  it("tracks concurrent multi-agent transitions across panes, tabs, and repos with accurate roll-ups and counts", async () => {
    mockApi({
      git_snapshot: ({ path }) => ({
        root: String(path),
        head: "a".repeat(40),
        files: [],
        untracked: [],
        fingerprints: {},
      }),
    });

    // 3 tabs across 2 repos + 1 worktree
    openLocalIn(null, "/repos/api");
    const t1 = app.tabs[0];
    const p1 = t1.panes[0];

    openLocalIn(null, "/repos/api");
    const t2 = app.tabs[1];
    const p2 = t2.panes[0];

    openLocalIn(null, "/repos/web");
    const t3 = app.tabs[2];
    const p3 = t3.panes[0];

    // Add a second pane directly into t1 (same repo /repos/api) and into t3 (/repos/web)
    t1.panes.push({ ...p1, id: "pane-extra-api", localCwd: "/repos/api", agent: null, unread: false });
    t3.panes.push({ ...p3, id: "pane-extra-web", localCwd: "/repos/web", agent: null, unread: false });
    const p4 = t1.panes.at(-1)!;
    const p5 = t3.panes.at(-1)!;
    app.activeId = t1.id;
    t1.focusedPane = p1.id;

    // Drive concurrent state transitions
    applyStatusReport(p1, { id: "", state: "working", app: "claude-code" });
    applyStatusReport(p2, { id: "", state: "blocked", app: "codex", kind: "permission", msg: "Allow rm?" });
    applyStatusReport(p4, { id: "", state: "done", app: "aider" });
    applyStatusReport(p3, { id: "", state: "error", app: "gemini-cli", msg: "Rate limited" });
    applyStatusReport(p5, { id: "", state: "working", app: "opencode" });
    await settle(10);

    // Roll-ups & counts
    expect(tabAgentState(t1)).toBe("working"); // working > done
    expect(tabAgentState(t2)).toBe("blocked");
    expect(tabAgentState(t3)).toBe("error"); // error > working
    expect(countAgents(app.tabs)).toEqual({ blocked: 1, error: 1, working: 2, done: 1, idle: 0 });
    expect(rollUp(app.tabs.map((t) => tabAgentState(t)))).toBe("blocked");

    // Concurrent active (working + blocked) agents per repo
    expect(concurrentAgentsInRepo("/repos/api", null)).toBe(2); // p1 (working) + p2 (blocked); p4 is done -> excluded
    expect(concurrentAgentsInRepo("/repos/web", null)).toBe(1); // p5 (working); p3 is error -> excluded

    // Unfocused panes got unread=true; focused p1 did not
    expect(p1.unread).toBeFalsy();
    expect(p2.unread).toBe(true);
    expect(p3.unread).toBe(true);
    expect(p4.unread).toBe(true);

    // Command result fallback MUST NOT override OSC 7501 panes
    setCommandResult(p1, 1);
    expect(p1.agent?.state).toBe("working");
    expect(p1.agent?.source).toBe("osc7501");

    // markAgentSeen transitions done/error to idle and clears unread; leaves blocked/working untouched
    markAgentSeen(p3);
    expect(p3.agent?.state).toBe("idle");
    expect(p3.unread).toBe(false);
    markAgentSeen(p2);
    expect(p2.agent?.state).toBe("blocked");
    expect(p2.unread).toBe(false);

    // endAgentWork preserves unseen done/error while settling working/blocked
    applyStatusReport(p1, { id: "bg", state: "done", app: "claude-code" });
    endAgentWork(p1);
    expect(p1.agent?.state).toBe("done");

    // clearAgentStatus resets stuck working pane completely
    clearAgentStatus(p5);
    expect(p5.agent).toBeNull();
    expect(concurrentAgentsInRepo("/repos/web", null)).toBe(0);
  });

  it("preserves task-scoped agentReview baseline across 5 working -> blocked -> working approval loops", async () => {
    let snapIdx = 0;
    const snapshots: GitSnapshot[] = [
      // 0: Initial baseline at start of task
      { root: "/repo", head: "a".repeat(40), files: [{ path: "dirty.ts", insertions: 2, deletions: 0 }], untracked: [], fingerprints: { "dirty.ts": "base-fp" } },
      // 1..4: Previews on each blocked pause
      { root: "/repo", head: "a".repeat(40), files: [{ path: "dirty.ts", insertions: 2, deletions: 0 }, { path: "f1.ts", insertions: 5, deletions: 0 }], untracked: [], fingerprints: { "dirty.ts": "base-fp", "f1.ts": "fp1" } },
      { root: "/repo", head: "a".repeat(40), files: [{ path: "dirty.ts", insertions: 2, deletions: 0 }, { path: "f1.ts", insertions: 5, deletions: 0 }, { path: "f2.ts", insertions: 8, deletions: 1 }], untracked: [], fingerprints: { "dirty.ts": "base-fp", "f1.ts": "fp1", "f2.ts": "fp2" } },
      { root: "/repo", head: "a".repeat(40), files: [{ path: "dirty.ts", insertions: 2, deletions: 0 }, { path: "f1.ts", insertions: 5, deletions: 0 }, { path: "f2.ts", insertions: 8, deletions: 1 }, { path: "f3.ts", insertions: 3, deletions: 2 }], untracked: ["u1.txt"], fingerprints: { "dirty.ts": "base-fp", "f1.ts": "fp1", "f2.ts": "fp2", "f3.ts": "fp3", "u1.txt": "fpu1" } },
      { root: "/repo", head: "a".repeat(40), files: [{ path: "dirty.ts", insertions: 2, deletions: 0 }, { path: "f1.ts", insertions: 5, deletions: 0 }, { path: "f2.ts", insertions: 8, deletions: 1 }, { path: "f3.ts", insertions: 3, deletions: 2 }, { path: "f4.ts", insertions: 10, deletions: 0 }], untracked: ["u1.txt"], fingerprints: { "dirty.ts": "base-fp", "f1.ts": "fp1", "f2.ts": "fp2", "f3.ts": "fp3", "f4.ts": "fp4", "u1.txt": "fpu1" } },
      // 5: Final snapshot on done
      { root: "/repo", head: "a".repeat(40), files: [{ path: "dirty.ts", insertions: 2, deletions: 0 }, { path: "f1.ts", insertions: 5, deletions: 0 }, { path: "f2.ts", insertions: 8, deletions: 1 }, { path: "f3.ts", insertions: 3, deletions: 2 }, { path: "f4.ts", insertions: 10, deletions: 0 }, { path: "f5.ts", insertions: 4, deletions: 1 }], untracked: ["u1.txt"], fingerprints: { "dirty.ts": "base-fp", "f1.ts": "fp1", "f2.ts": "fp2", "f3.ts": "fp3", "f4.ts": "fp4", "f5.ts": "fp5", "u1.txt": "fpu1" } },
    ];
    mockApi({ git_snapshot: () => snapshots[Math.min(snapIdx++, snapshots.length - 1)] });

    openLocalIn(null, "/repo");
    const pane = app.tabs[0].panes[0];

    handleAgentStateChange(pane, null, "working");
    await settle(10);
    expect(snapIdx).toBe(1);

    for (let round = 1; round <= 4; round++) {
      handleAgentStateChange(pane, "working", "blocked");
      await settle(10);
      expect(snapIdx).toBe(1 + round);
      expect(agentReview(pane.id)?.files).toBeGreaterThanOrEqual(round);

      // Resuming from blocked MUST NOT capture a new baseline
      handleAgentStateChange(pane, "blocked", "working");
      await settle(10);
      expect(snapIdx).toBe(1 + round);
    }

    handleAgentStateChange(pane, "working", "done");
    await settle(10);
    expect(snapIdx).toBe(6);

    const finalDelta = agentReview(pane.id);
    expect(finalDelta).toMatchObject({
      files: 6, // f1..f5 + u1.txt (pre-existing unchanged dirty.ts excluded)
      insertions: 30,
      deletions: 4,
      base: null,
    });
    expect(new Set(finalDelta?.paths)).toEqual(new Set(["u1.txt", "f1.ts", "f2.ts", "f3.ts", "f4.ts", "f5.ts"]));
  });

  it("handles fast-agent synchronous working->done race, superseded finalize race, and blocked->error teardown", async () => {
    const baseDef = deferred<GitSnapshot>();
    const after1Def = deferred<GitSnapshot>();
    const base2Def = deferred<GitSnapshot>();
    const after2Def = deferred<GitSnapshot>();
    let call = 0;
    mockApi({
      git_snapshot: () => {
        call++;
        if (call === 1) return baseDef.promise;
        if (call === 2) return after1Def.promise;
        if (call === 3) return base2Def.promise;
        return after2Def.promise;
      },
    });

    openLocalIn(null, "/repo");
    const pane = app.tabs[0].panes[0];

    // 1. Ultra-fast agent: working -> done in the SAME tick before baseline resolves
    handleAgentStateChange(pane, null, "working");
    handleAgentStateChange(pane, "working", "done");
    // Resolve baseline -> finalizeReview must now kick off git_snapshot #2
    baseDef.resolve({ root: "/repo", head: "a".repeat(40), files: [], untracked: [] });
    await settle(10);
    expect(call).toBe(2);

    // 2. Before finalize #1 resolves, a NEW task starts (working) and finishes (done)!
    handleAgentStateChange(pane, "done", "working");
    base2Def.resolve({ root: "/repo", head: "a".repeat(40), files: [], untracked: [] });
    await settle(10);
    handleAgentStateChange(pane, "working", "done");
    after2Def.resolve({
      root: "/repo",
      head: "a".repeat(40),
      files: [{ path: "task2.ts", insertions: 9, deletions: 0 }],
      untracked: [],
    });
    await settle(10);

    // Now the stale finalize #1 resolves late — it MUST be ignored and NEVER clobber task2!
    after1Def.resolve({
      root: "/repo",
      head: "a".repeat(40),
      files: [{ path: "stale-task1.ts", insertions: 999, deletions: 0 }],
      untracked: [],
    });
    await settle(10);

    expect(agentReview(pane.id)).toMatchObject({
      files: 1,
      insertions: 9,
      paths: ["task2.ts"],
    });
  });

  it("migrates live baselines, review deltas, and OSC 7501 records cleanly when moving panes between tabs", async () => {
    let snapCall = 0;
    mockApi({
      term_attach: () => 1,
      git_snapshot: () =>
        ++snapCall === 1
          ? { root: "/repo", head: "a".repeat(40), files: [], untracked: [] }
          : {
              root: "/repo",
              head: "a".repeat(40),
              files: [{ path: "moved-edit.ts", insertions: 14, deletions: 2 }],
              untracked: [],
            },
    });

    openLocalIn(null, "/repo");
    const tab1 = app.tabs[0];
    const p1 = tab1.panes[0];
    setPaneTerm(p1, "term-move-1");
    paneActions.set(p1.id, dummyPaneActions("agent working...\n"));

    openLocalIn(null, "/other");
    const tab2 = app.tabs[1];

    // Start agent working on tab1 so baseline is captured
    applyStatusReport(p1, { id: "", state: "working", app: "claude-code" });
    await settle(10);
    expect(snapCall).toBe(1);

    // Move live pane from tab1 to tab2 MID-TASK
    const dest = await movePaneToTab(p1, tab1, tab2);
    expect(dest).toBe(tab2);
    const movedPane = tab2.panes.at(-1)!;
    expect(movedPane.id).not.toBe(p1.id);

    // Agent finishes on the destination tab -> review delta computes against the migrated baseline!
    applyStatusReport(movedPane, { id: "", state: "done", app: "claude-code" });
    await settle(10);
    expect(snapCall).toBe(2);
    expect(agentReview(p1.id)).toBeNull();
    expect(agentReview(movedPane.id)).toMatchObject({
      paneId: movedPane.id,
      files: 1,
      insertions: 14,
      deletions: 2,
      paths: ["moved-edit.ts"],
    });

    // Multi-hop migration preserves delta
    migrateAgentReview(movedPane.id, "hop-2");
    migrateAgentReview("hop-2", "hop-3");
    expect(agentReview(movedPane.id)).toBeNull();
    expect(agentReview("hop-2")).toBeNull();
    expect(agentReview("hop-3")).toMatchObject({ paneId: "hop-3", paths: ["moved-edit.ts"] });
  });

  it("migrates an in-flight pending baseline across pane move and handles blocked->error teardown", async () => {
    const baseDef = deferred<GitSnapshot>();
    let snapCall = 0;
    mockApi({
      git_snapshot: () => {
        snapCall++;
        if (snapCall === 1) return baseDef.promise;
        return {
          root: "/repo",
          head: "a".repeat(40),
          files: [{ path: "inflight-move.ts", insertions: 7, deletions: 1 }],
          untracked: [],
        };
      },
    });

    openLocalIn(null, "/repo");
    const pane = app.tabs[0].panes[0];

    // Start working (baseline snapshot still pending), then migrate before snapshot resolves
    handleAgentStateChange(pane, null, "working");
    migrateAgentReview(pane.id, "migrated-inflight");
    baseDef.resolve({ root: "/repo", head: "a".repeat(40), files: [], untracked: [] });
    await settle(10);

    // Transition migrated pane to blocked -> error: computes delta and drops baseline
    const migratedPane: Pane = { ...pane, id: "migrated-inflight" };
    handleAgentStateChange(migratedPane, "working", "blocked");
    await settle(10);
    expect(agentReview("migrated-inflight")).toMatchObject({
      paneId: "migrated-inflight",
      files: 1,
      insertions: 7,
      deletions: 1,
      paths: ["inflight-move.ts"],
    });

    handleAgentStateChange(migratedPane, "blocked", "error");
    await settle(10);
    expect(agentReview("migrated-inflight")).toMatchObject({
      files: 1,
      insertions: 7,
      deletions: 1,
    });
  });

  it("handles unborn repo first commit (EMPTY_TREE_SHA), zero-net edits, binary edits, shrunk diffs, reverts, and no-op runs", async () => {
    const diffStatCalls: string[] = [];
    let snapCall = 0;
    mockApi({
      git_snapshot: () =>
        ++snapCall === 1
          ? { root: "/unborn", head: null, files: [], untracked: [] }
          : { root: "/unborn", head: "b".repeat(40), files: [], untracked: [] },
      git_diff_stat: ({ base }) => {
        diffStatCalls.push(String(base));
        return [
          { path: "README.md", insertions: 12, deletions: 0 },
          { path: "logo.png", insertions: 0, deletions: 0 },
        ] satisfies GitFileStat[];
      },
    });

    openLocalIn(null, "/unborn");
    const pane = app.tabs[0].panes[0];
    handleAgentStateChange(pane, null, "working");
    await settle(10);
    handleAgentStateChange(pane, "working", "done");
    await settle(10);

    // Unborn first commit diffs against Git's built-in EMPTY_TREE_SHA
    expect(diffStatCalls).toEqual([EMPTY_TREE_SHA]);
    expect(agentReview(pane.id)).toMatchObject({
      base: EMPTY_TREE_SHA,
      files: 2,
      insertions: 12,
      deletions: 0,
      paths: ["README.md", "logo.png"],
    });

    // Direct computeReviewDelta torture: zero-net, binary, shrunk diff, full revert, untracked edits
    const before: GitSnapshot = {
      root: "/repo",
      head: "a".repeat(40),
      files: [
        { path: "zero-net.ts", insertions: 5, deletions: 5 },
        { path: "asset.bin", insertions: 0, deletions: 0 },
        { path: "shrunk.ts", insertions: 20, deletions: 5 },
        { path: "reverted.ts", insertions: 10, deletions: 3 },
        { path: "untouched.ts", insertions: 4, deletions: 1 },
      ],
      untracked: ["keep-same.txt", "edited-untracked.txt"],
      fingerprints: {
        "zero-net.ts": "fp-zn-1",
        "asset.bin": "fp-bin-1",
        "shrunk.ts": "fp-sh-1",
        "reverted.ts": "fp-rev-1",
        "untouched.ts": "fp-same",
        "keep-same.txt": "fp-u-same",
        "edited-untracked.txt": "fp-u-1",
      },
    };
    const after: GitSnapshot = {
      root: "/repo",
      head: "a".repeat(40),
      files: [
        { path: "zero-net.ts", insertions: 5, deletions: 5 }, // same counts, different fingerprint!
        { path: "asset.bin", insertions: 0, deletions: 0 }, // binary 0/0, different fingerprint!
        { path: "shrunk.ts", insertions: 8, deletions: 2 }, // shrunk by -12 ins -> +12 del, -3 del -> +3 ins
        // reverted.ts disappeared -> +3 ins, +10 del
        { path: "untouched.ts", insertions: 4, deletions: 1 }, // unchanged
      ],
      untracked: ["keep-same.txt", "edited-untracked.txt", "brand-new.txt"],
      fingerprints: {
        "zero-net.ts": "fp-zn-2",
        "asset.bin": "fp-bin-2",
        "shrunk.ts": "fp-sh-2",
        "untouched.ts": "fp-same",
        "keep-same.txt": "fp-u-same",
        "edited-untracked.txt": "fp-u-2",
        "brand-new.txt": "fp-u-3",
      },
    };
    const delta = computeReviewDelta(before, after);
    expect(new Set(delta.paths)).toEqual(
      new Set(["edited-untracked.txt", "brand-new.txt", "zero-net.ts", "asset.bin", "shrunk.ts", "reverted.ts"]),
    );
    expect(delta.files).toBe(6);
    expect(delta.insertions).toBe(6); // 3 from shrunk.ts deletions shrinking + 3 from reverted.ts
    expect(delta.deletions).toBe(22); // 12 from shrunk.ts insertions shrinking + 10 from reverted.ts

    // No-op delta yields zeros
    expect(computeReviewDelta(before, before)).toEqual({ insertions: 0, deletions: 0, files: 0, paths: [] });

    // Hostile feedback sanitization + snippet truncation (120 chars max)
    const hugeCode = "x".repeat(250);
    const feedback = formatAgentFeedback("dir/\x1b[31mfile\r\n.ts", 42, hugeCode, "fix\x00this\tnow\nplease");
    expect(feedback).not.toMatch(/[\r\n\u0000-\u001f\u007f]/);
    expect(feedback).toContain(`(\`${"x".repeat(120)}\`)`);
    expect(feedback.endsWith(": fix this now please")).toBe(true);

    clearAgentReview(pane.id);
    expect(agentReview(pane.id)).toBeNull();
  });
});

describe("Projects state machine, worktree nesting, change-summary races & peek stress", () => {
  it("nests linked worktrees under their parent repo, propagates gitState, handles busy change refreshes & .git removal", async () => {
    vi.useFakeTimers();
    const headMap: Record<string, GitHead | null> = {
      "/work/alpha": { root: "/work/alpha", branch: "main", sha: null, ahead: 1, behind: 0, worktreeOf: null, state: null },
      "/work/alpha-worktrees/feat-x": {
        root: "/work/alpha-worktrees/feat-x",
        branch: "feat/x",
        sha: null,
        ahead: 0,
        behind: 0,
        worktreeOf: "/work/alpha",
        state: "rebasing",
      },
      "/oss/alpha": { root: "/oss/alpha", branch: null, sha: "deadbee", ahead: null, behind: null, worktreeOf: null, state: "merging" },
    };
    const summaryDef1 = deferred<GitChangeSummary | null>();
    const summaryDef2 = deferred<GitChangeSummary | null>();
    let alphaSummaryCalls = 0;

    vi.spyOn(api, "gitHead").mockImplementation(async (p) => headMap[p] ?? null);
    vi.spyOn(api, "gitChangeSummary").mockImplementation(async (root) => {
      if (root === "/work/alpha") {
        alphaSummaryCalls++;
        if (alphaSummaryCalls === 1) return summaryDef1.promise;
        if (alphaSummaryCalls === 2) return summaryDef2.promise;
        throw new Error("transient timeout");
      }
      return { root, files: 1, untracked: 0, insertions: 3, deletions: 1, worktree: root.includes("worktrees"), conflicts: 0 };
    });

    openLocalIn(null, "/work/alpha");
    openLocalIn(null, "/oss/alpha");
    openLocalIn(null, "/work/alpha-worktrees/feat-x");
    const tabs = [...app.tabs];

    groupProjects(tabs);
    await settle(15);

    const grouped = groupProjects(tabs);
    // Worktree `feat-x` must be nested immediately after `/work/alpha` (before `/oss/alpha`)!
    expect(grouped.projects.map((p) => [p.cwd, p.worktreeOf ?? null, p.gitState ?? null, p.detached ?? false])).toEqual([
      ["/work/alpha", null, null, false],
      ["/work/alpha-worktrees/feat-x", "\n/work/alpha", "rebasing", false],
      ["/oss/alpha", null, "merging", true],
    ]);
    // Same basename `alpha` disambiguated by parent folder
    expect(grouped.projects[0].parent).toBe("work");
    expect(grouped.projects[2].parent).toBe("oss");

    // Mid-flight invalidation while summary #1 is busy queues summary #2 automatically!
    expect(alphaSummaryCalls).toBe(1);
    forceRefreshRepo("/work/alpha", null);
    summaryDef1.resolve({ root: "/work/alpha", files: 1, untracked: 0, insertions: 2, deletions: 0, worktree: false, conflicts: 0 });
    await settle(15);
    expect(alphaSummaryCalls).toBe(2);

    summaryDef2.resolve({ root: "/work/alpha", files: 3, untracked: 2, insertions: 15, deletions: 4, worktree: false, conflicts: 1 });
    await settle(15);
    expect(repoChanges("/work/alpha", null)).toMatchObject({ files: 3, untracked: 2, conflicts: 1 });

    // Transient error on call #3 MUST preserve last known good summary
    await vi.advanceTimersByTimeAsync(HEAD_DEBOUNCE_MS);
    forceRefreshRepo("/work/alpha", null);
    await settle(15);
    expect(alphaSummaryCalls).toBe(3);
    expect(repoChanges("/work/alpha", null)).toMatchObject({ files: 3, untracked: 2, conflicts: 1 });

    // Removing `.git` (head transitions to null) clears stale head & changes
    headMap["/work/alpha"] = null;
    await vi.advanceTimersByTimeAsync(HEAD_DEBOUNCE_MS);
    forceRefreshRepo("/work/alpha", null);
    await settle(15);
    expect(folderHead("/work/alpha", null)).toBeNull();
    expect(repoChanges("/work/alpha", null)).toBeNull();

    // forgetRepoCache clears a removed worktree cleanly
    forgetRepoCache("/work/alpha-worktrees/feat-x", null);
    expect(repoChanges("/work/alpha-worktrees/feat-x", null)).toBeNull();
  });

  it("matches worktreePanes strictly by directory boundary and WSL distro namespace", () => {
    openLocalIn(null, "/work/wt");
    openLocalIn(null, "/work/wt/sub/deep");
    openLocalIn(null, "/work/wt-sibling");
    openLocalIn("wsl:Ubuntu", "/work/wt");
    openLocalIn("wsl:Debian", "/work/wt");
    openLocalIn(null, "/work/wt");
    app.tabs.at(-1)!.panes[0].remoteHost = "prod-01";

    const nativeHits = worktreePanes("/work/wt", null, app.tabs);
    expect(nativeHits.map((r) => r.pane.localCwd)).toEqual(["/work/wt", "/work/wt/sub/deep"]);

    // Case-insensitive distro match, isolated from Debian and native host
    const ubuntuHits = worktreePanes("/work/wt", "ubuntu", app.tabs);
    expect(ubuntuHits).toHaveLength(1);
    expect(ubuntuHits[0].tab.shell).toBe("wsl:Ubuntu");
  });

  it("separates mixed multi-project tabs while preserving Other panes", async () => {
    mockApi({ term_attach: () => 1 });
    vi.spyOn(api, "gitHead").mockResolvedValue(null);

    openLocalIn(null, "/proj/one");
    const mixed = app.tabs[0];
    const pOne = mixed.panes[0];
    const pTwo: Pane = { ...pOne, id: "pane-two", localCwd: "/proj/two", termId: "t-two" };
    const pOther: Pane = { ...pOne, id: "pane-other", localCwd: null, termId: "t-other" };
    setPaneTerm(pOne, "t-one");
    mixed.panes.push(pTwo, pOther);
    for (const p of mixed.panes) paneActions.set(p.id, dummyPaneActions());

    const { projects } = groupProjects(app.tabs);
    await separateTab(mixed, projects);

    // /proj/one and Other stay in `mixed`; /proj/two moved into its own new tab
    expect(mixed.panes.map((p) => p.localCwd)).toEqual(["/proj/one", null]);
    expect(app.tabs).toHaveLength(2);
    expect(app.tabs[1].panes.map((p) => p.localCwd)).toEqual(["/proj/two"]);
  });

  it("strips dense CSI/OSC/BEL/ST ANSI sequences across 5000 terminal lines in extractTailLines & paneTailLines", () => {
    const lines: string[] = [];
    for (let i = 0; i < 5000; i++) {
      const osc7 = `\x1b]7;file://host/repo\x07`;
      const osc7501 = `\x1b]7501;state=working:app=claude-code\x1b\\`;
      const csi = `\x1b[38;5;208mstep ${i}\x1b[0m   `;
      lines.push(i % 7 === 0 ? "   \t  " : `${osc7}${osc7501}${csi}`);
    }
    const raw = lines.join("\r\n");
    const tail = extractTailLines(raw, 20);
    expect(tail).toHaveLength(20);
    expect(tail.at(-1)).toBe("step 4999");
    expect(tail.every((l) => !l.includes("\x1b") && !l.endsWith(" "))).toBe(true);

    paneActions.set("peek-stress", {
      ...dummyPaneActions(),
      recentText: () => raw,
    });
    expect(paneTailLines("peek-stress", 5)).toEqual(tail.slice(-5));
  });

  it("rejects malformed OSC 7501 id=/state= pairs instead of retargeting root and keeps in-flight review baseline across pane move + source unmount", async () => {
    expect(parseProgramStatus("state=clear:id=worker/$1")).toBeNull();
    expect(parseProgramStatus("state=done:id=sub task")).toBeNull();
    expect(parseProgramStatus("state=bad$state:id=child")).toBeNull();

    mockApi({ term_attach: () => 1 });
    const baseDeferred = deferred<GitSnapshot | null>();
    let snapCall = 0;
    vi.spyOn(api, "gitSnapshot").mockImplementation(() => {
      snapCall++;
      if (snapCall === 1) return baseDeferred.promise;
      return Promise.resolve({
        root: "/repo/move-race",
        head: "abc1234",
        files: [{ path: "src/app.ts", insertions: 12, deletions: 2, binary: false, untracked: false, fingerprint: "fp-after" }],
        untracked: [],
      });
    });

    openLocalIn(null, "/repo/move-race");
    openLocalIn(null, "/repo/other");
    const srcTab = app.tabs[0];
    const dstTab = app.tabs[1];
    const pane = srcTab.panes[0];
    const oldId = pane.id;
    setPaneTerm(pane, "t-move-race");
    paneActions.set(oldId, dummyPaneActions());

    handleAgentStateChange(pane, null, "working");
    const movedTab = await movePaneToTab(pane, srcTab, dstTab);
    expect(movedTab).not.toBeNull();
    const movedPane = movedTab!.panes.at(-1)!;
    const newId = movedPane.id;
    // Simulate the source TerminalPane unmounting while captureBaseline's gitSnapshot is still in flight
    clearAgentReview(oldId);

    baseDeferred.resolve({
      root: "/repo/move-race",
      head: "abc1234",
      files: [],
      untracked: [],
    });
    await settle(15);

    handleAgentStateChange(movedPane, "working", "done");
    await settle(15);
    expect(agentReview(newId)).toMatchObject({ paneId: newId, files: 1, insertions: 12, deletions: 2 });
  });
});
