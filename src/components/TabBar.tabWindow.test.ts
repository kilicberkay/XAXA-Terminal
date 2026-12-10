// TabBar in a window holding moved tabs (label tab-N): no sidebar toggle, tabs can go back to the main window
import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockApi } from "./test-utils";

vi.hoisted(() => {
  window.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
    addEventListener() {},
    removeEventListener() {},
  })) as unknown as typeof window.matchMedia;
});
vi.mock("../lib/windowRole", async (orig) => ({
  ...(await orig<typeof import("../lib/windowRole")>()),
  windowLabel: () => "tab-1",
  tabWindow: true,
}));

import { app, type Tab } from "../lib/app.svelte";
import TabBar from "./TabBar.svelte";

const local = (id: string, title: string): Tab => ({
  id,
  kind: "local",
  title,
  shell: null,
  req: null,
  connId: null,
  connecting: false,
  panes: [{ id: `p-${id}`, key: 0, termId: `t-${id}`, exited: false, exitCode: null, joined: false, cwd: null, logging: false, searchSeq: 0 }],
  layout: { cols: 1, rows: 1 },
  focusedPane: `p-${id}`,
  sidePanel: true,
  follow: true,
  offerSave: false,
  reconnect: null,
});

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  mockApi();
  app.connections = {};
  app.tabs = [local("a", "bash")];
  app.order = ["a"];
  app.activeId = "a";
});
afterEach(() => clearMocks());

const labels = () => screen.queryAllByRole("menuitem").map((b) => b.textContent?.trim());
const openMenu = (title: string) =>
  fireEvent.contextMenu(within(screen.getByRole("group", { name: title })).getByRole("button", { name: new RegExp(`^${title}`) }));

describe("TabBar in a tab window", () => {
  it("has no sidebar toggle", () => {
    render(TabBar);
    expect(screen.queryByRole("button", { name: "Toggle sidebar" })).toBeNull();
  });

  it("offers Move to main window; Move to new window only with more than one tab", async () => {
    const { unmount } = render(TabBar);
    await openMenu("bash");
    expect(labels()).toContain("Move to main window");
    expect(labels()).not.toContain("Move to new window");
    unmount();

    app.tabs.push(local("b", "zsh"));
    app.order.push("b");
    render(TabBar);
    await openMenu("zsh");
    expect(labels()).toEqual(expect.arrayContaining(["Move to new window", "Move to main window"]));
  });
});
