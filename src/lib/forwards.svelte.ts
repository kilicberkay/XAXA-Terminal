/** Tunnels of the SSH connections: what each connection should have open, so a reconnect brings it back */
import { api, type ActiveForward, type ForwardClosedEvent, type ForwardSpec } from "./api";
import { t } from "./i18n.svelte";
import { errorText, toast } from "./toast.svelte";

/** Tunnels opened on each connection (saved, typed in or from the server panel); they move with it on a reconnect */
const opened = new Map<string, ForwardSpec[]>();

/** Tunnels this window opened, by id: the backend names only the id when one closes, and tells every window */
const running = new Map<string, ActiveForward>();

/** Tunnels that ended while the app runs, kept so they can be started again. byUser: a reconnect leaves them stopped */
export const stoppedForwards = $state<(ActiveForward & { byUser?: boolean })[]>([]);

/** Goes up whenever a tunnel was started or stopped, from anywhere (a reconnect, the server panel): the list reloads */
export const forwardChanges = $state({ n: 0 });

/** The backend resolves the listen address the same way ("localhost" and empty are 127.0.0.1) */
const listenHost = (h: string): string => {
  const host = h.trim().replace(/^\[(.*)\]$/, "$1");
  return host === "" || host === "localhost" ? "127.0.0.1" : host;
};

export const sameForward = (a: ForwardSpec, b: ForwardSpec): boolean =>
  a.kind === b.kind &&
  listenHost(a.bindHost) === listenHost(b.bindHost) &&
  a.bindPort === b.bindPort &&
  (a.destHost ?? null) === (b.destHost ?? null) &&
  (a.destPort ?? null) === (b.destPort ?? null);

function remember(connId: string, spec: ForwardSpec): void {
  const list = opened.get(connId) ?? [];
  if (!list.some((s) => sameForward(s, spec))) opened.set(connId, [...list, spec]);
}

export async function startForward(connId: string, spec: ForwardSpec): Promise<void> {
  const id = await api.forwardStart(connId, spec).finally(() => forwardChanges.n++);
  running.set(id, { id, connId, spec });
  remember(connId, spec);
  forgetStopped((f) => f.connId === connId && sameForward(f.spec, spec));
}

export async function stopForward(f: ActiveForward): Promise<void> {
  await api.forwardStop(f.id).finally(() => forwardChanges.n++);
  running.delete(f.id);
  opened.set(f.connId, (opened.get(f.connId) ?? []).filter((s) => !sameForward(s, f.spec)));
  noteStopped(f, true);
}

/** A tunnel ended on its own. connections: this window's; a tunnel of another one is reported there */
export function handleForwardClosed(e: ForwardClosedEvent, connections: Record<string, unknown>): void {
  forwardChanges.n++;
  const f = running.get(e.forwardId);
  running.delete(e.forwardId);
  if (!f || !(f.connId in connections)) return;
  noteStopped(f);
  // The loss of the connection has its own message
  if (!e.error || e.error === "err.ssh.closed") return;
  const label = `${f.spec.bindHost}:${f.spec.bindPort}`;
  toast(t("forwards.closed", { error: t("session.labeledError", { label, error: errorText(e.error) }) }), "error");
}

/** Adds a tunnel that ended to the stopped list, once */
export function noteStopped(f: ActiveForward, byUser = false): void {
  forgetStopped((s) => s.id === f.id || (s.connId === f.connId && sameForward(s.spec, f.spec)));
  stoppedForwards.push({ ...f, byUser });
}

export function forgetStopped(match: (f: ActiveForward) => boolean): void {
  for (let i = stoppedForwards.length - 1; i >= 0; i--) if (match(stoppedForwards[i])) stoppedForwards.splice(i, 1);
}

/** What a new or re-established connection should open: the saved tunnels and its earlier ones, but none the user stopped */
export function wantedForwards(connId: string, saved: ForwardSpec[]): ForwardSpec[] {
  const own = (opened.get(connId) ?? []).filter((s) => !saved.some((x) => sameForward(x, s)));
  return [...saved, ...own].filter((s) => !stoppedForwards.some((f) => f.byUser && f.connId === connId && sameForward(f.spec, s)));
}

/** A new connection replaced the old one */
export function rebindForwards(oldConnId: string, newConnId: string): void {
  for (const spec of opened.get(oldConnId) ?? []) remember(newConnId, spec);
  opened.delete(oldConnId);
  for (const f of stoppedForwards) if (f.connId === oldConnId) f.connId = newConnId;
}

/** The connection is closed for good */
export const dropForwards = (connId: string): void => void opened.delete(connId);

/** A tab from another window brought its connection: its tunnels are now this window's to bring back */
export async function adoptForwards(connId: string): Promise<void> {
  const list = await api.forwardList().catch((): ActiveForward[] => []);
  for (const f of list) {
    if (f.connId !== connId) continue;
    remember(connId, f.spec);
    running.set(f.id, f);
  }
}
