import { fireEvent, render, screen } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectRequest, ConnectResult } from "../lib/api";
import { app, connectSsh, prompt, type Prompt } from "../lib/app.svelte";
import ConnectDialogs from "./ConnectDialogs.svelte";
import { clearMocks, expectAccessibleNames, flush, mockApi } from "./test-utils";

// settings.svelte.ts uses matchMedia at module load; jsdom lacks it
vi.hoisted(() => {
  window.matchMedia ??= ((q: string) =>
    ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList);
});
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));

const base: ConnectRequest = {
  host: "srv.example.com",
  port: 22,
  username: "root",
  auth: "password",
  keyPath: null,
  profileId: "p1",
  secret: null,
  saveSecret: false,
  jumpProfileId: null,
  jumpSecrets: {},
};
const hostKey = { host: "srv.example.com", port: 2222, algorithm: "ssh-ed25519", fingerprint: "SHA256:NEWfp+abc/123", hop: "target" as const };
/** Hop fields of a host key prompt */
const hk = { hop: "target" as const, target: "root@srv", viaJump: false };

/** Returns ssh_connect / ssh_auth_respond results in order */
function backend(results: ConnectResult[]) {
  const queue = [...results];
  return mockApi({ ssh_connect: () => queue.shift(), ssh_auth_respond: () => queue.shift() });
}

/** Opens a prompt directly; the answer is captured via resolve */
async function ask(p: Prompt) {
  const resolve = vi.fn();
  prompt.current = { ...p, resolve };
  await tick();
  return resolve;
}

const btn = (name: string | RegExp) => screen.getByRole("button", { name }) as HTMLButtonElement;
const dialog = () => document.querySelector("dialog");

/** Answers right after the previous one are ignored (see "an answer counts only for the prompt it began on") */
const nextAnswer = () => new Promise((r) => setTimeout(r, 420));

beforeEach(() => {
  app.vault = "unlocked";
  app.profiles = [];
  prompt.current = null;
});
afterEach(() => clearMocks());

