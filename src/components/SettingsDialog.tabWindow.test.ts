import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, expect, it, vi } from "vitest";

vi.hoisted(() => {
  window.matchMedia ??= ((media: string) =>
    ({ matches: false, media, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList);
});
vi.mock("../lib/windowRole", async (orig) => ({
  ...(await orig<typeof import("../lib/windowRole")>()),
  windowLabel: () => "tab-1",
  tabWindow: true,
}));
// capabilities/tab-window.json grants neither plugin
const denied = vi.hoisted(() => ({ check: vi.fn(() => Promise.reject("not allowed")), isEnabled: vi.fn(() => Promise.reject("not allowed")) }));
vi.mock("@tauri-apps/plugin-updater", () => ({ check: denied.check }));
vi.mock("@tauri-apps/plugin-autostart", () => ({ isEnabled: denied.isEnabled, enable: vi.fn(), disable: vi.fn() }));

import { app } from "../lib/app.svelte";
import { settings } from "../lib/settings.svelte";
import { toasts } from "../lib/toast.svelte";
import SettingsDialog from "./SettingsDialog.svelte";
import { clearMocks, flush, mockApi } from "./test-utils";

afterEach(() => {
  app.settingsOpen = false;
  clearMocks();
});

it("a tab window offers no startup or update action, which only the main window may run", async () => {
  mockApi();
  app.settingsOpen = true;
  render(SettingsDialog);
  await flush();
  const open = async (name: string) => {
    await fireEvent.click(within(screen.getByRole("tablist", { name: "Settings" })).getByRole("tab", { name }));
    await tick();
  };
  expect(document.querySelector("#st-close-to-tray")).toBeTruthy();
  expect(document.querySelector("#st-autostart")).toBeNull();
  expect(document.querySelector("#st-start-minimized")).toBeNull();
  await open("About & Updates");
  expect(screen.queryByRole("button", { name: "Check now" })).toBeNull();
  await fireEvent.click(screen.getByRole("switch", { name: "Check for updates automatically" }));
  await flush();
  expect(settings.checkUpdates).toBe(true);
  await open("Backup & Restore");
  await fireEvent.click(screen.getByRole("button", { name: "Reset to defaults" }));
  await fireEvent.click(within(screen.getByRole("dialog", { name: "Reset to defaults" })).getByRole("button", { name: "Reset to defaults" }));
  await flush();
  expect(toasts.map((x) => x.message)).toEqual(["Settings reset to defaults"]);
  expect(denied.check).not.toHaveBeenCalled();
  expect(denied.isEnabled).not.toHaveBeenCalled();
});
