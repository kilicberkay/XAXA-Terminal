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
  // Aynı anahtar iki bölümde tanımlanırsa biri sessizce ezilir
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

  it("yalnızca sözlüğü olan dillere düşer", () => expect(detectLocale(["de-DE"], ["en", "tr"])).toBe("en"));
});

describe("t", () => {
  it("sistem dili (test kurulumunda tr) ve ayardaki seçim", async () => {
    expect((await load()).t("settings.language")).toBe("Dil");
    expect((await load("en")).t("settings.language")).toBe("Language");
  });

  it("yer tutucu, bilinmeyen anahtar ve eksik parametre", async () => {
    const { t } = await load("en");
    expect(t("settings.languageSystem", { name: "Türkçe" })).toBe("System (Türkçe)");
    expect(t("settings.languageSystem")).toBe("System ({name})");
    expect(t("yok.boyle.anahtar")).toBe("yok.boyle.anahtar");
  });

  it("her dil seçicide: sözlük klasörü olan her dilin index.ts yükleyicisi var", async () => {
    expect((await load("en")).AVAILABLE.map((l) => l.code).sort()).toEqual(Object.keys(dicts).sort());
  });

  it("diğer diller seçilince yüklenir; o zamana dek İngilizce yedek", async () => {
    const m = await load("en");
    const { settings } = await import("./settings.svelte");
    settings.language = "de";
    expect(m.locale()).toBe("en");
    await m.loadLocale("de");
    expect(m.locale()).toBe("de");
    expect(m.t("settings.language")).toBe("Sprache");
  });

  it("html lang ve dir ayarla izlenir", async () => {
    await load("en");
    // resetModules sonrası yüklenen Svelte çalışma zamanı: üstte içe aktarılan flushSync başka örneğe ait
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
  it("<b>/<code> parçaları; HTML yorumlanmaz", async () => {
    const { rich } = await load();
    // Sözlüğe bağlı kalmamak için anahtar yerine bilinmeyen-anahtar yolu: metin olduğu gibi döner
    expect(rich("a <b>kalın</b> ve <code>kod</code><i>x</i>")).toEqual([
      { text: "a ", tag: null },
      { text: "kalın", tag: "b" },
      { text: " ve ", tag: null },
      { text: "kod", tag: "code" },
      { text: "<i>x</i>", tag: null },
    ]);
  });
});

describe("translateError", () => {
  it("anahtar, parametre, iç içe hata ve düz metin", async () => {
    const { translateError } = await load("en");
    expect(translateError("No such file (os error 2)")).toBe("No such file (os error 2)");
    expect(translateError("err.yok")).toBe("err.yok");
    expect(translateError('err.yok|{"a":1}')).toBe('err.yok|{"a":1}');
    expect(translateError("err.common.port")).toBe("Port must be between 1 and 65535");
    expect(translateError('err.forward.inUse|{"addr":"127.0.0.1:22"}')).toBe("127.0.0.1:22 is already in use");
    // İç içe: parametre değeri de bir hata anahtarıysa o da çevrilir
    expect(translateError('err.drag.start|{"error":"err.common.port"}')).toBe(
      "Could not start dragging: Port must be between 1 and 65535",
    );
    // Bozuk JSON parametresi olduğu gibi döner
    expect(translateError("err.drag.start|{bozuk}")).toBe("err.drag.start|{bozuk}");
  });
});

describe("sözlük bütünlüğü", () => {
  const en = dicts.en;
  const holes = (v: unknown) =>
    [...new Set(JSON.stringify(v).match(/\{\w+\}/g) ?? [])].sort();
  const tags = (v: unknown) => (JSON.stringify(v).match(/<\/?(b|code)>/g) ?? []).sort();

  it.each(Object.keys(dicts).filter((l) => l !== "en"))("%s: anahtarlar, yer tutucular ve etiketler en ile aynı", (l) => {
    const d = dicts[l];
    expect(sections[l].sort()).toEqual(sections.en.sort());
    expect(Object.keys(d).sort()).toEqual(Object.keys(en).sort());
    for (const k of Object.keys(en)) {
      expect(holes(d[k]), `${l}: ${k}`).toEqual(holes(en[k]));
      expect(tags(d[k]), `${l}: ${k}`).toEqual(tags(en[k]));
      if (typeof en[k] === "object") expect(d[k], `${l}: ${k}`).toHaveProperty("other");
    }
  });

  it("koddaki tüm sabit i18n anahtarları en sözlüğünde tanımlıdır", () => {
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
