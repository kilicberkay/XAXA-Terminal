import { cleanup, fireEvent, render, screen, within } from "@testing-library/svelte";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Profile, SshConfigHost } from "../lib/api";
import { app } from "../lib/app.svelte";
import { toasts } from "../lib/toast.svelte";
import SshConfigImport from "./SshConfigImport.svelte";
import { clearMocks, expectAccessibleNames, flush, mockApi, type Handler } from "./test-utils";

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));

const hosts: SshConfigHost[] = [
  { alias: "web", host: "web.example.com", port: 22, username: "deploy", keyPath: "~/.ssh/id_ed25519", proxyJump: null, tunnels: [], skipped: [] },
  { alias: "db", host: "192.0.2.5", port: 2222, username: null, keyPath: null, proxyJump: null, tunnels: [], skipped: [] },
  { alias: "old", host: "OLD.example.com", port: 22, username: "root", keyPath: null, proxyJump: null, tunnels: [], skipped: [] },
];
const existing: Profile = {
  id: "p1",
  name: "Old",
  group: null,
  host: "old.example.com",
  port: 22,
  username: "root",
  auth: "agent",
  keyPath: null,
  jumpProfileId: null,
  hasSecret: false,
};

const dialog = () => document.querySelector('dialog[aria-label="Import ~/.ssh/config"]') as HTMLDialogElement;
const box = (alias: string) => screen.getByRole("checkbox", { name: `Import ${alias}` }) as HTMLInputElement;
const importBtn = () => within(dialog()).getByRole("button", { name: /^Import\b/ }) as HTMLButtonElement;
const rowOf = (alias: string) => box(alias).closest("tr") as HTMLElement;
const toastList = () => toasts.map((t) => [t.kind, t.message]);

type Item = { profile: Profile; secret?: string; jumpItem?: number };
/** Sessions sent to the vault, in order */
const imported = (m: ReturnType<typeof mockApi>): Item[] => m.argsOf("profiles_import").flatMap((a) => a.items as Item[]);

async function setup(handlers: Record<string, Handler> = {}) {
  const onImported = vi.fn();
  const m = mockApi({
    ssh_config_hosts: () => hosts,
    profiles_list: () => [existing],
    profiles_import: (a) => (a.items as Item[]).map((x) => ({ Ok: `id-${x.profile.name}` })),
    ...handlers,
  });
  const r = render(SshConfigImport, { open: true, onImported });
  await flush();
  return { m, onImported, ...r };
}

