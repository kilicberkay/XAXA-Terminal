// Limits checked on both sides: the backend enforces them, the frontend validates forms with the same values.
import { describe, expect, it } from "vitest";
import { TAG_MAX, TAGS_MAX } from "./api";
import { MIN_PASSWORD } from "./password";
import { NAME_MAX } from "./snippets";
import { HEAD_DEBOUNCE_MS } from "./projects.svelte";

const sources = import.meta.glob<string>(
  [
    "../../src-tauri/src/vault.rs",
    "../../src-tauri/src/profiles.rs",
    "../../src-tauri/src/keygen.rs",
    "../../src-tauri/src/telnet.rs",
    "./history.svelte.ts",
    "./versions.svelte.ts",
    "./clipboard.svelte.ts",
    "./settings.svelte.ts",
    "../../src-tauri/src/vault/versions.rs",
    "../../src-tauri/src/git.rs",
    "../components/ProfileDialog.svelte",
    "../components/KeygenPanel.svelte",
  ],
  { eager: true, query: "?raw", import: "default" },
);

const numbers = (file: string, re: RegExp): number[] => {
  const src = sources[file];
  expect(src, file).toBeTypeOf("string");
  const m = src.match(re);
  expect(m, `${file} ${re}`).not.toBeNull();
  return m!.slice(1).map((n) => Number(n.replace(/_/g, "")));
};
const number = (file: string, re: RegExp): number => numbers(file, re)[0];

const VAULT = "../../src-tauri/src/vault.rs";
const PROFILES = "../../src-tauri/src/profiles.rs";
const DIALOG = "../components/ProfileDialog.svelte";
/** `maxlength` of the field with this id (ProfileDialog unless another component is given) */
const maxlength = (id: string, file = DIALOG): number =>
  number(file, new RegExp(`id="${id}"[^>]*?maxlength="(\\d+)"`));

