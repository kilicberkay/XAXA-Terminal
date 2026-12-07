export {}; // module, for top-level await
// Component tests look for English UI text: the system language is assumed to be English.
Object.defineProperty(navigator, "languages", { value: ["en-US"], configurable: true });
// jsdom has no matchMedia; i18n loads the settings module everywhere. Tests can override it with stubMatchMedia.
if (!window.matchMedia)
  window.matchMedia = (query: string) =>
    ({ media: query, matches: false, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList;
// Locales load lazily: component tests start once the English dictionary is ready
await (await import("./lib/i18n.svelte")).ready;
