import { afterEach, describe, expect, it, vi } from "vitest";
import "./test-utils";

vi.hoisted(() => {
  window.matchMedia ??= ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} })) as never;
});

import { actionKeys, actionLabel, ARROW_KEYS, LEADER_GROUPS, LEADER_KEYS, leaderSequence, pressedKey, type ActionId } from "./leaderKeys";
import { has } from "./i18n.svelte";
import { FIXED_KEYS, settings, SHORTCUT_LABELS, SHORTCUTS } from "./settings.svelte";

const all = Object.entries({ ...LEADER_KEYS, ...ARROW_KEYS }) as [ActionId, string][];
const ev = (init: KeyboardEventInit) => new KeyboardEvent("keydown", init);

afterEach(() => void (settings.shortcuts = {}));

describe("the key map", () => {
  it("no sequence twice, and no key that is both a group and an action", () => {
    const keys = all.map(([, k]) => k);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.filter((k) => k in LEADER_GROUPS)).toEqual([]);
  });

  it("at most two keys, the first of two is a group; only letters every layout types, never I", () => {
    for (const [id, k] of all) {
      const parts = k.split(" ");
      expect(parts.length, id).toBeLessThanOrEqual(2);
      if (parts.length === 2) expect(LEADER_GROUPS, id).toHaveProperty(parts[0]);
      expect(parts.at(-1), id).toMatch(/^((Shift\+)?[A-HJ-Z←→]|,|Space)$/);
    }
  });

  it("every action and group has a name in the dictionary (i18n.test.ts compares the languages)", () => {
    for (const [id] of all) expect(actionLabel(id), id).not.toMatch(/^\w+\.\w+/);
    for (const label of [...Object.values(LEADER_GROUPS), ...Object.values(SHORTCUT_LABELS)]) expect(has(label), label).toBe(true);
  });

  // findings of 0.9.40: Windows, macOS, GNOME, KDE, IBus, Fcitx, GTK, 1Password, WebView. Ctrl stands for Cmd on macOS.
  it("no default shortcut belongs to a system, an input method or AltGr", () => {
    const reserved = new Set([
      "Ctrl+Space", "Ctrl+Shift+Space", "Alt+Space", "Ctrl+Alt+Space", "Ctrl+;", "Ctrl+.",
      "Ctrl+Shift+U", "Ctrl+Alt+Shift+U", "Ctrl+Shift+E", "Ctrl+Shift+I", "Ctrl+Shift+R", "Ctrl+Alt+Shift+R",
      "Alt+Tab", "Ctrl+Alt+Tab", "Ctrl+Alt+Delete",
      "Ctrl+Q", "Ctrl+W", "Ctrl+M", "Ctrl+H", "Ctrl+Shift+Q", "Ctrl+Shift+3", "Ctrl+Shift+4", "Ctrl+Shift+5", "Ctrl+Shift+/",
      ...[1, 2, 3, 4, 12].map((n) => `Ctrl+F${n}`),
    ]);
    const taken = Object.values(SHORTCUTS).filter((c) => reserved.has(c) || /^(Ctrl\+)?Alt\+([A-Z0-9]|F\d+|Arrow\w+)$/.test(c));
    expect(taken).toEqual([]);
    expect(reserved.has(FIXED_KEYS.openLink[0])).toBe(false);
  });

  it("an action shows its shortcut, else its keys in the key menu, and none while the leader is off", () => {
    expect(actionKeys("gitChanges")).toBe("Ctrl+Shift+G");
    expect(leaderSequence("gitChanges")).toBe("Ctrl+Shift+K G G");
    expect(actionKeys("gitPush")).toBe("Ctrl+Shift+K G Shift+P");
    settings.shortcuts = { leader: "" };
    expect(actionKeys("gitPush")).toBe("");
    expect(actionKeys("gitChanges")).toBe("Ctrl+Shift+G");
  });
});

describe("pressedKey", () => {
  const git = ["G", "P", "Shift+P", "W", "Q", "A", ","];

  it("goes by the letter on the key cap: AZERTY, Turkish F, Caps Lock", () => {
    expect(pressedKey(ev({ key: "a", code: "KeyQ" }), git)).toBe("A");
    expect(pressedKey(ev({ key: "g", code: "KeyE" }), git)).toBe("G");
    expect(pressedKey(ev({ key: "P", code: "KeyP" }), git)).toBe("P");
    expect(pressedKey(ev({ key: "p", code: "KeyP", shiftKey: true }), git)).toBe("Shift+P");
    expect(pressedKey(ev({ key: "&", code: "Digit1" }), ["1"])).toBe("1");
    expect(pressedKey(ev({ key: "1", code: "Digit1", shiftKey: true }), ["1"])).toBe("1");
    expect(pressedKey(ev({ key: ",", code: "KeyM" }), git)).toBe(",");
  });

  it("by the physical key on a layout without Latin letters and while an input method hides it", () => {
    expect(pressedKey(ev({ key: "п", code: "KeyG" }), git)).toBe("G");
    expect(pressedKey(ev({ key: "б", code: "Comma" }), git)).toBe(",");
    expect(pressedKey(ev({ key: "Process", code: "KeyP" }), git)).toBe("P");
    // Letters of a Latin layout that are not A-Z are no key of the menu
    for (const key of ["ı", "ş", "ö", "Dead"]) expect(pressedKey(ev({ key, code: "KeyG" }), git)).toBeUndefined();
  });

  it("with the leader's modifiers still held a letter counts unless Shift would change it; AltGr never does", () => {
    const held = { ctrlKey: true, shiftKey: true };
    expect(pressedKey(ev({ key: "G", code: "KeyG", ...held }), git)).toBe("G");
    expect(pressedKey(ev({ key: "P", code: "KeyP", ...held }), git)).toBeUndefined();
    expect(pressedKey(ev({ key: "p", code: "KeyP", ctrlKey: true }), git)).toBe("P");
    expect(pressedKey(ev({ key: "ArrowLeft", ...held }), ["←", "Shift+←"])).toBe("←");
    expect(pressedKey(ev({ key: "@", code: "KeyQ", ctrlKey: true, altKey: true }), git)).toBeUndefined();
    expect(pressedKey(ev({ key: "a", code: "KeyA", altKey: true }), git)).toBeUndefined();
  });
});
