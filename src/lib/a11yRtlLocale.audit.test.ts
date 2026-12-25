import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { flushSync, tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import CommandPalette from "../components/CommandPalette.svelte";
import ContextMenu, { type MenuItem } from "../components/ContextMenu.svelte";
import LayoutPicker from "../components/LayoutPicker.svelte";
import StatusBar from "../components/StatusBar.svelte";
import TabBar from "../components/TabBar.svelte";
import { clearMocks, expectAccessibleNames, flush, isModal, mockApi } from "../components/test-utils";
import type { Profile } from "./api";
import { app, openLocal, workspaces, type Pane, type Tab } from "./app.svelte";
import { drawer } from "./drawer.svelte";
import { AVAILABLE, isRtl, loadLocale, locale, rich, t } from "./i18n.svelte";
import { LOCALES, RTL, type Locale } from "./locales";
import { agentNotices } from "./notify";
import { settings, ui, zoomFont } from "./settings.svelte";
import { speedLimit, transfers, type Transfer } from "./transfers.svelte";

vi.mock("@tauri-apps/plugin-dialog", () => ({ ask: vi.fn(), save: vi.fn(), open: vi.fn() }));

type PluralEntry = Record<string, string>;
type LocaleValue = string | PluralEntry;
type NamespaceDict = Record<string, LocaleValue>;

const EXPECTED_LOCALES: readonly Locale[] = ["ar", "de", "en", "es", "fr", "id", "pt-BR", "ru", "tr", "zh-CN"];

const rawLocaleFiles = import.meta.glob<NamespaceDict>("../locales/*/*.json", { eager: true, import: "default" });
const localeIndexLoaders = import.meta.glob("../locales/*/index.ts");

// Organize every locale's JSON files by locale -> filename -> dict
const localeNamespaces: Record<string, Record<string, NamespaceDict>> = {};
const mergedLocaleDicts: Record<string, NamespaceDict> = {};
const duplicateKeysByLocale: Record<string, string[]> = {};

for (const [filePath, dict] of Object.entries(rawLocaleFiles)) {
  const [loc, file] = filePath.split("/").slice(-2);
  (localeNamespaces[loc] ??= {})[file] = dict;
  mergedLocaleDicts[loc] ??= {};
  duplicateKeysByLocale[loc] ??= [];
  for (const [k, v] of Object.entries(dict)) {
    if (Object.hasOwn(mergedLocaleDicts[loc], k)) {
      duplicateKeysByLocale[loc].push(`${file}:${k}`);
    }
    mergedLocaleDicts[loc][k] = v;
  }
}

/** Strips literal double-brace snippet variable docs like `{{name}}` before checking `{placeholder}` tokens. */
function stripEscapedDoubleBraces(text: string): string {
  return text.replace(/\{\{\w+\}\}/g, "");
}

function extractPlaceholders(text: string): string[] {
  const cleaned = stripEscapedDoubleBraces(text);
  return [...new Set(cleaned.match(/\{\w+\}/g) ?? [])].sort();
}

function extractEntryPlaceholders(value: LocaleValue): string[] {
  if (typeof value === "string") return extractPlaceholders(value);
  const tokens = new Set<string>();
  for (const text of Object.values(value)) {
    for (const token of extractPlaceholders(text)) tokens.add(token);
  }
  return [...tokens].sort();
}

function hasBalancedBraces(text: string): boolean {
  let depth = 0;
  for (const ch of text) {
    if (ch === "{") depth++;
    else if (ch === "}") depth--;
    if (depth < 0) return false;
  }
  return depth === 0;
}

function hasOnlyValidBraceTokens(text: string): boolean {
  const cleaned = stripEscapedDoubleBraces(text);
  const braceMatches = cleaned.match(/\{[^}]*\}/g) ?? [];
  // {name} is a parameter, {key:Ctrl+D} a fixed shortcut (i18n template())
  return braceMatches.every((token) => /^\{(\w+|key:((Ctrl|Alt|Shift)\+)+\p{L}+)\}$/u.test(token));
}

function extractRichTags(text: string): string[] {
  return (text.match(/<\/?(b|code)>/g) ?? []).sort();
}

function hasBalancedRichTags(text: string): boolean {
  const bOpen = (text.match(/<b>/g) ?? []).length;
  const bClose = (text.match(/<\/b>/g) ?? []).length;
  const cOpen = (text.match(/<code>/g) ?? []).length;
  const cClose = (text.match(/<\/code>/g) ?? []).length;
  return bOpen === bClose && cOpen === cClose;
}

async function setActiveLocale(lang: Locale): Promise<void> {
  await loadLocale(lang);
  settings.language = lang;
  flushSync();
  await tick();
}

function makePane(o: Partial<Pane> = {}): Pane {
  return {
    id: `pane-${Math.random().toString(36).slice(2, 8)}`,
    key: 0,
    termId: null,
    exited: false,
    exitCode: null,
    joined: false,
    cwd: null,
    logging: false,
    searchSeq: 0,
    ...o,
  };
}

function makeTab(o: Partial<Tab> & Pick<Tab, "id" | "kind" | "title">): Tab {
  return {
    shell: null,
    req: null,
    connId: null,
    connecting: false,
    panes: o.kind === "local" || o.kind === "ssh" ? [makePane()] : [],
    layout: { cols: 1, rows: 1 },
    focusedPane: "",
    sidePanel: true,
    follow: true,
    offerSave: false,
    reconnect: null,
    ...o,
  };
}

function makeProfile(id: string, name: string, host: string): Profile {
  return {
    id,
    name,
    group: null,
    host,
    port: 22,
    username: "deploy",
    auth: "password",
    keyPath: null,
    hasSecret: false,
    jumpProfileId: null,
    color: null,
    favorite: false,
    startupCommand: null,
    tunnels: [],
  };
}

function makeTransfer(o: Partial<Transfer> & Pick<Transfer, "status">): Transfer {
  return {
    id: `xfer-${Math.random().toString(36).slice(2, 8)}`,
    connId: "c1",
    direction: "upload",
    from: "/local/a",
    to: "/remote/a",
    name: "a",
    done: 0,
    total: 0,
    current: "",
    error: null,
    startedAt: 0,
    resumedDone: 0,
    resume: false,
    rate: 0,
    attempt: 0,
    retryAt: null,
    ...o,
  };
}

// ============================================================================
// 1. 10-LOCALE EXHAUSTIVE PARITY, PLACEHOLDER, PLURAL & RTL AUDIT
// ============================================================================