describe("Rust and TypeScript limits match", () => {
  it("minimum vault password length", () => {
    expect(number(VAULT, /const MIN_PASSWORD_CHARS: usize = ([\d_]+);/)).toBe(MIN_PASSWORD);
  });

  it("maximum snippet name length", () => {
    expect(number(VAULT, /chars\(&s\.name\) > ([\d_]+)/)).toBe(NAME_MAX);
  });

  it("history batch size and event byte limit", () => {
    expect(number("./history.svelte.ts", /const BATCH = ([\d_]+);/)).toBe(
      number(VAULT, /const HISTORY_MAX_BATCH: usize = ([\d_]+);/),
    );
    const [base, shift] = numbers(VAULT, /const HISTORY_MAX_EVENT_BYTES: usize = ([\d_]+) << ([\d_]+);/);
    expect(number("./history.svelte.ts", /const MAX_EVENT_BYTES = ([\d_]+);/)).toBeLessThan(base * 2 ** shift);
  });

  it("clipboard history batch size and entry size limit", () => {
    expect(number("./clipboard.svelte.ts", /const BATCH = ([\d_]+);/)).toBe(number(VAULT, /const CLIPBOARD_MAX_BATCH: usize = ([\d_]+);/));
    const [base, shift] = numbers(VAULT, /const CLIPBOARD_MAX_TEXT_BYTES: usize = ([\d_]+) << ([\d_]+);/);
    const [kib] = numbers("./clipboard.svelte.ts", /const MAX_TEXT_BYTES = ([\d_]+) \* 1024;/);
    expect(kib * 1024).toBe(base * 2 ** shift);
  });

  it("clipboard history target length and unpinned queue limit", () => {
    expect(number("./clipboard.svelte.ts", /const MAX_TARGET = ([\d_]+);/)).toBe(
      number(VAULT, /const CLIPBOARD_MAX_TARGET_CHARS: usize = ([\d_]+);/),
    );
    expect(number("./clipboard.svelte.ts", /const MAX_QUEUE = ([\d_]+);/)).toBe(
      number(VAULT, /const CLIPBOARD_MAX_UNPINNED: usize = ([\d_]+);/),
    );
  });

  it("settings JSON byte limit", () => {
    const [base, shift] = numbers("../../src-tauri/src/vault.rs", /const MAX_SETTINGS_BYTES: usize = ([\d_]+) << ([\d_]+);/);
    const [tsBase, tsShift] = numbers("./settings.svelte.ts", /const MAX_SETTINGS_BYTES = ([\d_]+) << ([\d_]+);/);
    expect(tsBase * 2 ** tsShift).toBe(base * 2 ** shift);
  });

  it("file version size limit per side", () => {
    const [base, shift] = numbers("../../src-tauri/src/vault/versions.rs", /const VERSIONS_MAX_SIDE_BYTES: usize = ([\d_]+) << ([\d_]+);/);
    const [mib] = numbers("./versions.svelte.ts", /const VERSION_MAX_BYTES = ([\d_]+) \* 1024 \* 1024;/);
    expect(mib * 1024 * 1024).toBe(base * 2 ** shift);
  });

  it("ahead/behind counts are cached for less than the wait between two lookups of a repository", () => {
    expect(number("../../src-tauri/src/git.rs", /const COUNT_TTL: Duration = Duration::from_millis\(([\d_]+)\);/)).toBeLessThan(HEAD_DEBOUNCE_MS);
  });

  it("profile form field lengths", () => {
    expect(maxlength("pf-name")).toBe(number(PROFILES, /\(1\.\.=([\d_]+)\)\.contains\(&len\(&p\.name\)\)/));
    expect(maxlength("pf-notes")).toBe(number(PROFILES, /len\(&p\.notes\) > ([\d_]+)/));
    expect(maxlength("pf-proxy-cmd")).toBe(number(PROFILES, /len\(cmd\) > ([\d_]+)/));
    expect(maxlength("pf-proxy-user")).toBe(number(PROFILES, /\|u\| len\(u\) > ([\d_]+)/));
    expect(maxlength("pf-aws-profile")).toBe(number(PROFILES, /name\.len\(\) > ([\d_]+)/));
    expect(maxlength("pf-ttype")).toBe(number("../../src-tauri/src/telnet.rs", /self\.ttype\.len\(\) > ([\d_]+)/));
    expect(maxlength("pf-env-user")).toBe(number("../../src-tauri/src/telnet.rs", /self\.user\.len\(\) > ([\d_]+)/));
    expect(maxlength("pf-keyname", "../components/KeygenPanel.svelte")).toBe(number("../../src-tauri/src/keygen.rs", /name\.len\(\) <= ([\d_]+)/));
    expect(number(DIALOG, /f\.startupCommand\.trim\(\)\.length > ([\d_]+)/)).toBe(
      number(PROFILES, /p\.startup_command\.as_deref\(\)\.is_some_and\(\|s\| len\(s\) > ([\d_]+)\)/),
    );
  });

  it("profile RDP resolution bounds", () => {
    expect(numbers(PROFILES, /p\.rdp_width\.is_some_and\(\|w\| !\(([\d_]+)\.\.=([\d_]+)\)\.contains\(&w\)\)/)).toEqual(
      numbers(DIALOG, /Number\.isInteger\(w\) && w >= ([\d_]+) && w <= ([\d_]+)/),
    );
    expect(numbers(PROFILES, /p\.rdp_height\.is_some_and\(\|h\| !\(([\d_]+)\.\.=([\d_]+)\)\.contains\(&h\)\)/)).toEqual(
      numbers(DIALOG, /Number\.isInteger\(h\) && h >= ([\d_]+) && h <= ([\d_]+)/),
    );
  });

  it("profile tag limits", () => {
    expect(TAG_MAX).toBe(number(PROFILES, /\.any\(\|t\| len\(t\) > ([\d_]+)/));
    expect(TAGS_MAX).toBe(number(PROFILES, /p\.tags\.len\(\) > ([\d_]+)/));
  });
});
