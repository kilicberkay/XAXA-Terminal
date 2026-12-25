// Moving tabs between windows with their live sessions, in two phases:
//   1. sender → MOVE (tab, no text) → receiver adds the tab and redirects the terminals' output to itself (term_attach),
//      buffering it, then → CLAIM → sender.
//   2. The sender decides: a tab still waiting is handed over (from then on it never ends its sessions), its terminal
//      text is taken after the output already queued in xterm and sent back → MOVED; the receiver writes that text,
//      then the buffered output. A claim after the sender gave up gets MOVED without text: the receiver lets the tab go
//      and the sender takes the output back. So exactly one window owns the sessions at any time.
// Payloads travel as app events and carry no secrets (the window label is the only marker).
import { emit, emitTo, listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { api, onVaultReset, onVaultUnlocked } from "./api";
import { countAgents } from "./agentStatus";
import {
  adoptTab,
  app,
  beforeQuit,
  closeAllTabs,
  closeCost,
  confirmCloseTabs,
  flushConnCloses,
  focusNextAgent,
  initVault,
  moveBlocker,
  otherWindows,
  packTab,
  leavingTabs,
  paneActions,
  reattachDesktopTab,
  releaseMovedTab,
  sessionTabs,
  setOtherWindowFocusHook,
  settleBeforeQuit,
  tabConns,
  tabScrollback,
  type MovedTab,
  type SavedTab,
  type Scrollback,
  type Tab,
  vaultWasReset,
} from "./app.svelte";
import { t as tr } from "./i18n.svelte";
import { folderHead, localHost, paneProject, setLocalHost, shellDistro, wslAsleep } from "./projects.svelte";
import { effectivePaneShell } from "./app.svelte";
import { settings } from "./settings.svelte";
import { errorText, toast } from "./toast.svelte";
import { MAIN_WINDOW, tabWindow, windowLabel } from "./windowRole";

/** A new tab window listens and asks for its tab (payload: its label) */
const READY = "tab-window-ready";
const MOVE = "tab-move";
const CLAIM = "tab-move-claim";
const MOVED = "tab-moved";
/** Tab window → main window: what quitting would end there */
const STATE = "tab-window-state";
/** Main window → tab windows: it (re)loaded and knows nothing of them; each sends its STATE again */
const MAIN_READY = "main-window-ready";
/** Backend → main window: a tab window is gone (payload: its label) */
const DESTROYED = "tab-window-destroyed";
/** Main window → tab window: user clicked "+N in other windows" to jump to a waiting agent there */
const FOCUS_WAITING = "tab-window-focus-waiting";
/** Main window → tab window before quitting: save what is pending; SETTLED (payload: the label) comes back */
const SETTLE = "tab-window-settle";
const SETTLED = "tab-window-settled";
const TIMEOUT_MS = 30_000;
/** How long the sender waits for xterm to process queued output before sending the text it has */
const TEXT_WAIT_MS = 5000;

interface Move {
  to: string;
  from: string;
  id: string;
  moved: MovedTab;
}
interface Claim {
  to: string;
  from: string;
  id: string;
}
interface Moved extends Claim {
  /** null: the sender kept the tab (the claim came too late) */
  scrollback: Scrollback | null;
}
type WindowState =
  | { label: string; closed: true }
  | {
      label: string;
      closed?: false;
      live: boolean;
      agent?: boolean;
      work: number;
      waiting: number;
      working?: number;
      error?: number;
      done?: number;
      projects?: { key: string; name: string; path?: string; branch?: string | null }[];
      tabs?: SavedTab[];
    };

const label = windowLabel();
const readyLabels = new Set<string>();
const waiters = new Map<string, () => void>();
/** Tabs this window offered to another one and still owns: tab id → receiver and the outcome */
const offered = new Map<string, { to: string; accept: () => void; done: (handed: boolean) => void }>();
/** Tab ids are per window. Replies are matched by source window and tab id. */
const receiving = new Map<string, (scrollback: Scrollback | null) => void>();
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

const movingTabs = new Map<string, Tab>();

/** Moves the tab with its live sessions into another window; a new one opens when `to` is missing */
export async function moveTabToWindow(tab: Tab, to?: string): Promise<void> {
  if (movingTabs.get(tab.id) === tab) return;
  const blocker = moveBlocker(tab);
  if (blocker) return toast(tr(blocker), "error");
  movingTabs.set(tab.id, tab);
  try {
    let target = to;
    let opened: string | undefined;
    if (!target) {
      // Labels are used again: one that announced itself to another window's move is not this new window
      if (movingTabs.size === 1) readyLabels.clear();
      const created = await api.tabWindowOpen(settings.contentProtection);
      opened = created;
      if (!readyLabels.has(created))
        await waitFor(`ready:${created}`).catch((e: unknown) => {
          // Its page never loaded: a blank window does not stay behind
          api.tabWindowClose(created).catch(() => {});
          throw e;
        });
      readyLabels.delete(created);
      target = created;
    }
    // The tab may have closed or started connecting while the window opened
    const gone = !app.tabs.includes(tab);
    const again = gone ? null : moveBlocker(tab);
    if (gone || again) {
      if (opened) api.tabWindowClose(opened).catch(() => {});
      return again ? toast(tr(again), "error") : undefined;
    }
    const dest = target;
    const handed = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        offered.delete(tab.id);
        resolve(false);
      }, TIMEOUT_MS);
      offered.set(tab.id, {
        to: dest,
        accept: () => clearTimeout(timer),
        done: (ok) => {
          clearTimeout(timer);
          resolve(ok);
        },
      });
    });
    try {
      await emitTo(dest, MOVE, {
        to: dest,
        from: label,
        id: tab.id,
        moved: { ...packTab(tab), localHost: localHost() || undefined },
      } satisfies Move);
    } catch (e) {
      offered.get(tab.id)?.done(false);
      offered.delete(tab.id);
      throw e;
    }
    if (!(await handed)) {
      // The receiver may have taken the output already: it comes back here
      await reclaim(tab);
      throw new Error("timeout");
    }
    if (target === MAIN_WINDOW) api.appShow().catch(() => {});
  } catch (e) {
    toast(tr("tabs.moveFailed", { error: errorText(e) }), "error");
  } finally {
    if (movingTabs.get(tab.id) === tab) movingTabs.delete(tab.id);
  }
}

