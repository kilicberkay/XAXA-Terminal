// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  applyReport,
  countAgents,
  idleRecords,
  MSG_MAX,
  parseProgramStatus,
  recordsAgent,
  rollUp,
  tabAgentState,
  type PaneAgent,
  type StatusRecords,
  type StatusReport,
} from "./agentStatus";

const agent = (state: PaneAgent["state"]): PaneAgent => ({ app: "claude", state, since: 0, source: "osc7501" });

describe("agentStatus", () => {
  it("rolls up to the most urgent state", () => {
    expect(rollUp(["idle", "working", "blocked", "done"])).toBe("blocked");
    expect(rollUp(["done", "error", "working"])).toBe("error");
    expect(rollUp([null, undefined])).toBeNull();
  });

  it("ignores panes without an agent", () => {
    expect(tabAgentState({ panes: [{}, { agent: null }, { agent: agent("done") }] })).toBe("done");
    expect(tabAgentState({ panes: [{}] })).toBeNull();
  });

  it("counts panes per state", () => {
    const tabs = [{ panes: [{ agent: agent("blocked") }, {}] }, { panes: [{ agent: agent("blocked") }, { agent: agent("working") }] }];
    expect(countAgents(tabs)).toEqual({ blocked: 2, error: 0, working: 1, done: 0, idle: 0 });
  });
});

const b64 = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));

describe("OSC 7501 parser", () => {
  it("reads Codex reports, the feature query and clear", () => {
    expect(parseProgramStatus("?")).toBe("query");
    expect(parseProgramStatus("state=working:app=codex")).toEqual({ id: "", state: "working", app: "codex" });
    expect(parseProgramStatus("state=blocked:app=codex:kind=permission:id=startup/trust")).toEqual({
      id: "startup/trust",
      state: "blocked",
      app: "codex",
      kind: "permission",
    });
    expect(parseProgramStatus("state=clear")).toEqual({ id: "", state: "clear", app: null });
  });

  it("decodes msg as plain text: padding optional, invisible formatting removed, clipped", () => {
    const msg = b64("Apply 3 to add?");
    expect(parseProgramStatus(`state=blocked:kind=permission:app=terraform:msg=${msg}`)).toMatchObject({
      msg: "Apply 3 to add?",
    });
    expect(parseProgramStatus(`state=done:msg=${b64("ok").replace(/=+$/, "")}`)).toMatchObject({ msg: "ok" });
    expect(parseProgramStatus(`state=done:msg=${b64("a\u202eb\u200bc")}`)).toMatchObject({ msg: "abc" });
    expect(parseProgramStatus(`state=done:msg=${b64("one\u2028two\u2029three")}`)).toMatchObject({ msg: "one two three" });
    const long = parseProgramStatus(`state=done:msg=${b64("ü".repeat(500))}`) as StatusReport;
    expect(Array.from(long.msg!)).toHaveLength(MSG_MAX);
    expect(long.msg!.endsWith("…")).toBe(true);
  });

  it("drops the whole report for control characters, bad base64, invalid UTF-8 or broken limits", () => {
    expect(parseProgramStatus(`state=done:msg=${b64("line\nbreak")}`)).toBeNull();
    expect(parseProgramStatus(`state=done:msg=${b64("\u0085")}`)).toBeNull();
    expect(parseProgramStatus("state=done:msg=@@@")).toMatchObject({ state: "done" }); // outside the value set: pair skipped
    expect(parseProgramStatus("state=done:msg=a")).toBeNull();
    expect(parseProgramStatus(`state=done:msg=${btoa("\xff\xfe")}`)).toBeNull();
    expect(parseProgramStatus(`state=done:title=${b64("\t")}`)).toBeNull();
    expect(parseProgramStatus(`state=done:msg=${"A".repeat(2736)}`)).toBeNull();
    expect(parseProgramStatus(`state=done:app=${"a".repeat(33)}`)).toBeNull();
    // The spec's 16-byte key limit applies to unknown keys too ("a report that breaks a limit is discarded whole")
    expect(parseProgramStatus(`state=done:abcdefghijklmnopq=1`)).toBeNull();
    expect(parseProgramStatus(`state=done:x=${"A".repeat(4100)}`)).toBeNull();
  });

  it("ignores unknown states and bad ids; skips malformed pairs, unknown keys and bad kinds", () => {
    expect(parseProgramStatus("state=sleeping")).toBeNull();
    expect(parseProgramStatus("app=codex")).toBeNull();
    expect(parseProgramStatus("")).toBeNull();
    expect(parseProgramStatus("state=idle:id=a//b")).toBeNull();
    expect(parseProgramStatus(`state=idle:id=${"a/".repeat(8)}a`)).toBeNull();
    expect(parseProgramStatus(" state = working : nonsense : future=1 : app=claude:app=codex")).toEqual({
      id: "",
      state: "working",
      app: "codex",
    });
    expect(parseProgramStatus("state=blocked:kind=coffee")).toEqual({ id: "", state: "blocked", app: null });
    expect(parseProgramStatus("state=working:kind=permission")).toEqual({ id: "", state: "working", app: null });
    expect(parseProgramStatus("state=idle:app=a,b")).toEqual({ id: "", state: "idle", app: null });
  });
});

