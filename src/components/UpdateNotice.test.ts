import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// settings.svelte.ts needs matchMedia when it loads; jsdom has none
vi.hoisted(() => {
  window.matchMedia ??= ((media: string) => ({
    matches: false,
    media,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
});

vi.mock("@tauri-apps/plugin-updater", () => ({ check: vi.fn() }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: vi.fn() }));

import { relaunch } from "@tauri-apps/plugin-process";
import { check, type DownloadEvent, type Update } from "@tauri-apps/plugin-updater";
import { app } from "../lib/app.svelte";
import { settings } from "../lib/settings.svelte";
import { toasts } from "../lib/toast.svelte";
import { updates } from "../lib/updates.svelte";
import UpdateNotice from "./UpdateNotice.svelte";
import { clearMocks, expectAccessibleNames, flush, mockApi } from "./test-utils";

const checkMock = vi.mocked(check);
const relaunchMock = vi.mocked(relaunch);

type OnEvent = (e: DownloadEvent) => void;

/** Test-controlled download: events via `emit`, result via `finish`/`fail` */
function fakeUpdate(over: Partial<Update> = {}) {
  const ctl = { emit: (() => {}) as OnEvent, finish: () => {}, fail: (_e: unknown) => {} };
  const download = vi.fn(
    (cb?: OnEvent) =>
      new Promise<void>((res, rej) => {
        ctl.emit = cb ?? (() => {});
        ctl.finish = res;
        ctl.fail = rej;
      }),
  );
  const u = {
    version: "1.2.0",
    currentVersion: "1.1.0",
    date: "2026-12-01T12:00:00Z",
    body: "Bug fixes",
    download,
    install: async () => {},
    ...over,
  } as unknown as Update;
  return { u, ctl, download };
}

/** Turned on in any window: only the main window has this notice and the updater */
it("turning on background download fetches an update that is already known, once", async () => {
  const { u, ctl, download } = fakeUpdate();
  mockApi();
  Object.assign(settings, { checkUpdates: true, autoDownloadUpdates: false });
  Object.assign(updates, { available: u, phase: "idle" });
  render(UpdateNotice);
  await flush();
  expect(download).not.toHaveBeenCalled();
  settings.autoDownloadUpdates = true;
  await flush();
  expect(download).toHaveBeenCalledOnce();
  ctl.fail("offline");
  await flush();
  expect(download).toHaveBeenCalledOnce();
  Object.assign(settings, { checkUpdates: null, autoDownloadUpdates: false });
  Object.assign(updates, { available: null, phase: "idle" });
  clearMocks();
});

const dialog = () => document.querySelector("dialog") as HTMLDialogElement | null;
const consent = () => screen.queryByRole("region", { name: "Check for updates automatically?" });
const badge = () => screen.queryByRole("button", { name: /Update: v/ });
const storedSettings = () => JSON.parse(localStorage.getItem("xaxa.settings") ?? "{}");

async function openWith(over: Partial<Update> = {}) {
  const f = fakeUpdate(over);
  updates.available = f.u;
  updates.dialogOpen = true;
  render(UpdateNotice);
  await tick();
  return f;
}

// Not shuffled (--sequence.shuffle): the auto-check test below must run first (startAutoChecks runs once per module)
describe("UpdateNotice", { shuffle: false }, () => {
  beforeEach(() => {
    toasts.length = 0;
    updates.available = null;
    updates.checking = false;
    updates.phase = "idle";
    updates.progress = null;
    updates.newer = null;
    updates.dialogOpen = false;
    updates.managed = false;
    updates.packaged = false;
    settings.checkUpdates = null;
    app.vault = "unlocked";
    app.connections = {};
    checkMock.mockReset().mockResolvedValue(null);
    relaunchMock.mockReset().mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // startAutoChecks runs once per module, so this must be the first test
  it("auto-check starts when the vault unlocks: first check after ~10 s", async () => {
    vi.useFakeTimers();
    settings.checkUpdates = true;
    app.vault = "locked";
    render(UpdateNotice);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(checkMock).not.toHaveBeenCalled();

    app.vault = "unlocked";
    await vi.advanceTimersByTimeAsync(9_999);
    expect(checkMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(checkMock).toHaveBeenCalledTimes(1);
    expect(checkMock).toHaveBeenCalledWith({ timeout: 30_000 });
  });

  it("shows no consent card or badge while the vault is locked", () => {
    app.vault = "locked";
    updates.available = fakeUpdate().u;
    render(UpdateNotice);
    expect(consent()).toBeNull();
    expect(badge()).toBeNull();
  });

  it("asks with a consent card if no choice was made yet; sends no request until answered", async () => {
    render(UpdateNotice);
    const card = consent()!;
    expect(card).not.toBeNull();
    expect(within(card).getByText(/no identifying information is sent/)).toBeTruthy();
    expect(within(card).getByRole("button", { name: "Yes" })).toBeTruthy();
    expect(within(card).getByRole("button", { name: "No" })).toBeTruthy();
    await flush();
    expect(checkMock).not.toHaveBeenCalled();
  });

  it("No: stores the preference as false, closes the card, does not check", async () => {
    render(UpdateNotice);
    await fireEvent.click(within(consent()!).getByRole("button", { name: "No" }));
    await flush();
    expect(settings.checkUpdates).toBe(false);
    expect(storedSettings().checkUpdates).toBe(false);
    expect(consent()).toBeNull();
    expect(checkMock).not.toHaveBeenCalled();
  });

  it("Yes: stores the preference as true, closes the card and checks right away", async () => {
    render(UpdateNotice);
    await fireEvent.click(within(consent()!).getByRole("button", { name: "Yes" }));
    await flush();
    expect(settings.checkUpdates).toBe(true);
    expect(storedSettings().checkUpdates).toBe(true);
    expect(consent()).toBeNull();
    expect(checkMock).toHaveBeenCalledTimes(1);
  });

  it("shows the badge if a new version is found after Yes", async () => {
    checkMock.mockResolvedValue(fakeUpdate().u);
    render(UpdateNotice);
    await fireEvent.click(within(consent()!).getByRole("button", { name: "Yes" }));
    await flush();
    expect(badge()?.textContent?.trim()).toBe("Update: v1.2.0");
  });

  it("shows no card if the package manager updates the app or the preference is already set", async () => {
    updates.managed = true;
    const { unmount } = render(UpdateNotice);
    expect(consent()).toBeNull();
    unmount();
    updates.managed = false;
    settings.checkUpdates = false;
    render(UpdateNotice);
    expect(consent()).toBeNull();
  });

  it("a .deb/.rpm install still gets the consent card", () => {
    updates.managed = true;
    updates.packaged = true;
    render(UpdateNotice);
    expect(consent()).not.toBeNull();
  });

  it("a .deb/.rpm install: the dialog links to the release page and offers no install", async () => {
    const ipc = mockApi();
    updates.managed = true;
    updates.packaged = true;
    settings.checkUpdates = true;
    const { download } = await openWith();
    const d = within(dialog()!);
    expect(badge()).not.toBeNull();
    expect(d.getByText(/download the new \.deb or \.rpm from the release page/)).toBeTruthy();
    expect(d.queryByText(/open sessions are closed/)).toBeNull();
    expect(d.queryByRole("button", { name: "Download and install" })).toBeNull();
    await fireEvent.click(d.getByRole("button", { name: "Open release page" }));
    await flush();
    expect(ipc.argsOf("open_external_url")).toEqual([{ url: "https://github.com/kilicberkay/xaxa-terminal/releases/tag/v1.2.0" }]);
    expect(download).not.toHaveBeenCalled();
    clearMocks();
  });

  it("shows the badge when a new version exists; clicking it opens the details dialog", async () => {
    settings.checkUpdates = true;
    updates.available = fakeUpdate().u;
    render(UpdateNotice);
    expect(dialog()?.open).toBe(false);
    await fireEvent.click(badge()!);
    expect(updates.dialogOpen).toBe(true);
    expect(dialog()?.open).toBe(true);
    expect(screen.getByRole("dialog", { name: "Update: v1.2.0" })).toBeTruthy();
  });

  it("no badge or dialog without a new version", () => {
    settings.checkUpdates = true;
    render(UpdateNotice);
    expect(badge()).toBeNull();
    expect(dialog()).toBeNull();
  });

  it("the dialog shows version info and date; Close closes it", async () => {
    await openWith();
    const d = within(dialog()!);
    const pairs = [...dialog()!.querySelectorAll("dt")].map((dt) => [dt.textContent, dt.nextElementSibling?.textContent]);
    expect(pairs).toEqual([
      ["New version", "v1.2.0"],
      ["Current version", "v1.1.0"],
      ["Release date", "December 1, 2026"],
    ]);
    expect(d.getByText("Bug fixes")).toBeTruthy();
    // The × in the header and the text button at the bottom are both "Close"; the bottom one is clicked
    const closers = d.getAllByRole("button", { name: "Close" });
    expect(closers).toHaveLength(2);
    await fireEvent.click(closers[1]);
    await tick();
    expect(updates.dialogOpen).toBe(false);
    expect(dialog()?.open).toBe(false);
  });

  it("hides an invalid date and empty release notes", async () => {
    await openWith({ date: "invalid", body: "   " });
    expect(within(dialog()!).queryByText("Release date")).toBeNull();
    expect(within(dialog()!).queryByText("Release notes")).toBeNull();
  });

  it("shows release notes as plain text; creates no HTML elements", async () => {
    const body = `  <img src=x onerror="alert(1)"><script>alert(2)</script><b>bold</b> & <a href="javascript:alert(3)">link</a>\nline 2  `;
    await openWith({ body });
    const pre = dialog()!.querySelector("pre")!;
    expect(pre.textContent).toBe(body.trim());
    expect(pre.children).toHaveLength(0);
    for (const sel of ["img", "script", "b", "a"]) expect(dialog()!.querySelector(sel)).toBeNull();
  });

  it("Markdown release notes lose their markup", async () => {
    await openWith({ body: "### File transfer\n- **Resume** uploads\n- See [docs](https://example.com/very/long/path)" });
    expect(dialog()!.querySelector("pre")!.textContent).toBe("File transfer\n• Resume uploads\n• See docs");
  });

  it("follows a replaced update: version and notes change in the open dialog", async () => {
    await openWith();
    updates.available = fakeUpdate({ version: "1.3.0", body: "- Newer fixes" }).u;
    await tick();
    expect(dialog()!.open).toBe(true);
    expect(within(dialog()!).getByText("v1.3.0")).toBeTruthy();
    expect(dialog()!.querySelector("pre")!.textContent).toBe("• Newer fixes");
  });

  it("installed with a newer release out: says it is offered after the restart", async () => {
    await openWith();
    updates.phase = "installed";
    await tick();
    const status = within(dialog()!).getByRole("status");
    expect(status.textContent?.trim()).toBe("Update installed. Restart to apply it.");
    updates.newer = "10.0.0";
    await tick();
    expect(status.textContent?.trim()).toBe(
      "Update installed. Restart to apply it. A newer version (v10.0.0) is also available; it will be offered after the restart.",
    );
  });

  it("the restart warning shows the number of open connections", async () => {
    app.connections = {
      a: { label: "web", profileId: null, status: "connected" },
      b: { label: "db", profileId: "p1", status: "connected" },
      c: { label: "old", profileId: null, status: "closed" },
      d: { label: "new", profileId: null, status: "connecting" },
    };
    await openWith();
    const warn = within(dialog()!).getByText(/open sessions are closed/);
    expect(warn.textContent).toContain("are closed (2 connections open now).");

    app.connections.a.status = "closed";
    await tick();
    expect(warn.textContent).toContain("(1 connection open now)");

    // A restart closes FTP, S3, WebDAV and remote desktop sessions too
    app.tabs = [{ id: "t1", kind: "ftp", connId: "f1", title: "files" } as (typeof app.tabs)[number]];
    app.connections = { f1: { label: "files", profileId: null, status: "connected" } };
    await tick();
    expect(warn.textContent).toContain("(1 connection open now)");

    app.tabs = [];
    app.connections = {};
    await tick();
    expect(warn.textContent).toContain("open sessions are closed.");
    expect(warn.textContent).not.toContain("open now");
  });

  it("shows download progress as a percentage; asks to restart when done", async () => {
    const { ctl, download } = await openWith();
    const d = within(dialog()!);
    await fireEvent.click(d.getByRole("button", { name: "Download and install" }));
    expect(download).toHaveBeenCalledTimes(1);
    expect((d.getByRole("button", { name: "Download and install" }) as HTMLButtonElement).disabled).toBe(true);
    expect(d.getByRole("status").textContent?.trim()).toBe("Downloading…");

    ctl.emit({ event: "Started", data: { contentLength: 1000 } });
    ctl.emit({ event: "Progress", data: { chunkLength: 250 } });
    await tick();
    const bar = d.getByRole("progressbar", { name: "Download progress" });
    expect(bar.getAttribute("aria-valuenow")).toBe("25");
    expect(d.getByRole("status").textContent?.trim()).toBe("Downloading: 25%");

    ctl.emit({ event: "Progress", data: { chunkLength: 755 } });
    await tick();
    expect(d.getByRole("status").textContent?.trim()).toBe("Downloading: 100%");

    ctl.emit({ event: "Finished" });
    ctl.finish();
    await flush();
    expect(d.getByRole("status").textContent).toBe("Update installed. Restart to apply it.");
    expect(d.queryByRole("button", { name: "Download and install" })).toBeNull();
    expect(relaunchMock).not.toHaveBeenCalled();

    await fireEvent.click(d.getByRole("button", { name: "Restart" }));
    await flush();
    expect(relaunchMock).toHaveBeenCalledTimes(1);
  });

  it("shows indeterminate progress when the size is unknown", async () => {
    const { ctl } = await openWith();
    await fireEvent.click(screen.getByRole("button", { name: "Download and install" }));
    ctl.emit({ event: "Started", data: {} });
    ctl.emit({ event: "Progress", data: { chunkLength: 500 } });
    await tick();
    expect(screen.getByRole("status").textContent?.trim()).toBe("Downloading…");
    expect(screen.getByRole("progressbar").hasAttribute("aria-valuenow")).toBe(false);
  });

  it("reports a download/install error and allows retrying", async () => {
    const { ctl, download } = await openWith();
    await fireEvent.click(screen.getByRole("button", { name: "Download and install" }));
    ctl.fail("signature verification failed");
    await flush();
    expect(toasts.map((t) => [t.kind, t.message])).toEqual([["error", "Could not install the update: signature verification failed"]]);
    expect(screen.queryByRole("progressbar")).toBeNull();
    const btn = screen.getByRole("button", { name: "Download and install" }) as HTMLButtonElement;
    expect(btn.disabled).toBe(false);
    await fireEvent.click(btn);
    expect(download).toHaveBeenCalledTimes(2);
  });

  it("reports a restart error", async () => {
    relaunchMock.mockRejectedValue(new Error("permission denied"));
    const { ctl } = await openWith();
    await fireEvent.click(screen.getByRole("button", { name: "Download and install" }));
    ctl.finish();
    await flush();
    await fireEvent.click(screen.getByRole("button", { name: "Restart" }));
    await flush();
    expect(toasts.map((t) => [t.kind, t.message])).toEqual([["error", "Could not restart: permission denied"]]);
  });

  it("accessibility: controls have names in the card, badge and dialog states", async () => {
    updates.available = fakeUpdate().u;
    render(UpdateNotice);
    expect(consent()).not.toBeNull();
    expect(badge()).not.toBeNull();
    expectAccessibleNames(document.body);
    await fireEvent.click(badge()!);
    expectAccessibleNames(document.body);
    await fireEvent.click(screen.getByRole("button", { name: "Download and install" }));
    expectAccessibleNames(document.body);
  });
});