describe("10-Locale Exhaustive Audit", () => {
  const enNamespaces = localeNamespaces.en;
  const enFileNames = Object.keys(enNamespaces).sort();
  const enDict = mergedLocaleDicts.en;
  const enKeys = Object.keys(enDict).sort();

  afterEach(async () => {
    await setActiveLocale("en");
  });

  it("registers all 10 expected locales in LOCALES, AVAILABLE, folders, and lazy index.ts loaders", () => {
    expect(LOCALES.map((l) => l.code).sort()).toEqual([...EXPECTED_LOCALES]);
    expect(AVAILABLE.map((l) => l.code).sort()).toEqual([...EXPECTED_LOCALES]);
    expect(Object.keys(localeNamespaces).sort()).toEqual([...EXPECTED_LOCALES]);
    expect(RTL).toEqual(["ar"]);

    const indexLocales = Object.keys(localeIndexLoaders)
      .map((p) => p.split("/").at(-2))
      .sort();
    expect(indexLocales).toEqual(EXPECTED_LOCALES.filter((l) => l !== "en"));
  });

  it.each(EXPECTED_LOCALES)("%s: has exact same JSON namespace files as en and zero cross-namespace duplicate keys", (loc) => {
    const files = Object.keys(localeNamespaces[loc]).sort();
    expect(files).toEqual(enFileNames);
    expect(duplicateKeysByLocale[loc]).toEqual([]);

    for (const file of files) {
      const nsPrefix = `${file.slice(0, -5)}.`;
      const badPrefix = Object.keys(localeNamespaces[loc][file]).filter((k) => !k.startsWith(nsPrefix));
      expect(badPrefix, `${loc}/${file} keys must start with "${nsPrefix}"`).toEqual([]);
    }
  });

  it.each(EXPECTED_LOCALES.filter((l) => l !== "en"))(
    "%s: every namespace file has exact key parity with en (zero missing, zero extra)",
    (loc) => {
      for (const file of enFileNames) {
        const expectedKeys = Object.keys(enNamespaces[file]).sort();
        const actualKeys = Object.keys(localeNamespaces[loc][file]).sort();
        const missing = expectedKeys.filter((k) => !Object.hasOwn(localeNamespaces[loc][file], k));
        const extra = actualKeys.filter((k) => !Object.hasOwn(enNamespaces[file], k));
        expect(missing, `${loc}/${file} missing keys`).toEqual([]);
        expect(extra, `${loc}/${file} extra keys`).toEqual([]);
      }
    },
  );

  it.each(EXPECTED_LOCALES)(
    "%s: every translation value is non-empty, has balanced/valid braces, and balanced rich tags",
    (loc) => {
      const failures: string[] = [];
      for (const file of enFileNames) {
        const dict = localeNamespaces[loc][file];
        for (const [key, val] of Object.entries(dict)) {
          if (typeof val === "string") {
            if (val.trim().length === 0) failures.push(`${loc}/${file}:${key} is empty`);
            if (!hasBalancedBraces(val)) failures.push(`${loc}/${file}:${key} has unbalanced braces: ${JSON.stringify(val)}`);
            if (!hasOnlyValidBraceTokens(val))
              failures.push(`${loc}/${file}:${key} has malformed brace token: ${JSON.stringify(val)}`);
            if (!hasBalancedRichTags(val)) failures.push(`${loc}/${file}:${key} has unbalanced rich tags: ${JSON.stringify(val)}`);
          } else if (val && typeof val === "object") {
            if (!Object.hasOwn(val, "other")) failures.push(`${loc}/${file}:${key} plural object missing "other"`);
            for (const [form, text] of Object.entries(val)) {
              if (typeof text !== "string" || text.trim().length === 0)
                failures.push(`${loc}/${file}:${key}.${form} is empty or non-string`);
              else {
                if (!hasBalancedBraces(text))
                  failures.push(`${loc}/${file}:${key}.${form} has unbalanced braces: ${JSON.stringify(text)}`);
                if (!hasOnlyValidBraceTokens(text))
                  failures.push(`${loc}/${file}:${key}.${form} has malformed brace token: ${JSON.stringify(text)}`);
                if (!hasBalancedRichTags(text))
                  failures.push(`${loc}/${file}:${key}.${form} has unbalanced rich tags: ${JSON.stringify(text)}`);
              }
            }
          } else {
            failures.push(`${loc}/${file}:${key} has invalid value type ${typeof val}`);
          }
        }
      }
      expect(failures).toEqual([]);
    },
  );

  it.each(EXPECTED_LOCALES.filter((l) => l !== "en"))(
    "%s: exact {placeholder} token, value-shape, CLDR plural category, and rich-tag parity with en",
    (loc) => {
      const mismatches: string[] = [];
      const cldrCategories = [...new Intl.PluralRules(loc).resolvedOptions().pluralCategories].sort();

      for (const key of enKeys) {
        const enVal = enDict[key];
        const locVal = mergedLocaleDicts[loc][key];

        if (typeof enVal !== typeof locVal) {
          mismatches.push(`${loc}:${key} type mismatch (en=${typeof enVal}, ${loc}=${typeof locVal})`);
          continue;
        }

        const enTokens = extractEntryPlaceholders(enVal);
        const locTokens = extractEntryPlaceholders(locVal);
        if (JSON.stringify(locTokens) !== JSON.stringify(enTokens)) {
          mismatches.push(`${loc}:${key} placeholders ${JSON.stringify(locTokens)} !== en ${JSON.stringify(enTokens)}`);
        }

        if (typeof enVal === "string" && typeof locVal === "string") {
          const enTags = extractRichTags(enVal);
          const locTags = extractRichTags(locVal);
          if (JSON.stringify(locTags) !== JSON.stringify(enTags)) {
            mismatches.push(`${loc}:${key} rich tags ${JSON.stringify(locTags)} !== en ${JSON.stringify(enTags)}`);
          }
        } else if (typeof enVal === "object" && typeof locVal === "object") {
          const forms = Object.keys(locVal).sort();
          if (forms.length > 1 && JSON.stringify(forms) !== JSON.stringify(cldrCategories)) {
            mismatches.push(`${loc}:${key} CLDR plural categories ${JSON.stringify(forms)} !== ${JSON.stringify(cldrCategories)}`);
          } else if (forms.length === 1 && forms[0] !== "other") {
            mismatches.push(`${loc}:${key} single plural branch must be "other", got ${JSON.stringify(forms)}`);
          }

          const enNonCountTokens = enTokens.filter((tok) => tok !== "{count}");
          const enTags = extractRichTags(enVal.other);
          for (const [form, branchText] of Object.entries(locVal)) {
            const branchNonCount = extractPlaceholders(branchText).filter((tok) => tok !== "{count}");
            if (JSON.stringify(branchNonCount) !== JSON.stringify(enNonCountTokens)) {
              mismatches.push(
                `${loc}:${key}.${form} non-count placeholders ${JSON.stringify(branchNonCount)} !== en ${JSON.stringify(enNonCountTokens)}`,
              );
            }
            const branchTags = extractRichTags(branchText);
            if (JSON.stringify(branchTags) !== JSON.stringify(enTags)) {
              mismatches.push(`${loc}:${key}.${form} rich tags ${JSON.stringify(branchTags)} !== en ${JSON.stringify(enTags)}`);
            }
          }
        }
      }
      expect(mismatches).toEqual([]);
    },
  );

  it("isRtl() returns true ONLY for ar and false for all 9 LTR locales; document dir and lang stay synced", async () => {
    for (const loc of EXPECTED_LOCALES) {
      await setActiveLocale(loc);
      const expectedRtl = loc === "ar";
      expect(locale(), `active locale for ${loc}`).toBe(loc);
      expect(isRtl(), `isRtl() for ${loc}`).toBe(expectedRtl);
      expect(document.documentElement.lang, `document.lang for ${loc}`).toBe(loc);
      expect(document.documentElement.dir, `document.dir for ${loc}`).toBe(expectedRtl ? "rtl" : "ltr");
    }
  });

  it.each(EXPECTED_LOCALES)(
    "%s: runtime interpolation resolves every {placeholder} across all keys and plural counts with zero leftovers",
    async (loc) => {
      await setActiveLocale(loc);
      const unresolved: string[] = [];
      const sampleCounts = [0, 1, 2, 3, 11, 100];

      for (const key of enKeys) {
        const enVal = enDict[key];
        const tokens = extractEntryPlaceholders(enVal);
        const paramNames = tokens.map((tok) => tok.slice(1, -1));

        if (typeof enVal === "object") {
          for (const count of sampleCounts) {
            const params: Record<string, string | number> = {};
            for (const name of paramNames) params[name] = name === "count" ? count : `VAL_${name.toUpperCase()}`;
            if (!Object.hasOwn(params, "count")) params.count = count;
            const rendered = t(key, params);
            if (!rendered || rendered === key) unresolved.push(`${loc}:${key}(count=${count}) returned empty/raw key`);
            const leftover = extractPlaceholders(rendered);
            if (leftover.length > 0) {
              unresolved.push(`${loc}:${key}(count=${count}) left unresolved ${JSON.stringify(leftover)} in "${rendered}"`);
            }
            for (const name of paramNames) {
              if (name !== "count" && !rendered.includes(`VAL_${name.toUpperCase()}`)) {
                unresolved.push(`${loc}:${key}(count=${count}) dropped param "${name}" in "${rendered}"`);
              }
            }
          }
        } else if (paramNames.length > 0) {
          const params: Record<string, string | number> = {};
          for (const name of paramNames) params[name] = `VAL_${name.toUpperCase()}`;
          const rendered = t(key, params);
          if (!rendered || rendered === key) unresolved.push(`${loc}:${key} returned empty/raw key`);
          const leftover = extractPlaceholders(rendered);
          if (leftover.length > 0) {
            unresolved.push(`${loc}:${key} left unresolved ${JSON.stringify(leftover)} in "${rendered}"`);
          }
          for (const name of paramNames) {
            if (!rendered.includes(`VAL_${name.toUpperCase()}`)) {
              unresolved.push(`${loc}:${key} dropped param "${name}" in "${rendered}"`);
            }
          }
        } else {
          const rendered = t(key);
          if (!rendered || rendered === key) unresolved.push(`${loc}:${key} returned empty/raw key`);
        }
      }
      expect(unresolved).toEqual([]);
    },
  );

  it("rich() preserves literal HTML-like characters in interpolated params in Arabic RTL too", async () => {
    await setActiveLocale("ar");
    const dangerousPath = "/tmp/<b>inject</b>/<code>x</code>";
    const segments = rich("security.file", { path: dangerousPath });
    expect(segments.some((s) => s.tag === "b" && s.text === dangerousPath)).toBe(true);
    expect(segments.some((s) => s.tag === "code")).toBe(false);
  });

  it("home tagline and desktop dialog/accessibility labels are translated in every non-English locale", () => {
    const keys = ["home.tagline", "desktop.width", "desktop.height", "desktop.rdpProfileFilter"];
    for (const key of keys) {
      expect(typeof enDict[key], `en:${key}`).toBe("string");
      for (const loc of EXPECTED_LOCALES.filter((l) => l !== "en")) {
        const value = mergedLocaleDicts[loc][key];
        expect(typeof value, `${loc}:${key} value type`).toBe("string");
        expect(value, `${loc}:${key} must not copy English`).not.toBe(enDict[key]);
      }
    }
  });
});