describe("OSC 7501 records", () => {
  const apply = (records: StatusRecords, data: string) => applyReport(records, parseProgramStatus(data) as StatusReport);

  it("the most urgent record wins; a child takes its app from the nearest ancestor; clear removes children", () => {
    const records: StatusRecords = new Map();
    apply(records, "state=idle:app=codex");
    apply(records, "state=blocked:id=startup/trust:kind=permission");
    expect(recordsAgent(records, 5)).toEqual({ app: "codex", state: "blocked", kind: "permission", since: 5, source: "osc7501" });
    apply(records, "state=clear:id=startup");
    expect(recordsAgent(records)?.state).toBe("idle");
    apply(records, "state=clear");
    expect(records.size).toBe(0);
    expect(recordsAgent(records)).toBeNull();
    expect(recordsAgent(undefined)).toBeNull();
  });

  it("a report replaces its record whole; at most 64 records, the least recently updated child goes, never the root", () => {
    const records: StatusRecords = new Map();
    apply(records, "state=blocked:app=claude:kind=question");
    apply(records, "state=working");
    expect(recordsAgent(records)).toMatchObject({ app: null, state: "working" });
    for (let i = 0; i < 70; i++) apply(records, `state=idle:id=w${i}`);
    expect(records.size).toBe(64);
    expect(records.has("")).toBe(true);
    expect(records.has("w6")).toBe(false);
    expect(records.has("w7")).toBe(true);
    expect(records.has("w69")).toBe(true);
    expect(recordsAgent(records)).toMatchObject({ state: "working" });
  });

  it("idleRecords settles only the given states", () => {
    const records: StatusRecords = new Map();
    apply(records, "state=working:app=a");
    apply(records, "state=done:id=x:app=b");
    idleRecords(records, ["working", "blocked"]);
    expect([...records.values()].map((r) => r.state)).toEqual(["idle", "done"]);
    idleRecords(records, ["done", "error"]);
    expect(recordsAgent(records)).toMatchObject({ state: "idle", app: "b" });
  });

  it("root done wins over a background child working shell while child blocked/error still wins, and title falls back to msg", () => {
    const records: StatusRecords = new Map();
    apply(records, "state=working:app=claude-code");
    apply(records, `state=working:id=shell/dev:title=${b64("npm run dev")}`);
    // Root finishes its turn while background dev shell keeps running -> root done wins
    apply(records, "state=done:app=claude-code");
    expect(recordsAgent(records)).toMatchObject({ app: "claude-code", state: "done" });
    // Once user answers done -> root becomes idle -> background shell shows working WITH its title as msg
    idleRecords(records, ["done", "error"], true);
    expect(recordsAgent(records)).toMatchObject({ app: "claude-code", state: "working", msg: "npm run dev" });
    // Child blocked still beats root done
    apply(records, "state=done:app=claude-code");
    apply(records, "state=blocked:id=subagent/1:kind=permission");
    expect(recordsAgent(records)).toMatchObject({ app: "claude-code", state: "blocked", kind: "permission" });
  });
});
