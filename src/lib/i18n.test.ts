import { afterEach, describe, expect, it, vi } from "vitest";
import { detectLocale } from "./locales";
import { stubMatchMedia } from "./test-utils";

const files = import.meta.glob<Record<string, unknown>>("../locales/*/*.json", { eager: true, import: "default" });
const dicts: Record<string, Record<string, unknown>> = {};
const sections: Record<string, string[]> = {};
for (const [p, d] of Object.entries(files)) {
  const [lang, file] = p.split("/").slice(-2);
  dicts[lang] = { ...dicts[lang], ...d };
  (sections[lang] ??= []).push(file);
  // If the same key is defined in two sections, one silently overwrites the other
  for (const k of Object.keys(d)) expect(k.startsWith(file.slice(0, -5) + "."), `${p}: ${k}`).toBe(true);
}

async function load(language = "system") {
  stubMatchMedia();
  vi.resetModules();
  const { settings } = await import("./settings.svelte");
  settings.language = language as typeof settings.language;
  const m = await import("./i18n.svelte");
  await m.ready;
  return m;
}

afterEach(() => localStorage.clear());

describe("detectLocale", () => {
  it.each([
    [["tr-TR"], "tr"],
    [["pt-PT"], "pt-BR"],
    [["zh"], "zh-CN"],
    [["ja", "de-AT"], "de"],
    [["ja"], "en"],
    [[], "en"],
  ])("%j → %s", (langs, expected) => expect(detectLocale(langs)).toBe(expected));

  it("falls back only to languages that have a dictionary", () => expect(detectLocale(["de-DE"], ["en", "tr"])).toBe("en"));
});

describe("t", () => {
  it("system language (en in the test setup) and an explicit choice (tr)", async () => {
    expect((await load()).t("settings.language")).toBe("Language");
    expect((await load("tr")).t("settings.language")).toBe("Dil");
  });

  it("placeholder, unknown key and missing param", async () => {
    const { t } = await load("en");
    expect(t("settings.languageSystem", { name: "Deutsch" })).toBe("System (Deutsch)");
    expect(t("settings.languageSystem")).toBe("System ({name})");
    expect(t("no.such.key")).toBe("no.such.key");
  });

  it("every language in the picker: each language with a dictionary folder has an index.ts loader", async () => {
    expect((await load("en")).AVAILABLE.map((l) => l.code).sort()).toEqual(Object.keys(dicts).sort());
  });

  it("other languages load when selected; English fallback until then", async () => {
    const m = await load("en");
    const { settings } = await import("./settings.svelte");
    settings.language = "de";
    expect(m.locale()).toBe("en");
    await m.loadLocale("de");
    expect(m.locale()).toBe("de");
    expect(m.t("settings.language")).toBe("Sprache");
    // The next one is still loading: the language on screen stays, no jump over English
    settings.language = "fr";
    expect(m.locale()).toBe("de");
    await m.loadLocale("fr");
    expect(m.locale()).toBe("fr");
  });

  it("html lang and dir follow the setting", async () => {
    await load("en");
    // Svelte runtime loaded after resetModules: the flushSync imported at the top belongs to another instance
    const { flushSync } = await import("svelte");
    const { settings } = await import("./settings.svelte");
    flushSync();
    expect(document.documentElement.lang).toBe("en");
    expect(document.documentElement.dir).toBe("ltr");
    settings.language = "ar";
    flushSync();
    await (await import("./i18n.svelte")).loadLocale("ar");
    flushSync();
    expect(document.documentElement.lang).toBe("ar");
    expect(document.documentElement.dir).toBe("rtl");
  });
});

