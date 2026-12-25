import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { KnownHost } from "../../lib/api";
import { toasts } from "../../lib/toast.svelte";
import { clearMocks, expectAccessibleNames, flush, mockApi } from "../test-utils";
import KnownHostsDialog from "./KnownHostsDialog.svelte";

const HOSTS: KnownHost[] = [
  { host: "web.example.com", algorithm: "ssh-ed25519", fingerprint: "SHA256:aaaa1111" },
  { host: "[db.example.com]:2222", algorithm: "ecdsa-sha2-nistp256", fingerprint: "SHA256:bbbb2222" },
  { host: "192.0.2.5", algorithm: "rsa-sha2-512", fingerprint: "SHA256:cccc3333" },
];

const writeText = vi.fn<(s: string) => Promise<void>>();
// A closed dialog is not in the accessibility tree; select it directly to check it is closed
const mainDialog = () =>
  document.querySelector(`dialog[aria-label="Trusted host keys"]`) as HTMLDialogElement;
const rows = () => within(mainDialog()).queryAllByRole("row").slice(1); // excluding the header row
const hostsInTable = () => rows().map((r) => within(r).getAllByRole("cell")[0].textContent);
const lastToast = () => toasts.at(-1);

beforeEach(() => {
  clearMocks();
  toasts.length = 0;
  writeText.mockReset().mockResolvedValue();
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
});

afterEach(() => {
  Reflect.deleteProperty(navigator, "clipboard");
});

async function search(q: string): Promise<void> {
  await fireEvent.input(screen.getByRole("searchbox", { name: "Search host keys" }), { target: { value: q } });
}

