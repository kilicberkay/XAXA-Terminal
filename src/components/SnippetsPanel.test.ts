import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync, tick } from "svelte";

// settings.svelte.ts (via app.svelte.ts) needs matchMedia when it loads; jsdom has none
vi.hoisted(() => {
  window.matchMedia ??= ((media: string) => ({
    matches: false,
    media,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
});

import type { Snippet } from "../lib/api";
import { app, beforeLock, openLocal, setPaneTerm } from "../lib/app.svelte";
import { toasts } from "../lib/toast.svelte";
import { drawer } from "../lib/drawer.svelte";
import { clipboardLocked, flushClipboard } from "../lib/clipboard.svelte";
import SnippetsPanel from "./SnippetsPanel.svelte";
import { clearMocks, expectAccessibleNames, flush, mockApi, type Handler } from "./test-utils";

const s1: Snippet = { id: "s1", name: "Disk", command: "df -h", execute: true };
const s2: Snippet = { id: "s2", name: "Update", command: "sudo apt update\nsudo apt upgrade", execute: false };

const dialog = (name: string) => screen.getByRole("dialog", { name });
const openDialogs = () => [...document.querySelectorAll("dialog[open]")].map((d) => d.getAttribute("aria-label"));
const input = (name: string) => screen.getByLabelText(name) as HTMLInputElement;
const type = (name: string, value: string) => fireEvent.input(input(name), { target: { value } });
const saveBtn = () => screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
const formError = () => screen.getByRole("alert").textContent;

function setup(handlers: Record<string, Handler> = {}, list: Snippet[] = [s1, s2]) {
  app.snippets = list;
  const onRun = vi.fn();
  const m = mockApi({ snippets_set: (a) => a.snippets, ...handlers });
  const r = render(SnippetsPanel, { onRun });
  return { m, onRun, ...r };
}

describe("SnippetsPanel", () => {
  beforeEach(() => {
    toasts.length = 0;
  });
  afterEach(async () => {
    // A pending delete outlives the component
    await Promise.all([...beforeLock].map((f) => f()));
    clearMocks();
    vi.restoreAllMocks();
  });

  it("clipboard history's Save as snippet opens the new snippet form with the text, once", async () => {
    drawer.snippetDraft = "systemctl status nginx";
    setup();
    await tick();
    expect(dialog("New snippet")).toBeTruthy();
    expect(input("Command").value).toBe("systemctl status nginx");
    expect(input("Name").value).toBe("");
    expect(drawer.snippetDraft).toBeNull();
  });

  it("copying a snippet is kept in the clipboard history with its name", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    clipboardLocked();
    app.vault = "unlocked";
    try {
      const { m } = setup({ clipboard_add: () => [] });
      await fireEvent.click(screen.getByRole("button", { name: "Copy command: Disk" }));
      await flushClipboard();
      expect(m.argsOf("clipboard_add")).toEqual([{ entries: [expect.objectContaining({ text: "df -h", source: "app", target: "Disk" })] }]);
    } finally {
      clipboardLocked();
      app.vault = "loading";
      Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("when one target drops, it does not send the draft to the other on its own", async () => {
    const { m } = setup();
    app.vault = "unlocked";
    app.tabs = [];
    for (const id of ["t1", "t2"]) {
      openLocal(null);
      setPaneTerm(app.tabs.at(-1)!.panes[0], id);
    }
    await fireEvent.click(screen.getByRole("button", { name: "Compose" }));
    const modal = within(dialog("Compose"));
    // One target per line: run together, a box would read as if it belonged to the previous host
    expect(dialog("Compose").querySelector(".check")!.parentElement!.className).toContain("flex-col");
    await fireEvent.input(modal.getByLabelText("Command"), { target: { value: "pwd" } });
    const boxes = modal.getAllByRole("checkbox");
    await fireEvent.click(boxes[0]);
    await fireEvent.click(boxes[1]);
    app.tabs[0].panes[0].exited = true;
    await tick();
    const send = modal.getByRole("button", { name: /Send/ }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    expect(m.argsOf("term_write")).toEqual([]);
    app.tabs = [];
  });

  it("a draft with a tab or another control character says why it cannot be sent", async () => {
    const { m } = setup();
    app.vault = "unlocked";
    app.tabs = [];
    openLocal(null);
    setPaneTerm(app.tabs.at(-1)!.panes[0], "t1");
    await fireEvent.click(screen.getByRole("button", { name: "Compose" }));
    const modal = within(dialog("Compose"));
    const command = modal.getByLabelText("Command");
    const send = modal.getByRole("button", { name: /Send/ }) as HTMLButtonElement;
    await fireEvent.click(modal.getAllByRole("checkbox")[0]);
    await fireEvent.input(command, { target: { value: "printf 'a\tb'" } });
    expect(send.disabled).toBe(true);
    expect(command.getAttribute("aria-invalid")).toBe("true");
    const error = document.getElementById(command.getAttribute("aria-describedby")!)!;
    expect(error.getAttribute("role")).toBe("alert");
    expect(error.textContent).toMatch(/tab/i);
    await fireEvent.input(command, { target: { value: "pwd" } });
    expect(send.disabled).toBe(false);
    expect(command.getAttribute("aria-invalid")).toBe("false");
    expect(error.textContent).toBe("");
    await fireEvent.click(send);
    expect(m.argsOf("term_write")).toEqual([{ termId: "t1", data: "pwd" }]);
    app.tabs = [];
  });

  it("Compose asks before it drops the command", async () => {
    app.tabs = [{ id: "tab1", kind: "local", title: "one", layout: { cols: 1, rows: 1 }, panes: [{ id: "p1", termId: "t1" }] }] as unknown as typeof app.tabs;
    app.vault = "unlocked";
    try {
      const { m } = setup();
      await fireEvent.click(screen.getByRole("button", { name: "Compose" }));
      const modal = within(dialog("Compose"));
      await fireEvent.input(modal.getByLabelText("Command"), { target: { value: "uptime" } });
      await fireEvent.click(modal.getByRole("button", { name: "Cancel" }), { detail: 1 });
      // The second half of a double click is no answer
      await fireEvent.click(modal.getByRole("button", { name: "Cancel" }), { detail: 2 });
      expect(openDialogs()).toHaveLength(1);
      await fireEvent.click(modal.getByRole("button", { name: "Keep editing" }));
      expect((modal.getByLabelText("Command") as HTMLInputElement).value).toBe("uptime");
      await fireEvent.click(modal.getByRole("button", { name: "Cancel" }));
      await fireEvent.click(modal.getByRole("button", { name: "Discard" }));
      expect(openDialogs()).toEqual([]);
      expect(m.called("term_write")).toBe(false);
    } finally {
      app.tabs = [];
      app.vault = "loading";
    }
  });

  it("a vault lock closes the form and drops the typed command", async () => {
    setup();
    await fireEvent.click(screen.getByRole("button", { name: "New snippet" }));
    await fireEvent.input(screen.getByLabelText("Command"), { target: { value: "mysql -p'not-a-real-secret'" } });
    app.vault = "locked";
    await tick();
    expect(openDialogs()).toEqual([]);
    expect(toasts.map((x) => x.message)).toEqual(["The command you were writing was dropped when the app locked."]);
    app.vault = "unlocked";
    await tick();
    await fireEvent.click(screen.getByRole("button", { name: "New snippet" }));
    expect((screen.getByLabelText("Command") as HTMLTextAreaElement).value).toBe("");
    app.vault = "loading";
  });

  it("shows a hint when there are no saved snippets", () => {
    setup({}, []);
    expect(screen.queryByRole("list")).toBeNull();
    expect(screen.getByText(/Save commands you use often/)).toBeTruthy();
  });

  it("lists snippets with name and first line; the button name tells how it runs", () => {
    setup();
    const items = within(screen.getByRole("list", { name: "Saved snippets" })).getAllByRole("listitem");
    expect(items).toHaveLength(2);
    const run1 = screen.getByRole("button", { name: "Run snippet Disk" });
    expect(run1.textContent).toContain("df -h");
    const run2 = screen.getByRole("button", { name: "Type snippet Update into the terminal" });
    expect(run2.textContent).toContain("sudo apt update");
    expect(run2.textContent).not.toContain("upgrade");
    expect(run2.getAttribute("title")).toBe("sudo apt update\nsudo apt upgrade\n(Enter is not sent)");
    expect(screen.getByRole("button", { name: "Edit: Disk" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Delete: Update" })).toBeTruthy();
  });

  it("click sends the command with the run (Enter) flag", async () => {
    const { onRun, m } = setup();
    await fireEvent.click(screen.getByRole("button", { name: "Run snippet Disk" }));
    expect(onRun).toHaveBeenLastCalledWith("df -h", true, "Disk");
    await fireEvent.click(screen.getByRole("button", { name: "Type snippet Update into the terminal" }));
    expect(onRun).toHaveBeenLastCalledWith("sudo apt update\nsudo apt upgrade", false, "Update");
    expect(onRun).toHaveBeenCalledTimes(2);
    expect(m.called("snippets_set")).toBe(false);
  });

  it("adds a snippet: snippets_set gets the full list, the name is trimmed, the command kept", async () => {
    vi.spyOn(crypto, "randomUUID").mockReturnValue("0000-new" as ReturnType<Crypto["randomUUID"]>);
    const { m } = setup();
    await fireEvent.click(screen.getByRole("button", { name: "New snippet" }));
    expect(openDialogs()).toEqual(["New snippet"]);
    expect(input("Name").value).toBe("");
    expect((screen.getByRole("checkbox", { name: "Run with Enter" }) as HTMLInputElement).checked).toBe(false);

    await type("Name", "  Logs  ");
    await fireEvent.input(screen.getByLabelText("Command"), { target: { value: "  tail -f /var/log/syslog\n" } });
    await fireEvent.click(screen.getByRole("checkbox", { name: "Run with Enter" }));
    await fireEvent.click(saveBtn());
    await flush();

    const added = { id: "0000-new", name: "Logs", command: "  tail -f /var/log/syslog\n", execute: true };
    expect(m.argsOf("snippets_set")).toEqual([{ snippets: [s1, s2, added], base: [s1, s2] }]);
    expect(app.snippets).toEqual([s1, s2, added]);
    expect(openDialogs()).toEqual([]);
    expect(screen.getByRole("button", { name: "Run snippet Logs" })).toBeTruthy();
  });

  it("rejects an empty name and command; the error is linked to the field", async () => {
    const { m } = setup();
    await fireEvent.click(screen.getByRole("button", { name: "New snippet" }));
    expect(formError()).toBe("");
    expect(input("Name").getAttribute("aria-invalid")).toBe("false");

    await fireEvent.click(saveBtn());
    expect(formError()).toBe("Name is required");
    expect(input("Name").getAttribute("aria-invalid")).toBe("true");
    expect(input("Name").getAttribute("aria-describedby")).toBe(screen.getByRole("alert").id);

    await type("Name", "A name");
    expect(formError()).toBe("Command is required");
    expect(input("Name").getAttribute("aria-invalid")).toBe("false");
    const cmd = screen.getByLabelText("Command");
    expect(cmd.getAttribute("aria-invalid")).toBe("true");
    expect(cmd.getAttribute("aria-describedby")).toBe(screen.getByRole("alert").id);

    await fireEvent.input(cmd, { target: { value: "   \n " } });
    await fireEvent.click(saveBtn());
    expect(formError()).toBe("Command is required");
    expect(m.called("snippets_set")).toBe(false);
    expect(openDialogs()).toEqual(["New snippet"]);
  });

  it("rejects a name longer than 60 characters", async () => {
    const { m } = setup();
    await fireEvent.click(screen.getByRole("button", { name: "New snippet" }));
    expect(input("Name").maxLength).toBe(60);
    await type("Name", "x".repeat(61));
    await fireEvent.input(screen.getByLabelText("Command"), { target: { value: "ls" } });
    await fireEvent.click(saveBtn());
    expect(formError()).toBe("Name can be at most 60 characters");
    expect(input("Name").getAttribute("aria-invalid")).toBe("true");
    expect(m.called("snippets_set")).toBe(false);
  });

  it("edit: fills the form and updates in place with the same id", async () => {
    const { m } = setup();
    await fireEvent.click(screen.getByRole("button", { name: "Edit: Disk" }));
    expect(openDialogs()).toEqual(["Edit snippet"]);
    expect(input("Name").value).toBe("Disk");
    expect((screen.getByLabelText("Command") as HTMLTextAreaElement).value).toBe("df -h");
    expect((screen.getByRole("checkbox", { name: "Run with Enter" }) as HTMLInputElement).checked).toBe(true);

    await type("Name", "Disk space");
    await fireEvent.click(screen.getByRole("checkbox", { name: "Run with Enter" }));
    await fireEvent.click(saveBtn());
    await flush();

    const edited = { id: "s1", name: "Disk space", command: "df -h", execute: false };
    expect(m.argsOf("snippets_set")).toEqual([{ snippets: [edited, s2], base: [s1, s2] }]);
    expect(app.snippets).toEqual([edited, s2]);
    expect(openDialogs()).toEqual([]);
    expect(screen.getByRole("button", { name: "Type snippet Disk space into the terminal" })).toBeTruthy();
  });

  it("keeps the draft of a snippet deleted in another window open as a new record", async () => {
    const { m } = setup();
    await fireEvent.click(screen.getByRole("button", { name: "Edit: Disk" }));
    await type("Name", "Disk space");
    app.snippets = [s2];
    await fireEvent.click(saveBtn());
    await flush();
    expect(m.argsOf("snippets_set")).toEqual([]);
    expect(input("Name").value).toBe("Disk space");
    await fireEvent.click(saveBtn());
    await flush();
    expect(app.snippets).toEqual([s2, { ...s1, id: expect.any(String), name: "Disk space" }]);
    expect(app.snippets[1].id).not.toBe(s1.id);
  });

  it("cancelling an edit leaves the record unchanged", async () => {
    const { m } = setup();
    await fireEvent.click(screen.getByRole("button", { name: "Edit: Disk" }));
    await type("Name", "Other");
    await fireEvent.click(within(dialog("Edit snippet")).getAllByRole("button", { name: "Cancel" }).at(-1)!);
    // With typed text, confirmation is asked first
    expect(openDialogs()).toEqual(["Edit snippet"]);
    const banner = within(dialog("Edit snippet")).getByText(/You have unsaved changes/).closest("[role=alert]")!;
    await fireEvent.click(within(banner as HTMLElement).getByRole("button", { name: "Discard" }));
    expect(openDialogs()).toEqual([]);
    expect(m.called("snippets_set")).toBe(false);
    expect(app.snippets).toEqual([s1, s2]);
  });

  it("Esc does not silently drop typed text; closes directly without changes", async () => {
    setup();
    await fireEvent.click(screen.getByRole("button", { name: "New snippet" }));
    await fireEvent.keyDown(document.body, { key: "Escape" });
    await flush();
    expect(openDialogs()).toEqual([]);

    await fireEvent.click(screen.getByRole("button", { name: "New snippet" }));
    await fireEvent.input(screen.getByLabelText("Command"), { target: { value: "tail -f log" } });
    await fireEvent.keyDown(document.body, { key: "Escape" });
    expect(openDialogs()).toEqual(["New snippet"]);
    expect(screen.getByText(/You have unsaved changes/)).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(screen.queryByText(/You have unsaved changes/)).toBeNull();
    expect((screen.getByLabelText("Command") as HTMLTextAreaElement).value).toBe("tail -f log");
  });

  it("a double click on Close does not discard the typed snippet", async () => {
    setup();
    await fireEvent.click(screen.getByRole("button", { name: "New snippet" }));
    await type("Command", "tail");
    const close = screen.getByRole("button", { name: "Close" });
    await fireEvent.click(close, { detail: 1 });
    await fireEvent.click(close, { detail: 2 });
    expect(openDialogs()).toEqual(["New snippet"]);
    await fireEvent.click(close, { detail: 1 });
    expect(openDialogs()).toEqual([]);
  });

  it("typing after the unsaved changes warning asks again; a second Esc right away discards", async () => {
    setup();
    const esc = () => fireEvent.keyDown(document.body, { key: "Escape" });
    await fireEvent.click(screen.getByRole("button", { name: "New snippet" }));
    await type("Command", "tail");
    await esc();
    await type("Command", "tail -f log");
    expect(screen.queryByText(/You have unsaved changes/)).toBeNull();
    await esc();
    expect(openDialogs()).toEqual(["New snippet"]);
    await esc();
    expect(openDialogs()).toEqual([]);
  });

  it("only a command that asks for values gets the variables badge (a Go template does not)", () => {
    setup({}, [
      { id: "g", name: "Containers", command: "docker ps --format '{{.Names}}'", execute: true },
      { id: "v", name: "Ping", command: "ping {{host}}", execute: true },
    ]);
    const badged = [...document.querySelectorAll("li")].filter((li) => li.textContent?.includes("{{}}"));
    expect(badged.map((li) => li.textContent)).toEqual([expect.stringContaining("Ping")]);
  });

  it("reports a save error; the form stays open and the list unchanged", async () => {
    const { m } = setup({
      snippets_set: () => {
        throw "Vault is locked";
      },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Edit: Disk" }));
    await type("Name", "New name");
    await fireEvent.click(saveBtn());
    await flush();
    expect(m.argsOf("snippets_set")).toHaveLength(1);
    expect(toasts.map((t) => [t.kind, t.message])).toEqual([["error", "Couldn't save snippets: Vault is locked"]]);
    expect(openDialogs()).toEqual(["Edit snippet"]);
    expect(app.snippets).toEqual([s1, s2]);
    expect(saveBtn().disabled).toBe(false);
  });

  it("Save is disabled while saving and no second save is sent", async () => {
    let resolve!: () => void;
    const { m } = setup({ snippets_set: () => new Promise((r) => (resolve = () => r([s1, s2]))) });
    await fireEvent.click(screen.getByRole("button", { name: "Edit: Disk" }));
    await fireEvent.click(saveBtn());
    await flush();
    expect(saveBtn().disabled).toBe(true);
    await fireEvent.submit(saveBtn().form!);
    expect(m.argsOf("snippets_set")).toHaveLength(1);
    resolve();
    await flush();
    expect(openDialogs()).toEqual([]);
  });

  describe("delete with Undo", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());
    const undoToast = () => toasts.find((t) => t.action?.label === "Undo");

    it("hides the snippet at once and saves the list without it when the Undo toast expires", async () => {
      const { m } = setup();
      await fireEvent.click(screen.getByRole("button", { name: "Delete: Disk" }));
      expect(screen.queryByRole("button", { name: "Run snippet Disk" })).toBeNull();
      expect(openDialogs()).toEqual([]);
      expect(undoToast()?.message).toBe("Snippet “Disk” deleted");
      expect(m.called("snippets_set")).toBe(false);
      await vi.advanceTimersByTimeAsync(6000);
      expect(m.argsOf("snippets_set")).toEqual([{ snippets: [s2], base: [s1, s2] }]);
      expect(app.snippets).toEqual([s2]);
      expect(undoToast()).toBeUndefined();
    });

    it("the beforeLock hook commits a pending delete; a lock from elsewhere drops it and its Undo toast", async () => {
      const { m } = setup();
      await fireEvent.click(screen.getByRole("button", { name: "Delete: Disk" }));
      await Promise.all([...beforeLock].map((f) => f()));
      expect(m.argsOf("snippets_set")).toEqual([{ snippets: [s2], base: [s1, s2] }]);

      await fireEvent.click(screen.getByRole("button", { name: /^Delete: / }));
      app.vault = "locked";
      flushSync();
      expect(undoToast()).toBeUndefined();
      await vi.advanceTimersByTimeAsync(6000);
      expect(m.argsOf("snippets_set")).toHaveLength(1);
      app.vault = "loading";
    });

    it("Undo brings the snippet back and saves nothing", async () => {
      const { m } = setup();
      await fireEvent.click(screen.getByRole("button", { name: "Delete: Disk" }));
      undoToast()!.action!.run();
      await vi.advanceTimersByTimeAsync(6000);
      expect(screen.getByRole("button", { name: "Run snippet Disk" })).toBeTruthy();
      expect(m.called("snippets_set")).toBe(false);
      expect(app.snippets).toEqual([s1, s2]);
    });

    it("Ctrl+Z in the panel undoes the pending delete; from the terminal it does nothing", async () => {
      const { m } = setup();
      await fireEvent.click(screen.getByRole("button", { name: "Delete: Disk" }));
      const term = document.createElement("div");
      term.tabIndex = 0;
      document.body.append(term);
      await fireEvent.keyDown(term, { key: "z", ctrlKey: true });
      term.remove();
      expect(undoToast()).toBeTruthy();
      await fireEvent.keyDown(screen.getByRole("button", { name: "Edit: Update" }), { key: "z", ctrlKey: true });
      expect(undoToast()).toBeUndefined();
      expect(screen.getByRole("button", { name: "Run snippet Disk" })).toBeTruthy();
      await vi.advanceTimersByTimeAsync(6000);
      expect(m.called("snippets_set")).toBe(false);
    });

    it("a second delete commits the first one at once", async () => {
      const { m } = setup();
      await fireEvent.click(screen.getByRole("button", { name: "Delete: Disk" }));
      await fireEvent.click(screen.getByRole("button", { name: "Delete: Update" }));
      await vi.advanceTimersByTimeAsync(0);
      expect(m.argsOf("snippets_set")).toEqual([{ snippets: [s2], base: [s1, s2] }]);
      await vi.advanceTimersByTimeAsync(6000);
      expect(m.argsOf("snippets_set")).toEqual([{ snippets: [s2], base: [s1, s2] }, { snippets: [], base: [s2] }]);
    });

    it("closing the panel keeps Undo; the delete runs when the toast expires", async () => {
      const { m, unmount } = setup();
      await fireEvent.click(screen.getByRole("button", { name: "Delete: Disk" }));
      unmount();
      await vi.advanceTimersByTimeAsync(3000);
      expect(m.called("snippets_set")).toBe(false);
      expect(undoToast()).toBeTruthy();
      await vi.advanceTimersByTimeAsync(3000);
      expect(m.argsOf("snippets_set")).toEqual([{ snippets: [s2], base: [s1, s2] }]);
    });

    it("editing another snippet while a delete waits keeps the deleted one undoable", async () => {
      const { m } = setup();
      await fireEvent.click(screen.getByRole("button", { name: "Delete: Disk" }));
      await fireEvent.click(screen.getByRole("button", { name: "Edit: Update" }));
      await type("Name", "Upgrade");
      await fireEvent.click(saveBtn());
      await vi.advanceTimersByTimeAsync(0);
      expect((m.argsOf("snippets_set")[0].snippets as Snippet[]).map((s) => s.id)).toEqual(["s1", "s2"]);
      undoToast()!.action!.run();
      await tick();
      expect(screen.getByRole("button", { name: "Run snippet Disk" })).toBeTruthy();
    });

    it("a failed save reports the error and shows the snippet again", async () => {
      setup({
        snippets_set: () => {
          throw "disk full";
        },
      });
      await fireEvent.click(screen.getByRole("button", { name: "Delete: Disk" }));
      await vi.advanceTimersByTimeAsync(6000);
      expect(toasts.map((t) => t.message)).toEqual(["Couldn't save snippets: disk full"]);
      expect(app.snippets).toEqual([s1, s2]);
      expect(screen.getByRole("button", { name: "Run snippet Disk" })).toBeTruthy();
    });

    it("a vault lock before the timeout saves nothing (the emptied list must not be written)", async () => {
      const { m } = setup();
      await fireEvent.click(screen.getByRole("button", { name: "Delete: Disk" }));
      app.snippets = [];
      await vi.advanceTimersByTimeAsync(6000);
      expect(m.called("snippets_set")).toBe(false);
    });
  });

  it("accessibility: controls have names in the list and form", async () => {
    setup();
    expectAccessibleNames(document.body);
    await fireEvent.click(screen.getByRole("button", { name: "New snippet" }));
    await fireEvent.click(saveBtn());
    expectAccessibleNames(document.body);
    await fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await fireEvent.click(screen.getByRole("button", { name: "Delete: Disk" }));
    expectAccessibleNames(document.body);
  });

  it("with more than 5 snippets a search box appears and filters by name/command", async () => {
    const many: Snippet[] = Array.from({ length: 6 }, (_, i) => ({
      id: `s${i}`,
      name: `Snippet ${i}`,
      command: i === 3 ? "docker ps" : i === 4 ? "uname -a # LINUX" : `echo ${i}`,
      execute: false,
    }));
    setup({}, many);
    const search = screen.getByRole("searchbox", { name: "Filter snippets" });
    await fireEvent.input(search, { target: { value: "docker" } });
    expect(within(screen.getByRole("list", { name: "Saved snippets" })).getAllByRole("listitem")).toHaveLength(1);

    // "LINUX" must not lowercase to "lınux" (Turkish dotless i) under a Turkish UI
    await fireEvent.input(search, { target: { value: "linux" } });
    expect(within(screen.getByRole("list", { name: "Saved snippets" })).getAllByRole("listitem")).toHaveLength(1);

    await fireEvent.input(search, { target: { value: "missing-command" } });
    expect(screen.queryByRole("list")).toBeNull();
    expect(screen.getByText("No matching snippets.")).toBeTruthy();
  });

  it("Ctrl+Enter / Cmd+Enter saves from the command text area; IME composition Enter does not", async () => {
    const { m } = setup();
    await fireEvent.click(screen.getByRole("button", { name: "Edit: Disk" }));
    const cmd = screen.getByLabelText("Command");
    await fireEvent.keyDown(cmd, { key: "Enter", ctrlKey: true, isComposing: true });
    await flush();
    expect(m.argsOf("snippets_set")).toHaveLength(0);
    expect(openDialogs()).toEqual(["Edit snippet"]);
    await fireEvent.keyDown(cmd, { key: "Enter", ctrlKey: true });
    await flush();
    expect(m.argsOf("snippets_set")).toHaveLength(1);
    expect(openDialogs()).toEqual([]);
  });

  it("the keyboard focus ring uses focus-visible:ring-2", () => {
    setup();
    const btn = screen.getByRole("button", { name: "Run snippet Disk" });
    expect(btn.className).toContain("focus-visible:ring-2");
  });

  it("Run in focused pane only shows only with multi-exec on and runs without broadcast or confirmation", async () => {
    const { onRun } = setup();
    expect(screen.queryByRole("button", { name: "Run snippet Disk in focused pane only" })).toBeNull();
    app.multiExec = true;
    try {
      await tick();
      await fireEvent.click(screen.getByRole("button", { name: "Run snippet Disk in focused pane only" }));
      expect(onRun).toHaveBeenCalledWith("df -h", true, "Disk", { broadcast: false });
      expect(screen.queryByText("Run in all multi-exec terminals?")).toBeNull();
    } finally {
      app.multiExec = false;
    }
  });

  it("with multi-exec on, execute=true and multi-line snippets ask for inline broadcast confirmation", async () => {
    app.multiExec = true;
    try {
      const { onRun } = setup({}, [s1, s2, { id: "s3", name: "Cd", command: "cd /var/log", execute: false }]);
      // single-line execute=false is sent directly
      await fireEvent.click(screen.getByRole("button", { name: "Type snippet Cd into the terminal" }));
      expect(onRun).toHaveBeenCalledTimes(1);

      // multi-line execute=false: its line breaks run every line but the last, so it asks too
      await fireEvent.click(screen.getByRole("button", { name: "Type snippet Update into the terminal" }));
      expect(onRun).toHaveBeenCalledTimes(1);
      expect(screen.getByText("Run in all multi-exec terminals?")).toBeTruthy();
      await fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

      // execute=true asks for confirmation first
      await fireEvent.click(screen.getByRole("button", { name: "Run snippet Disk" }));
      expect(onRun).toHaveBeenCalledTimes(1);
      expect(screen.getByText("Run in all multi-exec terminals?")).toBeTruthy();

      // Cancel closes the confirmation without running
      await fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(screen.queryByText("Run in all multi-exec terminals?")).toBeNull();
      expect(onRun).toHaveBeenCalledTimes(1);

      // Clicking again and confirming with Run runs it
      await fireEvent.click(screen.getByRole("button", { name: "Run snippet Disk" }));
      await fireEvent.click(screen.getByRole("button", { name: "Run" }));
      expect(onRun).toHaveBeenCalledTimes(2);
      expect(onRun).toHaveBeenLastCalledWith("df -h", true, "Disk");
    } finally {
      app.multiExec = false;
    }
  });
});
