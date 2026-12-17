// Performance, lazy-chunk boundary, dist bundle budget, and high-churn soak regression gates.
import { describe, expect, it } from "vitest";
import type { FileEntry } from "./api";
import { excludeMatcher, extOf, nameMatcher } from "../components/fm/util";
import { disposeApp, loadApp } from "./test-utils";

const LAZY_HEAVY_MODULES = [
  "FileManager.svelte",
  "DesktopTab.svelte",
  "ProfileDialog.svelte",
  "SettingsDialog.svelte",
] as const;

const ENTRY_BUNDLE_BUDGET_BYTES = 650 * 1024; // 650 KiB raw ceiling (baseline ~446 KiB)

const REQUIRED_LAZY_CHUNKS: readonly [label: string, pattern: RegExp][] = [
  ["FileManager", /^FileManager-[^.]+\.js$/],
  ["DesktopTab", /^DesktopTab-[^.]+\.js$/],
  ["ProfileDialog", /^ProfileDialog-[^.]+\.js$/],
  ["SettingsDialog", /^SettingsDialog-[^.]+\.js$/],
  ["terminal-webgl", /^terminal-webgl-[^.]+\.js$/],
  ["xterm", /^xterm-[^.]+\.js$/],
];

const eagerSources = import.meta.glob<string>(
  [
    "../App.svelte",
    "../components/TerminalTab.svelte",
    "./**/*.ts",
    "./**/*.svelte",
    "!./**/*.test.ts",
    "!./**/*.spec.ts",
  ],
  { eager: true, query: "?raw", import: "default" },
);

const lazyWrapperSources = import.meta.glob<string>(["../components/LazyFileManager.svelte"], {
  eager: true,
  query: "?raw",
  import: "default",
});

function stripComments(source: string): string {
  return source
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:\\])\/\/[^\n]*/g, "$1");
}

/**
 * Returns any forbidden static value imports/re-exports of heavy lazy modules.
 * Allows `import type ...`, `export type ...`, dynamic `import(...)`, and distinct filenames like `LazyFileManager.svelte`.
 */
function findStaticHeavyImports(source: string, heavyModules: readonly string[]): string[] {
  const clean = stripComments(source);
  const violations: string[] = [];

  for (const mod of heavyModules) {
    const escaped = mod.replace(/\./g, "\\.");
    // Matches static `import ... from ".../Mod.svelte"`, `import ".../Mod.svelte"`, and `export ... from ".../Mod.svelte"`.
    const stmtRe = new RegExp(
      `(?:^|[;\\n])\\s*(import|export)\\s+(?!type\\b)([^;\\n]*?\\bfrom\\s+)?["'](?:[^"'\\n]*/)?${escaped}["']`,
      "g",
    );
    for (const match of clean.matchAll(stmtRe)) {
      violations.push(`${mod}: ${match[0].trim()}`);
    }
  }
  return violations;
}

interface NodeFs {
  existsSync(p: string): boolean;
  readdirSync(p: string): string[];
  statSync(p: string): { size: number };
}
interface NodePath {
  resolve(...segments: string[]): string;
  join(...segments: string[]): string;
}
interface NodeProcess {
  cwd(): string;
}

const nodeFs = (await import("node:fs" as string)) as NodeFs;
const nodePath = (await import("node:path" as string)) as NodePath;
const nodeProcess = (await import("node:process" as string)) as NodeProcess;
const distAssetsDir = nodePath.resolve(nodeProcess.cwd(), "dist", "assets");
const hasDistAssets = nodeFs.existsSync(distAssetsDir);

