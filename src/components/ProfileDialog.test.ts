import { fireEvent, cleanup, render, screen, within } from "@testing-library/svelte";
import { open as openFile } from "@tauri-apps/plugin-dialog";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Profile } from "../lib/api";
import { app } from "../lib/app.svelte";
import { loadLocale, t } from "../lib/i18n.svelte";
import { settings } from "../lib/settings.svelte";
import { toasts } from "../lib/toast.svelte";
import { flushClipboard, TOTP_CLEAR_MS } from "../lib/clipboard.svelte";
import ProfileDialog from "./ProfileDialog.svelte";
import { clearMocks, expectAccessibleNames, flush, mockApi } from "./test-utils";

// settings.svelte.ts uses matchMedia at module load; jsdom lacks it
vi.hoisted(() => {
  window.matchMedia ??= ((q: string) =>
    ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList);
});
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));

const prof = (o: Partial<Profile> & { id: string }): Profile => ({
  name: o.id,
  group: null,
  host: `${o.id}.example.com`,
  port: 22,
  username: "root",
  auth: "password",
  keyPath: null,
  jumpProfileId: null,
  hasSecret: false,
  ...o,
});

const field = (label: string | RegExp) => screen.getByLabelText(label) as HTMLInputElement;
const type = (label: string | RegExp, value: string) => fireEvent.input(field(label), { target: { value } });
const btn = (name: string | RegExp) => screen.getByRole("button", { name });
const submit = async () => {
  await fireEvent.click(btn("Save"));
  await flush();
};
const dialogOpen = () => (document.querySelector("dialog") as HTMLDialogElement).open;

async function fillValid(): Promise<void> {
  await type("Name", "  Web  ");
  await type("Host", " web.example.com ");
  await type("Port", "2222");
  await type("Username", " deploy ");
}

let api: ReturnType<typeof mockApi>;
let savedProfile: Profile;

beforeEach(() => {
  app.profiles = [];
  app.editor = null;
  toasts.length = 0;
  vi.mocked(openFile).mockReset();
  savedProfile = prof({ id: "new-id", name: "Web" });
  api = mockApi({
    profile_save: () => savedProfile,
    profiles_list: () => [savedProfile],
  });
});
afterEach(() => clearMocks());

