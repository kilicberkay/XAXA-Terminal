import { emit } from "@tauri-apps/api/event";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onForwardClosed, type ActiveForward } from "../lib/api";
import { app } from "../lib/app.svelte";
import { handleForwardClosed, startForward } from "../lib/forwards.svelte";
import { toasts } from "../lib/toast.svelte";
import ForwardsView from "./ForwardsView.svelte";
import { clearMocks, expectAccessibleNames, flush, mockApi, type Handler } from "./test-utils";

const conns = [
  { connId: "c1", label: "web-01" },
  { connId: "c2", label: "db-01" },
];

const fwd = (id: string, over: Partial<ActiveForward["spec"]> = {}, connId = "c1"): ActiveForward => ({
  id,
  connId,
  spec: { kind: "local", bindHost: "127.0.0.1", bindPort: 8080, destHost: "db.example.com", destPort: 5432, ...over },
});

const field = (name: string) => screen.getByLabelText(name) as HTMLInputElement;
const type = (name: string, value: string) => fireEvent.input(field(name), { target: { value } });
const submit = () => fireEvent.click(screen.getByRole("button", { name: "Start tunnel" }));
const alerts = () => screen.queryAllByRole("alert").map((a) => a.textContent?.trim());
const toastList = () => toasts.map((t) => [t.kind, t.message]);

async function setup(handlers: Record<string, Handler> = {}, connections = conns) {
  const m = mockApi({ forward_list: () => [], forward_start: () => "f-new", ...handlers });
  // As App.svelte does
  void onForwardClosed((e) => handleForwardClosed(e, { c1: {}, c2: {} }));
  const r = render(ForwardsView, { connections });
  await flush();
  return { m, ...r };
}

