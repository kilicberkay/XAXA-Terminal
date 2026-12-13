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

export interface MonitorInputMode {
  keyboardGrab: boolean;
  unicodeInput: boolean;
  viewOnly: boolean;
}

export interface RdpMonitorParams {
  input: MonitorInputMode;
  connId: string;
  idx: number;
  ox: number;
  oy: number;
  vw: number;
  vh: number;
}

/** Parses secondary RDP monitor companion window parameters from `window.location.search`. */
export function parseRdpMonitorParams(search?: string): RdpMonitorParams | null {
  try {
    const raw = search ?? (typeof window !== "undefined" ? window.location.search : "");
    if (!raw) return null;
    const params = new URLSearchParams(raw);
    if (params.get("rdpMonitor") !== "1") return null;
    const connId = params.get("connId")?.trim() ?? "";
    if (!connId) return null;
    const idx = Number(params.get("idx"));
    const ox = Number(params.get("ox"));
    const oy = Number(params.get("oy"));
    const vw = Number(params.get("vw"));
    const vh = Number(params.get("vh"));
    if (
      !Number.isInteger(idx) ||
      idx < 0 ||
      !Number.isFinite(ox) ||
      !Number.isFinite(oy) ||
      !Number.isFinite(vw) ||
      !Number.isFinite(vh) ||
      vw <= 0 ||
      vh <= 0
    ) {
      return null;
    }
    const input = {
      keyboardGrab: params.get("grab") === "true",
      unicodeInput: params.get("unicode") === "true",
      viewOnly: params.get("viewOnly") !== "false",
    };
    return { connId, idx, input, ox: Math.trunc(ox), oy: Math.trunc(oy), vw: Math.trunc(vw), vh: Math.trunc(vh) };
  } catch {
    return null;
  }
}
