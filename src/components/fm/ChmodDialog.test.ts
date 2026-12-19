import { fireEvent, render, screen } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FileEntry } from "../../lib/api";
import { toasts } from "../../lib/toast.svelte";
import { clearMocks, expectAccessibleNames, flush, mockApi } from "../test-utils";
import ChmodDialog from "./ChmodDialog.svelte";

const entry = (name: string, perms: number | null): FileEntry => ({
  name,
  path: `/srv/${name}`,
  kind: "file",
  size: 1,
  mtime: null,
  perms,
});

const octal = () => screen.getByLabelText("Octal") as HTMLInputElement;
const box = (name: string) => screen.getByRole("checkbox", { name }) as HTMLInputElement;
const applyBtn = () => screen.getByRole("button", { name: "Apply" }) as HTMLButtonElement;
const checkedBoxes = () =>
  (screen.getAllByRole("checkbox") as HTMLInputElement[]).filter((c) => c.checked).map((c) => c.getAttribute("aria-label"));

function setup(entries: FileEntry[], handlers = {}) {
  const ipc = mockApi(handlers);
  const ondone = vi.fn();
  const r = render(ChmodDialog, { open: true, connId: "c1", entries, ondone });
  return { ...r, ipc, ondone };
}

afterEach(() => {
  clearMocks();
  toasts.splice(0);
});

