import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { tick } from "svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { app, initVault, remember } from "../lib/app.svelte";
import { settings } from "../lib/settings.svelte";
import { toasts } from "../lib/toast.svelte";
import { updates } from "../lib/updates.svelte";
import LockScreen from "./LockScreen.svelte";
import { clearMocks, expectAccessibleNames, flush, isModal, mockApi } from "./test-utils";

// settings.svelte.ts needs matchMedia at load; jsdom lacks it. vi.hoisted runs before imports.
vi.hoisted(() => {
  window.matchMedia ??= (media: string) =>
    ({ matches: false, media, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList;
});

const GOOD_PW = "Abcdefgh1jkl";
const OPENED = { profiles_list: () => [], snippets_get: () => [] };
const lock = () => screen.getByRole("dialog", { name: /Create a master password|Vault locked|Opening vault/ }) as HTMLDialogElement;
const field = (label: string) => screen.getByLabelText(label) as HTMLInputElement;
const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
const stored = () => JSON.parse(localStorage.getItem("xaxa.settings") ?? "{}") as Record<string, unknown>;

async function type(el: HTMLInputElement, v: string): Promise<void> {
  await fireEvent.input(el, { target: { value: v } });
}

beforeEach(() => {
  clearMocks();
  app.vault = "loading";
  app.vaultError = null;
  app.legacyProfiles = false;
  settings.checkUpdates = null;
});

describe("LockScreen", () => {
  it("opens modally and cannot be closed with Esc", async () => {
    app.vault = "locked";
    mockApi();
    render(LockScreen);
    expect(isModal(lock())).toBe(true);
    await fireEvent.keyDown(document.body, { key: "Escape" });
    expect(lock().open).toBe(true);
  });

  it("stays dark in the light theme too", () => {
    app.vault = "locked";
    settings.theme = "light";
    mockApi();
    render(LockScreen);
    expect(lock().classList.contains("dark")).toBe(true);
  });

  describe("loading", () => {
    it("shows a status message", () => {
      mockApi();
      render(LockScreen);
      expect(screen.getByRole("heading", { name: "Opening vault" })).toBeTruthy();
      expect(screen.getByRole("status").textContent).toContain("Loading…");
    });

    it("if the status fails, shows an error and Try again; Try again requests the status again", async () => {
      app.vaultError = "IPC error";
      const ipc = mockApi({ vault_status: () => ({ exists: true, unlocked: false, legacyProfiles: false }) });
      render(LockScreen);
      expect(screen.getByRole("alert").textContent).toBe("Could not get vault status: IPC error");
      await fireEvent.click(button("Try again"));
      await flush();
      expect(ipc.called("vault_status")).toBe(true);
      expect(screen.getByRole("heading", { name: "Vault locked" })).toBeTruthy();
    });
  });

  describe("vault folder missing", () => {
    const MISSING = 'err.vault.folderMissing|{"path":"/media/usb/vault"}';
    const STATUS = { exists: true, unlocked: false, legacyProfiles: false };

    it("says so instead of offering a new vault; Try again works once the folder is back", async () => {
      let mounted = false;
      const ipc = mockApi({ vault_status: () => (mounted ? STATUS : Promise.reject(MISSING)) });
      render(LockScreen);
      await initVault();
      await flush();
      expect(screen.getByRole("alert").textContent).toContain("The vault folder isn't available: /media/usb/vault");
      expect(screen.queryByRole("button", { name: "Create vault" })).toBeNull();
      expect(button("Use the default folder")).toBeTruthy();
      mounted = true;
      await fireEvent.click(button("Try again"));
      await flush();
      expect(screen.getByRole("heading", { name: "Vault locked" })).toBeTruthy();
      expect(ipc.called("vault_use_default_folder")).toBe(false);
    });

    it("the default folder is used only when asked; a failure is shown", async () => {
      let moved = false;
      let fail = true;
      mockApi({
        vault_status: () => (moved ? { ...STATUS, exists: false } : Promise.reject(MISSING)),
        vault_use_default_folder: () => (fail ? Promise.reject("disk error") : void (moved = true)),
      });
      render(LockScreen);
      await initVault();
      await flush();
      await fireEvent.click(button("Use the default folder"));
      await flush();
      expect(screen.getByRole("alert").textContent).toContain("disk error");
      fail = false;
      await fireEvent.click(button("Use the default folder"));
      await flush();
      expect(screen.getByRole("heading", { name: "Create a master password" })).toBeTruthy();
    });

    it("any other status error does not offer the default folder", async () => {
      mockApi({ vault_status: () => Promise.reject("IPC error") });
      render(LockScreen);
      await initVault();
      await flush();
      expect(screen.queryByRole("button", { name: "Use the default folder" })).toBeNull();
    });
  });

  describe("vault setup", () => {
    beforeEach(() => {
      app.vault = "setup";
    });

    it("title, warning, strength meter; button inactive until a password is entered; focuses the first field", async () => {
      mockApi();
      render(LockScreen);
      await flush();
      expect(screen.getByRole("heading", { name: "Create a master password" })).toBeTruthy();
      expect(screen.getByText(/cannot be recovered/)).toBeTruthy();
      expect(screen.queryByText("Your existing sessions will be moved into the vault.")).toBeNull();
      expect(document.activeElement).toBe(field("Master password"));
      expect(button("Create vault").disabled).toBe(true);
      expect(screen.getByText(/At least 10 characters\. Use a long phrase/)).toBeTruthy();
      await type(field("Master password"), "abcdefghij");
      expect(button("Create vault").disabled).toBe(false);
      expect(document.getElementById("lock-new-strength")?.textContent).toMatch(/Strength: Weak/);
      await type(field("Master password"), "Very-Strong-Passphrase-2026!");
      expect(document.getElementById("lock-new-strength")?.textContent?.trim()).toBe("Strength: Strong");
    });

    it("announces migration when legacy profiles exist", () => {
      app.legacyProfiles = true;
      mockApi();
      render(LockScreen);
      expect(screen.getByText("Your existing sessions will be moved into the vault.")).toBeTruthy();
    });

    it("short password and mismatch errors are shown and no request is sent", async () => {
      const ipc = mockApi();
      render(LockScreen);
      await type(field("Master password"), "short");
      await type(field("Repeat password"), "different");
      await fireEvent.click(button("Create vault"));
      await flush();
      expect(screen.getAllByRole("alert").map((a) => a.textContent)).toEqual([
        "Must be at least 10 characters",
        "Passwords do not match",
      ]);
      expect(ipc.called("vault_create")).toBe(false);
      expect(field("Master password").value).toBe("short");

      await type(field("Master password"), GOOD_PW);
      await fireEvent.click(button("Create vault"));
      await flush();
      expect(screen.getAllByRole("alert").map((a) => a.textContent)).toEqual(["Passwords do not match"]);
      expect(ipc.called("vault_create")).toBe(false);
    });

    it("creates with a valid password; update consent (on by default) is saved to settings; the vault unlocks", async () => {
      const ipc = mockApi(OPENED);
      render(LockScreen);
      const consent = screen.getByRole("checkbox", { name: /Check for updates automatically/ }) as HTMLInputElement;
      expect(consent.checked).toBe(true);
      await type(field("Master password"), GOOD_PW);
      await type(field("Repeat password"), GOOD_PW);
      await fireEvent.click(button("Create vault"));
      await flush();
      expect(ipc.argsOf("vault_create")).toEqual([{ password: GOOD_PW }]);
      expect(settings.checkUpdates).toBe(true);
      expect(stored().checkUpdates).toBe(true);
      expect(app.vault).toBe("unlocked");
      expect(ipc.called("profiles_list")).toBe(true);
      expect(ipc.called("snippets_get")).toBe(true);
    });

    it("unchecking update consent stores false", async () => {
      mockApi(OPENED);
      render(LockScreen);
      await fireEvent.click(screen.getByRole("checkbox", { name: /Check for updates automatically/ }));
      await type(field("Master password"), GOOD_PW);
      await type(field("Repeat password"), GOOD_PW);
      await fireEvent.click(button("Create vault"));
      await flush();
      expect(settings.checkUpdates).toBe(false);
      expect(stored().checkUpdates).toBe(false);
    });

    it("does not ask about update checks when the Store updates the app", async () => {
      updates.managed = updates.store = true;
      try {
        mockApi(OPENED);
        render(LockScreen);
        expect(screen.queryByRole("checkbox", { name: /Check for updates automatically/ })).toBeNull();
        await type(field("Master password"), GOOD_PW);
        await type(field("Repeat password"), GOOD_PW);
        await fireEvent.click(button("Create vault"));
        await flush();
        expect(app.vault).toBe("unlocked");
        expect(settings.checkUpdates).toBeNull();
      } finally {
        updates.managed = updates.store = false;
      }
    });

    it("while the request runs the button shows 'Creating…' and fields are inactive", async () => {
      let done!: () => void;
      mockApi({ ...OPENED, vault_create: () => new Promise<void>((r) => (done = r)) });
      render(LockScreen);
      await type(field("Master password"), GOOD_PW);
      await type(field("Repeat password"), GOOD_PW);
      await fireEvent.click(button("Create vault"));
      await flush();
      expect(button("Creating…").disabled).toBe(true);
      expect(field("Master password").disabled).toBe(true);
      expect((screen.getByRole("checkbox") as HTMLInputElement).disabled).toBe(true);
      done();
      await flush();
      expect(app.vault).toBe("unlocked");
    });

    it("if creation fails, the error is shown, fields are cleared and the update setting is not saved", async () => {
      mockApi({ vault_create: () => Promise.reject("Could not write the vault file") });
      render(LockScreen);
      await type(field("Master password"), GOOD_PW);
      await type(field("Repeat password"), GOOD_PW);
      await fireEvent.click(button("Create vault"));
      await flush();
      expect(screen.getAllByRole("alert").map((a) => a.textContent)).toEqual(["Could not write the vault file"]);
      expect(field("Master password").value).toBe("");
      expect(field("Repeat password").value).toBe("");
      expect(document.activeElement).toBe(field("Master password"));
      expect(app.vault).toBe("setup");
      expect(settings.checkUpdates).toBeNull();
    });
  });

  describe("unlock", () => {
    beforeEach(() => {
      app.vault = "locked";
    });

    it("title, focus on the password field; button inactive until a password is entered", async () => {
      mockApi();
      render(LockScreen);
      await flush();
      expect(screen.getByRole("heading", { name: "Vault locked" })).toBeTruthy();
      expect(document.activeElement).toBe(field("Master password"));
      expect(field("Master password").autocomplete).toBe("current-password");
      expect(button("Unlock").disabled).toBe(true);
      await type(field("Master password"), "x");
      expect(button("Unlock").disabled).toBe(false);
    });

    it("an empty submit sends no request", async () => {
      const ipc = mockApi();
      render(LockScreen);
      await fireEvent.submit(field("Master password").form as HTMLFormElement);
      await flush();
      expect(ipc.called("vault_unlock")).toBe(false);
    });

    it("wrong password ('Unlocking…' while the backend is busy), then the error shows on the field, which is cleared and focused", async () => {
      let fail!: (e: string) => void;
      const ipc = mockApi({ vault_unlock: () => new Promise<void>((_, rej) => (fail = rej)) });
      render(LockScreen);
      await type(field("Master password"), "wrong-password");
      await fireEvent.click(button("Unlock"));
      await flush();
      expect(ipc.argsOf("vault_unlock")).toEqual([{ password: "wrong-password" }]);
      // the password is cleared from state as soon as the request is sent
      expect(field("Master password").value).toBe("");
      expect(button("Unlocking…").disabled).toBe(true);
      expect(field("Master password").disabled).toBe(true);
      // No double submit
      await fireEvent.submit(field("Master password").form as HTMLFormElement);
      await flush();
      expect(ipc.argsOf("vault_unlock")).toHaveLength(1);

      fail("Wrong password");
      await flush();
      const alert = screen.getByRole("alert");
      expect(alert.textContent).toBe("Wrong password");
      expect(field("Master password").getAttribute("aria-invalid")).toBe("true");
      expect(field("Master password").getAttribute("aria-describedby")).toContain(alert.id);
      expect(field("Master password").disabled).toBe(false);
      expect(document.activeElement).toBe(field("Master password"));
      expect(button("Unlock")).toBeTruthy();
      expect(app.vault).toBe("locked");
    });

    it("the right password unlocks the vault and loads data", async () => {
      const ipc = mockApi({ ...OPENED, profiles_list: () => [] });
      render(LockScreen);
      await type(field("Master password"), "test-password");
      await fireEvent.click(button("Unlock"));
      await flush();
      expect(ipc.argsOf("vault_unlock")).toEqual([{ password: "test-password" }]);
      expect(app.vault).toBe("unlocked");
      expect(ipc.called("profiles_list")).toBe(true);
      expect(ipc.called("snippets_get")).toBe(true);
    });
  });

  describe("vault reset", () => {
    beforeEach(() => {
      app.vault = "locked";
    });

    async function openReset(): Promise<HTMLDialogElement> {
      await fireEvent.click(button("I forgot my master password"));
      await tick();
      return screen.getByRole("dialog", { name: "Reset vault" }) as HTMLDialogElement;
    }

    it("resets with the confirmation word and switches to the setup screen with empty fields", async () => {
      const ipc = mockApi();
      render(LockScreen);
      await type(field("Master password"), "forgotten-guess");
      const d = await openReset();
      const submit = within(d).getByRole("button", { name: "Reset vault" }) as HTMLButtonElement;
      expect(submit.disabled).toBe(true);
      await type(within(d).getByLabelText(/to confirm/) as HTMLInputElement, "RESET");
      await fireEvent.click(submit);
      await flush();
      expect(ipc.argsOf("vault_reset")).toHaveLength(1);
      expect(d.open).toBe(false);
      expect(screen.getByRole("heading", { name: "Create a master password" })).toBeTruthy();
      expect(document.activeElement).toBe(field("Master password"));
      expect(field("Master password").value).toBe("");
    });

    it("Cancel does not reset and the lock screen stays; Esc closes the reset dialog but not the lock screen", async () => {
      const ipc = mockApi();
      render(LockScreen);
      const d = await openReset();
      await fireEvent.click(within(d).getByRole("button", { name: "Cancel" }));
      await tick();
      expect(d.open).toBe(false);
      expect(ipc.called("vault_reset")).toBe(false);
      expect(screen.getByRole("heading", { name: "Vault locked" })).toBeTruthy();

      await openReset();
      await fireEvent.keyDown(document.body, { key: "Escape" });
      await tick();
      expect(d.open).toBe(false);
      expect(lock().open).toBe(true);
      expect(ipc.called("vault_reset")).toBe(false);
    });
  });

  describe("open from backup", () => {
    const AT = new Date(2026, 4, 3, 14, 5).getTime();
    const tryPassword = async (error = "err.vault.wrongPassword", backupAt: number | null = AT, more = {}) => {
      app.vault = "locked";
      const ipc = mockApi({
        ...OPENED,
        vault_unlock: () => Promise.reject(error),
        vault_status: () => ({ exists: true, unlocked: false, legacyProfiles: false, ...(backupAt ? { backupAt } : {}) }),
        ...more,
      });
      render(LockScreen);
      expect(screen.queryByRole("button", { name: "Open from backup" })).toBeNull();
      await type(field("Master password"), "some-password");
      await fireEvent.click(button("Unlock"));
      await flush();
      return ipc;
    };
    const dialog = () => screen.getByRole("dialog", { name: "Open from backup" }) as HTMLDialogElement;

    it("is offered after a wrong password, with its date, and says what may differ", async () => {
      await tryPassword();
      expect(screen.getByRole("status").textContent).toContain("you can open the backup from May 3, 2026");
      expect(document.activeElement).toBe(field("Master password"));
      const offer = button("Open from backup");
      expect(document.getElementById(offer.getAttribute("aria-describedby")!)!.textContent).toContain("May 3, 2026");
      await fireEvent.click(offer);
      await flush();
      expect(isModal(dialog())).toBe(true);
      const text = dialog().textContent!;
      expect(text).toContain("May 3, 2026");
      expect(text).toContain("It may be older");
      expect(text).toContain("you may need the previous one");
      expect(text).not.toMatch(/damage|corrupt/i);
      expectAccessibleNames(dialog());
    });

    it("is not offered without a backup or for another error", async () => {
      await tryPassword("err.vault.wrongPassword", null);
      expect(screen.queryByRole("button", { name: "Open from backup" })).toBeNull();
      clearMocks();
      document.body.innerHTML = "";
      const ipc = await tryPassword("err.vault.unknownFormat");
      expect(screen.queryByRole("button", { name: "Open from backup" })).toBeNull();
      expect(ipc.called("vault_status")).toBe(false);
    });

    it("needs a password; a wrong one is shown on the field, the right one unlocks and says the backup is open", async () => {
      let fail = true;
      const ipc = await tryPassword(undefined, undefined, {
        vault_unlock_backup: () => (fail ? Promise.reject("err.vault.wrongPassword") : true),
      });
      await fireEvent.click(button("Open from backup"));
      await flush();
      const pw = within(dialog()).getByLabelText("Master password") as HTMLInputElement;
      const submit = within(dialog()).getByRole("button", { name: "Open from backup" }) as HTMLButtonElement;
      expect(submit.disabled).toBe(true);
      await type(pw, "wrong");
      await fireEvent.submit(pw.form!);
      await flush();
      expect(within(dialog()).getByRole("alert").textContent).toBe("Wrong master password");
      expect(pw.value).toBe("");
      expect(document.activeElement).toBe(pw);
      expect(app.vault).toBe("locked");
      fail = false;
      await type(pw, "old-password");
      await fireEvent.submit(pw.form!);
      await flush();
      expect(ipc.argsOf("vault_unlock_backup")).toEqual([{ password: "wrong" }, { password: "old-password" }]);
      expect(app.vault).toBe("unlocked");
      expect(toasts.at(-1)).toMatchObject({ kind: "info", message: expect.stringContaining("Opened the backup from May 3, 2026") });
    });

    it("says nothing about a backup when the password opened the vault itself; Esc only closes the dialog", async () => {
      toasts.length = 0;
      await tryPassword(undefined, undefined, { vault_unlock_backup: () => false });
      await fireEvent.click(button("Open from backup"));
      await flush();
      const d = dialog();
      d.close();
      await flush();
      expect(d.open).toBe(false);
      expect(lock().open).toBe(true);
      await fireEvent.click(button("Open from backup"));
      await flush();
      const pw = within(dialog()).getByLabelText("Master password") as HTMLInputElement;
      await type(pw, "right");
      await fireEvent.submit(pw.form!);
      await flush();
      expect(app.vault).toBe("unlocked");
      expect(toasts).toEqual([]);
    });
  });

  it("accessible names (setup and locked)", async () => {
    mockApi();
    app.vault = "setup";
    render(LockScreen);
    await tick();
    expectAccessibleNames(document.body);
    app.vault = "locked";
    await tick();
    expectAccessibleNames(document.body);
  });
});

describe("LockScreen — keychain unlock", () => {
  it("button is hidden without the flag; with it, unlocks via the keychain", async () => {
    app.vault = "locked";
    const ipc = mockApi({ vault_unlock_remembered: () => undefined, profiles_list: () => [], snippets_get: () => [] });
    remember.on = false;
    const { unmount } = render(LockScreen);
    expect(screen.queryByRole("button", { name: "Unlock with system keychain" })).toBeNull();
    unmount();
    remember.on = true;
    render(LockScreen);
    await fireEvent.click(screen.getByRole("button", { name: "Unlock with system keychain" }));
    await flush();
    expect(ipc.called("vault_unlock_remembered")).toBe(true);
    expect(app.vault).toBe("unlocked");
    remember.on = false;
  });

  it("button is hidden if locked during the session (master password required)", () => {
    app.vault = "locked";
    mockApi();
    remember.on = true;
    remember.lockedInSession = true;
    render(LockScreen);
    expect(screen.queryByRole("button", { name: "Unlock with system keychain" })).toBeNull();
    remember.on = false;
    remember.lockedInSession = false;
  });
});