describe("ProfileDialog — new session", () => {
  it("title and defaults: port 22, Password selected, no jump host", () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    expect(screen.getByRole("dialog", { name: "New SSH session" })).toBeTruthy();
    expect(field("Port").value).toBe("22");
    expect(btn("Password").getAttribute("aria-pressed")).toBe("true");
    expect(btn("Private key").getAttribute("aria-pressed")).toBe("false");
    expect((screen.getByLabelText("Jump host (ProxyJump)") as HTMLSelectElement).value).toBe("");
    expect(screen.queryByText("Password saved in vault")).toBeNull();
  });

  it("no errors on an empty form; Save shows required-field errors and does not save", async () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    expect(screen.queryByText("Name is required")).toBeNull();
    await submit();
    expect(screen.getByText("Name is required")).toBeTruthy();
    expect(screen.getByText("Host is required")).toBeTruthy();
    expect(screen.getByText("Username is required")).toBeTruthy();
    expect(field("Name").getAttribute("aria-invalid")).toBe("true");
    expect(field("Name").getAttribute("aria-describedby")).toBe("pf-name-err");
    expect(field("Port").getAttribute("aria-invalid")).toBe("false");
    expect(api.called("profile_save")).toBe(false);
    expect(dialogOpen()).toBe(true);
  });

  it("a pasted, percent-encoded WebDAV base path is decoded once; a saved one is left alone", async () => {
    const saved = prof({ id: "dav", name: "Cloud", protocol: "webdavs", host: "cloud.example.com", port: 443, webdavPath: "/dav/100%25" });
    const { unmount } = render(ProfileDialog, { profile: saved, onclose: vi.fn() });
    await type("Name", "Cloud 2");
    await submit();
    expect(api.argsOf("profile_save")[0].profile).toMatchObject({ name: "Cloud 2", webdavPath: "/dav/100%25" });
    unmount();
    for (const [typed, path] of [
      ["/remote.php/dav/files/ann%40example.com/My%20Files", "/remote.php/dav/files/ann@example.com/My Files"],
      ["/dav/50%", "/dav/50%"],
    ]) {
      const dialog = render(ProfileDialog, { profile: saved, onclose: vi.fn() });
      await type("Base path (optional)", typed);
      await submit();
      expect(api.argsOf("profile_save").at(-1)!.profile).toMatchObject({ webdavPath: path });
      dialog.unmount();
    }
  });

  it("whitespace-only fields count as empty; spaces in the host are rejected", async () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await type("Name", "   ");
    await type("Host", "a b");
    await type("Username", "  ");
    await submit();
    expect(screen.getByText("Name is required")).toBeTruthy();
    expect(screen.getByText("Host address cannot contain spaces")).toBeTruthy();
    expect(screen.getByText("Username is required")).toBeTruthy();
    expect(api.called("profile_save")).toBe(false);
  });

  it.each([
    ["0", true],
    ["65536", true],
    ["", true],
    ["1.5", true],
    ["1", false],
    ["65535", false],
  ])("port %j → error: %s", async (value, invalid) => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fillValid();
    await type("Port", value);
    const port = field("Port");
    await submit();
    expect(!!screen.queryByText("Port must be between 1 and 65535")).toBe(invalid);
    expect(port.getAttribute("aria-invalid")).toBe(String(invalid));
    expect(api.called("profile_save")).toBe(!invalid);
    if (!invalid) expect(api.argsOf("profile_save")[0].profile).toMatchObject({ port: Number(value) });
  });

  it.each([
    ["", null],
    ["0", 0],
    ["5", 5],
    ["3600", 3600],
    ["3", undefined],
    ["3601", undefined],
  ])("keepalive %j → saved: %s (undefined = error)", async (value, expected) => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fillValid();
    await type(/KeepAlive/, value);
    await submit();
    expect(api.called("profile_save")).toBe(expected !== undefined);
    if (expected !== undefined) expect(api.argsOf("profile_save")[0].profile).toMatchObject({ keepaliveSecs: expected });
    else expect(field(/KeepAlive/).getAttribute("aria-invalid")).toBe("true");
  });

  it("the message goes away once the error is fixed", async () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await submit();
    await type("Name", "x");
    expect(screen.queryByText("Name is required")).toBeNull();
    expect(field("Name").getAttribute("aria-invalid")).toBe("false");
  });

  it("changing the auth method shows/hides the related fields", async () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    // Password
    expect(screen.queryByLabelText("Private key file")).toBeNull();
    expect(screen.getByRole("checkbox", { name: "Save password to vault" })).toBeTruthy();

    await fireEvent.click(btn("Private key"));
    expect(btn("Private key").getAttribute("aria-pressed")).toBe("true");
    expect(btn("Password").getAttribute("aria-pressed")).toBe("false");
    expect(field("Private key file")).toBeTruthy();
    expect(within(field("Private key file").parentElement!).getByRole("button", { name: "Browse" })).toBeTruthy();
    const cb = screen.getByRole("checkbox", { name: "Save key passphrase to vault" });
    await fireEvent.click(cb);
    expect(field("Key passphrase").type).toBe("password");

    await fireEvent.click(btn("SSH agent"));
    expect(screen.queryByLabelText("Private key file")).toBeNull();
    expect(screen.queryByRole("checkbox", { name: /to vault/ })).toBeNull();
    expect(screen.queryByLabelText(/password|passphrase/i)).toBeNull();
    expect(screen.getByText("Keys from the running SSH agent are used, then unencrypted default keys in ~/.ssh.")).toBeTruthy();

    await fireEvent.click(btn("Password"));
    expect(screen.queryByText("Keys from the running SSH agent are used, then unencrypted default keys in ~/.ssh.")).toBeNull();
    expect(field("Password").type).toBe("password");
  });

  it("the file path is required when private key is selected", async () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fillValid();
    await fireEvent.click(btn("Private key"));
    await submit();
    expect(screen.getByText("Private key file is required")).toBeTruthy();
    expect(field("Private key file").getAttribute("aria-invalid")).toBe("true");
    expect(api.called("profile_save")).toBe(false);
  });

  it("Browse: the chosen path is written to the field; cancelling leaves it unchanged", async () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fireEvent.click(btn("Private key"));
    const browseKey = () => within(field("Private key file").parentElement!).getByRole("button", { name: "Browse" });
    vi.mocked(openFile).mockResolvedValueOnce("/home/alice/.ssh/id_ed25519");
    await fireEvent.click(browseKey());
    await flush();
    expect(openFile).toHaveBeenCalledWith({ title: "Choose private key", multiple: false, directory: false });
    expect(field("Private key file").value).toBe("/home/alice/.ssh/id_ed25519");

    vi.mocked(openFile).mockResolvedValueOnce(null);
    await fireEvent.click(browseKey());
    await flush();
    expect(field("Private key file").value).toBe("/home/alice/.ssh/id_ed25519");
  });

  it("a Browse error is shown as a toast", async () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fireEvent.click(btn("Private key"));
    vi.mocked(openFile).mockRejectedValueOnce("permission denied");
    await fireEvent.click(within(field("Private key file").parentElement!).getByRole("button", { name: "Browse" }));
    await flush();
    expect(toasts.map((t) => [t.kind, t.message])).toEqual([["error", "permission denied"]]);
  });

  it("save: profile_save gets the full trimmed object; then the list reloads, onsaved is called and the dialog closes", async () => {
    const onsaved = vi.fn();
    const onclose = vi.fn();
    render(ProfileDialog, { profile: null, onsaved, onclose });
    await fillValid();
    await type("Group", "   ");
    await submit();
    expect(api.argsOf("profile_save")).toEqual([
      {
        profile: {
          id: "",
          name: "Web",
          group: null,
          protocol: "ssh",
          host: "web.example.com",
          port: 2222,
          username: "deploy",
          auth: "password",
          keyPath: null,
          certPath: null,
          proxy: null,
          jumpProfileId: null,
          color: null,
          favorite: false,
          startupCommand: null,
          forwardAgent: false,
          forwardX11: false,
          forwardX11Trusted: false,
          keepaliveSecs: null,
          compression: false,
          ftpActive: false,
          autoLog: false,
          followCwd: false,
          tags: [],
          notes: "",
          tunnels: [],
        },
      },
    ]);
    expect(api.called("secret_set")).toBe(false);
    expect(api.called("profiles_list")).toBe(true);
    expect(app.profiles).toEqual([savedProfile]);
    expect(onsaved).toHaveBeenCalledWith(savedProfile);
    expect(onclose).toHaveBeenCalledTimes(1);
    expect(dialogOpen()).toBe(false);
    expect(toasts.map((t) => t.message)).toContain("Session saved");
  });

  it("save: key method, group and jump host are in the payload", async () => {
    app.profiles = [prof({ id: "bastion", name: "Bastion" })];
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fillValid();
    await type("Group", " Prod ");
    await fireEvent.change(screen.getByLabelText("Jump host (ProxyJump)"), { target: { value: "bastion" } });
    await fireEvent.click(btn("Private key"));
    await type("Private key file", " ~/.ssh/id_rsa ");
    await submit();
    expect(api.argsOf("profile_save")[0].profile).toEqual({
      id: "",
      name: "Web",
      group: "Prod",
      protocol: "ssh",
      host: "web.example.com",
      port: 2222,
      username: "deploy",
      auth: "key",
      keyPath: "~/.ssh/id_rsa",
      certPath: null,
      proxy: null,
      jumpProfileId: "bastion",
      color: null,
      favorite: false,
      startupCommand: null,
      forwardAgent: false,
      forwardX11: false,
      forwardX11Trusted: false,
      keepaliveSecs: null,
      compression: false,
      ftpActive: false,
      autoLog: false,
      followCwd: false,
      tags: [],
      notes: "",
      tunnels: [],
    });
  });

  it("X11: the trusted option only shows when X11 is on; both are saved, and trusted is dropped when X11 is off", async () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fillValid();
    expect(screen.queryByLabelText("Trusted X11 forwarding (-Y)")).toBeNull();
    await fireEvent.click(field("Forward X11 (-X)"));
    await fireEvent.click(field("Trusted X11 forwarding (-Y)"));
    await submit();
    expect(api.argsOf("profile_save")[0].profile).toMatchObject({ forwardX11: true, forwardX11Trusted: true });

    clearMocks();
    api = mockApi({ profile_save: () => savedProfile, profiles_list: () => [savedProfile] });
    render(ProfileDialog, { profile: prof({ id: "x1", forwardX11: true, forwardX11Trusted: true }), onclose: vi.fn() });
    await fireEvent.click(screen.getAllByLabelText("Forward X11 (-X)").at(-1)!);
    await submit();
    expect(api.argsOf("profile_save")[0].profile).toMatchObject({ forwardX11: false, forwardX11Trusted: false });
  });

  it("X11 on Windows: ticking -X preselects -Y (still uncheckable) with the Windows help; on Linux it does not", async () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fillValid();
    expect(screen.getByRole("group", { name: "Forward X11 (-X)" })).toBeTruthy();
    await fireEvent.click(field("Forward X11 (-X)"));
    expect(screen.getByText("X server needed; on Windows default 127.0.0.1:0.0, see Settings.")).toBeTruthy();
    expect((field("Trusted X11 forwarding (-Y)") as HTMLInputElement).checked).toBe(false);
    expect(screen.getByText(/full access to your display/)).toBeTruthy();

    cleanup();
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fillValid();
    await fireEvent.click(field("Forward X11 (-X)"));
    const trusted = field("Trusted X11 forwarding (-Y)") as HTMLInputElement;
    expect(trusted.checked).toBe(true);
    expect(screen.getByText(/Most Windows X servers only work in trusted mode/)).toBeTruthy();
    await fireEvent.click(trusted);
    expect(trusted.checked).toBe(false);
    platform.mockRestore();
  });

  it("keyPath is sent as null after switching away from the key method", async () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fillValid();
    await fireEvent.click(btn("Private key"));
    await type("Private key file", "/k");
    await fireEvent.click(btn("SSH agent"));
    await submit();
    expect(api.argsOf("profile_save")[0].profile).toMatchObject({ auth: "agent", keyPath: null });
  });

  it("with save to vault checked, the password goes to secret_set with the saved profile id", async () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fillValid();
    await fireEvent.click(screen.getByRole("checkbox", { name: "Save password to vault" }));
    await type("Password", "test-password");
    await submit();
    expect(api.argsOf("secret_set")).toEqual([{ profileId: "new-id", secret: "test-password" }]);
  });

  it.each([
    ["save to vault is unchecked", () => fireEvent.click(screen.getByRole("checkbox", { name: "Save password to vault" }))],
    ["SSH agent is selected", () => fireEvent.click(btn("SSH agent"))],
  ])("secret_set is not called when, after typing a password, %s", async (_, after) => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fillValid();
    await fireEvent.click(screen.getByRole("checkbox", { name: "Save password to vault" }));
    await type("Password", "test-password");
    await after();
    expect(screen.queryByLabelText("Password")).toBeNull();
    await submit();
    expect(api.called("profile_save")).toBe(true);
    expect(api.called("secret_set")).toBe(false);
  });

  it("profile_save error: a toast is shown, the dialog stays open and Save is enabled again", async () => {
    const onsaved = vi.fn();
    api = mockApi({
      profile_save: () => {
        throw "Name already in use";
      },
    });
    render(ProfileDialog, { profile: null, onsaved, onclose: vi.fn() });
    await fillValid();
    await submit();
    expect(toasts.map((t) => [t.kind, t.message])).toEqual([["error", "Name already in use"]]);
    expect(onsaved).not.toHaveBeenCalled();
    expect(dialogOpen()).toBe(true);
    expect((btn("Save") as HTMLButtonElement).disabled).toBe(false);
  });

  it("if saving the password fails, a retry updates the same profile (no duplicate)", async () => {
    let fail = true;
    api = mockApi({
      profile_save: () => savedProfile,
      profiles_list: () => [savedProfile],
      secret_set: () => {
        if (fail) throw "vault error";
      },
    });
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fillValid();
    await fireEvent.click(screen.getByRole("checkbox", { name: "Save password to vault" }));
    await type("Password", "pw");
    await submit();
    expect(dialogOpen()).toBe(true);
    fail = false;
    await submit();
    expect(api.argsOf("profile_save").map((a) => (a.profile as Profile).id)).toEqual(["", "new-id"]);
    expect(api.argsOf("secret_set")).toEqual([
      { profileId: "new-id", secret: "pw" },
      { profileId: "new-id", secret: "pw" },
    ]);
    expect(dialogOpen()).toBe(false);
  });

  it("Save is disabled while pending", async () => {
    let release!: (p: Profile) => void;
    api = mockApi({ profile_save: () => new Promise<Profile>((r) => (release = r)), profiles_list: () => [] });
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fillValid();
    await submit();
    expect((btn("Save") as HTMLButtonElement).disabled).toBe(true);
    release(savedProfile);
    await flush();
    expect(dialogOpen()).toBe(false);
  });

  it("a draft (quick connect) fills the fields but saves as a new session", async () => {
    render(ProfileDialog, {
      profile: null,
      draft: { id: "ignored", host: "h.example", port: 2200, username: "u", name: "h" },
      onclose: vi.fn(),
    });
    expect(screen.getByRole("dialog", { name: "New SSH session" })).toBeTruthy();
    expect(field("Host").value).toBe("h.example");
    expect(field("Port").value).toBe("2200");
    await submit();
    expect(api.argsOf("profile_save")[0].profile).toMatchObject({ id: "", host: "h.example", port: 2200, username: "u" });
  });

  it("tags: Enter and comma add chips, duplicates are skipped, Backspace removes the last; notes are saved", async () => {
    app.profiles = [prof({ id: "o", tags: ["prod", "db"] })];
    render(ProfileDialog, {
      profile: null,
      draft: { name: "Copy", host: "192.0.2.7", username: "u", tags: ["web"], notes: "Old note" },
      onclose: vi.fn(),
    });
    const input = field("Tags");
    const chips = () => [...document.querySelectorAll("[data-tag]")].map((e) => e.textContent?.trim());
    expect(chips()).toEqual(["web"]);
    // Suggestions come from other profiles' tags, minus the ones already on this profile
    expect([...document.querySelectorAll("#pf-tag-list option")].map((o) => (o as HTMLOptionElement).value)).toEqual(["db", "prod"]);
    await fireEvent.input(input, { target: { value: " prod " } });
    await fireEvent.keyDown(input, { key: "Enter" });
    await fireEvent.input(input, { target: { value: "WEB, api, ca" } });
    expect(chips()).toEqual(["web", "prod", "api"]);
    expect(input.value).toBe(" ca");
    await fireEvent.keyDown(input, { key: "," });
    await fireEvent.keyDown(input, { key: "Backspace" });
    expect(chips()).toEqual(["web", "prod", "api"]);
    await fireEvent.click(btn("Remove tag prod"));
    await fireEvent.input(input, { target: { value: "x".repeat(33) } });
    expect(screen.getByText("A tag can be at most 32 characters.")).toBeTruthy();
    await submit();
    expect(api.called("profile_save")).toBe(false);
    await fireEvent.input(input, { target: { value: "edge" } });
    await type("Notes", "Rack 4\nAsk ops first  ");
    await submit();
    expect(api.argsOf("profile_save")[0].profile).toMatchObject({ tags: ["web", "api", "edge"], notes: "Rack 4\nAsk ops first" });
  });

  it("Cancel closes the dialog without saving", async () => {
    const onclose = vi.fn();
    render(ProfileDialog, { profile: null, onclose });
    await fireEvent.click(btn("Cancel"));
    await tick();
    expect(dialogOpen()).toBe(false);
    expect(onclose).toHaveBeenCalledTimes(1);
    expect(api.called("profile_save")).toBe(false);
  });

  it("FTP active mode: checkbox only for FTP protocols, saved and shown again when editing", async () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    const proto = screen.getByLabelText("Protocol") as HTMLSelectElement;
    expect(screen.queryByLabelText("Always use active mode (PORT)")).toBeNull();
    for (const value of ["ftp", "ftps", "ftpes"]) {
      await fireEvent.change(proto, { target: { value } });
      expect(screen.queryByLabelText("Always use active mode (PORT)")).not.toBeNull();
    }
    await fireEvent.change(proto, { target: { value: "telnet" } });
    expect(screen.queryByLabelText("Always use active mode (PORT)")).toBeNull();

    await fireEvent.change(proto, { target: { value: "ftp" } });
    await fireEvent.click(field("Always use active mode (PORT)"));
    await type("Name", "Files");
    await type("Host", "ftp.example.com");
    await submit();
    expect(api.argsOf("profile_save")[0].profile).toMatchObject({ protocol: "ftp", ftpActive: true });

    clearMocks();
    mockApi({ profiles_list: () => [] });
    render(ProfileDialog, {
      profile: prof({ id: "f1", protocol: "ftp", port: 21, ftpActive: true }),
      onclose: vi.fn(),
    });
    const box = screen.getAllByLabelText("Always use active mode (PORT)").at(-1) as HTMLInputElement;
    expect(box.checked).toBe(true);
    // The advanced section opens because a setting inside it is on
    expect(box.closest("details")?.open).toBe(true);
  });

  it("automatic logging: SSH and Telnet only, warns about unencrypted logs, saved and shown again when editing", async () => {
    const LABEL = "Log sessions automatically";
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    const proto = screen.getByLabelText("Protocol") as HTMLSelectElement;
    expect(field(LABEL).checked).toBe(false);
    expect(field(LABEL).getAttribute("aria-describedby")).toBe("pf-auto-log-help");
    expect(document.getElementById("pf-auto-log-help")?.textContent).toMatch(/stored unencrypted/);
    await fireEvent.change(proto, { target: { value: "ftp" } });
    expect(screen.queryByLabelText(LABEL)).toBeNull();
    await fireEvent.change(proto, { target: { value: "telnet" } });
    await fireEvent.click(field(LABEL));
    await type("Name", "Switch");
    await type("Host", "192.0.2.1");
    await submit();
    expect(api.argsOf("profile_save")[0].profile).toMatchObject({ protocol: "telnet", autoLog: true });

    clearMocks();
    mockApi({ profiles_list: () => [] });
    render(ProfileDialog, { profile: prof({ id: "s1", autoLog: true }), onclose: vi.fn() });
    const box = screen.getAllByLabelText(LABEL).at(-1) as HTMLInputElement;
    expect(box.checked).toBe(true);
    expect(box.closest("details")?.open).toBe(true);
  });

  it("follow the terminal folder: SSH only, saved and shown again when editing", async () => {
    const LABEL = "Follow the terminal folder automatically";
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fillValid();
    expect(field(LABEL).checked).toBe(false);
    expect(document.getElementById("pf-follow-cwd-help")?.textContent).toMatch(/OSC 7/);
    await fireEvent.click(field(LABEL));
    await submit();
    expect(api.argsOf("profile_save")[0].profile).toMatchObject({ protocol: "ssh", followCwd: true });

    clearMocks();
    mockApi({ profiles_list: () => [] });
    render(ProfileDialog, { profile: prof({ id: "s1", followCwd: true }), onclose: vi.fn() });
    const box = screen.getAllByLabelText(LABEL).at(-1) as HTMLInputElement;
    expect(box.checked).toBe(true);
    expect(box.closest("details")?.open).toBe(true);
    await fireEvent.change(screen.getAllByLabelText("Protocol").at(-1)!, { target: { value: "telnet" } });
    expect(screen.queryByLabelText(LABEL)).toBeNull();
  });

  it("Telnet: the user name of an older import is shown as the one to send, and saved only with the form", async () => {
    const api = mockApi({ profiles_list: () => [], profile_save: (a) => a.profile });
    render(ProfileDialog, { profile: prof({ id: "t1", protocol: "telnet", port: 23, username: "alice" }), onclose: vi.fn() });
    expect((screen.getByLabelText(/NEW-ENVIRON USER/) as HTMLInputElement).value).toBe("alice");
    expect(api.called("profile_save")).toBe(false);
    await submit();
    expect(api.argsOf("profile_save")[0].profile).toMatchObject({ username: "", telnet: { ttype: "", user: "alice" } });
  });

  it("expect / auto-respond rules: translated heading, every field named by its rule", async () => {
    render(ProfileDialog, { profile: prof({ id: "s1", expectRules: [{ pattern: "Password:", send: "x", once: true }] }), onclose: vi.fn() });
    expect(screen.getByText("Expect / Auto-respond")).toBeTruthy();
    expect((screen.getByRole("textbox", { name: "Rule 1: text to wait for" }) as HTMLInputElement).value).toBe("Password:");
    expect(screen.getByRole("textbox", { name: "Rule 1: text to send" }).getAttribute("placeholder")).toBe("Send (e.g. enable\\r)");
    const once = screen.getByRole("checkbox", { name: "Rule 1: respond only once per session" }) as HTMLInputElement;
    expect(once.checked).toBe(true);
    expect(once.closest("label")?.getAttribute("title")).toBe("Respond only once per session");
    await fireEvent.click(screen.getByRole("button", { name: "Remove rule 1" }));
    expect(screen.queryByRole("textbox", { name: "Rule 1: text to wait for" })).toBeNull();
  });

  it("switching the protocol to FTP / Telnet updates the default port and saves the protocol", async () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    const proto = screen.getByLabelText("Protocol") as HTMLSelectElement;
    expect(field("Port").value).toBe("22");

    await fireEvent.change(proto, { target: { value: "ftp" } });
    expect(field("Port").value).toBe("21");
    await type("Name", "File Server");
    await type("Host", "ftp.example.com");
    await submit();
    expect(api.argsOf("profile_save")[0].profile).toMatchObject({
      name: "File Server",
      protocol: "ftp",
      host: "ftp.example.com",
      port: 21,
      auth: "password",
      ftpActive: false,
    });

    clearMocks();
    api = mockApi({
      profile_save: () => prof({ id: "t1", name: "Switch", protocol: "telnet", port: 23 }),
      profiles_list: () => [],
    });
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    const proto2 = screen.getAllByLabelText("Protocol").at(-1) as HTMLSelectElement;
    await fireEvent.change(proto2, { target: { value: "telnet" } });
    expect((screen.getAllByLabelText("Port").at(-1) as HTMLInputElement).value).toBe("23");
    await fireEvent.input(screen.getAllByLabelText("Name").at(-1)!, { target: { value: "Switch" } });
    await fireEvent.input(screen.getAllByLabelText("Host").at(-1)!, { target: { value: "192.0.2.1" } });
    await fireEvent.click(screen.getAllByRole("button", { name: "Save" }).at(-1)!);
    await flush();
    expect(api.argsOf("profile_save")[0].profile).toMatchObject({
      name: "Switch",
      protocol: "telnet",
      host: "192.0.2.1",
      port: 23,
    });
  });

  it("accessibility: all controls are named (password and key views)", async () => {
    app.profiles = [prof({ id: "a" })];
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fireEvent.click(screen.getByRole("checkbox", { name: "Save password to vault" }));
    expectAccessibleNames(document.body);
    await fireEvent.click(btn("Private key"));
    expectAccessibleNames(document.body);
  });
});

