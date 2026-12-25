import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockApi } from "../components/test-utils";
import { BRIDGE_AGENT_OPTIONS, generateAgentBridge } from "../components/agentBridgeSnippets";
import {
  detectInstalledAgents,
  findAgentDef,
  installedAgentsSnapshot,
  matchAgentProcess,
  resetAgentRegistryCache,
} from "./agentRegistry";
import { agentName } from "./agentStatus";
import { deferred } from "./test-utils";

beforeEach(() => {
  resetAgentRegistryCache();
});

afterEach(() => {
  vi.restoreAllMocks();
  clearMocks();
  resetAgentRegistryCache();
});

describe("agentRegistry", () => {
  it("resolves built-in agents including opencode, oh-my-pi, pi, and command-code", () => {
    expect(findAgentDef("opencode")?.name).toBe("OpenCode");
    expect(findAgentDef("omp")?.id).toBe("oh-my-pi");
    expect(findAgentDef("  OMP ")?.id).toBe("oh-my-pi");
    expect(findAgentDef("oh-my-pi")?.resumeCmd).toBe("omp -c");
    expect(findAgentDef("pi")?.id).toBe("pi");
    expect(findAgentDef("Pi-Coding-Agent")?.id).toBe("pi");
    expect(findAgentDef("command-code")?.bin).toBe("cmd");
    expect(findAgentDef(null)).toBeNull();
    expect(findAgentDef(undefined)).toBeNull();
    expect(findAgentDef("")).toBeNull();
    expect(findAgentDef("   ")).toBeNull();
    expect(findAgentDef("nonexistent-agent")).toBeNull();
    expect(agentName("oh-my-pi")).toBe("Oh My Pi");
    expect(agentName("omp")).toBe("Oh My Pi");
    expect(agentName("command-code")).toBe("Command Code");
    expect(agentName("pi")).toBe("Pi");
  });

  it("matches OS foreground processes without false-matching Windows cmd.exe", () => {
    expect(matchAgentProcess("opencode")?.id).toBe("opencode");
    expect(matchAgentProcess("opencode.exe")?.id).toBe("opencode");
    expect(matchAgentProcess("omp")?.id).toBe("oh-my-pi");
    expect(matchAgentProcess("pi")?.id).toBe("pi");
    expect(matchAgentProcess("command-code")?.id).toBe("command-code");
    expect(matchAgentProcess("cmd")?.id).toBe("command-code");
    const ua = vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Windows NT 10.0; Win64; x64)");
    expect(matchAgentProcess("cmd")).toBeNull();
    ua.mockRestore();
    expect(matchAgentProcess("CMD.EXE")).toBeNull();
    expect(matchAgentProcess(null)).toBeNull();
    expect(matchAgentProcess("   ")).toBeNull();
  });

  it("exposes BRIDGE_AGENT_OPTIONS and generates OSC 7501 bridge snippets with localized instruction keys", () => {
    expect(BRIDGE_AGENT_OPTIONS.map((o) => o.id)).toEqual(["opencode", "oh-my-pi", "pi", "command-code"]);
    for (const opt of BRIDGE_AGENT_OPTIONS) {
      expect(opt.labelKey).toMatch(/^broker\.bridgeOpt/);
      const snippet = generateAgentBridge(opt.id);
      expect(snippet).not.toBeNull();
      expect(snippet!.id).toBe(opt.id);
      expect(snippet!.instructionsKey).toMatch(/^broker\.bridgeInstr/);
      expect(snippet!.code).toContain("7501");
      expect(snippet!.code).toContain(opt.id);
    }
    expect(generateAgentBridge("claude-code")).toBeNull();
    expect(generateAgentBridge("unknown")).toBeNull();
  });

  it("caches detectInstalledAgents, deduplicates in-flight calls, and supports refresh and reset", async () => {
    const first = deferred<string[]>();
    let calls = 0;
    const ipc = mockApi({
      local_detect_agents: () => (++calls === 1 ? first.promise : ["Claude", "omp"]),
    });

    expect(installedAgentsSnapshot()).toBeNull();

    // Concurrent callers share one IPC call
    const p1 = detectInstalledAgents();
    const p2 = detectInstalledAgents();
    expect(ipc.argsOf("local_detect_agents")).toHaveLength(1);
    first.resolve(["OpenCode"]);
    const [s1, s2] = await Promise.all([p1, p2]);
    expect(s1).toBe(s2);
    expect([...s1]).toEqual(["opencode"]);
    expect([...(installedAgentsSnapshot() ?? [])]).toEqual(["opencode"]);

    // Subsequent non-refresh call uses cache without IPC
    const s3 = await detectInstalledAgents();
    expect(s3).toBe(s1);
    expect(ipc.argsOf("local_detect_agents")).toHaveLength(1);

    // Refresh forces a new IPC call and normalizes names to lowercase
    const s4 = await detectInstalledAgents(true);
    expect(ipc.argsOf("local_detect_agents")).toHaveLength(2);
    expect([...s4].sort()).toEqual(["claude", "omp"]);

    resetAgentRegistryCache();
    expect(installedAgentsSnapshot()).toBeNull();
  });

  it("falls back to prior snapshot or empty set when local_detect_agents fails", async () => {
    let fail = true;
    mockApi({
      local_detect_agents: () => (fail ? Promise.reject("boom") : ["pi"]),
    });
    const empty = await detectInstalledAgents();
    expect(empty.size).toBe(0);
    expect(installedAgentsSnapshot()).toBeNull();

    fail = false;
    const found = await detectInstalledAgents();
    expect([...found]).toEqual(["pi"]);

    fail = true;
    const kept = await detectInstalledAgents(true);
    expect([...kept]).toEqual(["pi"]);
  });

  it("omits bare cmd from probed binaries on Windows so cmd.exe never false-matches Command Code", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Windows NT 10.0; Win64; x64)");
    const ipc = mockApi({ local_detect_agents: () => ["claude"] });
    await detectInstalledAgents(true);
    const probed = ipc.argsOf("local_detect_agents")[0].binaries as string[];
    expect(probed).not.toContain("cmd");
    expect(probed).toContain("claude");
    expect(probed).toContain("opencode");
  });
});