// ============================================================================
// 2. TABBAR: ARIA, KEYBOARD-ONLY, PINNED TAB, IME & ARABIC RTL
// ============================================================================

describe("TabBar — A11y, Keyboard-Only, Pinned Indicator, IME & RTL Audit", () => {
  const scrollIntoView = vi.fn();

  beforeEach(async () => {
    localStorage.clear();
    Element.prototype.scrollIntoView = scrollIntoView;
    scrollIntoView.mockClear();
    mockApi();
    await setActiveLocale("en");
    Object.assign(app, { connections: {}, multiExec: false, sidebarOpen: true, renameId: null });
    app.tabs = [
      makeTab({ id: "t1", kind: "local", title: "alpha" }),
      makeTab({ id: "t2", kind: "ssh", title: "beta", connId: "c1" }),
      makeTab({ id: "t3", kind: "sftp", title: "gamma", connId: "c1" }),
    ];
    app.order = ["t1", "t2", "t3"];
    app.activeId = "t1";
    app.connections = { c1: { label: "beta", profileId: "p1", status: "connected" } };
  });

  afterEach(async () => {
    clearMocks();
    await setActiveLocale("en");
  });

  const tabGroup = (title: string) => screen.getByRole("group", { name: title });
  const tabButton = (title: string) => within(tabGroup(title)).getByRole("button", { name: new RegExp(`^${title}`) });

  it("exposes accessible group/aria-current semantics, toolbar ARIA states, and accessible names in en and ar", async () => {
    const { container, unmount } = render(TabBar);
    expectAccessibleNames(container);
    expect(tabButton("alpha").getAttribute("aria-current")).toBe("page");
    expect(tabButton("beta").hasAttribute("aria-current")).toBe(false);
    expect(screen.getByRole("button", { name: t("tabs.toggleSidebar") }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: t("tabs.multiExec") }).getAttribute("aria-pressed")).toBe("false");

    // OSC 9;4 progressbar ARIA attributes
    app.tabs[0].panes[0].progress = { state: 1, value: 65 };
    await tick();
    const bar = within(tabGroup("alpha")).getByRole("progressbar", { name: t("tabs.progress") });
    expect(bar.getAttribute("aria-valuemin")).toBe("0");
    expect(bar.getAttribute("aria-valuemax")).toBe("100");
    expect(bar.getAttribute("aria-valuenow")).toBe("65");
    unmount();

    await setActiveLocale("ar");
    const arRender = render(TabBar);
    expectAccessibleNames(arRender.container);
    expect(screen.getByRole("button", { name: t("tabs.newLocal") })).toBeTruthy();
    arRender.unmount();
  });

  it("supports keyboard-only navigation in LTR: ArrowRight, ArrowLeft wrap-around, Home, End, F2 rename, Shift+F10 menu", async () => {
    render(TabBar);
    const first = tabButton("alpha");
    first.focus();

    await fireEvent.keyDown(first, { key: "ArrowRight" });
    expect(app.activeId).toBe("t2");
    expect(document.activeElement).toBe(tabButton("beta"));

    await fireEvent.keyDown(tabButton("beta"), { key: "End" });
    expect(app.activeId).toBe("t3");
    expect(document.activeElement).toBe(tabButton("gamma"));

    // Wraps from last -> first
    await fireEvent.keyDown(tabButton("gamma"), { key: "ArrowRight" });
    expect(app.activeId).toBe("t1");
    expect(document.activeElement).toBe(tabButton("alpha"));

    // Wraps from first -> last
    await fireEvent.keyDown(tabButton("alpha"), { key: "ArrowLeft" });
    expect(app.activeId).toBe("t3");
    expect(document.activeElement).toBe(tabButton("gamma"));

    await fireEvent.keyDown(tabButton("gamma"), { key: "Home" });
    expect(app.activeId).toBe("t1");
    expect(document.activeElement).toBe(tabButton("alpha"));

    // F2 inline rename -> Escape restores focus to tab button
    await fireEvent.keyDown(tabButton("alpha"), { key: "F2" });
    await tick();
    const renameInput = screen.getByRole("textbox", { name: t("tabMenu.rename") });
    expect(document.activeElement).toBe(renameInput);
    await fireEvent.keyDown(renameInput, { key: "Escape" });
    await tick();
    expect(document.activeElement).toBe(tabButton("alpha"));

    // ContextMenu key opens menu; Escape closes and returns focus to opener
    await fireEvent.keyDown(tabButton("alpha"), { key: "ContextMenu" });
    await tick();
    const menu = screen.getByRole("menu");
    await fireEvent.keyDown(menu, { key: "Escape" });
    await tick();
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(tabButton("alpha"));
  });

  it("reverses ArrowLeft/ArrowRight navigation and wheel scrolling in Arabic RTL while keeping Home/End", async () => {
    await setActiveLocale("ar");
    expect(isRtl()).toBe(true);
    render(TabBar);

    const first = tabButton("alpha");
    first.focus();

    // In RTL, ArrowLeft advances to next tab (index 0 -> 1)
    await fireEvent.keyDown(first, { key: "ArrowLeft" });
    expect(app.activeId).toBe("t2");
    expect(document.activeElement).toBe(tabButton("beta"));

    // In RTL, ArrowRight goes back (index 1 -> 0)
    await fireEvent.keyDown(tabButton("beta"), { key: "ArrowRight" });
    expect(app.activeId).toBe("t1");
    expect(document.activeElement).toBe(tabButton("alpha"));

    // Home / End still jump to ends
    await fireEvent.keyDown(tabButton("alpha"), { key: "End" });
    expect(app.activeId).toBe("t3");
    expect(document.activeElement).toBe(tabButton("gamma"));

    await fireEvent.keyDown(tabButton("gamma"), { key: "Home" });
    expect(app.activeId).toBe("t1");
    expect(document.activeElement).toBe(tabButton("alpha"));

    // Vertical wheel scrolls negatively in RTL
    const strip = tabGroup("alpha").parentElement!;
    strip.scrollLeft = 100;
    await fireEvent.wheel(strip, { deltaY: 40 });
    expect(strip.scrollLeft).toBe(60);
  });

  it("announces pinned tabs via sr-only indicator in both English and Arabic RTL (keyboard-only pin/unpin)", async () => {
    render(TabBar);
    const beta = tabButton("beta");
    beta.focus();
    await fireEvent.keyDown(beta, { key: "F10", shiftKey: true });
    await tick();
    await fireEvent.click(screen.getByRole("menuitem", { name: t("tabMenu.pin") }));
    await tick();

    expect(app.tabs.find((x) => x.id === "t2")?.pinned).toBe(true);
    expect(tabButton("beta").querySelector(".sr-only")?.textContent).toContain(t("tabMenu.pinned"));

    // Switch to Arabic and confirm pinned sr-only text translates dynamically
    await setActiveLocale("ar");
    expect(tabButton("beta").querySelector(".sr-only")?.textContent).toContain(t("tabMenu.pinned"));

    // Unpin via keyboard menu in Arabic
    tabButton("beta").focus();
    await fireEvent.keyDown(tabButton("beta"), { key: "F10", shiftKey: true });
    await tick();
    await fireEvent.click(screen.getByRole("menuitem", { name: t("tabMenu.unpin") }));
    await tick();
    expect(app.tabs.find((x) => x.id === "t2")?.pinned).toBeFalsy();
    expect(tabButton("beta").textContent).not.toContain(t("tabMenu.pinned"));
  });

  // BUG REPRODUCER #1: TabBar.svelte lines 361-369 lack `if (e.isComposing) return;` on the rename <input>.
  // When a CJK/IME user presses Enter or Escape during composition, it prematurely commits/cancels the rename.
  it("inline rename input ignores Enter/Escape during IME composition (isComposing: true)", async () => {
    render(TabBar);
    const alpha = tabButton("alpha");
    alpha.focus();
    await fireEvent.keyDown(alpha, { key: "F2" });
    await tick();
    const input = screen.getByRole("textbox", { name: t("tabMenu.rename") });
    await fireEvent.input(input, { target: { value: "日本語" } });
    await fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    await tick();
    // Should still be editing while IME composition is active
    expect(screen.queryByRole("textbox", { name: t("tabMenu.rename") })).not.toBeNull();
  });

  // BUG REPRODUCER #2: TabBar.svelte lines 468-477 overflow "All tabs" button has aria-haspopup="menu"
  // but does not expose aria-expanded="false"/"true" as the menu opens.
  it("overflow All tabs button reflects menu open state with aria-expanded", async () => {
    const callbacks: (() => void)[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: () => void) {
          callbacks.push(cb);
        }
        observe() {}
        disconnect() {}
      },
    );
    try {
      render(TabBar);
      await flush();
      const strip = tabGroup("alpha").parentElement!;
      Object.defineProperty(strip, "scrollWidth", { configurable: true, value: 900 });
      Object.defineProperty(strip, "clientWidth", { configurable: true, value: 300 });
      callbacks.forEach((cb) => cb());
      await flush();

      const allTabsBtn = screen.getByRole("button", { name: t("tabs.allTabs") });
      expect(allTabsBtn.getAttribute("aria-haspopup")).toBe("menu");
      expect(allTabsBtn.getAttribute("aria-expanded")).toBe("false");
      await fireEvent.click(allTabsBtn);
      await tick();
      expect(allTabsBtn.getAttribute("aria-expanded")).toBe("true");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

// ============================================================================
// 3. CONTEXTMENU: ARIA, KEYBOARD-ONLY, IME & ARABIC RTL SUBMENUS
// ============================================================================

describe("ContextMenu — A11y, Keyboard-Only, IME & RTL Audit", () => {
  afterEach(async () => {
    await setActiveLocale("en");
  });

  function renderSubmenuFixture() {
    const onclose = vi.fn();
    const runFirst = vi.fn();
    const runSub = vi.fn();
    const items: MenuItem[] = [
      { label: "Disabled first", icon: "x", disabled: true, run: vi.fn() },
      { label: "Open", icon: "terminal", run: runFirst },
      { label: "Checked radio", icon: "check", checked: true, sep: true, run: vi.fn() },
      { label: "Toggle watch", icon: "activity", toggle: true, checked: false, run: vi.fn() },
      {
        label: "Submenu",
        icon: "palette",
        children: [
          { label: "Child A", icon: "dot", run: () => runSub("A") },
          { label: "Child B", icon: "dot", run: () => runSub("B") },
        ],
      },
    ];
    const r = render(ContextMenu, { x: 240, y: 80, items, onclose });
    return { ...r, onclose, runFirst, runSub };
  }

  it("enforces menu/menuitem/radio/checkbox/separator ARIA roles and keyboard navigation in LTR", async () => {
    const { onclose } = renderSubmenuFixture();
    await tick();

    const menu = screen.getByRole("menu");
    expect(menu.getAttribute("tabindex")).toBe("-1");
    expect(screen.getAllByRole("separator")).toHaveLength(1);
    expect(screen.getByRole("menuitemradio", { name: "Checked radio" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("menuitemcheckbox", { name: "Toggle watch" }).getAttribute("aria-checked")).toBe("false");
    expectAccessibleNames(document.body);

    // Skips leading disabled item and focuses first enabled item
    const openItem = screen.getByRole("menuitem", { name: "Open" });
    expect(document.activeElement).toBe(openItem);

    // ArrowDown -> radio -> checkbox -> Submenu -> wraps to Open
    await fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(screen.getByRole("menuitemradio", { name: "Checked radio" }));
    await fireEvent.keyDown(menu, { key: "End" });
    const subTrigger = screen.getByRole("menuitem", { name: "Submenu" });
    expect(document.activeElement).toBe(subTrigger);
    expect(subTrigger.getAttribute("aria-haspopup")).toBe("menu");
    expect(subTrigger.getAttribute("aria-expanded")).toBe("false");

    // ArrowRight opens submenu in LTR; ArrowLeft closes it and restores focus
    await fireEvent.keyDown(subTrigger, { key: "ArrowRight" });
    await tick();
    expect(subTrigger.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getAllByRole("menu")).toHaveLength(2);
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Child A" }));

    await fireEvent.keyDown(screen.getByRole("menuitem", { name: "Child A" }), { key: "ArrowLeft" });
    await tick();
    expect(screen.getAllByRole("menu")).toHaveLength(1);
    expect(document.activeElement).toBe(subTrigger);

    await fireEvent.keyDown(subTrigger, { key: "Escape" });
    expect(onclose).toHaveBeenCalledTimes(1);
  });

  it("ignores ALL navigation, activation, submenu, type-ahead, and Escape keys while IME isComposing is true", async () => {
    const run = vi.fn();
    const onclose = vi.fn();
    const items: MenuItem[] = [
      { label: "Alpha", icon: "edit", run },
      { label: "Beta", icon: "copy", children: [{ label: "Inner", icon: "dot", run }] },
      ...Array.from({ length: 15 }, (_, i): MenuItem => ({ label: `Item ${i}`, icon: "server", run })),
    ];
    render(ContextMenu, { x: 40, y: 40, items, onclose });
    await tick();

    // Long menu (>15 items): filter searchbox is focused
    const filter = screen.getByRole("searchbox", { name: t("sidebar.filterMenu") });
    expect(document.activeElement).toBe(filter);
    for (const key of ["Enter", "Escape", "ArrowDown", "ArrowUp", "Tab"]) {
      await fireEvent.keyDown(filter, { key, isComposing: true });
    }
    expect(document.activeElement).toBe(filter);
    expect(run).not.toHaveBeenCalled();
    expect(onclose).not.toHaveBeenCalled();

    // Move focus to submenu trigger and test isComposing on menuitem
    const beta = screen.getByRole("menuitem", { name: "Beta" });
    beta.focus();
    for (const key of ["ArrowDown", "ArrowUp", "ArrowRight", "ArrowLeft", "Home", "End", "Escape", "a"]) {
      await fireEvent.keyDown(beta, { key, isComposing: true });
    }
    await tick();
    expect(document.activeElement).toBe(beta);
    expect(screen.getAllByRole("menu")).toHaveLength(1);
    expect(onclose).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("reverses submenu open/close arrow keys (ArrowLeft opens, ArrowRight closes) and mirrors positioning in Arabic RTL", async () => {
    await setActiveLocale("ar");
    expect(isRtl()).toBe(true);

    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(300, 80, 160, 120));
    try {
      const { onclose, runSub } = renderSubmenuFixture();
      await tick();

      const rootMenu = screen.getByRole("menu");
      // Root menu opens to the left of x (240 - 160 = 80px)
      expect(rootMenu.style.left).toBe("80px");
      expectAccessibleNames(document.body);

      const subTrigger = screen.getByRole("menuitem", { name: "Submenu" });
      subTrigger.focus();

      // Chevron flips horizontally in RTL
      expect(subTrigger.querySelector(".rtl\\:-scale-x-100")).not.toBeNull();

      // In RTL, ArrowRight must NOT open the submenu
      await fireEvent.keyDown(subTrigger, { key: "ArrowRight" });
      await tick();
      expect(screen.getAllByRole("menu")).toHaveLength(1);
      expect(subTrigger.getAttribute("aria-expanded")).toBe("false");

      // In RTL, ArrowLeft opens the submenu and focuses its first child
      await fireEvent.keyDown(subTrigger, { key: "ArrowLeft" });
      await tick();
      expect(screen.getAllByRole("menu")).toHaveLength(2);
      expect(subTrigger.getAttribute("aria-expanded")).toBe("true");
      const childA = screen.getByRole("menuitem", { name: "Child A" });
      expect(document.activeElement).toBe(childA);

      // Inside submenu in RTL, ArrowLeft must NOT close it
      await fireEvent.keyDown(childA, { key: "ArrowLeft" });
      await tick();
      expect(screen.getAllByRole("menu")).toHaveLength(2);

      // ArrowDown still moves down inside submenu
      await fireEvent.keyDown(childA, { key: "ArrowDown" });
      const childB = screen.getByRole("menuitem", { name: "Child B" });
      expect(document.activeElement).toBe(childB);

      // In RTL, ArrowRight closes the nested submenu and returns focus to parent trigger
      await fireEvent.keyDown(childB, { key: "ArrowRight" });
      await tick();
      expect(screen.getAllByRole("menu")).toHaveLength(1);
      expect(subTrigger.getAttribute("aria-expanded")).toBe("false");
      expect(document.activeElement).toBe(subTrigger);
      expect(onclose).not.toHaveBeenCalled();

      // Reopen via ArrowLeft and activate Child B
      await fireEvent.keyDown(subTrigger, { key: "ArrowLeft" });
      await tick();
      await fireEvent.click(screen.getByRole("menuitem", { name: "Child B" }));
      expect(runSub).toHaveBeenCalledWith("B");
      expect(onclose).toHaveBeenCalledTimes(1);
    } finally {
      rectSpy.mockRestore();
    }
  });
});

// ============================================================================
// 4. LAYOUTPICKER: ACTIVE AUTO-FOCUS, ROVING TABINDEX, KEYBOARD & RTL
// ============================================================================

describe("LayoutPicker — Active Auto-Focus, Keyboard-Only & RTL Audit", () => {
  beforeEach(async () => {
    mockApi();
    await setActiveLocale("en");
    app.tabs = [];
    app.order = [];
    app.activeId = null;
  });

  afterEach(async () => {
    clearMocks();
    await setActiveLocale("en");
  });

  it("auto-focuses the active non-default layout (2×2) on open with roving tabindex and aria-pressed", async () => {
    openLocal(null);
    const tab = app.tabs[0];
    tab.layout = { cols: 2, rows: 2 };

    const { container } = render(LayoutPicker, { tab });
    const opener = screen.getByRole("button", { name: t("terminal.layout") });
    expect(opener.getAttribute("aria-haspopup")).toBe("dialog");
    expect(opener.getAttribute("aria-expanded")).toBe("false");

    // Open via keyboard ArrowDown
    opener.focus();
    await fireEvent.keyDown(opener, { key: "ArrowDown" });
    await tick();

    const dialog = screen.getByRole("dialog", { name: t("terminal.layout") });
    expect(opener.getAttribute("aria-expanded")).toBe("true");
    expect(opener.getAttribute("aria-controls")).toBe(dialog.id);
    expectAccessibleNames(container);

    const grid2x2 = screen.getByRole("button", { name: /2.*×.*2/i });
    expect(document.activeElement).toBe(grid2x2);
    expect(grid2x2.getAttribute("aria-pressed")).toBe("true");

    // Exactly one cell has tabindex=0 (roving tabindex)
    const cells = within(dialog).getAllByRole("button");
    expect(cells.filter((c) => c.tabIndex === 0)).toEqual([grid2x2]);
    expect(cells.filter((c) => c.tabIndex === -1)).toHaveLength(cells.length - 1);
    expect(cells.filter((c) => c.getAttribute("aria-pressed") === "true")).toEqual([grid2x2]);
  });

  it("supports full 5-column grid keyboard navigation, Escape stopPropagation, and focusout dismissal", async () => {
    openLocal(null);
    const tab = app.tabs[0];
    render(LayoutPicker, { tab });

    const opener = screen.getByRole("button", { name: t("terminal.layout") });
    opener.focus();
    await fireEvent.keyDown(opener, { key: "ArrowDown" });
    await tick();

    const dialog = screen.getByRole("dialog", { name: t("terminal.layout") });
    const cells = within(dialog).getAllByRole("button");
    expect(document.activeElement).toBe(cells[0]);

    // Move right, down a row (+5), left, End, Home
    await fireEvent.keyDown(cells[0], { key: "ArrowRight" });
    expect(document.activeElement).toBe(cells[1]);
    await fireEvent.keyDown(cells[1], { key: "ArrowDown" });
    expect(document.activeElement).toBe(cells[6]);
    await fireEvent.keyDown(cells[6], { key: "ArrowLeft" });
    expect(document.activeElement).toBe(cells[5]);
    await fireEvent.keyDown(cells[5], { key: "End" });
    expect(document.activeElement).toBe(cells[cells.length - 1]);
    await fireEvent.keyDown(cells[cells.length - 1], { key: "Home" });
    expect(document.activeElement).toBe(cells[0]);

    // Escape stops propagation, closes dialog, and restores focus to opener
    const outer = vi.fn();
    document.body.addEventListener("keydown", outer);
    await fireEvent.keyDown(cells[0], { key: "Escape" });
    document.body.removeEventListener("keydown", outer);
    await tick();

    expect(outer).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(opener);

    // Focus leaving wrapper closes popover
    await fireEvent.click(opener);
    await tick();
    const reopened = screen.getByRole("dialog");
    expect(reopened).toBeTruthy();
    await fireEvent.focusOut(reopened, { relatedTarget: document.body });
    await tick();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("mirrors ArrowLeft/ArrowRight grid movement and localizes labels in Arabic RTL", async () => {
    await setActiveLocale("ar");
    expect(isRtl()).toBe(true);
    openLocal(null);
    const tab = app.tabs[0];
    const { container } = render(LayoutPicker, { tab });

    const opener = screen.getByRole("button", { name: t("terminal.layout") });
    opener.focus();
    await fireEvent.keyDown(opener, { key: "ArrowDown" });
    await tick();

    const dialog = screen.getByRole("dialog", { name: t("terminal.layout") });
    expectAccessibleNames(container);
    const cells = within(dialog).getAllByRole("button");
    expect(document.activeElement).toBe(cells[0]);

    // In RTL, ArrowLeft advances forward (0 -> 1) and ArrowRight moves backward (1 -> 0)
    await fireEvent.keyDown(cells[0], { key: "ArrowLeft" });
    expect(document.activeElement).toBe(cells[1]);
    await fireEvent.keyDown(cells[1], { key: "ArrowRight" });
    expect(document.activeElement).toBe(cells[0]);

    // ArrowUp from row 1 returns focus to opener
    await fireEvent.keyDown(cells[0], { key: "ArrowUp" });
    expect(document.activeElement).toBe(opener);
  });
});

// ============================================================================
// 5. COMMANDPALETTE: COMBOBOX/LISTBOX ARIA, ARIA-LIVE BROADCAST, IME & RTL
// ============================================================================

describe("CommandPalette — ARIA, Live Broadcast Confirm, Keyboard, IME & RTL Audit", () => {
  beforeEach(async () => {
    clearMocks();
    Element.prototype.scrollIntoView = vi.fn();
    mockApi({
      ssh_connect: () => ({ status: "connected", connId: "c-1" }),
      term_write: () => null,
    });
    await setActiveLocale("en");
    app.tabs = [];
    app.order = [];
    app.activeId = null;
    app.profiles = [makeProfile("p1", "Prod Web", "192.0.2.10")];
    app.snippets = [{ id: "s1", name: "Restart nginx", command: "systemctl restart nginx", execute: true }];
    app.multiExec = false;
    workspaces.splice(0);
  });

  afterEach(async () => {
    clearMocks();
    await setActiveLocale("en");
  });

  it("satisfies combobox/listbox/option ARIA contract, keyboard navigation, and Escape focus restoration", async () => {
    const opener = document.createElement("button");
    document.body.appendChild(opener);
    opener.focus();

    const { container, getByRole, getAllByRole, queryByRole } = render(CommandPalette, { props: { open: true } });
    await flush();

    const dialog = container.querySelector("dialog") as HTMLDialogElement;
    expect(isModal(dialog)).toBe(true);
    expect(dialog.getAttribute("aria-label")).toBe(t("palette.title"));
    expectAccessibleNames(container);

    const combobox = getByRole("combobox");
    const listbox = getByRole("listbox", { name: t("palette.results") });
    expect(combobox.getAttribute("aria-controls")).toBe(listbox.id);
    expect(combobox.getAttribute("aria-autocomplete")).toBe("list");
    expect(combobox.getAttribute("aria-expanded")).toBe("true");
    expect(combobox.getAttribute("aria-activedescendant")).toBe("palette-item-0");

    const options = getAllByRole("option");
    expect(options[0].getAttribute("aria-selected")).toBe("true");
    expect(options[1].getAttribute("aria-selected")).toBe("false");

    // Keyboard wrap-around + Home/End sync aria-activedescendant & aria-selected
    await fireEvent.keyDown(combobox, { key: "ArrowUp" });
    expect(combobox.getAttribute("aria-activedescendant")).toBe(`palette-item-${options.length - 1}`);
    expect(options[options.length - 1].getAttribute("aria-selected")).toBe("true");

    await fireEvent.keyDown(combobox, { key: "Home" });
    expect(combobox.getAttribute("aria-activedescendant")).toBe("palette-item-0");

    await fireEvent.keyDown(combobox, { key: "End" });
    expect(combobox.getAttribute("aria-activedescendant")).toBe(`palette-item-${options.length - 1}`);

    // Empty state switches aria-expanded=false, removes aria-activedescendant, shows role=status
    await fireEvent.input(combobox, { target: { value: "zzzz-no-match-999" } });
    await flush();
    expect(queryByRole("option")).toBeNull();
    expect(combobox.getAttribute("aria-expanded")).toBe("false");
    expect(combobox.getAttribute("aria-activedescendant")).toBeNull();
    expect(getByRole("status").textContent?.trim()).toBe(t("palette.noResults"));

    // Escape stops propagation, closes dialog, restores focus to opener
    const outerEsc = vi.fn();
    document.body.addEventListener("keydown", outerEsc);
    await fireEvent.keyDown(combobox, { key: "Escape" });
    document.body.removeEventListener("keydown", outerEsc);
    await flush();

    expect(outerEsc).not.toHaveBeenCalled();
    expect(dialog.open).toBe(false);
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it("sets aria-live='polite' on multi-exec confirmable snippets and requires a second Enter to broadcast", async () => {
    const ipc = mockApi({ term_write: () => null });
    openLocal(null);
    app.tabs[0].panes[0].termId = "term-1";
    app.multiExec = true;

    const { getByRole } = render(CommandPalette, { props: { open: true } });
    await flush();

    const combobox = getByRole("combobox");
    await fireEvent.input(combobox, { target: { value: "Restart nginx" } });
    await flush();

    const option = getByRole("option", { selected: true });
    const liveEl = option.querySelector("[aria-live]");
    expect(liveEl?.getAttribute("aria-live")).toBe("polite");
    expect(liveEl?.textContent?.trim()).toBe("Restart nginx");

    // First Enter arms confirmation and announces via aria-live without writing to terminal
    await fireEvent.keyDown(combobox, { key: "Enter" });
    await tick();
    expect(ipc.called("term_write")).toBe(false);
    expect(liveEl?.textContent?.trim()).toBe(t("snippets.confirmBroadcast"));
    expect(combobox.getAttribute("aria-activedescendant")).toBe(option.id);
    expect(document.activeElement).toBe(combobox);

    // Second Enter confirms and writes the command
    await fireEvent.keyDown(combobox, { key: "Enter" });
    await flush();
    expect(ipc.argsOf("term_write")).toEqual([{ termId: "term-1", data: "systemctl restart nginx\r" }]);
  });

  it("ignores IME isComposing keys (Enter, Escape, arrows) and preserves BiDi directionality in Arabic RTL", async () => {
    await setActiveLocale("ar");
    const { container, getByRole } = render(CommandPalette, { props: { open: true } });
    await flush();

    expectAccessibleNames(container);
    const combobox = getByRole("combobox");
    expect(combobox.getAttribute("aria-label")).toBe(t("palette.placeholder"));

    // IME composing events must not move selection or execute commands
    const initialDescendant = combobox.getAttribute("aria-activedescendant");
    for (const key of ["ArrowDown", "ArrowUp", "Home", "End", "Enter"]) {
      await fireEvent.keyDown(combobox, { key, isComposing: true });
    }
    await flush();
    expect(combobox.getAttribute("aria-activedescendant")).toBe(initialDescendant);
    expect((container.querySelector("dialog") as HTMLDialogElement).open).toBe(true);

    // Profile host detail stays dir="ltr" even in Arabic RTL
    await fireEvent.input(combobox, { target: { value: "Prod Web" } });
    await flush();
    const detail = getByRole("option", { selected: true }).querySelector(".text-xs.text-muted");
    expect(detail?.getAttribute("dir")).toBe("ltr");
  });
});

// ============================================================================
// 6. STATUSBAR: LANDMARK, ACCESSIBLE INDICATORS, LIVE REGIONS & RTL
// ============================================================================

describe("StatusBar — Accessible Indicators, Roles, Drawer Toggles & RTL Audit", () => {
  beforeEach(async () => {
    clearMocks();
    mockApi();
    await setActiveLocale("en");
    settings.checkUpdates = false;
    settings.limitDownKBps = 0;
    settings.limitUpKBps = 0;
    settings.fontSize = 13;
    zoomFont(0);
    speedLimit.paused = false;
    transfers.splice(0);
    agentNotices.clear();
    drawer.open = null;
    Object.assign(app, {
      vault: "unlocked",
      connections: {},
      tabs: [],
      order: [],
      activeId: null,
      multiExec: false,
      settingsOpen: false,
    });
  });

  afterEach(async () => {
    clearMocks();
    transfers.splice(0);
    agentNotices.clear();
    drawer.open = null;
    settings.limitDownKBps = 0;
    settings.limitUpKBps = 0;
    speedLimit.paused = false;
    zoomFont(0);
    await setActiveLocale("en");
  });

  it("exposes contentinfo landmark and accessible roles/labels for every active status indicator", async () => {
    const p1 = makePane({
      termId: "term-1",
      joined: true,
      logging: true,
      agent: { app: "claude-code", state: "blocked", since: Date.now() - 10_000, source: "osc7501" },
    });
    const p2 = makePane({
      termId: "term-2",
      joined: true,
      agent: { app: "codex", state: "working", since: Date.now() - 5_000, source: "osc7501" },
    });
    const p3 = makePane({
      agent: { app: "claude-code", state: "error", since: Date.now() - 2_000, source: "osc7501" },
    });
    const p4 = makePane({
      agent: { app: "codex", state: "done", since: Date.now() - 1_000, source: "osc7501" },
    });

    app.tabs = [
      {
        ...makeTab({ id: "t1", kind: "sftp", title: "web-1", connId: "c1" }),
        req: { host: "192.0.2.10", port: 22, username: "deploy" } as Tab["req"],
        panes: [p1, p2, p3, p4],
        layout: { cols: 2, rows: 2 },
        focusedPane: p1.id,
        zoomed: p1.id,
      },
    ];
    app.order = ["t1"];
    app.activeId = "t1";
    app.connections = { c1: { label: "web-1", profileId: "p1", status: "connected" } };
    app.multiExec = true;
    settings.limitDownKBps = 100;
    zoomFont(1);
    transfers.push(
      makeTransfer({ status: "running", done: 500, total: 1000, rate: 100 }),
      makeTransfer({ status: "error", error: "boom" }),
    );
    agentNotices.set(1, { tabId: "t1", paneId: p4.id, app: "Codex", tab: "web-1", state: "done", at: Date.now() - 5000 });

    const { container } = render(StatusBar);
    await tick();

    // Landmark
    const footer = screen.getByRole("contentinfo");
    expect(footer).toBeTruthy();
    expectAccessibleNames(container);

    // Multi-exec live status region
    const statusRegion = screen.getByRole("status");
    expect(statusRegion.textContent).toContain("Multi-exec on");
    expect(within(statusRegion).getByRole("button", { name: t("status.multiExecOff") })).toBeTruthy();

    // Agent counters: descriptive aria-label + visual span aria-hidden="true"
    const waitingBtn = screen.getByRole("button", { name: `${t("status.agentsWaiting", { count: 1 })} · ${t("status.nextWaiting")}` });
    expect(waitingBtn.querySelector(":scope > [aria-hidden='true']")).not.toBeNull();
    const workingBtn = screen.getByRole("button", { name: `${t("status.agentsWorking", { count: 1 })} · ${t("status.agentList")}` });
    expect(workingBtn.getAttribute("aria-haspopup")).toBe("menu");
    expect(workingBtn.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByRole("button", { name: `${t("status.agentsError", { count: 1 })} · ${t("status.nextError")}` })).toBeTruthy();
    expect(screen.getByRole("button", { name: `${t("status.agentsDone", { count: 1 })} · ${t("status.nextDone")}` })).toBeTruthy();

    // Notices menu trigger
    const noticesBtn = screen.getByRole("button", { name: `${t("status.notices")} (1)` });
    expect(noticesBtn.getAttribute("aria-haspopup")).toBe("menu");
    expect(noticesBtn.getAttribute("aria-expanded")).toBe("false");

    // Transfer button: sr-only full summary + aria-hidden visual shorthand + drawer controls
    const xferBtn = screen.getByRole("button", { name: new RegExp(`^${t("status.transfers")}`) });
    expect(xferBtn.querySelector(".sr-only")?.textContent).toContain(t("status.transfers"));
    expect(xferBtn.querySelector("[aria-hidden='true']")).not.toBeNull();
    expect(xferBtn.getAttribute("aria-controls")).toBe("app-drawer");
    expect(xferBtn.getAttribute("aria-expanded")).toBe("false");

    // Speed limit toggle: aria-pressed flips cleanly
    const speedBtn = screen.getByRole("button", { name: t("status.speedLimit") });
    expect(speedBtn.getAttribute("aria-pressed")).toBe("true");
    await fireEvent.click(speedBtn);
    expect(speedBtn.getAttribute("aria-pressed")).toBe("false");

    // Drawer toggles & keyboard shortcut announcements
    for (const label of [t("status.snippets"), t("status.history"), t("status.clipboard")]) {
      const btn = screen.getByRole("button", { name: label });
      expect(btn.getAttribute("aria-controls")).toBe("app-drawer");
      expect(btn.getAttribute("aria-expanded")).toBe("false");
    }
    expect(screen.getByRole("button", { name: t("status.clipboard") }).getAttribute("aria-keyshortcuts")).toBeTruthy();
    expect(screen.getByRole("button", { name: t("status.lockVault") }).getAttribute("aria-keyshortcuts")).toBeTruthy();

    // Session target BiDi & zoom reset button
    expect(container.querySelector("[data-session-info] [dir='auto']")?.textContent).toContain("deploy@192.0.2.10:22");
    expect(screen.getByRole("button", { name: /Reset terminal zoom/ })).toBeTruthy();

    // Theme button accessible name matches current theme state
    expect(screen.getByRole("button", { name: t(ui.dark ? "status.switchLight" : "status.switchDark") })).toBeTruthy();
  });

  it("renders accessible Arabic RTL labels, restores focus when closing agent menu with Escape, and keeps CPU/RAM LTR", async () => {
    mockApi({
      local_stats: () => ({
        totalTicks: 100,
        terminals: [{ termId: "local-1", cpuTicks: 10, rss: 32 * 1024 ** 2, processes: 1 }],
      }),
    });
    await setActiveLocale("ar");
    expect(isRtl()).toBe(true);

    const p = makePane({
      termId: "local-1",
      agent: { app: "claude-code", state: "working", since: Date.now() - 30_000, source: "osc7501" },
    });
    app.tabs = [makeTab({ id: "t1", kind: "local", title: "bash", panes: [p], focusedPane: p.id })];
    app.order = ["t1"];
    app.activeId = "t1";
    app.multiExec = true;

    const { container } = render(StatusBar);
    await flush();

    expectAccessibleNames(container);
    expect(screen.getByRole("status")).toBeTruthy();

    // Local shell CPU/RAM indicator stays dir="ltr" with localized sr-only label in Arabic RTL
    const statsEl = screen.getByTitle(t("stats.localShells"));
    expect(statsEl.getAttribute("dir")).toBe("ltr");
    expect(statsEl.querySelector(".sr-only")?.textContent).toBe(t("stats.localShells"));

    // Open working-agents popup menu -> verify aria-expanded flips -> Escape returns focus to trigger
    const workingBtn = screen.getByRole("button", { name: `${t("status.agentsWorking", { count: 1 })} · ${t("status.agentList")}` });
    workingBtn.focus();
    await fireEvent.click(workingBtn);
    await tick();
    expect(workingBtn.getAttribute("aria-expanded")).toBe("true");
    const menu = screen.getByRole("menu");
    await fireEvent.keyDown(menu, { key: "Escape" });
    await tick();
    expect(screen.queryByRole("menu")).toBeNull();
    expect(workingBtn.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(workingBtn);
  });
});
