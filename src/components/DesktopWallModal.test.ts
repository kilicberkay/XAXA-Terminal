import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Tab } from "../lib/app.svelte";
import DesktopWallModal from "./DesktopWallModal.svelte";
import { expectAccessibleNames } from "./test-utils";

function makeTab(over: Partial<Tab> & Pick<Tab, "id" | "kind" | "title">): Tab {
  return {
    shell: null,
    req: null,
    connId: null,
    connecting: false,
    panes: [],
    layout: { cols: 1, rows: 1 },
    focusedPane: "",
    sidePanel: false,
    follow: false,
    offerSave: false,
    reconnect: null,
    ...over,
  };
}

describe("DesktopWallModal", () => {
  afterEach(() => {
    cleanup();
  });

  function sampleTabs(): Tab[] {
    return [
      makeTab({
        id: "ssh-1",
        kind: "ssh",
        title: "SSH Bastion",
        connId: "s1",
      }),
      makeTab({
        id: "rdp-1",
        kind: "rdp",
        title: "WinProd",
        connId: "r1",
        connecting: false,
        rdpReq: {
          host: "10.0.1.20",
          port: 3389,
          username: "Administrator",
          domain: null,
          profileId: null,
          secret: null,
          saveSecret: false,
        },
        vncMeta: { width: 1920, height: 1080, name: "WinProd" },
      }),
      makeTab({
        id: "vnc-1",
        kind: "vnc",
        title: "LinuxLab",
        connId: null,
        connecting: true,
        vncReq: {
          host: "10.0.1.30",
          port: 5901,
          profileId: null,
          secret: null,
          saveSecret: false,
        },
        vncMeta: { width: 1280, height: 720, name: "LinuxLab" },
      }),
      makeTab({
        id: "rdp-2",
        kind: "rdp",
        title: "OfflineBox",
        connId: null,
        connecting: false,
        rdpReq: {
          host: "10.0.1.40",
          port: 3390,
          username: "ops",
          domain: null,
          profileId: null,
          secret: null,
          saveSecret: false,
        },
      }),
    ];
  }

  it("renders open RDP/VNC tabs with protocol badge, title, resolution, and status indicator", () => {
    const tabs = sampleTabs();
    const { container } = render(DesktopWallModal, {
      tabs,
      activeTabId: "rdp-1",
      onselect: vi.fn(),
      onclose: vi.fn(),
    });

    // Non-desktop SSH tab should not be shown
    expect(screen.queryByText("SSH Bastion")).toBeNull();

    // Titles
    expect(screen.getByText("WinProd")).toBeTruthy();
    expect(screen.getByText("LinuxLab")).toBeTruthy();
    expect(screen.getByText("OfflineBox")).toBeTruthy();

    // Protocol badges (2 RDP, 1 VNC)
    expect(screen.getAllByText("RDP")).toHaveLength(2);
    expect(screen.getAllByText("VNC")).toHaveLength(1);

    // Resolutions
    expect(screen.getByText("1920×1080")).toBeTruthy();
    expect(screen.getByText("1280×720")).toBeTruthy();

    // Status indicators: connected (success), connecting (warning + animate-pulse), closed (danger)
    const rdp1Tile = screen.getByText("WinProd").closest("button") as HTMLButtonElement;
    const vnc1Tile = screen.getByText("LinuxLab").closest("button") as HTMLButtonElement;
    const rdp2Tile = screen.getByText("OfflineBox").closest("button") as HTMLButtonElement;

    expect(rdp1Tile.querySelector(".bg-success-border")).toBeTruthy();
    expect(vnc1Tile.querySelector(".bg-warning-border")).toBeTruthy();
    expect(rdp2Tile.querySelector(".bg-danger-border")).toBeTruthy();

    expectAccessibleNames(container);
  });

  it("highlights the active tab tile and leaves inactive tiles unhighlighted", () => {
    const tabs = sampleTabs();
    render(DesktopWallModal, {
      tabs,
      activeTabId: "rdp-1",
      onselect: vi.fn(),
      onclose: vi.fn(),
    });

    const activeTile = screen.getByText("WinProd").closest("button") as HTMLButtonElement;
    const inactiveTile = screen.getByText("LinuxLab").closest("button") as HTMLButtonElement;

    expect(activeTile.className).toContain("border-primary-500");
    expect(activeTile.className).toContain("ring-1");
    expect(inactiveTile.className).not.toContain("border-primary-500");
    expect(inactiveTile.className).toContain("border-line");
  });

  it("invokes onselect with tab id and closes when a tile is clicked", async () => {
    const tabs = sampleTabs();
    const onselect = vi.fn();
    const onclose = vi.fn();

    render(DesktopWallModal, {
      tabs,
      activeTabId: "rdp-1",
      onselect,
      onclose,
    });

    const vncTile = screen.getByText("LinuxLab").closest("button") as HTMLButtonElement;
    await fireEvent.click(vncTile);

    expect(onselect).toHaveBeenCalledTimes(1);
    expect(onselect).toHaveBeenCalledWith("vnc-1");
    expect(onclose).toHaveBeenCalled();
  });

  it("renders empty state cleanly with accessible names when no desktop tabs are open", () => {
    const { container } = render(DesktopWallModal, {
      tabs: [makeTab({ id: "ssh-1", kind: "ssh", title: "SSH Only", connId: "s1" })],
      activeTabId: "ssh-1",
      onselect: vi.fn(),
      onclose: vi.fn(),
    });

    expect(screen.queryByText("SSH Only")).toBeNull();
    expectAccessibleNames(container);
  });
});
