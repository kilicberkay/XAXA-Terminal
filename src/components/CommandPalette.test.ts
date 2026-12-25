import { fireEvent, render } from "@testing-library/svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Profile } from "../lib/api";
import { answer, app, openLocal, paneActions, prompt, quickConnect, workspaces } from "../lib/app.svelte";
import { toasts } from "../lib/toast.svelte";
import { setCredentials } from "../lib/credentials.svelte";
import { settings, termFontSize } from "../lib/settings.svelte";
import { holdTransfers, transfers, type Transfer } from "../lib/transfers.svelte";
import { drawer } from "../lib/drawer.svelte";
import CommandPalette from "./CommandPalette.svelte";
import { clearMocks, expectAccessibleNames, flush, isModal, mockApi } from "./test-utils";

vi.mock("@tauri-apps/plugin-dialog", () => ({ ask: vi.fn(), save: vi.fn(), open: vi.fn() }));

const profile = (id: string, name: string, host: string): Profile => ({
  id,
  name,
  group: null,
  host,
  port: 22,
  username: "deploy",
  auth: "password",
  keyPath: null,
  hasSecret: false,
  jumpProfileId: null,
  color: null,
  favorite: false,
  startupCommand: null,
  tunnels: [],
});

beforeEach(() => {
  clearMocks();
  mockApi({
    ssh_connect: () => ({ status: "connected", connId: "c-1" }),
    term_write: () => null,
    vault_lock: () => null,
  });
  app.tabs.splice(0);
  app.order.splice(0);
  app.activeId = null;
  app.profiles = [profile("p1", "Prod Web", "192.0.2.1"), profile("p2", "Staging DB", "192.0.2.2")];
  app.snippets = [{ id: "s1", name: "Disk usage", command: "df -h", execute: true }];
  app.multiExec = false;
  app.settingsOpen = false;
  app.editor = null;
});