describe("ChmodDialog", () => {
  it("opens with the first item's permissions: the octal value and checkboxes match", () => {
    setup([entry("a.sh", 0o755)]);
    expect(screen.getByRole("dialog", { name: "Permissions" })).toBeTruthy();
    expect(screen.getByText("/srv/a.sh")).toBeTruthy();
    expect(octal().value).toBe("755");
    expect(checkedBoxes()).toEqual([
      "Owner: Read",
      "Owner: Write",
      "Owner: Execute",
      "Group: Read",
      "Group: Execute",
      "Others: Read",
      "Others: Execute",
    ]);
    expectAccessibleNames(document.body);
  });

  it("assumes 644 when permissions are unknown", () => {
    setup([entry("a", null)]);
    expect(octal().value).toBe("644");
  });

  it("changing a checkbox updates the octal value", async () => {
    setup([entry("a", 0o755)]);
    await fireEvent.click(box("Others: Execute"));
    expect(octal().value).toBe("754");
    await fireEvent.click(box("Group: Write"));
    expect(octal().value).toBe("774");
  });

  it("changing the octal value updates the checkboxes", async () => {
    setup([entry("a", 0o755)]);
    await fireEvent.input(octal(), { target: { value: "640" } });
    expect(checkedBoxes()).toEqual(["Owner: Read", "Owner: Write", "Group: Read"]);
  });

  it("keeps setuid/setgid/sticky bits as 4 digits", async () => {
    setup([entry("a", 0o4755)]);
    expect(octal().value).toBe("4755");
    await fireEvent.click(box("Others: Read"));
    expect(octal().value).toBe("4751");
  });

  it("a multi-selection keeps the first item's setuid/setgid/sticky bits on Apply", async () => {
    const { ipc } = setup([entry("a", 0o4755), entry("b", 0o4755)], { sftp_chmod: () => {} });
    expect(octal().value).toBe("4755");
    await fireEvent.click(applyBtn());
    await flush();
    expect(ipc.argsOf("sftp_chmod")).toEqual([
      { connId: "c1", path: "/srv/a", mode: 0o4755 },
      { connId: "c1", path: "/srv/b", mode: 0o4755 },
    ]);
  });

  it("a multi-selection keeps each item's own special bits when they were not changed", async () => {
    const { ipc } = setup([entry("a", 0o4755), entry("b", 0o644)], { sftp_chmod: () => {} });
    await fireEvent.click(applyBtn());
    await flush();
    expect(ipc.argsOf("sftp_chmod").map((a) => a.mode)).toEqual([0o4755, 0o755]);
  });

  it.each([
    ["5755", 0o5755],
    ["755", 0o755],
  ])("changing special bits explicitly (octal %s) applies the mode to every item", async (value, expected) => {
    const { ipc } = setup([entry("a", 0o4755), entry("b", 0o644)], { sftp_chmod: () => {} });
    await fireEvent.input(octal(), { target: { value } });
    await fireEvent.click(applyBtn());
    await flush();
    expect(ipc.argsOf("sftp_chmod").map((a) => a.mode)).toEqual([expected, expected]);
  });

  it.each(["89", "75", "77777", "abc", ""])("invalid octal (%j): shows an error, Apply disabled, checkboxes unchanged", async (v) => {
    const { ipc } = setup([entry("a", 0o755)]);
    await fireEvent.input(octal(), { target: { value: v } });
    expect(screen.getByRole("alert").textContent).toContain("Enter a 3- or 4-digit octal value");
    expect(octal().getAttribute("aria-invalid")).toBe("true");
    expect(applyBtn().disabled).toBe(true);
    expect(box("Owner: Execute").checked).toBe(true);
    await fireEvent.submit(document.getElementById("chmod-form")!);
    await flush();
    expect(ipc.called("sftp_chmod")).toBe(false);
  });

  it("Apply calls sftp_chmod with the numeric mode for each item, closes and calls ondone", async () => {
    const { ipc, ondone } = setup([entry("a", 0o755), entry("b", 0o600)]);
    expect(screen.getByText("2 items")).toBeTruthy();
    await fireEvent.input(octal(), { target: { value: "0640" } });
    await fireEvent.click(applyBtn());
    await flush();
    expect(ipc.argsOf("sftp_chmod")).toEqual([
      { connId: "c1", path: "/srv/a", mode: 0o640 },
      { connId: "c1", path: "/srv/b", mode: 0o640 },
    ]);
    expect(ondone).toHaveBeenCalledTimes(1);
    expect((document.querySelector("dialog") as HTMLDialogElement).open).toBe(false);
    expect(toasts.map((t) => [t.kind, t.message])).toEqual([["success", "Permissions updated for 2 items"]]);
  });

  it("a single item gets no success toast", async () => {
    setup([entry("a", 0o755)], { sftp_chmod: () => {} });
    await fireEvent.click(applyBtn());
    await flush();
    expect(toasts).toEqual([]);
  });

  it("if one item fails, the others are still applied and the error is reported", async () => {
    const { ipc, ondone } = setup([entry("a", 0o755), entry("b", 0o600)], {
      sftp_chmod: ({ path }: Record<string, unknown>) => {
        if (path === "/srv/a") throw "permission denied";
      },
    });
    await fireEvent.click(applyBtn());
    await flush();
    expect(ipc.argsOf("sftp_chmod").map((a) => a.path)).toEqual(["/srv/a", "/srv/b"]);
    expect(toasts.map((t) => t.message)).toEqual(["a: permission denied"]);
    expect(ondone).toHaveBeenCalledTimes(1);
  });

  it("several failures share one toast that counts them", async () => {
    setup([entry("a", 0o755), entry("b", 0o600), entry("c", 0o644)], {
      sftp_chmod: ({ path }: Record<string, unknown>) => {
        if (path !== "/srv/b") throw "permission denied";
      },
    });
    await fireEvent.click(applyBtn());
    await flush();
    expect(toasts.map((t) => t.message)).toEqual(["2 of 3 items failed: a: permission denied"]);
  });

  it("Cancel closes without a call", async () => {
    const { ipc, ondone } = setup([entry("a", 0o755)]);
    await fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await tick();
    expect((document.querySelector("dialog") as HTMLDialogElement).open).toBe(false);
    expect(ipc.called("sftp_chmod")).toBe(false);
    expect(ondone).not.toHaveBeenCalled();
  });

  it("Apply closes the modal right away and calls ondone when sftp_chmod finishes in the background", async () => {
    let finish!: () => void;
    const { ondone } = setup([entry("a", 0o755)], {
      sftp_chmod: () => new Promise<void>((r) => { finish = r; }),
    });
    await fireEvent.click(applyBtn());
    await flush();
    expect((document.querySelector("dialog") as HTMLDialogElement).open).toBe(false);
    expect(ondone).not.toHaveBeenCalled();
    finish();
    await flush();
    expect(ondone).toHaveBeenCalledTimes(1);
  });

  it("FTP: calls ftp_chmod, no recursive option; a clear error if unsupported", async () => {
    const ipc = mockApi({ ftp_chmod: () => Promise.reject("err.ftp.chmodUnsupported") });
    const dir: FileEntry = { ...entry("d", 0o755), kind: "dir" };
    render(ChmodDialog, { open: true, connId: "f1", ftp: true, entries: [dir], ondone: vi.fn() });
    expect(screen.queryByText(/recursively/)).toBeNull();
    await fireEvent.click(applyBtn());
    await flush();
    expect(ipc.argsOf("ftp_chmod")).toEqual([{ connId: "f1", path: "/srv/d", mode: 0o755 }]);
    expect(ipc.called("sftp_chmod")).toBe(false);
    expect(toasts.at(-1)?.message).toMatch(/^d: .*SITE CHMOD/);
  });
});