describe("ProfileDialog — group picker", () => {
  const box = () => screen.getByRole("combobox", { name: "Group" }) as HTMLInputElement;
  const optionNames = () => within(screen.getByRole("listbox")).getAllByRole("option").map((o) => o.textContent?.trim());

  beforeEach(() => {
    app.profiles = [prof({ id: "a", group: "Prod" }), prof({ id: "b", group: "Dev" }), prof({ id: "c", group: "Prod" })];
  });

  it("opens with arrow keys, Enter selects without submitting the form; Esc closes only the list", async () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    expect(box().getAttribute("aria-expanded")).toBe("false");
    await fireEvent.keyDown(box(), { key: "ArrowDown" });
    expect(box().getAttribute("aria-expanded")).toBe("true");
    expect(optionNames()).toEqual(["No group", "Dev", "Prod"]);
    expect(box().getAttribute("aria-controls")).toBe(screen.getByRole("listbox").id);
    await fireEvent.keyDown(box(), { key: "ArrowDown" });
    expect(box().getAttribute("aria-activedescendant")).toBe(screen.getByRole("option", { name: "Dev" }).id);
    expect(screen.getByRole("option", { name: "Dev" }).getAttribute("aria-selected")).toBe("true");
    await fireEvent.keyDown(box(), { key: "Enter" });
    expect(box().value).toBe("Dev");
    expect(box().getAttribute("aria-expanded")).toBe("false");
    expect(api.called("profile_save")).toBe(false);

    await fireEvent.keyDown(box(), { key: "ArrowUp" });
    // Esc closes the open list; its default is prevented so the dialog stays open
    expect(await fireEvent.keyDown(box(), { key: "Escape" })).toBe(false);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(dialogOpen()).toBe(true);
  });

  it("stays open while its own list scrolls; a scroll elsewhere closes it", async () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fireEvent.click(box());
    await fireEvent.scroll(screen.getByRole("listbox"));
    expect(screen.queryByRole("listbox")).toBeTruthy();
    await fireEvent.scroll(document.querySelector("dialog")!);
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("Enter that ends an IME composition neither picks a group nor adds the tag", async () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fireEvent.input(box(), { target: { value: "pro" } });
    await fireEvent.keyDown(box(), { key: "Enter", isComposing: true });
    expect(box().value).toBe("pro");
    expect(screen.queryByRole("listbox")).toBeTruthy();
    await type("Tags", "web");
    await fireEvent.keyDown(field("Tags"), { key: "Enter", isComposing: true });
    expect(field("Tags").value).toBe("web");
  });

  it("typing filters case-insensitively; offers to create a new group and saves it", async () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fireEvent.input(box(), { target: { value: "pro" } });
    expect(optionNames()).toEqual(["No group", "Prod", 'Create group "pro"']);
    // The first match is active: Enter selects it
    expect(screen.getByRole("option", { name: "Prod" }).getAttribute("aria-selected")).toBe("true");
    await fireEvent.input(box(), { target: { value: "prod" } });
    expect(optionNames()).toEqual(["No group", "Prod"]);
    await fireEvent.input(box(), { target: { value: "Staging" } });
    expect(optionNames()).toEqual(["No group", 'Create group "Staging"']);
    await fireEvent.keyDown(box(), { key: "Enter" });
    expect(box().value).toBe("Staging");
    // Mouse selection: No group clears the field
    await fireEvent.click(box());
    await fireEvent.click(screen.getByRole("option", { name: "No group" }));
    expect(box().value).toBe("");
    await fireEvent.click(box());
    await fireEvent.click(screen.getByRole("option", { name: "Prod" }));
    expect(box().value).toBe("Prod");
    await fireEvent.blur(box());
    expect(screen.queryByRole("listbox")).toBeNull();

    await fillValid();
    await submit();
    expect((api.argsOf("profile_save")[0] as { profile: Profile }).profile.group).toBe("Prod");
  });
});

describe("ProfileDialog — jump host list", () => {
  const options = () =>
    [...(screen.getByLabelText("Jump host (ProxyJump)") as HTMLSelectElement).options].map((o) => o.value);

  it("the profile itself and profiles that would form a cycle are not listed (multi-hop is supported)", () => {
    const self = prof({ id: "self" });
    app.profiles = [self, prof({ id: "a" }), prof({ id: "b", jumpProfileId: "a" }), prof({ id: "c", jumpProfileId: "self" })];
    render(ProfileDialog, { profile: self, onclose: vi.fn() });
    expect(options()).toEqual(["", "a", "b"]);
    expect(screen.getByRole("option", { name: "a (root@a.example.com)" })).toBeTruthy();
  });

  it("the currently selected jump host stays listed even if it later started using a jump host", () => {
    const self = prof({ id: "self", jumpProfileId: "b" });
    app.profiles = [self, prof({ id: "a" }), prof({ id: "b", jumpProfileId: "a" })];
    render(ProfileDialog, { profile: self, onclose: vi.fn() });
    expect(options()).toEqual(["", "a", "b"]);
    expect((screen.getByLabelText("Jump host (ProxyJump)") as HTMLSelectElement).value).toBe("b");
  });

  it("a profile that is another's jump host can still pick a jump host (except cycles)", async () => {
    const self = prof({ id: "self", jumpProfileId: "a" });
    app.profiles = [self, prof({ id: "a" }), prof({ id: "child", jumpProfileId: "self" })];
    api = mockApi({ profile_save: () => self, profiles_list: () => app.profiles });
    render(ProfileDialog, { profile: self, onclose: vi.fn() });
    const sel = screen.getByLabelText("Jump host (ProxyJump)") as HTMLSelectElement;
    expect(sel.disabled).toBe(false);
    expect(options()).toEqual(["", "a"]);
    await submit();
    expect(api.argsOf("profile_save")[0].profile).toMatchObject({ id: "self", jumpProfileId: "a" });
  });
});

