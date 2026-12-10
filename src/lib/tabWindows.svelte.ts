// Moving tabs between windows with their live sessions. The receiving window redirects each terminal's output to itself
// (term_attach) before the sending window lets go of the tab, so no session drops. Payloads travel as app events and
// carry no secrets: connect requests never hold them and the URL carries nothing (the window label is the only marker).
import { emit, emitTo, listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { api, onVaultUnlocked } from "./api";
import {
  adoptTab,
  app,
  closeAllTabs,
  closeCost,
  confirmCloseTabs,
  initVault,
  moveBlocker,
  otherWindows,
  packTab,
  releaseMovedTab,
  type MovedTab,
  type Tab,
} from "./app.svelte";
import { t as tr } from "./i18n.svelte";
import { settings } from "./settings.svelte";
import { errorText, toast } from "./toast.svelte";
import { MAIN_WINDOW, tabWindow, windowLabel } from "./windowRole";

/** A new tab window listens and asks for its tab (payload: its label) */
const READY = "tab-window-ready";
const MOVE = "tab-move";
const MOVED = "tab-moved";
/** Tab window → main window: what quitting would end there */
const STATE = "tab-window-state";
const TIMEOUT_MS = 30_000;

interface Move {
  to: string;
  from: string;
  id: string;
  moved: MovedTab;
}
interface Moved {
  to: string;
  id: string;
}
type WindowState = { label: string; closed: true } | { label: string; closed?: false; live: boolean; work: number };

const label = windowLabel();
const readyLabels = new Set<string>();
const waiters = new Map<string, () => void>();
const link = $state({ received: false });
let closing = false;

function waitFor(key: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      waiters.delete(key);
      reject(new Error("timeout"));
    }, TIMEOUT_MS);
    waiters.set(key, () => {
      clearTimeout(timer);
      waiters.delete(key);
      resolve();
    });
  });
}

/** Moves the tab with its live sessions into another window; a new one opens when `to` is missing */
export async function moveTabToWindow(tab: Tab, to?: string): Promise<void> {
  const blocker = moveBlocker(tab);
  if (blocker) return toast(tr(blocker), "error");
  try {
    let target = to;
    if (!target) {
      const opened = await api.tabWindowOpen(settings.contentProtection);
      if (!readyLabels.has(opened)) await waitFor(`ready:${opened}`);
      readyLabels.delete(opened);
      target = opened;
    }
    // The tab may have closed or started connecting while the window opened
    if (!app.tabs.includes(tab)) return;
    const again = moveBlocker(tab);
    if (again) return toast(tr(again), "error");
    const done = waitFor(`moved:${tab.id}`);
    await emitTo(target, MOVE, { to: target, from: label, id: tab.id, moved: packTab(tab) } satisfies Move);
    await done;
    releaseMovedTab(tab.id);
    if (target === MAIN_WINDOW) api.appShow().catch(() => {});
  } catch (e) {
    toast(tr("tabs.moveFailed", { error: errorText(e) }), "error");
  }
}

/** Closes this tab window; its sessions end with it (asked like closing the tabs, see the close handler) */
async function closeTabWindow(): Promise<void> {
  if (closing) return;
  closing = true;
  const terms = app.tabs.flatMap((t) => t.panes.map((p) => p.termId)).filter((id): id is string => !!id);
  const ftp = app.tabs.filter((t) => t.kind === "ftp" && t.connId).map((t) => t.connId!);
  const ssh = Object.keys(app.connections).filter((c) => !ftp.includes(c));
  closeAllTabs();
  // Awaited here: the webview is gone right after, and a session nobody shows must not keep running
  await Promise.allSettled([...terms.map(api.termClose), ...ssh.map(api.sshDisconnect), ...ftp.map(api.ftpDisconnect)]);
  await emitTo(MAIN_WINDOW, STATE, { label, closed: true } satisfies WindowState).catch(() => {});
  await getCurrentWindow().destroy();
}

/** Event wiring between windows; called once by App */
export function linkWindows(): () => void {
  const subs: Promise<UnlistenFn>[] = [
    listen<string>(READY, (e) => {
      readyLabels.add(e.payload);
      waiters.get(`ready:${e.payload}`)?.();
    }),
    listen<Move>(MOVE, async ({ payload: m }) => {
      if (m.to !== label) return;
      await adoptTab(m.moved);
      link.received = true;
      await emitTo(m.from, MOVED, { to: m.from, id: m.id } satisfies Moved);
    }),
    listen<Moved>(MOVED, ({ payload: m }) => {
      if (m.to === label) waiters.get(`moved:${m.id}`)?.();
    }),
    // Unlocking in one window unlocks all of them (locking already reaches every window: vault-locked)
    onVaultUnlocked(() => {
      if (app.vault === "locked") void initVault();
    }),
  ];
  if (!tabWindow) {
    subs.push(
      listen<WindowState>(STATE, ({ payload: s }) => {
        if (s.closed) otherWindows.delete(s.label);
        else otherWindows.set(s.label, { live: s.live, work: s.work });
      }),
    );
  }
  let stopRoot = () => {};
  if (tabWindow) {
    subs.push(
      getCurrentWindow().onCloseRequested(async (e) => {
        e.preventDefault();
        if (await confirmCloseTabs(app.tabs)) await closeTabWindow();
      }),
    );
    stopRoot = $effect.root(() => {
      let sent = "";
      $effect(() => {
        const cost = closeCost();
        const key = JSON.stringify(cost);
        if (key === sent) return;
        sent = key;
        emitTo(MAIN_WINDOW, STATE, { label, ...cost } satisfies WindowState).catch(() => {});
      });
      // The last tab closed or moved away: the window goes too
      $effect(() => {
        if (link.received && app.tabs.length === 0) void closeTabWindow();
      });
    });
    // A window whose tab never arrives (the sender failed) does not stay open empty
    setTimeout(() => {
      if (!link.received) void closeTabWindow();
    }, TIMEOUT_MS);
    void Promise.all(subs).then(() => emit(READY, label));
  }
  // Collected as they resolve, so unmounting removes them synchronously
  let disposed = false;
  const offs: UnlistenFn[] = [];
  for (const sub of subs)
    sub.then(
      (u) => (disposed ? u() : offs.push(u)),
      (e) => console.error("Failed to link windows", e),
    );
  return () => {
    disposed = true;
    stopRoot();
    offs.forEach((u) => u());
  };
}
