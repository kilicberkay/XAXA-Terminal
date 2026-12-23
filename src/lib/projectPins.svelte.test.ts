import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { clearMocks, flush, mockApi } from "../components/test-utils";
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

import { app, openLocalIn, otherWindows } from "./app.svelte";
import { settings } from "./settings.svelte";
import { toasts } from "./toast.svelte";
import { projectKey, resetHeads } from "./projects.svelte";
import {
  dropDuplicateRecents,
  folderShell,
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
  settings.defaultShell = "";
  toasts.length = 0;
});

afterEach(() => clearMocks());

const WSL = { id: "wsl:Ubuntu-24.04", name: "Ubuntu-24.04", path: "wsl.exe", args: [] };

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
  it("automatically records projects opened via openLocalIn, deduplicates, and caps at max", async () => {
    for (let i = 1; i <= RECENT_PROJECTS_MAX + 3; i++) {
      openLocalIn(null, `/proj/p${i}`);
    }
    await flush(); // their repository roots are looked up first
    // Open projects are not shown in Recent, so they do not push closed ones out
    expect(recentProjects()).toHaveLength(RECENT_PROJECTS_MAX + 3);
    expect(recentProjects()[0].name).toBe(`p${RECENT_PROJECTS_MAX + 3}`);
    Object.assign(app, { tabs: [], order: [], activeId: null });

    // Re-recording an existing entry moves it to front without duplicating
    recordRecentProject({ path: `/proj/p${RECENT_PROJECTS_MAX}` });
    expect(recentProjects()).toHaveLength(RECENT_PROJECTS_MAX);
    expect(recentProjects()[0].name).toBe(`p${RECENT_PROJECTS_MAX}`);

    removeRecentProject(`/proj/p${RECENT_PROJECTS_MAX}`);
    expect(recentProjects().some((p) => p.name === `p${RECENT_PROJECTS_MAX}`)).toBe(false);

    for (const p of [...recentProjects()]) removeRecentProject(p.path, p.distro);
    expect(recentProjects()).toEqual([]);
    expect(localStorage.getItem(RECENT_PROJECTS_KEY)).toBe("[]");
  });

  it("a subfolder opened before its repository root is known is recorded as the repository", async () => {
    mockApi({ git_head: () => ({ root: "/code/app", branch: "main", sha: "abc1234", ahead: 0, behind: 0 }) });
    openLocalIn(null, "/code/app/src");
    await flush();
    expect(recentProjects().map((p) => p.path)).toEqual(["/code/app"]);
  });

  it("pinned projects do not use up Recent's places", () => {
    recordRecentProject({ path: "/proj/old" });
    pinProject({ path: "/proj/pinned" });
    recordRecentProject({ path: "/proj/pinned" });
    for (let i = 1; i < RECENT_PROJECTS_MAX; i++) recordRecentProject({ path: `/proj/n${i}` });
    expect(recentProjects().some((p) => p.path === "/proj/old")).toBe(true);
    recordRecentProject({ path: "/proj/last" });
    expect(recentProjects().some((p) => p.path === "/proj/old")).toBe(false);
  });

  it("a folder opened in the default WSL shell is recorded once, with its distro", async () => {
    app.shells = [WSL];
    settings.defaultShell = WSL.id;
    openLocalIn(null, "/home/user/app");
    await flush();
    expect(app.tabs[0].shell).toBe(WSL.id);
    expect(recentProjects()).toMatchObject([{ path: "/home/user/app", distro: "Ubuntu-24.04", shell: WSL.id }]);
    recordRecentProject({ path: "/home/user/app", shell: WSL.id });
    expect(recentProjects()).toHaveLength(1);
  });

  it("drops an older duplicate without a distro when no default shell is chosen and the first shell is that distro", () => {
    const stored = [
      { path: "/home/user/app", name: "app", distro: "Ubuntu-24.04", shell: WSL.id, lastOpened: 2 },
      { path: "/home/user/app", name: "app", lastOpened: 1 },
    ];
    localStorage.setItem(RECENT_PROJECTS_KEY, JSON.stringify(stored));
    resetProjectPins();
    expect(recentProjects()).toHaveLength(2); // the shells are not loaded yet
    app.shells = [WSL, { id: "/usr/bin/bash", name: "bash", path: "/usr/bin/bash", args: [] }];
    dropDuplicateRecents();
    expect(recentProjects().map((p) => p.distro ?? null)).toEqual(["Ubuntu-24.04"]);
    expect(JSON.parse(localStorage.getItem(RECENT_PROJECTS_KEY)!)).toHaveLength(1); // saved
  });

  it("drops an older duplicate without a distro when the default shell is that distro", () => {
    const stored = [
      { path: "/home/user/app", name: "app", distro: "Ubuntu-24.04", shell: WSL.id, lastOpened: 2 },
      { path: "/home/user/app/", name: "app", lastOpened: 1 },
      { path: "/home/user/other", name: "other", lastOpened: 0 },
    ];
    localStorage.setItem(RECENT_PROJECTS_KEY, JSON.stringify(stored));
    resetProjectPins();
    expect(recentProjects()).toHaveLength(3); // the default shell is not that distro: both kept
    settings.defaultShell = WSL.id;
    resetProjectPins();
    expect(recentProjects().map((p) => [p.path, p.distro ?? null])).toEqual([
      ["/home/user/app", "Ubuntu-24.04"],
      ["/home/user/other", null],
    ]);
  });
});

