import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, expectAccessibleNames, flush, mockApi } from "./test-utils";

// jsdom lacks matchMedia; settings.svelte calls it at module load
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

import type { Profile } from "../lib/api";
import { app } from "../lib/app.svelte";
import { toasts } from "../lib/toast.svelte";
import { settings } from "../lib/settings.svelte";
import Home from "./Home.svelte";

const prof = (id: string, name: string, host: string): Profile => ({
  id,
  name,
  group: null,
  host,
  port: 22,
  username: "root",
  auth: "password",
  keyPath: null,
  jumpProfileId: null,
  hasSecret: false,
});

let ipc: ReturnType<typeof mockApi>;

beforeEach(() => {
  localStorage.clear();
  ipc = mockApi({ ssh_connect: () => new Promise(() => {}) });
  Object.assign(app, {
    profiles: [prof("a", "alpha", "a.example"), prof("b", "beta", "b.example"), prof("c", "gamma", "c.example")],
    tabs: [],
    order: [],
    activeId: null,
    connections: {},
    recent: [],
    editor: null,
  });
});

afterEach(() => clearMocks());

const recentSection = () => screen.getByRole("region", { name: "Recent" });
const recentItems = () => within(recentSection()).getAllByRole("listitem").map((li) => li.querySelector("button")!);