describe("ProfileDialog — editing", () => {
  const existing = prof({
    id: "p1",
    name: "DB",
    group: "Prod",
    host: "db.example.com",
    port: 2022,
    username: "admin",
    auth: "key",
    keyPath: "/k/id",
    hasSecret: true,
  });

  it("changing the sign-in method says that the saved password goes away", async () => {
    app.profiles = [existing];
    render(ProfileDialog, { profile: existing, onclose: vi.fn() });
    expect(screen.getByText("Password saved in vault")).toBeTruthy();
    await fireEvent.click(btn("Password"));
    expect(screen.getByText(/The saved password will be removed/)).toBeTruthy();
    expect(screen.queryByText("Password saved in vault")).toBeNull();
    await fireEvent.click(btn("Private key"));
    expect(screen.getByText("Password saved in vault")).toBeTruthy();
  });

  it("an S3 endpoint without a scheme is saved as HTTPS", async () => {
    const s3 = prof({ id: "s3", name: "Files", protocol: "s3", port: 443, s3: { endpoint: "https://a.example", region: "us-east-1", bucket: null, pathStyle: false } });
    savedProfile = s3;
    render(ProfileDialog, { profile: s3, onclose: vi.fn() });
    await type("Endpoint URL", "minio.local:9000");
    await submit();
    expect(api.argsOf("profile_save").at(-1)).toMatchObject({ profile: { s3: { endpoint: "https://minio.local:9000" }, host: "minio.local", port: 9000 } });
  });

  it("a profile can connect directly although its group has a jump host", async () => {
    const credentials = await import("../lib/credentials.svelte");
    const jump = prof({ id: "j", name: "bastion" });
    const rdp = prof({ id: "r", name: "PC", group: "prod", protocol: "rdp", port: 3389, rdpGateway: "gw.example.com" });
    app.profiles = [jump, rdp];
    savedProfile = rdp;
    credentials.setCredentials({ identities: [], groupDefaults: { prod: { jumpProfileId: "j" } } });
    try {
      expect(credentials.resolveProfile(rdp).jumpProfileId).toBeNull(); // the gateway replaces it
      expect(credentials.resolveProfile({ ...rdp, rdpGateway: null }).jumpProfileId).toBe("j");
      expect(credentials.resolveProfile({ ...rdp, rdpGateway: null, noJump: true }).jumpProfileId).toBeNull();
      render(ProfileDialog, { profile: rdp, onclose: vi.fn() });
      const select = screen.getByLabelText("Jump host (ProxyJump)") as HTMLSelectElement;
      const direct = [...select.options].find((o) => o.text === "Connect directly (ignore the group's)")!;
      await fireEvent.change(select, { target: { value: direct.value } });
      await submit();
      expect(api.argsOf("profile_save").at(-1)).toMatchObject({ profile: { jumpProfileId: null, noJump: true } });
    } finally {
      credentials.setCredentials({ identities: [], groupDefaults: {} });
    }
  });

  it("title and fields come from the existing profile; saving keeps the same id", async () => {
    savedProfile = existing;
    render(ProfileDialog, { profile: existing, onclose: vi.fn() });
    expect(screen.getByRole("dialog", { name: "Edit session" })).toBeTruthy();
    expect(field("Name").value).toBe("DB");
    expect(field("Group").value).toBe("Prod");
    expect(field("Host").value).toBe("db.example.com");
    expect(field("Port").value).toBe("2022");
    expect(field("Username").value).toBe("admin");
    expect(btn("Private key").getAttribute("aria-pressed")).toBe("true");
    expect(field("Private key file").value).toBe("/k/id");
    await submit();
    expect(api.argsOf("profile_save")).toEqual([
      {
        profile: {
          id: "p1",
          name: "DB",
          group: "Prod",
          protocol: "ssh",
          host: "db.example.com",
          port: 2022,
          username: "admin",
          auth: "key",
          keyPath: "/k/id",
          certPath: null,
          proxy: null,
          jumpProfileId: null,
          color: null,
          favorite: false,
          startupCommand: null,
          forwardAgent: false,
          forwardX11: false,
          forwardX11Trusted: false,
          keepaliveSecs: null,
          compression: false,
          ftpActive: false,
          autoLog: false,
          followCwd: false,
          tags: [],
          notes: "",
          tunnels: [],
        },
      },
    ]);
  });

  it("shows the saved password badge; 2-step confirm calls secret_clear, removes the badge and reloads the list", async () => {
    render(ProfileDialog, { profile: existing, onclose: vi.fn() });
    expect(screen.getByText("Password saved in vault")).toBeTruthy();
    await fireEvent.click(btn("Delete saved password"));
    expect(api.called("secret_clear")).toBe(false);
    await fireEvent.click(within(screen.getByText("Delete saved password?").parentElement!).getByRole("button", { name: "Cancel" }));
    expect(api.called("secret_clear")).toBe(false);
    await fireEvent.click(btn("Delete saved password"));
    await fireEvent.click(btn("Delete"));
    await flush();
    expect(api.argsOf("secret_clear")).toEqual([{ profileId: "p1" }]);
    expect(api.called("profiles_list")).toBe(true);
    expect(screen.queryByText("Password saved in vault")).toBeNull();
    expect(toasts.map((t) => t.message)).toContain("Saved password deleted");
  });

  it("password delete error: the badge stays and the error is reported", async () => {
    mockApi({
      secret_clear: () => {
        throw "vault is locked";
      },
    });
    render(ProfileDialog, { profile: existing, onclose: vi.fn() });
    await fireEvent.click(btn("Delete saved password"));
    await fireEvent.click(btn("Delete"));
    await flush();
    expect(screen.getByText("Delete saved password?")).toBeTruthy();
    expect(toasts.map((t) => [t.kind, t.message])).toEqual([["error", "vault is locked"]]);
  });

  it("Ctrl+S saves the profile; IME composition keys do not", async () => {
    savedProfile = existing;
    render(ProfileDialog, { profile: existing, onclose: vi.fn() });
    await fireEvent.keyDown(window, { key: "s", code: "KeyS", ctrlKey: true, isComposing: true });
    await flush();
    expect(api.called("profile_save")).toBe(false);
    expect(dialogOpen()).toBe(true);
    await fireEvent.keyDown(window, { key: "s", code: "KeyS", ctrlKey: true });
    await flush();
    expect(api.called("profile_save")).toBe(true);
    expect(dialogOpen()).toBe(false);
  });

  it("Save & Connect saves the profile and opens an SSH tab", async () => {
    app.tabs = [];
    app.order = [];
    api = mockApi({
      profile_save: () => savedProfile,
      profiles_list: () => [savedProfile],
      ssh_connect: () => ({ status: "connected", connId: "c-new" }),
    });
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fillValid();
    await fireEvent.click(btn("Save & Connect"));
    await flush();
    expect(api.called("profile_save")).toBe(true);
    expect(api.called("ssh_connect")).toBe(true);
    expect(dialogOpen()).toBe(false);
  });

  it("closing with unsaved changes shows a confirmation warning", async () => {
    const onclose = vi.fn();
    render(ProfileDialog, { profile: null, onclose });
    await type("Name", "Changed");
    await fireEvent.click(btn("Cancel"));
    await tick();
    expect(dialogOpen()).toBe(true);
    expect(screen.getByRole("alert").textContent).toContain("You have unsaved changes");
    await fireEvent.click(btn("Keep editing"));
    expect(screen.queryByRole("alert")).toBeNull();
    await fireEvent.keyDown(document.body, { key: "Escape" });
    await tick();
    expect(dialogOpen()).toBe(true);
    await fireEvent.click(within(screen.getByRole("alert")).getByRole("button", { name: "Discard" }));
    await tick();
    expect(dialogOpen()).toBe(false);
    expect(onclose).toHaveBeenCalledTimes(1);
  });

  it("a double click on X or Cancel does not discard; a separate click does", async () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await type("Name", "Changed");
    for (const name of ["Close", "Cancel"]) {
      await fireEvent.click(btn(name), { detail: 1 });
      await fireEvent.click(btn(name), { detail: 2 });
      expect(dialogOpen()).toBe(true);
      await fireEvent.click(btn("Keep editing"));
    }
    await fireEvent.click(btn("Cancel"), { detail: 1 });
    await fireEvent.click(btn("Cancel"), { detail: 1 });
    expect(dialogOpen()).toBe(false);
  });

  it("a key imported for a saved session replaces the stored one only on Save", async () => {
    const keyed = prof({ id: "p1", name: "Web", auth: "key", keyPath: "/k", hasEmbeddedKey: true });
    savedProfile = keyed;
    vi.mocked(openFile).mockResolvedValue("/home/alice/new_key");
    const first = render(ProfileDialog, { profile: keyed, onclose: vi.fn() });
    const importKey = async () => {
      await fireEvent.click(btn("Import key file"));
      await flush();
      expect(screen.getByText("Private key will be saved to the vault on Save")).toBeTruthy();
    };
    await importKey();
    await fireEvent.click(screen.getAllByRole("button", { name: "Cancel" }).at(-1)!);
    await fireEvent.click(btn("Discard"));
    await flush();
    first.unmount();
    expect(api.called("secret_import_ssh_key_file")).toBe(false);

    render(ProfileDialog, { profile: keyed, onclose: vi.fn() });
    await importKey();
    await submit();
    expect(api.argsOf("secret_import_ssh_key_file")).toEqual([{ profileId: "p1", path: "/home/alice/new_key" }]);
  });

  it("editing after the unsaved changes warning asks again; a second Esc right away discards", async () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    const esc = () => fireEvent.keyDown(document.body, { key: "Escape" });
    await type("Name", "Changed");
    await esc();
    expect(screen.getByRole("alert").textContent).toContain("You have unsaved changes");
    await type("Host", "192.0.2.1");
    expect(screen.queryByRole("alert")).toBeNull();
    await esc();
    expect(dialogOpen()).toBe(true);
    // The password is kept outside the form object
    await fireEvent.click(screen.getByRole("checkbox", { name: "Save password to vault" }));
    await esc();
    await type("Password", "fake-pass");
    await esc();
    expect(dialogOpen()).toBe(true);
    await esc();
    expect(dialogOpen()).toBe(false);
  });

  it("a vault lock keeps the unsaved form without the password; it reopens after unlock and still asks before discarding", async () => {
    const { vaultLocked, vaultOpened } = await import("../lib/app.svelte");
    api = mockApi({ profiles_list: () => [], snippets_get: () => [] });
    const existing = prof({ id: "p1", name: "Web" });
    app.vault = "unlocked";
    app.editor = { profile: existing };
    const first = render(ProfileDialog, { profile: existing, onclose: vi.fn() });
    await type("Host", "198.51.100.7");
    await fireEvent.click(screen.getByRole("checkbox", { name: "Save password to vault" }));
    await type("Password", "test-password");

    vaultLocked();
    first.unmount();
    expect(app.editor).toBeNull();
    await vaultOpened();
    expect(app.editor!.profile).toEqual(existing);
    expect(app.editor!.form).toMatchObject({ id: "p1", host: "198.51.100.7" });
    expect(JSON.stringify(app.editor!.form)).not.toContain("test-password");

    render(ProfileDialog, { profile: existing, onclose: vi.fn() });
    expect(field("Host").value).toBe("198.51.100.7");
    expect(screen.getByRole("checkbox", { name: "Save password to vault" })).toHaveProperty("checked", false);
    expect(screen.queryByLabelText("Password")).toBeNull();
    await fireEvent.click(btn("Cancel"));
    await tick();
    expect(screen.getByRole("alert").textContent).toContain("You have unsaved changes");
  });

  it("a form kept through a lock reopens with its advanced section open when it has advanced fields", async () => {
    const { vaultLocked, vaultOpened } = await import("../lib/app.svelte");
    api = mockApi({ profiles_list: () => [], snippets_get: () => [] });
    app.vault = "unlocked";
    app.editor = { profile: null };
    const first = render(ProfileDialog, { profile: null, onclose: vi.fn() });
    (document.querySelector("details") as HTMLDetailsElement).open = true;
    await type("Startup command", "uptime");
    vaultLocked();
    first.unmount();
    await vaultOpened();
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    expect((document.querySelector("details") as HTMLDetailsElement).open).toBe(true);
    expect(field("Startup command").value).toBe("uptime");
  });

  it("a save in flight when the vault locks does not reopen the saved profile after unlock", async () => {
    const { vaultLocked, vaultOpened } = await import("../lib/app.svelte");
    let resolveSave!: (p: Profile) => void;
    api = mockApi({ profile_save: () => new Promise<Profile>((r) => (resolveSave = r)), profiles_list: () => [], snippets_get: () => [] });
    app.vault = "unlocked";
    app.editor = { profile: null };
    const first = render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fillValid();
    await submit();
    expect(api.called("profile_save")).toBe(true);
    vaultLocked();
    first.unmount();
    resolveSave(prof({ id: "p9", name: "Web" }));
    await flush();
    await vaultOpened();
    expect(app.editor).toBeNull();
  });

  it("a .pub key file shows a warning", async () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fireEvent.click(btn("Private key"));
    await type("Private key file", "~/.ssh/id_ed25519.pub");
    expect(screen.getByRole("status").textContent).toContain(".pub");
  });

  it("save to vault with an empty password gives a validation error", async () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fillValid();
    await fireEvent.click(screen.getByRole("checkbox", { name: "Save password to vault" }));
    await submit();
    expect(api.called("profile_save")).toBe(false);
    expect(screen.getByRole("alert").textContent).toContain("Password is required when saving to vault");
  });

  it("the saved password section is hidden for the SSH agent method", async () => {
    render(ProfileDialog, { profile: existing, onclose: vi.fn() });
    await fireEvent.click(btn("SSH agent"));
    expect(screen.queryByText("Password saved in vault")).toBeNull();
  });

  it("accessibility: edit view", () => {
    render(ProfileDialog, { profile: existing, onclose: vi.fn() });
    expectAccessibleNames(document.body);
  });
});

