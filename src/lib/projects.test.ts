// Projects view model: git HEAD cache and debounce, grouping by repository / folder / Other
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stubMatchMedia } from "./test-utils";

stubMatchMedia();
const { api } = await import("./api");
const { folderHead, groupProjects, refreshHead, resetHeads, HEAD_DEBOUNCE_MS } = await import("./projects.svelte");
type Pane = import("./app.svelte").Pane;
type Tab = import("./app.svelte").Tab;
type GitHead = import("./api").GitHead;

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
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("git HEAD cache", () => {
  it("looks a folder up once; refreshes go at most once per repository per window, the last one at its end", async () => {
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
    expect(gitHead).toHaveBeenLastCalledWith("/home/user/app", "Ubuntu");
    gitHead.mockRejectedValueOnce("err.local.cwd");
    folderHead("/srv/gone", null);
    await flush();
    expect(folderHead("/srv/gone", null)).toBeNull();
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
    expect(gitHead).toHaveBeenCalledWith("/home/user/tools", "Ubuntu");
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
