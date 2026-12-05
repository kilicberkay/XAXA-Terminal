// Bileşen testleri için ortak yardımcılar (uygulama paketine girmez; yalnızca *.test.ts dosyaları içe aktarır).
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { queryAllByRole } from "@testing-library/svelte";
import { expect } from "vitest";

// jsdom <dialog> modal API'sini uygulamıyor. Tarayıcı davranışının test için gereken kısmı:
// showModal/close, `open` özelliği, modal açıkken Esc → cancel → close.
// Odak hapsi ve odağın geri dönmesi tarayıcıya ait olduğu için burada taklit edilmez.
const proto = HTMLDialogElement.prototype as HTMLDialogElement & { __modal?: boolean };
if (!Object.prototype.hasOwnProperty.call(proto, "showModal")) {
  Object.defineProperty(proto, "open", {
    configurable: true,
    get(this: HTMLDialogElement) {
      return this.hasAttribute("open");
    },
    set(this: HTMLDialogElement, v: boolean) {
      this.toggleAttribute("open", v);
    },
  });
  proto.show = function (this: HTMLDialogElement) {
    this.setAttribute("open", "");
  };
  proto.showModal = function (this: HTMLDialogElement & { __modal?: boolean }) {
    this.setAttribute("open", "");
    this.__modal = true;
  };
  proto.close = function (this: HTMLDialogElement & { __modal?: boolean }, rv?: string) {
    if (!this.open) return;
    if (rv !== undefined) this.returnValue = rv;
    this.removeAttribute("open");
    this.__modal = false;
    this.dispatchEvent(new Event("close"));
  };
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || e.defaultPrevented) return;
    const modals = [...document.querySelectorAll("dialog[open]")].filter(
      (d) => (d as HTMLDialogElement & { __modal?: boolean }).__modal,
    ) as HTMLDialogElement[];
    const top = modals.at(-1);
    if (!top) return;
    if (top.dispatchEvent(new Event("cancel", { cancelable: true }))) top.close();
  });
}

/** Modal'ın tarayıcıda modal olarak (showModal) açılıp açılmadığı */
export const isModal = (d: Element): boolean => !!(d as HTMLDialogElement & { __modal?: boolean }).__modal;

// jsdom Popover API'sini (showPopover/hidePopover) uygulamıyor ama UA stilinde [popover] { display: none } var.
if (!Object.prototype.hasOwnProperty.call(HTMLElement.prototype, "showPopover")) {
  HTMLElement.prototype.showPopover = function (this: HTMLElement) {
    this.setAttribute("data-popover-open", "");
    this.style.display = "flex";
  };
  HTMLElement.prototype.hidePopover = function (this: HTMLElement) {
    this.removeAttribute("data-popover-open");
    this.style.display = "";
  };
}

export type Handler = (args: Record<string, unknown>) => unknown;

/**
 * Tauri IPC'yi taklit eder. Komut adına göre işleyici; tanımsız komut `undefined` döner.
 * Her çağrı `calls` dizisine yazılır. Olaylar (listen/emit) de taklit edilir.
 */
export function mockApi(handlers: Record<string, Handler> = {}) {
  const calls: { cmd: string; args: Record<string, unknown> }[] = [];
  mockIPC(
    (cmd, payload) => {
      const args = (payload ?? {}) as Record<string, unknown>;
      calls.push({ cmd, args });
      return handlers[cmd]?.(args);
    },
    { shouldMockEvents: true },
  );
  return {
    calls,
    /** Belirli bir komutun argümanları, çağrı sırasıyla */
    argsOf: (cmd: string) => calls.filter((c) => c.cmd === cmd).map((c) => c.args),
    called: (cmd: string) => calls.some((c) => c.cmd === cmd),
  };
}

export { clearMocks };

const INTERACTIVE_ROLES = [
  "button",
  "checkbox",
  "combobox",
  "link",
  "listbox",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "radio",
  "searchbox",
  "slider",
  "spinbutton",
  "switch",
  "tab",
  "textbox",
] as const;

/** Erişilebilirlik dumanı: görünür her etkileşimli denetimin erişilebilir bir adı olmalı. */
export function expectAccessibleNames(container: HTMLElement): void {
  const unnamed: string[] = [];
  for (const role of INTERACTIVE_ROLES) {
    const all = queryAllByRole(container, role);
    const named = new Set(queryAllByRole(container, role, { name: (n) => n.trim().length > 0 }));
    for (const el of all) if (!named.has(el)) unnamed.push(`${role}: ${el.outerHTML.slice(0, 160)}`);
  }
  expect(unnamed, "erişilebilir adı olmayan denetimler").toEqual([]);
}

/** Bekleyen promise'leri ve Svelte güncellemelerini boşaltır */
export const flush = async (n = 5): Promise<void> => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};
