import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { clearMocks, mockApi } from "../components/test-utils";
import { stubMatchMedia } from "./test-utils";

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn(),
  ask: vi.fn(),
  save: vi.fn(),
}));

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

import { app, openLocalIn } from "./app.svelte";
import { resetHeads } from "./projects.svelte";
import {
  clearRecentProjects,
  isPinned,
  jumpToPinnedProject,
  movePinnedProject,
  pickAndOpenProjectFolder,
  PINNED_PROJECTS_KEY,
  pinnedIndex,
  pinnedProjects,
  pinProject,
  RECENT_PROJECTS_KEY,
  RECENT_PROJECTS_MAX,
  recentProjects,
  recordRecentProject,
  removeRecentProject,
  resetProjectPins,
  togglePinProject,
  unpinProject,
} from "./projectPins.svelte";

beforeEach(() => {
  stubMatchMedia();
  localStorage.clear();
  resetHeads();
  resetProjectPins();
  vi.mocked(openDialog).mockReset();
  mockApi({});
  Object.assign(app, { tabs: [], order: [], activeId: null, shells: [] });
});

afterEach(() => clearMocks());

describe("pinned projects", () => {
  it("pins, unpins, deduplicates, and persists to localStorage", () => {
    pinProject({ path: "/work/alpha", name: "alpha" });
    pinProject({ path: "/work/beta", name: "beta" });
    pinProject({ path: "/work/alpha/", name: "alpha" }); // trailing slash deduplicated
    expect(pinnedProjects().map((p) => p.path)).toEqual(["/work/alpha/", "/work/beta"]);
    expect(isPinned("/work/alpha")).toBe(true);
    expect(pinnedIndex("/work/beta")).toBe(1);

    // Reload from localStorage
    resetProjectPins();
    expect(pinnedProjects().map((p) => p.name)).toEqual(["alpha", "beta"]);
    expect(localStorage.getItem(PINNED_PROJECTS_KEY)).toContain("alpha");

    unpinProject("/work/alpha");
    expect(isPinned("/work/alpha")).toBe(false);
    expect(pinnedIndex("/work/beta")).toBe(0);
  });

  it("keeps WSL distros distinct for the same path", () => {
    pinProject({ path: "/home/dev/app", distro: "Ubuntu" });
    pinProject({ path: "/home/dev/app", distro: "Debian" });
    expect(pinnedProjects()).toHaveLength(2);
    expect(isPinned("/home/dev/app", "Ubuntu")).toBe(true);
    expect(isPinned("/home/dev/app", "Debian")).toBe(true);
    expect(isPinned("/home/dev/app", null)).toBe(false);
  });

  it("reorders pinned projects and respects bounds", () => {
    pinProject({ path: "/p/1" });
    pinProject({ path: "/p/2" });
    pinProject({ path: "/p/3" });
    expect(movePinnedProject("/p/1", null, -1)).toBe(false);
    expect(movePinnedProject("/p/3", null, 1)).toBe(false);
    expect(movePinnedProject("/p/2", null, -1)).toBe(true);
    expect(pinnedProjects().map((p) => p.name)).toEqual(["2", "1", "3"]);
    expect(togglePinProject({ path: "/p/1" })).toBe(false);
    expect(togglePinProject({ path: "/p/1" })).toBe(true);
  });
});

describe("recent projects", () => {
  it("automatically records projects opened via openLocalIn, deduplicates, and caps at max", () => {
    for (let i = 1; i <= RECENT_PROJECTS_MAX + 3; i++) {
      openLocalIn(null, `/proj/p${i}`);
    }
    expect(recentProjects()).toHaveLength(RECENT_PROJECTS_MAX);
    expect(recentProjects()[0].name).toBe(`p${RECENT_PROJECTS_MAX + 3}`);

    // Re-recording an existing entry moves it to front without duplicating
    recordRecentProject({ path: `/proj/p${RECENT_PROJECTS_MAX}` });
    expect(recentProjects()).toHaveLength(RECENT_PROJECTS_MAX);
    expect(recentProjects()[0].name).toBe(`p${RECENT_PROJECTS_MAX}`);

    removeRecentProject(`/proj/p${RECENT_PROJECTS_MAX}`);
    expect(recentProjects().some((p) => p.name === `p${RECENT_PROJECTS_MAX}`)).toBe(false);

    clearRecentProjects();
    expect(recentProjects()).toEqual([]);
    expect(localStorage.getItem(RECENT_PROJECTS_KEY)).toBe("[]");
  });
});

