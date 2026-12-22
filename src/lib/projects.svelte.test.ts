// Projects view model: git HEAD cache and debounce, grouping by repository / folder / Other
import { flushSync } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stubMatchMedia } from "./test-utils";

stubMatchMedia();
const { api } = await import("./api");
const {
  folderHead,
  groupProjects,
  projectKey,
  mixedTabs,
  projectColor,
  projectTab,
  refreshHead,
  resetHeads,
  resetProjectColors,
  separateTab,
  setProjectColor,
  CACHE_MAX,
  CHANGES_POLL_MS,
  HEAD_DEBOUNCE_MS,
  HEAD_POLL_MS,
} = await import("./projects.svelte");
const { app, applyStatusReport, paneActions } = await import("./app.svelte");
// Refreshes the folder of an agent that stops working
await import("./agentReview.svelte");
type Pane = import("./app.svelte").Pane;
type Tab = import("./app.svelte").Tab;
type GitHead = import("./api").GitHead;

/** The Projects view on screen (something reads the grouping reactively); returns its unmount */
const views: (() => void)[] = [];
function show(): () => void {
  const stop = $effect.root(() => {
    $effect(() => void groupProjects([]));
  });
  flushSync();
  const hide = (): void => {
    stop();
    flushSync();
  };
  views.push(hide);
  return hide;
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

let seq = 0;
const pane = (o: Partial<Pane> = {}): Pane => ({
  id: `pane-${++seq}`,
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
const tab = (id: string, panes: Pane[], o: Partial<Tab> = {}): Tab => ({
  id,
  kind: "local",
  title: id,
  shell: null,
  req: null,
  connId: null,
  connecting: false,
  panes,
  layout: { cols: 1, rows: 1 },
  focusedPane: panes[0].id,
  sidePanel: true,
  follow: true,
  offerSave: false,
  reconnect: null,
  ...o,
});

let heads: Record<string, GitHead | null>;
let gitHead: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.useFakeTimers();
  resetHeads();
  heads = {};
  gitHead = vi.spyOn(api, "gitHead").mockImplementation(async (path) => heads[path] ?? null);
});
afterEach(async () => {
  for (const hide of views.splice(0)) hide();
  await Promise.resolve(); // the view's unsubscribe runs in a microtask
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("git HEAD cache", () => {
  it("looks a folder up once; refreshes go at most once per repository per window, the last one at its end", async () => {
    show();
    const head = { root: "/home/user/app", branch: "main", sha: null, ahead: null, behind: null };
    heads["/home/user/app"] = head;
    heads["/home/user/app/src"] = head;
    expect(folderHead("/home/user/app", null)).toBeUndefined();
    expect(folderHead("/home/user/app", null)).toBeUndefined(); // in flight: not asked again
    await flush();
    expect(folderHead("/home/user/app", null)).toEqual(head);
    expect(gitHead).toHaveBeenCalledTimes(1);

    // A new prompt right after: waits for the window, several become one
    heads["/home/user/app"] = { ...head, branch: "feature/x" };
    refreshHead("/home/user/app", null);
    refreshHead("/home/user/app", null);
    expect(gitHead).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(HEAD_DEBOUNCE_MS);
    await flush();
    expect(gitHead).toHaveBeenCalledTimes(2);
    expect(folderHead("/home/user/app", null)?.branch).toBe("feature/x");

    // Another folder of the same repository shares its window once its root is known
    folderHead("/home/user/app/src", null);
    await flush();
    expect(gitHead).toHaveBeenCalledTimes(3);
    refreshHead("/home/user/app/src", null);
    expect(gitHead).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(HEAD_DEBOUNCE_MS);
    expect(gitHead).toHaveBeenCalledTimes(4);
  });

  it("a folder never looked up is not refreshed; the distro is part of the key; a failed lookup is no repository", async () => {
    refreshHead("/home/user/app", null);
    expect(gitHead).not.toHaveBeenCalled();
    folderHead("/home/user/app", "Ubuntu");
    expect(gitHead).toHaveBeenLastCalledWith("/home/user/app", "Ubuntu", true);
    gitHead.mockRejectedValueOnce("err.local.cwd");
    folderHead("/srv/gone", null);
    await flush();
    expect(folderHead("/srv/gone", null)).toBeNull();
  });

  it("no refresh while the view is hidden; shown again, each folder it reads is looked up once more", async () => {
    const hide = show();
    heads["/home/user/app"] = { root: "/home/user/app", branch: "main", sha: null, ahead: null, behind: null };
    folderHead("/home/user/app", null);
    await flush();
    hide();
    await flush();
    await vi.advanceTimersByTimeAsync(HEAD_DEBOUNCE_MS);
    refreshHead("/home/user/app", null);
    await vi.advanceTimersByTimeAsync(HEAD_DEBOUNCE_MS);
    expect(gitHead).toHaveBeenCalledTimes(1);

    heads["/home/user/app"] = { ...heads["/home/user/app"]!, branch: "feature/x" };
    show();
    expect(folderHead("/home/user/app", null)?.branch).toBe("main"); // the cached one until the answer
    expect(gitHead).toHaveBeenCalledTimes(2);
    folderHead("/home/user/app", null);
    expect(gitHead).toHaveBeenCalledTimes(2);
    await flush();
    expect(folderHead("/home/user/app", null)?.branch).toBe("feature/x");
  });

  it("while shown, a branch switched without a prompt (an agent ran git) shows up within HEAD_POLL_MS", async () => {
    heads["/home/user/app"] = { root: "/home/user/app", branch: "main", sha: null, ahead: null, behind: null };
    const branches: (string | undefined)[] = [];
    const app = tab("app", [pane({ localCwd: "/home/user/app" })]);
    views.push(
      $effect.root(() => {
        $effect(() => void branches.push(groupProjects([app]).projects[0]?.branch));
      }),
    );
    flushSync();
    await flush();
    flushSync();
    heads["/home/user/app"] = { ...heads["/home/user/app"]!, branch: "release/0.9.24" };
    await vi.advanceTimersByTimeAsync(HEAD_POLL_MS);
    await flush();
    flushSync();
    expect(branches.at(-1)).toBe("release/0.9.24");
  });

  it("a git-changed event reads only a repository this window shows", async () => {
    const { mockApi, clearMocks } = await import("../components/test-utils");
    const { emit } = await import("@tauri-apps/api/event");
    mockApi();
    // The watcher listens only inside Tauri
    (globalThis as { isTauri?: boolean }).isTauri = true;
    try {
      show();
      await flush();
      heads["/home/user/app"] = { root: "/home/user/app", branch: "main", sha: null, ahead: null, behind: null };
      folderHead("/home/user/app", null);
      await flush();
      expect(gitHead).toHaveBeenCalledTimes(1);
      await emit("git-changed", { root: "/home/user/other", distro: null });
      await flush();
      expect(gitHead).toHaveBeenCalledTimes(1);
      await emit("git-changed", { root: "/home/user/app", distro: null });
      await flush();
      expect(gitHead).toHaveBeenLastCalledWith("/home/user/app", null, true);
      expect(gitHead).toHaveBeenCalledTimes(2);
    } finally {
      delete (globalThis as { isTauri?: boolean }).isTauri;
      clearMocks();
    }
  });

  it("a refresh that changes only ahead/behind re-runs the reader", async () => {
    show();
    heads["/home/user/app"] = { root: "/home/user/app", branch: "main", sha: null, ahead: 0, behind: 0 };
    const seen: (number | null | undefined)[] = [];
    views.push(
      $effect.root(() => {
        $effect(() => void seen.push(folderHead("/home/user/app", null)?.ahead));
      }),
    );
    flushSync();
    await flush();
    flushSync();
    heads["/home/user/app"] = { ...heads["/home/user/app"]!, ahead: 2, behind: 1 };
    await vi.advanceTimersByTimeAsync(HEAD_DEBOUNCE_MS);
    refreshHead("/home/user/app", null);
    await flush();
    flushSync();
    expect(seen).toEqual([undefined, 0, 2]);
  });

  it("one lookup of a folder at a time; what changed meanwhile is read once after it", async () => {
    show();
    const answers: ((h: GitHead) => void)[] = [];
    gitHead.mockImplementation(() => new Promise<GitHead | null>((resolve) => answers.push(resolve)));
    const head = (branch: string): GitHead => ({ root: "/home/user/app", branch, sha: null, ahead: null, behind: null });
    folderHead("/home/user/app", null);
    await vi.advanceTimersByTimeAsync(HEAD_DEBOUNCE_MS);
    refreshHead("/home/user/app", null); // not resolved yet: the folder is not known, so no refresh
    expect(answers).toHaveLength(1);
    answers[0](head("main"));
    await flush();
    await vi.advanceTimersByTimeAsync(HEAD_DEBOUNCE_MS);
    refreshHead("/home/user/app", null);
    await vi.advanceTimersByTimeAsync(HEAD_DEBOUNCE_MS);
    refreshHead("/home/user/app", null);
    refreshHead("/home/user/app", null);
    await vi.advanceTimersByTimeAsync(HEAD_DEBOUNCE_MS);
    expect(answers).toHaveLength(2);
    answers[1](head("old"));
    await flush();
    expect(answers).toHaveLength(3);
    answers[2](head("new"));
    await flush();
    expect(answers).toHaveLength(3);
    expect(folderHead("/home/user/app", null)?.branch).toBe("new");
  });

  it("a folder that never answers has one lookup, however long it is polled", async () => {
    gitHead.mockImplementation(() => new Promise<GitHead | null>(() => {}));
    const t = tab("app", [pane({ localCwd: "/mnt/gone" })]);
    views.push(
      $effect.root(() => {
        $effect(() => void groupProjects([t]));
      }),
    );
    flushSync();
    await vi.advanceTimersByTimeAsync(HEAD_POLL_MS * 24);
    expect(gitHead).toHaveBeenCalledTimes(1);
  });

  it("an exited WSL terminal is not looked up (it would start the distro), and keeps its project", async () => {
    heads["/home/user/app"] = { root: "/home/user/app", branch: "main", sha: null, ahead: null, behind: null };
    const t = tab("app", [pane({ localCwd: "/home/user/app" })], { shell: "wsl:Ubuntu" });
    app.tabs = [t];
    let groups: ReturnType<typeof groupProjects>["projects"] = [];
    views.push(
      $effect.root(() => {
        $effect(() => void (groups = groupProjects(app.tabs).projects));
      }),
    );
    flushSync();
    await flush();
    flushSync();
    expect(groups[0].branch).toBe("main");
    const reads = gitHead.mock.calls.length;
    app.tabs[0].panes[0].exited = true;
    await vi.advanceTimersByTimeAsync(HEAD_POLL_MS * 5);
    flushSync();
    expect(gitHead).toHaveBeenCalledTimes(reads);
    expect(groups.map((g) => [g.name, g.branch])).toEqual([["app", "main"]]);
    app.tabs = [];
  });

  it("remembers at most CACHE_MAX folders, dropping the one written longest ago", async () => {
    for (let i = 0; i <= CACHE_MAX; i++) folderHead(`/srv/d${i}`, null);
    await flush();
    expect(gitHead).toHaveBeenCalledTimes(CACHE_MAX + 1);
    expect(folderHead(`/srv/d${CACHE_MAX}`, null)).toBeNull();
    expect(folderHead("/srv/d0", null)).toBeUndefined();
    expect(gitHead).toHaveBeenCalledTimes(CACHE_MAX + 2);
  });
});

describe("uncommitted changes cadence", () => {
  let summary: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    heads["/home/user/app"] = { root: "/home/user/app", branch: "main", sha: null, ahead: null, behind: null };
    summary = vi.spyOn(api, "gitChangeSummary").mockResolvedValue(null);
  });
  /** The view shows a pane in the repository; its first lookup reads the changes */
  const showApp = async (): Promise<void> => {
    const t = tab("app", [pane({ localCwd: "/home/user/app" })]);
    views.push(
      $effect.root(() => {
        $effect(() => void groupProjects([t]));
      }),
    );
    flushSync();
    await flush();
    expect(summary).toHaveBeenCalledTimes(1);
  };

  it("the poll reads them every CHANGES_POLL_MS while HEAD is read every HEAD_POLL_MS", async () => {
    await showApp();
    const headReads = gitHead.mock.calls.length;
    await vi.advanceTimersByTimeAsync(CHANGES_POLL_MS - HEAD_POLL_MS);
    expect(gitHead.mock.calls.length).toBeGreaterThanOrEqual(headReads + 3);
    expect(summary).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(HEAD_POLL_MS);
    expect(summary).toHaveBeenCalledTimes(2);
  });

  it("ahead/behind are counted with the changes; between them the poll keeps the last count, and another branch gets its own", async () => {
    heads["/home/user/app"] = { ...heads["/home/user/app"]!, ahead: 2, behind: 1 };
    // Like the backend: no counts unless asked
    gitHead.mockImplementation(async (path: string, _d: string | null, counts = true) => {
      const h = heads[path];
      return h ? { ...h, ...(counts ? {} : { ahead: null, behind: null }) } : null;
    });
    await showApp();
    const counted = () => gitHead.mock.calls.filter((c: unknown[]) => c[2]).length;
    const seen = () => folderHead("/home/user/app", null);
    const first = counted();
    await vi.advanceTimersByTimeAsync(HEAD_POLL_MS * 2);
    flushSync();
    expect(counted()).toBe(first);
    expect(seen()).toMatchObject({ ahead: 2, behind: 1 });
    heads["/home/user/app"] = { ...heads["/home/user/app"]!, branch: "next", ahead: 5, behind: 0 };
    await vi.advanceTimersByTimeAsync(HEAD_POLL_MS);
    flushSync();
    await flush();
    await flush();
    flushSync();
    expect(counted()).toBe(first + 1);
    expect(seen()).toMatchObject({ branch: "next", ahead: 5, behind: 0 });
  });

  it("a repository that takes long to read is polled at a tenth of that pace, a failed read too", async () => {
    summary.mockImplementation(() => new Promise((_, no) => setTimeout(() => no("timeout"), 10_000)));
    await showApp();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(summary).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(summary).toHaveBeenCalledTimes(2);
  });

  it("a prompt, the window gaining focus and an agent that stops working read them at the next lookup", async () => {
    await showApp();
    await vi.advanceTimersByTimeAsync(HEAD_DEBOUNCE_MS);
    refreshHead("/home/user/app", null);
    await flush();
    expect(summary).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(HEAD_DEBOUNCE_MS);
    dispatchEvent(new Event("focus"));
    flushSync();
    await flush();
    expect(summary).toHaveBeenCalledTimes(3);

    app.tabs = [tab("agent", [pane({ localCwd: "/home/user/app" })])];
    const agent = app.tabs[0].panes[0];
    applyStatusReport(agent, { id: "", state: "working", app: "claude-code" });
    await vi.advanceTimersByTimeAsync(HEAD_DEBOUNCE_MS);
    expect(summary).toHaveBeenCalledTimes(3);
    applyStatusReport(agent, { id: "", state: "done", app: "claude-code" });
    await flush();
    expect(summary).toHaveBeenCalledTimes(4);
    app.tabs = [];
  });
});

describe("project colors", () => {
  it("another window's colors are picked up, so a change from here keeps them", () => {
    localStorage.clear();
    resetProjectColors();
    setProjectColor("\n/w/a", "purple");
    const value = JSON.stringify({ "\n/w/a": "purple", "\n/w/b": "green" });
    localStorage.setItem("xaxa.projectColors", value);
    dispatchEvent(new StorageEvent("storage", { key: "xaxa.projectColors", newValue: value }));
    expect(projectColor("\n/w/b")).toBe("green");
    setProjectColor("\n/w/c", "red");
    expect(JSON.parse(localStorage.getItem("xaxa.projectColors")!)).toEqual({ "\n/w/a": "purple", "\n/w/b": "green", "\n/w/c": "red" });
    localStorage.clear();
    resetProjectColors();
  });
});

describe("groupProjects", () => {
  it("repository root, else folder; order of first appearance; a tab in two projects is under both", async () => {
    heads["/home/user/app/src"] = { root: "/home/user/app", branch: "main", sha: null, ahead: null, behind: null };
    heads["/home/user/tools"] = { root: "/home/user/tools", branch: null, sha: "1a2b3c4", ahead: null, behind: null };
    const mixed = tab("mixed", [pane({ localCwd: "/home/user/app/src" }), pane({ localCwd: "/tmp/scratch" })]);
    const tools = tab("tools", [pane({ localCwd: "/home/user/tools" })], { shell: "wsl:Ubuntu" });
    groupProjects([mixed, tools]);
    await flush();
    const { projects, other, unknownCwd } = groupProjects([mixed, tools]);
    expect(projects.map((p) => [p.name, p.branch, p.detached, p.cwd, p.shell, p.rows.map((r) => r.tab.id)])).toEqual([
      ["app", "main", false, "/home/user/app", null, ["mixed"]],
      ["scratch", undefined, undefined, "/tmp/scratch", null, ["mixed"]],
      ["tools", "1a2b3c4", true, "/home/user/tools", "wsl:Ubuntu", ["tools"]],
    ]);
    expect(gitHead).toHaveBeenCalledWith("/home/user/tools", "Ubuntu", true);
    expect(other).toEqual([]);
    expect(unknownCwd).toBe(false);
  });

  it("two repositories with the same name get their parent folder", async () => {
    heads["/home/user/work/api"] = { root: "/home/user/work/api", branch: "main", sha: null, ahead: null, behind: null };
    heads["/home/user/oss/api"] = { root: "/home/user/oss/api", branch: "dev", sha: null, ahead: null, behind: null };
    const tabs = [tab("a", [pane({ localCwd: "/home/user/work/api" })]), tab("b", [pane({ localCwd: "/home/user/oss/api" })])];
    groupProjects(tabs);
    await flush();
    expect(groupProjects(tabs).projects.map((p) => [p.name, p.parent])).toEqual([
      ["api", "work"],
      ["api", "oss"],
    ]);
  });

  it("same names get as many parent folders as it takes to tell them apart", () => {
    const dirs = ["/srv/a/work/api", "/srv/b/work/api", "/home/user/oss/api", "/opt/tool"];
    const tabs = dirs.map((d, i) => tab(`t${i}`, [pane({ localCwd: d })]));
    expect(groupProjects(tabs).projects.map((p) => [p.name, p.parent])).toEqual([
      ["api", "a/work"],
      ["api", "b/work"],
      ["api", "oss"],
      ["tool", undefined],
    ]);
  });

  it("Windows: one project per folder whatever its spelling (case, separators, Git Bash /c/, trailing slash)", () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Windows NT 10.0; Win64; x64)");
    const spellings = ["C:\\Src\\App", "c:/src/app/", "/c/src/app", "C:\\src\\app\\"];
    const tabs = spellings.map((d, i) => tab(`t${i}`, [pane({ localCwd: d })]));
    const { projects } = groupProjects(tabs);
    expect(projects.map((p) => [p.name, p.cwd, p.rows.length])).toEqual([["App", "C:\\Src\\App", 4]]);
    // One lookup for all of them; a WSL path keeps its case
    expect(gitHead).toHaveBeenCalledTimes(1);
    const wsl = [tab("w1", [pane({ localCwd: "/home/App" })], { shell: "wsl:Ubuntu" }), tab("w2", [pane({ localCwd: "/home/app" })], { shell: "wsl:Ubuntu" })];
    expect(groupProjects(wsl).projects).toHaveLength(2);
  });

  it("macOS: one project per folder whatever its case", () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const tabs = ["/Users/me/code/app", "/Users/me/Code/App/"].map((d, i) => tab(`t${i}`, [pane({ localCwd: d })]));
    expect(groupProjects(tabs).projects.map((p) => p.rows.length)).toEqual([2]);
    expect(projectKey("/Users/me/code/app", null)).toBe(projectKey("/Users/me/Code/App", null));
  });

  it("plain wsl.exe (distro unknown): its folder is not grouped", () => {
    const plain = tab("wsl", [pane({ localCwd: "/x/proj" })], { shell: "C:\\Windows\\System32\\wsl.exe" });
    const { projects, other, unknownCwd } = groupProjects([plain]);
    expect(projects).toEqual([]);
    expect(other.map((p) => p.key)).toEqual(["tab:wsl"]);
    expect(unknownCwd).toBe(true);
    expect(gitHead).not.toHaveBeenCalled();
  });

  it("a shell that never reported its folder (zsh, pwsh) stays in the folder it opened in, with the hint once a line went", () => {
    const opened = pane({ localCwd: "/home/user/app" });
    const reporting = pane({ localCwd: "/home/user/app", cwdState: "reported" });
    expect(groupProjects([tab("zsh", [opened, reporting])]).unknownCwd).toBe(false);
    const unsure = pane({ localCwd: "/home/user/app", cwdState: "unsure" });
    const { projects, other, unknownCwd } = groupProjects([tab("zsh", [opened, reporting, unsure])]);
    expect(projects.map((p) => [p.key, p.rows.map((r) => r.pane)])).toEqual([["\n/home/user/app", [opened, reporting, unsure]]]);
    expect(other).toEqual([]);
    expect(unknownCwd).toBe(true);
  });

  it("Other: SSH panes by host, ssh inside a local pane by the reported host, unknown folders by tab", () => {
    const req = { host: "192.0.2.10", port: 22, username: "deploy", auth: "agent", keyPath: null, profileId: null, secret: null, saveSecret: false, jumpProfileId: null } as Tab["req"];
    const ssh = tab("web", [pane(), pane({ localCwd: "/home/user/app" })], { kind: "ssh", req });
    const local = tab("bash", [pane(), pane({ localCwd: "/home/user/app", remoteHost: "db-01" })]);
    const { projects, other, unknownCwd } = groupProjects([ssh, local]);
    expect(projects).toEqual([]); // an SSH pane's folder is never a local project
    expect(other.map((p) => [p.key, p.name, p.rows.length])).toEqual([
      ["host:deploy@192.0.2.10:22", "deploy@192.0.2.10:22", 2],
      ["tab:bash", "bash", 1],
      ["host:db-01", "db-01", 1],
    ]);
    expect(other.every((p) => !p.cwd)).toBe(true);
    expect(unknownCwd).toBe(true);
    expect(gitHead).not.toHaveBeenCalled();
  });
});

