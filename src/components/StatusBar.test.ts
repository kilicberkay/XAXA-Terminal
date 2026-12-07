import { fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, expectAccessibleNames, flush, mockApi } from "./test-utils";

// jsdom has no matchMedia; settings.svelte calls it when the module loads
vi.hoisted(() => {
  window.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
});

import { version } from "../../package.json";
import { app, type Pane, type Tab } from "../lib/app.svelte";
import { settings, ui } from "../lib/settings.svelte";
import StatusBar from "./StatusBar.svelte";

const pane = (o: Partial<Pane>): Pane => ({
  id: `pane-${Math.random()}`,
  key: 0,
  termId: null,
  exited: false,
  exitCode: null,
  joined: false,
  cwd: null,
  logging: false,
  searchSeq: 0,
  ...o,
});

const tab = (id: string, panes: Pane[]): Tab => ({
  id,
  kind: "local",
  title: id,
  shell: null,
  req: null,
  connId: null,
  connecting: false,
  panes,
  layout: { cols: Math.max(1, panes.length), rows: 1 },
  focusedPane: panes[0]?.id ?? "",
  sidePanel: true,
  follow: true,
  offerSave: false,
  reconnect: null,
});

let ipc: ReturnType<typeof mockApi>;

beforeEach(() => {
  ipc = mockApi();
  // The update confirmation card is not this component's concern
  settings.checkUpdates = false;
  Object.assign(app, {
    vault: "unlocked",
    connections: {},
    tabs: [],
    order: [],
    activeId: null,
    multiExec: false,
    settingsOpen: false,
  });
});

afterEach(() => clearMocks());

describe("StatusBar", () => {
  it("counts only connected SSH sessions and updates live", async () => {
    render(StatusBar);
    expect(screen.getByTitle("Open SSH connections").textContent?.trim()).toBe("0 connections");
    app.connections = {
      a: { label: "a", profileId: null, status: "connected" },
      b: { label: "b", profileId: null, status: "connected" },
      c: { label: "c", profileId: null, status: "closed" },
    };
    await tick();
    expect(screen.getByTitle("Open SSH connections").textContent?.trim()).toBe("2 connections");
    app.connections.a.status = "closed";
    await tick();
    expect(screen.getByTitle("Open SSH connections").textContent?.trim()).toBe("1 connection");
  });

  it("shows no notice while multi-exec is off", () => {
    render(StatusBar);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("shows the number of open terminals in multi-exec while it is on; Close turns it off", async () => {
    app.tabs = [
      tab("t1", [pane({ termId: "x", joined: true }), pane({ termId: "y", joined: false })]),
      tab("t2", [pane({ termId: "z", joined: true }), pane({ termId: null, joined: true })]),
    ];
    app.multiExec = true;
    render(StatusBar);
    const status = screen.getByRole("status");
    expect(status.textContent).toMatch(/Multi-exec on: 2 terminals/);
    app.tabs[0].panes[1].joined = true;
    await tick();
    expect(status.textContent).toMatch(/Multi-exec on: 3 terminals/);
    await fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(app.multiExec).toBe(false);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("Lock vault locks the vault and clears profiles from memory", async () => {
    app.profiles = [
      {
        id: "p",
        name: "p",
        group: null,
        host: "h",
        port: 22,
        username: "u",
        auth: "password",
        keyPath: null,
        jumpProfileId: null,
        hasSecret: false,
      },
    ];
    render(StatusBar);
    const btn = screen.getByRole("button", { name: "Lock vault" });
    expect(btn.getAttribute("aria-keyshortcuts")).toBe("Control+Shift+L Meta+Shift+L");
    await fireEvent.click(btn);
    await flush();
    expect(ipc.called("vault_lock")).toBe(true);
    expect(app.vault).toBe("locked");
    expect(app.profiles).toEqual([]);
  });

  it("sends no lock request when the vault is not unlocked", async () => {
    app.vault = "locked";
    render(StatusBar);
    await fireEvent.click(screen.getByRole("button", { name: "Lock vault" }));
    await flush();
    expect(ipc.called("vault_lock")).toBe(false);
  });

  it("the theme button toggles dark/light theme and updates its label", async () => {
    settings.theme = "light";
    await waitFor(() => expect(ui.dark).toBe(false));
    render(StatusBar);
    await fireEvent.click(screen.getByRole("button", { name: "Switch to dark theme" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Switch to light theme" })).toBeTruthy());
    expect(settings.theme).toBe("dark");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    await fireEvent.click(screen.getByRole("button", { name: "Switch to light theme" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Switch to dark theme" })).toBeTruthy());
    expect(settings.theme).toBe("light");
    expect(document.documentElement.classList.contains("dark")).toBe(false);
  });

  it("the Settings button opens the settings dialog", async () => {
    render(StatusBar);
    await fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    expect(app.settingsOpen).toBe(true);
  });

  it("shows the app version", () => {
    render(StatusBar);
    expect(screen.getByText(`v${version}`)).toBeTruthy();
  });

  it("all controls have accessible names (multi-exec off and on)", () => {
    const { container, unmount } = render(StatusBar);
    expectAccessibleNames(container);
    unmount();
    app.multiExec = true;
    expectAccessibleNames(render(StatusBar).container);
  });
});
