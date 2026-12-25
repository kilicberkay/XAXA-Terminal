import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BrokerApprovalPrompt } from "../lib/api";
import { brokerState } from "../lib/broker.svelte";
import BrokerApprovalDialog from "./BrokerApprovalDialog.svelte";
import { expectAccessibleNames, flush } from "./test-utils";

function makePrompt(overrides: Partial<BrokerApprovalPrompt> = {}): BrokerApprovalPrompt {
  return {
    requestId: "req-1",
    client: "claude-code",
    profileId: "p1",
    profileName: "staging-web",
    tool: "exec",
    detail: "systemctl restart nginx",
    risky: false,
    jit: false,
    readOnly: false,
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  brokerState.status = null;
});

describe("BrokerApprovalDialog", () => {
  it("renders alertdialog with autofocus on Deny, narrowed aria-describedby, and Allow 15 min / Allow once", async () => {
    const ondecide = vi.fn();
    const { container } = render(BrokerApprovalDialog, { prompt: makePrompt(), ondecide });
    expectAccessibleNames(container);

    const dialog = screen.getByRole("alertdialog", { name: "Approve AI agent action" });
    const descId = dialog.getAttribute("aria-describedby")!;
    const descEl = document.getElementById(descId)!;
    expect(descEl).toBeTruthy();
    expect(descEl.textContent).toContain("staging-web");
    // Narrowed aria-describedby excludes the raw <pre> command body so screen readers aren't flooded
    expect(descEl.querySelector("pre")).toBeNull();

    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
    const denyBtn = screen.getByRole("button", { name: "Deny" });
    expect(denyBtn.hasAttribute("autofocus")).toBe(true);
    expect(screen.getByRole("button", { name: "Allow 15 min" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Enable Observer" })).toBeNull();

    const allowOnce = screen.getByRole("button", { name: "Allow once" });
    expect(allowOnce.className).toContain("btn-primary");
    expect(allowOnce.className).not.toContain("btn-danger");

    await fireEvent.click(screen.getByRole("button", { name: "Allow 15 min" }));
    expect(ondecide).toHaveBeenCalledTimes(1);
    expect(ondecide).toHaveBeenCalledWith("allow-lease15m");
  });

  it("renders truncation notices, queued-more pill, diffAfter-only preview, and handles direct Deny click", async () => {
    brokerState.status = {
      enabled: true,
      running: true,
      defaultPolicy: "ask",
      jitAsk: false,
      endpoint: "/tmp/xaxa/broker.sock",
      activeConns: 0,
      leases: [],
      tunnels: [],
      recent: [],
      pendingApprovals: 3,
    };
    const ondecide = vi.fn();
    render(BrokerApprovalDialog, {
      prompt: makePrompt({
        profileColor: "red",
        risky: true,
        detail: "x".repeat(2000),
        detailTruncated: true,
        detailTotalChars: 4500,
        diffTruncated: true,
        diffAfter: "new file line 1\nnew file line 2",
      }),
      ondecide,
    });

    expect(screen.getByText("+2 more waiting")).toBeTruthy();
    const alerts = screen.getAllByRole("alert");
    // PROD + risky + detailTruncated + diffTruncated => 4 distinct alert banners
    expect(alerts).toHaveLength(4);
    expect(alerts.some((el) => el.textContent?.includes("2,000") && el.textContent?.includes("4,500"))).toBe(true);
    expect(alerts.some((el) => el.textContent?.toLowerCase().includes("preview") && el.textContent?.toLowerCase().includes("truncated"))).toBe(true);
    expect(screen.getByText("+ new file line 1")).toBeTruthy();

    await fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    expect(ondecide).toHaveBeenCalledOnce();
    expect(ondecide).toHaveBeenCalledWith("deny");
  });

  it.each([
    { profileColor: "red", profileTags: [] },
    { profileColor: null, profileTags: ["prod"] },
    { profileColor: null, profileTags: [" Production "] },
  ])("flags PROD targets (%o) with alert banner and danger Allow once button", (prodProps) => {
    render(BrokerApprovalDialog, {
      prompt: makePrompt({ profileName: "api-prod", ...prodProps }),
      ondecide: vi.fn(),
    });
    const alerts = screen.getAllByRole("alert");
    expect(alerts.some((el) => el.textContent?.includes("PRODUCTION") && el.textContent?.includes("api-prod"))).toBe(true);
    expect(screen.getByRole("button", { name: "Allow once" }).className).toContain("btn-danger");
  });

  it("shows risky alert, danger Allow once, and hides both Allow 15 min and Enable Observer when risky=true", () => {
    render(BrokerApprovalDialog, {
      prompt: makePrompt({ risky: true, jit: true, readOnly: true, detail: "rm -rf /tmp/x" }),
      ondecide: vi.fn(),
    });
    expect(screen.getByRole("alert").textContent).toContain("potentially destructive");
    expect(screen.queryByRole("button", { name: "Allow 15 min" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Enable Observer" })).toBeNull();
    expect(screen.getByRole("button", { name: "Allow once" }).className).toContain("btn-danger");
  });

  it("shows Enable Observer (allow-read-only) ONLY when jit=true AND readOnly=true AND !risky", async () => {
    const ondecideReadOnly = vi.fn();
    const { unmount } = render(BrokerApprovalDialog, {
      prompt: makePrompt({ jit: true, readOnly: true, risky: false, detail: "df -h" }),
      ondecide: ondecideReadOnly,
    });
    expect(screen.getByRole("status").textContent).toContain("staging-web");
    expect(screen.queryByRole("button", { name: "Allow 15 min" })).toBeNull();
    const observerBtn = screen.getByRole("button", { name: "Enable Observer" });
    await fireEvent.click(observerBtn);
    expect(ondecideReadOnly).toHaveBeenCalledWith("allow-read-only");
    unmount();

    // Critical security UX invariant: JIT mutating/write call (readOnly=false) MUST NOT offer Enable Observer or 15m lease
    render(BrokerApprovalDialog, {
      prompt: makePrompt({ jit: true, readOnly: false, risky: false, tool: "write_file", detail: "write /etc/app.conf" }),
      ondecide: vi.fn(),
    });
    expect(screen.getByRole("status").textContent).toContain("staging-web");
    expect(screen.queryByRole("button", { name: "Enable Observer" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Allow 15 min" })).toBeNull();
    expect(screen.getByRole("button", { name: "Allow once" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Deny" })).toBeTruthy();
  });

  it("renders LTR diff preview when diffBefore/diffAfter are provided", () => {
    const { container } = render(BrokerApprovalDialog, {
      prompt: makePrompt({
        tool: "write_file",
        detail: "patch /etc/nginx/nginx.conf",
        diffBefore: "worker_processes 1;\nkeepalive_timeout 30;",
        diffAfter: "worker_processes auto;\nkeepalive_timeout 65;",
      }),
      ondecide: vi.fn(),
    });
    expect(screen.getByText("Proposed change preview")).toBeTruthy();
    expect(screen.getByText("- worker_processes 1;")).toBeTruthy();
    expect(screen.getByText("+ worker_processes auto;")).toBeTruthy();
    const diffBox = screen.getByText("- worker_processes 1;").parentElement!;
    expect(diffBox.getAttribute("dir")).toBe("ltr");
    expect(container.querySelector("dialog")?.className).toContain("max-w-xl");
  });

  it("guards against duplicate clicks and maps Escape/close to deny", async () => {
    const ondecide = vi.fn();
    const { rerender } = render(BrokerApprovalDialog, { prompt: makePrompt({ requestId: "req-a" }), ondecide });

    const allow = screen.getByRole<HTMLButtonElement>("button", { name: "Allow once" });
    await fireEvent.click(allow);
    await fireEvent.click(allow);
    await fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    expect(ondecide).toHaveBeenCalledTimes(1);
    expect(ondecide).toHaveBeenCalledWith("allow-once");
    expect(allow.disabled).toBe(true);

    // New requestId resets the decided guard
    await rerender({ prompt: makePrompt({ requestId: "req-b" }), ondecide });
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Allow once" }).disabled).toBe(false);

    // Escape closes modal and emits deny
    await fireEvent.keyDown(document.body, { key: "Escape" });
    await flush();
    expect(ondecide).toHaveBeenCalledTimes(2);
    expect(ondecide).toHaveBeenLastCalledWith("deny");
  });
});
