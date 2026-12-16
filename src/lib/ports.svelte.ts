// Localhost TCP port inspection for local terminals shown in the Projects view.
// Polls conservatively (only while watched and window focused, matching HEAD_POLL_MS).
import { createSubscriber } from "svelte/reactivity";
import { api } from "./api";
import { app } from "./app.svelte";
import type { ProjectRow } from "./projects.svelte";
import { errorText, toast } from "./toast.svelte";

/** Poll interval while the Projects view is open and the window is focused */
export const PORTS_POLL_MS = 5000;

const portsByTerm = new Map<string, readonly number[]>();
const version = $state({ n: 0 });
let trackedIds: string[] = [];
let trackedKey = "";
let watched = false;
let inFlight = false;
let pendingPoll = false;
let supported: boolean | null = null;
let supportChecking = false;
let seq = 0;

function checkSupport(): void {
  if (supported !== null || supportChecking || app.vault === "locked") return;
  if (typeof api.localPortsSupported !== "function") {
    supported = true;
    if (watched) pollNow();
    return;
  }
  supportChecking = true;
  api
    .localPortsSupported()
    .then(
      (ok) => {
        supportChecking = false;
        supported = ok !== false;
        if (supported && watched) pollNow();
      },
      (e) => {
        supportChecking = false;
        // Vault locked: leave supported === null so we re-check once unlocked
        if (app.vault === "locked" || String(e).includes("err.vault.locked")) return;
        supported = true;
        if (watched) pollNow();
      },
    );
}

function validPortList(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<number>();
  for (const p of raw) {
    if (typeof p === "number" && isValidPort(p)) seen.add(p);
  }
  return [...seen].sort((a, b) => a - b);
}

function pollNow(): void {
  if (!watched || supported === false || app.vault === "locked") return;
  if (supported === null) {
    checkSupport();
    return;
  }
  if (!trackedIds.length) {
    pendingPoll = false;
    if (portsByTerm.size > 0) {
      portsByTerm.clear();
      version.n++;
    }
    return;
  }
  if (inFlight) {
    pendingPoll = true;
    return;
  }
  inFlight = true;
  pendingPoll = false;
  const ids = [...trackedIds];
  const n = ++seq;
  api
    .localListeningPorts(ids)
    .then(
      (res) => {
        if (n !== seq || !watched) return;
        const allowed = new Set(trackedIds);
        const next = new Map<string, readonly number[]>();
        for (const [id, list] of Object.entries(res ?? {})) {
          if (!allowed.has(id)) continue;
          const clean = validPortList(list);
          if (clean.length) next.set(id, clean);
        }
        let changed = next.size !== portsByTerm.size;
        if (!changed) {
          for (const [id, list] of next) {
            const old = portsByTerm.get(id);
            if (!old || old.length !== list.length || old.some((p, i) => p !== list[i])) {
              changed = true;
              break;
            }
          }
        }
        if (changed) {
          portsByTerm.clear();
          for (const [id, list] of next) portsByTerm.set(id, list);
          version.n++;
        }
      },
      () => {
        // Ignore transient polling failures
      },
    )
    .finally(() => {
      if (n === seq) {
        inFlight = false;
        if (pendingPoll && watched) {
          pendingPoll = false;
          pollNow();
        }
      }
    });
}

const watch = createSubscriber(() => {
  watched = true;
  if (supported === null) checkSupport();
  else if (supported) pollNow();
  const timer = setInterval(() => {
    if (typeof document !== "undefined" && !document.hasFocus()) return;
    pollNow();
  }, PORTS_POLL_MS);
  return () => {
    watched = false;
    pendingPoll = false;
    clearInterval(timer);
    if (portsByTerm.size > 0) {
      portsByTerm.clear();
      version.n++;
    }
  };
});

/** Updates the set of local terminal IDs to inspect while the Projects view is active */
export function setPortTermIds(ids: readonly string[]): void {
  const unique = [...new Set(ids.filter(Boolean))];
  const k = unique.join("\n");
  if (k === trackedKey) return;
  trackedIds = unique;
  trackedKey = k;
  if (watched) pollNow();
}

/** Listening localhost ports for a single terminal pane; reactive */
export function panePorts(termId: string | null): readonly number[] {
  watch();
  void version.n;
  return termId ? (portsByTerm.get(termId) ?? []) : [];
}

/** Deduplicated, sorted listening localhost ports across all rows of a project; reactive */
export function projectPorts(rows: readonly ProjectRow[]): number[] {
  watch();
  void version.n;
  const set = new Set<number>();
  for (const { pane } of rows) {
    if (!pane.termId) continue;
    for (const p of portsByTerm.get(pane.termId) ?? []) set.add(p);
  }
  return [...set].sort((a, b) => a - b);
}

/** Strict TCP port validation (u16 in 1..=65535) */
export function isValidPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

/** Strictly constructs `http://localhost:<port>` for valid ports only; null otherwise */
export function localhostUrl(port: number): string | null {
  return isValidPort(port) ? `http://localhost:${port}` : null;
}

/** Opens `http://localhost:<port>` in the system browser after strict port validation */
export function openLocalPort(port: number): void {
  const url = localhostUrl(port);
  if (!url) return;
  api.openExternalUrl(url).catch((e) => toast(errorText(e), "error"));
}

/** Tests: clear cached ports and tracking state */
export function resetPorts(): void {
  portsByTerm.clear();
  trackedIds = [];
  trackedKey = "";
  inFlight = false;
  pendingPoll = false;
  supported = null;
  supportChecking = false;
  seq++;
  version.n++;
}
