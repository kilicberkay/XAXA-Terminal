// DOM KeyboardEvent.code to PS/2 Set 1 scancode mapping for RDP (IronRDP).

export interface RdpScancode {
  scancode: number;
  extended: boolean;
}

const SCANCODES: Record<string, RdpScancode> = {
  // Row 1: Escape & Function keys
  Escape: { scancode: 0x01, extended: false },
  F1: { scancode: 0x3b, extended: false },
  F2: { scancode: 0x3c, extended: false },
  F3: { scancode: 0x3d, extended: false },
  F4: { scancode: 0x3e, extended: false },
  F5: { scancode: 0x3f, extended: false },
  F6: { scancode: 0x40, extended: false },
  F7: { scancode: 0x41, extended: false },
  F8: { scancode: 0x42, extended: false },
  F9: { scancode: 0x43, extended: false },
  F10: { scancode: 0x44, extended: false },
  F11: { scancode: 0x57, extended: false },
  F12: { scancode: 0x58, extended: false },
  F13: { scancode: 0x64, extended: false },
  F14: { scancode: 0x65, extended: false },
  F15: { scancode: 0x66, extended: false },
  F16: { scancode: 0x67, extended: false },
  F17: { scancode: 0x68, extended: false },
  F18: { scancode: 0x69, extended: false },
  F19: { scancode: 0x6a, extended: false },
  F20: { scancode: 0x6b, extended: false },
  F21: { scancode: 0x6c, extended: false },
  F22: { scancode: 0x6d, extended: false },
  F23: { scancode: 0x6e, extended: false },
  F24: { scancode: 0x76, extended: false },

  // Row 2: Digits & Punctuation
  Backquote: { scancode: 0x29, extended: false },
  Digit1: { scancode: 0x02, extended: false },
  Digit2: { scancode: 0x03, extended: false },
  Digit3: { scancode: 0x04, extended: false },
  Digit4: { scancode: 0x05, extended: false },
  Digit5: { scancode: 0x06, extended: false },
  Digit6: { scancode: 0x07, extended: false },
  Digit7: { scancode: 0x08, extended: false },
  Digit8: { scancode: 0x09, extended: false },
  Digit9: { scancode: 0x0a, extended: false },
  Digit0: { scancode: 0x0b, extended: false },
  Minus: { scancode: 0x0c, extended: false },
  Equal: { scancode: 0x0d, extended: false },
  Backspace: { scancode: 0x0e, extended: false },

  // Row 3: QWERTY
  Tab: { scancode: 0x0f, extended: false },
  KeyQ: { scancode: 0x10, extended: false },
  KeyW: { scancode: 0x11, extended: false },
  KeyE: { scancode: 0x12, extended: false },
  KeyR: { scancode: 0x13, extended: false },
  KeyT: { scancode: 0x14, extended: false },
  KeyY: { scancode: 0x15, extended: false },
  KeyU: { scancode: 0x16, extended: false },
  KeyI: { scancode: 0x17, extended: false },
  KeyO: { scancode: 0x18, extended: false },
  KeyP: { scancode: 0x19, extended: false },
  BracketLeft: { scancode: 0x1a, extended: false },
  BracketRight: { scancode: 0x1b, extended: false },
  Backslash: { scancode: 0x2b, extended: false },

  // Row 4: ASDFGH
  CapsLock: { scancode: 0x3a, extended: false },
  KeyA: { scancode: 0x1e, extended: false },
  KeyS: { scancode: 0x1f, extended: false },
  KeyD: { scancode: 0x20, extended: false },
  KeyF: { scancode: 0x21, extended: false },
  KeyG: { scancode: 0x22, extended: false },
  KeyH: { scancode: 0x23, extended: false },
  KeyJ: { scancode: 0x24, extended: false },
  KeyK: { scancode: 0x25, extended: false },
  KeyL: { scancode: 0x26, extended: false },
  Semicolon: { scancode: 0x27, extended: false },
  Quote: { scancode: 0x28, extended: false },
  Enter: { scancode: 0x1c, extended: false },

  // Row 5: ZXCVBN
  ShiftLeft: { scancode: 0x2a, extended: false },
  IntlBackslash: { scancode: 0x56, extended: false },
  KeyZ: { scancode: 0x2c, extended: false },
  KeyX: { scancode: 0x2d, extended: false },
  KeyC: { scancode: 0x2e, extended: false },
  KeyV: { scancode: 0x2f, extended: false },
  KeyB: { scancode: 0x30, extended: false },
  KeyN: { scancode: 0x31, extended: false },
  KeyM: { scancode: 0x32, extended: false },
  Comma: { scancode: 0x33, extended: false },
  Period: { scancode: 0x34, extended: false },
  Slash: { scancode: 0x35, extended: false },
  ShiftRight: { scancode: 0x36, extended: false },

  // Row 6: Modifiers & Space
  ControlLeft: { scancode: 0x1d, extended: false },
  MetaLeft: { scancode: 0x5b, extended: true },
  OSLeft: { scancode: 0x5b, extended: true },
  AltLeft: { scancode: 0x38, extended: false },
  Space: { scancode: 0x39, extended: false },
  AltRight: { scancode: 0x38, extended: true },
  MetaRight: { scancode: 0x5c, extended: true },
  OSRight: { scancode: 0x5c, extended: true },
  ContextMenu: { scancode: 0x5d, extended: true },
  ControlRight: { scancode: 0x1d, extended: true },

  // Navigation & System
  PrintScreen: { scancode: 0x37, extended: true },
  ScrollLock: { scancode: 0x46, extended: false },
  Insert: { scancode: 0x52, extended: true },
  Home: { scancode: 0x47, extended: true },
  PageUp: { scancode: 0x49, extended: true },
  Delete: { scancode: 0x53, extended: true },
  End: { scancode: 0x4f, extended: true },
  PageDown: { scancode: 0x51, extended: true },

  // Arrow keys
  ArrowUp: { scancode: 0x48, extended: true },
  ArrowLeft: { scancode: 0x4b, extended: true },
  ArrowDown: { scancode: 0x50, extended: true },
  ArrowRight: { scancode: 0x4d, extended: true },

  // Numpad
  NumLock: { scancode: 0x45, extended: false },
  NumpadDivide: { scancode: 0x35, extended: true },
  NumpadMultiply: { scancode: 0x37, extended: false },
  NumpadSubtract: { scancode: 0x4a, extended: false },
  Numpad7: { scancode: 0x47, extended: false },
  Numpad8: { scancode: 0x48, extended: false },
  Numpad9: { scancode: 0x49, extended: false },
  NumpadAdd: { scancode: 0x4e, extended: false },
  Numpad4: { scancode: 0x4b, extended: false },
  Numpad5: { scancode: 0x4c, extended: false },
  Numpad6: { scancode: 0x4d, extended: false },
  Numpad1: { scancode: 0x4f, extended: false },
  Numpad2: { scancode: 0x50, extended: false },
  Numpad3: { scancode: 0x51, extended: false },
  NumpadEnter: { scancode: 0x1c, extended: true },
  Numpad0: { scancode: 0x52, extended: false },
  NumpadDecimal: { scancode: 0x53, extended: false },
  NumpadEqual: { scancode: 0x59, extended: false },
  NumpadComma: { scancode: 0x7e, extended: false },

  // Brazilian ABNT2 and Japanese JIS keys; without them these keys type nothing remotely.
  IntlRo: { scancode: 0x73, extended: false },
  IntlYen: { scancode: 0x7d, extended: false },
  KanaMode: { scancode: 0x70, extended: false },
  Convert: { scancode: 0x79, extended: false },
  NonConvert: { scancode: 0x7b, extended: false },
  Lang1: { scancode: 0x72, extended: false },
  Lang2: { scancode: 0x71, extended: false },
};