/** Output of the tab's terminals comes back to this window (a move that did not complete) */
async function reclaim(tab: Tab): Promise<void> {
  await Promise.allSettled([
    ...tab.panes.map((p) => paneActions.get(p.id)?.reattach()),
    reattachDesktopTab(tab),
  ]);
}

/** A receiver claims an offered tab: handed over with its text, or refused if this window gave up on the move */
async function onClaim(c: Claim): Promise<void> {
  const offer = offered.get(c.id);
  const tab = app.tabs.find((t) => t.id === c.id);
  if (!offer || offer.to !== c.from || !tab) {
    await emitTo(c.from, MOVED, { to: c.from, from: label, id: c.id, scrollback: null } satisfies Moved).catch(() => {});
    // A late claim took the output: take it back
    if (tab && !offer) await reclaim(tab);
    return;
  }
  // Ownership passes here: closing the tab meanwhile must not end the sessions the receiver now shows
  offered.delete(c.id);
  offer.accept();
  leavingTabs.add(tab.id);
  const scrollback = await Promise.race([
    tabScrollback(tab),
    new Promise<Scrollback>((resolve) => setTimeout(() => resolve({}), TEXT_WAIT_MS)),
  ]);
  // Emit MOVED before releasing the tab so closing an empty tab window never races ahead of delivering scrollback
  await emitTo(c.from, MOVED, { to: c.from, from: label, id: c.id, scrollback } satisfies Moved).catch(() => {});
  releaseMovedTab(tab.id);
  offer.done(true);
}

/** What the main window waits for the other windows, and a closing window for its own saving */
const SETTLE_MS = 2000;

/** Before the app quits or restarts: the other windows save too (history, clipboard, pending deletes) */
async function settleTabWindows(): Promise<void> {
  const open = [...otherWindows.keys()];
  if (!open.length) return;
  const waiting = new Set(open);
  let done!: () => void;
  const all = new Promise<void>((r) => (done = r));
  const off = await listen<string>(SETTLED, ({ payload }) => {
    waiting.delete(payload);
    if (!waiting.size) done();
  });
  const timer = setTimeout(done, SETTLE_MS);
  await Promise.all(open.map((l) => emitTo(l, SETTLE, { to: l }).catch(() => {})));
  await all;
  clearTimeout(timer);
  off();
}

