// Shared helpers for component tests (not part of the app bundle; only *.test.ts files import it).
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { fireEvent, queryAllByRole, screen } from "@testing-library/svelte";
import { expect } from "vitest";
import mainCapability from "../../src-tauri/capabilities/default.json";

// jsdom does not implement the <dialog> modal API. The browser behavior the tests need:
// showModal/close, the `open` property, Esc → cancel → close while modal.
// Focus trapping and focus restoration belong to the browser, so they are not emulated here.
const proto = HTMLDialogElement.prototype as HTMLDialogElement & { __modal?: boolean };
// Captured before a test installs fake timers
const queueTask = globalThis.setTimeout;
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
    // Browsers queue the event as a task: the dialog may already be open again when it arrives
    // The event is made now: after the last test the task can run when jsdom's own Event class is already gone
    const closed = new Event("close");
    queueTask(() => this.dispatchEvent(closed));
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
// Core plugin commands that "core:default" already allows (Tauri's core:<plugin>:default sets).
// shortcut: only the ones the app calls; a new one fails pluginPermissionErrors until listed here or allowed in the capability
const CORE_DEFAULT_COMMANDS = new Set(["window|is_fullscreen", "window|is_minimized", "window|is_visible", "path|resolve_directory", "event|listen", "event|unlisten", "event|emit", "event|emit_to"]);
const CORE_PLUGINS = new Set(["window", "webview", "event", "app", "path", "image", "resources", "menu", "tray"]);
const permissionErrors: string[] = [];

/**
 * A plugin command the mocked IPC accepts but the real app rejects ("... not allowed") when the
 * main window's capability does not grant it (tests run as the main window).
 * shortcut: tab windows (capabilities/tab-window.json) are not checked; check them too if a test runs as a tab window
 */
function checkPluginPermission(cmd: string): void {
  const m = /^plugin:([^|]+)\|(.+)$/.exec(cmd);
  if (!m) return;
  const [, plugin, command] = m;
  const prefix = CORE_PLUGINS.has(plugin) ? `core:${plugin}` : plugin;
  const wanted = `${prefix}:allow-${command.replaceAll("_", "-")}`;
  const perms = mainCapability.permissions.map((p) => (typeof p === "string" ? p : (p as { identifier: string }).identifier));
  const byDefault = CORE_PLUGINS.has(plugin)
    ? perms.includes("core:default") && CORE_DEFAULT_COMMANDS.has(`${plugin}|${command}`)
    : perms.includes(`${plugin}:default`);
  if (!perms.includes(wanted) && !byDefault) permissionErrors.push(`${cmd}: add "${wanted}" to capabilities/default.json`);
}

/** Permission errors since the last call (test-setup fails the test when any are left). */
export function takePluginPermissionErrors(): string[] {
  return permissionErrors.splice(0);
}

export function mockApi(handlers: Record<string, Handler> = {}) {
  const calls: { cmd: string; args: Record<string, unknown> }[] = [];
  mockIPC(
    (cmd, payload) => {
      const args = (payload ?? {}) as Record<string, unknown>;
      calls.push({ cmd, args });
      checkPluginPermission(cmd);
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

/** A second press on a menu's button closes the menu, and its click does not open it again; a third opens it */
export async function expectMenuToggles(button: HTMLElement): Promise<void> {
  for (const open of [true, false, true, false]) {
    await fireEvent.pointerDown(button);
    await fireEvent.pointerUp(button);
    await fireEvent.click(button);
    expect(!!screen.queryByRole("menu")).toBe(open);
  }
}

/** Flushes pending promises and Svelte updates */
export const flush = async (n = 5): Promise<void> => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};