export const isLockKey = (code: string): boolean => /^(Caps|Num|Scroll)Lock$/.test(code);

/** Maps a DOM KeyboardEvent.code to a PS/2 Set 1 scancode, or null if unmapped. */
export function codeToRdpScancode(code: string): RdpScancode | null {
  return Object.hasOwn(SCANCODES, code) ? SCANCODES[code] : null;
}

/** Special key sequence for Ctrl+Alt+Del (Left Ctrl + Left Alt + Extended Delete). */
export const RDP_CTRL_ALT_DEL: readonly RdpScancode[] = [
  SCANCODES.ControlLeft,
  SCANCODES.AltLeft,
  SCANCODES.Delete,
];

/** Special key sequence for Super / Windows key (Left Meta). */
export const RDP_SUPER: readonly RdpScancode[] = [SCANCODES.MetaLeft];

/** Special key sequence for Ctrl+Shift+Esc (Task Manager). */
export const RDP_CTRL_SHIFT_ESC: readonly RdpScancode[] = [
  SCANCODES.ControlLeft,
  SCANCODES.ShiftLeft,
  SCANCODES.Escape,
];

/** Special key sequence for Win+R (Run dialog). */
export const RDP_WIN_R: readonly RdpScancode[] = [SCANCODES.MetaLeft, SCANCODES.KeyR];

