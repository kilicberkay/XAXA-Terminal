import { getCurrentWindow } from "@tauri-apps/api/window";

/** shown: the user can see this window. False while it is hidden, minimized or in the tray: periodic work can stop. */
export const windowView = $state({ shown: document.visibilityState === "visible" });

/** How often a window that is away is looked at: not every way back sends an event */
const AWAY_RECHECK_MS = 5000;
let running = false;
let again = false;
let timer: ReturnType<typeof setTimeout> | undefined;

/** WebView2 is not told when its window is minimized or hidden, so document.visibilityState alone can stay "visible" */
async function isShown(): Promise<boolean> {
  if (document.visibilityState !== "visible") return false;
  try {
    const win = getCurrentWindow();
    const [minimized, visible] = await Promise.all([win.isMinimized(), win.isVisible()]);
    return minimized !== true && visible !== false;
  } catch {
    return true; // no Tauri window (tests, browser preview)
  }
}

async function check(): Promise<void> {
  again = true;
  if (running) return;
  running = true;
  clearTimeout(timer);
  while (again) {
    again = false;
    windowView.shown = await isShown();
  }
  running = false;
  if (!windowView.shown && document.visibilityState === "visible") timer = setTimeout(check, AWAY_RECHECK_MS);
}

for (const event of ["focus", "blur"]) window.addEventListener(event, () => void check());
document.addEventListener("visibilitychange", () => void check());
try {
  // Minimizing and restoring resize the window, also without a change of focus
  void getCurrentWindow().onResized(() => void check()).catch(() => {});
} catch {
  // no Tauri window
}
void check();
