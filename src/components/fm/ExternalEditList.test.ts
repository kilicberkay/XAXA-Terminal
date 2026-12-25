import { fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../../lib/app.svelte";
import { externalEdits, type ExternalEdit } from "../../lib/externalEdits.svelte";
import { toasts } from "../../lib/toast.svelte";
import { clearMocks, expectAccessibleNames, flush, mockApi } from "../test-utils";
import ExternalEditList from "./ExternalEditList.svelte";

// settings.svelte.ts needs matchMedia when it loads; jsdom has none. vi.hoisted runs before the imports.
vi.hoisted(() => {
  window.matchMedia ??= (media: string) =>
    ({ matches: false, media, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList;
});

function add(x: Partial<ExternalEdit> & Pick<ExternalEdit, "editId" | "name">): void {
  externalEdits.push({
    connId: "c1",
    remotePath: `/srv/${x.name}`,
    status: "opened",
    message: null,
    savedAt: null,
    ...x,
  });
}

const stopBtn = (name: string) => screen.getByRole("button", { name: `Stop watching ${name}` });

beforeEach(() => {
  // These tests exercise the side-by-side panes; the Unified/Wrap default is covered in DiffView.test.
  localStorage.setItem("xaxa.diffMode", "split");
  localStorage.setItem("xaxa.diffWrap", "0");
});

afterEach(() => {
  externalEdits.splice(0);
  toasts.splice(0);
  clearMocks();
});

describe("ExternalEditList", () => {
  it("renders nothing when no file is open on this connection", () => {
    add({ editId: "e", name: "other.txt", connId: "c2" });
    const { container } = render(ExternalEditList, { connId: "c1" });
    expect(container.querySelector("section")).toBeNull();
  });

  it("shows files with their status", () => {
    const savedAt = new Date(2026, 0, 2, 13, 4, 5).getTime();
    add({ editId: "1", name: "a.txt" });
    add({ editId: "2", name: "b.txt", status: "uploading" });
    add({ editId: "3", name: "c.txt", status: "uploaded", savedAt });
    add({ editId: "4", name: "d.txt", status: "error", message: "connection lost" });
    add({ editId: "5", name: "e.txt", status: "error" });
    add({ editId: "6", name: "other.txt", connId: "c2" });
    render(ExternalEditList, { connId: "c1" });

    const region = screen.getByRole("region", { name: "Files open in external editor" });
    const rows = [...region.querySelectorAll("li")].map((li) => li.textContent?.replace(/\s+/g, " ").trim());
    expect(rows).toEqual([
      "a.txt Opened Stop",
      "b.txt Uploading… Stop",
      "c.txt Saved 1:04:05 PM Stop",
      "d.txt Error: connection lost Stop",
      "e.txt Error: unknown Stop",
    ]);
    expect(screen.getByText("a.txt").getAttribute("title")).toBe("/srv/a.txt");
    expectAccessibleNames(document.body);
  });

  it("Stop calls external_edit_stop and removes the item from the list", async () => {
    const ipc = mockApi();
    add({ editId: "e1", name: "a.txt" });
    add({ editId: "e2", name: "b.txt" });
    render(ExternalEditList, { connId: "c1" });
    await fireEvent.click(stopBtn("a.txt"));
    await flush();
    expect(ipc.argsOf("external_edit_stop")).toEqual([{ editId: "e1" }]);
    expect(screen.queryByText("a.txt")).toBeNull();
    expect(screen.getByText("b.txt")).toBeTruthy();
  });

  it("the section disappears when the last item is stopped", async () => {
    mockApi();
    add({ editId: "e1", name: "a.txt" });
    render(ExternalEditList, { connId: "c1" });
    await fireEvent.click(stopBtn("a.txt"));
    await flush();
    expect(screen.queryByRole("region")).toBeNull();
  });

  it("if stopping fails the item stays and the error is reported", async () => {
    mockApi({
      external_edit_stop: () => {
        throw "not found";
      },
    });
    add({ editId: "e1", name: "a.txt" });
    render(ExternalEditList, { connId: "c1" });
    await fireEvent.click(stopBtn("a.txt"));
    await flush();
    expect(screen.getByText("a.txt")).toBeTruthy();
    expect(toasts.map((t) => t.message)).toEqual(["Couldn't stop: not found"]);
  });

  it("review modal: no-changes hint, copy toast, synced scrolling and discard draft tooltip", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    mockApi({
      external_edit_preview: () => ({
        baseline: "line1\nline2",
        remote: "line1\nline2",
        draft: "line1\nline2",
        issue: null,
      }),
    });
    add({ editId: "r1", name: "cfg.ini", review: true, status: "draft" });
    render(ExternalEditList, { connId: "c1" });

    // The discard draft button's tooltip differs from the normal stop watching tooltip
    const discardBtn = screen.getByRole("button", { name: "Discard draft cfg.ini" });
    expect(discardBtn.getAttribute("title")).toBe("Discard local draft without saving to server");

    await fireEvent.click(screen.getByRole("button", { name: "Review changes" }));
    await flush();

    // Without changes the hint shows and the save button is disabled
    expect(screen.getByText("No changes detected yet")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Save to server" }) as HTMLButtonElement).disabled).toBe(true);

    // Copy draft shows a toast
    await fireEvent.click(screen.getByRole("button", { name: "Copy draft" }));
    await flush();
    expect(writeText).toHaveBeenCalledWith("line1\nline2");
    expect(toasts.map((t) => t.message)).toEqual(["Copied"]);

    // Synced scrolling between the two review panes
    const left = screen.getByRole("region", { name: "Server version" }).querySelector("div.overflow-auto") as HTMLElement;
    const right = screen.getByRole("region", { name: "Local draft" }).querySelector("div.overflow-auto") as HTMLElement;
    left.scrollTop = 120;
    left.scrollLeft = 24;
    await fireEvent.scroll(left);
    expect(right.scrollTop).toBe(120);
    expect(right.scrollLeft).toBe(24);
  });

  describe("saving a review", () => {
    const openReview = async () => {
      add({ editId: "r1", name: "cfg.ini", review: true, status: "draft" });
      render(ExternalEditList, { connId: "c1" });
      await fireEvent.click(screen.getByRole("button", { name: "Review changes" }));
      await flush();
    };
    const saveBtn = () => screen.getByRole("button", { name: "Save to server" }) as HTMLButtonElement;
    const changed = { baseline: "a=1", remote: "a=1", draft: "a=2", issue: null };

    it("the review shows a line diff of the server version against the draft", async () => {
      mockApi({ external_edit_preview: () => ({ ...changed, remote: "a=1\nb=1\n", draft: "a=2\nb=1\n" }) });
      await openReview();
      expect(screen.getByRole("status").textContent).toBe("Lines added: 1, removed: 1");
      const pane = (name: string) => screen.getByRole("region", { name }).querySelector("div.overflow-auto") as HTMLElement;
      expect(pane("Server version").textContent?.replace(/\s+/g, " ").trim()).toBe("1 − a=1 2 b=1");
      expect(pane("Local draft").textContent?.replace(/\s+/g, " ").trim()).toBe("1 + a=2 2 b=1");
    });

    it("without a server copy the original version is the left side", async () => {
      mockApi({ external_edit_preview: () => ({ ...changed, remote: null }) });
      await openReview();
      expect(screen.getByRole("region", { name: "Original version" })).toBeTruthy();
    });

    it("a successful save sends the draft and closes the modal", async () => {
      const ipc = mockApi({ external_edit_preview: () => changed, external_edit_save_review: () => null });
      await openReview();
      expect(saveBtn().disabled).toBe(false);
      await fireEvent.click(saveBtn());
      await flush();
      expect(ipc.argsOf("external_edit_save_review")).toEqual([{ editId: "r1", draft: "a=2" }]);
      expect(screen.queryByRole("button", { name: "Save to server" })).toBeNull();
    });

    it("on a save error the preview refreshes, the error shows and the modal stays open", async () => {
      const ipc = mockApi({
        external_edit_preview: () => changed,
        external_edit_save_review: () => {
          throw "permission denied";
        },
      });
      await openReview();
      await fireEvent.click(saveBtn());
      await flush();
      expect(ipc.argsOf("external_edit_preview")).toHaveLength(2);
      expect(screen.getByRole("alert").textContent).toContain("permission denied");
      expect(saveBtn().disabled).toBe(false);
    });

    it("shows a conflict warning and disables saving if the server file changed", async () => {
      mockApi({ external_edit_preview: () => ({ ...changed, remote: "a=9" }) });
      await openReview();
      expect(screen.getByRole("alert").textContent).toContain("The server file changed. Your local draft is still available.");
      expect(saveBtn().disabled).toBe(true);
    });

    it("shows an error and disables saving if the preview fails to load", async () => {
      mockApi({
        external_edit_preview: () => {
          throw "no connection";
        },
      });
      await openReview();
      expect(screen.getByRole("alert").textContent).toContain("no connection");
      expect(saveBtn().disabled).toBe(true);
    });

    it("reports an error if the clipboard cannot be written", async () => {
      const writeText = vi.fn(async () => {
        throw "clipboard locked";
      });
      Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
      mockApi({ external_edit_preview: () => changed });
      await openReview();
      await fireEvent.click(screen.getByRole("button", { name: "Copy draft" }));
      await flush();
      expect(toasts.map((t) => t.message)).toEqual(["Could not copy to the clipboard"]);
    });
  });

  it("discard draft asks for confirmation; stops only when confirmed", async () => {
    const ipc = mockApi();
    add({ editId: "r1", name: "cfg.ini", review: true, status: "draft" });
    render(ExternalEditList, { connId: "c1" });
    await fireEvent.click(screen.getByRole("button", { name: "Discard draft cfg.ini" }));
    await flush();
    expect(screen.getByText("Discard the local editing copy?")).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await flush();
    expect(ipc.called("external_edit_stop")).toBe(false);

    await fireEvent.click(screen.getByRole("button", { name: "Discard draft cfg.ini" }));
    await flush();
    // The button in the confirmation modal is named just "Discard draft"
    await fireEvent.click(screen.getByRole("button", { name: "Discard draft" }));
    await flush();
    expect(ipc.argsOf("external_edit_stop")).toEqual([{ editId: "r1" }]);
  });

  describe("auto upload conflict", () => {
    const preview = () => ({ baseline: "port=1\n", remote: "port=9\n", draft: "port=2\n", issue: null });

    it("opens the review once with the server copy, the draft and the conflict warning", async () => {
      const ipc = mockApi({ external_edit_preview: preview });
      add({ editId: "a1", name: "app.conf", review: true, status: "conflict", conflict: true });
      render(ExternalEditList, { connId: "c1" });
      await flush();

      expect(ipc.argsOf("external_edit_preview")).toEqual([{ editId: "a1" }]);
      const dialog = screen.getByRole("dialog");
      expect(dialog.textContent).toContain("The server file changed. Your local draft is still available.");
      expect(screen.getByRole("region", { name: "Server version" }).textContent).toContain("port=9");
      expect(screen.getByRole("region", { name: "Local draft" }).textContent).toContain("port=2");
      // The server copy differs from the baseline: saving stays disabled, as in any review conflict
      expect((screen.getByRole("button", { name: "Save to server" }) as HTMLButtonElement).disabled).toBe(true);
      expect(externalEdits[0].conflict).toBeUndefined();
      expect(screen.getByText("Changed on the server, not uploaded")).toBeTruthy();

      // Closed by the user: it does not open again by itself
      await fireEvent.click(screen.getByRole("button", { name: "Close" }));
      await flush();
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(ipc.argsOf("external_edit_preview")).toHaveLength(1);
      expect(screen.getByRole("button", { name: "Review changes" })).toBeTruthy();
    });

    it("in a hidden tab the review waits for the tab", async () => {
      const ipc = mockApi({ external_edit_preview: preview });
      add({ editId: "a1", name: "app.conf", review: true, status: "conflict", conflict: true });
      const target = document.body.appendChild(document.createElement("div"));
      target.setAttribute("inert", "");
      render(ExternalEditList, { target, props: { connId: "c1" } });
      await flush();
      expect(ipc.called("external_edit_preview")).toBe(false);
      target.removeAttribute("inert");
      const before = app.activeId;
      app.activeId = "t1";
      await flush();
      expect(ipc.called("external_edit_preview")).toBe(true);
      app.activeId = before;
    });

    it("another connection's list does not open it", async () => {
      const ipc = mockApi({ external_edit_preview: preview });
      add({ editId: "a1", name: "app.conf", review: true, status: "conflict", conflict: true });
      render(ExternalEditList, { connId: "c2" });
      await flush();
      expect(ipc.called("external_edit_preview")).toBe(false);
      expect(externalEdits[0].conflict).toBe(true);
    });
  });

  describe("blocked auto upload (binary or large file changed on the server)", () => {
    const overwriteBtn = () => screen.getByRole("button", { name: "Overwrite the server copy of data.bin" });

    it("shows the status with Overwrite server and Stop editing instead of Stop", () => {
      add({ editId: "b1", name: "data.bin", status: "blocked" });
      render(ExternalEditList, { connId: "c1" });
      const row = screen.getByText("data.bin").closest("li")!;
      expect(row.textContent?.replace(/\s+/g, " ").trim()).toBe("data.bin Changed on the server, uploads stopped Overwrite server Stop editing");
      expect(screen.getByText("Changed on the server, uploads stopped").className).toContain("text-danger");
      expect(screen.queryByRole("button", { name: "Review changes" })).toBeNull();
      expectAccessibleNames(document.body);
    });

    it("Overwrite server asks first; Cancel uploads nothing", async () => {
      const ipc = mockApi({ external_edit_overwrite: () => null });
      add({ editId: "b1", name: "data.bin", status: "blocked" });
      render(ExternalEditList, { connId: "c1" });
      await fireEvent.click(overwriteBtn());
      const dlg = screen.getByRole("dialog", { name: "Overwrite server" });
      expect(dlg.textContent).toContain("Replace it with your local copy?");
      expect(dlg.textContent).toContain("/srv/data.bin");
      await fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      await flush();
      expect(ipc.called("external_edit_overwrite")).toBe(false);
    });

    it("confirmed: external_edit_overwrite is called once", async () => {
      const ipc = mockApi({ external_edit_overwrite: () => null });
      add({ editId: "b1", name: "data.bin", status: "blocked" });
      render(ExternalEditList, { connId: "c1" });
      await fireEvent.click(overwriteBtn());
      const dlg = screen.getByRole("dialog", { name: "Overwrite server" });
      const confirm = [...dlg.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Overwrite server")!;
      await fireEvent.click(confirm);
      await flush();
      expect(ipc.argsOf("external_edit_overwrite")).toEqual([{ editId: "b1" }]);
    });

    it("a failed overwrite is reported", async () => {
      mockApi({
        external_edit_overwrite: () => {
          throw "err.ssh.closed";
        },
      });
      add({ editId: "b1", name: "data.bin", status: "blocked" });
      render(ExternalEditList, { connId: "c1" });
      await fireEvent.click(overwriteBtn());
      const dlg = screen.getByRole("dialog", { name: "Overwrite server" });
      await fireEvent.click([...dlg.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Overwrite server")!);
      await flush();
      expect(toasts.at(-1)?.kind).toBe("error");
      expect(toasts.at(-1)?.message).toMatch(/^Couldn't overwrite: /);
    });

    it.each(["blocked", "error", "uploading"] as const)("%s: Stop asks first, the local copy holds a save the server does not have", async (status) => {
      const ipc = mockApi({ external_edit_stop: () => null });
      add({ editId: "b1", name: "data.bin", status });
      render(ExternalEditList, { connId: "c1" });
      await fireEvent.click(screen.getByRole("button", { name: "Stop watching data.bin" }));
      await flush();
      expect(ipc.called("external_edit_stop")).toBe(false);
      const dlg = screen.getByRole("dialog", { name: "Discard draft" });
      await fireEvent.click([...dlg.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Discard draft")!);
      await flush();
      expect(ipc.argsOf("external_edit_stop")).toEqual([{ editId: "b1" }]);
      expect(externalEdits).toEqual([]);
    });
  });
});
