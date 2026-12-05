import { fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, expectAccessibleNames, flush, mockApi } from "./test-utils";

// jsdom matchMedia sağlamıyor; settings.svelte modül yüklenirken çağırıyor
vi.hoisted(() => {
  window.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
});

import { version } from "../../package.json";
import { app, type Pane, type Tab } from "../lib/app.svelte";
import { settings, ui } from "../lib/settings.svelte";
import StatusBar from "./StatusBar.svelte";

const pane = (o: Partial<Pane>): Pane => ({
  id: `pane-${Math.random()}`,
  key: 0,
  termId: null,
  exited: false,
  exitCode: null,
  joined: false,
  cwd: null,
  logging: false,
  searchSeq: 0,
  ...o,
});

const tab = (id: string, panes: Pane[]): Tab => ({
  id,
  kind: "local",
  title: id,
  shell: null,
  req: null,
  connId: null,
  connecting: false,
  panes,
  layout: { cols: Math.max(1, panes.length), rows: 1 },
  focusedPane: panes[0]?.id ?? "",
  sidePanel: true,
  follow: true,
  offerSave: false,
  reconnect: null,
});

let ipc: ReturnType<typeof mockApi>;

beforeEach(() => {
  ipc = mockApi();
  // Güncelleme onay kartı bu bileşenin konusu değil
  settings.checkUpdates = false;
  Object.assign(app, {
    vault: "unlocked",
    connections: {},
    tabs: [],
    order: [],
    activeId: null,
    multiExec: false,
    settingsOpen: false,
  });
});

afterEach(() => clearMocks());

describe("StatusBar", () => {
  it("yalnızca bağlı SSH bağlantılarını sayar ve canlı günceller", async () => {
    render(StatusBar);
    expect(screen.getByTitle("Açık SSH bağlantıları").textContent?.trim()).toBe("0 bağlantı");
    app.connections = {
      a: { label: "a", profileId: null, status: "connected" },
      b: { label: "b", profileId: null, status: "connected" },
      c: { label: "c", profileId: null, status: "closed" },
    };
    await tick();
    expect(screen.getByTitle("Açık SSH bağlantıları").textContent?.trim()).toBe("2 bağlantı");
    app.connections.a.status = "closed";
    await tick();
    expect(screen.getByTitle("Açık SSH bağlantıları").textContent?.trim()).toBe("1 bağlantı");
  });

  it("çoklu komut kapalıyken bildirim göstermez", () => {
    render(StatusBar);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("çoklu komut açıkken katılan açık terminal sayısını gösterir; Kapat kapatır", async () => {
    app.tabs = [
      tab("t1", [pane({ termId: "x", joined: true }), pane({ termId: "y", joined: false })]),
      tab("t2", [pane({ termId: "z", joined: true }), pane({ termId: null, joined: true })]),
    ];
    app.multiExec = true;
    render(StatusBar);
    const status = screen.getByRole("status");
    expect(status.textContent).toMatch(/Çoklu komut açık: 2 terminal/);
    app.tabs[0].panes[1].joined = true;
    await tick();
    expect(status.textContent).toMatch(/Çoklu komut açık: 3 terminal/);
    await fireEvent.click(screen.getByRole("button", { name: "Kapat" }));
    expect(app.multiExec).toBe(false);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("Kasayı kilitle kasayı kilitler ve bellekteki profilleri temizler", async () => {
    app.profiles = [
      {
        id: "p",
        name: "p",
        group: null,
        host: "h",
        port: 22,
        username: "u",
        auth: "password",
        keyPath: null,
        jumpProfileId: null,
        hasSecret: false,
      },
    ];
    render(StatusBar);
    const btn = screen.getByRole("button", { name: "Kasayı kilitle" });
    expect(btn.getAttribute("aria-keyshortcuts")).toBe("Control+Shift+L");
    await fireEvent.click(btn);
    await flush();
    expect(ipc.called("vault_lock")).toBe(true);
    expect(app.vault).toBe("locked");
    expect(app.profiles).toEqual([]);
  });

  it("kasa açık değilse kilitleme isteği gönderilmez", async () => {
    app.vault = "locked";
    render(StatusBar);
    await fireEvent.click(screen.getByRole("button", { name: "Kasayı kilitle" }));
    await flush();
    expect(ipc.called("vault_lock")).toBe(false);
  });

  it("tema düğmesi koyu/açık tema arasında geçer ve etiketi güncellenir", async () => {
    settings.theme = "light";
    await waitFor(() => expect(ui.dark).toBe(false));
    render(StatusBar);
    await fireEvent.click(screen.getByRole("button", { name: "Koyu temaya geç" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Açık temaya geç" })).toBeTruthy());
    expect(settings.theme).toBe("dark");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    await fireEvent.click(screen.getByRole("button", { name: "Açık temaya geç" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Koyu temaya geç" })).toBeTruthy());
    expect(settings.theme).toBe("light");
    expect(document.documentElement.classList.contains("dark")).toBe(false);
  });

  it("Ayarlar düğmesi ayarlar penceresini açar", async () => {
    render(StatusBar);
    await fireEvent.click(screen.getByRole("button", { name: "Ayarlar" }));
    expect(app.settingsOpen).toBe(true);
  });

  it("uygulama sürümünü gösterir", () => {
    render(StatusBar);
    expect(screen.getByText(`v${version}`)).toBeTruthy();
  });

  it("tüm denetimlerin erişilebilir adı var (çoklu komut kapalı ve açık)", () => {
    const { container, unmount } = render(StatusBar);
    expectAccessibleNames(container);
    unmount();
    app.multiExec = true;
    expectAccessibleNames(render(StatusBar).container);
  });
});
