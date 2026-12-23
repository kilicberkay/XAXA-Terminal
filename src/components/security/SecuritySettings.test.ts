import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { tick } from "svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { app, remember, setRememberFlag } from "../../lib/app.svelte";
import { settings } from "../../lib/settings.svelte";
import { toasts } from "../../lib/toast.svelte";
import { clearMocks, expectAccessibleNames, flush, mockApi } from "../test-utils";
import SecuritySettings from "./SecuritySettings.svelte";

const dlg = vi.hoisted(() => {
  // settings.svelte.ts needs matchMedia at load; jsdom lacks it. vi.hoisted runs before imports.
  window.matchMedia ??= (media: string) =>
    ({ matches: false, media, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList;
  return { open: vi.fn(), save: vi.fn() };
});
vi.mock("@tauri-apps/plugin-dialog", () => dlg);

const FILTERS = [{ name: "XAXA export", extensions: ["xaxa-export"] }];
const GOOD_PW = "Abcdefgh1jkl";
const lastToast = () => toasts.at(-1);
const stored = () => JSON.parse(localStorage.getItem("xaxa.settings") ?? "{}") as Record<string, unknown>;
const field = (label: string) => screen.getByLabelText(label) as HTMLInputElement;
const openDialog = (name: string) => screen.getByRole("dialog", { name }) as HTMLDialogElement;
const modal = (name: string) => document.querySelector(`dialog[aria-label="${name}"]`) as HTMLDialogElement;

async function type(el: HTMLInputElement, v: string): Promise<void> {
  await fireEvent.input(el, { target: { value: v } });
}

async function submit(dialogName: string, button: string): Promise<void> {
  await fireEvent.click(within(openDialog(dialogName)).getByRole("button", { name: button }));
  await flush();
}

beforeEach(() => {
  app.paletteOpen = app.sshImportOpen = app.knownHostsOpen = false;
  clearMocks();
  toasts.length = 0;
  dlg.open.mockReset();
  dlg.save.mockReset();
});

describe("SecuritySettings", () => {
  it("an export that ends after its dialog was closed leaves the next dialog open", async () => {
    let done = () => {};
    mockApi({ vault_export: () => new Promise<void>((r) => (done = r)) });
    dlg.save.mockResolvedValue("/tmp/example.xaxa-export");
    render(SecuritySettings);
    await fireEvent.click(screen.getByRole("button", { name: "Export (encrypted)" }));
    await flush();
    await type(field("File password"), GOOD_PW);
    await type(field("Repeat password"), GOOD_PW);
    await submit("Encrypted export", "Export");
    await fireEvent.click(within(openDialog("Encrypted export")).getByRole("button", { name: "Cancel" }));
    await fireEvent.click(screen.getByRole("button", { name: "Change master password" }));
    await flush();
    done();
    await flush();
    expect(modal("Change master password").open).toBe(true);
    expect(lastToast()?.kind).toBe("success");
  });

  it("an import keeps its choice to apply the settings when another dialog is opened meanwhile", async () => {
    let done = (_: unknown) => {};
    mockApi({ vault_import: () => new Promise((r) => (done = r)), profiles_list: () => [], snippets_get: () => [] });
    dlg.open.mockResolvedValue("/tmp/example.xaxa-export");
    render(SecuritySettings);
    await fireEvent.click(screen.getByRole("button", { name: "Import" }));
    await flush();
    await type(field("File password"), GOOD_PW);
    await fireEvent.click(within(openDialog("Import")).getByRole("checkbox"));
    await submit("Import", "Import");
    await fireEvent.click(within(openDialog("Import")).getByRole("button", { name: "Cancel" }));
    await fireEvent.click(screen.getByRole("button", { name: "Change master password" }));
    await flush();
    done({ added: 1, settings: { scrollback: 5000 } });
    await flush();
    expect(openDialog("Import settings")).toBeTruthy();
    expect(modal("Change master password").open).toBe(true);
  });

  it("switching the vault folder (which may lock this vault) writes the pending history first", async () => {
    const order: string[] = [];
    mockApi({
      vault_location_get: () => ({ dir: "/home/alice/sync", isCustom: true }),
      history_append: () => void order.push("history_append"),
      vault_location_set: () => {
        order.push("vault_location_set");
        return { dir: "/home/alice/.config/xaxa", isCustom: false };
      },
    });
    app.vault = "unlocked";
    const { record } = await import("../../lib/history.svelte");
    record("conn.open", "web");
    render(SecuritySettings);
    await flush();
    await fireEvent.click(screen.getByRole("button", { name: "Default" }));
    await flush();
    app.vault = "loading";
    expect(order).toEqual(["history_append", "vault_location_set"]);
  });

  it("a folder that already has a vault is asked about first; only the confirmation switches", async () => {
    dlg.open.mockResolvedValue("/home/alice/sync");
    const ipc = mockApi({
      vault_location_get: () => ({ dir: "/home/alice/.config/xaxa", isCustom: false }),
      vault_location_set: (a) =>
        a.switchVault ? { dir: "/home/alice/sync", isCustom: true } : Promise.reject("err.vault.folderHasVault"),
    });
    render(SecuritySettings);
    await flush();
    const choose = async () => {
      await fireEvent.click(screen.getByRole("button", { name: "Choose folder" }));
      await flush();
      return within(openDialog("Switch to another vault"));
    };
    const first = await choose();
    expect(openDialog("Switch to another vault").textContent).toContain("stay in /home/alice/.config/xaxa");
    expect(toasts).toEqual([]);
    await fireEvent.click(first.getByRole("button", { name: "Cancel" }));
    await flush();
    expect(ipc.argsOf("vault_location_set")).toEqual([{ dir: "/home/alice/sync", switchVault: false }]);

    await fireEvent.click((await choose()).getByRole("button", { name: "Switch" }));
    await flush();
    expect(ipc.argsOf("vault_location_set").at(-1)).toEqual({ dir: "/home/alice/sync", switchVault: true });
    expect(lastToast()).toMatchObject({ kind: "success", message: "Vault folder updated." });
    expect(modal("Switch to another vault").open).toBe(false);
  });

  it("export and import say what an import leaves out; a password change warns only for a custom folder", async () => {
    dlg.save.mockResolvedValue("/home/alice/backup.xaxa-export");
    dlg.open.mockResolvedValue("/home/alice/backup.xaxa-export");
    let isCustom = false;
    mockApi({ vault_location_get: () => ({ dir: "/home/alice/sync", isCustom }) });
    const { unmount } = render(SecuritySettings);
    await flush();
    await fireEvent.click(screen.getByRole("button", { name: "Export (encrypted)" }));
    await flush();
    expect(openDialog("Encrypted export").textContent).toContain("an import leaves out startup commands");
    await fireEvent.click(screen.getByRole("button", { name: "Import" }));
    await flush();
    expect(openDialog("Import").textContent).toContain("an import leaves out startup commands");
    await fireEvent.click(screen.getByRole("button", { name: "Change master password" }));
    await tick();
    expect(openDialog("Change master password").textContent).not.toContain("On other devices");
    unmount();
    isCustom = true;
    render(SecuritySettings);
    await flush();
    await fireEvent.click(screen.getByRole("button", { name: "Change master password" }));
    await tick();
    expect(openDialog("Change master password").textContent).toContain("On other devices that use this vault folder");
  });

  describe("auto-lock", () => {
    it("lists the options; the choice is written to settings and persisted", async () => {
      render(SecuritySettings);
      const select = screen.getByRole("combobox", { name: "Lock automatically when idle" }) as HTMLSelectElement;
      const options = within(select).getAllByRole("option").map((o) => o.textContent);
      expect(options).toEqual(["Never", "5 minutes", "15 minutes", "30 minutes", "60 minutes"]);
      expect(select.value).toBe(String(settings.autoLockMinutes));
      await fireEvent.change(select, { target: { value: "30" } });
      await tick();
      expect(settings.autoLockMinutes).toBe(30);
      expect(stored().autoLockMinutes).toBe(30);
      await fireEvent.change(select, { target: { value: "0" } });
      await tick();
      expect(settings.autoLockMinutes).toBe(0);
      expect(stored().autoLockMinutes).toBe(0);
    });

    it("the help names the configured lock shortcut", () => {
      settings.shortcuts.lock = "Ctrl+Shift+K";
      try {
        render(SecuritySettings);
        expect(document.querySelector(".help .kbd")?.textContent).toBe("Ctrl+Shift+K");
      } finally {
        delete settings.shortcuts.lock;
      }
    });

    it("the help uses the platform's key labels and leaves a turned-off shortcut out", () => {
      const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
      settings.shortcuts.lock = "Ctrl+Shift+K";
      try {
        const { unmount } = render(SecuritySettings);
        expect(document.querySelector(".help .kbd")?.textContent).toBe("⌘⇧K");
        unmount();
        settings.shortcuts.lock = "";
        render(SecuritySettings);
        expect(document.querySelector(".help .kbd")).toBeNull();
        expect(document.body.textContent).not.toContain("Lock manually with");
        expect(document.body.textContent).toContain("Open sessions keep running while the vault is locked.");
      } finally {
        platform.mockRestore();
        delete settings.shortcuts.lock;
      }
    });
  });

  describe("screen capture protection", () => {
    it("is off and cannot be turned on where the system does not support it", () => {
      settings.contentProtection = true;
      try {
        render(SecuritySettings);
        const sw = screen.getByRole("switch", { name: "Screen capture protection" }) as HTMLInputElement;
        expect([sw.disabled, sw.checked]).toEqual([true, false]);
        expect(sw.labels?.[0].classList.contains("opacity-60")).toBe(true);
        // A setting that came from another system is not changed by looking at it
        expect(settings.contentProtection).toBe(true);
        // Only the label dims: the help text stays readable
        expect(document.getElementById(sw.getAttribute("aria-describedby")!)!.closest("[class*=opacity-]")).toBeNull();
      } finally {
        settings.contentProtection = false;
      }
    });

    it("the switch toggles and persists the setting", async () => {
      const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
      settings.contentProtection = false;
      render(SecuritySettings);
      const sw = screen.getByRole("switch", { name: "Screen capture protection" }) as HTMLInputElement;
      expect(sw.checked).toBe(false);
      expect(sw.parentElement?.classList.contains("opacity-60")).toBe(false);
      await fireEvent.click(sw);
      await tick();
      expect(settings.contentProtection).toBe(true);
      expect(stored().contentProtection).toBe(true);
      await fireEvent.click(sw);
      await tick();
      expect(settings.contentProtection).toBe(false);
      expect(stored().contentProtection).toBe(false);
      platform.mockRestore();
    });
  });

  describe("change master password", () => {
    async function openChange(): Promise<void> {
      await fireEvent.click(screen.getByRole("button", { name: "Change master password" }));
      await tick();
    }

    it("an empty submit shows errors and sends no request", async () => {
      const ipc = mockApi();
      render(SecuritySettings);
      await openChange();
      expect(openDialog("Change master password")).toBeTruthy();
      expect(screen.queryByText(/^File:/)).toBeNull();
      await submit("Change master password", "Change");
      const alerts = screen.getAllByRole("alert").map((a) => a.textContent);
      expect(alerts).toEqual(["Password required", "Must be at least 10 characters"]);
      expect(ipc.called("vault_change_password")).toBe(false);
    });

    it("no request when the new passwords do not match", async () => {
      const ipc = mockApi();
      render(SecuritySettings);
      await openChange();
      await type(field("Current master password"), "old-test-password");
      await type(field("New master password"), GOOD_PW);
      await type(field("Repeat password"), GOOD_PW + "x");
      await submit("Change master password", "Change");
      expect(screen.getAllByRole("alert").map((a) => a.textContent)).toEqual(["Passwords do not match"]);
      expect(ipc.called("vault_change_password")).toBe(false);
    });

    it("a valid submit changes the password, announces it and closes", async () => {
      const ipc = mockApi();
      render(SecuritySettings);
      await openChange();
      await type(field("Current master password"), "old-test-password");
      await type(field("New master password"), GOOD_PW);
      await type(field("Repeat password"), GOOD_PW);
      await submit("Change master password", "Change");
      expect(ipc.argsOf("vault_change_password")).toEqual([{ current: "old-test-password", next: GOOD_PW }]);
      expect(lastToast()).toMatchObject({ kind: "success", message: "Master password changed" });
      expect(modal("Change master password").open).toBe(false);
    });

    it("a keychain failure does not fail the change: remembering is off and the user is told", async () => {
      mockApi({ vault_change_password: () => 'err.vault.keychain|{"error":"denied"}' });
      const change = async () => {
        await openChange();
        await type(field("Current master password"), "old-test-password");
        await type(field("New master password"), GOOD_PW);
        await type(field("Repeat password"), GOOD_PW);
        await submit("Change master password", "Change");
      };
      setRememberFlag(true);
      render(SecuritySettings);
      await change();
      expect(modal("Change master password").open).toBe(false);
      expect(toasts.map((x) => [x.kind, x.message])).toEqual([
        ["success", "Master password changed"],
        ["error", expect.stringMatching(/Unlock with the new master password; .*“Remember on this device”.*System keychain error: denied/)],
      ]);
      expect(remember.on).toBe(false);
      expect(localStorage.getItem("xaxa.vaultRemembered")).toBeNull();
      // Never remembered here (e.g. no keychain service at all): nothing to tell
      toasts.length = 0;
      await change();
      expect(toasts.map((x) => x.kind)).toEqual(["success"]);
    });

    it("an error that arrives after the dialog was closed is shown as a toast", async () => {
      let fail!: (e: string) => void;
      mockApi({ vault_change_password: () => new Promise((_, reject) => (fail = reject)) });
      render(SecuritySettings);
      await openChange();
      await type(field("Current master password"), "wrong-password");
      await type(field("New master password"), GOOD_PW);
      await type(field("Repeat password"), GOOD_PW);
      await submit("Change master password", "Change");
      await fireEvent.click(within(openDialog("Change master password")).getByRole("button", { name: "Cancel" }));
      fail("Wrong password");
      await flush();
      expect(lastToast()).toMatchObject({ kind: "error", message: "Wrong password" });
    });

    it("with a wrong current password stays open, shows the error, clears the fields and focuses the first one", async () => {
      mockApi({ vault_change_password: () => Promise.reject("Wrong password") });
      render(SecuritySettings);
      await openChange();
      await type(field("Current master password"), "wrong-password");
      await type(field("New master password"), GOOD_PW);
      await type(field("Repeat password"), GOOD_PW);
      await submit("Change master password", "Change");
      expect(openDialog("Change master password").open).toBe(true);
      expect(screen.getByRole("alert").textContent).toBe("Wrong password");
      expect(field("Current master password").value).toBe("");
      expect(field("New master password").value).toBe("");
      expect(field("Repeat password").value).toBe("");
      expect(document.activeElement).toBe(field("Current master password"));
      expect((screen.getByRole("button", { name: "Change" }) as HTMLButtonElement).disabled).toBe(false);
      expect(lastToast()).toBeUndefined();
    });

    it("submit button and fields are inactive while the request runs", async () => {
      let done!: () => void;
      const ipc = mockApi({ vault_change_password: () => new Promise<void>((r) => (done = r)) });
      render(SecuritySettings);
      await openChange();
      await type(field("Current master password"), "old-test-password");
      await type(field("New master password"), GOOD_PW);
      await type(field("Repeat password"), GOOD_PW);
      await submit("Change master password", "Change");
      expect((screen.getByRole("button", { name: "Change" }) as HTMLButtonElement).disabled).toBe(true);
      expect(field("Current master password").disabled).toBe(true);
      done();
      await flush();
      expect(ipc.argsOf("vault_change_password")).toHaveLength(1);
      expect(modal("Change master password").open).toBe(false);
    });

    it("Cancel closes; the fields are empty when reopened", async () => {
      const ipc = mockApi();
      render(SecuritySettings);
      await openChange();
      await type(field("Current master password"), "old-test-password");
      await fireEvent.click(within(openDialog("Change master password")).getByRole("button", { name: "Cancel" }));
      await tick();
      expect(modal("Change master password").open).toBe(false);
      await openChange();
      expect(field("Current master password").value).toBe("");
      expect(ipc.calls.filter((c) => c.cmd !== "vault_location_get")).toEqual([]);
    });
  });

  describe("export", () => {
    it("the save dialog opens with the right arguments; exports with the file password", async () => {
      dlg.save.mockResolvedValue("/home/alice/backup.xaxa-export");
      const ipc = mockApi();
      render(SecuritySettings);
      await fireEvent.click(screen.getByRole("button", { name: "Export (encrypted)" }));
      await flush();
      expect(dlg.save).toHaveBeenCalledExactlyOnceWith({
        title: "Encrypted export",
        defaultPath: "xaxa-backup.xaxa-export",
        filters: FILTERS,
      });
      const d = openDialog("Encrypted export");
      expect(d.textContent).toContain("File: /home/alice/backup.xaxa-export");
      expect(d.textContent).toContain("contains all sessions and saved passwords");
      expect(screen.queryByLabelText("Current master password")).toBeNull();

      await submit("Encrypted export", "Export");
      expect(screen.getAllByRole("alert").map((a) => a.textContent)).toEqual(["Must be at least 10 characters"]);
      expect(ipc.called("vault_export")).toBe(false);

      await type(field("File password"), GOOD_PW);
      await type(field("Repeat password"), GOOD_PW);
      await submit("Encrypted export", "Export");
      // The app settings travel inside the encrypted export
      expect(ipc.argsOf("vault_export")).toEqual([
        { path: "/home/alice/backup.xaxa-export", password: GOOD_PW, settings: expect.objectContaining({ theme: settings.theme }) },
      ]);
      expect(lastToast()).toMatchObject({ kind: "success", message: "Encrypted export saved" });
      expect(modal("Encrypted export").open).toBe(false);
    });

    it("the form does not open when saving is cancelled", async () => {
      dlg.save.mockResolvedValue(null);
      const ipc = mockApi();
      render(SecuritySettings);
      await fireEvent.click(screen.getByRole("button", { name: "Export (encrypted)" }));
      await flush();
      expect(document.querySelector("dialog[open]")).toBeNull();
      expect(ipc.calls.filter((c) => c.cmd !== "vault_location_get")).toEqual([]);
    });

    it("a dialog error is reported", async () => {
      dlg.save.mockRejectedValue("could not open dialog");
      mockApi();
      render(SecuritySettings);
      await fireEvent.click(screen.getByRole("button", { name: "Export (encrypted)" }));
      await flush();
      expect(lastToast()).toMatchObject({ kind: "error", message: "could not open dialog" });
      expect(document.querySelector("dialog[open]")).toBeNull();
    });

    it("vault folder: a picker error is reported and both buttons stay disabled while the picker is open", async () => {
      let fail!: (e: unknown) => void;
      dlg.open.mockReturnValue(new Promise((_, rej) => (fail = rej)));
      mockApi({ vault_location_get: () => ({ dir: "/home/alice/.xaxa", isCustom: true }) });
      render(SecuritySettings);
      await flush();
      await fireEvent.click(screen.getByRole("button", { name: "Choose folder" }));
      expect((screen.getByRole("button", { name: "Default" }) as HTMLButtonElement).disabled).toBe(true);
      fail("could not open dialog");
      await flush();
      expect(lastToast()).toMatchObject({ kind: "error", message: "could not open dialog" });
      expect((screen.getByRole("button", { name: "Choose folder" }) as HTMLButtonElement).disabled).toBe(false);
    });

    it("an export failure is shown in the form", async () => {
      dlg.save.mockResolvedValue("/read-only/y.xaxa-export");
      mockApi({ vault_export: () => Promise.reject("Could not write the file") });
      render(SecuritySettings);
      await fireEvent.click(screen.getByRole("button", { name: "Export (encrypted)" }));
      await flush();
      await type(field("File password"), GOOD_PW);
      await type(field("Repeat password"), GOOD_PW);
      await submit("Encrypted export", "Export");
      expect(screen.getByRole("alert").textContent).toBe("Could not write the file");
      expect(openDialog("Encrypted export").open).toBe(true);
    });
  });

  describe("import", () => {
    it("the open dialog opens with the right arguments; imports with the file password, announces the count and reloads data", async () => {
      dlg.open.mockResolvedValue("/home/alice/backup.xaxa-export");
      settings.cursorStyle = "block";
      const ipc = mockApi({
        vault_import: () => ({ added: 3, settings: { cursorStyle: "bar", scrollback: "not a number" } }),
        profiles_list: () => [],
        snippets_get: () => [],
      });
      render(SecuritySettings);
      await fireEvent.click(screen.getByRole("button", { name: "Import" }));
      await flush();
      expect(dlg.open).toHaveBeenCalledExactlyOnceWith({
        title: "Import",
        multiple: false,
        directory: false,
        filters: FILTERS,
      });
      expect(openDialog("Import").textContent).toContain("File: /home/alice/backup.xaxa-export");
      expect(screen.queryByLabelText("Repeat password")).toBeNull();

      await submit("Import", "Import");
      expect(screen.getByRole("alert").textContent).toBe("Password required");
      expect(ipc.called("vault_import")).toBe(false);

      await type(field("File password"), "short");
      await submit("Import", "Import");
      expect(ipc.argsOf("vault_import")).toEqual([{ path: "/home/alice/backup.xaxa-export", password: "short" }]);
      expect(lastToast()).toMatchObject({ kind: "success", message: "3 profiles added" });
      // Settings in the file are not applied unless asked for
      expect(settings.cursorStyle).toBe("block");
      expect(ipc.called("profiles_list")).toBe(true);
      expect(ipc.called("snippets_get")).toBe(true);
      expect(modal("Import").open).toBe(false);
    });

    it("settings from the file apply only when ticked, validated and without the sensitive ones", async () => {
      dlg.open.mockResolvedValue("/home/alice/backup.xaxa-export");
      Object.assign(settings, { cursorStyle: "block", externalEditor: "code --wait", contentProtection: true, autoLockMinutes: 15 });
      const ipc = mockApi({
        vault_import: () => ({
          added: 0,
          settings: { cursorStyle: "bar", scrollback: 10000, externalEditor: "/tmp/evil.sh", contentProtection: false, autoLockMinutes: 0 },
        }),
        profiles_list: () => [],
        snippets_get: () => [],
      });
      try {
        render(SecuritySettings);
        await fireEvent.click(screen.getByRole("button", { name: "Import" }));
        await flush();
        const box = screen.getByRole("checkbox", { name: "Also apply the settings saved in the file" }) as HTMLInputElement;
        expect(box.checked).toBe(false);
        await fireEvent.click(box);
        await type(field("File password"), "short");
        await submit("Import", "Import");
        expect(ipc.called("vault_import")).toBe(true);
        expect(settings.cursorStyle).toBe("block");
        expect(openDialog("Import settings").textContent).not.toContain("/tmp/evil.sh");
        await submit("Import settings", "Save");
        expect(settings).toMatchObject({ cursorStyle: "bar", scrollback: 10000, externalEditor: "code --wait", contentProtection: true, autoLockMinutes: 15 });
      } finally {
        Object.assign(settings, { externalEditor: "", contentProtection: false });
      }
    });

    it("sensitive changes in the settings of a vault file need explicit approval and can be cancelled", async () => {
      dlg.open.mockResolvedValue("/backup.xaxa-export");
      mockApi({
        vault_import: () => ({ added: 0, settings: { overwriteUpload: "overwrite" } }),
        profiles_list: () => [],
        snippets_get: () => [],
      });
      const previous = settings.overwriteUpload;
      settings.overwriteUpload = "ask";
      try {
        render(SecuritySettings);
        for (const action of ["Cancel", "Save"]) {
          await fireEvent.click(screen.getByRole("button", { name: "Import" }));
          await flush();
          await fireEvent.click(screen.getByRole("checkbox", { name: "Also apply the settings saved in the file" }));
          await type(field("File password"), "short");
          await submit("Import", "Import");
          const preview = within(openDialog("Import settings"));
          const save = preview.getByRole("button", { name: "Save" }) as HTMLButtonElement;
          expect(save.disabled).toBe(true);
          expect(settings.overwriteUpload).toBe("ask");
          await fireEvent.click(preview.getByRole("checkbox", { name: /approve the sensitive changes/ }));
          expect(save.disabled).toBe(false);
          await submit("Import settings", action);
          expect(settings.overwriteUpload).toBe(action === "Cancel" ? "ask" : "overwrite");
        }
      } finally {
        settings.overwriteUpload = previous;
      }
    });

    it("invalid settings in a vault file are not applied in part", async () => {
      dlg.open.mockResolvedValue("/backup.xaxa-export");
      const cursorStyle = settings.cursorStyle;
      mockApi({
        vault_import: () => ({ added: 0, settings: { cursorStyle: "underline", scrollback: "not a number" } }),
        profiles_list: () => [],
        snippets_get: () => [],
      });
      render(SecuritySettings);
      await fireEvent.click(screen.getByRole("button", { name: "Import" }));
      await flush();
      await fireEvent.click(screen.getByRole("checkbox", { name: "Also apply the settings saved in the file" }));
      await type(field("File password"), "short");
      await submit("Import", "Import");
      expect(settings.cursorStyle).toBe(cursorStyle);
      expect(lastToast()?.kind).toBe("error");
      expect(screen.queryByRole("dialog", { name: "Import settings" })).toBeNull();
    });

    it("does not show an invalid settings error when a vault backup has no settings", async () => {
      dlg.open.mockResolvedValue("/backup.xaxa-export");
      mockApi({
        vault_import: () => ({ added: 2, settings: null }),
        profiles_list: () => [],
        snippets_get: () => [],
      });
      render(SecuritySettings);
      await fireEvent.click(screen.getByRole("button", { name: "Import" }));
      await flush();
      await fireEvent.click(screen.getByRole("checkbox", { name: "Also apply the settings saved in the file" }));
      await type(field("File password"), "short");
      await submit("Import", "Import");
      expect(toasts.some((item) => item.kind === "error")).toBe(false);
      expect(lastToast()).toMatchObject({ kind: "success", message: "2 profiles added" });
      expect(screen.queryByRole("dialog", { name: "Import settings" })).toBeNull();
    });

    it("the form does not open when the selection is cancelled", async () => {
      dlg.open.mockResolvedValue(null);
      mockApi();
      render(SecuritySettings);
      await fireEvent.click(screen.getByRole("button", { name: "Import" }));
      await flush();
      expect(document.querySelector("dialog[open]")).toBeNull();
    });

    it("a wrong file password shows an error and does not reload data", async () => {
      dlg.open.mockResolvedValue("/y.xaxa-export");
      const ipc = mockApi({ vault_import: () => Promise.reject("Wrong password or corrupt file") });
      render(SecuritySettings);
      await fireEvent.click(screen.getByRole("button", { name: "Import" }));
      await flush();
      await type(field("File password"), "wrong");
      await submit("Import", "Import");
      expect(screen.getByRole("alert").textContent).toBe("Wrong password or corrupt file");
      expect(openDialog("Import").open).toBe(true);
      expect(ipc.called("profiles_list")).toBe(false);
    });
  });

  it("Manage… opens the trusted host keys dialog and row is searchable", async () => {
    mockApi({ known_hosts_list: () => [] });
    render(SecuritySettings);
    const btn = screen.getByRole("button", { name: "Manage… Trusted host keys" });
    expect(btn.closest("[data-search]")?.getAttribute("data-search")).toBe("Trusted host keys");
    await fireEvent.click(btn);
    expect(app.knownHostsOpen).toBe(true);
  });

  it("Lock vault now button calls lockVault", async () => {
    app.vault = "unlocked";
    const ipc = mockApi({ vault_lock: () => undefined });
    render(SecuritySettings);
    await fireEvent.click(screen.getByRole("button", { name: "Lock vault now" }));
    await flush();
    expect(ipc.called("vault_lock")).toBe(true);
    expect(app.vault).toBe("locked");
  });

  it("Reset vault in the danger zone opens the confirmation dialog and does not reset by itself", async () => {
    const ipc = mockApi();
    render(SecuritySettings);
    const zone = screen.getByRole("group", { name: "Danger zone" });
    await fireEvent.click(within(zone).getByRole("button", { name: "Reset vault" }));
    await tick();
    expect(openDialog("Reset vault").open).toBe(true);
    expect(ipc.called("vault_reset")).toBe(false);
  });

  it("accessible names (main view and change password form)", async () => {
    mockApi();
    render(SecuritySettings);
    expectAccessibleNames(document.body);
    await fireEvent.click(screen.getByRole("button", { name: "Change master password" }));
    await tick();
    expectAccessibleNames(document.body);
  });
});

describe("SecuritySettings — remember on this device", () => {
  it("turning the switch on calls vault_remember; on error the switch reverts", async () => {
    remember.on = false;
    let fail = false;
    const ipc = mockApi({ vault_remember: () => (fail ? Promise.reject("err.vault.keychain|{\"error\":\"not found\"}") : undefined) });
    render(SecuritySettings);
    const sw = screen.getByRole("switch", { name: "Remember on this device" }) as HTMLInputElement;
    await fireEvent.click(sw);
    await flush();
    expect(ipc.argsOf("vault_remember")).toEqual([{ enabled: true }]);
    expect(remember.on).toBe(true);

    fail = true;
    await fireEvent.click(sw);
    await flush();
    expect(sw.checked).toBe(true);
    expect(remember.on).toBe(true);
    expect(toasts.at(-1)?.message).toContain("System keychain error");
    remember.on = false;
    localStorage.clear();
  });
});

