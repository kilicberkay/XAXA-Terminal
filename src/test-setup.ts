export {}; // üst düzey await için modül
// Bileşen testleri Türkçe metinleri arar: sistem dili Türkçe kabul edilir.
Object.defineProperty(navigator, "languages", { value: ["tr-TR"], configurable: true });
// jsdom'da matchMedia yok; i18n → ayarlar modülü her yerde yüklenir. Testler stubMatchMedia ile ezebilir.
if (!window.matchMedia)
  window.matchMedia = (query: string) =>
    ({ media: query, matches: false, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList;
// Diller tembel yüklenir: bileşen testleri Türkçe sözlük hazır olunca başlar
await (await import("./lib/i18n.svelte")).ready;
