// Shared helpers for unit tests (not in the app bundle; imported only by *.test.ts).
import { vi } from "vitest";
import { mockIPC } from "@tauri-apps/api/mocks";
import { emit } from "@tauri-apps/api/event";
// Static: a dynamic import after loadApp's vi.resetModules() would set the worker on a fresh module instance, not the
// one the test file imported (its regex checks then ran without a worker and never timed out)
import { setRegexWorker } from "./keywordHighlight";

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
  io.handlers.forward_list = () => [];
  const { flushSync } = await import("svelte");
  const mod = await import("./app.svelte");
  const { settings } = await import("./settings.svelte");
  const { toasts } = await import("./toast.svelte");
  await (await import("./i18n.svelte")).ready; // the locale dictionary loads lazily
  return { ...mod, io, media, flushSync, settings, toasts };
}
export type AppCtx = Awaited<ReturnType<typeof loadApp>>;

/** Answers the in-app question an action asks and waits for the action; the question's text, or null if it asked nothing */
export async function answering(ctx: AppCtx, action: Promise<unknown>, yes: boolean): Promise<string | null> {
  await settle();
  const p = ctx.prompt.current;
  if (p) ctx.answer(p, yes);
  await action;
  return p?.type === "confirm" ? p.body : null;
}

/** Silences module instances left from the previous test: closes tabs, flushes the pending session save */
export async function disposeApp(ctx: AppCtx | undefined): Promise<void> {
  if (ctx) {
    for (const t of [...ctx.app.tabs]) ctx.closeTab(t.id);
    ctx.flushSync(); // let the session save effect for the close run now, flushed below
    // History is written on a 2 s timer: one left pending fired into a later test's IPC mock on a slow machine.
    // Same module instance as ctx (the registry is reset only by the next loadApp)
    const history = await import("./history.svelte");
    history.commitSettingsChange();
    await history.flushHistory();
  }
  await settle();
  dispatchEvent(new Event("beforeunload"));
}

export const DARK = "(prefers-color-scheme: dark)";
export const REDUCED = "(prefers-reduced-motion: reduce)";

// The part of Node's worker_threads the regex worker adapter uses (the project has no @types/node)
interface NodeWorker {
  postMessage(msg: unknown): void;
  terminate(): Promise<number>;
  on(event: "message", fn: (data: unknown) => void): void;
}

/**
 * Regex budget in tests: with the real 100 ms, a fast regex timed out on a loaded machine (the worker thread or the
 * main thread was not scheduled in time) and was reported slow. A catastrophic regex still never finishes in it.
 */
export const TEST_REGEX_TIMEOUT_MS = 2000;

/**
 * Runs the keyword-highlight regex worker body in a Node worker thread (jsdom has no Worker), so a
 * catastrophic regex really blocks only that thread. Returns a cleanup function.
 */
export async function useNodeRegexWorker(): Promise<() => Promise<void>> {
  const { Worker } = (await import("node:worker_threads" as string)) as {
    Worker: new (code: string, opts: { eval: true }) => NodeWorker;
  };
  const { regexWorkerMain } = await import("./regexWorker");
  const workers: NodeWorker[] = [];
  setRegexWorker(() => {
    // esbuild may wrap functions in __name(): define it for the eval'd copy
    const w = new Worker(
      `const { parentPort } = require("node:worker_threads"); const __name = (f) => f; (${regexWorkerMain.toString()})(parentPort);`,
      { eval: true },
    );
    workers.push(w);
    const like = {
      onmessage: null as ((e: { data: unknown }) => void) | null,
      postMessage: (m: unknown) => w.postMessage(m),
      terminate: () => void w.terminate(),
    };
    w.on("message", (data) => like.onmessage?.({ data }));
    return like;
  }, TEST_REGEX_TIMEOUT_MS);
  return async () => {
    await Promise.all(workers.map((w) => w.terminate()));
  };
}