/** Special key sequence for Win+L (Lock workstation). */
export const RDP_WIN_L: readonly RdpScancode[] = [SCANCODES.MetaLeft, SCANCODES.KeyL];

/** Special key sequence for Win+D (Show desktop). */
export const RDP_WIN_D: readonly RdpScancode[] = [SCANCODES.MetaLeft, SCANCODES.KeyD];

/** Special key sequence for Alt+Tab (Window switcher). */
export const RDP_ALT_TAB: readonly RdpScancode[] = [SCANCODES.AltLeft, SCANCODES.Tab];

/** Special key sequence for Alt+F4 (Close active window). */
export const RDP_ALT_F4: readonly RdpScancode[] = [SCANCODES.AltLeft, SCANCODES.F4];

/** Special key sequence for PrintScreen. */
export const RDP_PRINT_SCREEN: readonly RdpScancode[] = [SCANCODES.PrintScreen];

/** Windows keyboard layout ids (KLID) by language tag, most specific first. */
const RDP_LAYOUTS_BY_LANG: Record<string, number> = {
  "en-GB": 0x0809,
  "pt-BR": 0x0416,
  "zh-CN": 0x0804,
  ar: 0x0401,
  de: 0x0407,
  en: 0x0409,
  es: 0x040a,
  fr: 0x040c,
  id: 0x0409,
  it: 0x0410,
  ja: 0x0411,
  ko: 0x0412,
  nl: 0x0413,
  pl: 0x0415,
  pt: 0x0816,
  ru: 0x0419,
  tr: 0x041f,
  zh: 0x0804,
};

/**
 * Keyboard layout to announce when the profile says "Auto": without one the server picks its own
 * default (usually US), and Turkish letters and AltGr characters come out wrong.
 * shortcut: guessed from the system language, not read from the OS keyboard layout (a Turkish
 * F or a US keyboard on a Turkish system still needs the profile setting); read the real layout
 * in the backend if that turns out to matter.
 */
export function guessRdpKeyboardLayout(languages: readonly string[] = navigator.languages): number {
  for (const lang of languages) {
    const [base, region] = lang.split("-");
    const baseLower = base.toLowerCase();
    const tag = region ? `${baseLower}-${region.toUpperCase()}` : baseLower;
    const layout =
      (Object.hasOwn(RDP_LAYOUTS_BY_LANG, tag) ? RDP_LAYOUTS_BY_LANG[tag] : undefined) ??
      (Object.hasOwn(RDP_LAYOUTS_BY_LANG, baseLower) ? RDP_LAYOUTS_BY_LANG[baseLower] : undefined);
    if (layout) return layout;
  }
  return 0;
}

export function isLocalShortcut(e: KeyboardEvent): boolean {
  if (e.altKey && !e.ctrlKey && !e.metaKey && e.key === "Tab") return true;
  if ((e.ctrlKey || e.metaKey) && !e.altKey) {
    const k = e.key.toLowerCase();
    if (k === "w" || k === "t" || k === "n" || k === "r" || k === "q" || k === "tab") return true;
  }
  return false;
}
