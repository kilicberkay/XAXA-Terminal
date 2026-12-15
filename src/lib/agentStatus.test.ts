import { describe, expect, it } from "vitest";
import { countAgents, rollUp, tabAgentState, type PaneAgent } from "./agentStatus";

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