describe("ChmodDialog: owner and group", () => {
  const owned = (name: string, uid: number, gid: number): FileEntry => ({ ...entry(name, 0o644), uid, gid });
  const uidBox = () => screen.getByRole("textbox", { name: "Owner ID (uid)" }) as HTMLInputElement;
  const gidBox = () => screen.getByRole("textbox", { name: "Group ID (gid)" }) as HTMLInputElement;

  it("prefills shared ids; only a changed id is sent to sftp_chown", async () => {
    const { ipc } = setup([owned("a", 1000, 100), owned("b", 1001, 100)], { sftp_chmod: () => {}, sftp_chown: () => {} });
    expect(uidBox().value).toBe("");
    expect(gidBox().value).toBe("100");
    await fireEvent.input(gidBox(), { target: { value: "33" } });
    await fireEvent.click(applyBtn());
    await flush();
    expect(ipc.argsOf("sftp_chown")).toEqual([
      { connId: "c1", path: "/srv/a", uid: null, gid: 33, recursive: false },
      { connId: "c1", path: "/srv/b", uid: null, gid: 33, recursive: false },
    ]);
  });

  it("a uid-only change sends null for the group: the backend keeps each file's own gid", async () => {
    // Contract of sftp_chown: null means "unchanged"; the backend fills it per file from stat (never 0 = root).
    const { ipc } = setup([owned("a", 1000, 100), owned("b", 1001, 101)], { sftp_chmod: () => {}, sftp_chown: () => {} });
    expect(gidBox().value).toBe("");
    await fireEvent.input(uidBox(), { target: { value: "33" } });
    await fireEvent.click(applyBtn());
    await flush();
    expect(ipc.argsOf("sftp_chown")).toEqual([
      { connId: "c1", path: "/srv/a", uid: 33, gid: null, recursive: false },
      { connId: "c1", path: "/srv/b", uid: 33, gid: null, recursive: false },
    ]);
  });

  it("unchanged ids call no chown; an invalid id blocks Apply", async () => {
    const { ipc } = setup([owned("a", 1000, 100)], { sftp_chmod: () => {} });
    await fireEvent.input(gidBox(), { target: { value: "-1" } });
    expect(applyBtn().disabled).toBe(true);
    expect(screen.getByRole("alert").textContent).toBe("Enter a number from 0 to 4294967294, or leave it empty.");
    await fireEvent.input(gidBox(), { target: { value: "100" } });
    await fireEvent.click(applyBtn());
    await flush();
    expect(ipc.called("sftp_chmod")).toBe(true);
    expect(ipc.called("sftp_chown")).toBe(false);
  });

  it("FTP shows the owner fields disabled", () => {
    const ipc = mockApi();
    render(ChmodDialog, { open: true, connId: "c1", ftp: true, entries: [entry("a", 0o644)], ondone: vi.fn() });
    expect(uidBox().disabled).toBe(true);
    expect(screen.getByText("FTP can't change the owner or group.")).toBeTruthy();
    expect(ipc.calls).toEqual([]);
  });
});