describe("rich", () => {
  it("shows markup-like characters in a file path as they are", async () => {
    const { rich } = await load("en");
    const path = "/tmp/report</b>/2026<b>.txt";
    expect(rich("security.file", { path })).toEqual([
      { text: "File: ", tag: null },
      { text: path, tag: "b" },
    ]);
  });

  it("<b>/<code> parts; HTML is not interpreted", async () => {
    const { rich } = await load();
    // Uses the unknown-key path instead of a key to stay independent of the dictionary: text is returned as is
    expect(rich("a <b>bold</b> and <code>code</code><i>x</i>")).toEqual([
      { text: "a ", tag: null },
      { text: "bold", tag: "b" },
      { text: " and ", tag: null },
      { text: "code", tag: "code" },
      { text: "<i>x</i>", tag: null },
    ]);
  });
});

describe("{key:…}", () => {
  it("a fixed shortcut in a text is written the way the system does", async () => {
    const { t } = await load("en");
    expect(t("fmEditor.saveTitle")).toBe("Save (Ctrl+S)");
    expect(t("terminal.searchTitle")).toBe("Search (Ctrl+Shift+F)");
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    try {
      expect(t("fmEditor.saveTitle")).toBe("Save (⌘S)");
      expect(t("fm.bookmarksEmpty")).toContain("Press ⌘D to");
      expect(t("terminal.prevMatchTitle")).toBe("Previous (⇧Enter)");
    } finally {
      platform.mockRestore();
    }
  });
});

describe("translateError", () => {
  it("key, params, nested error and plain text", async () => {
    const { translateError } = await load("en");
    expect(translateError("No such file (os error 2)")).toBe("No such file (os error 2)");
    expect(translateError("err.missing")).toBe("err.missing");
    expect(translateError('err.missing|{"a":1}')).toBe('err.missing|{"a":1}');
    expect(translateError("err.common.port")).toBe("Port must be between 1 and 65535");
    expect(translateError('err.forward.inUse|{"addr":"127.0.0.1:22"}')).toBe("127.0.0.1:22 is already in use");
    // Nested: if a param value is an error key too, it is translated as well
    expect(translateError('err.drag.start|{"error":"err.common.port"}')).toBe(
      "Could not start dragging: Port must be between 1 and 65535",
    );
    // A corrupt JSON param is returned as is
    expect(translateError("err.drag.start|{broken}")).toBe("err.drag.start|{broken}");
  });
});