describe("Home", () => {
  // The card descriptions are built as `${key}Desc`; a removed key rendered as raw "home.localDesc" text
  it("shows translated card descriptions, no raw translation keys", () => {
    const { container } = render(Home);
    expect(container.textContent).not.toMatch(/home\.\w+/);
    expect(screen.getByRole("button", { name: /^Local terminal/ }).textContent).toContain("New terminal with the default shell");
  });

  it("Local terminal card opens a local tab with the default shell", async () => {
    render(Home);
    await fireEvent.click(screen.getByRole("button", { name: /^Local terminal/ }));
    expect(app.tabs.map((t) => [t.kind, t.title, t.shell])).toEqual([["local", "Local terminal", null]]);
    expect(app.activeId).toBe(app.tabs[0].id);
  });

  it("New SSH session card opens an empty profile editor", async () => {
    render(Home);
    await fireEvent.click(screen.getByRole("button", { name: /^New SSH session/ }));
    expect(app.editor).toEqual({ profile: null });
  });

  it("Port forwarding card opens a single forwarding tab and switches to it on a second click", async () => {
    render(Home);
    const btn = screen.getByRole("button", { name: /^Port forwarding/ });
    await fireEvent.click(btn);
    app.activeId = null;
    await fireEvent.click(btn);
    expect(app.tabs.map((t) => [t.kind, t.title])).toEqual([["forwards", "Port forwarding"]]);
    expect(app.activeId).toBe(app.tabs[0].id);
  });

  it("shows the empty state when there are no recent items", () => {
    render(Home);
    expect(within(recentSection()).getByText("No sessions connected yet.")).toBeTruthy();
    expect(within(recentSection()).queryAllByRole("button")).toHaveLength(0);
  });

  it("lists recent items in stored order, skipping deleted profiles", () => {
    app.recent = ["c", "deleted", "a"];
    render(Home);
    const items = recentItems();
    expect(items.map((b) => b.textContent?.replace(/\s+/g, " ").trim())).toEqual([
      "gamma ssh root@c.example",
      "alpha ssh root@a.example",
    ]);
  });

  it("clicking a recent item opens an SSH connection and moves it to the front", async () => {
    app.recent = ["c", "a"];
    render(Home);
    await fireEvent.click(within(recentSection()).getByRole("button", { name: /alpha/ }));
    await flush();
    expect(app.tabs.map((t) => [t.kind, t.title])).toEqual([["ssh", "alpha"]]);
    expect(ipc.argsOf("ssh_connect")[0].req).toMatchObject({ host: "a.example", profileId: "a" });
    expect(app.recent).toEqual(["a", "c"]);
    const names = recentItems().map((b) => b.textContent?.trim().split(/\s/)[0]);
    expect(names).toEqual(["alpha", "gamma"]);
  });

  it("shows the shortcut list with the user's own assignments", () => {
    settings.shortcuts = { lock: "Ctrl+Shift+F12" };
    try {
      render(Home);
      const keys = within(screen.getByRole("region", { name: "Shortcuts" }));
      expect(keys.getByText("Ctrl+K / Ctrl+Shift+P")).toBeTruthy();
      expect(keys.getByText("Ctrl+Shift+T")).toBeTruthy();
      expect(keys.getByText("New local terminal")).toBeTruthy();
      expect(keys.getByText("Ctrl+Shift+Tab")).toBeTruthy();
      expect(keys.getByText("Ctrl+B")).toBeTruthy();
      expect(keys.getByText("Ctrl+Shift+F12")).toBeTruthy();
      expect(keys.getAllByRole("definition")).toHaveLength(8);
    } finally {
      settings.shortcuts = {};
    }
  });

  it("with no profiles, shows new SSH and ~/.ssh/config import buttons", async () => {
    mockApi({ ssh_config_hosts: () => [] });
    app.profiles = [];
    render(Home);
    const sec = recentSection();
    await fireEvent.click(within(sec).getByRole("button", { name: "New SSH session" }));
    expect(app.editor).toEqual({ profile: null });
    await fireEvent.click(within(sec).getByRole("button", { name: "Import from ~/.ssh/config" }));
    await flush();
    expect(screen.getByRole("dialog", { name: "Import ~/.ssh/config" })).toBeTruthy();
  });

  it("recent card shows a non-default port", () => {
    app.profiles = [{ ...prof("a", "alpha", "2001:db8::1"), port: 2222 }, prof("b", "beta", "b.example")];
    app.recent = ["a", "b"];
    render(Home);
    const items = recentItems();
    expect(items.map((b) => b.textContent?.replace(/\s+/g, " ").trim())).toEqual([
      "alpha ssh root@[2001:db8::1]:2222",
      "beta ssh root@b.example",
    ]);
  });

  it("recent items name their protocol; Clear empties the list", async () => {
    app.profiles = [{ ...prof("a", "alpha", "a.example"), protocol: "ftps", port: 990 }, prof("b", "beta", "b.example")];
    app.recent = ["a", "b"];
    render(Home);
    expect(recentItems().map((b) => b.querySelector(".uppercase")?.textContent)).toEqual(["ftps", "ssh"]);
    await fireEvent.click(within(recentSection()).getByRole("button", { name: "Clear recent sessions" }));
    expect(app.recent).toEqual([]);
    expect(localStorage.getItem("xaxa.recent")).toBe("[]");
    expect(within(recentSection()).queryByRole("button", { name: "Clear recent sessions" })).toBeNull();
    // Undo brings the list back, after a session opened meanwhile
    const undo = toasts.find((x) => x.message === "Recent sessions cleared");
    expect(undo?.action?.label).toBe("Undo");
    app.recent = ["b"];
    undo!.action!.run();
    expect(app.recent).toEqual(["b", "a"]);
    expect(localStorage.getItem("xaxa.recent")).toBe('["b","a"]');
  });

  describe("getting started checklist", () => {
    const checklist = () => screen.queryByRole("region", { name: "Get started" });
    beforeEach(() => Object.assign(settings.checklist, { palette: false, theme: false, hidden: false }));
    afterEach(() => {
      Object.assign(settings.checklist, { palette: false, theme: false, hidden: false });
      app.settingsOpen = false;
    });

    it("marks the host step done once a profile exists; the palette and theme steps run their action", async () => {
      const keys: KeyboardEvent[] = [];
      const onKey = (e: KeyboardEvent) => keys.push(e);
      addEventListener("keydown", onKey);
      try {
        render(Home);
        const list = within(checklist()!);
        expect(list.getByText(/Add a server/).textContent).toContain("(done)");
        await fireEvent.click(list.getByRole("button", { name: "Open Ctrl+K" }));
        expect(settings.checklist.palette).toBe(true);
        expect(keys.map((e) => [e.ctrlKey, e.code])).toEqual([[true, "KeyK"]]);
        await fireEvent.click(list.getByRole("button", { name: "Appearance settings" }));
        expect(settings.checklist.theme).toBe(true);
        expect(app.settingsOpen).toBe(true);
        // Every step done: the checklist goes away
        expect(checklist()).toBeNull();
      } finally {
        removeEventListener("keydown", onKey);
      }
    });

    it("can be dismissed and stays hidden", async () => {
      app.profiles = [];
      const { unmount } = render(Home);
      expect(within(checklist()!).getByText(/Add a server/).textContent).not.toContain("(done)");
      await fireEvent.click(screen.getByRole("button", { name: "Hide getting started" }));
      expect(settings.checklist.hidden).toBe(true);
      expect(checklist()).toBeNull();
      unmount();
      render(Home);
      expect(checklist()).toBeNull();
    });
  });

  it("all controls have accessible names (empty and filled recent list)", () => {
    const { container, unmount } = render(Home);
    expectAccessibleNames(container);
    unmount();
    app.recent = ["a", "b"];
    expectAccessibleNames(render(Home).container);
  });
});
