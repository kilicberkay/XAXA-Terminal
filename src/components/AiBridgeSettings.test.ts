import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrokerStatus, Profile } from "../lib/api";
import { resetAgentRegistryCache } from "../lib/agentRegistry";
import { app } from "../lib/app.svelte";
import { brokerState, clearBrokerUiOnLock } from "../lib/broker.svelte";
import { toasts } from "../lib/toast.svelte";
import { generateAgentBridge } from "./agentBridgeSnippets";
import AiBridgeSettings from "./AiBridgeSettings.svelte";
import { clearMocks, expectAccessibleNames, flush, mockApi } from "./test-utils";

function makeStatus(overrides: Partial<BrokerStatus> = {}): BrokerStatus {
  return {
    enabled: false,
    running: false,
    defaultPolicy: "off",
    jitAsk: false,
    endpoint: "/tmp/xaxa/broker.sock",
    activeConns: 0,
    leases: [],
    tunnels: [],
    recent: [],
    pendingApprovals: 0,
    ...overrides,
  };
}

function makeSshProfile(id: string, name: string, aiAccess?: Profile["aiAccess"]): Profile {
  return {
    id,
    name,
    group: "infra",
    host: "192.0.2.10",
    port: 22,
    username: "deploy",
    auth: "key",
    keyPath: null,
    jumpProfileId: null,
    hasSecret: false,
    ...(aiAccess !== undefined ? { aiAccess } : {}),
  };
}

beforeEach(() => {
  localStorage.clear();
  clearBrokerUiOnLock();
  resetAgentRegistryCache();
  brokerState.status = null;
  brokerState.recent = [];
  app.profiles = [
    makeSshProfile("p1", "Prod Web"),
    makeSshProfile("p2", "Staging DB", "read-only"),
  ];
  toasts.length = 0;
});