describe("dictionary integrity", () => {
  const en = dicts.en;
  const holes = (v: unknown) =>
    [...new Set(JSON.stringify(v).match(/\{\w+\}/g) ?? [])].sort();
  const keys = (v: unknown) => (JSON.stringify(v).match(/\{key:/g) ?? []).length;
  const tags = (v: unknown) => (JSON.stringify(v).match(/<\/?(b|code)>/g) ?? []).sort();

  it.each(Object.keys(dicts).filter((l) => l !== "en"))("%s: keys, placeholders and tags match en", (l) => {
    const d = dicts[l];
    expect(sections[l].sort()).toEqual(sections.en.sort());
    expect(Object.keys(d).sort()).toEqual(Object.keys(en).sort());
    for (const k of Object.keys(en)) {
      expect(holes(d[k]), `${l}: ${k}`).toEqual(holes(en[k]));
      expect(tags(d[k]), `${l}: ${k}`).toEqual(tags(en[k]));
      expect(keys(d[k]), `${l}: ${k}`).toBe(keys(en[k]));
      if (typeof en[k] === "object") expect(d[k], `${l}: ${k}`).toHaveProperty("other");
    }
  });

  // File versions, restore confirmations and the remote editor choice: every string has a real translation
  const FEATURE_KEYS =
    /^(diff\.|err\.versions\.|history\.(sum|file)\.|history\.(clearBody|confirmTitle|changed|on|off|emptyValue|current|afterRestore|lines|versionTooLarge|versionGone|ev\.file\.edit)$|externalEdit\.(conflict|blocked|overwriteFailed)$|fmEditor\.(ext(Conflict|Blocked|Overwrite|OverwriteLabel|OverwriteConfirm|StopEditing)|switchExternalTitle|switchUnsaved|saveAndSwitch|discardAndSwitch|openWith\w*)$|settings\.(remoteOpenWith\w*|openWith\.\w+|fileVersions\w*|keepFileVersions\w*|clearVersions\w*|versionsCleared)$)/;
  it("the feature's key list matches the dictionary (a renamed key must be renamed here too)", () => {
    expect(Object.keys(en).filter((k) => FEATURE_KEYS.test(k)).length).toBeGreaterThanOrEqual(80);
  });
  it.each(Object.keys(dicts).filter((l) => l !== "en"))("%s: file version and editor choice strings are translated, not copied from en", (l) => {
    const copied = Object.keys(en).filter((k) => FEATURE_KEYS.test(k) && JSON.stringify(dicts[l][k]) === JSON.stringify(en[k]));
    expect(copied).toEqual([]);
  });

  // Clipboard history: every string has a real translation
  const CLIPBOARD_KEYS = /^(clipboard\.|err\.clipboard\.|settings\.(clipboardHistory\w*|clearClipboard|shortcutClipboardHistory)$|status\.clipboard$)/;
  it.each(Object.keys(dicts).filter((l) => l !== "en"))("%s: clipboard history strings are translated, not copied from en", (l) => {
    const keys = Object.keys(en).filter((k) => CLIPBOARD_KEYS.test(k));
    expect(keys.length).toBeGreaterThanOrEqual(45);
    // Names that read the same in some languages
    const same = new Set(["clipboard.sourceTerminal", "clipboard.sourceEditor", "clipboard.sourceApp"]);
    expect(keys.filter((k) => !same.has(k) && JSON.stringify(dicts[l][k]) === JSON.stringify(en[k]))).toEqual([]);
  });

  it("Discard never reads as Cancel, and Cancel has one wording", () => {
    for (const [lang, d] of Object.entries(dicts)) {
      expect(d["common.dismiss"], lang).toBe(d["common.cancel"]);
      expect(d["profile.discard"], lang).not.toBe(d["common.cancel"]);
    }
  });

  it("tr: 'kullanıcı' keeps its dotless ı", () => {
    expect(Object.keys(dicts.tr).filter((k) => /kullanici/i.test(JSON.stringify(dicts.tr[k])))).toEqual([]);
  });

  // A plural object is either count-invariant ("other" only) or has every CLDR category of its locale;
  // every branch keeps the non-count placeholders and tags of en
  it.each(Object.keys(dicts))("%s: plural objects have the locale's CLDR categories", (l) => {
    const cats = new Intl.PluralRules(l).resolvedOptions().pluralCategories as string[];
    const noCount = (v: unknown) => holes(v).filter((h) => h !== "{count}");
    for (const [k, v] of Object.entries(dicts[l])) {
      if (typeof v !== "object" || v === null) continue;
      const forms = Object.keys(v);
      if (forms.length > 1) expect(forms.sort(), `${l}: ${k}`).toEqual([...cats].sort());
      else expect(forms, `${l}: ${k}`).toEqual(["other"]);
      for (const [form, text] of Object.entries(v)) {
        expect(typeof text, `${l}: ${k}.${form}`).toBe("string");
        expect(noCount(text), `${l}: ${k}.${form}`).toEqual(noCount(en[k]));
        expect(new Set(tags(text)), `${l}: ${k}.${form}`).toEqual(new Set(tags(en[k])));
      }
    }
  });

  it("all static i18n keys in the code are defined in the en dictionary", () => {
    const srcFiles = import.meta.glob<string>(["../**/*.ts", "../**/*.svelte", "!../**/*.test.ts"], {
      eager: true,
      query: "?raw",
      import: "default",
    });
    const re = /\b(?:t|tr)\(\s*"([a-zA-Z0-9_]+\.[a-zA-Z0-9_.]+)"/g;
    const missing: string[] = [];
    for (const [file, content] of Object.entries(srcFiles)) {
      for (const m of content.matchAll(re)) {
        const key = m[1];
        if (!(key in en)) missing.push(`${file}: ${key}`);
      }
    }
    expect(missing).toEqual([]);
  });
});
