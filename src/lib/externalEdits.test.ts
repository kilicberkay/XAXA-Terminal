import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks } from "@tauri-apps/api/mocks";
import { ipc, settle, stubMatchMedia } from "./test-utils";
import type { ExternalEditEvent } from "./api";

type Mod = typeof import("./externalEdits.svelte");
let m: Mod;
let toasts: typeof import("./toast.svelte").toasts;
let settings: typeof import("./settings.svelte").settings;
let io: ReturnType<typeof ipc>;

beforeEach(async () => {
  localStorage.clear();
  vi.resetModules();
  stubMatchMedia();
  io = ipc();
  io.handlers.external_edit_open = () => "e1";
  m = await import("./externalEdits.svelte");
  ({ toasts } = await import("./toast.svelte"));
  ({ settings } = await import("./settings.svelte"));
  await (await import("./i18n.svelte")).ready;
});
afterEach(() => {
  clearMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const ev = (e: Partial<ExternalEditEvent>) =>
  io.emit("external-edit", { editId: "e1", connId: "c1", remotePath: "/etc/nginx/nginx.conf", status: "opened", message: null, ...e });

describe("reconnect", () => {
  it("an offline review becomes active again when moved to the new connection", async () => {
    await m.openExternal("c1", "/etc/nginx/nginx.conf", true);
    await ev({ status: "offline" });
    expect(m.externalEdits[0]).toMatchObject({ connId: "c1", offline: true, review: true });
    await ev({ connId: "c2", status: "draft" });
    expect(m.externalEdits[0].connId).toBe("c2");
    expect(m.externalEdits[0].offline).toBeUndefined();
  });

  it("a save that was not uploaded names the kept copy, and a further save keeps the edit offline", async () => {
    await m.openExternal("c1", "/etc/nginx/nginx.conf");
    await ev({ status: "offline", message: 'err.editor.kept|{"path":"/cache/edit/e1"}' });
    expect(m.externalEdits[0]).toMatchObject({ offline: true, review: true });
    expect(toasts.at(-1)).toMatchObject({ kind: "error" });
    expect(toasts.at(-1)?.message).toContain("/cache/edit/e1");
    await ev({ status: "draft" });
    expect(m.externalEdits[0].offline).toBe(true);
    expect(toasts).toHaveLength(1);
  });
});

describe("saved", () => {
  it("an upload announces the folder so file panes can refresh", async () => {
    const seen: unknown[] = [];
    const on = (e: Event) => seen.push((e as CustomEvent).detail);
    window.addEventListener("xaxa:remote-saved", on);
    await m.openExternal("c1", "/etc/nginx/nginx.conf");
    await ev({ status: "uploaded" });
    window.removeEventListener("xaxa:remote-saved", on);
    expect(seen).toEqual([{ connId: "c1", dir: "/etc/nginx" }]);
  });
});

describe("open", () => {
  it("sends null (system default) if the editor setting is empty and adds the record", async () => {
    await m.openExternal("c1", "/etc/nginx/nginx.conf");
    expect(io.of("external_edit_open")).toEqual([{ connId: "c1", remotePath: "/etc/nginx/nginx.conf", editor: null }]);
    expect(m.externalEdits).toEqual([
      { editId: "e1", connId: "c1", remotePath: "/etc/nginx/nginx.conf", name: "nginx.conf", status: "opened", message: null, savedAt: null },
    ]);
  });

  it("sends the configured editor command", async () => {
    settings.externalEditor = "code --wait";
    await m.openExternal("c1", "/a");
    expect(io.of("external_edit_open")[0].editor).toBe("code --wait");
  });

  it("name: last path segment; for the root or a path ending in / the path itself", async () => {
    let n = 0;
    io.handlers.external_edit_open = () => `e${++n}`;
    await m.openExternal("c1", "file");
    await m.openExternal("c1", "/");
    expect(m.externalEdits.map((x) => x.name)).toEqual(["file", "/"]);
  });

  it("no duplicate record if the event arrives before invoke returns", async () => {
    io.handlers.external_edit_open = async () => {
      await ev({ status: "opened" });
      return "e1";
    };
    await m.openExternal("c1", "/etc/nginx/nginx.conf");
    expect(m.externalEdits).toHaveLength(1);
  });

  it("no ghost record if the closed event arrives before invoke returns", async () => {
    io.handlers.external_edit_open = async () => {
      await ev({ status: "opened" });
      await ev({ status: "closed" });
      return "e1";
    };
    await m.openExternal("c1", "/etc/nginx/nginx.conf");
    expect(m.externalEdits).toEqual([]);
  });

  it("an open error is reported, the list is unchanged", async () => {
    io.handlers.external_edit_open = () => Promise.reject("editor not found");
    await m.openExternal("c1", "/a");
    expect(m.externalEdits).toEqual([]);
    expect(toasts.at(-1)).toMatchObject({ kind: "error", message: "Couldn't open in external editor: editor not found" });
  });
});

describe("events", () => {
  beforeEach(async () => {
    await m.openExternal("c1", "/etc/nginx/nginx.conf");
  });

  it("uploading → uploaded: status, save time and success toast (2 s)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    await ev({ status: "uploading" });
    expect(m.externalEdits[0]).toMatchObject({ status: "uploading", savedAt: null });
    await ev({ status: "uploaded" });
    expect(m.externalEdits[0]).toMatchObject({ status: "uploaded", savedAt: 1_000_000 });
    const t = toasts.at(-1)!;
    expect(t).toMatchObject({ kind: "success", message: "nginx.conf uploaded to the server" });
    vi.advanceTimersByTime(2000);
    expect(toasts).not.toContainEqual(t);
  });

  it("error: toast with and without a message; the last successful save time is kept", async () => {
    await ev({ status: "uploaded" });
    const saved = m.externalEdits[0].savedAt;
    await ev({ status: "error", message: "permission denied" });
    expect(m.externalEdits[0]).toMatchObject({ status: "error", message: "permission denied", savedAt: saved });
    expect(toasts.at(-1)).toMatchObject({ kind: "error", message: "nginx.conf: permission denied" });
    await ev({ status: "error", message: null });
    expect(toasts.at(-1)).toMatchObject({ kind: "error", message: "nginx.conf: external editing error" });
    await ev({ status: "uploading" });
    expect(m.externalEdits[0].message).toBeNull();
  });

  it("conflict: the edit becomes a review edit flagged to open its diff, with an info toast; later drafts keep review", async () => {
    await ev({ status: "uploading" });
    await ev({ status: "conflict" });
    expect(m.externalEdits[0]).toMatchObject({ status: "conflict", review: true, conflict: true, savedAt: null });
    expect(toasts.at(-1)).toMatchObject({
      kind: "info",
      message: "nginx.conf changed on the server, so your edit was not uploaded. Review the differences before saving.",
    });
    await ev({ status: "draft" });
    expect(m.externalEdits[0]).toMatchObject({ status: "draft", review: true });
  });

  it("conflict with the file panel closed: the toast brings up the tab and its panel", async () => {
    const { app } = await import("./app.svelte");
    app.tabs.push({ id: "t1", kind: "ssh", connId: "c1", sidePanel: false, panes: [] } as unknown as (typeof app.tabs)[number]);
    app.activeId = "other";
    await ev({ status: "conflict" });
    toasts.at(-1)!.action!.run();
    expect(app.activeId).toBe("t1");
    expect(app.tabs[0].sidePanel).toBe(true);
  });

  it("a conflict records no file version or history entry", async () => {
    await ev({ status: "conflict" });
    expect(io.of("versions_put")).toEqual([]);
    expect(io.of("history_append")).toEqual([]);
  });

  it("blocked: stays an auto edit with one info toast, also when re-sent after a failed overwrite; an upload clears it", async () => {
    await ev({ status: "uploading" });
    await ev({ status: "blocked" });
    expect(m.externalEdits[0]).toMatchObject({ status: "blocked", savedAt: null });
    expect(m.externalEdits[0].review).toBeUndefined();
    expect(m.externalEdits[0].conflict).toBeUndefined();
    const blockedToast = "nginx.conf changed on the server. Automatic upload stopped: overwrite the server copy or stop editing.";
    expect(toasts.map((t) => t.message)).toEqual([blockedToast]);
    expect(toasts.at(-1)!.kind).toBe("info");
    await ev({ status: "blocked" });
    expect(toasts.map((t) => t.message)).toEqual([blockedToast]);
    // Overwrite: uploading → uploaded
    await ev({ status: "uploading" });
    await ev({ status: "uploaded" });
    expect(m.externalEdits[0].status).toBe("uploaded");
    // Blocked again later: told again
    toasts.splice(0);
    await ev({ status: "blocked" });
    expect(toasts.map((t) => t.message)).toEqual([blockedToast]);
  });

  it("overwriteExternal calls external_edit_overwrite; a failure is a toast, never a throw", async () => {
    io.handlers.external_edit_overwrite = () => null;
    await m.overwriteExternal("e1");
    expect(io.of("external_edit_overwrite")).toEqual([{ editId: "e1" }]);
    io.handlers.external_edit_overwrite = () => {
      throw "err.editor.reviewMissing";
    };
    await expect(m.overwriteExternal("e1")).resolves.toBeUndefined();
    expect(toasts.at(-1)).toMatchObject({ kind: "error" });
    expect(toasts.at(-1)!.message).toMatch(/^Couldn't overwrite: /);
  });

  it("closed removes the record from the list; no effect for an unknown id", async () => {
    await ev({ editId: "missing", status: "closed" });
    expect(m.externalEdits).toHaveLength(1);
    await ev({ status: "closed" });
    expect(m.externalEdits).toEqual([]);
  });

  it("a close by the backend (connection lost) says later saves are not uploaded; a stop does not", async () => {
    await m.openExternal("c1", "/etc/nginx/nginx.conf");
    const before = toasts.length;
    await ev({ status: "closed", message: "err.ssh.closed" });
    expect(m.externalEdits).toEqual([]);
    expect(toasts.at(-1)).toMatchObject({ kind: "error" });
    expect(toasts.at(-1)!.message).toContain("nginx.conf");
    expect(toasts.at(-1)!.message).toContain("SSH connection closed");
    io.handlers.external_edit_open = () => "e2";
    await m.openExternal("c1", "/b");
    const count = toasts.length;
    await ev({ editId: "e2", status: "closed", message: null });
    // A late duplicate close of an edit no longer listed says nothing
    await ev({ status: "closed", message: "err.ssh.closed" });
    expect(toasts.length).toBe(count);
    expect(count).toBe(before + 1);
  });

  it("a late event of a closed or stopped edit does not bring it back", async () => {
    await ev({ status: "closed" });
    await ev({ status: "uploaded" });
    expect(m.externalEdits).toEqual([]);
    io.handlers.external_edit_open = () => "e2";
    await m.openExternal("c1", "/b");
    expect(m.externalEdits.map((x) => x.editId)).toEqual(["e2"]);
    await m.stopExternal("e2");
    await ev({ editId: "e2", status: "error", message: "late" });
    expect(m.externalEdits).toEqual([]);
  });

  it("an event for an edit not in the list adds a record", async () => {
    await ev({ editId: "e2", remotePath: "/x/y.sh", status: "uploading" });
    expect(m.externalEdits[1]).toMatchObject({ editId: "e2", name: "y.sh", status: "uploading", savedAt: null });
  });
});

describe("stop", () => {
  it("removed from the list after external_edit_stop", async () => {
    await m.openExternal("c1", "/a");
    await m.stopExternal("e1");
    expect(io.of("external_edit_stop")).toEqual([{ editId: "e1" }]);
    expect(m.externalEdits).toEqual([]);
  });

  it("an error is reported, the record stays", async () => {
    await m.openExternal("c1", "/a");
    io.handlers.external_edit_stop = () => Promise.reject("already closed");
    await m.stopExternal("e1");
    expect(m.externalEdits).toHaveLength(1);
    expect(toasts.at(-1)).toMatchObject({ kind: "error", message: "Couldn't stop: already closed" });
  });
});

describe("listener", () => {
  it("if the listener can't be set up, the open is reported and retried on the next open", async () => {
    vi.resetModules();
    io = ipc();
    io.handlers.external_edit_open = () => "e1";
    let fail = true;
    // listen registration goes through the event plugin: fail the first attempt
    const internals = (window as unknown as { __TAURI_INTERNALS__: { invoke: (...a: unknown[]) => Promise<unknown> } })
      .__TAURI_INTERNALS__;
    const real = internals.invoke;
    internals.invoke = (cmd, ...rest) => {
      if (cmd === "plugin:event|listen" && fail) {
        fail = false;
        return Promise.reject("listen failed");
      }
      return real(cmd, ...rest);
    };
    const fresh = await import("./externalEdits.svelte");
    const t = await import("./toast.svelte");
    await (await import("./i18n.svelte")).ready;
    await fresh.openExternal("c1", "/a");
    expect(io.of("external_edit_open")).toEqual([]);
    expect(t.toasts.at(-1)).toMatchObject({ message: "Couldn't open in external editor: listen failed" });
    await fresh.openExternal("c1", "/a");
    expect(fresh.externalEdits).toHaveLength(1);
    await settle();
    await io.emit("external-edit", { editId: "e1", connId: "c1", remotePath: "/a", status: "closed", message: null });
    expect(fresh.externalEdits).toEqual([]);
  });
});
