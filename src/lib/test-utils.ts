// Birim testleri için ortak yardımcılar (uygulama paketine girmez; yalnızca *.test.ts içe aktarır).
import { vi } from "vitest";
import { mockIPC } from "@tauri-apps/api/mocks";
import { emit } from "@tauri-apps/api/event";

export type Args = Record<string, unknown>;
export interface Call {
  cmd: string;
  args: Args;
}

/** Tauri IPC'yi taklit eder: her invoke kaydedilir, yanıt handlers[cmd] ile verilir (yoksa undefined) */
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
    /** Belirli komutun çağrılarındaki argümanlar */
    of: (cmd: string): Args[] => calls.filter((c) => c.cmd === cmd).map((c) => c.args),
    emit: (event: string, payload?: unknown) => emit(event, payload),
  };
}

/** Bekleyen mikro görevleri (IPC zinciri, await'ler) boşaltır; sahte zamanlayıcılarla da çalışır */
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

/** jsdom'da olmayan matchMedia; set() ile sorgu sonucu değiştirilip change olayı tetiklenir */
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
 * app.svelte.ts ve bağımlılıklarını taze modül durumuyla yükler (sekmeler, seq, geri yükleme bayrağı sıfır).
 * flushSync aynı svelte çalışma zamanından gelir: resetModules sonrası testteki svelte örneği farklıdır.
 * localStorage yüklemeden önce hazırlanmalı.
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
  await (await import("./i18n.svelte")).ready; // Türkçe sözlük tembel yüklenir
  return { ...mod, io, media, flushSync, settings, toasts };
}
export type AppCtx = Awaited<ReturnType<typeof loadApp>>;

/** Önceki testten kalan modül örneklerini susturur: sekmeleri kapatır, bekleyen oturum kaydını boşaltır */
export async function disposeApp(ctx: AppCtx | undefined): Promise<void> {
  if (ctx) {
    for (const t of [...ctx.app.tabs]) ctx.closeTab(t.id);
    ctx.flushSync(); // kapanışın oturum kaydı effect'i şimdi çalışsın, aşağıda boşaltılsın
  }
  await settle();
  dispatchEvent(new Event("beforeunload"));
}

export const DARK = "(prefers-color-scheme: dark)";
export const REDUCED = "(prefers-reduced-motion: reduce)";