describe("ProfileDialog — color, favorite, startup command, tunnels, key generator", () => {
  it("more options reach the payload; an invalid tunnel blocks saving and opens the section", async () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fillValid();
    await fireEvent.click(screen.getByRole("radio", { name: "Red (production)" }));
    await fireEvent.click(screen.getByRole("checkbox", { name: "Pin to favorites" }));
    await type("Startup command", "  tmux attach  ");
    await fireEvent.click(btn("Add tunnel"));
    await submit();
    expect(api.called("profile_save")).toBe(false);
    expect(screen.getByText(/Each tunnel needs a valid port/)).toBeTruthy();

    await type("Listen port", "8080");
    await type("Target port", "5432");
    await submit();
    expect(api.argsOf("profile_save")[0].profile).toMatchObject({
      color: "red",
      favorite: true,
      startupCommand: "tmux attach",
      tunnels: [{ kind: "local", bindHost: "127.0.0.1", bindPort: 8080, destHost: "localhost", destPort: 5432 }],
    });
  });

  it("the color radio group is driven by arrow keys; only the selected color is in the tab order", async () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    const radios = screen.getAllByRole("radio");
    expect(radios.map((r) => r.tabIndex)).toEqual(radios.map((_, i) => (i === 0 ? 0 : -1)));
    radios[0].focus();
    await fireEvent.keyDown(radios[0], { key: "ArrowRight" });
    await flush();
    expect(radios[1].getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(radios[1]);
    await fireEvent.keyDown(radios[1], { key: "ArrowLeft" });
    await fireEvent.keyDown(radios[0], { key: "ArrowLeft" });
    await flush();
    expect(radios.at(-1)!.getAttribute("aria-checked")).toBe("true");
  });

  it("extra fields of an existing profile are kept (saving does not drop color and tunnels)", async () => {
    const tunnels = [{ kind: "dynamic" as const, bindHost: "127.0.0.1", bindPort: 1080, destHost: null, destPort: null }];
    render(ProfileDialog, {
      profile: prof({ id: "p1", name: "DB", color: "green", favorite: true, startupCommand: "htop", tunnels }),
      onclose: vi.fn(),
    });
    await submit();
    expect(api.argsOf("profile_save")[0].profile).toMatchObject({ color: "green", favorite: true, startupCommand: "htop", tunnels });
  });

  it("New key: calls ssh_keygen, fills the key path and shows the public key", async () => {
    api = mockApi({
      ssh_keygen: () => ({
        privatePath: "/home/alice/.ssh/id_test",
        publicPath: "/home/alice/.ssh/id_test.pub",
        publicKey: "ssh-ed25519 AAAA test",
        fingerprint: "SHA256:abc",
      }),
    });
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fireEvent.click(btn("Private key"));
    await fireEvent.click(btn("New key"));
    await type("File name", "id_test");
    await fireEvent.click(btn("Create key"));
    await flush();
    expect(api.argsOf("ssh_keygen")).toEqual([{ name: "id_test", keyType: "ed25519", passphrase: null }]);
    expect(field("Private key file").value).toBe("/home/alice/.ssh/id_test");
    expect(screen.getByText("ssh-ed25519 AAAA test")).toBeTruthy();
  });

  it("New key: the type selector sends the key type, switches the default file name and shows a busy state", async () => {
    let finish!: (key: unknown) => void;
    api = mockApi({ ssh_keygen: () => new Promise((resolve) => (finish = resolve)) });
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fireEvent.click(btn("Private key"));
    await fireEvent.click(btn("New key"));
    const keyType = field("Key type");
    expect(keyType.value).toBe("ed25519");
    expect(field("File name").value).toBe("id_xaxa_ed25519");

    await fireEvent.change(keyType, { target: { value: "ecdsa-p256" } });
    expect(field("File name").value).toBe("id_ecdsa");
    await fireEvent.change(keyType, { target: { value: "rsa-4096" } });
    expect(field("File name").value).toBe("id_rsa");
    await type("File name", "id_work");
    await fireEvent.change(keyType, { target: { value: "rsa-3072" } });
    expect(field("File name").value).toBe("id_work");

    await fireEvent.click(btn("Create key"));
    await flush();
    expect(api.argsOf("ssh_keygen")).toEqual([{ name: "id_work", keyType: "rsa-3072", passphrase: null }]);
    const busy = btn("Creating key…");
    expect(busy.getAttribute("aria-busy")).toBe("true");
    expect((busy as HTMLButtonElement).disabled).toBe(true);
    expect(keyType.disabled).toBe(true);

    finish({ privatePath: "/home/alice/.ssh/id_work", publicPath: "/home/alice/.ssh/id_work.pub", publicKey: "ssh-rsa AAAA test", fingerprint: "SHA256:abc" });
    await flush();
    expect(field("Private key file").value).toBe("/home/alice/.ssh/id_work");
    expect(screen.getByText("ssh-rsa AAAA test")).toBeTruthy();
  });

  it("New key: keeps the generator inputs when the auth method changes and comes back", async () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fireEvent.click(btn("Private key"));
    await fireEvent.click(btn("New key"));
    await fireEvent.change(field("Key type"), { target: { value: "ecdsa-p384" } });
    await type("File name", "id_kept");
    await type("Passphrase (optional)", "secret");

    await fireEvent.click(btn("Password"));
    expect(screen.queryByLabelText("Key type")).toBeNull();
    await fireEvent.click(btn("Private key"));

    expect(btn("New key").getAttribute("aria-expanded")).toBe("true");
    expect(field("Key type").value).toBe("ecdsa-p384");
    expect(field("File name").value).toBe("id_kept");
    expect(field("Passphrase (optional)").value).toBe("secret");
  });
});

describe("ProfileDialog — TOTP secret", () => {
  const SECRET = "JBSWY3DPEHPK3PXP";
  const configured = prof({ id: "p1", hasTotp: true });

  it("an entered secret is set after the profile is saved; an empty field sets nothing", async () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fillValid();
    expect(screen.queryByText("TOTP secret saved in vault")).toBeNull();
    expect(screen.getByText(/Base32 secret or otpauth:\/\/ URI/)).toBeTruthy();
    await type("Two-factor (TOTP) secret", SECRET);
    await submit();
    expect(api.argsOf("totp_set")).toEqual([{ profileId: "new-id", secret: SECRET }]);
    expect(api.called("totp_clear")).toBe(false);

    clearMocks();
    api = mockApi({ profile_save: () => savedProfile, profiles_list: () => [savedProfile] });
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await type("Name", "Web");
    await type("Host", "web.example.com");
    await type("Username", "deploy");
    await submit();
    expect(api.called("profile_save")).toBe(true);
    expect(api.called("totp_set")).toBe(false);
  });

  it("an invalid secret keeps the dialog open with the error; the list shows the session, which is saved", async () => {
    api = mockApi({
      profile_save: () => savedProfile,
      profiles_list: () => [savedProfile],
      totp_set: () => {
        throw "err.totp.invalidSecret";
      },
    });
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fillValid();
    await type("Two-factor (TOTP) secret", "not-a-secret");
    await submit();
    expect(dialogOpen()).toBe(true);
    expect(screen.getByRole("alert").textContent).toContain("Invalid TOTP secret");
    expect(app.profiles.map((p) => p.id)).toEqual(["new-id"]);
  });

  it("configured: the secret is not shown; the live code and seconds left are shown and can be copied", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    api = mockApi({ totp_code: () => ({ code: "287082", remainingSecs: 17 }) });
    render(ProfileDialog, { profile: configured, onclose: vi.fn() });
    await flush();
    expect(screen.getByText("TOTP secret saved in vault")).toBeTruthy();
    expect(field("Two-factor (TOTP) secret").value).toBe("");
    expect(screen.getByText("A secret is saved. Enter a new one to replace it.")).toBeTruthy();
    expect(api.argsOf("totp_code")[0]).toEqual({ profileId: "p1" });
    expect(screen.getByText("287082")).toBeTruthy();
    expect(screen.getByText(/17 s left/)).toBeTruthy();
    await fireEvent.click(btn("Copy code"));
    await flush();
    expect(writeText).toHaveBeenCalledExactlyOnceWith("287082");
    Reflect.deleteProperty(navigator, "clipboard");
    expectAccessibleNames(document.body);
  });

  it("a copied code stays out of the clipboard history and is cleared after 30 s", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    api = mockApi({ totp_code: () => ({ code: "287082", remainingSecs: 17 }), clipboard_add: () => [] });
    app.vault = "unlocked";
    const timers = vi.spyOn(globalThis, "setTimeout");
    try {
      render(ProfileDialog, { profile: configured, onclose: vi.fn() });
      await flush();
      await fireEvent.click(btn("Copy code"));
      await flush();
      expect(writeText).toHaveBeenCalledExactlyOnceWith("287082");
      expect(timers.mock.calls.some((c) => c[1] === TOTP_CLEAR_MS)).toBe(true);
      await flushClipboard();
      expect(api.called("clipboard_add")).toBe(false);
    } finally {
      app.vault = "loading";
      Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("2-step remove calls totp_clear, removes the badge and the code", async () => {
    api = mockApi({ totp_code: () => ({ code: "287082", remainingSecs: 17 }), profiles_list: () => [] });
    render(ProfileDialog, { profile: configured, onclose: vi.fn() });
    await flush();
    await fireEvent.click(btn("Delete TOTP secret"));
    expect(api.called("totp_clear")).toBe(false);
    await fireEvent.click(btn("Delete"));
    await flush();
    expect(api.argsOf("totp_clear")).toEqual([{ profileId: "p1" }]);
    expect(screen.queryByText("TOTP secret saved in vault")).toBeNull();
    expect(screen.queryByText("287082")).toBeNull();
    expect(toasts.map((t) => t.message)).toContain("TOTP secret deleted");
  });

  it("only SSH profiles have the field; saving as another protocol removes a saved secret", async () => {
    savedProfile = prof({ id: "f1", protocol: "ftp", port: 21, hasTotp: true });
    api = mockApi({ profile_save: () => savedProfile, profiles_list: () => [savedProfile] });
    render(ProfileDialog, { profile: savedProfile, onclose: vi.fn() });
    expect(screen.queryByLabelText("Two-factor (TOTP) secret")).toBeNull();
    await submit();
    expect(api.argsOf("totp_clear")).toEqual([{ profileId: "f1" }]);
    expect(api.called("totp_code")).toBe(false);
  });
});

describe("ProfileDialog — proxy password", () => {
  const PW = "Proxy password (optional)";
  const proxied = prof({
    id: "p1",
    proxy: { kind: "socks5", host: "proxy.example", port: 1080, username: "alice" },
    hasProxySecret: true,
  });
  const pickProxy = (kind: string) => fireEvent.change(screen.getByLabelText("Proxy"), { target: { value: kind } });

  it("shown only with a proxy username; saved via proxy_secret_set after the profile, never in the profile", async () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fillValid();
    expect(screen.queryByLabelText(PW)).toBeNull();
    await pickProxy("http");
    await type("Proxy host", "proxy.example");
    expect(screen.queryByLabelText(PW)).toBeNull();
    await type("Proxy username (optional)", " alice ");
    await type(PW, "s3cret");
    await submit();
    const saved = api.argsOf("profile_save")[0].profile as Record<string, unknown>;
    expect(saved.proxy).toEqual({ kind: "http", host: "proxy.example", port: 8080, username: "alice" });
    expect(JSON.stringify(saved)).not.toContain("s3cret");
    expect(api.argsOf("proxy_secret_set")).toEqual([{ profileId: "new-id", secret: "s3cret" }]);
    const order = api.calls.map((c) => c.cmd);
    expect(order.indexOf("proxy_secret_set")).toBeGreaterThan(order.indexOf("profile_save"));
    expect(dialogOpen()).toBe(false);
  });

  it("a typed password is not sent once the proxy is removed", async () => {
    render(ProfileDialog, { profile: proxied, onclose: vi.fn() });
    await type(PW, "s3cret");
    await pickProxy("");
    expect(screen.queryByLabelText(PW)).toBeNull();
    await submit();
    expect(api.argsOf("profile_save")[0].profile).toMatchObject({ proxy: null });
    expect(api.called("proxy_secret_set")).toBe(false);
  });

  it("Delete of the saved proxy password is undone by discarding the form", async () => {
    render(ProfileDialog, { profile: proxied, onclose: vi.fn() });
    await fireEvent.click(btn("Delete saved proxy password"));
    await fireEvent.click(btn("Cancel"));
    expect(screen.getByRole("alert").textContent).toContain("You have unsaved changes");
    await fireEvent.click(btn("Discard"));
    await flush();
    expect(dialogOpen()).toBe(false);
    expect(api.called("proxy_secret_clear")).toBe(false);
  });

  it("editing: the saved badge shows; an empty field keeps it; Delete calls proxy_secret_clear on Save", async () => {
    savedProfile = proxied;
    render(ProfileDialog, { profile: proxied, onclose: vi.fn() });
    expect(field(PW).value).toBe("");
    expect(screen.getByText("Proxy password saved in vault")).toBeTruthy();
    await fireEvent.click(btn("Delete saved proxy password"));
    await flush();
    expect(api.called("proxy_secret_clear")).toBe(false);
    expect(screen.queryByText("Proxy password saved in vault")).toBeNull();
    await submit();
    expect(api.called("profile_save")).toBe(true);
    expect(api.argsOf("proxy_secret_clear")).toEqual([{ profileId: "p1" }]);
    expect(toasts.map((t) => t.message)).toContain("Saved proxy password deleted");
    expect(api.called("proxy_secret_set")).toBe(false);
  });

  it("more than 255 bytes (RFC 1929) is rejected before saving", async () => {
    render(ProfileDialog, { profile: proxied, onclose: vi.fn() });
    await type(PW, "é".repeat(128)); // 256 bytes in UTF-8
    await submit();
    expect(api.called("profile_save")).toBe(false);
    expect(field(PW).getAttribute("aria-invalid")).toBe("true");
  });

  it("accessibility: the proxy fields are named", () => {
    render(ProfileDialog, { profile: proxied, onclose: vi.fn() });
    expectAccessibleNames(document.body);
  });
});