afterEach(() => {
  cleanup();
  app.profiles = [];
  clearBrokerUiOnLock();
  resetAgentRegistryCache();
  brokerState.status = null;
  clearMocks();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("AiBridgeSettings", () => {
  it("toggles broker on/off and reverts switch UI when IPC rejects", async () => {
    let failToggle = false;
    let running = false;
    mockApi({
      broker_status: () => makeStatus({ running }),
      broker_mcp_config: () => ({
        binaryPath: "/usr/bin/xaxa-mcp",
        binaryFound: true,
        endpoint: "/tmp/xaxa/broker.sock",
        claudeCliCmd: 'claude mcp add xaxa -- "/usr/bin/xaxa-mcp"',
        genericJson: '{"mcpServers":{"xaxa":{"command":"/usr/bin/xaxa-mcp","args":[]}}}',
      }),
      local_detect_agents: () => ["claude", "opencode"],
      broker_set_enabled: (a) => {
        if (failToggle) return Promise.reject("err.vault.locked");
        running = Boolean(a.enabled);
        return makeStatus({ enabled: running, running });
      },
    });

    const { container } = render(AiBridgeSettings);
    await flush();
    expectAccessibleNames(container);

    const toggle = screen.getByRole<HTMLInputElement>("switch", { name: "Enable local AI Agent Broker" });
    expect(toggle.checked).toBe(false);

    // Failed enable keeps switch unchecked and shows error toast
    failToggle = true;
    await fireEvent.click(toggle);
    await flush();
    expect(toggle.checked).toBe(false);
    expect(toasts.at(-1)?.kind).toBe("error");

    // Successful enable turns switch on
    failToggle = false;
    await fireEvent.click(toggle);
    await flush();
    expect(toggle.checked).toBe(true);
    expect(toasts.at(-1)?.kind).toBe("info");
  });

  it("updates defaultPolicy, jitAsk, accessible summary counter, and per-profile overrides", async () => {
    let currentDefault: BrokerStatus["defaultPolicy"] = "off";
    let currentJit = false;
    const ipc = mockApi({
      broker_status: () => makeStatus({ defaultPolicy: currentDefault, jitAsk: currentJit }),
      broker_mcp_config: () => null,
      local_detect_agents: () => [],
      broker_set_policy: (a) => {
        currentDefault = a.defaultPolicy as BrokerStatus["defaultPolicy"];
        currentJit = Boolean(a.jitAsk);
        return makeStatus({ defaultPolicy: currentDefault, jitAsk: currentJit });
      },
      profile_save: (a) => {
        const saved = a.profile as Profile;
        app.profiles = app.profiles.map((p) => (p.id === saved.id ? { ...p, ...saved } : p));
        return saved.id;
      },
      profiles_list: () => app.profiles,
    });

    render(AiBridgeSettings);
    await flush();

    // Initially: p1 inherits off, p2 has read-only => 1 / 2 accessible
    expect(screen.getByText("Accessible SSH profiles: 1 / 2")).toBeTruthy();

    // Change global default policy to read-only => 2 / 2 accessible
    const defaultSelect = screen.getByLabelText<HTMLSelectElement>("Default access for SSH profiles");
    await fireEvent.change(defaultSelect, { target: { value: "read-only" } });
    await flush();
    expect(ipc.argsOf("broker_set_policy").at(-1)).toEqual({ defaultPolicy: "read-only", jitAsk: false });
    expect(screen.getByText("Accessible SSH profiles: 2 / 2")).toBeTruthy();

    // Change per-profile override for Prod Web to explicit "off" => back to 1 / 2
    const prodSelect = screen.getByLabelText<HTMLSelectElement>("AI agent access for Prod Web");
    await fireEvent.change(prodSelect, { target: { value: "off" } });
    await flush();
    expect((ipc.argsOf("profile_save").at(-1)!.profile as Profile).aiAccess).toBe("off");
    expect(screen.getByText("Accessible SSH profiles: 1 / 2")).toBeTruthy();

    // Just-in-time never offers a profile set to Off itself
    const jitSwitch = screen.getByRole<HTMLInputElement>("switch", { name: "Ask on first access (Just-in-Time)" });
    await fireEvent.click(jitSwitch);
    await flush();
    expect(ipc.argsOf("broker_set_policy").at(-1)).toEqual({ defaultPolicy: "read-only", jitAsk: true });
    expect(screen.getByText("Accessible SSH profiles: 1 / 2")).toBeTruthy();

    // One left on the app default is offered even when that default is off
    app.profiles = [makeSshProfile("p1", "Prod Web"), makeSshProfile("p2", "Staging DB", "read-only")];
    await fireEvent.change(defaultSelect, { target: { value: "off" } });
    await flush();
    expect(screen.getByText("Accessible SSH profiles: 2 / 2")).toBeTruthy();
  });

  it("copies MCP commands/JSON and renders localized bridge selector and Rich instructions without raw backticks", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

    mockApi({
      broker_status: () => makeStatus(),
      broker_mcp_config: () => ({
        binaryPath: "/usr/bin/xaxa-mcp",
        binaryFound: true,
        endpoint: "/tmp/xaxa/broker.sock",
        claudeCliCmd: 'claude mcp add xaxa -- "/usr/bin/xaxa-mcp"',
        genericJson: '{"mcpServers":{"xaxa":{"command":"/usr/bin/xaxa-mcp"}}}',
      }),
      local_detect_agents: () => ["opencode"],
    });

    const { container } = render(AiBridgeSettings);
    await flush();

    // MCP copy buttons
    await fireEvent.click(screen.getByRole("button", { name: "Copy Claude CLI MCP command" }));
    expect(writeText).toHaveBeenLastCalledWith('claude mcp add xaxa -- "/usr/bin/xaxa-mcp"');
    await fireEvent.click(screen.getByRole("button", { name: "Copy MCP JSON configuration" }));
    expect(writeText).toHaveBeenLastCalledWith('{"mcpServers":{"xaxa":{"command":"/usr/bin/xaxa-mcp"}}}');

    // Bridge template switching & Rich <code> rendering (no raw markdown backticks, OpenCode {snippet} rendered)
    const bridgeSelect = screen.getByLabelText<HTMLSelectElement>("Select agent bridge template");
    const opts = [...bridgeSelect.options].map((o) => o.value);
    expect(opts).toEqual(["opencode", "oh-my-pi", "pi", "command-code"]);

    for (const id of opts) {
      await fireEvent.change(bridgeSelect, { target: { value: id } });
      await flush();
      const pre = container.querySelectorAll("pre")[1];
      expect(pre.textContent).toContain("7501");
      const instrPara = pre.previousElementSibling!;
      expect(instrPara.querySelector("code")).not.toBeNull();
      expect(instrPara.textContent).not.toContain("`");
    }

    await fireEvent.click(screen.getByRole("button", { name: "Copy bridge" }));
    expect(writeText.mock.calls.at(-1)?.[0]).toContain("command-code");
  });

  it("handles 0 / 0 SSH profiles, filters non-SSH profiles, resets overrides to default, and reverts selects on IPC error", async () => {
    // 0 / 0 SSH profiles (only RDP profile present) -> muted counter, no zero hint
    app.profiles = [{ ...makeSshProfile("r1", "Win RDP"), protocol: "rdp" }];
    mockApi({
      broker_status: () => makeStatus(),
      broker_mcp_config: () => null,
      local_detect_agents: () => [],
    });

    const { unmount } = render(AiBridgeSettings);
    await flush();
    const zeroCounter = screen.getByText("Accessible SSH profiles: 0 / 0");
    expect(zeroCounter.className).toContain("text-muted");
    expect(screen.queryByText(/Choose a default above/)).toBeNull();
    unmount();

    // SSH profiles with 0 accessible -> shows accessibleZeroHint; IPC failures revert selects
    app.profiles = [
      makeSshProfile("p1", "Prod Web"),
      { ...makeSshProfile("r1", "Win RDP"), protocol: "rdp" },
    ];
    let failPolicy = true;
    let failSave = true;
    const ipc = mockApi({
      broker_status: () => makeStatus(),
      broker_mcp_config: () => null,
      local_detect_agents: () => [],
      broker_set_policy: () => (failPolicy ? Promise.reject("policy denied") : makeStatus()),
      profile_save: (a) => {
        if (failSave) return Promise.reject("save failed");
        const saved = a.profile as Profile;
        app.profiles = app.profiles.map((p) => (p.id === saved.id ? { ...p, ...saved } : p));
        return saved.id;
      },
      profiles_list: () => app.profiles,
    });

    render(AiBridgeSettings);
    await flush();
    expect(screen.getByText("Accessible SSH profiles: 0 / 1")).toBeTruthy();
    expect(screen.getByText(/Choose a default above/)).toBeTruthy();
    expect(screen.queryByLabelText("AI agent access for Win RDP")).toBeNull();

    // Failed global defaultPolicy reverts select value and toasts error
    const defaultSelect = screen.getByLabelText<HTMLSelectElement>("Default access for SSH profiles");
    await fireEvent.change(defaultSelect, { target: { value: "ask" } });
    await flush();
    expect(defaultSelect.value).toBe("off");
    expect(toasts.at(-1)?.kind).toBe("error");

    // Failed per-profile save reverts select value and toasts error
    const prodSelect = screen.getByLabelText<HTMLSelectElement>("AI agent access for Prod Web");
    await fireEvent.change(prodSelect, { target: { value: "session" } });
    await flush();
    expect(prodSelect.value).toBe("");
    expect(toasts.at(-1)?.kind).toBe("error");

    // Setting override then clearing back to "" removes aiAccess property on save
    failSave = false;
    await fireEvent.change(prodSelect, { target: { value: "read-only" } });
    await flush();
    expect((ipc.argsOf("profile_save").at(-1)!.profile as Profile).aiAccess).toBe("read-only");

    await fireEvent.change(prodSelect, { target: { value: "" } });
    await flush();
    expect("aiAccess" in (ipc.argsOf("profile_save").at(-1)!.profile as Record<string, unknown>)).toBe(false);
  });

  it("warns instead of offering commands when the xaxa-mcp program is missing", async () => {
    mockApi({
      broker_status: () => makeStatus(),
      broker_mcp_config: () => ({ binaryPath: "xaxa-mcp", binaryFound: false, endpoint: "", claudeCliCmd: "claude mcp add", genericJson: "{}" }),
      local_detect_agents: () => [],
    });
    render(AiBridgeSettings);
    await flush();
    expect(screen.getByRole("alert").textContent).toContain("xaxa-mcp helper program was not found");
    expect(screen.queryByRole("button", { name: "Copy Claude CLI MCP command" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Copy MCP JSON configuration" })).toBeNull();
  });

  it("the Command Code template is valid JSON in the documented hooks form", () => {
    const { hooks } = JSON.parse(generateAgentBridge("command-code")!.code) as {
      hooks: Record<string, { hooks: { type: string; command: string }[] }[]>;
    };
    expect(Object.keys(hooks)).toEqual(["SessionStart", "PreToolUse", "Stop"]);
    for (const [entry] of Object.values(hooks)) {
      expect(entry.hooks[0].type).toBe("command");
      expect(entry.hooks[0].command).toContain("\x1b]7501;app=command-code:state=");
    }
  });
});