describe("Static lazy-loading boundary guard", () => {
  it("detector flags static value imports while allowing type-only, dynamic, and wrapper imports", () => {
    const sample = `
      import type FileManager from "./FileManager.svelte";
      import FileManagerWrapper from "./components/LazyFileManager.svelte";
      const load = () => import("./components/DesktopTab.svelte");
      // import ProfileDialog from "./components/ProfileDialog.svelte";
    `;
    expect(findStaticHeavyImports(sample, LAZY_HEAVY_MODULES)).toEqual([]);

    const bad = `
      import FileManager from "./components/FileManager.svelte";
      import "./components/SettingsDialog.svelte";
      export { default as Desktop } from "./components/DesktopTab.svelte";
    `;
    expect(findStaticHeavyImports(bad, LAZY_HEAVY_MODULES)).toHaveLength(3);
  });

  it("eager startup graph never statically value-imports heavy lazy components", () => {
    const files = Object.keys(eagerSources);
    expect(files).toContain("../App.svelte");
    expect(files).toContain("../components/TerminalTab.svelte");
    expect(files).toContain("./app.svelte.ts");

    const allViolations: string[] = [];
    for (const [file, source] of Object.entries(eagerSources)) {
      for (const hit of findStaticHeavyImports(source, LAZY_HEAVY_MODULES)) {
        allViolations.push(`${file} -> ${hit}`);
      }
    }
    expect(allViolations).toEqual([]);
  });

  it("App.svelte and LazyFileManager.svelte keep heavy modules behind dynamic import()", () => {
    const appSrc = eagerSources["../App.svelte"];
    const lazyFmSrc = lazyWrapperSources["../components/LazyFileManager.svelte"];
    expect(appSrc).toBeTypeOf("string");
    expect(lazyFmSrc).toBeTypeOf("string");

    expect(findStaticHeavyImports(lazyFmSrc, LAZY_HEAVY_MODULES)).toEqual([]);
    expect(lazyFmSrc).toMatch(/import\(\s*["']\.\/FileManager\.svelte["']\s*\)/);
    expect(appSrc).toMatch(/import\(\s*["']\.\/components\/DesktopTab\.svelte["']\s*\)/);
    expect(appSrc).toMatch(/import\(\s*["']\.\/components\/ProfileDialog\.svelte["']\s*\)/);
    expect(appSrc).toMatch(/import\(\s*["']\.\/components\/SettingsDialog\.svelte["']\s*\)/);
  });
});

describe("Built dist bundle budget gate", () => {
  it.skipIf(!hasDistAssets)("entry chunk stays within raw size ceiling and separate lazy chunks exist", () => {
    const assets = nodeFs.readdirSync(distAssetsDir);
    const indexJs = assets.find((f) => /^index-[^.]+\.js$/.test(f));
    expect(indexJs, "dist/assets/index-*.js must exist").toBeDefined();

    const indexSize = nodeFs.statSync(nodePath.join(distAssetsDir, indexJs!)).size;
    expect(
      indexSize,
      `${indexJs} (${(indexSize / 1024).toFixed(1)} KiB) exceeded ${ENTRY_BUNDLE_BUDGET_BYTES / 1024} KiB budget`,
    ).toBeLessThanOrEqual(ENTRY_BUNDLE_BUDGET_BYTES);

    for (const [label, pattern] of REQUIRED_LAZY_CHUNKS) {
      const chunk = assets.find((f) => pattern.test(f));
      expect(chunk, `separate lazy chunk for ${label} (${pattern}) must exist in dist/assets`).toBeDefined();
      const size = nodeFs.statSync(nodePath.join(distAssetsDir, chunk!)).size;
      expect(size, `lazy chunk ${chunk} should be non-empty`).toBeGreaterThan(0);
    }
  });
});

describe("High-churn performance & leak soak tests", () => {
  it("10,000-entry file list filter, multi-key sort, and dual-pane diff stay well under 500 ms", () => {
    const COUNT = 10_000;
    const exts = ["ts", "log", "json", "tar.gz", "rs", "txt", "svelte", "md"];
    const local: FileEntry[] = new Array(COUNT);
    const remote: FileEntry[] = new Array(COUNT);

    for (let i = 0; i < COUNT; i++) {
      const isDir = i % 20 === 0;
      const hidden = i % 25 === 0 ? "." : "";
      const ext = isDir ? "" : `.${exts[i % exts.length]}`;
      const name = `${hidden}${isDir ? "folder" : "artifact"}-${(COUNT - i).toString().padStart(5, "0")}${ext}`;
      const size = isDir ? 0 : ((i * 2654435761) >>> 0) % 50_000_000;
      const mtime = 1_700_000_000 + (i % 100_000);
      local[i] = {
        name,
        path: `/local/${name}`,
        kind: isDir ? "dir" : "file",
        size,
        mtime,
        perms: isDir ? 0o755 : 0o644,
        uid: 1000,
        gid: 1000,
      };
      // Offset 500 entries as remote-only, modify sizes/mtimes on another subset
      const remoteName = i < 500 ? `remote-only-${i}.log` : name;
      remote[i] = {
        name: remoteName,
        path: `/remote/${remoteName}`,
        kind: isDir && i >= 500 ? "dir" : "file",
        size: i % 10 === 0 ? size + 128 : size,
        mtime: i % 15 === 0 ? mtime + 60 : mtime,
        perms: isDir && i >= 500 ? 0o755 : 0o644,
        uid: 1000,
        gid: 1000,
      };
    }

    const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
    const start = performance.now();

    // 1. Substring + hidden filter + size sort (dirs-first, matching FilePane.svelte)
    const subMatch = nameMatcher("artifact-0");
    const bySize = local
      .filter((e) => !e.name.startsWith(".") && subMatch(e.name))
      .sort((a, b) => {
        const da = a.kind === "dir" ? 0 : 1;
        const db = b.kind === "dir" ? 0 : 1;
        return da - db || a.size - b.size || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
      });

    // 2. Glob filter + exclude mask + extension/collator sort on filtered subset
    const globMatch = nameMatcher("*.log");
    const excluded = excludeMatcher(".* *.tmp");
    const logs = local
      .filter((e) => !excluded(e.name) && globMatch(e.name))
      .sort((a, b) => {
        const da = a.kind === "dir" ? 0 : 1;
        const db = b.kind === "dir" ? 0 : 1;
        return da - db || collator.compare(extOf(a), extOf(b)) || collator.compare(a.name, b.name);
      });

    // 3. Full 10,000-entry mtime sort (dirs-first)
    const byMtime = local.slice().sort((a, b) => {
      const da = a.kind === "dir" ? 0 : 1;
      const db = b.kind === "dir" ? 0 : 1;
      return da - db || (b.mtime ?? 0) - (a.mtime ?? 0);
    });

    // 4. Dual-pane directory comparison (O(N) Map diff matching FileManager.svelte)
    const remoteMap = new Map<string, FileEntry>();
    for (const r of remote) remoteMap.set(r.name, r);
    const diff = new Map<string, "only" | "different" | "newer" | "older">();
    for (const l of local) {
      const other = remoteMap.get(l.name);
      if (!other) {
        diff.set(l.name, "only");
      } else if (l.kind !== "dir" && other.kind !== "dir") {
        if (l.size !== other.size) diff.set(l.name, "different");
        else if ((l.mtime ?? 0) > (other.mtime ?? 0) + 2) diff.set(l.name, "newer");
        else if ((other.mtime ?? 0) > (l.mtime ?? 0) + 2) diff.set(l.name, "older");
      }
    }

    const elapsedMs = performance.now() - start;

    expect(bySize.length).toBeGreaterThan(5_000);
    expect(logs.length).toBeGreaterThan(1_000);
    expect(logs.every((e) => extOf(e) === "log" && !e.name.startsWith("."))).toBe(true);
    expect(byMtime[0].kind).toBe("dir");
    expect(byMtime[byMtime.length - 1].kind).toBe("file");
    expect(diff.size).toBeGreaterThan(1_000);
    expect(elapsedMs, `10k file list stress took ${elapsedMs.toFixed(1)} ms`).toBeLessThan(500);
  });

  it("500 rapid tab create/activate/pin/close cycles leave zero leaked state entries and bounded closed history", async () => {
    localStorage.clear();
    const ctx = await loadApp();
    // Import notify after loadApp()'s vi.resetModules() so it shares app.svelte.ts's module instance
    const { toggleWatch, watching } = await import("./notify");
    const createdIds: string[] = [];

    try {
      const CYCLES = 500;
      const WINDOW = 5;
      const start = performance.now();

      for (let i = 0; i < CYCLES; i++) {
        ctx.openLocal(null);
        const tab = ctx.activeTab();
        expect(tab).toBeDefined();
        const id = tab!.id;
        createdIds.push(id);

        if (i % 3 === 0) ctx.toggleTabPin(id);
        if (i % 4 === 0) toggleWatch(id, "activity");
        if (ctx.app.tabs.length > 1) ctx.cycleTab(1);
        if (i % 6 === 0 && tab!.pinned) ctx.toggleTabPin(id);

        if (ctx.app.tabs.length >= WINDOW) {
          const oldest = ctx.app.order[0];
          ctx.closeTab(oldest);
        }
      }

      // Drain remaining tabs
      while (ctx.app.tabs.length > 0) {
        ctx.closeTab(ctx.app.tabs[0].id);
      }

      const elapsedMs = performance.now() - start;

      // Zero leaked tabs, order entries, connections, or auxiliary map/set entries
      expect(ctx.app.tabs).toHaveLength(0);
      expect(ctx.app.order).toHaveLength(0);
      expect(ctx.app.activeId).toBeNull();
      expect(ctx.activeTab()).toBeUndefined();
      expect(Object.keys(ctx.app.connections)).toHaveLength(0);
      expect(ctx.paneActions.size).toBe(0);
      expect(ctx.leavingTabs.size).toBe(0);
      expect(ctx.movedTerms.size).toBe(0);

      // Closed tab history must stay strictly bounded (MAX_CLOSED = 10)
      expect(ctx.closedTabCount()).toBe(10);

      // Notification watch entries for all 500 closed tabs must have been cleaned up
      for (const id of createdIds) {
        expect(watching(id, "activity")).toBe(false);
      }

      // Reopen still functions cleanly after 500 churn cycles
      ctx.reopenClosedTab();
      expect(ctx.app.tabs).toHaveLength(1);
      expect(ctx.closedTabCount()).toBe(9);
      ctx.closeTab(ctx.app.tabs[0].id, false);
      expect(ctx.app.tabs).toHaveLength(0);
      expect(ctx.app.activeId).toBeNull();

      expect(elapsedMs, `500 tab churn cycles took ${elapsedMs.toFixed(1)} ms`).toBeLessThan(2_000);
    } finally {
      await disposeApp(ctx);
      localStorage.clear();
    }
  });
});