describe("KnownHostsDialog", () => {
  it("closing it (a vault lock does) also closes the removal question and drops the list", async () => {
    mockApi({ known_hosts_list: () => HOSTS });
    const { rerender } = render(KnownHostsDialog, { open: true });
    await flush();
    await fireEvent.click(within(rows()[0]).getAllByRole("button").at(-1)!);
    await tick();
    expect(document.querySelectorAll("dialog[open]")).toHaveLength(2);
    await rerender({ open: false });
    await flush();
    expect(document.querySelectorAll("dialog[open]")).toHaveLength(0);
    expect(document.body.textContent).not.toContain("web.example.com");
  });

  it("does not request the list while closed", async () => {
    const ipc = mockApi({ known_hosts_list: () => HOSTS });
    render(KnownHostsDialog, { open: false });
    await flush();
    expect(ipc.called("known_hosts_list")).toBe(false);
  });

  it("lists host, algorithm and fingerprint when opened", async () => {
    const ipc = mockApi({ known_hosts_list: () => HOSTS });
    render(KnownHostsDialog, { open: true });
    await flush();
    expect(ipc.argsOf("known_hosts_list")).toHaveLength(1);
    expect(hostsInTable()).toEqual(HOSTS.map((h) => h.host));
    const cells = within(rows()[1]).getAllByRole("cell").map((c) => c.textContent?.trim());
    expect(cells.slice(0, 3)).toEqual(["[db.example.com]:2222", "ecdsa-sha2-nistp256", "SHA256:bbbb2222"]);
  });

  it("shows a status message while loading", async () => {
    let resolve!: (h: KnownHost[]) => void;
    mockApi({ known_hosts_list: () => new Promise<KnownHost[]>((r) => (resolve = r)) });
    render(KnownHostsDialog, { open: true });
    await flush();
    expect(within(mainDialog()).getByRole("status").textContent).toContain("Loading…");
    resolve(HOSTS);
    await flush();
    expect(within(mainDialog()).queryByRole("status")).toBeNull();
    expect(rows()).toHaveLength(3);
  });

  it("empty state text when there are no entries", async () => {
    mockApi({ known_hosts_list: () => [] });
    render(KnownHostsDialog, { open: true });
    await flush();
    expect(screen.getByText(/No trusted host keys yet/)).toBeTruthy();
    expect(within(mainDialog()).queryByRole("table")).toBeNull();
  });

  it("shows an error toast and a Try again button when the list fails to load", async () => {
    let fail = true;
    const ipc = mockApi({
      known_hosts_list: () => (fail ? Promise.reject("Vault is locked") : HOSTS),
    });
    render(KnownHostsDialog, { open: true });
    await flush();
    expect(lastToast()).toMatchObject({ kind: "error", message: "Could not load host keys: Vault is locked" });
    expect(within(mainDialog()).queryByRole("table")).toBeNull();
    const alert = within(mainDialog()).getByRole("alert");
    expect(alert.textContent).toContain("Could not load host keys: Vault is locked");
    expect(screen.queryByText(/No trusted host keys yet/)).toBeNull();
    fail = false;
    await fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    await flush();
    expect(ipc.argsOf("known_hosts_list")).toHaveLength(2);
    expect(rows()).toHaveLength(3);
  });

  it("host count badge shows the total and filtered counts", async () => {
    mockApi({ known_hosts_list: () => HOSTS });
    render(KnownHostsDialog, { open: true });
    await flush();
    expect(screen.getByTestId("kh-count").textContent?.trim()).toBe("3");
    await search("web");
    expect(screen.getByTestId("kh-count").textContent?.trim()).toBe("1 / 3");
    await search("");
    expect(screen.getByTestId("kh-count").textContent?.trim()).toBe("3");
  });

  it("search filters host, algorithm and fingerprint case-insensitively", async () => {
    mockApi({ known_hosts_list: () => HOSTS });
    render(KnownHostsDialog, { open: true });
    await flush();
    await search("  DB.EXAMPLE ");
    expect(hostsInTable()).toEqual(["[db.example.com]:2222"]);
    await search("rsa");
    expect(hostsInTable()).toEqual(["192.0.2.5"]);
    await search("cccc");
    expect(hostsInTable()).toEqual(["192.0.2.5"]);
    await search("no-such-thing");
    expect(screen.getByText("No entries match your search.")).toBeTruthy();
    await search("");
    expect(rows()).toHaveLength(3);
  });

  it("closing clears the search", async () => {
    mockApi({ known_hosts_list: () => HOSTS });
    const { rerender } = render(KnownHostsDialog, { open: true });
    await flush();
    await search("web");
    // The header × and the footer "Close" share a name; click the footer one
    await fireEvent.click(within(mainDialog()).getAllByRole("button", { name: "Close" })[1]);
    await tick();
    expect(mainDialog().open).toBe(false);
    await rerender({ open: true });
    await flush();
    expect((screen.getByRole("searchbox") as HTMLInputElement).value).toBe("");
    expect(rows()).toHaveLength(3);
  });

  it("fingerprint is copied to the clipboard and announced", async () => {
    mockApi({ known_hosts_list: () => HOSTS });
    render(KnownHostsDialog, { open: true });
    await flush();
    await fireEvent.click(screen.getByRole("button", { name: "Copy fingerprint of web.example.com" }));
    await flush();
    expect(writeText).toHaveBeenCalledExactlyOnceWith("SHA256:aaaa1111");
    expect(lastToast()).toMatchObject({ kind: "success", message: "Fingerprint copied" });
  });

  it("reports an error when copying fails", async () => {
    writeText.mockRejectedValue(new Error("permission denied"));
    mockApi({ known_hosts_list: () => HOSTS });
    render(KnownHostsDialog, { open: true });
    await flush();
    await fireEvent.click(screen.getByRole("button", { name: "Copy fingerprint of 192.0.2.5" }));
    await flush();
    expect(lastToast()).toMatchObject({ kind: "error", message: "Could not copy to the clipboard" });
  });

  it("removal asks for confirmation; Cancel deletes nothing", async () => {
    const ipc = mockApi({ known_hosts_list: () => HOSTS });
    render(KnownHostsDialog, { open: true });
    await flush();
    await fireEvent.click(screen.getByRole("button", { name: "Remove key for [db.example.com]:2222" }));
    await tick();
    const confirm = screen.getByRole("dialog", { name: "Remove key" }) as HTMLDialogElement;
    expect(confirm.open).toBe(true);
    expect(confirm.textContent).toContain("[db.example.com]:2222");
    expect(confirm.textContent).toContain("ecdsa-sha2-nistp256");
    expect(confirm.textContent).toContain("SHA256:bbbb2222");
    expect(ipc.called("known_hosts_remove")).toBe(false);
    await fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    await tick();
    expect(confirm.open).toBe(false);
    expect(ipc.called("known_hosts_remove")).toBe(false);
    expect(mainDialog().open).toBe(true);
  });

  it("on confirm removes with the right host/fingerprint, announces it and reloads the list", async () => {
    let list = HOSTS;
    const ipc = mockApi({
      known_hosts_list: () => list,
      known_hosts_remove: ({ host }) => {
        list = list.filter((h) => h.host !== host);
      },
    });
    render(KnownHostsDialog, { open: true });
    await flush();
    await fireEvent.click(screen.getByRole("button", { name: "Remove key for web.example.com" }));
    await tick();
    const confirm = screen.getByRole("dialog", { name: "Remove key" }) as HTMLDialogElement;
    await fireEvent.click(within(confirm).getByRole("button", { name: "Remove" }));
    await flush();
    expect(ipc.argsOf("known_hosts_remove")).toEqual([{ host: "web.example.com", fingerprint: "SHA256:aaaa1111" }]);
    expect(lastToast()).toMatchObject({ kind: "success", message: "Key for web.example.com removed" });
    expect(confirm.open).toBe(false);
    expect(ipc.argsOf("known_hosts_list")).toHaveLength(2);
    expect(hostsInTable()).toEqual(["[db.example.com]:2222", "192.0.2.5"]);
  });

  it("a removal that ends after another host was asked about names its own host and leaves that question open", async () => {
    let done!: () => void;
    mockApi({ known_hosts_list: () => HOSTS, known_hosts_remove: () => new Promise<void>((r) => (done = r)) });
    render(KnownHostsDialog, { open: true });
    await flush();
    await fireEvent.click(screen.getByRole("button", { name: "Remove key for web.example.com" }));
    const confirm = screen.getByRole("dialog", { name: "Remove key" }) as HTMLDialogElement;
    await fireEvent.click(within(confirm).getByRole("button", { name: "Remove" }));
    await fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    await fireEvent.click(screen.getByRole("button", { name: "Remove key for 192.0.2.5" }));
    done();
    await flush();
    expect(lastToast()?.message).toContain("web.example.com");
    expect(confirm.open).toBe(true);
    expect(confirm.textContent).toContain("192.0.2.5");
  });

  it("if removal fails the confirmation stays open and the error is reported", async () => {
    mockApi({ known_hosts_list: () => HOSTS, known_hosts_remove: () => Promise.reject("could not write known_hosts") });
    render(KnownHostsDialog, { open: true });
    await flush();
    await fireEvent.click(screen.getByRole("button", { name: "Remove key for 192.0.2.5" }));
    await tick();
    const confirm = screen.getByRole("dialog", { name: "Remove key" }) as HTMLDialogElement;
    await fireEvent.click(within(confirm).getByRole("button", { name: "Remove" }));
    await flush();
    expect(lastToast()).toMatchObject({ kind: "error", message: "could not write known_hosts" });
    expect(confirm.open).toBe(true);
    expect((within(confirm).getByRole("button", { name: "Remove" }) as HTMLButtonElement).disabled).toBe(false);
    expect(rows()).toHaveLength(3);
  });

  it("accessible names", async () => {
    mockApi({ known_hosts_list: () => HOSTS });
    render(KnownHostsDialog, { open: true });
    await flush();
    expectAccessibleNames(document.body);
  });
});
