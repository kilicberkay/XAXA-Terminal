// Which window this frontend runs in: "main", or "tab-N" for a window holding tabs moved out of another one.
// Only the label tells them apart (no URL parameters): the backend picks it (lib.rs tab_window_open).
import { getCurrentWindow } from "@tauri-apps/api/window";

export const MAIN_WINDOW = "main";

export const isTabWindowLabel = (label: string): boolean => /^tab-[1-9]\d*$/.test(label);

/** Outside Tauri (tests, plain browser) this is the main window */
export function windowLabel(): string {
  try {
    return getCurrentWindow().label;
  } catch {
    return MAIN_WINDOW;
  }
}

/** This window holds moved tabs: no sidebar, home screen, session restore or quit handling */
export const tabWindow = isTabWindowLabel(windowLabel());
