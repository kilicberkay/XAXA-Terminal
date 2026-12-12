// Shared helpers for component tests (not part of the app bundle; only *.test.ts files import it).
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { queryAllByRole } from "@testing-library/svelte";
import { expect } from "vitest";

// jsdom does not implement the <dialog> modal API. The browser behavior the tests need:
// showModal/close, the `open` property, Esc → cancel → close while modal.
// Focus trapping and focus restoration belong to the browser, so they are not emulated here.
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

/** Whether the dialog was opened as a modal (showModal) */
export const isModal = (d: Element): boolean => !!(d as HTMLDialogElement & { __modal?: boolean }).__modal;

// jsdom does not implement the Popover API (showPopover/hidePopover), but its UA style has [popover] { display: none }.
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
 * Mocks Tauri IPC. One handler per command name; an unknown command returns `undefined`.
 * Every call is recorded in `calls`. Events (listen/emit) are mocked too.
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
  mockWindows("main");
  return {
    calls,
    /** Arguments of a given command, in call order */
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

/** Accessibility smoke test: every visible interactive control must have an accessible name. */
export function expectAccessibleNames(container: HTMLElement): void {
  const unnamed: string[] = [];
  for (const role of INTERACTIVE_ROLES) {
    const all = queryAllByRole(container, role);
    const named = new Set(queryAllByRole(container, role, { name: (n) => n.trim().length > 0 }));
    for (const el of all) if (!named.has(el)) unnamed.push(`${role}: ${el.outerHTML.slice(0, 160)}`);
  }
  expect(unnamed, "controls without an accessible name").toEqual([]);
}

/** Flushes pending promises and Svelte updates */
export const flush = async (n = 5): Promise<void> => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};
