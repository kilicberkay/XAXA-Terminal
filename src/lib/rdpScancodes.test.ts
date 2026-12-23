import { describe, expect, it } from "vitest";
import {
  codeToRdpScancode,
  guessRdpKeyboardLayout,
  RDP_ALT_F4,
  RDP_ALT_TAB,
  RDP_CTRL_ALT_DEL,
  RDP_CTRL_SHIFT_ESC,
  RDP_PRINT_SCREEN,
  RDP_SUPER,
  RDP_WIN_D,
  RDP_WIN_L,
  RDP_WIN_R,
} from "./rdpScancodes";

describe("rdpScancodes", () => {
  it("maps letters, digits, function keys, and punctuation to PS/2 Set 1 scancodes", () => {
    expect(codeToRdpScancode("KeyA")).toEqual({ scancode: 0x1e, extended: false });
    expect(codeToRdpScancode("KeyZ")).toEqual({ scancode: 0x2c, extended: false });
    expect(codeToRdpScancode("Digit1")).toEqual({ scancode: 0x02, extended: false });
    expect(codeToRdpScancode("Digit0")).toEqual({ scancode: 0x0b, extended: false });
    expect(codeToRdpScancode("F1")).toEqual({ scancode: 0x3b, extended: false });
    expect(codeToRdpScancode("F10")).toEqual({ scancode: 0x44, extended: false });
    expect(codeToRdpScancode("F11")).toEqual({ scancode: 0x57, extended: false });
    expect(codeToRdpScancode("F12")).toEqual({ scancode: 0x58, extended: false });
    expect(codeToRdpScancode("Minus")).toEqual({ scancode: 0x0c, extended: false });
    expect(codeToRdpScancode("Equal")).toEqual({ scancode: 0x0d, extended: false });
    expect(codeToRdpScancode("BracketLeft")).toEqual({ scancode: 0x1a, extended: false });
    expect(codeToRdpScancode("Semicolon")).toEqual({ scancode: 0x27, extended: false });
    expect(codeToRdpScancode("Slash")).toEqual({ scancode: 0x35, extended: false });
  });

  it("maps F13-F24 and the Korean and Japanese language keys", () => {
    const code = (key: string) => codeToRdpScancode(key)?.scancode;
    expect(Array.from({ length: 12 }, (_, i) => code(`F${13 + i}`))).toEqual([
      0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0x6a, 0x6b, 0x6c, 0x6d, 0x6e, 0x76,
    ]);
    expect(["Lang1", "Lang2"].map(code)).toEqual([0x72, 0x71]);
  });

  it("maps control, editing, arrow, navigation, modifier, and numpad keys accurately", () => {
    expect(codeToRdpScancode("Escape")).toEqual({ scancode: 0x01, extended: false });
    expect(codeToRdpScancode("Enter")).toEqual({ scancode: 0x1c, extended: false });
    expect(codeToRdpScancode("Tab")).toEqual({ scancode: 0x0f, extended: false });
    expect(codeToRdpScancode("Backspace")).toEqual({ scancode: 0x0e, extended: false });
    expect(codeToRdpScancode("Space")).toEqual({ scancode: 0x39, extended: false });

    expect(codeToRdpScancode("ShiftLeft")).toEqual({ scancode: 0x2a, extended: false });
    expect(codeToRdpScancode("ShiftRight")).toEqual({ scancode: 0x36, extended: false });
    expect(codeToRdpScancode("ControlLeft")).toEqual({ scancode: 0x1d, extended: false });
    expect(codeToRdpScancode("ControlRight")).toEqual({ scancode: 0x1d, extended: true });
    expect(codeToRdpScancode("AltLeft")).toEqual({ scancode: 0x38, extended: false });
    expect(codeToRdpScancode("AltRight")).toEqual({ scancode: 0x38, extended: true });
    expect(codeToRdpScancode("MetaLeft")).toEqual({ scancode: 0x5b, extended: true });
    expect(codeToRdpScancode("MetaRight")).toEqual({ scancode: 0x5c, extended: true });

    expect(codeToRdpScancode("ArrowUp")).toEqual({ scancode: 0x48, extended: true });
    expect(codeToRdpScancode("ArrowDown")).toEqual({ scancode: 0x50, extended: true });
    expect(codeToRdpScancode("ArrowLeft")).toEqual({ scancode: 0x4b, extended: true });
    expect(codeToRdpScancode("ArrowRight")).toEqual({ scancode: 0x4d, extended: true });

    expect(codeToRdpScancode("Insert")).toEqual({ scancode: 0x52, extended: true });
    expect(codeToRdpScancode("Delete")).toEqual({ scancode: 0x53, extended: true });
    expect(codeToRdpScancode("Home")).toEqual({ scancode: 0x47, extended: true });
    expect(codeToRdpScancode("End")).toEqual({ scancode: 0x4f, extended: true });
    expect(codeToRdpScancode("PageUp")).toEqual({ scancode: 0x49, extended: true });
    expect(codeToRdpScancode("PageDown")).toEqual({ scancode: 0x51, extended: true });

    expect(codeToRdpScancode("Numpad0")).toEqual({ scancode: 0x52, extended: false });
    expect(codeToRdpScancode("NumpadEnter")).toEqual({ scancode: 0x1c, extended: true });
    expect(codeToRdpScancode("NumpadDivide")).toEqual({ scancode: 0x35, extended: true });
    expect(codeToRdpScancode("NumpadMultiply")).toEqual({ scancode: 0x37, extended: false });
  });

  it("maps ABNT2 and JIS keys", () => {
    expect(codeToRdpScancode("IntlRo")).toEqual({ scancode: 0x73, extended: false });
    expect(codeToRdpScancode("IntlYen")).toEqual({ scancode: 0x7d, extended: false });
    expect(codeToRdpScancode("NumpadComma")).toEqual({ scancode: 0x7e, extended: false });
  });

  it("returns null for unmapped DOM codes", () => {
    expect(codeToRdpScancode("UnknownKey")).toBeNull();
    expect(codeToRdpScancode("")).toBeNull();
  });

  it("provides Ctrl+Alt+Del, Super/Win, and standard Windows chord helpers", () => {
    expect(RDP_CTRL_ALT_DEL).toEqual([
      { scancode: 0x1d, extended: false },
      { scancode: 0x38, extended: false },
      { scancode: 0x53, extended: true },
    ]);
    expect(RDP_SUPER).toEqual([{ scancode: 0x5b, extended: true }]);
    expect(RDP_CTRL_SHIFT_ESC).toEqual([
      { scancode: 0x1d, extended: false },
      { scancode: 0x2a, extended: false },
      { scancode: 0x01, extended: false },
    ]);
    expect(RDP_WIN_R).toEqual([
      { scancode: 0x5b, extended: true },
      { scancode: 0x13, extended: false },
    ]);
    expect(RDP_WIN_L).toEqual([
      { scancode: 0x5b, extended: true },
      { scancode: 0x26, extended: false },
    ]);
    expect(RDP_WIN_D).toEqual([
      { scancode: 0x5b, extended: true },
      { scancode: 0x20, extended: false },
    ]);
    expect(RDP_ALT_TAB).toEqual([
      { scancode: 0x38, extended: false },
      { scancode: 0x0f, extended: false },
    ]);
    expect(RDP_ALT_F4).toEqual([
      { scancode: 0x38, extended: false },
      { scancode: 0x3e, extended: false },
    ]);
    expect(RDP_PRINT_SCREEN).toEqual([{ scancode: 0x37, extended: true }]);
  });
});

describe("guessRdpKeyboardLayout", () => {
  it("picks the Windows keyboard layout from the system language", () => {
    expect(guessRdpKeyboardLayout(["tr-TR"])).toBe(0x041f);
    expect(guessRdpKeyboardLayout(["pt-br"])).toBe(0x0416);
    expect(guessRdpKeyboardLayout(["pt-PT"])).toBe(0x0816);
    expect(guessRdpKeyboardLayout(["en-GB", "tr"])).toBe(0x0809);
    expect(guessRdpKeyboardLayout(["xx", "de-AT"])).toBe(0x0407);
  });
  it("leaves an unknown language to the server default", () => {
    expect(guessRdpKeyboardLayout(["xx-YY"])).toBe(0);
    expect(guessRdpKeyboardLayout([])).toBe(0);
  });
});