describe("folderShell", () => {
  it("maps WSL folders to their distro's shell, fixed drive folders under /mnt for a default WSL shell", () => {
    const cmd = { id: "C:\\Windows\\cmd.exe", name: "cmd", path: "C:\\Windows\\cmd.exe", args: [] };
    const shells = [WSL, cmd];
    const at = (path: string, distro: string | null = null, fixedDrive = !distro) => ({ distro, path, fixedDrive });
    expect(folderShell(at("/home/user", "ubuntu-24.04"), shells, null)).toEqual({ shell: WSL.id, path: "/home/user" });
    expect(folderShell(at("/home/user", "Debian"), shells, WSL.id)).toBeNull();
    expect(folderShell(at("C:\\src\\app\\"), shells, WSL.id)).toEqual({ shell: WSL.id, path: "/mnt/c/src/app" });
    expect(folderShell(at("D:\\"), shells, WSL.id)).toEqual({ shell: WSL.id, path: "/mnt/d" });
    expect(folderShell(at("C:\\src"), shells, cmd.id)).toEqual({ shell: null, path: "C:\\src" });
    expect(folderShell(at("/home/user"), shells, null)).toEqual({ shell: null, path: "/home/user" });
    // WSL does not mount a network (mapped) or removable drive: it opens in a Windows shell, not under /mnt
    expect(folderShell(at("L:\\team\\app", null, false), [{ ...WSL, path: "C:\\Windows\\System32\\wsl.exe" }, cmd], WSL.id)).toEqual({
      shell: cmd.id,
      path: "L:\\team\\app",
    });
    expect(folderShell(at("L:\\", null, false), shells, cmd.id)).toEqual({ shell: null, path: "L:\\" });
  });
});