describe("ProfileDialog — RDP settings & .rdp import/export", () => {
  it("renders RDP settings for RDP profiles and saves display, session, and Wake-on-LAN fields", async () => {
    savedProfile = prof({ id: "rdp-1", name: "WinBox", protocol: "rdp", host: "10.0.0.5", port: 3389 });
    api = mockApi({
      profile_save: () => savedProfile,
      profiles_list: () => [savedProfile],
      wol_wake: () => undefined,
    });
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    expect(screen.queryByText("RDP Display & Session")).toBeNull();

    await fireEvent.change(screen.getByLabelText("Protocol"), { target: { value: "rdp" } });
    expect(field("Port").value).toBe("3389");
    expect(screen.getByText("RDP Display & Session")).toBeTruthy();

    await type("Name", "WinBox");
    await type("Host", "10.0.0.5");
    await type("Username", "Administrator");
    await type("Domain (optional)", "CORP");

    await fireEvent.change(screen.getByLabelText("Resolution"), { target: { value: "2560x1440" } });
    await fireEvent.change(screen.getByLabelText("DPI Scale"), { target: { value: "150" } });
    await fireEvent.change(screen.getByLabelText("Quality"), { target: { value: "lan" } });
    await fireEvent.change(screen.getByLabelText("Keyboard layout"), { target: { value: String(0x041f) } });
    await fireEvent.click(screen.getByRole("checkbox", { name: "Sync clipboard" }));
    await fireEvent.click(screen.getByRole("checkbox", { name: "Auto-reconnect on drop" }));
    await fireEvent.click(screen.getByRole("checkbox", { name: "Multi-monitor mode" }));
    await fireEvent.click(screen.getByRole("checkbox", { name: "Start in view-only mode" }));
    await type("Wake-on-LAN MAC", "AA:BB:CC:DD:EE:FF");

    await fireEvent.click(btn("Wake-on-LAN"));
    await flush();
    expect(api.argsOf("wol_wake")).toEqual([{ mac: "AA:BB:CC:DD:EE:FF" }]);

    expectAccessibleNames(document.body);
    await submit();
    expect(api.argsOf("profile_save")[0].profile).toMatchObject({
      name: "WinBox",
      protocol: "rdp",
      host: "10.0.0.5",
      port: 3389,
      username: "Administrator",
      rdpDomain: "CORP",
      rdpWidth: 2560,
      rdpHeight: 1440,
      rdpScaleFactor: 150,
      rdpQuality: "lan",
      rdpKeyboardLayout: 0x041f,
      rdpClipboard: false,
      rdpAutoReconnect: true,
      rdpMultiMonitor: true,
      rdpViewOnly: true,
      wolMac: "AA:BB:CC:DD:EE:FF",
    });
  });

  it("supports custom RDP resolution and restores saved RDP settings when editing", async () => {
    const existingRdp = prof({
      id: "rdp-2",
      name: "CustomDesk",
      protocol: "rdp",
      host: "rdp.corp.local",
      port: 3390,
      username: "alice",
      rdpDomain: "ACME",
      rdpWidth: 1440,
      rdpHeight: 900,
      rdpScaleFactor: 125,
      rdpQuality: "low",
      rdpSecurity: "tls",
      rdpLegacyTls: true,
      rdpKeyboardLayout: 0x0409,
      rdpClipboard: false,
      rdpAutoReconnect: true,
      rdpMultiMonitor: true,
      rdpViewOnly: true,
      wolMac: "00:11:22:33:44:55",
    });
    savedProfile = existingRdp;
    api = mockApi({ profile_save: () => savedProfile, profiles_list: () => [savedProfile] });
    render(ProfileDialog, { profile: existingRdp, onclose: vi.fn() });

    const resSelect = screen.getByLabelText("Resolution") as HTMLSelectElement;
    expect(resSelect.value).toBe("custom");
    expect((document.getElementById("pf-rdp-w") as HTMLInputElement).value).toBe("1440");
    expect((document.getElementById("pf-rdp-h") as HTMLInputElement).value).toBe("900");
    expect(resSelect.closest("details")?.open).toBe(true);
    expect((screen.getByLabelText("Security") as HTMLSelectElement).value).toBe("tls");

    await fireEvent.input(document.getElementById("pf-rdp-w")!, { target: { value: "1680" } });
    await fireEvent.input(document.getElementById("pf-rdp-h")!, { target: { value: "1050" } });
    await submit();
    expect(api.argsOf("profile_save")[0].profile).toMatchObject({
      rdpWidth: 1680,
      rdpHeight: 1050,
      rdpScaleFactor: 125,
      rdpQuality: "low",
      rdpSecurity: "tls",
      rdpLegacyTls: true,
      rdpKeyboardLayout: 0x0409,
      rdpClipboard: false,
      rdpAutoReconnect: true,
      rdpMultiMonitor: true,
      rdpViewOnly: true,
      wolMac: "00:11:22:33:44:55",
    });
  });

  it("imports a .rdp file and populates host, port, username, domain, resolution, quality, and multi-monitor fields", async () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fireEvent.change(screen.getByLabelText("Protocol"), { target: { value: "rdp" } });

    expect((btn("Export .rdp") as HTMLButtonElement).disabled).toBe(true);

    const fileInput = document.querySelector('input[type="file"][accept=".rdp"]') as HTMLInputElement;
    expect(fileInput).toBeTruthy();

    const rdpContent = [
      "full address:s:win11.office.local:3391",
      "username:s:OFFICE\\jdoe",
      "desktopwidth:i:1920",
      "desktopheight:i:1080",
      "desktopscalefactor:i:125",
      "session bpp:i:32",
      "connection type:i:6",
      "redirectclipboard:i:0",
      "use multimon:i:1",
    ].join("\r\n");

    const validFile = new File([rdpContent], "office.rdp", { type: "application/x-rdp" });
    Object.defineProperty(fileInput, "files", { value: [validFile], configurable: true });
    await fireEvent.change(fileInput);
    await flush();

    expect(field("Host").value).toBe("win11.office.local");
    expect(field("Port").value).toBe("3391");
    expect(field("Username").value).toBe("jdoe");
    expect(field("Domain (optional)").value).toBe("OFFICE");
    expect((screen.getByLabelText("Resolution") as HTMLSelectElement).value).toBe("1920x1080");
    expect((screen.getByLabelText("DPI Scale") as HTMLSelectElement).value).toBe("125");
    expect((screen.getByLabelText("Quality") as HTMLSelectElement).value).toBe("lan");
    expect((screen.getByRole("checkbox", { name: "Sync clipboard" }) as HTMLInputElement).checked).toBe(false);
    expect((screen.getByRole("checkbox", { name: "Multi-monitor mode" }) as HTMLInputElement).checked).toBe(true);
    expect((btn("Export .rdp") as HTMLButtonElement).disabled).toBe(false);
    expect(toasts.map((t) => [t.kind, t.message])).toContainEqual(["success", "Loaded settings from .rdp file"]);
    expect(toasts.some((t) => t.message.includes("Review them before saving"))).toBe(false);

    // Invalid .rdp file shows an error toast
    const badFile = new File(["invalid content without host"], "bad.rdp", { type: "application/x-rdp" });
    Object.defineProperty(fileInput, "files", { value: [badFile], configurable: true });
    await fireEvent.change(fileInput);
    await flush();
    expect(toasts.map((t) => [t.kind, t.message])).toContainEqual([
      "error",
      "Could not read a valid host from the .rdp file",
    ]);
  });

  it("flags a start program or gateway from an imported .rdp file and opens the advanced options", async () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fireEvent.change(screen.getByLabelText("Protocol"), { target: { value: "rdp" } });
    const fileInput = document.querySelector('input[type="file"][accept=".rdp"]') as HTMLInputElement;
    const rdp = ["full address:s:192.0.2.30", "alternate shell:s:cmd.exe /c calc", "gatewayhostname:s:gw.example.com", "gatewayusagemethod:i:1"];
    Object.defineProperty(fileInput, "files", { value: [new File([rdp.join("\r\n")], "x.rdp")], configurable: true });
    await fireEvent.change(fileInput);
    await flush();
    expect(toasts.map((t) => [t.kind, t.message])).toContainEqual([
      "info",
      "This .rdp file sets a gateway, start program, admin session or device redirection. Review them before saving.",
    ]);
    const shell = screen.getByLabelText("Start program") as HTMLInputElement;
    expect(shell.value).toBe("cmd.exe /c calc");
    expect((screen.getByLabelText("RD Gateway") as HTMLInputElement).value).toBe("gw.example.com");
    expect(shell.closest("details")?.open).toBe(true);
  });

  it("flags device redirection alone from an imported .rdp file", async () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fireEvent.change(screen.getByLabelText("Protocol"), { target: { value: "rdp" } });
    const fileInput = document.querySelector('input[type="file"][accept=".rdp"]') as HTMLInputElement;
    const rdp = "full address:s:192.0.2.30\r\nredirectprinters:i:1\r\n";
    Object.defineProperty(fileInput, "files", { value: [new File([rdp], "x.rdp")], configurable: true });
    await fireEvent.change(fileInput);
    await flush();
    expect(toasts.some((t) => t.kind === "info" && t.message.includes("Review them before saving"))).toBe(true);
    expect((screen.getByRole("checkbox", { name: "Redirect printers" }) as HTMLInputElement).checked).toBe(true);
  });

  it("imports sound and microphone from a .rdp file and flags the microphone", async () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fireEvent.change(screen.getByLabelText("Protocol"), { target: { value: "rdp" } });
    const fileInput = document.querySelector('input[type="file"][accept=".rdp"]') as HTMLInputElement;
    const rdp = "full address:s:192.0.2.30\r\naudiomode:i:2\r\naudiocapturemode:i:1\r\n";
    Object.defineProperty(fileInput, "files", { value: [new File([rdp], "x.rdp")], configurable: true });
    await fireEvent.change(fileInput);
    await flush();
    expect((screen.getByRole("checkbox", { name: "Redirect remote audio" }) as HTMLInputElement).checked).toBe(false);
    expect((screen.getByRole("checkbox", { name: "Redirect microphone" }) as HTMLInputElement).checked).toBe(true);
    expect(toasts.some((t) => t.kind === "info" && t.message.includes("Review them before saving"))).toBe(true);
  });

  it("refuses an RD Gateway together with a jump host before saving", async () => {
    app.profiles = [prof({ id: "bastion", name: "Bastion" })];
    api = mockApi({ profile_save: () => savedProfile });
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fireEvent.change(screen.getByLabelText("Protocol"), { target: { value: "rdp" } });
    await type("Name", "GatewayDesk");
    await type("Host", "192.0.2.20");
    await type("RD Gateway", "gw.example.com");
    await fireEvent.change(screen.getByLabelText("Jump host (ProxyJump)"), { target: { value: "bastion" } });
    await submit();
    expect(api.argsOf("profile_save")).toEqual([]);
    const gateway = screen.getByLabelText("RD Gateway") as HTMLInputElement;
    expect(gateway.getAttribute("aria-invalid")).toBe("true");
    expect(document.getElementById("pf-rdp-gateway-err")?.textContent).toBeTruthy();
    expect(gateway.closest("details")?.open).toBe(true);
  });

  it("renders desktop session & Wake-on-LAN settings for VNC profiles and persists them", async () => {
    savedProfile = prof({ id: "vnc-1", name: "LinuxDesk", protocol: "vnc", host: "10.0.0.8", port: 5900 });
    api = mockApi({
      profile_save: () => savedProfile,
      profiles_list: () => [savedProfile],
      wol_wake: () => undefined,
    });
    render(ProfileDialog, { profile: null, onclose: vi.fn() });

    await fireEvent.change(screen.getByLabelText("Protocol"), { target: { value: "vnc" } });
    expect(screen.getByRole("dialog", { name: "New VNC session" })).toBeTruthy();
    expect(field("Port").value).toBe("5900");

    // RDP-only controls are hidden for VNC
    expect(screen.queryByLabelText("Resolution")).toBeNull();
    expect(screen.queryByLabelText("DPI Scale")).toBeNull();
    expect(screen.queryByLabelText("Quality")).toBeNull();
    expect(screen.queryByLabelText("Keyboard layout")).toBeNull();
    expect(screen.queryByLabelText("Domain (optional)")).toBeNull();
    expect(screen.queryByRole("checkbox", { name: "Sync clipboard" })).toBeNull();
    expect(screen.queryByRole("checkbox", { name: "Multi-monitor mode" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Import .rdp" })).toBeNull();

    // Shared desktop settings are visible for VNC
    await type("Name", "LinuxDesk");
    await type("Host", "10.0.0.8");
    await fireEvent.click(screen.getByRole("checkbox", { name: /VeNCrypt/ }));
    await fireEvent.click(screen.getByRole("checkbox", { name: "Auto-reconnect on drop" }));
    await fireEvent.click(screen.getByRole("checkbox", { name: "Start in view-only mode" }));
    await type("Wake-on-LAN MAC", "aa-bb-cc-dd-ee-ff");

    await fireEvent.click(btn("Wake-on-LAN"));
    await flush();
    expect(api.argsOf("wol_wake")).toEqual([{ mac: "aa-bb-cc-dd-ee-ff" }]);

    expectAccessibleNames(document.body);
    await submit();
    expect(api.argsOf("profile_save")[0].profile).toMatchObject({
      name: "LinuxDesk",
      protocol: "vnc",
      host: "10.0.0.8",
      port: 5900,
      rdpAutoReconnect: true,
      rdpViewOnly: true,
      vncTls: true,
      wolMac: "aa-bb-cc-dd-ee-ff",
    });
  });

  it("validates custom RDP resolution bounds and Wake-on-LAN MAC address format before saving", async () => {
    savedProfile = prof({ id: "rdp-3", name: "WinVal", protocol: "rdp", host: "10.0.0.9", port: 3389 });
    api = mockApi({ profile_save: () => savedProfile, profiles_list: () => [savedProfile] });
    render(ProfileDialog, { profile: null, onclose: vi.fn() });

    await fireEvent.change(screen.getByLabelText("Protocol"), { target: { value: "rdp" } });
    await type("Name", "WinVal");
    await type("Host", "10.0.0.9");
    await fireEvent.change(screen.getByLabelText("Resolution"), { target: { value: "custom" } });

    const wInput = document.getElementById("pf-rdp-w") as HTMLInputElement;
    const hInput = document.getElementById("pf-rdp-h") as HTMLInputElement;
    const macInput = field("Wake-on-LAN MAC");

    // Out-of-range dimensions & invalid MAC block save with inline errors
    await fireEvent.input(wInput, { target: { value: "199" } });
    await fireEvent.input(hInput, { target: { value: "8193" } });
    await fireEvent.input(macInput, { target: { value: "not-a-mac" } });
    await submit();

    expect(api.called("profile_save")).toBe(false);
    expect(wInput.getAttribute("aria-invalid")).toBe("true");
    expect(hInput.getAttribute("aria-invalid")).toBe("true");
    expect(macInput.getAttribute("aria-invalid")).toBe("true");
    expect(document.getElementById("pf-rdp-w-err")?.textContent).toContain("200");
    expect(document.getElementById("pf-rdp-w-err")?.textContent).toContain("8192");
    expect(document.getElementById("pf-rdp-h-err")?.textContent).toContain("200");
    expect(document.getElementById("pf-rdp-h-err")?.textContent).toContain("8192");
    expect(document.getElementById("pf-wol-mac-err")?.textContent).toBe(t("profile.wolMacInvalid"));

    // The opposite bounds are rejected too (8193 wide / 199 high)
    await fireEvent.input(wInput, { target: { value: "8193" } });
    await fireEvent.input(hInput, { target: { value: "199" } });
    expect(wInput.getAttribute("aria-invalid")).toBe("true");
    expect(hInput.getAttribute("aria-invalid")).toBe("true");

    // Inclusive 200..8192 bounds are accepted; no error is shown
    await fireEvent.input(wInput, { target: { value: "8192" } });
    await fireEvent.input(hInput, { target: { value: "200" } });
    expect(wInput.getAttribute("aria-invalid")).toBe("false");
    expect(hInput.getAttribute("aria-invalid")).toBe("false");
    expect(document.getElementById("pf-rdp-w-err")).toBeNull();
    expect(document.getElementById("pf-rdp-h-err")).toBeNull();

    // Lower width / upper height bounds are accepted, and a valid 12-hex MAC saves
    await fireEvent.input(wInput, { target: { value: "200" } });
    await fireEvent.input(hInput, { target: { value: "8192" } });
    await fireEvent.input(macInput, { target: { value: "aabbccddeeff" } });
    await submit();

    expect(api.called("profile_save")).toBe(true);
    expect(api.argsOf("profile_save")[0].profile).toMatchObject({
      rdpWidth: 200,
      rdpHeight: 8192,
      wolMac: "aabbccddeeff",
    });
  });

  it("localizes custom resolution width/height and MAC validation messages", async () => {
    const prev = settings.language;
    settings.language = "tr";
    await loadLocale("tr");
    try {
      render(ProfileDialog, { profile: null, onclose: vi.fn() });
      await fireEvent.change(screen.getByLabelText(t("profile.protocol")), { target: { value: "rdp" } });
      await type(t("profile.name"), "WinVal");
      await type(t("profile.host"), "10.0.0.9");
      await fireEvent.change(screen.getByLabelText(t("profile.rdpResolution")), { target: { value: "custom" } });

      const wInput = document.getElementById("pf-rdp-w") as HTMLInputElement;
      const hInput = document.getElementById("pf-rdp-h") as HTMLInputElement;
      expect(screen.getByLabelText(t("desktop.width"))).toBe(wInput);
      expect(screen.getByLabelText(t("desktop.height"))).toBe(hInput);

      await fireEvent.input(wInput, { target: { value: "199" } });
      await fireEvent.input(hInput, { target: { value: "8193" } });
      await fireEvent.input(field(t("profile.wolMac")), { target: { value: "not-a-mac" } });
      await fireEvent.click(btn(t("common.save")));
      await flush();

      expect(document.getElementById("pf-rdp-w-err")?.textContent).toBe(t("profile.rdpWidthRange"));
      expect(document.getElementById("pf-rdp-h-err")?.textContent).toBe(t("profile.rdpHeightRange"));
      expect(document.getElementById("pf-wol-mac-err")?.textContent).toBe(t("profile.wolMacInvalid"));
      expect(document.body.textContent).not.toContain("(W)");
      expect(document.body.textContent).not.toContain("(H)");
    } finally {
      settings.language = prev;
    }
  });

  it("saves RD Gateway, device redirection and session options and disables them on IronRDP", async () => {
    api = mockApi({ profile_save: () => savedProfile, profiles_list: () => [savedProfile] });
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fireEvent.change(screen.getByLabelText("Protocol"), { target: { value: "rdp" } });
    await type("Name", "GatewayDesk");
    await type("Host", "192.0.2.20");

    // Rarely used options stay folded until one of them is set
    expect((screen.getByLabelText("RD Gateway") as HTMLInputElement).closest("details")?.open).toBe(false);
    expect(screen.queryByLabelText("Gateway user name")).toBeNull();
    await type("RD Gateway", " gw.example.com:8443 ");
    await type("Start program", "C:\\Tools\\app.exe");
    await type("Load balance info", "tsv://MS Terminal Services Plugin.1.Pool");
    for (const name of ["Redirect printers", "Redirect smart cards", "Admin (console) session"]) {
      await fireEvent.click(screen.getByRole("checkbox", { name }));
    }
    expectAccessibleNames(document.body);
    await submit();
    expect(api.argsOf("profile_save")[0].profile).toMatchObject({
      rdpGateway: "gw.example.com:8443",
      rdpStartProgram: "C:\\Tools\\app.exe",
      rdpLoadBalanceInfo: "tsv://MS Terminal Services Plugin.1.Pool",
      rdpPrinters: true,
      rdpSmartcards: true,
      rdpAdminSession: true,
    });

    cleanup();
    clearMocks();
    api = mockApi({ rdp_embedded_engine: () => "IronRDP", rdp_native_available: () => null });
    render(ProfileDialog, {
      profile: prof({ id: "rdp-gw", name: "GatewayDesk", protocol: "rdp", host: "192.0.2.20", port: 3389, rdpGateway: "gw.example.com" }),
      onclose: vi.fn(),
    });
    await flush();
    const gateway = screen.getByLabelText("RD Gateway") as HTMLInputElement;
    expect(gateway.closest("details")?.open).toBe(true);
    // A saved gateway blocks IronRDP connects, so it stays editable until it is removed
    expect(gateway.disabled).toBe(false);
    expect(gateway.getAttribute("aria-describedby")).toContain("pf-iron-limits");
    await fireEvent.input(gateway, { target: { value: "" } });
    expect(gateway.disabled).toBe(true);
    for (const name of ["Redirect printers", "Redirect smart cards", "Admin (console) session"]) {
      expect((screen.getByRole("checkbox", { name }) as HTMLInputElement).disabled).toBe(true);
    }
    for (const label of ["Start program", "Load balance info"]) {
      expect((screen.getByLabelText(label) as HTMLInputElement).disabled).toBe(true);
    }
    expect(document.getElementById("pf-iron-limits")?.textContent).toContain("RD Gateway");
  });

  it("saves and restores RDP audio, microphone, and shared local folder settings", async () => {
    savedProfile = prof({
      id: "rdp-free-1",
      name: "FreeRdpBox",
      protocol: "rdp",
      host: "10.0.0.12",
      port: 3389,
      rdpAudio: false,
      rdpMicrophone: true,
      rdpSharedFolder: "/home/user/share",
    });
    api = mockApi({ profile_save: () => savedProfile, profiles_list: () => [savedProfile] });
    render(ProfileDialog, { profile: null, onclose: vi.fn() });

    await fireEvent.change(screen.getByLabelText("Protocol"), { target: { value: "rdp" } });
    await type("Name", "FreeRdpBox");
    await type("Host", "10.0.0.12");

    const audioBox = screen.getByRole("checkbox", { name: "Redirect remote audio" }) as HTMLInputElement;
    const micBox = screen.getByRole("checkbox", { name: "Redirect microphone" }) as HTMLInputElement;
    const shareInput = screen.getByLabelText("Shared local folder") as HTMLInputElement;

    // Defaults
    expect(audioBox.checked).toBe(true);
    expect(micBox.checked).toBe(false);
    expect(shareInput.value).toBe("");

    await fireEvent.click(audioBox);
    await fireEvent.click(micBox);

    vi.mocked(openFile).mockResolvedValueOnce("/home/user/share");
    await fireEvent.click(within(shareInput.parentElement!).getByRole("button", { name: "Browse" }));
    await flush();
    expect(openFile).toHaveBeenCalledWith(expect.objectContaining({ directory: true }));
    expect(shareInput.value).toBe("/home/user/share");

    expectAccessibleNames(document.body);
    await submit();
    expect(api.argsOf("profile_save")[0].profile).toMatchObject({
      name: "FreeRdpBox",
      protocol: "rdp",
      host: "10.0.0.12",
      rdpAudio: false,
      rdpMicrophone: true,
      rdpSharedFolder: "/home/user/share",
    });

    // Reopen existing profile and verify restoration
    cleanup();
    clearMocks();
    api = mockApi({ profile_save: () => savedProfile, profiles_list: () => [savedProfile] });
    render(ProfileDialog, { profile: savedProfile, onclose: vi.fn() });

    const restoredAudio = screen.getByRole("checkbox", { name: "Redirect remote audio" }) as HTMLInputElement;
    expect(restoredAudio.checked).toBe(false);
    expect(restoredAudio.closest("details")?.open).toBe(true);
    expect((screen.getByRole("checkbox", { name: "Redirect microphone" }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText("Shared local folder") as HTMLInputElement).value).toBe("/home/user/share");

    await submit();
    expect(api.argsOf("profile_save")[0].profile).toMatchObject({
      rdpAudio: false,
      rdpMicrophone: true,
      rdpSharedFolder: "/home/user/share",
    });
  });
});


describe("ProfileDialog — linked identity, group defaults, transfer limit", () => {
  const ident = { id: "i1", name: "ops", username: "ops", auth: "key" as const, keyPath: "/home/test/.ssh/ops", certPath: null, hasSecret: true };
  let credentials: typeof import("../lib/credentials.svelte");
  beforeEach(async () => {
    credentials = await import("../lib/credentials.svelte");
    credentials.setCredentials({ identities: [ident], groupDefaults: {} });
  });
  afterEach(() => credentials.setCredentials(null));

  it("linking copies the identity's login and hides the own login fields; unlinking keeps the copy", async () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fillValid();
    expect(screen.getByLabelText(/^Save password to vault/)).toBeTruthy();
    await fireEvent.change(screen.getByLabelText("Identity"), { target: { value: "i1" } });
    expect(field("Username").value).toBe("ops");
    expect(field("Username").disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "Private key" })).toBeNull();
    expect(screen.queryByLabelText(/^Save (password|key passphrase) to vault/)).toBeNull();
    await submit();
    expect(api.argsOf("profile_save")[0].profile).toMatchObject({
      identityId: "i1",
      username: "ops",
      auth: "key",
      keyPath: "/home/test/.ssh/ops",
    });

    cleanup();
    credentials.setCredentials({ identities: [ident], groupDefaults: {} }); // the save reloaded an empty list
    render(ProfileDialog, { profile: prof({ id: "p1", identityId: "i1", username: "ops", auth: "key", keyPath: "/home/test/.ssh/ops" }), onclose: vi.fn() });
    await fireEvent.click(btn("Unlink"));
    expect(field("Username").disabled).toBe(false);
    await submit();
    const saved = api.argsOf("profile_save")[1].profile as Record<string, unknown>;
    expect(saved).toMatchObject({ username: "ops", auth: "key", keyPath: "/home/test/.ssh/ops" });
    expect(saved.identityId).toBeUndefined();
  });

  it("New identity starts from the session's login, saves it with its password and links it", async () => {
    api = mockApi({
      profile_save: () => savedProfile,
      profiles_list: () => [savedProfile],
      identity_save: (a) => ({ ...(a.identity as object), id: "i2", hasSecret: true }),
      credentials_list: () => ({ identities: [ident, { ...ident, id: "i2", name: "deploy", username: "deploy" }], groupDefaults: {} }),
    });
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fillValid();
    await fireEvent.click(btn("New identity"));
    const dlg = screen.getByRole("dialog", { name: "New identity" });
    expect((within(dlg).getByLabelText("Username") as HTMLInputElement).value).toBe("deploy");
    await fireEvent.input(within(dlg).getByLabelText("Password"), { target: { value: "fake-pass" } });
    await fireEvent.click(within(dlg).getByRole("button", { name: "Save" }));
    await flush();
    expect(api.argsOf("identity_save")[0]).toEqual({
      identity: { id: "", name: "deploy", username: "deploy", auth: "password", keyPath: null, certPath: null },
      secret: "fake-pass",
    });
    expect((screen.getByLabelText("Identity") as HTMLSelectElement).value).toBe("i2");
  });

  it("Ctrl+S in the identity dialog does not save and close the session under it", async () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fillValid();
    await fireEvent.click(btn("New identity"));
    await fireEvent.keyDown(window, { key: "s", code: "KeyS", ctrlKey: true });
    await flush();
    expect(api.called("profile_save")).toBe(false);
    expect(screen.getByRole("dialog", { name: "New identity" })).toBeTruthy();
  });

  it("deleting a linked identity asks first and names how many sessions keep a copy", async () => {
    app.profiles = [prof({ id: "p1", identityId: "i1" }), prof({ id: "p2" })];
    render(ProfileDialog, { profile: app.profiles[0], onclose: vi.fn() });
    await fireEvent.click(btn("Edit"));
    await fireEvent.click(within(screen.getByRole("dialog", { name: "Edit identity" })).getByRole("button", { name: "Delete" }));
    const confirm = screen.getByRole("dialog", { name: "Delete identity" });
    expect(confirm.textContent).toContain("Sessions using “ops”: 1");
    expect(api.called("identity_delete")).toBe(false);
    await fireEvent.click(within(confirm).getByRole("button", { name: "Delete" }));
    await flush();
    expect(api.argsOf("identity_delete")).toEqual([{ id: "i1" }]);
  });

  it("group defaults show as placeholders and let the username stay empty", async () => {
    app.profiles = [prof({ id: "j", name: "bastion" })];
    credentials.setCredentials({ identities: [ident], groupDefaults: { prod: { username: "deploy", jumpProfileId: "j", keepaliveSecs: 60 } } });
    render(ProfileDialog, { profile: null, draft: { group: "prod/web" }, onclose: vi.fn() });
    await type("Name", "Web");
    await type("Host", "192.0.2.10");
    expect(field("Username").placeholder).toBe("deploy");
    expect(field(/KeepAlive/).placeholder).toBe("60");
    expect(within(screen.getByLabelText("Jump host (ProxyJump)")).getByRole("option", { name: "From group: bastion" })).toBeTruthy();
    await submit();
    expect(screen.queryByText("Username is required")).toBeNull();
    expect(api.argsOf("profile_save")[0].profile).toMatchObject({ username: "", jumpProfileId: null, keepaliveSecs: null });
  });

  it("a group identity supplies the login of a session with an empty username", async () => {
    credentials.setCredentials({ identities: [ident], groupDefaults: { prod: { identityId: "i1" } } });
    render(ProfileDialog, { profile: null, draft: { group: "prod" }, onclose: vi.fn() });
    expect(field("Username").placeholder).toBe("ops");
    expect((within(screen.getByLabelText("Identity")).getAllByRole("option")[0] as HTMLOptionElement).textContent).toBe("From group: ops");
    expect(screen.queryByRole("button", { name: "Private key" })).toBeNull();
    await type("Username", "alice");
    expect(btn("Private key")).toBeTruthy();
  });

  it.each([
    ["", undefined, true],
    ["3", 3, true],
    ["11", undefined, false],
  ])("simultaneous transfers %j → saved %s", async (value, expected, ok) => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fillValid();
    await type("Simultaneous transfers", value);
    await submit();
    expect(api.called("profile_save")).toBe(ok);
    if (ok) expect((api.argsOf("profile_save")[0].profile as Record<string, unknown>).maxTransfers).toBe(expected);
    else expect(screen.getByText("Enter a whole number between 1 and 10.")).toBeTruthy();
  });

  it("editing a profile with saved tunnels is not immediately dirty on open", async () => {
    const onclose = vi.fn();
    const withTunnel = prof({
      id: "p-tun",
      name: "DB Bastion",
      tunnels: [{ kind: "local", bindHost: "127.0.0.1", bindPort: 5432, destHost: "127.0.0.1", destPort: 5432 }],
    });
    render(ProfileDialog, { profile: withTunnel, onclose });
    await fireEvent.click(btn("Cancel"));
    await tick();
    expect(screen.queryByRole("button", { name: "Discard changes" })).toBeNull();
    expect(dialogOpen()).toBe(false);
    expect(onclose).toHaveBeenCalledOnce();
  });
});