describe("pickAndOpenProjectFolder", () => {
  it("opens folder dialog, records recent project, and opens local tab", async () => {
    vi.mocked(openDialog).mockResolvedValueOnce("/work/picked");
    const picked = await pickAndOpenProjectFolder("Open folder");
    expect(picked).toBe("/work/picked");
    expect(openDialog).toHaveBeenCalledWith({ directory: true, multiple: false, title: "Open folder" });
    expect(app.tabs).toHaveLength(1);
    expect(app.tabs[0].panes[0].localCwd).toBe("/work/picked");
    expect(recentProjects()[0].path).toBe("/work/picked");
  });

  it("handles cancelled dialog or errors safely", async () => {
    vi.mocked(openDialog).mockResolvedValueOnce(null);
    expect(await pickAndOpenProjectFolder()).toBeNull();
    vi.mocked(openDialog).mockRejectedValueOnce(new Error("no tauri runtime"));
    expect(await pickAndOpenProjectFolder()).toBeNull();
    expect(app.tabs).toHaveLength(0);
  });
});

describe("jumpToPinnedProject (Alt+1..9)", () => {
  it("returns false when slot is out of range or fewer than N projects are pinned", () => {
    pinProject({ path: "/work/one", name: "one" });
    expect(jumpToPinnedProject(0)).toBe(false);
    expect(jumpToPinnedProject(10)).toBe(false);
    expect(jumpToPinnedProject(2)).toBe(false);
  });

  it("opens a terminal when pinned project has no open tabs, and switches to it when already open", () => {
    pinProject({ path: "/work/one", name: "one" });
    pinProject({ path: "/work/two", name: "two" });

    // Closed -> opens new tab in /work/one
    expect(jumpToPinnedProject(1)).toBe(true);
    expect(app.tabs).toHaveLength(1);
    const firstTabId = app.tabs[0].id;
    expect(app.tabs[0].panes[0].localCwd).toBe("/work/one");

    // Open /work/two as second tab
    expect(jumpToPinnedProject(2)).toBe(true);
    expect(app.tabs).toHaveLength(2);
    expect(app.activeId).toBe(app.tabs[1].id);

    // Jumping back to #1 switches to existing tab without opening a 3rd tab
    expect(jumpToPinnedProject(1)).toBe(true);
    expect(app.tabs).toHaveLength(2);
    expect(app.activeId).toBe(firstTabId);
  });
});

describe("another window", () => {
  /** Another window wrote `key`: localStorage changed and this window got a storage event */
  const otherWindowWrites = (key: string, value: unknown): void => {
    localStorage.setItem(key, JSON.stringify(value));
    dispatchEvent(new StorageEvent("storage", { key, newValue: localStorage.getItem(key) }));
  };
  const stored = (key: string): string[] => JSON.parse(localStorage.getItem(key)!).map((p: { path: string }) => p.path);

  it("its pins and recent projects are picked up, so a write from here keeps them", () => {
    pinProject({ path: "/home/user/a" });
    otherWindowWrites(PINNED_PROJECTS_KEY, [{ path: "/home/user/a" }, { path: "/home/user/b" }]);
    expect(isPinned("/home/user/b")).toBe(true);
    pinProject({ path: "/home/user/c" });
    expect(stored(PINNED_PROJECTS_KEY)).toEqual(["/home/user/a", "/home/user/b", "/home/user/c"]);

    recordRecentProject({ path: "/home/user/d" });
    otherWindowWrites(RECENT_PROJECTS_KEY, [{ path: "/home/user/e", lastOpened: 2 }, { path: "/home/user/d", lastOpened: 1 }]);
    expect(recentProjects().map((r) => r.path)).toEqual(["/home/user/e", "/home/user/d"]);
    recordRecentProject({ path: "/home/user/f" });
    expect(stored(RECENT_PROJECTS_KEY)).toEqual(["/home/user/f", "/home/user/e", "/home/user/d"]);
  });
});
