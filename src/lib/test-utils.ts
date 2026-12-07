// Shared helpers for unit tests (not in the app bundle; imported only by *.test.ts).
import { vi } from "vitest";
import { mockIPC } from "@tauri-apps/api/mocks";
import { emit } from "@tauri-apps/api/event";

export type Args = Record<string, unknown>;
export interface Call {
  cmd: string;
  args: Args;
}

/** Mocks Tauri IPC: every invoke is recorded, the response comes from handlers[cmd] (undefined if missing) */
export function ipc() {
  const calls: Call[] = [];
  const handlers: Record<string, (args: Args) => unknown> = {};
  mockIPC(
    (cmd, args) => {
      calls.push({ cmd, args: (args ?? {}) as Args });
      return handlers[cmd]?.((args ?? {}) as Args);
    },
    { shouldMockEvents: true },
  );
  return {
    calls,
    handlers,
    /** Arguments of the calls to a given command */
    of: (cmd: string): Args[] => calls.filter((c) => c.cmd === cmd).map((c) => c.args),
    emit: (event: string, payload?: unknown) => emit(event, payload),
  };
}

/** Flushes pending microtasks (IPC chain, awaits); works with fake timers too */
export async function settle(rounds = 100): Promise<void> {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

export function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** matchMedia, which jsdom lacks; set() changes a query result and fires the change event */
export function stubMatchMedia(initial: Record<string, boolean> = {}) {
  const state = { ...initial };
  const listeners = new Map<string, Set<() => void>>();
  vi.stubGlobal("matchMedia", (query: string) => ({
    media: query,
    get matches() {
      return state[query] ?? false;
    },
    addEventListener: (_: string, cb: () => void) => {
      if (!listeners.has(query)) listeners.set(query, new Set());
      listeners.get(query)!.add(cb);
    },
    removeEventListener: (_: string, cb: () => void) => listeners.get(query)?.delete(cb),
  }));
  return {
    set(query: string, value: boolean) {
      state[query] = value;
      for (const cb of listeners.get(query) ?? []) cb();
    },
  };
}

/**
 * Loads app.svelte.ts and its dependencies with fresh module state (tabs, seq, restore flag reset).
 * flushSync comes from the same svelte runtime: after resetModules the test's svelte instance differs.
 * Prepare localStorage before loading.
 */
export async function loadApp() {
  vi.resetModules();
  const media = stubMatchMedia();
  const io = ipc();
  io.handlers.profiles_list = () => [];
  io.handlers.snippets_get = () => [];
  const { flushSync } = await import("svelte");
  const mod = await import("./app.svelte");
  const { settings } = await import("./settings.svelte");
  const { toasts } = await import("./toast.svelte");
  await (await import("./i18n.svelte")).ready; // the locale dictionary loads lazily
  return { ...mod, io, media, flushSync, settings, toasts };
}
export type AppCtx = Awaited<ReturnType<typeof loadApp>>;

/** Silences module instances left from the previous test: closes tabs, flushes the pending session save */
export async function disposeApp(ctx: AppCtx | undefined): Promise<void> {
  if (ctx) {
    for (const t of [...ctx.app.tabs]) ctx.closeTab(t.id);
    ctx.flushSync(); // let the session save effect for the close run now, flushed below
  }
  await settle();
  dispatchEvent(new Event("beforeunload"));
}

export const DARK = "(prefers-color-scheme: dark)";
export const REDUCED = "(prefers-reduced-motion: reduce)";