describe("ForwardsView", () => {
  beforeEach(() => {
    toasts.length = 0;
  });
  afterEach(() => {
    // Unmount the component first: unlisten uses the mocked event bus
    cleanup();
    clearMocks();
  });

  it("a tunnel started elsewhere (a reconnect, the server panel) is listed at once", async () => {
    let list: ActiveForward[] = [];
    const { m } = await setup({ forward_list: () => list, forward_start: () => ((list = [fwd("f1")]), "f1") });
    expect(screen.queryByRole("button", { name: "Stop tunnel 127.0.0.1:8080" })).toBeNull();
    await startForward("c1", fwd("f1").spec);
    await flush();
    expect(screen.getByRole("button", { name: "Stop tunnel 127.0.0.1:8080" })).toBeTruthy();
    expect(m.argsOf("forward_list")).toHaveLength(2);
  });

  it("polls only while its tab is shown and the app unlocked, and loads once when shown again", async () => {
    vi.useFakeTimers();
    try {
      app.tabs = [{ id: "fw", kind: "forwards", panes: [] }, { id: "other", kind: "local", panes: [] }] as unknown as typeof app.tabs;
      Object.assign(app, { vault: "unlocked", activeId: "fw" });
      const m = mockApi({ forward_list: () => [fwd("f1")] });
      render(ForwardsView, { connections: conns });
      await vi.advanceTimersByTimeAsync(4100);
      const calls = () => m.argsOf("forward_list").length;
      expect(calls()).toBe(3);
      app.activeId = "other";
      await vi.advanceTimersByTimeAsync(0);
      const hidden = calls();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(calls()).toBe(hidden);
      app.activeId = "fw";
      await vi.advanceTimersByTimeAsync(0);
      expect(calls()).toBe(hidden + 1);
    } finally {
      vi.useRealTimers();
      Object.assign(app, { vault: "loading", activeId: null, tabs: [] });
    }
  });

  it("without an open connection shows info instead of the form; active tunnels are still listed", async () => {
    const { m } = await setup({ forward_list: () => [fwd("f1")] }, []);
    expect(screen.getByText(/requires an open SSH connection/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Start tunnel" })).toBeNull();
    expect(m.called("forward_list")).toBe(true);
    expect(screen.getByRole("button", { name: "Stop tunnel 127.0.0.1:8080" })).toBeTruthy();
  });

  it("shows loading instead of the empty state until the list response arrives", async () => {
    let release!: (v: ActiveForward[]) => void;
    mockApi({ forward_list: () => new Promise<ActiveForward[]>((r) => (release = r)) });
    render(ForwardsView, { connections: conns });
    await flush();
    expect(screen.getByText("Loading…")).toBeTruthy();
    release([]);
    await flush();
    expect(screen.queryByText("Loading…")).toBeNull();
  });

  it("ignores a stale list response after a tunnel closes", async () => {
    let resolveOld!: (list: ActiveForward[]) => void;
    const old = new Promise<ActiveForward[]>((resolve) => { resolveOld = resolve; });
    let first = true;
    const { m } = await setup({
      forward_list: () => {
        if (!first) return [];
        first = false;
        return old;
      },
    });
    await emit("forward-closed", { forwardId: "f1", error: null });
    await flush();
    expect(m.argsOf("forward_list")).toHaveLength(2);
    resolveOld([fwd("f1")]);
    await flush();
    expect(screen.queryByRole("button", { name: "Stop tunnel 127.0.0.1:8080" })).toBeNull();
  });

  it("supported types are local (-L), remote (-R) and dynamic (-D); local is the default", async () => {
    await setup();
    const radios = screen.getAllByRole("radio") as HTMLInputElement[];
    expect(radios.map((r) => r.labels?.[0].textContent?.trim())).toEqual(["Local (-L)", "Remote (-R)", "Dynamic SOCKS (-D)"]);
    expect((screen.getByRole("radio", { name: "Local (-L)" }) as HTMLInputElement).checked).toBe(true);
    expect(field("Destination address")).toBeTruthy();
    expect(field("Destination port")).toBeTruthy();
  });

  it("the form follows the chosen server to its new connection and never switches to another one", async () => {
    const { m, rerender } = await setup();
    await fireEvent.change(field("Connection"), { target: { value: "c2" } });
    await type("Local port", "8080");
    await type("Destination address", "db");
    await type("Destination port", "5432");
    await rerender({ connections: [conns[0]] });
    await flush();
    expect(field("Connection").value).toBe("");
    expect(screen.getByRole("option", { name: "Choose a connection" })).toBeTruthy();
    expect((screen.getByRole("button", { name: "Start tunnel" }) as HTMLButtonElement).disabled).toBe(true);
    await rerender({ connections: [conns[0], { connId: "c3", label: "db-01" }] });
    await flush();
    expect(field("Connection").value).toBe("c3");
    await submit();
    await flush();
    expect(m.argsOf("forward_start").map((a) => a.connId)).toEqual(["c3"]);
  });

  it("submitting an empty form shows field errors and sends no request", async () => {
    const { m } = await setup();
    expect(alerts()).toEqual([]);
    await submit();
    expect(alerts()).toEqual(["Enter a port between 1 and 65535.", "Destination address is required.", "Enter a port between 1 and 65535."]);
    expect(field("Local port").getAttribute("aria-invalid")).toBe("true");
    expect(field("Local port").getAttribute("aria-describedby")).toBe("fw-bport-err");
    expect(field("Destination address").getAttribute("aria-invalid")).toBe("true");
    expect(field("Destination port").getAttribute("aria-invalid")).toBe("true");
    expect(field("Listen address").getAttribute("aria-invalid")).toBe("false");
    expect(m.called("forward_start")).toBe(false);
  });

  it("an empty listen address is rejected", async () => {
    const { m } = await setup();
    await type("Listen address", "   ");
    await type("Local port", "8080");
    await type("Destination address", "db");
    await type("Destination port", "5432");
    await submit();
    expect(alerts()).toEqual(["Address is required."]);
    expect(field("Listen address").getAttribute("aria-invalid")).toBe("true");
    expect(m.called("forward_start")).toBe(false);
  });

  it.each(["0", "65536", "abc", "80a", "-1", "1.5", "123456"])("invalid port is rejected: %s", async (port) => {
    const { m } = await setup();
    await type("Local port", port);
    await type("Destination address", "db");
    await type("Destination port", port);
    await submit();
    expect(alerts()).toEqual(["Enter a port between 1 and 65535.", "Enter a port between 1 and 65535."]);
    expect(m.called("forward_start")).toBe(false);
  });

  it("errors clear as soon as they are fixed", async () => {
    await setup();
    await submit();
    expect(alerts()).toHaveLength(3);
    await type("Local port", "1");
    await type("Destination address", "db");
    await type("Destination port", "65535");
    expect(alerts()).toEqual([]);
  });

  it("local tunnel: forward_start gets the full spec (trimmed, numeric ports) and success is announced", async () => {
    const { m } = await setup();
    await type("Listen address", " 127.0.0.1 ");
    await type("Local port", " 8080 ");
    await type("Destination address", "  db.example.com ");
    await type("Destination port", "5432");
    await submit();
    await flush();
    expect(m.argsOf("forward_start")).toEqual([
      {
        connId: "c1",
        spec: { kind: "local", bindHost: "127.0.0.1", bindPort: 8080, destHost: "db.example.com", destPort: 5432 },
      },
    ]);
    expect(toastList()).toEqual([["success", "Tunnel started: 127.0.0.1:8080"]]);
    // Local port is cleared, the list reloads; no errors shown
    expect(field("Local port").value).toBe("");
    expect(alerts()).toEqual([]);
    expect(m.argsOf("forward_list")).toHaveLength(2);
  });

  it("dynamic tunnel: destination fields are hidden, not validated and sent as null", async () => {
    const { m } = await setup();
    await type("Destination address", "old-target");
    await fireEvent.click(screen.getByRole("radio", { name: "Dynamic SOCKS (-D)" }));
    expect(screen.queryByLabelText("Destination address")).toBeNull();
    expect(screen.queryByLabelText("Destination port")).toBeNull();
    expect(screen.getByText(/Opens a local SOCKS5 proxy/)).toBeTruthy();
    await type("Local port", "1080");
    await submit();
    await flush();
    expect(m.argsOf("forward_start")).toEqual([
      { connId: "c1", spec: { kind: "dynamic", bindHost: "127.0.0.1", bindPort: 1080, destHost: null, destPort: null } },
    ]);
    expect(toastList()).toEqual([["success", "Tunnel started: 127.0.0.1:1080"]]);
  });

  it("dynamic tunnel: an address other computers can reach is a field error, not a warning that it will be shared", async () => {
    const { m } = await setup();
    await type("Listen address", "0.0.0.0");
    expect(alerts().join()).toContain("other machines on the network");
    await fireEvent.click(screen.getByRole("radio", { name: "Dynamic SOCKS (-D)" }));
    expect(alerts()).toEqual([]);
    await type("Local port", "1080");
    await submit();
    expect(alerts()).toEqual(["A SOCKS tunnel only works on this computer. Use 127.0.0.1."]);
    expect(field("Listen address").getAttribute("aria-invalid")).toBe("true");
    expect(m.called("forward_start")).toBe(false);
    await type("Listen address", "localhost");
    expect(alerts()).toEqual([]);
  });

  it("remote (-R): server port to a destination on this computer; save to profile adds the tunnel to the profile", async () => {
    app.connections = { c1: { label: "web", profileId: "p1", status: "connected" } };
    app.profiles = [
      {
        id: "p1",
        name: "web",
        group: null,
        host: "web.example.com",
        port: 22,
        username: "deploy",
        auth: "password",
        keyPath: null,
        jumpProfileId: null,
        hasSecret: false,
      },
    ];
    const { m } = await setup({ profile_save: (x) => ({ ...(x.profile as object), hasSecret: false }), profiles_list: () => app.profiles });
    await fireEvent.click(screen.getByRole("radio", { name: "Remote (-R)" }));
    await type("Server port", "9000");
    await type("Destination (from this computer)", "localhost");
    await type("Destination port", "3000");
    const spec = { kind: "remote", bindHost: "127.0.0.1", bindPort: 9000, destHost: "localhost", destPort: 3000 };
    await fireEvent.click(screen.getByRole("button", { name: "Save to “web”" }));
    await flush();
    expect(m.argsOf("profile_save")[0].profile).toMatchObject({ id: "p1", tunnels: [spec] });
    await submit();
    await flush();
    expect(m.argsOf("forward_start")).toEqual([{ connId: "c1", spec }]);
    app.connections = {};
    app.profiles = [];
  });

  it("an IPv6 listen address is shown in brackets", async () => {
    await setup();
    await type("Listen address", "::1");
    await type("Local port", "9000");
    await fireEvent.click(screen.getByRole("radio", { name: "Dynamic SOCKS (-D)" }));
    await submit();
    await flush();
    expect(toastList()).toEqual([["success", "Tunnel started: [::1]:9000"]]);
  });

  it("the selected connection is used", async () => {
    const { m } = await setup();
    await fireEvent.change(screen.getByLabelText("Connection"), { target: { value: "c2" } });
    await fireEvent.click(screen.getByRole("radio", { name: "Dynamic SOCKS (-D)" }));
    await type("Local port", "1080");
    await submit();
    await flush();
    expect(m.argsOf("forward_start")[0].connId).toBe("c2");
  });

  it("after the selected connection closed, another one is used only once it is chosen", async () => {
    const { m, rerender } = await setup();
    await fireEvent.change(screen.getByLabelText("Connection"), { target: { value: "c2" } });
    await rerender({ connections: [conns[0]] });
    expect((screen.getByLabelText("Connection") as HTMLSelectElement).value).toBe("");
    await fireEvent.change(screen.getByLabelText("Connection"), { target: { value: "c1" } });
    await fireEvent.click(screen.getByRole("radio", { name: "Dynamic SOCKS (-D)" }));
    await type("Local port", "1080");
    await submit();
    await flush();
    expect(m.argsOf("forward_start")[0].connId).toBe("c1");
  });

  it("a non-loopback listen address shows a network exposure warning", async () => {
    await setup();
    expect(screen.queryByText(/is not a loopback address/)).toBeNull();
    await type("Listen address", "0.0.0.0");
    const warn = screen.getByText(/is not a loopback address/).closest("[role=alert]") as HTMLElement;
    expect(warn).toBeTruthy();
    expect(within(warn).getByText("0.0.0.0")).toBeTruthy();
    for (const h of ["localhost", "127.0.0.2", "::1", "[::1]"]) {
      await type("Listen address", h);
      expect(screen.queryByText(/is not a loopback address/)).toBeNull();
    }
  });

  it("a start error is reported, the form is kept and the list reloads", async () => {
    const { m } = await setup({
      forward_start: () => {
        throw "Address in use";
      },
    });
    await fireEvent.click(screen.getByRole("radio", { name: "Dynamic SOCKS (-D)" }));
    await type("Local port", "1080");
    await submit();
    await flush();
    expect(toastList()).toEqual([["error", "Address in use"]]);
    expect(field("Local port").value).toBe("1080");
    expect(m.argsOf("forward_list")).toHaveLength(2);
    expect((screen.getByRole("button", { name: "Start tunnel" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("the button is disabled while the request runs and no second submit happens", async () => {
    let resolve!: (v: string) => void;
    const { m } = await setup({ forward_start: () => new Promise<string>((r) => (resolve = r)) });
    await fireEvent.click(screen.getByRole("radio", { name: "Dynamic SOCKS (-D)" }));
    await type("Local port", "1080");
    await submit();
    await flush();
    const btn = screen.getByRole("button", { name: "Start tunnel" }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    await fireEvent.submit(btn.form!);
    expect(m.argsOf("forward_start")).toHaveLength(1);
    resolve("f1");
    await flush();
    expect(btn.disabled).toBe(false);
  });

  it("active tunnels are listed in a table", async () => {
    await setup({
      forward_list: () => [
        fwd("f1"),
        { ...fwd("f2", { kind: "dynamic", bindHost: "0.0.0.0", bindPort: 1080, destHost: null, destPort: null }, "c2"), error: "Forwarding refused" },
        fwd("f3", { bindHost: "::1", bindPort: 2222, destHost: "2001:db8::1", destPort: 22 }, "deadbeefcafe"),
      ],
    });
    expect(screen.getByRole("heading", { name: /Active tunnels/ }).textContent).toMatch(/3/);
    const rows = screen.getAllByRole("row").slice(1);
    const cells = rows.map((r) => within(r).getAllByRole("cell").map((c) => c.textContent?.replace(/\s+/g, " ").trim()));
    expect(cells).toEqual([
      ["-L Local", "127.0.0.1:8080", "db.example.com:5432", "web-01", "Stop"],
      ["-D Dynamic", "0.0.0.0:1080 exposed to the network", "SOCKS5", "db-01 Forwarding refused", "Stop"],
      ["-L Local", "[::1]:2222", "[2001:db8::1]:22", "In another window", "Stop"],
    ]);
    // The bind → destination arrow is an icon that mirrors in right-to-left languages
    expect(within(rows[0]).getAllByRole("cell")[2].querySelector("svg")?.getAttribute("class")).toContain("rtl:-scale-x-100");
    // -L and -D badges look different; addresses are selectable
    const badges = rows.map((r) => r.querySelector(".badge")?.className ?? "");
    expect(badges[0]).toContain("bg-accent-soft");
    expect(badges[1]).toContain("bg-warn-soft");
    expect(rows[0].querySelector(".select-text")?.textContent).toBe("127.0.0.1:8080");
  });

  it("the copy button copies the local address and shows a toast", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    await setup({ forward_list: () => [fwd("f1")] });
    await fireEvent.click(screen.getByRole("button", { name: "Copy 127.0.0.1:8080" }));
    await flush();
    expect(writeText).toHaveBeenCalledWith("127.0.0.1:8080");
    expect(toastList()).toEqual([["success", "Copied: 127.0.0.1:8080"]]);
  });

  it("Stop all asks for confirmation; Cancel stops nothing", async () => {
    const { m } = await setup({ forward_list: () => [fwd("f1"), fwd("f2", { bindPort: 9090 })] });
    await fireEvent.click(screen.getByRole("button", { name: "Stop all" }));
    const dialog = screen.getByRole("dialog", { name: "Stop all tunnels?" });
    expect(within(dialog).getByText("2 active tunnels will stop.")).toBeTruthy();
    await fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await flush();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(m.called("forward_stop")).toBe(false);
  });

  it("confirming Stop all stops every tunnel and lists them as stopped", async () => {
    let list = [fwd("f1"), fwd("f2", { bindPort: 9090 })];
    const { m } = await setup({
      forward_list: () => list,
      forward_stop: (a) => {
        list = list.filter((f) => f.id !== a.forwardId);
      },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Stop all" }));
    const dialog = screen.getByRole("dialog", { name: "Stop all tunnels?" });
    await fireEvent.click(within(dialog).getByRole("button", { name: "Stop all" }));
    await flush();
    expect(m.argsOf("forward_stop")).toEqual([{ forwardId: "f1" }, { forwardId: "f2" }]);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("button", { name: "Stop all" })).toBeNull();
    expect(screen.getByRole("button", { name: "Restart tunnel 127.0.0.1:8080" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Restart tunnel 127.0.0.1:9090" })).toBeTruthy();
  });

  it("a stopped tunnel can be restarted with the same spec on its connection, or dismissed", async () => {
    const spec = { kind: "remote" as const, bindHost: "192.0.2.10", bindPort: 9000, destHost: "localhost", destPort: 3000 };
    let list = [fwd("f1", spec, "c2"), fwd("f2", { bindPort: 9090 })];
    const { m } = await setup({
      forward_list: () => list,
      forward_stop: (a) => {
        list = list.filter((f) => f.id !== a.forwardId);
      },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Stop tunnel 192.0.2.10:9000" }));
    await fireEvent.click(screen.getByRole("button", { name: "Stop tunnel 127.0.0.1:9090" }));
    await flush();
    expect(screen.getByRole("heading", { name: /Stopped tunnels/ })).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "Restart tunnel 192.0.2.10:9000" }));
    await flush();
    expect(m.argsOf("forward_start")).toEqual([{ connId: "c2", spec }]);
    expect(toastList()).toEqual([["success", "Tunnel started: 192.0.2.10:9000"]]);
    expect(screen.queryByRole("button", { name: "Restart tunnel 192.0.2.10:9000" })).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "Remove 127.0.0.1:9090 from the list" }));
    expect(screen.queryByRole("heading", { name: /Stopped tunnels/ })).toBeNull();
  });

  it("a closed tunnel is listed as stopped; Restart is disabled once its connection is gone", async () => {
    let list = [fwd("f1")];
    const { rerender } = await setup({ forward_list: () => list, forward_start: () => "f1" });
    await startForward("c1", fwd("f1").spec);
    list = [];
    await emit("forward-closed", { forwardId: "f1", error: null });
    await flush();
    const restart = screen.getByRole("button", { name: "Restart tunnel 127.0.0.1:8080" }) as HTMLButtonElement;
    expect(restart.disabled).toBe(false);
    await rerender({ connections: [conns[1]] });
    await flush();
    expect(restart.disabled).toBe(true);
  });

  it("Stop all is hidden with a single tunnel", async () => {
    await setup({ forward_list: () => [fwd("f1")] });
    expect(screen.queryByRole("button", { name: "Stop all" })).toBeNull();
  });

  it("shows the empty state without tunnels", async () => {
    await setup();
    expect(screen.getByText("No active tunnels.")).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("shows an error when the list fails; Refresh retries", async () => {
    let fail = true;
    const { m } = await setup({
      forward_list: () => {
        if (fail) throw "Vault is locked";
        return [fwd("f1")];
      },
    });
    expect(alerts()).toEqual(["Couldn't load tunnels: Vault is locked"]);
    fail = false;
    await fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await flush();
    expect(alerts()).toEqual([]);
    expect(m.argsOf("forward_list")).toHaveLength(2);
    expect(screen.getAllByRole("row")).toHaveLength(2);
  });

  it("Stop calls forward_stop with the tunnel id and reloads the list", async () => {
    let list = [fwd("f1"), fwd("f2", { bindPort: 9090 })];
    const { m } = await setup({
      forward_list: () => list,
      forward_stop: (a) => {
        list = list.filter((f) => f.id !== a.forwardId);
      },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Stop tunnel 127.0.0.1:9090" }));
    await flush();
    expect(m.argsOf("forward_stop")).toEqual([{ forwardId: "f2" }]);
    expect(m.argsOf("forward_list")).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "Stop tunnel 127.0.0.1:9090" })).toBeNull();
    expect(screen.getByRole("button", { name: "Stop tunnel 127.0.0.1:8080" })).toBeTruthy();
  });

  it("a stop error is reported and the list still reloads", async () => {
    const { m } = await setup({
      forward_list: () => [fwd("f1")],
      forward_stop: () => {
        throw "Tunnel not found";
      },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Stop tunnel 127.0.0.1:8080" }));
    await flush();
    expect(toastList()).toEqual([["error", "Tunnel not found"]]);
    expect(m.argsOf("forward_list")).toHaveLength(2);
  });

  it("the forward-closed event reloads the list and reports any error", async () => {
    let list = [fwd("f1")];
    const { m } = await setup({ forward_list: () => list });
    list = [];
    await emit("forward-closed", { forwardId: "f1", error: null });
    await flush();
    expect(m.argsOf("forward_list")).toHaveLength(2);
    expect(toastList()).toEqual([]);
    expect(screen.getByText("No active tunnels.")).toBeTruthy();

    // Another window's tunnel is reported there; the loss of the connection has its own message
    await emit("forward-closed", { forwardId: "f9", error: "Listener failed" });
    await startForward("c1", fwd("f1").spec);
    await emit("forward-closed", { forwardId: "f-new", error: "err.ssh.closed" });
    expect(toastList()).toEqual([]);
    await startForward("c1", fwd("f1").spec);
    await emit("forward-closed", { forwardId: "f-new", error: "Listener failed" });
    await flush();
    expect(toastList()).toEqual([["error", "Tunnel closed: 127.0.0.1:8080: Listener failed"]]);
  });

  it("a tunnel that dies without this tab open is reported, and listed as stopped when it opens", async () => {
    const { m, unmount } = await setup();
    unmount();
    await startForward("c1", fwd("f1").spec);
    await emit("forward-closed", { forwardId: "f-new", error: "Listener failed" });
    await flush();
    expect(m.argsOf("forward_list")).toHaveLength(1);
    expect(toastList()).toEqual([["error", "Tunnel closed: 127.0.0.1:8080: Listener failed"]]);
    render(ForwardsView, { connections: conns });
    await flush();
    expect(screen.getByRole("button", { name: "Restart tunnel 127.0.0.1:8080" })).toBeTruthy();
  });

  it("Stop all names tunnels of other windows and says how many stopped", async () => {
    await setup({
      forward_list: () => [fwd("f1"), fwd("f2", { bindPort: 9090 }), fwd("f3", { bindPort: 7070 }, "other")],
      forward_stop: (a) => {
        if (a.forwardId !== "f1") throw "Tunnel not found";
      },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Stop all" }));
    const dialog = screen.getByRole("dialog", { name: "Stop all tunnels?" });
    expect(dialog.textContent).toContain("3 active tunnels will stop.");
    expect(dialog.textContent).toContain("1 of them belongs to another window.");
    await fireEvent.click(within(dialog).getByRole("button", { name: "Stop all" }));
    await flush();
    expect(toastList()).toEqual([["error", "1 of 3 tunnels stopped: Tunnel not found"]]);
  });

  it("accessibility: controls are named in form, error and list states", async () => {
    const { container } = await setup({ forward_list: () => [fwd("f1")], forward_stop: () => undefined });
    expectAccessibleNames(container);
    await fireEvent.click(screen.getByRole("button", { name: "Stop tunnel 127.0.0.1:8080" }));
    await flush();
    expectAccessibleNames(container);
    await submit();
    expectAccessibleNames(container);
    await fireEvent.click(screen.getByRole("radio", { name: "Dynamic SOCKS (-D)" }));
    expectAccessibleNames(container);
  });
});
