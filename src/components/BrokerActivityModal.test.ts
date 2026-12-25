import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrokerStatus } from "../lib/api";
import { brokerState, clearBrokerUiOnLock } from "../lib/broker.svelte";
import { toasts } from "../lib/toast.svelte";
import BrokerActivityModal from "./BrokerActivityModal.svelte";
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

beforeEach(() => {
  clearBrokerUiOnLock();
  brokerState.status = null;
  brokerState.recent = [];
  toasts.length = 0;
});

afterEach(() => {
  cleanup();
  clearBrokerUiOnLock();
  brokerState.status = null;
  clearMocks();
});

describe("BrokerActivityModal", () => {
  it("disables Kill all when stopped and idle, and shows empty activity message", async () => {
    mockApi({ broker_status: () => makeStatus({ running: false }) });
    const { container } = render(BrokerActivityModal, { open: true, onclose: vi.fn() });
    await flush();
    expectAccessibleNames(container);

    expect(screen.getByText("Stopped")).toBeTruthy();
    expect(screen.getByText("No agent requests yet.")).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Kill all agent connections" }).disabled).toBe(true);
  });

  it("renders running status, leases, tunnels, brokerState.recent with WCAG indicators, and revokes/kills cleanly", async () => {
    const initial = makeStatus({
      enabled: true,
      running: true,
      activeConns: 2,
      leases: [{ profileId: "p1", profileName: "api-prod", expiresAt: Date.now() + 60_000, readOnly: true }],
      tunnels: [
        {
          id: "tun-1",
          profileId: "p1",
          profileName: "api-prod",
          localHost: "127.0.0.1",
          localPort: 15432,
          remoteHost: "127.0.0.1",
          remotePort: 5432,
        },
      ],
      recent: [
        { id: "r1", at: Date.now(), client: "claude", target: "api-prod", tool: "exec", summary: "df -h", ok: true, durationMs: 22 },
        { id: "r2", at: Date.now(), client: "codex", target: "db-1", tool: "write_file", summary: "/etc/hosts", ok: false, durationMs: 5 },
      ],
    });
    const ipc = mockApi({
      broker_status: () => initial,
      broker_revoke_lease: () => ({ ...initial, leases: [] }),
      broker_kill_all: () => makeStatus({ running: false }),
    });

    const { container } = render(BrokerActivityModal, { open: true, onclose: vi.fn() });
    await flush();
    expectAccessibleNames(container);

    expect(screen.getByText("Running (vault unlocked)")).toBeTruthy();
    expect(screen.getByText(/2 warm/)).toBeTruthy();
    expect(screen.getByText("api-prod: 127.0.0.1:15432 → 127.0.0.1:5432")).toBeTruthy();

    // Section headings use <h3> under modal <h2>
    expect(screen.getByRole("heading", { level: 3, name: "Active session leases" })).toBeTruthy();
    expect(screen.getByText(/reads only · until/)).toBeTruthy();
    expect(screen.getByRole("heading", { level: 3, name: "Active broker tunnels" })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 3, name: "Recent activity" })).toBeTruthy();

    // Non-color WCAG sr-only status labels for succeeded/failed activity items
    expect(container.querySelectorAll(".sr-only").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText("Succeeded")).toBeTruthy();
    expect(screen.getByText("Failed or denied")).toBeTruthy();

    // Live reactive update to brokerState.recent shows without touching brokerState.status
    brokerState.recent = [
      { id: "r3", at: Date.now(), client: "opencode", target: "edge", tool: "read_file", summary: "/etc/os-release", ok: true, durationMs: 8 },
      ...brokerState.recent,
    ];
    await flush();
    expect(screen.getByText("/etc/os-release")).toBeTruthy();

    // Revoke lease (per-lease aria-label identifies the profile)
    await fireEvent.click(screen.getByRole("button", { name: "Revoke: api-prod" }));
    await flush();
    expect(ipc.argsOf("broker_revoke_lease")).toEqual([{ profileId: "p1" }]);

    // Kill all
    const killBtn = screen.getByRole<HTMLButtonElement>("button", { name: "Kill all agent connections" });
    expect(killBtn.disabled).toBe(false);
    await fireEvent.click(killBtn);
    await flush();
    expect(ipc.called("broker_kill_all")).toBe(true);
    expect(toasts.at(-1)?.message).toContain("stopped");
    expect(killBtn.disabled).toBe(true);
  });

  it("does not fetch when closed, keeps Kill all enabled for lingering leases when stopped, and reports revoke/kill errors", async () => {
    const closedIpc = mockApi({ broker_status: () => makeStatus({ running: false }) });
    const { unmount } = render(BrokerActivityModal, { open: false, onclose: vi.fn() });
    await flush();
    expect(closedIpc.called("broker_status")).toBe(false);
    unmount();
    clearMocks();

    mockApi({
      broker_status: () =>
        makeStatus({
          running: false,
          leases: [{ profileId: "p1", profileName: "db-prod", expiresAt: Date.now() + 60_000, readOnly: false }],
        }),
      broker_revoke_lease: () => Promise.reject("revoke boom"),
      broker_kill_all: () => Promise.reject("kill boom"),
    });
    render(BrokerActivityModal, { open: true, onclose: vi.fn() });
    await flush();

    const killBtn = screen.getByRole<HTMLButtonElement>("button", { name: "Kill all agent connections" });
    expect(killBtn.disabled).toBe(false);

    await fireEvent.click(screen.getByRole("button", { name: "Revoke: db-prod" }));
    await flush();
    expect(toasts.at(-1)).toMatchObject({ kind: "error", message: "revoke boom" });

    await fireEvent.click(killBtn);
    await flush();
    expect(toasts.at(-1)).toMatchObject({ kind: "error", message: "kill boom" });
  });
});