describe("SshConfigImport", () => {
  beforeEach(() => {
    app.profiles = [];
    app.vault = "unlocked";
    toasts.length = 0;
    vi.mocked(openDialog).mockReset();
  });
  afterEach(() => {
    clearMocks();
    vi.restoreAllMocks();
  });

  it("loads nothing while closed", async () => {
    const m = mockApi({ ssh_config_hosts: () => hosts, profiles_list: () => [] });
    render(SshConfigImport, { open: false, onImported: vi.fn() });
    await flush();
    expect(m.calls).toEqual([]);
  });

  it("shows a loading text while loading", async () => {
    let resolve!: (h: SshConfigHost[]) => void;
    mockApi({ ssh_config_hosts: () => new Promise((r) => (resolve = r)), profiles_list: () => [] });
    render(SshConfigImport, { open: true, onImported: vi.fn() });
    await flush();
    expect(within(dialog()).getByText("Loading…")).toBeTruthy();
    expect(importBtn().disabled).toBe(true);
    resolve(hosts);
    await flush();
    expect(within(dialog()).queryByText("Loading…")).toBeNull();
  });

  it("lists Host entries; existing profiles are marked and not selected", async () => {
    const { m } = await setup();
    expect(m.called("ssh_config_hosts")).toBe(true);
    expect(m.called("profiles_list")).toBe(true);

    expect(rowOf("web").textContent).toContain("deploy@web.example.com:22");
    expect(rowOf("web").textContent).toContain("~/.ssh/id_ed25519");
    expect(box("web").checked).toBe(true);

    expect(rowOf("db").textContent).toContain("@192.0.2.5:2222");
    expect(rowOf("db").textContent).toContain("agent");
    expect(screen.getByRole("textbox", { name: "db username" })).toBeTruthy();
    expect(box("db").checked).toBe(true);

    // Host names are compared case-insensitively
    expect(within(rowOf("old")).getByText("Already exists")).toBeTruthy();
    expect(box("old").checked).toBe(false);
    expect(within(rowOf("web")).queryByText("Already exists")).toBeNull();

    expect(importBtn().textContent?.trim()).toBe("Import 2 sessions");
  });

  it("the button reflects the selection count; disabled when nothing is selected", async () => {
    await setup();
    await fireEvent.click(box("old"));
    expect(importBtn().textContent?.trim()).toBe("Import 3 sessions");
    await fireEvent.click(box("old"));
    await fireEvent.click(box("web"));
    await fireEvent.click(box("db"));
    expect(importBtn().textContent?.trim()).toBe("Import");
    expect(importBtn().disabled).toBe(true);
  });

  it("imports the selection with the right profile data; closes on success", async () => {
    const { m, onImported } = await setup();
    await fireEvent.input(screen.getByLabelText("Group"), { target: { value: "  Servers " } });
    await fireEvent.input(screen.getByRole("textbox", { name: "db username" }), { target: { value: " admin " } });
    await fireEvent.click(importBtn());
    await flush();

    expect(imported(m)).toEqual([
      {
        profile: {
          id: "",
          name: "web",
          group: "Servers",
          protocol: "ssh",
          host: "web.example.com",
          port: 22,
          username: "deploy",
          auth: "key",
          keyPath: "~/.ssh/id_ed25519",
          jumpProfileId: null,
          startupCommand: null,
        },
      },
      {
        profile: {
          id: "",
          name: "db",
          group: "Servers",
          protocol: "ssh",
          host: "192.0.2.5",
          port: 2222,
          username: "admin",
          auth: "agent",
          keyPath: null,
          jumpProfileId: null,
          startupCommand: null,
        },
      },
    ]);
    expect(toastList()).toEqual([["success", "2 sessions imported"]]);
    expect(onImported).toHaveBeenCalledTimes(1);
    expect(dialog().open).toBe(false);
  });

  it("the default group is 'ssh config'; an empty group is sent as null", async () => {
    const { m } = await setup();
    expect((screen.getByLabelText("Group") as HTMLInputElement).value).toBe("ssh config");
    await fireEvent.click(box("db"));
    await fireEvent.input(screen.getByLabelText("Group"), { target: { value: "   " } });
    await fireEvent.click(importBtn());
    await flush();
    expect(imported(m).map((a) => a.profile.group)).toEqual([null]);
  });

  it("saves nothing and shows an error when a selected entry has no username", async () => {
    const { m, onImported } = await setup();
    await fireEvent.click(importBtn());
    await flush();
    expect(m.called("profiles_import")).toBe(false);
    const user = screen.getByRole("textbox", { name: "db username" });
    expect(within(rowOf("db")).getByText("Username is required")).toBeTruthy();
    expect(user.getAttribute("aria-invalid")).toBe("true");
    expect(document.getElementById(user.getAttribute("aria-describedby")!)?.textContent).toBe("Username is required");
    // The row shows the error; a toast would cover the dialog's buttons
    expect(toastList()).toEqual([]);
    expect(document.activeElement).toBe(user);
    expect(onImported).not.toHaveBeenCalled();
    expect(dialog().open).toBe(true);

    // Once deselected, the others can be imported
    await fireEvent.click(box("db"));
    await fireEvent.click(importBtn());
    await flush();
    expect(imported(m).map((a) => a.profile.name)).toEqual(["web"]);
  });

  it("clears the filter and shows the error when a filtered-out row has no username", async () => {
    const { m } = await setup();
    const search = screen.getByRole("searchbox", { name: "Filter hosts" }) as HTMLInputElement;
    await fireEvent.input(search, { target: { value: "web" } });
    await fireEvent.click(importBtn());
    await flush();
    expect(m.called("profiles_import")).toBe(false);
    expect(search.value).toBe("");
    expect(within(rowOf("db")).getByText("Username is required")).toBeTruthy();
  });

  it("source tabs switch with arrow keys; only the selected tab is in the tab order", async () => {
    await setup();
    const tabs = within(dialog()).getAllByRole("tab");
    expect(tabs.map((x) => x.tabIndex)).toEqual([0, -1, -1, -1, -1]);
    tabs[0].focus();
    await fireEvent.keyDown(tabs[0], { key: "ArrowRight" });
    await flush();
    expect(tabs[1].getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tabs[1]);
    await fireEvent.keyDown(tabs[1], { key: "End" });
    await flush();
    expect(document.activeElement).toBe(tabs.at(-1));
    await fireEvent.keyDown(tabs.at(-1)!, { key: "Home" });
    await flush();
    expect(document.activeElement).toBe(tabs[0]);
    // Down (or Enter) goes on to the content
    await fireEvent.keyDown(tabs[0], { key: "ArrowDown" });
    const next = document.activeElement!;
    expect(next.closest("[role=tablist]")).toBeNull();
    expect(dialog().contains(next)).toBe(true);
    expect(tabs[0].compareDocumentPosition(next)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it("partial failure: successful ones are not resent; the error shows in the row and a toast", async () => {
    let failDb = true;
    const { m, onImported } = await setup({
      profiles_import: (a) => (a.items as Item[]).map((x) => (x.profile.name === "db" && failDb ? { Err: "Bad host" } : { Ok: "new" })),
    });
    await fireEvent.input(screen.getByRole("textbox", { name: "db username" }), { target: { value: "admin" } });
    await fireEvent.click(importBtn());
    await flush();

    expect(imported(m)).toHaveLength(2);
    expect(toastList()).toEqual([["error", "1 session imported, 1 failed"]]);
    expect(onImported).toHaveBeenCalledTimes(1);
    expect(dialog().open).toBe(true);
    expect(within(rowOf("db")).getByText("Bad host")).toBeTruthy();
    expect(box("web").checked).toBe(false);
    expect(within(rowOf("web")).getByText("Already exists")).toBeTruthy();
    expect(box("db").checked).toBe(true);

    failDb = false;
    await fireEvent.click(importBtn());
    await flush();
    expect(imported(m).map((a) => a.profile.name)).toEqual(["web", "db", "db"]);
    expect(toastList().at(-1)).toEqual(["success", "1 session imported"]);
    expect(onImported).toHaveBeenCalledTimes(2);
    expect(dialog().open).toBe(false);
  });

  it("a row that failed behind the filter is shown", async () => {
    await setup({ profiles_import: (a) => (a.items as Item[]).map((x) => (x.profile.name === "db" ? { Err: "Bad host" } : { Ok: "new" })) });
    await fireEvent.input(screen.getByRole("textbox", { name: "db username" }), { target: { value: "admin" } });
    await fireEvent.input(screen.getByRole("searchbox"), { target: { value: "web" } });
    expect(screen.queryByRole("checkbox", { name: "Import db" })).toBeNull();
    await fireEvent.click(importBtn());
    await flush();
    expect(within(rowOf("db")).getByText("Bad host")).toBeTruthy();
  });

  it("does not call onImported when all fail", async () => {
    const { onImported } = await setup({
      profiles_import: () => {
        throw "error";
      },
    });
    await fireEvent.click(box("db"));
    await fireEvent.click(importBtn());
    await flush();
    expect(toastList()).toEqual([["error", "0 sessions imported, 1 failed"]]);
    expect(onImported).not.toHaveBeenCalled();
    expect(dialog().open).toBe(true);
  });

  it("checkboxes and the button are disabled while importing", async () => {
    let resolve!: (r: { Ok: string }[]) => void;
    await setup({ profiles_import: () => new Promise((r) => (resolve = r)) });
    await fireEvent.click(box("db"));
    await fireEvent.click(importBtn());
    await flush();
    expect(importBtn().disabled).toBe(true);
    expect(box("web").disabled).toBe(true);
    // Neither closing nor switching the source cuts the running import off
    expect((within(dialog()).getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled).toBe(true);
    await fireEvent.click(within(dialog()).getByRole("button", { name: "Close" }));
    expect(dialog().open).toBe(true);
    const tabs = within(dialog()).getAllByRole("tab") as HTMLButtonElement[];
    expect(tabs.every((tab) => tab.disabled)).toBe(true);
    await fireEvent.click(tabs[1]);
    expect(tabs[0].getAttribute("aria-selected")).toBe("true");
    resolve([{ Ok: "new" }]);
    await flush();
    expect(dialog().open).toBe(false);
  });

  it("shows an empty state without Host entries", async () => {
    await setup({ ssh_config_hosts: () => [] });
    expect(within(dialog()).getByText(/No importable Host entries found/)).toBeTruthy();
    expect(importBtn().disabled).toBe(true);
  });

  it("shows a load error; Try again reloads", async () => {
    let fail = true;
    const { m } = await setup({
      ssh_config_hosts: () => {
        if (fail) throw "could not read ~/.ssh/config";
        return hosts;
      },
    });
    const alert = within(dialog()).getByRole("alert");
    expect(alert.textContent).toContain("could not read ~/.ssh/config");
    fail = false;
    await fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    await flush();
    expect(within(dialog()).queryByRole("alert")).toBeNull();
    expect(m.argsOf("ssh_config_hosts")).toHaveLength(2);
    expect(box("web")).toBeTruthy();
  });

  it("Cancel closes; reopening refreshes the list", async () => {
    const { m, rerender, onImported } = await setup();
    await fireEvent.click(within(dialog()).getByRole("button", { name: "Cancel" }));
    expect(dialog().open).toBe(false);
    expect(m.called("profiles_import")).toBe(false);
    expect(onImported).not.toHaveBeenCalled();
    await rerender({ open: true });
    await flush();
    expect(m.argsOf("ssh_config_hosts")).toHaveLength(2);
    expect(dialog().open).toBe(true);
  });

  it("select/deselect all, search filter, group suggestions, default username and form submit work", async () => {
    app.profiles = [{ ...existing, group: "Prod" }, { ...existing, id: "p2", group: "Dev" }];
    const { m } = await setup();

    // Group datalist suggestions
    const datalist = dialog().querySelector("datalist");
    expect([...datalist!.querySelectorAll("option")].map((o) => o.value)).toEqual(["Dev", "Prod"]);

    // The default username applies to rows without one
    await fireEvent.input(screen.getByLabelText("Default username"), { target: { value: "ubuntu" } });
    expect((screen.getByRole("textbox", { name: "db username" }) as HTMLInputElement).value).toBe("ubuntu");

    // Search filter
    await fireEvent.input(screen.getByRole("searchbox", { name: "Filter hosts" }), { target: { value: "db" } });
    expect(screen.queryByRole("checkbox", { name: "Import web" })).toBeNull();
    expect(box("db")).toBeTruthy();
    await fireEvent.input(screen.getByRole("searchbox", { name: "Filter hosts" }), { target: { value: "" } });

    // Select / deselect all
    const selectAll = screen.getByRole("checkbox", { name: "Select all" }) as HTMLInputElement;
    await fireEvent.click(selectAll);
    expect(box("old").checked).toBe(true);
    expect(importBtn().textContent?.trim()).toBe("Import 3 sessions");

    const deselectAll = screen.getByRole("checkbox", { name: "Deselect all" }) as HTMLInputElement;
    await fireEvent.click(deselectAll);
    expect(box("web").checked).toBe(false);
    expect(box("db").checked).toBe(false);
    expect(box("old").checked).toBe(false);

    // Form submit (Enter)
    await fireEvent.click(box("db"));
    const form = dialog().querySelector("form") as HTMLFormElement;
    expect(importBtn().type).toBe("submit");
    expect(importBtn().form).toBe(form);
    await fireEvent.submit(form);
    await flush();
    expect(imported(m).map((a) => a.profile.username)).toEqual(["ubuntu"]);
  });

  it("imports a FileZilla session with a password as auth=password and saves the password in the vault", async () => {
    const { m, onImported } = await setup({
      import_filezilla: () => ({ skipped: [], hosts: [
        {
          name: "New site",
          group: null,
          host: "203.0.113.10",
          port: 22,
          username: "alice",
          auth: "password",
          keyPath: null,
          password: "test-password",
        },
        {
          name: "With key",
          group: "Prod",
          host: "key.example.com",
          port: 2222,
          username: "deploy",
          auth: "key",
          keyPath: "/home/u/.ssh/id_ed25519",
        },
      ] }),
    });

    await fireEvent.click(within(dialog()).getByRole("tab", { name: "FileZilla" }));
    await flush();

    expect(rowOf("New site").textContent).toContain("Password");
    expect(rowOf("New site").textContent).not.toContain("test-password");
    expect(rowOf("With key").textContent).toContain("/home/u/.ssh/id_ed25519");

    await fireEvent.click(importBtn());
    await flush();

    expect(imported(m)).toEqual([
      {
        secret: "test-password",
        profile: {
          id: "",
          name: "New site",
          group: null,
          protocol: "ssh",
          host: "203.0.113.10",
          port: 22,
          username: "alice",
          auth: "password",
          keyPath: null,
          jumpProfileId: null,
          startupCommand: null,
        },
      },
      {
        profile: {
          id: "",
          name: "With key",
          group: "Prod",
          protocol: "ssh",
          host: "key.example.com",
          port: 2222,
          username: "deploy",
          auth: "key",
          keyPath: "/home/u/.ssh/id_ed25519",
          jumpProfileId: null,
          startupCommand: null,
        },
      },
    ]);
    expect(onImported).toHaveBeenCalledTimes(1);
    expect(dialog().open).toBe(false);
  });

  it("the WinSCP tab loads sessions via import_winscp once a file is chosen and imports them", async () => {
    const { m, onImported } = await setup({
      import_winscp: () => ({ skipped: [], hosts: [
        {
          name: "WinSCP Box",
          group: "WinSCP",
          host: "winscp.example.com",
          port: 22,
          username: "ops",
          protocol: "ssh",
          auth: "password",
          keyPath: null,
          password: "wpass",
        },
      ] }),
    });

    await fireEvent.click(within(dialog()).getByRole("tab", { name: "WinSCP" }));
    await flush();
    expect(m.called("import_winscp")).toBe(false);

    vi.mocked(openDialog).mockResolvedValueOnce("/tmp/WinSCP.ini");
    await fireEvent.click(within(dialog()).getAllByRole("button", { name: "Choose WinSCP.ini…" })[0]);
    await flush();

    expect(m.argsOf("import_winscp")).toEqual([{ path: "/tmp/WinSCP.ini" }]);
    expect(rowOf("WinSCP Box").textContent).toContain("ops@winscp.example.com:22");

    // A typed group becomes the parent of the source folder instead of replacing it
    await fireEvent.input(screen.getByLabelText("Group"), { target: { value: " Imported " } });
    await fireEvent.click(importBtn());
    await flush();
    expect(imported(m)).toEqual([
      {
        secret: "wpass",
        profile: {
          id: "",
          name: "WinSCP Box",
          group: "Imported/WinSCP",
          protocol: "ssh",
          host: "winscp.example.com",
          port: 22,
          username: "ops",
          auth: "password",
          keyPath: null,
          jumpProfileId: null,
          startupCommand: null,
        },
      },
    ]);
    expect(onImported).toHaveBeenCalledTimes(1);
    expect(dialog().open).toBe(false);
  });

  it("a FileZilla FTP row is saved with protocol='ftp' and active mode; its password goes with it", async () => {
    const { m, onImported } = await setup({
      import_filezilla: () => ({ skipped: [], hosts: [
        {
          name: "FTP archive",
          group: "Storage",
          host: "ftp.example.com",
          port: 21,
          username: "ftpuser",
          protocol: "ftp",
          auth: "password",
          keyPath: null,
          password: "ftp-secret",
          ftpActive: true,
        },
      ] }),
    });

    await fireEvent.click(within(dialog()).getByRole("tab", { name: "FileZilla" }));
    await flush();

    await fireEvent.click(importBtn());
    await flush();

    expect(imported(m)).toEqual([
      {
        secret: "ftp-secret",
        profile: {
          id: "",
          name: "FTP archive",
          group: "Storage",
          protocol: "ftp",
          host: "ftp.example.com",
          port: 21,
          username: "ftpuser",
          auth: "password",
          keyPath: null,
          jumpProfileId: null,
          startupCommand: null,
          ftpActive: true,
        },
      },
    ]);
    expect(onImported).toHaveBeenCalledTimes(1);
    expect(dialog().open).toBe(false);
  });

  describe("MobaXterm", () => {
    const mobaHost = {
      name: "203.0.113.20 (web-1)",
      group: null,
      host: "203.0.113.20",
      port: 22,
      username: "root",
      protocol: "ssh",
      auth: "password",
      keyPath: null,
    };
    const mobaTab = () => within(dialog()).getByRole("tab", { name: "MobaXterm" });
    afterEach(() => vi.restoreAllMocks());

    it("on Windows the tab loads without choosing a file; decrypts again with the master password", async () => {
      vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
      const { m } = await setup({ import_mobaxterm: () => ({ hosts: [mobaHost], skipped: [] }) });
      await fireEvent.click(mobaTab());
      await flush();
      expect(m.argsOf("import_mobaxterm")).toEqual([{ path: null, masterPassword: null }]);
      expect(rowOf("203.0.113.20 (web-1)").textContent).toContain("root@203.0.113.20:22");

      const master = screen.getByLabelText("MobaXterm master password (optional)");
      expect(document.getElementById(master.getAttribute("aria-describedby")!)?.textContent).toMatch(/MobaXterm master password/);
      await fireEvent.input(master, { target: { value: "wrong-password" } });
      await fireEvent.keyDown(master, { key: "Enter", isComposing: true });
      await flush();
      expect(m.argsOf("import_mobaxterm")).toHaveLength(1);
      await fireEvent.click(within(dialog()).getByRole("button", { name: "Decrypt" }));
      await flush();
      expect(m.argsOf("import_mobaxterm").at(-1)).toEqual({ path: null, masterPassword: "wrong-password" });
      // Undecryptable passwords do not block the import; only an info toast is shown
      expect(toastList()).toEqual([["info", expect.stringMatching(/No passwords could be decrypted/)]]);
      expect(importBtn().disabled).toBe(false);
    });

    it("Decrypt and Enter keep the default user, the ticks and the startup command choice", async () => {
      vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
      const list = [
        { ...mobaHost, name: "a", username: null, startupCommand: "sudo -i" },
        { ...mobaHost, name: "b", host: "203.0.113.21", username: null },
      ];
      const { m } = await setup({ import_mobaxterm: () => ({ hosts: list.map((h) => ({ ...h })), skipped: [] }) });
      await fireEvent.click(mobaTab());
      await flush();
      const user = () => screen.getByRole("textbox", { name: "a username" }) as HTMLInputElement;
      const defaultUser = () => screen.getByLabelText("Default username") as HTMLInputElement;
      await fireEvent.input(defaultUser(), { target: { value: "deploy" } });
      await fireEvent.click(box("b"));
      const commands = () => screen.getByRole("checkbox", { name: /Import startup commands/ }) as HTMLInputElement;
      await fireEvent.click(commands());
      const again = [
        () => fireEvent.click(within(dialog()).getByRole("button", { name: "Decrypt" })),
        () => fireEvent.keyDown(screen.getByLabelText("MobaXterm master password (optional)"), { key: "Enter" }),
      ];
      for (const [i, load] of again.entries()) {
        await load();
        await flush();
        expect(m.argsOf("import_mobaxterm")).toHaveLength(i + 2);
        expect([defaultUser().value, user().value, box("a").checked, box("b").checked, commands().checked]).toEqual(["deploy", "deploy", true, false, true]);
      }
    });

    it("does not read automatically outside Windows", async () => {
      vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
      const { m } = await setup({ import_mobaxterm: () => ({ hosts: [mobaHost], skipped: [] }) });
      await fireEvent.click(mobaTab());
      await flush();
      expect(m.called("import_mobaxterm")).toBe(false);
      expect(within(dialog()).getByText(/Choose a MobaXterm/)).toBeTruthy();
    });

    const gw = { ...mobaHost, name: "app", proxyJump: "alice@bastion.example:2222", startupCommand: "sudo -i" };
    const startupOptIn = () => screen.getByRole("checkbox", { name: /Import startup commands/ }) as HTMLInputElement;

    it("shows the gateway and startup command; the command is not saved without opting in", async () => {
      vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
      const { m } = await setup({ import_mobaxterm: () => ({ hosts: [gw], skipped: [] }) });
      await fireEvent.click(mobaTab());
      await flush();
      expect(within(rowOf("app")).getByText("ProxyJump (alice@bastion.example:2222) not imported: no matching session")).toBeTruthy();
      expect(within(rowOf("app")).getByText("sudo -i")).toBeTruthy();
      expect(startupOptIn().checked).toBe(false);
      await fireEvent.click(importBtn());
      await flush();
      expect(imported(m)[0].profile.startupCommand).toBeNull();
    });

    it("saves the startup command after opting in", async () => {
      vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
      const { m } = await setup({ import_mobaxterm: () => ({ hosts: [gw], skipped: [] }) });
      await fireEvent.click(mobaTab());
      await flush();
      await fireEvent.click(startupOptIn());
      await fireEvent.click(importBtn());
      await flush();
      expect(imported(m)[0].profile.startupCommand).toBe("sudo -i");
    });

    it("summarizes skipped sessions by reason, also when nothing could be imported", async () => {
      vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
      await setup({
        import_mobaxterm: () => ({ hosts: [mobaHost], skipped: ["RDP", "VNC", "RDP", "invalidHost"] }),
      });
      await fireEvent.click(mobaTab());
      await flush();
      expect(within(dialog()).getByText("4 sessions skipped: RDP ×2, VNC ×1, invalid host ×1")).toBeTruthy();
    });

    it("shows a different message than the initial state when the chosen file has no sessions", async () => {
      vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
      const { m } = await setup({ import_mobaxterm: () => ({ hosts: [], skipped: [] }) });
      await fireEvent.click(mobaTab());
      await flush();
      vi.mocked(openDialog).mockResolvedValueOnce("/tmp/empty.mxtsessions");
      await fireEvent.click(within(dialog()).getAllByRole("button", { name: "Choose .mxtsessions / .ini…" })[0]);
      await flush();
      expect(m.argsOf("import_mobaxterm")).toEqual([{ path: "/tmp/empty.mxtsessions", masterPassword: null }]);
      expect(within(dialog()).getByText(/No SSH\/SFTP sessions found in this source.*Sessions > Export/)).toBeTruthy();
    });
  });

  it("reports FileZilla passwords protected by the master password and a single skipped site", async () => {
    const site = { group: null, port: 22, username: "alice", auth: "password", keyPath: null } as const;
    await setup({
      import_filezilla: () => ({
        skipped: ["S3"],
        hosts: [
          { ...site, name: "A", host: "a.example", passwordLocked: true },
          { ...site, name: "B", host: "b.example", passwordLocked: true },
          { ...site, name: "C", host: "c.example" },
        ],
      }),
    });
    await fireEvent.click(within(dialog()).getByRole("tab", { name: "FileZilla" }));
    await flush();
    expect(within(dialog()).getByText("1 session skipped: S3 ×1")).toBeTruthy();
    expect(
      within(dialog()).getByText("2 passwords are protected by the FileZilla master password and were not imported."),
    ).toBeTruthy();
    // Switching to a tab that has not loaded anything clears the summary
    await fireEvent.click(within(dialog()).getByRole("tab", { name: "PuTTY" }));
    await flush();
    expect(within(dialog()).queryByText(/skipped/)).toBeNull();
  });

  it("a failed vault write saves nothing; a retry sends the session with its password again", async () => {
    let fail = true;
    const { m, onImported } = await setup({
      import_filezilla: () => ({ skipped: [], hosts: [
        { name: "Site", group: null, host: "s.example", port: 22, username: "u", auth: "password", keyPath: null, password: "pw" },
      ] }),
      profiles_import: () => (fail ? Promise.reject("Vault is locked") : [{ Ok: "new" }]),
    });
    await fireEvent.click(within(dialog()).getByRole("tab", { name: "FileZilla" }));
    await flush();
    await fireEvent.click(importBtn());
    await flush();
    expect(box("Site").checked).toBe(true);
    expect(within(rowOf("Site")).getByText("Vault is locked")).toBeTruthy();
    expect(toastList()).toEqual([["error", "0 sessions imported, 1 failed"]]);
    expect(onImported).not.toHaveBeenCalled();
    fail = false;
    await fireEvent.click(importBtn());
    await flush();
    expect(imported(m).map((x) => x.secret)).toEqual(["pw", "pw"]);
    expect(onImported).toHaveBeenCalledTimes(1);
    expect(dialog().open).toBe(false);
  });

  describe("ProxyJump", () => {
    const jumpHosts: SshConfigHost[] = [
      { alias: "app", host: "192.0.2.9", port: 22, username: "u", keyPath: null, proxyJump: "bastion", tunnels: [], skipped: [] },
      { alias: "bastion", host: "b.example", port: 22, username: "u", keyPath: null, proxyJump: null, tunnels: [], skipped: [] },
      { alias: "legacy", host: "192.0.2.8", port: 22, username: "u", keyPath: null, proxyJump: "root@OLD.example.com:22", tunnels: [], skipped: [] },
      { alias: "chain", host: "192.0.2.7", port: 22, username: "u", keyPath: null, proxyJump: "bastion,app", tunnels: [], skipped: [] },
      { alias: "orphan", host: "192.0.2.6", port: 22, username: "u", keyPath: null, proxyJump: "unknown", tunnels: [], skipped: [] },
    ];
    const links = (m: ReturnType<typeof mockApi>) => imported(m).map((x) => [x.profile.name, x.profile.jumpProfileId, x.jumpItem]);

    it("saves the jump host first; links to an alias in the same import or to a saved profile", async () => {
      const { m } = await setup({ ssh_config_hosts: () => jumpHosts });
      expect(within(rowOf("orphan")).getByText("ProxyJump (unknown) not imported: no matching session")).toBeTruthy();
      expect(within(rowOf("chain")).getByText(/only the first hop \(bastion\)/)).toBeTruthy();
      expect(within(rowOf("app")).queryByText(/ProxyJump/)).toBeNull();
      await fireEvent.click(importBtn());
      await flush();
      expect(links(m)).toEqual([
        ["bastion", null, undefined],
        ["legacy", "p1", undefined],
        ["orphan", null, undefined],
        ["app", null, 0],
        ["chain", null, 0],
      ]);
    });

    it("warns and does not link when the jump row is not selected", async () => {
      const { m } = await setup({ ssh_config_hosts: () => jumpHosts.slice(0, 2) });
      await fireEvent.click(box("bastion"));
      expect(within(rowOf("app")).getByText(/ProxyJump \(bastion\) not imported/)).toBeTruthy();
      await fireEvent.click(importBtn());
      await flush();
      expect(imported(m).map((a) => a.profile.jumpProfileId)).toEqual([null]);
    });

    it("does not link another account or port of the jump host, and says so", async () => {
      const row = (alias: string, host: string, username: string, port: number, proxyJump: string | null = null): SshConfigHost =>
        ({ alias, host, port, username, keyPath: null, proxyJump, tunnels: [], skipped: [] });
      const { m } = await setup({
        ssh_config_hosts: () => [
          row("bastion", "b.example", "deploy", 22),
          row("bastion-admin", "b.example", "admin", 2222),
          row("user", "192.0.2.1", "u", 22, "admin@bastion"),
          row("port", "192.0.2.2", "u", 22, "bastion:2200"),
          row("saved", "192.0.2.3", "u", 22, "admin@old.example.com"),
          row("same", "192.0.2.4", "u", 22, "deploy@bastion:22"),
          row("second", "192.0.2.5", "u", 22, "admin@b.example:2222"),
        ],
      });
      for (const [alias, jump] of [["user", "admin@bastion"], ["port", "bastion:2200"], ["saved", "admin@old.example.com"]])
        expect(within(rowOf(alias)).getByText(`ProxyJump (${jump}) not imported: no matching session`)).toBeTruthy();
      await fireEvent.click(importBtn());
      await flush();
      const items = imported(m);
      const jumpOf = (name: string) => {
        const item = items.find((x) => x.profile.name === name)!;
        return item.jumpItem === undefined ? item.profile.jumpProfileId : items[item.jumpItem].profile.name;
      };
      expect(["user", "port", "saved", "same", "second"].map(jumpOf)).toEqual([null, null, null, "bastion", "bastion-admin"]);
    });

    it("links a bracketed IPv6 jump host to the matching row", async () => {
      const v6: SshConfigHost[] = [
        { alias: "app6", host: "192.0.2.9", port: 22, username: "u", keyPath: null, proxyJump: "alice@[2001:db8::1]:2222", tunnels: [], skipped: [] },
        { alias: "bastion6", host: "2001:db8::1", port: 2222, username: "alice", keyPath: null, proxyJump: null, tunnels: [], skipped: [] },
      ];
      const { m } = await setup({ ssh_config_hosts: () => v6 });
      expect(within(rowOf("app6")).queryByText(/ProxyJump/)).toBeNull();
      await fireEvent.click(importBtn());
      await flush();
      expect(links(m)).toEqual([
        ["bastion6", null, undefined],
        ["app6", null, 0],
      ]);
    });
  });

  describe("forwards and ProxyCommand", () => {
    const local = { kind: "local", bindHost: "127.0.0.1", bindPort: 8080, destHost: "db.internal", destPort: 5432 } as const;
    const exposed = { kind: "remote", bindHost: "0.0.0.0", bindPort: 9000, destHost: "localhost", destPort: 3000 } as const;
    const socks = { kind: "dynamic", bindHost: "::1", bindPort: 1080, destHost: null, destPort: null } as const;
    const fwdHosts: SshConfigHost[] = [
      {
        alias: "fwd",
        host: "192.0.2.10",
        port: 22,
        username: "alice",
        keyPath: null,
        proxyJump: null,
        tunnels: [local, exposed, socks],
        skipped: ["forwardUnsupported", "forwardInvalid", "forwardUnsupported"],
      },
      { alias: "nc", host: "192.0.2.11", port: 22, username: "alice", keyPath: null, proxyJump: null, tunnels: [], skipped: ["proxyCommand"] },
      { alias: "plain", host: "192.0.2.12", port: 22, username: "alice", keyPath: null, proxyJump: null, tunnels: [], skipped: [] },
    ];

    it("shows the tunnels, a public bind warning and what was not imported", async () => {
      await setup({ ssh_config_hosts: () => fwdHosts });
      const row = within(rowOf("fwd"));
      expect(row.getByText("-L 127.0.0.1:8080 → db.internal:5432, -R 0.0.0.0:9000 → localhost:3000, -D [::1]:1080")).toBeTruthy();
      expect(rowOf("fwd").textContent).toContain("0.0.0.0 is not a loopback address");
      expect(row.getByText(/^2 forwards not imported: unix sockets/)).toBeTruthy();
      expect(row.getByText("1 invalid forward not imported")).toBeTruthy();
      expect(within(rowOf("nc")).getByText(/^ProxyCommand not imported/)).toBeTruthy();
      expect(rowOf("plain").textContent).not.toMatch(/Tunnels|ProxyCommand|forward/);
    });

    it("saves the imported tunnels with the profile", async () => {
      const { m } = await setup({ ssh_config_hosts: () => fwdHosts });
      await fireEvent.click(importBtn());
      await flush();
      const saved = imported(m).map((a) => a.profile);
      expect(saved.map((p) => [p.name, p.tunnels])).toEqual([
        ["fwd", [local, exposed, socks]],
        ["nc", undefined],
        ["plain", undefined],
      ]);
      expect(saved[1].jumpProfileId).toBeNull();
    });
  });

  describe("group", () => {
    const grouped = { name: "db", group: "Prod", host: "192.0.2.50", port: 22, username: "alice", protocol: "ssh", auth: "password", keyPath: null };
    const openMoba = async () => {
      vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
      const r = await setup({ import_mobaxterm: () => ({ hosts: [grouped], skipped: [] }) });
      await fireEvent.click(within(dialog()).getByRole("tab", { name: "MobaXterm" }));
      await flush();
      return r;
    };
    afterEach(() => vi.restoreAllMocks());

    it("joins the chosen group and the session folder without a double slash", async () => {
      const { m } = await openMoba();
      await fireEvent.input(screen.getByLabelText("Group"), { target: { value: " Work/ " } });
      await fireEvent.click(importBtn());
      await flush();
      expect(imported(m).map((a) => a.profile.group)).toEqual(["Work/Prod"]);
    });

    it("rejects a combined group over 100 characters before saving anything", async () => {
      const { m } = await openMoba();
      await fireEvent.input(screen.getByLabelText("Group"), { target: { value: "g".repeat(96) } });
      await fireEvent.click(importBtn());
      await flush();
      expect(m.called("profiles_import")).toBe(false);
      expect(within(rowOf("db")).getByText("Group name must be at most 100 characters")).toBeTruthy();
      expect(toastList()).toEqual([]);
      const groupField = screen.getByLabelText("Group");
      expect(document.activeElement).toBe(groupField);
      expect(groupField.getAttribute("aria-invalid")).toBe("true");
      expect(document.getElementById(groupField.getAttribute("aria-describedby")!)?.textContent).toBe(
        "Group name must be at most 100 characters",
      );
    });
  });

  it("closes and drops the session list and master password when the vault locks", async () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
    const pwHost = { name: "web", group: null, host: "192.0.2.60", port: 22, username: "root", protocol: "ssh", auth: "password", keyPath: null, password: "decrypted" };
    const { m, rerender } = await setup({ import_mobaxterm: () => ({ hosts: [pwHost], skipped: [] }) });
    await fireEvent.click(within(dialog()).getByRole("tab", { name: "MobaXterm" }));
    await flush();
    await fireEvent.input(screen.getByLabelText("MobaXterm master password (optional)"), { target: { value: "master-secret" } });
    app.vault = "locked";
    await flush();
    expect(dialog().open).toBe(false);
    expect(screen.queryByRole("checkbox", { name: "Import web" })).toBeNull();
    app.vault = "unlocked";
    // Reopening starts from the ssh config tab with an empty master password
    await rerender({ open: true });
    await flush();
    await fireEvent.click(within(dialog()).getByRole("tab", { name: "MobaXterm" }));
    await flush();
    expect(m.argsOf("import_mobaxterm").at(-1)).toEqual({ path: null, masterPassword: null });
  });

  describe("X11", () => {
    const x11Hosts: SshConfigHost[] = [
      { alias: "gui", host: "192.0.2.20", port: 22, username: "u", keyPath: null, proxyJump: null, tunnels: [], skipped: [], forwardX11: true, forwardX11Trusted: true },
      { alias: "plain", host: "192.0.2.21", port: 22, username: "u", keyPath: null, proxyJump: null, tunnels: [], skipped: [], forwardX11: true },
    ];
    const putty = (extra: object) => ({
      import_putty: () => ({ skipped: [], hosts: [{ name: "pu", group: null, host: "192.0.2.30", port: 22, username: "u", auth: "agent", keyPath: null, forwardX11: true, ...extra }] }),
    });
    const importPutty = async (handlers: Record<string, Handler>) => {
      const { m } = await setup(handlers);
      vi.mocked(openDialog).mockResolvedValueOnce("/tmp/putty.reg");
      await fireEvent.click(within(dialog()).getByRole("tab", { name: "PuTTY" }));
      await flush();
      await fireEvent.click(within(dialog()).getAllByRole("button", { name: /Choose/ })[0]);
      await flush();
      return m;
    };

    it("ssh config: keeps -X and -Y as parsed and shows a note for each", async () => {
      const { m } = await setup({ ssh_config_hosts: () => x11Hosts });
      expect(within(rowOf("gui")).getByText("Trusted X11 forwarding (-Y)")).toBeTruthy();
      expect(within(rowOf("plain")).getByText("X11 forwarding (-X)")).toBeTruthy();
      expect(within(rowOf("plain")).queryByText("Trusted X11 forwarding (-Y)")).toBeNull();
      await fireEvent.click(importBtn());
      await flush();
      const saved = imported(m).map((a) => a.profile);
      expect(saved.find((q) => q.name === "gui")).toMatchObject({ forwardX11: true, forwardX11Trusted: true });
      const plain = saved.find((q) => q.name === "plain")!;
      expect(plain.forwardX11).toBe(true);
      expect(plain).not.toHaveProperty("forwardX11Trusted");
    });

    it("PuTTY: X11 only on non-Windows", async () => {
      const m = await importPutty(putty({}));
      await fireEvent.click(importBtn());
      await flush();
      expect(imported(m)[0].profile).toMatchObject({ forwardX11: true });
      expect(imported(m)[0].profile).not.toHaveProperty("forwardX11Trusted");
    });

    it("PuTTY on Windows: trusted preselected", async () => {
      vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
      const m = await importPutty(putty({}));
      expect(within(rowOf("pu")).getByText("Trusted X11 forwarding (-Y)")).toBeTruthy();
      await fireEvent.click(importBtn());
      await flush();
      expect(imported(m)[0].profile).toMatchObject({ forwardX11: true, forwardX11Trusted: true });
    });

    it("a non-SSH imported session never gets X11 fields or a note", async () => {
      vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
      const m = await importPutty(putty({ protocol: "telnet", forwardX11Trusted: true }));
      expect(within(rowOf("pu")).queryByText(/X11/)).toBeNull();
      await fireEvent.click(importBtn());
      await flush();
      const saved = imported(m)[0].profile;
      expect(saved).not.toHaveProperty("forwardX11");
      expect(saved).not.toHaveProperty("forwardX11Trusted");
    });

    it("the user name of a Telnet session is the one Telnet sends", async () => {
      const m = await importPutty(putty({ protocol: "telnet" }));
      await fireEvent.click(importBtn());
      await flush();
      expect(imported(m)[0].profile.telnet).toEqual({ ttype: "", user: "u" });
      clearMocks();
      cleanup();
      // Saved in the profile editor since, which keeps only that one: still the same session
      const again = await importPutty({ ...putty({ protocol: "telnet" }), profiles_list: () => [{ ...imported(m)[0].profile, id: "t1", username: "" }] });
      expect(within(rowOf("pu")).getByRole<HTMLInputElement>("checkbox").checked).toBe(false);
      expect(again.called("profiles_import")).toBe(false);
    });
  });

  it("accessibility: controls have names in the list, error and empty states", async () => {
    await setup();
    expectAccessibleNames(document.body);
    await fireEvent.click(importBtn());
    expectAccessibleNames(document.body);
  });

  it("closing on vault lock invalidates an in-flight load so decrypted rows are never populated", async () => {
    let resolveHosts!: (h: SshConfigHost[]) => void;
    const m = mockApi({
      ssh_config_hosts: () => new Promise((r) => (resolveHosts = r)),
      profiles_list: () => [existing],
    });
    render(SshConfigImport, { open: true, onImported: vi.fn() });
    await flush();
    expect(dialog().open).toBe(true);

    app.vault = "locked";
    await flush();
    expect(dialog().open).toBe(false);

    resolveHosts(hosts);
    await flush();
    expect(m.called("profiles_list")).toBe(false);
    expect(screen.queryByRole("checkbox", { name: "Import web" })).toBeNull();
  });
});