describe("project tabs", () => {
  /** Tabs in app state (moves work on its proxies); folders without a repository group as plain folders */
  function setTabs(...tabs: Tab[]): Tab[] {
    app.tabs = tabs;
    app.order = tabs.map((t) => t.id);
    app.activeId = tabs[0].id;
    return app.tabs;
  }
  afterEach(() => {
    app.tabs = [];
    app.order = [];
    app.activeId = null;
    paneActions.clear();
  });

  it("projectTab: a local tab holding only the project's panes, the first row's first; none when every tab is shared", () => {
    const [mixed, own] = setTabs(
      tab("mixed", [pane({ localCwd: "/w/app" }), pane({ localCwd: "/w/lib" })]),
      tab("own", [pane({ localCwd: "/w/app" }), pane({ localCwd: "/w/app" })]),
      tab("ssh", [pane({ localCwd: "/w/lib", source: { kind: "local", shell: null, title: "bash" } })], { kind: "ssh" }),
    );
    const { projects } = groupProjects(app.tabs);
    const [appP, lib] = projects;
    expect(projectTab(appP)).toBe(own);
    // lib is in the mixed tab and in an SSH tab: neither is its own
    expect(projectTab(lib)).toBeUndefined();
    expect(mixedTabs(appP, projects)).toEqual([mixed]);
    expect(mixedTabs(lib, projects)).toEqual([mixed]);
  });

  it("mixedTabs: panes in Other (folder unknown) do not make a tab mixed", () => {
    setTabs(tab("t", [pane({ localCwd: "/w/app" }), pane()]));
    const { projects, other } = groupProjects(app.tabs);
    expect(other).toHaveLength(1);
    expect(mixedTabs(projects[0], projects)).toEqual([]);
    expect(projectTab(projects[0])).toBeUndefined();
  });

  it("separateTab: the first pane's project stays, the others move with their shells to their own tab or a new one", async () => {
    const attach = vi.spyOn(api, "termAttach").mockResolvedValue(1);
    const [mixed, libTab] = setTabs(
      tab("mixed", [
        pane({ localCwd: "/w/app", termId: "t1" }),
        pane({ localCwd: "/w/lib", termId: "t2" }),
        pane({ localCwd: "/w/docs", termId: "t3" }),
        pane({ localCwd: "/w/docs", termId: "t4" }),
      ], { layout: { cols: 4, rows: 1 } }),
      tab("lib", [pane({ localCwd: "/w/lib", termId: "t5" })]),
    );
    for (const p of mixed.panes) paneActions.set(p.id, { text: async () => "" } as never);
    await separateTab(mixed, groupProjects(app.tabs).projects);
    expect(attach.mock.calls.map((c) => c[0])).toEqual(["t2", "t3", "t4"]);
    expect(mixed.panes.map((p) => p.termId)).toEqual(["t1"]);
    expect(libTab.panes.map((p) => p.termId)).toEqual(["t5", "t2"]);
    // docs had no tab of its own: both of its panes are in one new tab
    const docs = app.tabs.at(-1)!;
    expect(app.tabs).toHaveLength(3);
    expect(docs.panes.map((p) => p.termId)).toEqual(["t3", "t4"]);
    expect(groupProjects(app.tabs).projects.flatMap((g) => mixedTabs(g, groupProjects(app.tabs).projects))).toEqual([]);
  });

  it("skips git polling while vault is locked and preserves cached git roots on transient lock errors", async () => {
    show();
    heads["/home/user/app"] = { root: "/home/user/app", branch: "main", sha: null, ahead: 0, behind: 0 };
    folderHead("/home/user/app", null);
    await flush();
    expect(folderHead("/home/user/app", null)?.branch).toBe("main");
    const beforeCalls = gitHead.mock.calls.length;

    app.vault = "locked";
    try {
      await vi.advanceTimersByTimeAsync(HEAD_POLL_MS * 2);
      await flush();
      expect(gitHead.mock.calls.length).toBe(beforeCalls);
      expect(folderHead("/home/user/app", null)?.branch).toBe("main");
    } finally {
      app.vault = "unlocked";
    }
  });

  it("queues a pending change refresh when invalidated mid-flight and preserves last summary on transient error", async () => {
    heads["/home/user/app"] = { root: "/home/user/app", branch: "main", sha: null, ahead: null, behind: null };
    let resolveFirst!: (v: import("./api").GitChangeSummary | null) => void;
    let call = 0;
    const summarySpy = vi.spyOn(api, "gitChangeSummary").mockImplementation(() => {
      call++;
      if (call === 1) return new Promise((r) => (resolveFirst = r));
      if (call === 2) return Promise.resolve({ root: "/home/user/app", files: 3, untracked: 1, insertions: 8, deletions: 3, worktree: false });
      return Promise.reject(new Error("transient git failure"));
    });
    const t = tab("app", [pane({ localCwd: "/home/user/app" })]);
    let lastSummary: import("./api").GitChangeSummary | null = null;
    const { repoChanges } = await import("./projects.svelte");
    views.push(
      $effect.root(() => {
        $effect(() => {
          void groupProjects([t]);
          lastSummary = repoChanges("/home/user/app", null);
        });
      }),
    );
    flushSync();
    await flush();
    expect(summarySpy).toHaveBeenCalledTimes(1);
    // Invalidate while first call is in-flight
    window.dispatchEvent(new Event("focus"));
    resolveFirst({ root: "/home/user/app", files: 1, untracked: 0, insertions: 2, deletions: 0, worktree: false });
    await flush();
    flushSync();
    expect(summarySpy).toHaveBeenCalledTimes(2);
    expect(lastSummary).toMatchObject({ files: 3, untracked: 1, insertions: 8, deletions: 3 });

    // Next refresh throws a transient error: keep last known summary instead of clearing it
    await vi.advanceTimersByTimeAsync(CHANGES_POLL_MS);
    await flush();
    flushSync();
    expect(summarySpy).toHaveBeenCalledTimes(3);
    expect(lastSummary).toMatchObject({ files: 3, untracked: 1, insertions: 8, deletions: 3 });
  });
});