/** A connection attempt still running when the window closes may take this long to end */
const CONNECT_WAIT_MS = 15_000;

/** Closes this tab window; its sessions end with it (asked like closing the tabs, see the close handler) */
async function closeTabWindow(): Promise<void> {
  if (closing) return;
  closing = true;
  // Tabs already handed to another window (their text still being collected) keep their sessions: that window owns them
  const tabs = app.tabs.filter((t) => !leavingTabs.has(t.id));
  const terms = tabs.flatMap((t) => t.panes.map((p) => p.termId)).filter((id): id is string => !!id);
  const connecting = () => tabs.some((t) => t.connecting || t.panes.some((p) => p.connecting));
  const pending = connecting();
  closeAllTabs();
  // Connections no tab owns anymore still end with the window. Closing the tabs already started their ordered cleanup
  // (transfers discarded, pasted images removed, then disconnect); it is awaited here instead of disconnecting twice.
  const kept = new Set(app.tabs.flatMap(tabConns));
  const orphanSsh = Object.keys(app.connections).filter((c) => !kept.has(c));
  // Awaited here: the webview is gone right after, and a session nobody shows must not keep running
  await Promise.allSettled([...terms.map(api.termClose), ...orphanSsh.map(api.sshDisconnect), flushConnCloses()]);
  // Only this page can disconnect what a running attempt still opens: it stays, hidden, until the attempt ends
  if (pending) {
    await getCurrentWindow().hide().catch(() => {});
    for (const end = Date.now() + CONNECT_WAIT_MS; connecting() && Date.now() < end; ) await new Promise((r) => setTimeout(r, 100));
  }
  // History and clipboard entries, pending deletes; a failure or a stalled drive must not keep the window open
  await Promise.race([settleBeforeQuit(), new Promise((r) => setTimeout(r, SETTLE_MS))]).catch((e) =>
    console.error("Saving before the window closed failed", e),
  );
  await emitTo(MAIN_WINDOW, STATE, { label, closed: true } satisfies WindowState).catch(() => {});
  await api.tabWindowClose();
}

/** This window's projects (one per folder) for the main window's Projects view */
function openProjects(): { key: string; name: string; path: string; branch?: string | null }[] {
  const seen = new Map<string, { key: string; name: string; path: string; branch?: string | null }>();
  for (const tab of app.tabs)
    for (const pane of tab.panes) {
      const p = paneProject(tab, pane);
      if (p && !seen.has(p.key)) {
        const distro = shellDistro(effectivePaneShell(tab, pane));
        const head = folderHead(p.cwd, distro, wslAsleep(pane, distro));
        const branch = head?.branch ?? head?.sha ?? undefined;
        seen.set(p.key, { key: p.key, name: p.name, path: p.cwd, ...(branch ? { branch } : {}) });
      }
    }
  return [...seen.values()];
}

/** This window is opening the vault another window unlocked */
let following = false;