describe("pickAndOpenProjectFolder", () => {
  it("opens folder dialog, records recent project, and opens local tab", async () => {
    mockApi({ local_folder_target: (a) => ({ distro: null, path: a.path }) });
    vi.mocked(openDialog).mockResolvedValueOnce("/work/picked");
    const picked = await pickAndOpenProjectFolder("Open folder");
    expect(picked).toBe("/work/picked");
    expect(openDialog).toHaveBeenCalledWith({ directory: true, multiple: false, title: "Open folder" });
    expect(app.tabs).toHaveLength(1);
    expect(app.tabs[0].panes[0].localCwd).toBe("/work/picked");
    expect(recentProjects()[0].path).toBe("/work/picked");
  });

  it("opens a picked WSL folder in its distro's shell, recorded once", async () => {
    const api = mockApi({ local_folder_target: () => ({ distro: "Ubuntu-24.04", path: "/home/user/Projects/foo" }) });
    app.shells = [WSL];
    settings.defaultShell = WSL.id;
    const picked = "\\\\wsl.localhost\\Ubuntu-24.04\\home\\user\\Projects\\foo";
    vi.mocked(openDialog).mockResolvedValueOnce(picked);
    expect(await pickAndOpenProjectFolder()).toBe(picked);
    expect(api.argsOf("local_folder_target")).toEqual([{ path: picked }]);
    expect(app.tabs).toHaveLength(1);
    expect(app.tabs[0].shell).toBe(WSL.id);
    expect(app.tabs[0].panes[0].localCwd).toBe("/home/user/Projects/foo");
    expect(recentProjects()).toMatchObject([{ path: "/home/user/Projects/foo", distro: "Ubuntu-24.04" }]);
    expect(recentProjects()).toHaveLength(1);
  });

  it("an undetected distro or a folder the backend refuses opens nothing and says why", async () => {
    mockApi({ local_folder_target: () => ({ distro: "Gone", path: "/srv" }) });
    app.shells = [WSL];
    vi.mocked(openDialog).mockResolvedValueOnce("\\\\wsl$\\Gone\\srv");
    expect(await pickAndOpenProjectFolder()).toBeNull();
    expect(toasts.at(-1)).toMatchObject({ kind: "error", message: "The WSL distribution “Gone” is not available" });
    mockApi({
      local_folder_target: () => {
        throw "err.local.cwd";
      },
    });
    vi.mocked(openDialog).mockResolvedValueOnce("\\\\server.example.com\\share");
    expect(await pickAndOpenProjectFolder()).toBeNull();
    expect(toasts.at(-1)).toMatchObject({ kind: "error", message: "Working folder not found" });
    expect(app.tabs).toHaveLength(0);
    expect(recentProjects()).toEqual([]);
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

describe("a project saved with a drive letter", () => {
  const PIN = { path: "L:\\srv\\app", name: "app", shell: "powershell" };
  const opened = () => app.tabs.map((tab) => [tab.shell, tab.panes[0].localCwd]);

  it("opens in its distro when the drive is a mapped WSL share, once; the pin stays as saved", async () => {
    const ipc = mockApi({ local_folder_target: () => ({ distro: "Ubuntu-24.04", path: "/srv/app" }) });
    app.shells = [WSL];
    pinProject(PIN);
    const saved = localStorage.getItem(PINNED_PROJECTS_KEY);
    jumpToPinnedProject(1);
    await flush();
    expect(ipc.argsOf("local_folder_target")).toEqual([{ path: PIN.path }]);
    expect(opened()).toEqual([[WSL.id, "/srv/app"]]);
    // It is open now under its distro: the next jump goes there
    openLocalIn(null, "/work/other");
    jumpToPinnedProject(1);
    await flush();
    expect(app.tabs).toHaveLength(2);
    expect(app.activeId).toBe(app.tabs[0].id);
    expect(localStorage.getItem(PINNED_PROJECTS_KEY)).toBe(saved);
  });

  it("opens as saved when it is no WSL share, its distro is not detected or the folder cannot be read", async () => {
    app.shells = [WSL];
    pinProject(PIN);
    const answers: (() => unknown)[] = [
      () => ({ distro: null, path: PIN.path, fixedDrive: false }),
      () => ({ distro: "Gone", path: "/srv/app" }),
      () => {
        throw "err.local.cwd";
      },
    ];
    for (const local_folder_target of answers) {
      mockApi({ local_folder_target });
      Object.assign(app, { tabs: [], order: [], activeId: null });
      jumpToPinnedProject(1);
      await flush();
      expect(opened()).toEqual([["powershell", PIN.path]]);
    }
    expect(toasts).toEqual([]);
  });
});

describe("jumpToPinnedProject with the project open in a tab window", () => {
  it("brings that window forward instead of opening a second terminal", async () => {
    const ipc = mockApi({ tab_window_focus: () => undefined });
    pinProject({ path: "/work/one", name: "one" });
    otherWindows.set("tab-1", { live: true, work: 0, waiting: 0, projects: [{ key: projectKey("/work/one", null), name: "one" }] });
    try {
      expect(jumpToPinnedProject(1)).toBe(true);
      expect(app.tabs).toHaveLength(0);
      expect(ipc.argsOf("tab_window_focus")).toEqual([{ label: "tab-1" }]);
    } finally {
      otherWindows.clear();
    }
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

  it("a cleared storage reloads, an unrelated key is ignored and a corrupt list reads as empty", () => {
    pinProject({ path: "/home/user/a" });
    localStorage.setItem(PINNED_PROJECTS_KEY, JSON.stringify([{ path: "/home/user/b" }]));
    dispatchEvent(new StorageEvent("storage", { key: "xaxa.unrelated", newValue: "1" }));
    expect(pinnedProjects().map((p) => p.path)).toEqual(["/home/user/a"]);
    localStorage.clear();
    dispatchEvent(new StorageEvent("storage", { key: null }));
    expect(pinnedProjects()).toEqual([]);
    otherWindowWrites(PINNED_PROJECTS_KEY, [{ path: "/home/user/c" }]);
    localStorage.setItem(RECENT_PROJECTS_KEY, "{not json");
    expect(() => dispatchEvent(new StorageEvent("storage", { key: RECENT_PROJECTS_KEY }))).not.toThrow();
    expect(recentProjects()).toEqual([]);
    expect(pinnedProjects().map((p) => p.path)).toEqual(["/home/user/c"]);
  });
});
