// Performance, lazy-chunk boundary, dist bundle budget, and high-churn soak regression gates.
import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { describe, expect, it, vi } from "vitest";
import type { FileEntry } from "./api";
import FileManager, { mirrorPlan } from "../components/FileManager.svelte";
import { flush, mockApi } from "../components/test-utils";
import { disposeApp, loadApp } from "./test-utils";

const LAZY_HEAVY_MODULES = [
  "FileManager.svelte",
  "DesktopTab.svelte",
  "ProfileDialog.svelte",
  "SettingsDialog.svelte",
  "BrokerApprovalDialog.svelte",
  "BrokerActivityModal.svelte",
  "TerminalLinkPicker.svelte",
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
    "../main.ts",
    "../App.svelte",
    "./**/*.ts",
    "./**/*.svelte",
    "../components/**/*.ts",
    "../components/**/*.svelte",
    "!./**/*.test.ts",
    "!./**/*.spec.ts",
    "!../**/*.test.ts",
    "!../**/*.spec.ts",
    // The heavy views/modals are lazy themselves; their internal imports are not part of the eager graph.
    "!../components/FileManager.svelte",
    "!../components/DesktopTab.svelte",
    "!../components/ProfileDialog.svelte",
    "!../components/SettingsDialog.svelte",
    "!../components/BrokerApprovalDialog.svelte",
    "!../components/BrokerActivityModal.svelte",
    "!../components/TerminalLinkPicker.svelte",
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
    // Matches static `import ... from ".../Mod.svelte"` (including multi-line import/export clauses),
    // side-effect `import "../Mod.svelte"`, and `export ... from "../Mod.svelte"`.
    const stmtRe = new RegExp(
      `(?:^|[;\\n])\\s*(import|export)\\s+(?!type\\b)([^;'"]*?\\bfrom\\s+)?["'](?:[^"'\\n]*/)?${escaped}["']`,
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

    const multiline = `
      import {
        default as FileManager,
      } from "./components/FileManager.svelte";
      export {
        default as Settings
      } from "./components/SettingsDialog.svelte";
    `;
    expect(findStaticHeavyImports(multiline, LAZY_HEAVY_MODULES)).toHaveLength(2);
  });

  it("eager startup graph never statically value-imports heavy lazy components", () => {
    const files = Object.keys(eagerSources);
    expect(files).toContain("../App.svelte");
    expect(files).toContain("../components/TerminalTab.svelte");
    expect(files).toContain("../components/Sidebar.svelte");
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
    expect(appSrc).toMatch(/import\(\s*["']\.\/components\/BrokerApprovalDialog\.svelte["']\s*\)/);
    expect(appSrc).toMatch(/import\(\s*["']\.\/components\/BrokerActivityModal\.svelte["']\s*\)/);
    const termPaneSrc = eagerSources["../components/TerminalPane.svelte"];
    expect(termPaneSrc).toMatch(/import\(\s*["']\.\/TerminalLinkPicker\.svelte["']\s*\)/);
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
  it("10,000-entry file list filter, multi-key sort, and dual-pane diff are not quadratic", async () => {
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

    localStorage.clear();
    mockApi({ fs_home: () => "/local", fs_list: () => local, sftp_home: () => "/remote", sftp_list: () => remote });
    render(FileManager, { connId: "c1", layout: "dual" });
    await flush();
    const pane = within(screen.getByRole("region", { name: "Local files" }));
    const shown = () =>
      pane
        .getAllByRole("row")
        .map((r) => r.querySelector("[data-name]")?.textContent)
        .flatMap((name) => local.find((e) => e.name === name) ?? []);
    const sortButton = (name: RegExp) => pane.getByRole("button", { name });
    const [bySize, byName] = [sortButton(/^Size/), sortButton(/^Name/)];
    const filter = pane.getByRole("textbox", { name: "Filter by file name" });
    const compare = screen.getByRole("button", { name: "Compare folders" });

    const start = performance.now();

    // 1. FilePane: sort the full list by name (collator) and by size (largest first, folders on top), then filter it
    await fireEvent.click(byName);
    await fireEvent.click(bySize);
    await fireEvent.click(bySize);
    expect(shown()[0].kind).toBe("dir");
    expect(shown().length).toBeLessThan(100); // only a window of rows is in the DOM
    await fireEvent.input(filter, { target: { value: "*.log" } });
    await vi.waitFor(() => expect(shown()[0].kind).toBe("file"), { timeout: 5_000 });
    const logs = shown();
    expect(logs.every((e) => e.name.endsWith(".log") && !e.name.startsWith("."))).toBe(true);
    expect(logs.map((e) => e.size)).toEqual(logs.map((e) => e.size).sort((a, b) => b - a));

    // 2. FileManager: compare both panes by size (480 visible local-only entries + 380 with another size)
    await fireEvent.input(filter, { target: { value: "" } });
    await fireEvent.click(compare);
    await fireEvent.click(screen.getByRole("button", { name: "Select differences" }));
    expect(pane.getByText(/860 selected/)).toBeTruthy();

    // 3. FileManager: sync preview of the same folders by date, with an exclude mask
    const list = (entries: FileEntry[]) => async (path: string) => (/^\/(local|remote)$/.test(path) ? entries : []);
    const plan = await mirrorPlan("/local", "/remote", true, "time", list(local), list(remote), () => false, ".*");
    const count = (action: string) => plan.filter((row) => row.action === action).length;
    expect([count("mkdir"), count("copy"), count("delete")]).toEqual([20, 1092, 500]);

    const elapsedMs = performance.now() - start;
    // About 0.5 s on a busy desktop; a quadratic lookup takes about 10 s
    expect(elapsedMs, `10k file list stress took ${elapsedMs.toFixed(1)} ms`).toBeLessThan(5_000);
  }, 30_000);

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