describe("ProfileDialog — serial port", () => {
  it("names parity and flow control like the open dialog, and saves a baud rate the backend takes", async () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await tick();
    await fireEvent.change(screen.getAllByLabelText("Protocol").at(-1)!, { target: { value: "serial" } });
    const options = (label: string) => [...(screen.getByLabelText(label) as HTMLSelectElement).options].map((o) => o.text);
    expect(options("Parity")).toEqual(["None", "Odd", "Even", "Mark (1)", "Space (0)"]);
    expect(options("Flow control")).toEqual(["None", "Software (XON/XOFF)", "Hardware (RTS/CTS)"]);
    await type("Name", "Console");
    await type("Device", "COM3");
    await type("Baud rate", "5000000000");
    await submit();
    expect(api.argsOf("profile_save")[0].profile).toMatchObject({ protocol: "serial", serial: { baud: 4294967295, parity: "none" } });
  });
});

describe("ProfileDialog — AI agent access and context notes", () => {
  it("shows AI access fields only for SSH, reveals AI notes under JIT Ask or enabled policy, keeps notes when off, and auto-expands on edit", async () => {
    const { brokerState, clearBrokerUiOnLock } = await import("../lib/broker.svelte");
    try {
      brokerState.status = {
        enabled: true,
        running: true,
        defaultPolicy: "off",
        jitAsk: true,
        endpoint: "/tmp/xaxa/broker.sock",
        activeConns: 0,
        leases: [],
        tunnels: [],
        recent: [],
        pendingApprovals: 0,
      };
      render(ProfileDialog, { profile: null, onclose: vi.fn() });
      await fillValid();

      // With global default "off" + jitAsk=true, AI notes are visible even when profile access is App default ("")
      const aiSelect = screen.getByLabelText("AI agent access (MCP / CLI)") as HTMLSelectElement;
      expect(aiSelect.value).toBe("");
      const notesArea = screen.getByLabelText("AI context notes") as HTMLTextAreaElement;
      await fireEvent.input(notesArea, { target: { value: "  Nginx + Postgres 16  " } });
      await submit();
      expect(api.argsOf("profile_save")[0].profile).toMatchObject({ aiNotes: "Nginx + Postgres 16" });
      expect("aiAccess" in (api.argsOf("profile_save")[0].profile as Record<string, unknown>)).toBe(false);

      // Explicitly setting aiAccess="off" hides the AI notes field; an empty note is not saved
      cleanup();
      render(ProfileDialog, { profile: null, onclose: vi.fn() });
      await fillValid();
      await fireEvent.change(screen.getByLabelText("AI agent access (MCP / CLI)"), { target: { value: "off" } });
      expect(screen.queryByLabelText("AI context notes")).toBeNull();
      await submit();
      const savedOff = api.argsOf("profile_save")[1].profile as Record<string, unknown>;
      expect(savedOff.aiAccess).toBe("off");
      expect(savedOff.aiNotes).toBeUndefined();

      // Non-SSH protocols hide AI access controls completely
      cleanup();
      render(ProfileDialog, { profile: null, onclose: vi.fn() });
      await fireEvent.change(screen.getByLabelText("Protocol"), { target: { value: "rdp" } });
      expect(screen.queryByLabelText("AI agent access (MCP / CLI)")).toBeNull();

      // Editing a profile with aiAccess set auto-expands More options and preserves aiAccess + sliced aiNotes
      cleanup();
      render(ProfileDialog, {
        profile: prof({ id: "p-ai", name: "AI Host", aiAccess: "read-only", aiNotes: "k8s node" }),
        onclose: vi.fn(),
      });
      const editSelect = screen.getByLabelText("AI agent access (MCP / CLI)") as HTMLSelectElement;
      expect(editSelect.closest("details")?.open).toBe(true);
      expect(editSelect.value).toBe("read-only");
      expect((screen.getByLabelText("AI context notes") as HTMLTextAreaElement).value).toBe("k8s node");

      // The hidden note is kept while access is off
      await fireEvent.change(editSelect, { target: { value: "off" } });
      expect(screen.queryByLabelText("AI context notes")).toBeNull();
      await submit();
      expect(api.argsOf("profile_save")[2].profile).toMatchObject({ aiAccess: "off", aiNotes: "k8s node" });
    } finally {
      clearBrokerUiOnLock();
      brokerState.status = null;
    }
  });
});