/** Event wiring between windows; called once by App */
export function linkWindows(): () => void {
  const subs: Promise<UnlistenFn>[] = [
    listen<string>(READY, (e) => {
      readyLabels.add(e.payload);
      waiters.get(`ready:${e.payload}`)?.();
    }),
    listen<Move>(MOVE, async ({ payload: m }) => {
      if (m.to !== label) return;
      if (m.moved.localHost) setLocalHost(m.moved.localHost);
      const finish = await adoptTab(m.moved);
      link.received = true;
      const key = `${m.from}:${m.id}`;
      // A sender that never answers (its window crashed) leaves the tab here, without its earlier text
      const timer = setTimeout(() => {
        receiving.delete(key);
        finish({});
      }, TIMEOUT_MS);
      receiving.set(key, (scrollback) => {
        clearTimeout(timer);
        finish(scrollback);
      });
      await emitTo(m.from, CLAIM, { to: m.from, from: label, id: m.id } satisfies Claim).catch(() => {});
    }),
    listen<Claim>(CLAIM, ({ payload: c }) => {
      if (c.to === label) void onClaim(c);
    }),
    listen<Moved>(MOVED, ({ payload: m }) => {
      if (m.to !== label) return;
      const key = `${m.from}:${m.id}`;
      const finish = receiving.get(key);
      receiving.delete(key);
      finish?.(m.scrollback);
    }),
    // The window that ran the reset has cleaned up already
    onVaultReset(() => {
      if (app.vault !== "setup") vaultWasReset();
    }),
    // Unlocking in one window, or setting up a vault after a reset, unlocks all of them (locking already reaches every window: vault-locked)
    onVaultUnlocked(() => {
      // Every window that follows announces it again: one load is enough
      if ((app.vault !== "locked" && app.vault !== "setup") || following) return;
      following = true;
      void initVault().finally(() => (following = false));
    }),
  ];
  if (!tabWindow) {
    beforeQuit.add(settleTabWindows);
    setOtherWindowFocusHook((target) => {
      emitTo(target, FOCUS_WAITING, { to: target }).catch(() => {});
    });
    subs.push(
      listen<WindowState>(STATE, ({ payload: s }) => {
        if (s.closed) otherWindows.delete(s.label);
        else
          otherWindows.set(s.label, {
            live: s.live,
            agent: s.agent,
            work: s.work,
            waiting: s.waiting ?? 0,
            working: s.working ?? 0,
            error: s.error ?? 0,
            done: s.done ?? 0,
            projects: s.projects ?? [],
            tabs: s.tabs ?? [],
          });
      }),
      // Also when its webview crashed and could not say so
      listen<string>(DESTROYED, ({ payload }) => void otherWindows.delete(payload)),
    );
    void Promise.all(subs).then(() => emit(MAIN_READY));
  }
  let stopRoot = () => {};
  let emptyTimer: ReturnType<typeof setTimeout> | null = null;
  if (tabWindow) {
    subs.push(
      getCurrentWindow().onCloseRequested(async (e) => {
        e.preventDefault();
        if (await confirmCloseTabs(app.tabs)) await closeTabWindow();
      }),
      listen<{ to: string }>(SETTLE, ({ payload }) => {
        if (payload.to !== label) return;
        settleBeforeQuit()
          .catch((e) => console.error("Saving before the quit failed", e))
          .finally(() => void emitTo(MAIN_WINDOW, SETTLED, label).catch(() => {}));
      }),
      listen<{ to?: string }>(FOCUS_WAITING, ({ payload }) => {
        if (!payload?.to || payload.to === label) focusNextAgent("blocked");
      }),
    );
    const report = (): WindowState => {
      const c = countAgents(app.tabs);
      return {
        label,
        ...closeCost(),
        waiting: c.blocked,
        working: c.working,
        error: c.error,
        done: c.done,
        projects: openProjects(),
        tabs: sessionTabs(),
      };
    };
    subs.push(listen(MAIN_READY, () => void emitTo(MAIN_WINDOW, STATE, report()).catch(() => {})));
    stopRoot = $effect.root(() => {
      let sent = "";
      let sentRest = "";
      let timer: ReturnType<typeof setTimeout> | undefined;
      $effect(() => {
        const state = report();
        const key = JSON.stringify(state);
        clearTimeout(timer);
        if (key === sent) return;
        const send = () => {
          sent = key;
          emitTo(MAIN_WINDOW, STATE, state).catch(() => {});
        };
        // What the quit question depends on goes at once; the saved tabs change with every step of a divider drag
        const rest = JSON.stringify({ ...state, tabs: undefined });
        if (rest !== sentRest) {
          sentRest = rest;
          send();
        } else timer = setTimeout(send, 100);
      });
      $effect(() => () => clearTimeout(timer));
      // The last tab closed or moved away: the window goes too
      $effect(() => {
        if (link.received && app.tabs.length === 0) void closeTabWindow();
      });
    });
    // A window whose tab never arrives (the sender failed) does not stay open empty
    emptyTimer = setTimeout(() => {
      if (!link.received && app.tabs.length === 0) void closeTabWindow();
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
    if (emptyTimer !== null) clearTimeout(emptyTimer);
    if (!tabWindow) {
      setOtherWindowFocusHook(null);
      beforeQuit.delete(settleTabWindows);
    }
    stopRoot();
    offs.forEach((u) => u());
  };
}