describe("ConnectDialogs — an answer counts only for the prompt it began on", () => {
  const key = (target: string): Prompt => ({ type: "hostKeyUnknown", info: hostKey, hop: "target", target, viaJump: false });
  /** Answers move on to the next prompt at once, like the queue does */
  function queue(...prompts: Prompt[]) {
    const answers = prompts.map(() => vi.fn());
    const show = (i: number): void => {
      prompt.current = i < prompts.length ? { ...prompts[i], resolve: (v: unknown) => (answers[i](v), show(i + 1)) } : null;
    };
    show(0);
    return answers;
  }
  let now = 0;
  beforeEach(() => {
    now = 10_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
  });
  afterEach(() => vi.restoreAllMocks());

  it("a double click on Trust does not trust the next server's key; a later click does", async () => {
    render(ConnectDialogs);
    const [a, b] = queue(key("root@a"), key("root@b"));
    await tick();
    await fireEvent.click(btn("Trust and connect"), { detail: 1 });
    expect(a).toHaveBeenCalledExactlyOnceWith(true);
    now += 150;
    await fireEvent.click(btn("Trust and connect"), { detail: 2 });
    expect(b).not.toHaveBeenCalled();
    // A slow double click (Windows allows 500 ms)
    now += 300;
    await fireEvent.click(btn("Trust and connect"), { detail: 2 });
    expect(b).not.toHaveBeenCalled();
    await fireEvent.click(btn("Trust and connect"), { detail: 1 });
    expect(b).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("also when the next prompt comes a moment after the answer", async () => {
    render(ConnectDialogs);
    const [a] = queue(key("root@a"));
    await tick();
    await fireEvent.click(btn("Trust and connect"));
    expect(a).toHaveBeenCalledOnce();
    await tick();
    now += 300;
    const [b] = queue(key("root@a"));
    await tick();
    now += 200;
    await fireEvent.click(btn("Trust and connect"));
    expect(b).not.toHaveBeenCalled();
    now += 200;
    await fireEvent.click(btn("Trust and connect"));
    expect(b).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("a second or held Enter, Esc or submit does nothing to the next prompt; typed text stays", async () => {
    render(ConnectDialogs);
    const secret: Prompt = { type: "secret", kind: "password", hop: "target", target: "root@b", error: null, canSave: true };
    const [a, b] = queue(key("root@a"), secret);
    await tick();
    /** false: the browser would not act on the key */
    const press = (k: string, repeat = false) => fireEvent.keyDown(document.activeElement ?? document.body, { key: k, repeat });
    expect(await press("Enter")).toBe(true);
    await fireEvent.click(btn("Trust and connect"));
    expect(a).toHaveBeenCalledOnce();
    now += 100;
    const field = screen.getByLabelText("Password", { selector: "input" }) as HTMLInputElement;
    expect(await fireEvent.keyDown(field, { key: "p" })).toBe(true);
    await fireEvent.input(field, { target: { value: "pw" } });
    expect(await press("Enter")).toBe(false);
    expect(await press("Escape")).toBe(false);
    await fireEvent.submit(document.getElementById("secret-form")!);
    // Still held after the guard: it did not begin on this prompt
    now += 1000;
    expect(await press("Enter", true)).toBe(false);
    expect(b).not.toHaveBeenCalled();
    expect(field.value).toBe("pw");
    expect(await press("Enter")).toBe(true);
    await fireEvent.submit(document.getElementById("secret-form")!);
    expect(b).toHaveBeenCalledExactlyOnceWith({ secret: "pw", save: false });
  });
});

describe("ConnectDialogs — host key", () => {
  it("renders nothing without a prompt", () => {
    render(ConnectDialogs);
    expect(dialog()).toBeNull();
  });

  it("unknown key: shows host, algorithm and fingerprint; Trust adds it to known_hosts and connects", async () => {
    const api = backend([{ status: "hostKeyUnknown", ...hostKey }, { status: "connected", connId: "c1" }]);
    render(ConnectDialogs);
    const result = connectSsh(base, "root@srv");
    await flush();
    expect(screen.getByRole("dialog", { name: "Unknown host key" })).toBeTruthy();
    expect(screen.getByText("srv.example.com:2222")).toBeTruthy();
    expect(screen.getByText("ssh-ed25519")).toBeTruthy();
    expect(screen.getByText("SHA256:NEWfp+abc/123")).toBeTruthy();
    await fireEvent.click(btn("Trust and connect"));
    expect(await result).toBe("c1");
    expect(api.argsOf("ssh_trust_host_key")).toEqual([
      { host: "srv.example.com", port: 2222, fingerprint: "SHA256:NEWfp+abc/123", replace: false, once: false },
    ]);
    expect(api.argsOf("ssh_connect")).toHaveLength(2);
    await tick();
    expect(dialog()).toBeNull();
  });

  it("unknown key: Connect once trusts the key for this session only", async () => {
    const api = backend([{ status: "hostKeyUnknown", ...hostKey }, { status: "connected", connId: "c1" }]);
    render(ConnectDialogs);
    const result = connectSsh(base, "root@srv");
    await flush();
    expect(screen.getByText(/the key is trusted until XAXA Terminal quits/)).toBeTruthy();
    await fireEvent.click(btn("Connect once"));
    expect(await result).toBe("c1");
    expect(api.argsOf("ssh_trust_host_key")).toEqual([
      { host: "srv.example.com", port: 2222, fingerprint: "SHA256:NEWfp+abc/123", replace: false, once: true },
    ]);
  });

  it("host key dialogs of a jump chain say which hop the key belongs to", async () => {
    app.profiles = [
      { id: "j1", name: "bastion", group: null, host: "192.0.2.5", port: 22, username: "ops", auth: "key", keyPath: "/k", jumpProfileId: null, hasSecret: false },
    ];
    const api = backend([
      { status: "hostKeyUnknown", ...hostKey, host: "192.0.2.5", port: 22, hop: "jump", jumpId: "j1" },
      { status: "hostKeyChanged", previousFingerprint: "SHA256:OLDfp", ...hostKey },
    ]);
    render(ConnectDialogs);
    const result = connectSsh({ ...base, jumpProfileId: "j1" }, "root@srv");
    await flush();
    expect(dialog()?.textContent).toContain("This key belongs to the jump host ops@192.0.2.5, not to the destination server.");
    await fireEvent.click(btn("Trust and connect"));
    await flush();
    expect(dialog()?.textContent).toContain("This key belongs to the destination server root@srv, reached through the jump host.");
    await nextAnswer();
    await fireEvent.click(btn("Cancel"));
    expect(await result).toBeNull();
    expect(api.argsOf("ssh_trust_host_key")).toHaveLength(1);
  });

  it("without a jump host the dialog has no hop note", async () => {
    await ask({ type: "hostKeyUnknown", info: hostKey, ...hk });
    render(ConnectDialogs);
    expect(dialog()?.textContent).not.toContain("This key belongs to");
  });

  it.each([
    ["Cancel", () => fireEvent.click(btn("Cancel"))],
    ["Close", () => fireEvent.click(btn("Close"))],
    ["Esc", () => fireEvent.keyDown(document.body, { key: "Escape" })],
  ])("unknown key: %s cancels the connection and does not add the key", async (_, act) => {
    const api = backend([{ status: "hostKeyUnknown", ...hostKey }]);
    render(ConnectDialogs);
    const result = connectSsh(base, "root@srv");
    await flush();
    await act();
    expect(await result).toBeNull();
    expect(api.called("ssh_trust_host_key")).toBe(false);
    expect(prompt.current).toBeNull();
  });

  it("changed key: shows saved and new fingerprints; cannot replace until the checkbox is ticked", async () => {
    const api = backend([
      { status: "hostKeyChanged", previousFingerprint: "SHA256:OLDfp", ...hostKey },
      { status: "connected", connId: "c2" },
    ]);
    render(ConnectDialogs);
    const result = connectSsh(base, "root@srv");
    await flush();
    expect(screen.getByRole("dialog", { name: "WARNING: Host key changed" })).toBeTruthy();
    expect(screen.getByText("srv.example.com:2222")).toBeTruthy();
    expect(screen.getByText("Saved fingerprint").nextElementSibling?.textContent).toBe("SHA256:OLDfp");
    expect(screen.getByText("New fingerprint (ssh-ed25519)").nextElementSibling?.textContent).toBe(
      "SHA256:NEWfp+abc/123",
    );
    const replace = btn("Replace key and connect");
    expect(replace.disabled).toBe(true);
    await fireEvent.click(screen.getByRole("checkbox", { name: /I have confirmed the key change was expected/ }));
    expect(replace.disabled).toBe(false);
    await fireEvent.click(replace);
    expect(await result).toBe("c2");
    expect(api.argsOf("ssh_trust_host_key")).toEqual([
      { host: "srv.example.com", port: 2222, fingerprint: "SHA256:NEWfp+abc/123", replace: true, once: false },
    ]);
  });

  it("changed key: Cancel answers false", async () => {
    const resolve = await ask({ type: "hostKeyChanged", info: hostKey, previous: "SHA256:OLDfp", ...hk });
    render(ConnectDialogs);
    await fireEvent.click(btn("Cancel"));
    expect(resolve).toHaveBeenCalledExactlyOnceWith(false);
    expect(prompt.current).toBeNull();
  });

  it("changed key: the checkbox does not carry over to the next prompt", async () => {
    render(ConnectDialogs);
    await ask({ type: "hostKeyChanged", info: hostKey, previous: "SHA256:OLDfp", ...hk });
    await fireEvent.click(screen.getByRole("checkbox"));
    await fireEvent.click(btn("Cancel"));
    await ask({ type: "hostKeyChanged", info: hostKey, previous: "SHA256:OLDfp", ...hk });
    expect((screen.getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
    expect(btn("Replace key and connect").disabled).toBe(true);
  });

  it("unknown key: Cancel has autofocus (Trust does not) and the fingerprint can be copied", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render(ConnectDialogs);
    await ask({ type: "hostKeyUnknown", info: hostKey, ...hk });
    expect(btn("Cancel").hasAttribute("autofocus")).toBe(true);
    expect(btn("Trust and connect").hasAttribute("autofocus")).toBe(false);
    await fireEvent.click(btn("Copy fingerprint"));
    await flush();
    expect(writeText).toHaveBeenCalledExactlyOnceWith("SHA256:NEWfp+abc/123");
    Reflect.deleteProperty(navigator, "clipboard");
  });

  it("changed key: the fingerprint can be copied", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render(ConnectDialogs);
    await ask({ type: "hostKeyChanged", info: hostKey, previous: "SHA256:OLDfp", ...hk });
    await fireEvent.click(btn("Copy fingerprint"));
    await flush();
    expect(writeText).toHaveBeenCalledExactlyOnceWith("SHA256:NEWfp+abc/123");
    Reflect.deleteProperty(navigator, "clipboard");
  });

  it("accessibility: host key dialogs", async () => {
    render(ConnectDialogs);
    await ask({ type: "hostKeyUnknown", info: hostKey, ...hk });
    expectAccessibleNames(document.body);
    prompt.current = null;
    await ask({ type: "hostKeyChanged", info: hostKey, previous: "SHA256:OLDfp", ...hk });
    expectAccessibleNames(document.body);
  });
});

describe("ConnectDialogs — password prompt", () => {
  const secretPrompt = (o: Partial<Extract<Prompt, { type: "secret" }>> = {}): Prompt => ({
    type: "secret",
    kind: "password",
    hop: "target",
    target: "root@srv",
    error: null,
    canSave: true,
    ...o,
  });

  it("password: title/label 'Password'; Connect disabled while empty; submit returns {secret, save}", async () => {
    render(ConnectDialogs);
    const resolve = await ask(secretPrompt());
    expect(screen.getByRole("dialog", { name: "Password" })).toBeTruthy();
    expect(screen.getByText(/Enter the password for/)).toBeTruthy();
    const input = screen.getByLabelText("Password", { selector: "input" }) as HTMLInputElement;
    expect(input.type).toBe("password");
    // PasswordInput Show/Hide button
    await fireEvent.click(btn("Password: show"));
    expect(input.type).toBe("text");
    await fireEvent.click(btn("Password: hide"));
    expect(input.type).toBe("password");
    expect(btn("Connect").disabled).toBe(true);
    await fireEvent.input(input, { target: { value: "test-password" } });
    expect(btn("Connect").disabled).toBe(false);
    await fireEvent.click(btn("Connect"));
    expect(resolve).toHaveBeenCalledExactlyOnceWith({ secret: "test-password", save: false });
  });

  it("returns save: true when Save to vault is checked", async () => {
    render(ConnectDialogs);
    const resolve = await ask(secretPrompt());
    await fireEvent.input(screen.getByLabelText("Password", { selector: "input" }), { target: { value: "pw" } });
    await fireEvent.click(screen.getByRole("checkbox", { name: "Save to vault" }));
    await fireEvent.submit(document.getElementById("secret-form")!);
    expect(resolve).toHaveBeenCalledExactlyOnceWith({ secret: "pw", save: true });
  });

  it("submitting with an empty password does not answer", async () => {
    render(ConnectDialogs);
    const resolve = await ask(secretPrompt());
    await fireEvent.submit(document.getElementById("secret-form")!);
    expect(resolve).not.toHaveBeenCalled();
  });

  it("passphrase: title/label 'Key passphrase'; no checkbox when it cannot be saved", async () => {
    render(ConnectDialogs);
    await ask(secretPrompt({ kind: "passphrase", canSave: false }));
    expect(screen.getByRole("dialog", { name: "Key passphrase" })).toBeTruthy();
    expect(screen.getByText(/Enter the private key passphrase for/)).toBeTruthy();
    expect((screen.getByLabelText("Key passphrase", { selector: "input" }) as HTMLInputElement).type).toBe("password");
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("wrong password: the error alert is shown and linked to the field", async () => {
    render(ConnectDialogs);
    await ask(secretPrompt({ error: "Wrong password" }));
    expect(screen.getByRole("alert").textContent).toContain("Wrong password");
    const input = screen.getByLabelText("Password", { selector: "input" });
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.getAttribute("aria-describedby")).toBe("secret-err");
  });

  it("jump host: the title names the target", async () => {
    render(ConnectDialogs);
    await ask(secretPrompt({ hop: "jump", target: "deploy@bastion.example" }));
    expect(screen.getByRole("dialog", { name: "Jump host: deploy@bastion.example" })).toBeTruthy();
    expect(screen.getByText("The target server is reached through this jump host.")).toBeTruthy();
  });

  it("proxy password: titled 'Proxy password' and names the proxy, also for a jump host", async () => {
    render(ConnectDialogs);
    await ask(secretPrompt({ kind: "proxyPassword", hop: "jump", target: "alice@proxy.example:8080" }));
    expect(screen.getByRole("dialog", { name: "Proxy password" })).toBeTruthy();
    expect(screen.getByText(/Enter the proxy password for/).textContent).toContain("alice@proxy.example:8080");
    expect(screen.queryByText("The target server is reached through this jump host.")).toBeNull();
    expect((screen.getByLabelText("Proxy password", { selector: "input" }) as HTMLInputElement).type).toBe("password");
  });

  it("Cancel returns null and the typed password does not carry over to the next prompt", async () => {
    render(ConnectDialogs);
    const resolve = await ask(secretPrompt());
    await fireEvent.input(screen.getByLabelText("Password", { selector: "input" }), { target: { value: "pw" } });
    await fireEvent.click(screen.getByRole("checkbox", { name: "Save to vault" }));
    await fireEvent.click(btn("Cancel"));
    expect(resolve).toHaveBeenCalledExactlyOnceWith(null);
    await ask(secretPrompt());
    expect((screen.getByLabelText("Password", { selector: "input" }) as HTMLInputElement).value).toBe("");
    expect((screen.getByRole("checkbox", { name: "Save to vault" }) as HTMLInputElement).checked).toBe(false);
  });

  it("a prompt replaced without its close event (queue advanced) does not leak the password or save flag", async () => {
    render(ConnectDialogs);
    await ask(secretPrompt({ target: "alice@192.0.2.10" }));
    await fireEvent.input(screen.getByLabelText("Password", { selector: "input" }), { target: { value: "pw-1" } });
    await fireEvent.click(screen.getByRole("checkbox", { name: "Save to vault" }));
    await ask(secretPrompt({ target: "alice@192.0.2.20" }));
    expect((screen.getByLabelText("Password", { selector: "input" }) as HTMLInputElement).value).toBe("");
    expect((screen.getByRole("checkbox", { name: "Save to vault" }) as HTMLInputElement).checked).toBe(false);
  });

  it("asked again after a wrong password: Save to vault keeps its tick, the next server starts without", async () => {
    render(ConnectDialogs);
    await ask(secretPrompt({ error: "Wrong password", save: true }));
    expect((screen.getByRole("checkbox", { name: "Save to vault" }) as HTMLInputElement).checked).toBe(true);
    await ask(secretPrompt({ target: "alice@192.0.2.20" }));
    expect((screen.getByRole("checkbox", { name: "Save to vault" }) as HTMLInputElement).checked).toBe(false);
  });

  it("locking the vault hides the prompt and clears the typed password; unlocking shows it again", async () => {
    render(ConnectDialogs);
    const resolve = await ask(secretPrompt());
    await fireEvent.input(screen.getByLabelText("Password", { selector: "input" }), { target: { value: "pw" } });
    app.vault = "locked";
    await tick();
    expect(dialog()).toBeNull();
    app.vault = "unlocked";
    await tick();
    expect((screen.getByLabelText("Password", { selector: "input" }) as HTMLInputElement).value).toBe("");
    expect(resolve).not.toHaveBeenCalled();
  });

  it("end to end: the password and save choice reach the ssh_connect request", async () => {
    const api = backend([
      { status: "needSecret", kind: "password", hop: "target" },
      { status: "connected", connId: "c3" },
    ]);
    render(ConnectDialogs);
    const result = connectSsh(base, "root@srv");
    await flush();
    await fireEvent.input(screen.getByLabelText("Password", { selector: "input" }), { target: { value: "pw" } });
    await fireEvent.click(screen.getByRole("checkbox", { name: "Save to vault" }));
    await fireEvent.click(btn("Connect"));
    expect(await result).toBe("c3");
    expect(api.argsOf("ssh_connect")[1].req).toMatchObject({ secret: "pw", saveSecret: true, jumpSecrets: {} });
  });

  it("accessibility: password prompt (with error and save checkbox)", async () => {
    render(ConnectDialogs);
    await ask(secretPrompt({ error: "Wrong password" }));
    expectAccessibleNames(document.body);
  });
});

describe("ConnectDialogs — Verification (keyboard-interactive)", () => {
  const XSS = `<img src=x onerror="window.__xss=1">`;
  const interactive = {
    status: "needInteractive",
    pendingId: "pend-42",
    hop: "target",
    name: `Name ${XSS}`,
    instructions: `Instructions ${XSS}\nsecond line`,
    prompts: [
      { text: "Verification code: ", echo: false },
      { text: "Username:", echo: true },
      { text: "   ", echo: false },
    ],
  } as const satisfies ConnectResult;

  async function open() {
    const api = backend([structuredClone(interactive) as ConnectResult, { status: "connected", connId: "c4" }]);
    render(ConnectDialogs);
    const result = connectSsh(base, "root@srv");
    await flush();
    return { api, result };
  }

  it("one field per prompt; echo=false is a password, echo=true is text; fallback label for blank prompt text", async () => {
    await open();
    expect(screen.getByRole("dialog", { name: "Verification" })).toBeTruthy();
    const inputs = [...document.querySelectorAll("#interactive-form input")] as HTMLInputElement[];
    expect(inputs).toHaveLength(3);
    const code = screen.getByLabelText("Verification code:") as HTMLInputElement;
    const user = screen.getByLabelText("Username:") as HTMLInputElement;
    const third = screen.getByLabelText("Response 3") as HTMLInputElement;
    expect(inputs).toEqual([code, user, third]);
    expect([code.type, user.type, third.type]).toEqual(["password", "text", "password"]);
    expect(code.autocomplete).toBe("one-time-code");
    expect(user.autocomplete).toBe("off");
    // No profile with a TOTP secret: no fill button
    expect(screen.queryByRole("button", { name: "Fill TOTP code" })).toBeNull();
  });

  it("name and instructions are shown as plain text, not HTML", async () => {
    await open();
    expect(document.querySelector("img")).toBeNull();
    expect((window as { __xss?: number }).__xss).toBeUndefined();
    expect(screen.getByText(`Name ${XSS}`)).toBeTruthy();
    // Line breaks are kept (whitespace-pre-line); normalizer off: exact text
    expect(screen.getByText(`Instructions ${XSS}\nsecond line`, { normalizer: (t) => t })).toBeTruthy();
  });

  it("submit (Enter/Verify) sends the answers in order to ssh_auth_respond", async () => {
    const { api, result } = await open();
    await fireEvent.input(screen.getByLabelText("Verification code:"), { target: { value: "123456" } });
    await fireEvent.input(screen.getByLabelText("Username:"), { target: { value: "alice" } });
    // Fields and the Verify button share one form: Enter submits it in the browser
    const form = document.getElementById("interactive-form") as HTMLFormElement;
    expect((screen.getByLabelText("Verification code:") as HTMLInputElement).form).toBe(form);
    expect(btn("Verify").form).toBe(form);
    expect(btn("Verify").type).toBe("submit");
    await fireEvent.submit(form);
    expect(await result).toBe("c4");
    expect(api.argsOf("ssh_auth_respond")).toEqual([{ pendingId: "pend-42", responses: ["123456", "alice", ""] }]);
    expect(api.called("ssh_auth_cancel")).toBe(false);
  });

  it("Verify button submits the form", async () => {
    const { api, result } = await open();
    await fireEvent.input(screen.getByLabelText("Verification code:"), { target: { value: "1" } });
    await fireEvent.click(btn("Verify"));
    expect(await result).toBe("c4");
    expect(api.argsOf("ssh_auth_respond")[0].responses).toEqual(["1", "", ""]);
  });

  it.each([
    ["Cancel", () => fireEvent.click(btn("Cancel"))],
    ["Esc", () => fireEvent.keyDown(document.body, { key: "Escape" })],
  ])("%s calls ssh_auth_cancel with the pending id and cancels the connection", async (_, act) => {
    const { api, result } = await open();
    await act();
    expect(await result).toBeNull();
    expect(api.argsOf("ssh_auth_cancel")).toEqual([{ pendingId: "pend-42" }]);
    expect(api.called("ssh_auth_respond")).toBe(false);
  });

  it("fields reset between consecutive prompts (previous answer does not carry over)", async () => {
    const api = backend([
      { ...structuredClone(interactive), prompts: [{ text: "Password:", echo: false }] } as ConnectResult,
      { ...structuredClone(interactive), pendingId: "pend-43", prompts: [{ text: "Code:", echo: false }] } as ConnectResult,
      { status: "connected", connId: "c5" },
    ]);
    render(ConnectDialogs);
    const result = connectSsh(base, "root@srv");
    await flush();
    await fireEvent.input(screen.getByLabelText("Password:"), { target: { value: "pw" } });
    await fireEvent.submit(document.getElementById("interactive-form")!);
    await flush();
    expect((screen.getByLabelText("Code:") as HTMLInputElement).value).toBe("");
    await fireEvent.input(screen.getByLabelText("Code:"), { target: { value: "999" } });
    await nextAnswer();
    await fireEvent.submit(document.getElementById("interactive-form")!);
    expect(await result).toBe("c5");
    expect(api.argsOf("ssh_auth_respond")).toEqual([
      { pendingId: "pend-42", responses: ["pw"] },
      { pendingId: "pend-43", responses: ["999"] },
    ]);
  });

  it("Fill TOTP code: only for a profile with a TOTP secret; fills the code field with the current code", async () => {
    app.profiles = [
      {
        id: "p1",
        name: "srv",
        group: null,
        host: "srv.example.com",
        port: 22,
        username: "root",
        auth: "password",
        keyPath: null,
        jumpProfileId: null,
        hasSecret: false,
        hasTotp: true,
      },
    ];
    const queue: ConnectResult[] = [structuredClone(interactive) as ConnectResult, { status: "connected", connId: "c6" }];
    const api = mockApi({
      ssh_connect: () => queue.shift(),
      ssh_auth_respond: () => queue.shift(),
      totp_code: () => ({ code: "287082", remainingSecs: 9 }),
    });
    render(ConnectDialogs);
    const result = connectSsh(base, "root@srv");
    await flush();
    await fireEvent.click(btn("Fill TOTP code"));
    await flush();
    expect(api.argsOf("totp_code")).toEqual([{ profileId: "p1" }]);
    expect((screen.getByLabelText("Verification code:") as HTMLInputElement).value).toBe("287082");
    expect((screen.getByLabelText("Username:") as HTMLInputElement).value).toBe("");
    await fireEvent.submit(document.getElementById("interactive-form")!);
    expect(await result).toBe("c6");
    expect(api.argsOf("ssh_auth_respond")).toEqual([{ pendingId: "pend-42", responses: ["287082", "", ""] }]);
  });

  it("a one-time code that comes late does not go into the next server's prompt", async () => {
    let code!: (v: unknown) => void;
    mockApi({ totp_code: () => new Promise((r) => (code = r)) });
    render(ConnectDialogs);
    const p: Prompt = { type: "interactive", hop: "target", target: "root@a", name: "", instructions: "", prompts: [{ text: "Code:", echo: true }], totpProfileId: "p1" };
    await ask(p);
    await fireEvent.click(btn("Fill TOTP code"));
    await ask({ ...p, target: "root@b" });
    code({ code: "287082", remainingSecs: 9 });
    await flush();
    expect((screen.getByLabelText("Code:") as HTMLInputElement).value).toBe("");
  });

  it("the title names the host for a jump host", async () => {
    render(ConnectDialogs);
    await ask({ type: "interactive", hop: "jump", target: "deploy@bastion.example", name: "", instructions: "", prompts: [] });
    expect(screen.getByRole("dialog", { name: "Verification — jump host: deploy@bastion.example" })).toBeTruthy();
  });

  it("accessibility: verification dialog", async () => {
    await open();
    expectAccessibleNames(document.body);
  });
});
