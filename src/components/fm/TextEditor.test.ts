import { fireEvent, render, screen } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import { app, strandedEditors, unsavedEditors } from "../../lib/app.svelte";
import { toasts } from "../../lib/toast.svelte";
import { clearMocks, expectAccessibleNames, flush, mockApi, type Handler } from "../test-utils";
import TextEditor from "./TextEditor.svelte";

const PATH = "/etc/app.conf";
const dialog = () => document.querySelector("dialog") as HTMLDialogElement;
const area = () => screen.getByLabelText("File contents") as HTMLTextAreaElement;
const saveBtn = () => screen.getByRole("button", { name: /^Save$/ }) as HTMLButtonElement;
const dirtyMark = () => screen.queryByLabelText("unsaved");

async function setup(handlers: Record<string, Handler> = {}) {
  const ipc = mockApi({ sftp_read_text: () => "a=1\nb=2", ...handlers });
  const onsaved = vi.fn();
  const r = render(TextEditor, { open: true, connId: "c1", path: PATH, onsaved });
  await flush();
  return { ...r, ipc, onsaved };
}

async function edit(v: string) {
  await fireEvent.input(area(), { target: { value: v } });
}

afterEach(() => {
  clearMocks();
  toasts.splice(0);
});

describe("TextEditor", () => {
  it("loads content with sftp_read_text on open; Save is disabled while clean", async () => {
    const { ipc } = await setup();
    expect(dialog().open).toBe(true);
    expect(screen.getByRole("dialog", { name: `Edit: ${PATH}` })).toBe(dialog());
    expect(ipc.argsOf("sftp_read_text")).toEqual([{ connId: "c1", path: PATH }]);
    expect(area().value).toBe("a=1\nb=2");
    expect(screen.getByText("2 lines · 7 characters")).toBeTruthy();
    expect(saveBtn().disabled).toBe(true);
    expect(dirtyMark()).toBeNull();
    expectAccessibleNames(document.body);
  });

  it("content is disabled and 'Loading…' shows while loading", async () => {
    let resolve!: (v: string) => void;
    mockApi({ sftp_read_text: () => new Promise<string>((r) => (resolve = r)) });
    render(TextEditor, { open: true, connId: "c1", path: PATH });
    await flush();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(area().disabled).toBe(true);
    resolve("x");
    await flush();
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(area().disabled).toBe(false);
  });

  it("a load error is reported and the editor closes", async () => {
    await setup({
      sftp_read_text: () => {
        throw "binary file";
      },
    });
    expect(toasts.map((t) => t.message)).toEqual(["binary file"]);
    expect(dialog().open).toBe(false);
  });

  it("editing shows the unsaved mark; it goes away when reverted", async () => {
    await setup();
    await edit("a=3\nb=2");
    expect(dirtyMark()).toBeTruthy();
    expect(screen.getByText("Modified")).toBeTruthy();
    expect(saveBtn().disabled).toBe(false);
    await edit("a=1\nb=2");
    expect(dirtyMark()).toBeNull();
  });

  it("unsaved changes are counted for close/quit confirmation until saved", async () => {
    await setup();
    expect(unsavedEditors).toEqual([]);
    await edit("new");
    expect(unsavedEditors).toEqual(["c1"]);
    await fireEvent.click(saveBtn());
    await flush();
    expect(unsavedEditors).toEqual([]);
  });

  it("'Close without saving' stops counting the editor as unsaved", async () => {
    const { ipc } = await setup();
    await edit("new");
    await fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await fireEvent.click(screen.getByRole("button", { name: "Close without saving" }));
    await tick();
    expect(dialog().open).toBe(false);
    expect(unsavedEditors).toEqual([]);
    expect(ipc.called("sftp_write_text")).toBe(false);
  });

  describe("unsaved text when the editor unmounts", () => {
    afterEach(() => {
      strandedEditors.splice(0);
      delete app.connections.c1;
    });

    async function unmountDirty() {
      mockApi({ sftp_read_text: () => "a=1" });
      const r = render(TextEditor, { open: true, connId: "c1", path: PATH, scope: "sftp|srv" });
      await flush();
      await edit("changed");
      r.unmount();
    }

    it("a closed tab (connection removed) gives it up without a toast", async () => {
      await unmountDirty();
      expect(strandedEditors).toEqual([]);
      expect(toasts).toHaveLength(0);
    });

    it("a dropped connection keeps it; only a visible editor of the same server reopens it", async () => {
      app.connections.c1 = { label: "srv", profileId: null, status: "closed" };
      await unmountDirty();
      expect(strandedEditors).toEqual([{ scope: "sftp|srv", connId: "c1", path: PATH, text: "changed", original: "a=1" }]);
      expect(toasts.at(-1)?.message).toContain("Connection lost while editing");

      // An editor in a hidden (inert) tab must not take it into an invisible modal
      const hiddenTab = document.body.appendChild(document.createElement("div"));
      hiddenTab.setAttribute("inert", "");
      const onrestore = vi.fn();
      const hidden = render(TextEditor, { target: hiddenTab, props: { connId: "c2", path: "", scope: "sftp|srv", onrestore } });
      await flush();
      expect(onrestore).not.toHaveBeenCalled();
      hidden.unmount();
      hiddenTab.remove();

      const ipc = mockApi({ sftp_read_text: () => "remote" });
      const { rerender } = render(TextEditor, { connId: "c2", path: "", scope: "sftp|srv", onrestore });
      await flush();
      expect(onrestore).toHaveBeenCalledExactlyOnceWith(PATH);
      expect(strandedEditors).toEqual([]);
      await rerender({ open: true, path: PATH });
      await flush();
      expect(area().value).toBe("changed");
      expect(dirtyMark()).toBeTruthy();
      expect(ipc.called("sftp_read_text")).toBe(false);
    });
  });

  // A textarea's value is always LF (HTML spec); these edits start from that value like typing does.
  describe("line endings and BOM", () => {
    async function typeAppend(extra: string) {
      await edit(area().value + extra);
    }
    async function saveWith(raw: string, change: (value: string) => string, handlers: Record<string, Handler> = {}) {
      const r = await setup({ sftp_read_text: () => raw, ...handlers });
      await edit(change(area().value));
      await fireEvent.click(saveBtn());
      await flush();
      return r;
    }

    it("an LF file is written back with LF", async () => {
      const { ipc } = await saveWith("a\nb\n", (v) => v + "c\n");
      expect(ipc.argsOf("sftp_write_text")).toEqual([{ connId: "c1", path: PATH, content: "a\nb\nc\n", expectedBaseline: "a\nb\n" }]);
    });

    it("an edited CRLF file keeps CRLF; the baseline is the exact server text", async () => {
      const { ipc } = await setup({ sftp_read_text: () => "a\r\nb\r\n" });
      expect(area().value).toBe("a\nb\n");
      expect(dirtyMark()).toBeNull();
      await typeAppend("c\n");
      await fireEvent.click(saveBtn());
      await flush();
      expect(ipc.argsOf("sftp_write_text")).toEqual([
        { connId: "c1", path: PATH, content: "a\r\nb\r\nc\r\n", expectedBaseline: "a\r\nb\r\n" },
      ]);
      expect(dirtyMark()).toBeNull();
      // The next save's baseline is what was written
      await typeAppend("d");
      await fireEvent.click(saveBtn());
      await flush();
      expect(ipc.argsOf("sftp_write_text")[1]).toMatchObject({ content: "a\r\nb\r\nc\r\nd", expectedBaseline: "a\r\nb\r\nc\r\n" });
    });

    it("a mixed file is written with its dominant ending", async () => {
      const { ipc } = await setup({ sftp_read_text: () => "a\r\nb\r\nc\n" });
      expect(dirtyMark()).toBeNull();
      await typeAppend("d\n");
      await fireEvent.click(saveBtn());
      await flush();
      expect(ipc.argsOf("sftp_write_text")[0]).toMatchObject({ content: "a\r\nb\r\nc\r\nd\r\n", expectedBaseline: "a\r\nb\r\nc\n" });
    });

    it("BOM + CRLF: edited without the BOM, written back with both", async () => {
      const { ipc } = await setup({ sftp_read_text: () => "\uFEFFa=1\r\nb=2\r\n" });
      expect(area().value).toBe("a=1\nb=2\n");
      expect(screen.getByText("Ln 1, Col 1")).toBeTruthy();
      await edit("a=3\nb=2\n");
      await fireEvent.click(saveBtn());
      await flush();
      expect(ipc.argsOf("sftp_write_text")[0]).toMatchObject({
        content: "\uFEFFa=3\r\nb=2\r\n",
        expectedBaseline: "\uFEFFa=1\r\nb=2\r\n",
      });
    });

    it("no trailing newline stays without one", async () => {
      const { ipc } = await saveWith("a\r\nb", (v) => v.replace("b", "B"));
      expect(ipc.argsOf("sftp_write_text")[0]).toMatchObject({ content: "a\r\nB", expectedBaseline: "a\r\nb" });
    });

    it("an unchanged file is not dirty, and a one-character edit changes only that byte", async () => {
      const raw = "\uFEFFx\r\ny\r\n\r\nz";
      const { ipc } = await setup({ sftp_read_text: () => raw });
      expect(saveBtn().disabled).toBe(true);
      await edit(area().value + "!");
      await edit(area().value.slice(0, -1));
      expect(dirtyMark()).toBeNull();
      expect(saveBtn().disabled).toBe(true);
      await edit(area().value.replace("y", "Y"));
      await fireEvent.click(saveBtn());
      await flush();
      expect(ipc.argsOf("sftp_write_text")[0]).toMatchObject({ content: raw.replace("y", "Y"), expectedBaseline: raw });
    });

    it("a conflict passes the original bytes as baseline; Overwrite keeps CRLF", async () => {
      const { ipc } = await saveWith("a\r\nb\r\n", (v) => v + "c\n", {
        sftp_write_text: (args) => {
          if (args.expectedBaseline !== undefined) throw "err.editor.conflict";
        },
      });
      expect(screen.getByRole("alert").textContent).toContain("changed on the server");
      await fireEvent.click(screen.getByRole("button", { name: "Overwrite" }));
      await flush();
      expect(ipc.argsOf("sftp_write_text")).toEqual([
        { connId: "c1", path: PATH, content: "a\r\nb\r\nc\r\n", expectedBaseline: "a\r\nb\r\n" },
        { connId: "c1", path: PATH, content: "a\r\nb\r\nc\r\n" },
      ]);
    });

    it("the sudo save writes the original EOL and BOM too", async () => {
      const { ipc } = await saveWith("\uFEFFa\r\n", (v) => v + "b\n", {
        sftp_write_text: () => {
          throw "err.fs.denied";
        },
        sftp_write_text_sudo: () => null,
      });
      // The keyboard lands in the password field of the prompt
      expect(document.activeElement).toBe(screen.getByLabelText("sudo password (optional)"));
      await fireEvent.click(screen.getByRole("button", { name: "Save with sudo" }));
      await flush();
      expect(ipc.argsOf("sftp_write_text_sudo")).toEqual([
        { connId: "c1", path: PATH, content: "\uFEFFa\r\nb\r\n", password: null },
      ]);
      expect(dirtyMark()).toBeNull();
    });

    it("WebDAV: the CRLF baseline matches the read, so no extra read or false conflict", async () => {
      const ipc = mockApi({ webdav_read_text: () => ["a\r\nb\r\n", "etag-1"], webdav_write_text: () => "etag-2" });
      render(TextEditor, { open: true, connId: "c1", protocol: "webdav", path: PATH });
      await flush();
      await typeAppend("c\n");
      await fireEvent.click(saveBtn());
      await flush();
      expect(ipc.argsOf("webdav_read_text")).toHaveLength(1);
      expect(ipc.argsOf("webdav_write_text")).toEqual([{ connId: "c1", path: PATH, content: "a\r\nb\r\nc\r\n", etag: "etag-1" }]);
      expect(toasts.map((t) => t.message)).toEqual(["Saved"]);
    });
  });

  it("a save that finishes after another file was opened does not touch the new file", async () => {
    let resolveWrite!: () => void;
    const { rerender } = await setup({ sftp_write_text: () => new Promise<void>((r) => (resolveWrite = r)) });
    await edit("x");
    await fireEvent.click(saveBtn());
    await rerender({ open: false });
    await flush();
    await rerender({ open: true, path: "/etc/other.conf" });
    await flush();
    resolveWrite();
    await flush();
    expect(area().value).toBe("a=1\nb=2");
    expect(dirtyMark()).toBeNull();
    expect(toasts).toHaveLength(0);
  });

  it("the Save button calls sftp_write_text with the content, returns to clean and calls onsaved", async () => {
    const { ipc, onsaved } = await setup();
    await edit("new");
    await fireEvent.click(saveBtn());
    await flush();
    expect(ipc.argsOf("sftp_write_text")).toEqual([{ connId: "c1", path: PATH, content: "new", expectedBaseline: "a=1\nb=2" }]);
    expect(dirtyMark()).toBeNull();
    expect(screen.getByText("Saved", { selector: "span" })).toBeTruthy();
    expect(onsaved).toHaveBeenCalledTimes(1);
    expect(dialog().open).toBe(true);
  });

  it.each([{ ctrlKey: true }, { metaKey: true }])("Ctrl/Cmd+S saves (%o)", async (mod) => {
    const { ipc } = await setup();
    await edit("x");
    const ev = new KeyboardEvent("keydown", { key: "s", bubbles: true, cancelable: true, ...mod });
    area().dispatchEvent(ev);
    await flush();
    expect(ev.defaultPrevented).toBe(true);
    expect(ipc.argsOf("sftp_write_text")).toEqual([{ connId: "c1", path: PATH, content: "x", expectedBaseline: "a=1\nb=2" }]);
  });

  it("on a save error the change is kept, the error reported, onsaved not called", async () => {
    const { onsaved } = await setup({
      sftp_write_text: () => {
        throw "disk dolu";
      },
    });
    await edit("x");
    await fireEvent.click(saveBtn());
    await flush();
    expect(toasts.map((t) => t.message)).toEqual(["disk dolu"]);
    expect(dirtyMark()).toBeTruthy();
    expect(onsaved).not.toHaveBeenCalled();
  });

  it("Close closes directly while clean", async () => {
    await setup();
    await fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await tick();
    expect(dialog().open).toBe(false);
  });

  it("Close asks for confirmation while dirty; Cancel keeps it open and the change intact", async () => {
    const { ipc } = await setup();
    await edit("x");
    await fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.getByRole("alert").textContent).toContain("You have unsaved changes.");
    expect(dialog().open).toBe(true);
    await fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(dialog().open).toBe(true);
    expect(area().value).toBe("x");
    expect(ipc.called("sftp_write_text")).toBe(false);
  });

  it("Esc also asks while dirty; 'Close without saving' closes without saving", async () => {
    const { ipc } = await setup();
    await edit("x");
    await fireEvent.keyDown(area(), { key: "Escape" });
    await tick();
    expect(dialog().open).toBe(true);
    expect(screen.getByRole("alert")).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "Close without saving" }));
    await tick();
    expect(dialog().open).toBe(false);
    expect(ipc.called("sftp_write_text")).toBe(false);
  });

  it("repeated Esc never discards unsaved text, also when the browser closes the dialog by itself", async () => {
    await setup();
    await edit("x");
    // Chromium closes on the second Esc unless the key press itself is taken
    for (let i = 0; i < 3; i++) expect(await fireEvent.keyDown(area(), { key: "Escape" })).toBe(false);
    dialog().close();
    await flush();
    expect(dialog().open).toBe(true);
    expect(area().value).toBe("x");
    expect(screen.getByRole("alert").textContent).toContain("You have unsaved changes.");
  });

  it("the conflict bar offers to copy the user's text before a reload discards it", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    try {
      await setup({ sftp_write_text: () => Promise.reject("err.editor.conflict") });
      await edit("mine");
      await fireEvent.click(saveBtn());
      await flush();
      await fireEvent.click(screen.getByRole("button", { name: "Copy my text" }));
      expect(writeText).toHaveBeenCalledWith("mine");
      expect(area().value).toBe("mine");
    } finally {
      Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("'Save and close' stays open for what was typed while saving", async () => {
    let written!: () => void;
    await setup({ sftp_write_text: () => new Promise<void>((r) => (written = r)) });
    await edit("x");
    await fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await fireEvent.click(screen.getByRole("button", { name: "Save and close" }));
    await flush();
    await edit("xy");
    written();
    await flush();
    expect(dialog().open).toBe(true);
    expect(area().value).toBe("xy");
    expect(dirtyMark()).toBeTruthy();
  });

  it("'Save and close' saves and closes; stays open if saving fails", async () => {
    let fail = true;
    const { ipc } = await setup({
      sftp_write_text: () => {
        if (fail) throw "error";
      },
    });
    await edit("x");
    await fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await fireEvent.click(screen.getByRole("button", { name: "Save and close" }));
    await flush();
    expect(dialog().open).toBe(true);
    fail = false;
    await fireEvent.click(screen.getByRole("button", { name: "Save and close" }));
    await flush();
    expect(dialog().open).toBe(false);
    expect(ipc.argsOf("sftp_write_text")).toHaveLength(2);
  });

  it("reopening reloads the content and resets the confirm bar", async () => {
    const { ipc, rerender } = await setup();
    await edit("x");
    await fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await fireEvent.click(screen.getByRole("button", { name: "Close without saving" }));
    await rerender({ open: true });
    await flush();
    expect(ipc.argsOf("sftp_read_text")).toHaveLength(2);
    expect(area().value).toBe("a=1\nb=2");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("a late reply or error for the old file does not overwrite or close the newly opened file", async () => {
    let resolveFirst!: (v: string) => void;
    let rejectSecond!: (e: unknown) => void;
    let call = 0;
    mockApi({
      sftp_read_text: () => {
        call++;
        if (call === 1) return new Promise<string>((r) => (resolveFirst = r));
        if (call === 2) return Promise.resolve("second content");
        return new Promise<string>((_, rej) => (rejectSecond = rej));
      },
    });
    const { rerender } = render(TextEditor, { open: true, connId: "c1", path: "/a.txt" });
    await flush();
    await rerender({ open: false });
    await flush();
    await rerender({ open: true, path: "/b.txt" });
    await flush();
    expect(area().value).toBe("second content");

    // The first file's late reply must not overwrite the second
    resolveFirst("old content");
    await flush();
    expect(area().value).toBe("second content");
    expect(dialog().open).toBe(true);

    // After a third file is opened and closed, a late error must not close the newly opened one
    await rerender({ open: false });
    await flush();
    await rerender({ open: true, path: "/c.txt" });
    await flush();
    await rerender({ open: false });
    await flush();
    rejectSecond("late error");
    await flush();
    expect(toasts).toHaveLength(0);
  });

  it("Ctrl+S does not save while clean, works by code='KeyS' and resets the confirm bar", async () => {
    const { ipc } = await setup();
    // Ctrl+S must not make a call while clean
    const cleanEv = new KeyboardEvent("keydown", { key: "s", code: "KeyS", ctrlKey: true, bubbles: true, cancelable: true });
    area().dispatchEvent(cleanEv);
    await flush();
    expect(cleanEv.defaultPrevented).toBe(true);
    expect(ipc.called("sftp_write_text")).toBe(false);

    // Dirty with the confirm bar open: a key from another layout (Turkish F "ş") with code='KeyS' saves and closes the bar
    await edit("new");
    await fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.getByRole("alert")).toBeTruthy();
    const saveEv = new KeyboardEvent("keydown", { key: "ş", code: "KeyS", ctrlKey: true, bubbles: true, cancelable: true });
    area().dispatchEvent(saveEv);
    await flush();
    expect(ipc.argsOf("sftp_write_text")).toEqual([{ connId: "c1", path: PATH, content: "new", expectedBaseline: "a=1\nb=2" }]);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("Tab inserts 2 spaces without losing focus", async () => {
    await setup();
    const el = area();
    el.setSelectionRange(0, 0);
    const ev = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    el.dispatchEvent(ev);
    await flush();
    expect(ev.defaultPrevented).toBe(true);
    expect(el.value).toBe("  a=1\nb=2");
    expect(el.selectionStart).toBe(2);
    expect(el.selectionEnd).toBe(2);
  });

  it("cursor position (Ln, Col) and the word wrap (Wrap) button work", async () => {
    await setup();
    expect(screen.getByText("Ln 1, Col 1")).toBeTruthy();
    const el = area();
    el.setSelectionRange(6, 6);
    await fireEvent.keyUp(el);
    expect(screen.getByText("Ln 2, Col 3")).toBeTruthy();

    const wrapBtn = screen.getByRole("button", { name: "Wrap" });
    expect(wrapBtn.getAttribute("aria-pressed")).toBe("true");
    expect(el.getAttribute("wrap")).toBe("soft");
    // Every line keeps its number while it wraps
    const numbers = () => [...document.querySelectorAll("[data-numbers] span")].map((e) => e.textContent);
    expect(numbers()).toEqual(["1", "2"]);
    await fireEvent.click(wrapBtn);
    expect(wrapBtn.getAttribute("aria-pressed")).toBe("false");
    expect(el.getAttribute("wrap")).toBe("off");
    expect(numbers()).toEqual([]);
  });

  it("Ctrl+F opens the find bar, counts matches, goes forward/back and closes with Esc", async () => {
    await setup({ sftp_read_text: () => "foo bar\nFOO baz\nfoo" });
    const ev = new KeyboardEvent("keydown", { key: "f", code: "KeyF", ctrlKey: true, bubbles: true, cancelable: true });
    area().dispatchEvent(ev);
    await flush();
    expect(ev.defaultPrevented).toBe(true);

    const input = screen.getByRole("textbox", { name: "Find in file" }) as HTMLInputElement;
    await fireEvent.input(input, { target: { value: "foo" } });
    expect(screen.getByText("1 / 3")).toBeTruthy();

    await fireEvent.click(screen.getByRole("button", { name: "Next match" }));
    expect(screen.getByText("2 / 3")).toBeTruthy();
    expect(area().selectionStart).toBe(8);
    expect(area().selectionEnd).toBe(11);

    await fireEvent.click(screen.getByRole("button", { name: "Previous match" }));
    expect(screen.getByText("1 / 3")).toBeTruthy();
    expect(area().selectionStart).toBe(0);
    expect(area().selectionEnd).toBe(3);

    await fireEvent.keyDown(input, { key: "Escape" });
    await flush();
    expect(screen.queryByRole("textbox", { name: "Find in file" })).toBeNull();
    expect(dialog().open).toBe(true);
  });

  it("typing in the find bar shows the first match from the cursor on; Enter and F3 step, and closing leaves the cursor there", async () => {
    await setup({ sftp_read_text: () => "foo bar\nFOO baz\nfoo" });
    area().setSelectionRange(5, 5);
    area().dispatchEvent(new KeyboardEvent("keydown", { key: "f", code: "KeyF", ctrlKey: true, bubbles: true, cancelable: true }));
    await flush();
    const input = screen.getByRole("textbox", { name: "Find in file" }) as HTMLInputElement;
    expect(document.activeElement).toBe(input);
    // Each letter searches from the cursor again, not from the hit before
    for (const value of ["f", "fo", "foo"]) {
      await fireEvent.input(input, { target: { value } });
      expect(screen.getByRole("status").textContent?.trim()).toBe("2 / 3");
    }
    expect(document.activeElement).toBe(input);
    await fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByRole("status").textContent?.trim()).toBe("3 / 3");
    await fireEvent.keyDown(input, { key: "F3" });
    expect(screen.getByRole("status").textContent?.trim()).toBe("1 / 3");
    await fireEvent.keyDown(input, { key: "F3", shiftKey: true });
    await fireEvent.keyDown(input, { key: "Escape" });
    await flush();
    expect([document.activeElement, area().selectionStart, area().selectionEnd]).toEqual([area(), 16, 19]);

    // A cursor placed in the text while the bar is open stays there
    area().dispatchEvent(new KeyboardEvent("keydown", { key: "f", code: "KeyF", ctrlKey: true, bubbles: true, cancelable: true }));
    await flush();
    area().focus();
    area().setSelectionRange(5, 5);
    await fireEvent.keyDown(area(), { key: "Escape" });
    await flush();
    expect([area().selectionStart, area().selectionEnd]).toEqual([5, 5]);
  });

  it("find uses the original text's offsets when lowercasing changes length", async () => {
    await setup({ sftp_read_text: () => "İst\nfoo" });
    area().dispatchEvent(new KeyboardEvent("keydown", { key: "f", code: "KeyF", ctrlKey: true, bubbles: true, cancelable: true }));
    await flush();
    const input = screen.getByRole("textbox", { name: "Find in file" }) as HTMLInputElement;
    await fireEvent.input(input, { target: { value: "st" } });
    expect(screen.getByText("1 / 1")).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "Next match" }));
    expect(area().selectionStart).toBe(1);
    expect(area().selectionEnd).toBe(3);
  });

  it("find matches Unicode case folding (ß/ẞ, k/K) at the original offsets", async () => {
    await setup({ sftp_read_text: () => "ẞ\nKelvin" });
    area().dispatchEvent(new KeyboardEvent("keydown", { key: "f", code: "KeyF", ctrlKey: true, bubbles: true, cancelable: true }));
    await flush();
    const input = screen.getByRole("textbox", { name: "Find in file" }) as HTMLInputElement;
    await fireEvent.input(input, { target: { value: "ß" } });
    expect(screen.getByText("1 / 1")).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "Next match" }));
    expect([area().selectionStart, area().selectionEnd]).toEqual([0, 1]);
    await fireEvent.input(input, { target: { value: "k" } });
    expect(screen.getByText("1 / 1")).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "Next match" }));
    expect([area().selectionStart, area().selectionEnd]).toEqual([2, 3]);
  });

  it("find bar ignores Enter and Escape during IME composition", async () => {
    await setup({ sftp_read_text: () => "foo bar\nfoo" });
    area().dispatchEvent(new KeyboardEvent("keydown", { key: "f", code: "KeyF", ctrlKey: true, bubbles: true, cancelable: true }));
    await flush();
    const input = screen.getByRole("textbox", { name: "Find in file" }) as HTMLInputElement;
    await fireEvent.input(input, { target: { value: "foo" } });
    expect(screen.getByText("1 / 2")).toBeTruthy();
    await fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    await flush();
    expect(screen.getByText("1 / 2")).toBeTruthy();
    await fireEvent.keyDown(input, { key: "Escape", isComposing: true });
    await flush();
    expect(screen.getByRole("textbox", { name: "Find in file" })).toBeTruthy();
    expect(dialog().open).toBe(true);
  });

  it("the active match is marked in a separate layer and the textarea scrolls to it", async () => {
    await setup({ sftp_read_text: () => "foo bar\nFOO baz\nfoo" });
    const offsetTop = vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockReturnValue(500);
    Object.defineProperty(area(), "clientHeight", { configurable: true, value: 200 });
    area().dispatchEvent(new KeyboardEvent("keydown", { key: "f", code: "KeyF", ctrlKey: true, bubbles: true }));
    await flush();
    const input = screen.getByRole("textbox", { name: "Find in file" }) as HTMLInputElement;
    await fireEvent.input(input, { target: { value: "foo" } });
    await fireEvent.click(screen.getByRole("button", { name: "Next match" }));
    await flush();
    // All matches are marked, the active one stands out; the layer holds the same text, so it wraps the same
    const marks = [...document.querySelectorAll("mark")];
    expect(marks.map((m) => [m.textContent, m.hasAttribute("data-active")])).toEqual([["foo", false], ["FOO", true], ["foo", false]]);
    expect(marks[0].parentElement?.textContent).toBe("foo bar\nFOO baz\nfoo\n ");
    expect(area().scrollTop).toBe(400);
    offsetTop.mockRestore();

    await fireEvent.keyDown(input, { key: "Escape" });
    await flush();
    expect(document.querySelector("mark")).toBeNull();
  });

  it("the unsaved • mark is outside the truncate container", async () => {
    await setup();
    await edit("changed");
    const mark = dirtyMark()!;
    expect(mark.classList.contains("truncate")).toBe(false);
    expect(mark.parentElement?.querySelector(".truncate")?.contains(mark)).toBe(false);
  });

  it("on a binary or too-large file error the window stays open with recovery buttons", async () => {
    const onOpenExternal = vi.fn();
    const onDownload = vi.fn();
    mockApi({
      sftp_read_text: () => {
        throw "err.sftp.notText";
      },
    });
    render(TextEditor, { open: true, connId: "c1", path: PATH, onOpenExternal, onDownload });
    await flush();
    expect(dialog().open).toBe(true);
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(screen.queryByLabelText("File contents")).toBeNull();
    expect(screen.getByRole("button", { name: "Open in external editor" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Download" })).toBeTruthy();

    await fireEvent.click(screen.getByRole("button", { name: "Open in external editor" }));
    await flush();
    expect(onOpenExternal).toHaveBeenCalledOnce();
    expect(dialog().open).toBe(false);
  });

  it.each([
    ["s3", "err.sftp.notText"],
    ["webdav", "err.sftp.tooBig"],
  ] as const)("%s: a binary or too-large file keeps the window open like SFTP (%s)", async (protocol, err) => {
    mockApi({
      [`${protocol}_read_text`]: () => {
        throw err;
      },
    });
    render(TextEditor, { open: true, connId: "c1", path: PATH, protocol });
    await flush();
    expect(dialog().open).toBe(true);
    expect(screen.getByRole("alert")).toBeTruthy();
  });

  it.each(['err.sftp.tooBig|{"max":5}', "err.sftp.notTextX"])("a parameterized key is recoverable, a similar name is not: %s", async (err) => {
    mockApi({
      sftp_read_text: () => {
        throw err;
      },
    });
    render(TextEditor, { open: true, connId: "c1", path: PATH });
    await flush();
    // A recoverable error keeps the window open; others close it with a toast
    expect(dialog().open).toBe(err.startsWith("err.sftp.tooBig"));
  });
});

describe("TextEditor: switching to the external editor", () => {
  const switchBtn = () => screen.queryByRole("button", { name: "Open in external editor" }) as HTMLButtonElement | null;
  const prompt = () => screen.queryByText("You have unsaved changes. Save them before opening the file in the external editor?");

  async function open(handlers: Record<string, Handler> = {}) {
    const onOpenExternal = vi.fn();
    const ipc = mockApi({ sftp_read_text: () => "a=1\n", sftp_write_text: () => null, ...handlers });
    render(TextEditor, { open: true, connId: "c1", path: PATH, onOpenExternal });
    await flush();
    return { ipc, onOpenExternal };
  }

  it.each([
    ["sftp", true],
    ["ftp", true],
    ["s3", true],
    ["webdav", true],
  ] as const)("%s: the toolbar button is there only where external editing is supported", async (protocol, shown) => {
    mockApi({ sftp_read_text: () => "x", ftp_read_text: () => "x", s3_read_text: () => "x", webdav_read_text: () => ["x", null] });
    render(TextEditor, { open: true, connId: "c1", path: PATH, protocol });
    await flush();
    expect(!!switchBtn()).toBe(shown);
  });

  it("is visible while the file loads", async () => {
    mockApi({ sftp_read_text: () => new Promise(() => {}) });
    render(TextEditor, { open: true, connId: "c1", path: PATH });
    await flush();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(switchBtn()).toBeTruthy();
  });

  it("clean: switches at once, the built-in editor closes", async () => {
    const { ipc, onOpenExternal } = await open();
    await fireEvent.click(switchBtn()!);
    await flush();
    expect(onOpenExternal).toHaveBeenCalledOnce();
    expect(dialog().open).toBe(false);
    expect(prompt()).toBeNull();
    expect(ipc.called("sftp_write_text")).toBe(false);
  });

  it("clean, without a parent handler: opens the external editor itself", async () => {
    const ipc = mockApi({ sftp_read_text: () => "a=1\n", external_edit_open: () => "e1" });
    render(TextEditor, { open: true, connId: "c1", path: PATH });
    await flush();
    await fireEvent.click(switchBtn()!);
    await flush();
    expect(ipc.argsOf("external_edit_open")).toEqual([{ connId: "c1", remotePath: PATH, editor: null }]);
    expect(dialog().open).toBe(false);
  });

  it("dirty: asks first; nothing is switched, saved or dropped yet", async () => {
    const { ipc, onOpenExternal } = await open();
    await edit("a=2\n");
    await fireEvent.click(switchBtn()!);
    await flush();
    expect(prompt()).toBeTruthy();
    expect(onOpenExternal).not.toHaveBeenCalled();
    expect(dialog().open).toBe(true);
    expect(area().value).toBe("a=2\n");
    expect(ipc.called("sftp_write_text")).toBe(false);
  });

  it("dirty → Cancel: stays in the built-in editor with the changes", async () => {
    const { ipc, onOpenExternal } = await open();
    await edit("a=2\n");
    await fireEvent.click(switchBtn()!);
    await fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await flush();
    expect(prompt()).toBeNull();
    expect(dialog().open).toBe(true);
    expect(area().value).toBe("a=2\n");
    expect(dirtyMark()).toBeTruthy();
    expect(onOpenExternal).not.toHaveBeenCalled();
    expect(ipc.called("sftp_write_text")).toBe(false);
  });

  it("dirty → Discard and switch: switches without writing", async () => {
    const { ipc, onOpenExternal } = await open();
    await edit("a=2\n");
    await fireEvent.click(switchBtn()!);
    await fireEvent.click(screen.getByRole("button", { name: "Discard and switch" }));
    await flush();
    expect(onOpenExternal).toHaveBeenCalledOnce();
    expect(dialog().open).toBe(false);
    expect(ipc.called("sftp_write_text")).toBe(false);
    expect(unsavedEditors).toEqual([]);
  });

  it("dirty → Save and switch: saves, then switches", async () => {
    const { ipc, onOpenExternal } = await open();
    await edit("a=2\n");
    await fireEvent.click(switchBtn()!);
    await fireEvent.click(screen.getByRole("button", { name: "Save and switch" }));
    await flush();
    expect(ipc.argsOf("sftp_write_text")).toEqual([{ connId: "c1", path: PATH, content: "a=2\n", expectedBaseline: "a=1\n" }]);
    expect(onOpenExternal).toHaveBeenCalledOnce();
    expect(dialog().open).toBe(false);
  });

  it("dirty → Save and switch stays open for what was typed while saving", async () => {
    let written!: () => void;
    const { onOpenExternal } = await open({ sftp_write_text: () => new Promise<void>((r) => (written = r)) });
    await edit("a=2\n");
    await fireEvent.click(switchBtn()!);
    await fireEvent.click(screen.getByRole("button", { name: "Save and switch" }));
    await flush();
    await edit("a=23\n");
    written();
    await flush();
    expect(onOpenExternal).not.toHaveBeenCalled();
    expect(dialog().open).toBe(true);
    expect(area().value).toBe("a=23\n");
  });

  it("dirty → Save and switch hits a conflict: no switch, the conflict banner takes over, the changes stay", async () => {
    const { onOpenExternal } = await open({
      sftp_write_text: () => {
        throw "err.editor.conflict";
      },
    });
    await edit("a=2\n");
    await fireEvent.click(switchBtn()!);
    await fireEvent.click(screen.getByRole("button", { name: "Save and switch" }));
    await flush();
    expect(onOpenExternal).not.toHaveBeenCalled();
    expect(dialog().open).toBe(true);
    expect(prompt()).toBeNull();
    expect(screen.getByText(/^This file changed on the server since you opened it\. Reload discards your changes/)).toBeTruthy();
    expect(area().value).toBe("a=2\n");
  });

  it("dirty → Save and switch fails: no switch, the error is shown, the changes stay", async () => {
    const { onOpenExternal } = await open({
      sftp_write_text: () => {
        throw "disk full";
      },
    });
    await edit("a=2\n");
    await fireEvent.click(switchBtn()!);
    await fireEvent.click(screen.getByRole("button", { name: "Save and switch" }));
    await flush();
    expect(onOpenExternal).not.toHaveBeenCalled();
    expect(dialog().open).toBe(true);
    expect(toasts.map((t) => t.message)).toContain("disk full");
    expect(area().value).toBe("a=2\n");
  });

  it("the close prompt and the switch prompt replace each other", async () => {
    await open();
    await edit("a=2\n");
    await fireEvent.click(switchBtn()!);
    await fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(prompt()).toBeNull();
    expect(screen.getByText("You have unsaved changes.")).toBeTruthy();
    await fireEvent.click(switchBtn()!);
    expect(prompt()).toBeTruthy();
    expect(screen.queryByText("You have unsaved changes.")).toBeNull();
  });
});