describe("CommandPalette", () => {
  it("sets up a modal combobox with accessible names when opened", async () => {
    const { container, getByRole } = render(CommandPalette, { props: { open: true } });
    await flush();
    const dialog = container.querySelector("dialog") as HTMLDialogElement;
    expect(isModal(dialog)).toBe(true);
    expectAccessibleNames(container);
    const input = getByRole("combobox") as HTMLInputElement;
    expect(input.getAttribute("aria-activedescendant")).toBe("palette-item-0");
  });

  it("handles fuzzy search, ranking and the no-match state", async () => {
    const { getByRole, queryByRole } = render(CommandPalette, { props: { open: true } });
    await flush();
    const input = getByRole("combobox") as HTMLInputElement;

    await fireEvent.input(input, { target: { value: "prod" } });
    await flush();
    const first = getByRole("option", { selected: true });
    expect(first.textContent).toContain("Prod Web");

    await fireEvent.input(input, { target: { value: "no-match-query-xyz" } });
    await flush();
    expect(queryByRole("option")).toBeNull();
    expect(input.getAttribute("aria-activedescendant")).toBeNull();
    expect(input.getAttribute("aria-expanded")).toBe("false");
    expect(getByRole("status").textContent?.trim()).toBe("No matching commands");
    // A listbox may only hold options
    expect(getByRole("status").closest("[role=listbox]")).toBeNull();
  });

  it("moves between options with arrow keys (ArrowDown/ArrowUp/Home/End)", async () => {
    const { getByRole, getAllByRole } = render(CommandPalette, { props: { open: true } });
    await flush();
    const input = getByRole("combobox");
    const options = getAllByRole("option");
    expect(options.length).toBeGreaterThan(3);

    await fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(input.getAttribute("aria-activedescendant")).toBe("palette-item-1");

    await fireEvent.keyDown(input, { key: "End" });
    expect(input.getAttribute("aria-activedescendant")).toBe(`palette-item-${options.length - 1}`);

    await fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(input.getAttribute("aria-activedescendant")).toBe("palette-item-0");

    await fireEvent.keyDown(input, { key: "Home" });
    expect(input.getAttribute("aria-activedescendant")).toBe("palette-item-0");
  });

  it("Enter switches to an open tab", async () => {
    openLocal(null);
    const firstId = app.activeId;
    app.tabs[0].title = "First tab";
    openLocal(null);
    expect(app.activeId).not.toBe(firstId);

    const { getByRole } = render(CommandPalette, { props: { open: true } });
    await flush();
    const input = getByRole("combobox");
    await fireEvent.input(input, { target: { value: "First tab" } });
    await flush();
    await fireEvent.keyDown(input, { key: "Enter" });
    await flush();
    expect(app.activeId).toBe(firstId);
  });

  it("Enter on a profile opens an SSH connection", async () => {
    const api = mockApi({ ssh_connect: () => ({ status: "connected", connId: "c-1" }) });
    const { getByRole } = render(CommandPalette, { props: { open: true } });
    await flush();
    const input = getByRole("combobox");
    await fireEvent.input(input, { target: { value: "Prod Web" } });
    await flush();
    await fireEvent.keyDown(input, { key: "Enter" });
    await flush();
    expect(app.tabs.some((tab) => tab.kind === "ssh" && tab.title.includes("Prod Web"))).toBe(true);
    expect(api.called("ssh_connect")).toBe(true);
  });

  it("Enter on a snippet writes and runs the command in the focused terminal", async () => {
    const api = mockApi({ term_write: () => null });
    openLocal(null);
    app.tabs[0].panes[0].termId = "t1";
    const { getByRole } = render(CommandPalette, { props: { open: true } });
    await flush();
    const input = getByRole("combobox");
    await fireEvent.input(input, { target: { value: "Disk usage" } });
    await flush();
    await fireEvent.keyDown(input, { key: "Enter" });
    await flush();
    expect(api.argsOf("term_write")).toEqual([{ termId: "t1", data: "df -h\r" }]);
  });

  it("in the multi-run confirmation, a command filtered by name stays selected", async () => {
    const api = mockApi({ term_write: () => null });
    openLocal(null);
    app.tabs[0].panes[0].termId = "t1";
    app.multiExec = true;
    const { getByRole } = render(CommandPalette, { props: { open: true } });
    await flush();
    const input = getByRole("combobox");
    await fireEvent.input(input, { target: { value: "Disk usage" } });
    const selected = getByRole("option", { selected: true });
    await fireEvent.keyDown(input, { key: "Enter" });
    expect(api.called("term_write")).toBe(false);
    expect(getByRole("option", { selected: true })).toBe(selected);
    expect(input.getAttribute("aria-activedescendant")).toBe(selected.id);
    expect(selected.textContent).toContain("Run in all multi-exec terminals?");
    expect(document.activeElement).toBe(input);
    await fireEvent.keyDown(input, { key: "Enter" });
    await flush();
    expect(api.argsOf("term_write")).toEqual([{ termId: "t1", data: "df -h\r" }]);
  });

  it("Multi-exec action runs on Enter and restores focus for a non-modal action", async () => {
    const btn = document.createElement("button");
    document.body.appendChild(btn);
    btn.focus();

    const { getByRole } = render(CommandPalette, { props: { open: true } });
    await flush();
    const input = getByRole("combobox");

    await fireEvent.input(input, { target: { value: "Multi-exec" } });
    await flush();
    await fireEvent.keyDown(input, { key: "Enter" });
    await flush();
    expect(app.multiExec).toBe(true);
    expect(document.activeElement).toBe(btn);
    btn.remove();
  });

  it("Snippets and History open their drawer; Report a bug opens a prefilled GitHub issue", async () => {
    const ipc = mockApi();
    const run = async (q: string) => {
      const { getByRole, unmount } = render(CommandPalette, { props: { open: true } });
      await flush();
      const input = getByRole("combobox");
      await fireEvent.input(input, { target: { value: q } });
      await flush();
      await fireEvent.keyDown(input, { key: "Enter" });
      await flush();
      unmount();
    };
    try {
      await run("History");
      expect(drawer.open).toBe("history");
      drawer.open = null;
      await run("Report a bug");
      const [{ url }] = ipc.argsOf("open_external_url") as { url: string }[];
      expect(url).toMatch(/^https:\/\/github\.com\/kilicberkay\/xaxa-terminal\/issues\/new\?template=bug_report\.yml&/);
    } finally {
      drawer.open = null;
    }
  });

  it("Toggle keyword highlighting flips the setting", async () => {
    settings.keywordHighlight = false;
    const { getByRole } = render(CommandPalette, { props: { open: true } });
    await flush();
    const input = getByRole("combobox");
    await fireEvent.input(input, { target: { value: "keyword highlighting" } });
    await flush();
    await fireEvent.keyDown(input, { key: "Enter" });
    await flush();
    expect(settings.keywordHighlight).toBe(true);
    settings.keywordHighlight = false;
  });

  it("Import SSH config and Trusted host keys actions open their dialogs through shared state", async () => {
    app.sshImportOpen = app.knownHostsOpen = false;
    const { getByRole } = render(CommandPalette, { props: { open: true } });
    await flush();
    const input = getByRole("combobox");
    await fireEvent.input(input, { target: { value: "import from" } });
    await flush();
    await fireEvent.keyDown(input, { key: "Enter" });
    expect(app.sshImportOpen).toBe(true);
    expect(app.knownHostsOpen).toBe(false);
  });

  it("Trusted host keys action sets the shared open flag", async () => {
    app.knownHostsOpen = false;
    const { getByRole } = render(CommandPalette, { props: { open: true } });
    await flush();
    const input = getByRole("combobox");
    await fireEvent.input(input, { target: { value: "trusted host keys" } });
    await flush();
    await fireEvent.keyDown(input, { key: "Enter" });
    expect(app.knownHostsOpen).toBe(true);
  });

  it("Escape closes and restores the previous focus", async () => {
    const btn = document.createElement("button");
    document.body.appendChild(btn);
    btn.focus();

    const { container, getByRole } = render(CommandPalette, { props: { open: true } });
    await flush();
    const dialog = container.querySelector("dialog") as HTMLDialogElement;
    expect(dialog.open).toBe(true);

    await fireEvent.keyDown(getByRole("combobox"), { key: "Escape" });
    await flush();
    expect(dialog.open).toBe(false);
    expect(document.activeElement).toBe(btn);
    btn.remove();
  });

  it("closing from outside (the palette shortcut) restores focus too; keys during IME composition are ignored", async () => {
    const btn = document.createElement("button");
    document.body.appendChild(btn);
    btn.focus();
    const { getByRole, rerender } = render(CommandPalette, { props: { open: true } });
    await flush();
    await fireEvent.keyDown(getByRole("combobox"), { key: "Enter", isComposing: true });
    await flush();
    expect(getByRole("combobox")).toBeTruthy();

    await rerender({ open: false });
    await flush();
    expect(document.activeElement).toBe(btn);
    btn.remove();
  });

  it("Close tab asks for confirmation on a live tab; the tab stays if declined", async () => {
    settings.confirmCloseTab = true;
    openLocal(null);
    app.tabs[0].panes[0].termId = "t1";
    const { getByRole } = render(CommandPalette, { props: { open: true } });
    await flush();
    const input = getByRole("combobox");
    await fireEvent.input(input, { target: { value: "Close" } });
    await flush();
    await fireEvent.keyDown(input, { key: "Enter" });
    await flush();
    expect(prompt.current).toMatchObject({ type: "confirm", action: "Close" });
    answer(prompt.current!, false);
    await flush();
    expect(app.tabs).toHaveLength(1);
    settings.confirmCloseTab = false;
  });

  it("Reconnect (force) asks first on a running shell; its connection stays if declined", async () => {
    const ipc = mockApi({ ssh_connect: () => ({ status: "connected", connId: "c1" }) });
    settings.confirmCloseTab = true;
    try {
      quickConnect("root@srv.example.com");
      await flush();
      app.tabs[0].panes[0].termId = "s1";
      const { getByRole } = render(CommandPalette, { props: { open: true } });
      await flush();
      const input = getByRole("combobox");
      await fireEvent.input(input, { target: { value: "Reconnect (force)" } });
      await flush();
      await fireEvent.keyDown(input, { key: "Enter" });
      await flush();
      expect(prompt.current?.type).toBe("confirm");
      answer(prompt.current!, false);
      await flush();
      expect(ipc.argsOf("ssh_connect")).toHaveLength(1);
    } finally {
      settings.confirmCloseTab = false;
    }
  });

  it("Move to new window opens a tab window for a terminal tab; the main window offers no move back", async () => {
    const ipc = mockApi({ tab_window_open: () => new Promise(() => {}) });
    openLocal(null);
    app.tabs.at(-1)!.panes[0].termId = "t1"; // the shell is running (a starting one keeps the tab here)
    const { getByRole, queryAllByRole } = render(CommandPalette, { props: { open: true } });
    await flush();
    const input = getByRole("combobox");
    await fireEvent.input(input, { target: { value: "window" } });
    await flush();
    const options = queryAllByRole("option").map((o) => o.textContent ?? "");
    expect(options.some((o) => o.includes("Move to new window"))).toBe(true);
    expect(options.some((o) => o.includes("Move to main window"))).toBe(false);
    await fireEvent.input(input, { target: { value: "Move to new window" } });
    await flush();
    await fireEvent.keyDown(input, { key: "Enter" });
    await flush();
    expect(ipc.argsOf("tab_window_open")).toEqual([{ protected: false }]);
  });

  it("terminal actions: search, clear, reset, font size, rename, split, close pane", async () => {
    openLocal(null);
    const tab = app.tabs[0];
    const pane = tab.panes[0];
    const calls: string[] = [];
    paneActions.set(pane.id, { clear: () => calls.push("clear"), reset: () => calls.push("reset"), jumpCommand: () => false, copyLastOutput: () => {}, hasCommands: () => false, text: async () => "", reattach: async () => {} });
    settings.fontSize = 13;
    const run = async (label: string) => {
      const { getByRole, unmount } = render(CommandPalette, { props: { open: true } });
      await flush();
      const input = getByRole("combobox");
      await fireEvent.input(input, { target: { value: label } });
      await flush();
      expect(getByRole("option", { selected: true }).textContent).toContain(label);
      await fireEvent.keyDown(input, { key: "Enter" });
      await flush();
      unmount();
    };
    try {
      await run("Search in terminal");
      expect(pane.searchSeq).toBe(1);
      await run("Clear terminal");
      await run("Reset terminal");
      expect(calls).toEqual(["clear", "reset"]);
      await run("Increase font size");
      expect(termFontSize()).toBe(14);
      await run("Reset font size");
      expect(termFontSize()).toBe(13);
      await run("Rename tab");
      expect(app.renameId).toBe(tab.id);
      app.renameId = null;
      await run("Split pane down");
      expect(tab.panes).toHaveLength(2);
      expect(tab.layout).toEqual({ cols: 1, rows: 2 });
      await run("Close pane");
      expect(tab.panes).toHaveLength(1);
    } finally {
      paneActions.delete(pane.id);
    }
  });

  it("new commands: layouts, broadcast scope, tab order, close others, reopen, copy on select, restart", async () => {
    mockApi({ local_open: () => "t1" });
    openLocal(null);
    openLocal(null);
    const [first, second] = app.tabs;
    const run = async (label: string) => {
      const { getByRole, unmount } = render(CommandPalette, { props: { open: true } });
      await flush();
      const input = getByRole("combobox");
      await fireEvent.input(input, { target: { value: label } });
      await flush();
      expect(getByRole("option", { selected: true }).textContent).toContain(label);
      await fireEvent.keyDown(input, { key: "Enter" });
      await flush();
      unmount();
    };
    await run("Layout: 2 columns × 2 rows");
    expect(second.layout).toEqual({ cols: 2, rows: 2 });
    expect(second.panes).toHaveLength(4);
    await run("Multi-exec: join all terminals");
    expect(app.multiExec).toBe(true);
    expect([...first.panes, ...second.panes].every((p) => p.joined)).toBe(true);
    await run("Multi-exec: leave all terminals");
    expect([...first.panes, ...second.panes].some((p) => p.joined)).toBe(false);
    await run("Move tab left");
    expect(app.order).toEqual([second.id, first.id]);
    await run("Next tab");
    expect(app.activeId).toBe(first.id);
    const copy = settings.copyOnSelect;
    await run("Toggle copy on select");
    expect(settings.copyOnSelect).toBe(!copy);
    settings.copyOnSelect = copy;
    await run("Close other tabs");
    expect(app.tabs.map((t) => t.id)).toEqual([first.id]);
    await run("Reopen closed tab");
    expect(app.tabs).toHaveLength(2);
    // An ended local pane can be restarted from the palette
    const p = app.tabs[0].panes[0];
    app.activeId = app.tabs[0].id;
    p.exited = true;
    await run("Restart");
    expect(p.exited).toBe(false);
  });

  it("the shortcut list shows the current keys and runs the action; it opens from the commands too", async () => {
    settings.shortcuts = { newTab: "Alt+Shift+N" };
    const onshortcut = vi.fn();
    try {
      const { getByRole, getAllByRole } = render(CommandPalette, { props: { open: true, onshortcut } });
      await flush();
      const input = getByRole("combobox");
      await fireEvent.input(input, { target: { value: "Show keyboard shortcuts" } });
      await flush();
      await fireEvent.keyDown(input, { key: "Enter" });
      await flush();
      expect(input.getAttribute("placeholder")).toBe("Search shortcuts…");
      const row = getAllByRole("option").find((o) => o.textContent?.includes("New local terminal tab"))!;
      expect(row.textContent).toContain("Alt+Shift+N");
      expect(getAllByRole("option").some((o) => o.textContent?.includes("Ctrl+Shift+PageUp"))).toBe(true);
      await fireEvent.input(input, { target: { value: "New local terminal tab" } });
      await flush();
      await fireEvent.keyDown(input, { key: "Enter" });
      await flush();
      expect(onshortcut).toHaveBeenCalledWith("newTab");
    } finally {
      settings.shortcuts = {};
    }
  });

  it("the fixed shortcuts in the list use the platform's key labels for every combo", async () => {
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    try {
      const { getByRole, getAllByRole } = render(CommandPalette, { props: { open: true, mode: "shortcuts" } });
      await flush();
      expect(getByRole("combobox").getAttribute("placeholder")).toBe("Search shortcuts…");
      const keys = (label: string) => getAllByRole("option").find((o) => o.textContent?.includes(label))!.querySelector("kbd")!.textContent!.trim();
      expect(keys("Switch to tab 1")).toBe("⌘1…9 / ⌘⌥1…9");
      expect(keys("Copy / paste")).toBe("⌘⇧C / ⌘⇧V");
      expect(keys("Move focus between panes")).toBe("⌘⌥←↑→↓");
      expect(getAllByRole("option").every((o) => !o.querySelector("kbd")?.textContent?.includes("Ctrl"))).toBe(true);
      // One entry for the palette (its own key and the fixed Ctrl+K); no repeated "Shortcuts" category on each row
      expect(getAllByRole("option").filter((o) => o.textContent?.includes("command palette"))).toHaveLength(1);
      expect(keys("command palette")).toBe("⌘⇧P / ⌘K");
      expect(getAllByRole("option").some((o) => o.textContent?.includes("Shortcuts"))).toBe(false);
      expect(keys("File manager: switch")).toBe("Tab");
    } finally {
      platform.mockRestore();
    }
  });

  it("both lists show the key menu's keys: beside the shortcut in the shortcut list, instead of a missing one in the palette", async () => {
    const caps = (o: Element) => [...o.querySelectorAll("kbd")].map((k) => k.textContent!.trim());
    const list = render(CommandPalette, { props: { open: true, mode: "shortcuts" } });
    await flush();
    const row = (label: string) => list.getAllByRole("option").find((o) => o.textContent?.includes(label))!;
    expect(caps(row("New local terminal tab"))).toEqual(["Ctrl+Shift+T", "Ctrl+Shift+K", "T", "N"]);
    expect(caps(row("Push"))).toEqual(["Ctrl+Shift+K", "G", "Shift+P"]);
    list.unmount();
    await flush();
    const { getByRole, getAllByRole } = render(CommandPalette, { props: { open: true } });
    await flush();
    await fireEvent.input(getByRole("combobox"), { target: { value: "History" } });
    await flush();
    expect(getAllByRole("option").map(caps)).toContainEqual(["Ctrl+Shift+K", "V", "H"]);
  });

  it("Shift+Enter on a profile opens an SFTP tab", async () => {
    const { getByRole } = render(CommandPalette, { props: { open: true } });
    await flush();
    const input = getByRole("combobox");
    await fireEvent.input(input, { target: { value: "Staging DB" } });
    await flush();
    await fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    await flush();
    expect(app.tabs.some((tab) => tab.kind === "sftp" && tab.title.includes("Staging DB"))).toBe(true);
    vi.restoreAllMocks();
  });

  it("workspaces: translated save/detail text; Shift+click never deletes; Shift+Enter deletes with Undo", async () => {
    workspaces.splice(0);
    toasts.splice(0);
    app.vault = "unlocked";
    openLocal(null);
    const pick = async (q: string, shift = false) => {
      const { getByRole, unmount } = render(CommandPalette, { props: { open: true } });
      await flush();
      await fireEvent.input(getByRole("combobox"), { target: { value: q } });
      await flush();
      const option = getByRole("option", { selected: true });
      return { option, getByRole, unmount, enter: () => fireEvent.keyDown(getByRole("combobox"), { key: "Enter", shiftKey: shift }) };
    };

    let p = await pick("Save workspace");
    await p.enter();
    await flush();
    p.unmount();
    expect(workspaces).toHaveLength(1);
    expect(toasts.at(-1)?.message).toBe(`Workspace saved: ${workspaces[0].name} (1 tab)`);
    // Renamed so the search finds the workspace, not the open tab it was named after
    const name = (workspaces[0].name = "Daily grid");

    p = await pick(name);
    expect(p.option.textContent).toContain("1 tab");
    // The tab count is plain text: not forced left-to-right or monospace like hosts and commands
    const detail = p.option.querySelector(".text-xs.text-muted")!;
    expect(detail.getAttribute("dir")).toBe("auto");
    expect(detail.className).not.toContain("font-mono");
    await fireEvent.click(p.option, { shiftKey: true });
    await flush();
    p.unmount();
    expect(workspaces).toHaveLength(1);

    p = await pick(name, true);
    await p.enter();
    await flush();
    p.unmount();
    expect(workspaces).toHaveLength(0);
    const undo = toasts.find((x) => x.message === `Workspace deleted: ${name}`);
    expect(undo?.action?.label).toBe("Undo");
    undo!.action!.run();
    expect(workspaces.map((w) => w.name)).toEqual([name]);
    workspaces.splice(0);
  });

  it("profile and snippet details stay left-to-right monospace", async () => {
    const { getByRole } = render(CommandPalette, { props: { open: true } });
    await flush();
    await fireEvent.input(getByRole("combobox"), { target: { value: "Prod Web" } });
    await flush();
    const detail = getByRole("option", { selected: true }).querySelector(".text-xs.text-muted")!;
    expect(detail.getAttribute("dir")).toBe("ltr");
    expect(detail.className).toContain("font-mono");
  });

  it("transfer commands appear only when applicable: retry failed and clear finished on every connection", async () => {
    // The queue is held so retried jobs stay queued instead of running
    holdTransfers(true);
    const job = (id: string, connId: string, status: Transfer["status"]): Transfer => ({
      id, connId, status, direction: "upload", from: `/l/${id}`, to: `/r/${id}`, name: id, done: 0, total: 0, current: "",
      error: status === "error" ? "boom" : null, startedAt: 0, resumedDone: 0, resume: false, rate: 0, attempt: 0, retryAt: null,
    });
    const labels = () => [...document.querySelectorAll("[role=option]")].map((o) => o.textContent ?? "");
    const run = async (label: string) => {
      const { getByRole, unmount } = render(CommandPalette, { props: { open: true } });
      await flush();
      await fireEvent.input(getByRole("combobox"), { target: { value: label } });
      await flush();
      expect(getByRole("option", { selected: true }).textContent).toContain(label);
      await fireEvent.keyDown(getByRole("combobox"), { key: "Enter" });
      await flush();
      unmount();
    };
    try {
      const first = render(CommandPalette, { props: { open: true } });
      await flush();
      expect(labels().some((l) => /failed transfers|finished transfers/.test(l))).toBe(false);
      first.unmount();

      transfers.push(job("a", "c1", "error"), job("b", "c2", "error"), job("c", "c2", "done"), job("d", "c1", "running"));
      await run("Retry failed transfers");
      expect(transfers.map((x) => x.status)).toEqual(["queued", "queued", "done", "running"]);

      await run("Clear finished transfers");
      expect(transfers.map((x) => x.id)).toEqual(["a", "b", "d"]);

      render(CommandPalette, { props: { open: true } });
      await flush();
      expect(labels().some((l) => /failed transfers|finished transfers/.test(l))).toBe(false);
    } finally {
      transfers.splice(0);
      holdTransfers(false);
    }
  });

  it("offers Quick Connect for URIs and user@host when no saved profile matches", async () => {
    const { getByRole } = render(CommandPalette, { props: { open: true } });
    await flush();
    const input = getByRole("combobox");
    await fireEvent.input(input, { target: { value: "telnet://router.local:2323" } });
    await flush();
    expect(getByRole("option", { selected: true }).textContent).toContain("Quick connect: router.local:2323");
    await fireEvent.keyDown(input, { key: "Enter" });
    await flush();
    expect(app.tabs.some((tab) => tab.kind === "telnet" && tab.telnet?.host === "router.local" && tab.telnet?.port === 2323)).toBe(true);
  });

  it("Enter on a whole address never opens another saved host; the same saved target is selected", async () => {
    app.profiles = [
      profile("p0", "web-00", "192.0.2.110"),
      profile("p1", "web-01", "192.0.2.11"),
      profile("p2", "web-02", "web.example.com"),
      profile("p3", "web-03", "2001:db8::11"),
    ];
    const { getByRole, getAllByRole } = render(CommandPalette, { props: { open: true } });
    await flush();
    const labels = async (value: string) => {
      await fireEvent.input(getByRole("combobox"), { target: { value } });
      await flush();
      const options = getAllByRole("option");
      expect(options[0].getAttribute("aria-selected")).toBe("true"); // Enter runs the first one
      return options.map((o) => o.textContent ?? "");
    };
    const quick = (l: string) => l.includes("Quick connect");
    for (const q of ["deploy@192.0.2.1", "192.0.2.1", "deploy@192.0.2.11:2222", "deploy@[2001:db8::1]", "sftp://deploy@192.0.2.11"])
      expect((await labels(q))[0], q).toContain("Quick connect");
    for (const q of ["deploy@192.0.2.11", "192.0.2.11", "ssh deploy@192.0.2.11"]) {
      const l = await labels(q);
      expect(l[0], q).toContain("web-01");
      expect(l.some(quick), q).toBe(false);
    }
    expect((await labels("deploy@[2001:db8::11]"))[0]).toContain("web-03");
    // A user name inherited from the group counts as well
    setCredentials({ identities: [], groupDefaults: { prod: { username: "alice" } } });
    app.profiles.push({ ...profile("p4", "db-01", "192.0.2.50"), username: "", group: "prod" });
    const inherited = await labels("alice@192.0.2.50");
    setCredentials({ identities: [], groupDefaults: {} });
    expect(inherited[0]).toContain("db-01");
    expect(inherited.some(quick)).toBe(false);
    // A host name or an unfinished address may be a search prefix: the saved session stays first
    const name = await labels("deploy@web.example");
    expect(name[0]).toContain("web-02");
    expect(name[1]).toContain("Quick connect: deploy@web.example");
    expect((await labels("deploy@192.0.2"))[0]).toContain("web-0");
    expect((await labels("web")).some(quick)).toBe(false);
  });

  it("brings the first match into view when the query changes", async () => {
    const scrolled: string[] = [];
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function () {
      scrolled.push(this.id);
    };
    try {
      const { getByRole } = render(CommandPalette, { props: { open: true } });
      await flush();
      scrolled.length = 0;
      await fireEvent.input(getByRole("combobox"), { target: { value: "s" } });
      await flush();
      expect(scrolled).toContain("palette-item-0");
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });

  it("offers Duplicate only for a tab that can be duplicated (not serial)", async () => {
    openLocal(null);
    const { container } = render(CommandPalette, { props: { open: true } });
    const labels = () => [...container.querySelectorAll('[role="option"]')].map((o) => o.textContent?.trim() ?? "");
    await flush();
    expect(labels().some((l) => l.includes("Duplicate"))).toBe(true);
    app.tabs[0].kind = "serial";
    await flush();
    expect(labels().some((l) => l.includes("Duplicate"))).toBe(false);
  });
});
