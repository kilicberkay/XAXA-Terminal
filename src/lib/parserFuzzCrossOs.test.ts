// Deterministic parser fuzzing, ReDoS protection, and Cross-OS path/shell parity tests.
// Covers: rdpFile, agentStatus, expect, fold, keywordHighlight (+ regexWorker), vncKeys,
// rdpScancodes, shell, protocols, fileEdits (and fm/util EOL/path helpers).
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { clearMocks } from "@tauri-apps/api/mocks";
import type { ExpectRule, FileVersionInput, Profile, Protocol } from "./api";
import {
  agentName,
  applyReport,
  countAgents,
  idleRecords,
  MSG_MAX,
  parseProgramStatus,
  recordsAgent,
  rollUp,
  STATE_PRIORITY,
  tabAgentState,
  type AgentState,
  type StatusRecords,
  type StatusReport,
} from "./agentStatus";
import { ExpectRunner, unescapeSend } from "./expect";
import { fileTarget, writesInPlace } from "./fileEdits";
import { fold } from "./fold";
import {
  cleanRules,
  compileRules,
  contrast,
  HIGHLIGHT_COLORS,
  matchText,
  MAX_PATTERN_LEN,
  MAX_RULES,
  MAX_SCAN_CHARS,
  paletteColors,
  patternError,
  regexMatches,
  regexTooSlow,
  resolveMatches,
  ruleWords,
  type HighlightColor,
  type HighlightRule,
} from "./keywordHighlight";
import {
  bracketHost,
  formatProfileTarget,
  getProtocolMeta,
  parseQuickConnectUri,
  PROTOCOL_META,
} from "./protocols";
import { parseRdpFile, serializeRdpFile, type SerializeRdpFileOptions } from "./rdpFile";
import { codeToRdpScancode, guessRdpKeyboardLayout, isLocalShortcut } from "./rdpScancodes";
import {
  cdLine,
  extractRemotePath,
  isLocalHost,
  isPlainWsl,
  localCwd,
  osc7Host,
  parseOsc7,
  parseOsc99,
  parseOscProgress,
  unsafeForTerminal,
  windowsCwd,
} from "./shell";
import {
  decodeVncFrame,
  domButtonsToVncMask,
  keyEventToKeysym,
  mapCanvasPoint,
  mapSlicePoint,
  rdpWheelEvents,
  WheelAccumulator,
  yuvPlanesToRgba,
} from "./vncKeys";
import {
  baseName as fmBaseName,
  detectEol,
  eolKind,
  isSafeName,
  isWinPath,
  joinPath,
  parentPath,
  relativeParts,
  restoreEol,
  toLf,
} from "../components/fm/util";
import { disposeApp, loadApp, settle, TEST_REGEX_TIMEOUT_MS, useNodeRegexWorker } from "./test-utils";

// ---- Deterministic PRNG & adversarial corpus ----

interface Prng {
  u32(): number;
  int(min: number, max: number): number;
  bool(): boolean;
  pick<T>(arr: readonly T[]): T;
  str(maxLen: number, alphabet: readonly string[]): string;
  bytes(len: number): Uint8Array;
}

function makePrng(seed: number): Prng {
  let s = seed >>> 0;
  const u32 = (): number => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };
  const int = (min: number, max: number): number => min + (u32() % (max - min + 1));
  const bool = (): boolean => (u32() & 1) === 1;
  const pick = <T>(arr: readonly T[]): T => arr[u32() % arr.length];
  const str = (maxLen: number, alphabet: readonly string[]): string => {
    const n = int(0, maxLen);
    let out = "";
    for (let i = 0; i < n; i++) out += alphabet[u32() % alphabet.length];
    return out;
  };
  const bytes = (len: number): Uint8Array => {
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) out[i] = u32() & 0xff;
    return out;
  };
  return { u32, int, bool, pick, str, bytes };
}

const ADVERSARIAL_TOKENS: readonly string[] = [
  "a",
  "Z",
  "0",
  "9",
  ":",
  ";",
  "=",
  "/",
  "\\",
  ".",
  "..",
  "-",
  "_",
  "+",
  "%",
  "?",
  "[",
  "]",
  "(",
  ")",
  "{",
  "}",
  "*",
  "$",
  "`",
  "|",
  "&",
  '"',
  "'",
  "!",
  " ",
  "\t",
  "\r",
  "\n",
  "\0",
  "\x07",
  "\x1b",
  "\x1f",
  "\x7f",
  "\x80",
  "\x9f",
  "\uFEFF",
  "\uFFFE",
  "\u200B",
  "\u202E",
  "\u2028",
  "\u2029",
  "\uD800", // lone high surrogate
  "\uDFFF", // lone low surrogate
  "\uDC00\uD800", // reversed surrogate pair
  "🙂",
  "caf\u00e9", // NFC
  "cafe\u0301", // NFD
  "İ",
  "ı",
  "ß",
  "中",
];

const PROTO_KEYS = ["__proto__", "constructor", "toString", "valueOf", "hasOwnProperty"] as const;

/** Parses a POSIX single-quoted `cd -- '<arg>'\r` line back into the decoded argument. */
function decodePosixCdArg(line: string): string {
  expect(line.startsWith(" cd -- ")).toBe(true);
  expect(line.endsWith("\r")).toBe(true);
  const body = line.slice(" cd -- ".length, -1);
  let out = "";
  let i = 0;
  let inSingle = false;
  while (i < body.length) {
    const ch = body[i];
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
        i++;
      } else {
        out += ch;
        i++;
      }
    } else if (ch === "'") {
      inSingle = true;
      i++;
    } else if (ch === "\\" && i + 1 < body.length && body[i + 1] === "'") {
      out += "'";
      i += 2;
    } else {
      throw new Error(`Unquoted shell character ${JSON.stringify(ch)} at ${i} in ${JSON.stringify(line)}`);
    }
  }
  expect(inSingle).toBe(false);
  return out;
}

// ============================================================================
// 1. PARSER FUZZING & NO-CRASH INVARIANTS
// ============================================================================

describe("1. Parser fuzzing & no-crash invariants", () => {
  describe("rdpFile.ts (parseRdpFile / serializeRdpFile)", () => {
    const RDP_KEYS = [
      "full address",
      "server port",
      "username",
      "domain",
      "desktopwidth",
      "desktopheight",
      "desktopscalefactor",
      "redirectclipboard",
      "use multimon",
      "session bpp",
      "connection type",
      "enablecredsspsupport",
      "gatewayhostname",
      "gatewayusagemethod",
      "redirectprinters",
      "redirectsmartcards",
      "administrative session",
      "alternate shell",
      "loadbalanceinfo",
      "unknown key",
    ];

    it("fuzzes 500 seeded random/adversarial/BOM/NUL/surrogate/huge inputs without throwing and preserves output invariants", () => {
      const rng = makePrng(0x72647031);
      const validQualities = new Set(["lan", "balanced", "low"]);

      for (let i = 0; i < 500; i++) {
        let raw: string;
        if (i < 250) {
          const lineCount = rng.int(0, 18);
          const lines: string[] = [];
          for (let l = 0; l < lineCount; l++) {
            const key = rng.bool() ? rng.pick(RDP_KEYS) : rng.str(12, ADVERSARIAL_TOKENS);
            const typ = rng.pick(["s", "i", "b", "", rng.str(3, ADVERSARIAL_TOKENS)]);
            const val = rng.str(24, ADVERSARIAL_TOKENS);
            lines.push(`${key}:${typ}:${val}`);
          }
          const bom = rng.pick(["", "\uFEFF", "\uFFFE"]);
          const sep = rng.pick(["\r\n", "\n", "\r"]);
          raw = bom + lines.join(sep);
        } else {
          raw = rng.str(160, ADVERSARIAL_TOKENS);
        }

        const res = parseRdpFile(raw);
        if (res === null) continue;

        expect(typeof res.host).toBe("string");
        expect(res.host.length).toBeGreaterThan(0);
        expect(Number.isInteger(res.port)).toBe(true);
        expect(res.port).toBeGreaterThanOrEqual(1);
        expect(res.port).toBeLessThanOrEqual(65535);
        if (res.width !== undefined) {
          expect(Number.isSafeInteger(res.width)).toBe(true);
          expect(res.width).toBeGreaterThan(0);
        }
        if (res.height !== undefined) {
          expect(Number.isSafeInteger(res.height)).toBe(true);
          expect(res.height).toBeGreaterThan(0);
        }
        if (res.scaleFactor !== undefined) {
          expect(res.scaleFactor).toBeGreaterThanOrEqual(100);
          expect(res.scaleFactor).toBeLessThanOrEqual(500);
        }
        if (res.quality !== undefined) expect(validQualities.has(res.quality)).toBe(true);
        if (res.security !== undefined) expect(res.security).toBe("tls");
        for (const flag of [res.clipboard, res.multiMonitor, res.printers, res.smartcards, res.adminSession]) {
          if (flag !== undefined) expect(typeof flag).toBe("boolean");
        }
      }
    });

    it("handles huge 128KB malformed .rdp payloads and hex/boundary ports cleanly", () => {
      const huge = "garbage:s:" + "x".repeat(400) + "\r\n";
      const payload = "\uFEFF" + huge.repeat(300) + "full address:s:[::1]:3390\r\nserver port:i:0x0d3d\r\n";
      const parsed = parseRdpFile(payload);
      expect(parsed).toEqual({ host: "::1", port: 3390 });

      expect(parseRdpFile("full address:s:h\r\nserver port:i:0x0\r\n")).toEqual({ host: "h", port: 3389 });
      expect(parseRdpFile("full address:s:h\r\nserver port:i:0x10000\r\n")).toEqual({ host: "h", port: 3389 });
      expect(parseRdpFile("full address:s:[]\r\n")).toBeNull();
      expect(parseRdpFile("full address:s:[   ]:3389\r\n")).toBeNull();
      expect(parseRdpFile("full address:s::3389\r\n")).toBeNull();
      expect(parseRdpFile("full address:s:host\0name\r\n")).not.toBeNull();
    });

    it("round-trips 200 seeded valid SerializeRdpFileOptions through serializeRdpFile -> parseRdpFile", () => {
      const rng = makePrng(0x72647032);
      const hosts = ["rdp.example.com", "10.0.0.5", "::1", "fe80::1", "win-box.corp.local"];
      const qualities = ["lan", "balanced", "low", undefined] as const;

      for (let i = 0; i < 200; i++) {
        const opts: SerializeRdpFileOptions = {
          host: rng.pick(hosts),
          port: rng.bool() ? rng.int(1, 65535) : 3389,
          username: rng.bool() ? `user${rng.int(1, 999)}` : undefined,
          domain: rng.bool() ? `CORP${rng.int(1, 9)}` : undefined,
          width: rng.bool() ? rng.int(640, 7680) : undefined,
          height: rng.bool() ? rng.int(480, 4320) : undefined,
          scaleFactor: rng.bool() ? rng.pick([100, 125, 150, 200, 500]) : undefined,
          quality: rng.pick(qualities),
          clipboard: rng.bool() ? rng.bool() : undefined,
          multiMonitor: rng.bool() ? rng.bool() : undefined,
          security: rng.bool() ? "tls" : undefined,
          gateway: rng.bool() ? "gw.example.com" : undefined,
          printers: rng.bool() ? rng.bool() : undefined,
          smartcards: rng.bool() ? rng.bool() : undefined,
          adminSession: rng.bool() ? true : undefined,
          startProgram: rng.bool() ? "C:\\Windows\\notepad.exe" : undefined,
          loadBalanceInfo: rng.bool() ? "tsv://MS Terminal Services Plugin.1.Pool" : undefined,
        };
        const text = serializeRdpFile(opts);
        expect(text.endsWith("\r\n")).toBe(true);
        const reparsed = parseRdpFile(text);
        expect(reparsed).not.toBeNull();
        expect(reparsed!.host).toBe(opts.host);
        expect(reparsed!.port).toBe(opts.port);
        expect(reparsed!.username).toBe(opts.username);
        expect(reparsed!.domain).toBe(opts.domain);
        expect(reparsed!.width).toBe(opts.width);
        expect(reparsed!.height).toBe(opts.height);
        expect(reparsed!.scaleFactor).toBe(opts.scaleFactor);
        expect(reparsed!.quality).toBe(opts.quality);
        expect(reparsed!.clipboard).toBe(opts.clipboard);
        expect(reparsed!.multiMonitor).toBe(opts.multiMonitor);
        expect(reparsed!.security).toBe(opts.security);
        expect(reparsed!.gateway).toBe(opts.gateway);
        expect(reparsed!.printers).toBe(opts.printers);
        expect(reparsed!.smartcards).toBe(opts.smartcards);
        expect(reparsed!.adminSession).toBe(opts.adminSession);
        expect(reparsed!.startProgram).toBe(opts.startProgram);
        expect(reparsed!.loadBalanceInfo).toBe(opts.loadBalanceInfo);
      }

      // Non-finite / out-of-range numeric options are safely omitted
      const out = serializeRdpFile({
        host: "srv",
        width: Number.NaN,
        height: Number.POSITIVE_INFINITY,
        scaleFactor: 999,
      });
      expect(out).not.toContain("desktopwidth");
      expect(out).not.toContain("desktopheight");
      expect(out).not.toContain("desktopscalefactor");
    });
  });

  describe("agentStatus.ts (OSC 7501 & roll-up) + shell.ts (OSC 7 / 9;9 / 9;4)", () => {
    const VALID_STATES = new Set(["idle", "working", "blocked", "done", "error", "clear"]);
    const VALID_KINDS = new Set(["permission", "question", "auth"]);
    const B64_ALPHA = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=-_"];

    function toBase64Url(text: string): string {
      const bytes = new TextEncoder().encode(text);
      let bin = "";
      for (const b of bytes) bin += String.fromCharCode(b);
      return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
    }

    it("fuzzes 600 seeded random/adversarial/base64/oversized OSC 7501 payloads with strict output bounds", () => {
      const rng = makePrng(0x37353031);
      const states = ["idle", "working", "blocked", "done", "error", "clear", "bogus", ""];
      const kinds = ["permission", "question", "auth", "unknown", ""];

      for (let i = 0; i < 600; i++) {
        let data: string;
        if (i % 3 === 0) {
          // Structured semi-valid OSC 7501 with adversarial msg/title/id/app
          const parts: string[] = [`state=${rng.pick(states)}`];
          if (rng.bool()) parts.push(`id=${rng.str(40, [..."abc01/_.-", "\0", "\n", "/"])}`);
          if (rng.bool()) parts.push(`app=${rng.pick(["claude-code", "codex", ...PROTO_KEYS, rng.str(40, ADVERSARIAL_TOKENS)])}`);
          if (rng.bool()) parts.push(`kind=${rng.pick(kinds)}`);
          if (rng.bool()) {
            const rawMsg = rng.str(180, ADVERSARIAL_TOKENS);
            parts.push(`msg=${rng.bool() ? toBase64Url(rawMsg) : rng.str(80, B64_ALPHA)}`);
          }
          if (rng.bool()) {
            const rawTitle = rng.str(160, ADVERSARIAL_TOKENS);
            parts.push(`title=${rng.bool() ? toBase64Url(rawTitle) : rng.str(60, B64_ALPHA)}`);
          }
          data = parts.join(":");
        } else if (i % 3 === 1) {
          data = rng.str(200, ADVERSARIAL_TOKENS);
        } else {
          data = `state=working:msg=${rng.str(300, B64_ALPHA)}:title=${rng.str(100, B64_ALPHA)}`;
        }

        const res = parseProgramStatus(data);
        if (res === null || res === "query") continue;

        expect(VALID_STATES.has(res.state)).toBe(true);
        expect(res.id.length).toBeLessThanOrEqual(128);
        if (res.app !== null) expect(res.app.length).toBeLessThanOrEqual(32);
        if (res.kind !== undefined) {
          expect(res.state).toBe("blocked");
          expect(VALID_KINDS.has(res.kind)).toBe(true);
        }
        for (const shown of [res.msg, res.title]) {
          if (shown === undefined) continue;
          expect(Array.from(shown).length).toBeLessThanOrEqual(MSG_MAX);
          expect(/[\u0000-\u001f\u007f-\u009f]/.test(shown)).toBe(false);
          expect(/\p{Cf}/u.test(shown)).toBe(false);
          expect(/[\p{Zl}\p{Zp}]/u.test(shown)).toBe(false);
        }
      }

      // Hard > 4096 length cap
      expect(parseProgramStatus(`state=working:msg=${"A".repeat(4090)}`)).toBeNull();
      // Control characters inside decoded base64 are rejected
      expect(parseProgramStatus(`state=working:msg=${toBase64Url("hello\x00world")}`)).toBeNull();
      expect(parseProgramStatus(`state=working:msg=${toBase64Url("line1\nline2")}`)).toBeNull();
      expect(parseProgramStatus(`state=working:msg=${toBase64Url("esc\x1b[31m")}`)).toBeNull();
      // Bidi overrides & zero-width chars are stripped; line/paragraph separators become spaces
      const sanitized = parseProgramStatus(`state=working:msg=${toBase64Url("\u202Eabc\u200B\u2028def\u2029ghi")}`);
      expect(sanitized).toMatchObject({ state: "working", msg: "abc def ghi" });
      // Oversized UTF-8 message is truncated to MSG_MAX code points ending with ellipsis
      const longEmoji = parseProgramStatus(`state=working:msg=${toBase64Url("🙂".repeat(200))}`);
      expect(longEmoji).not.toBeNull();
      expect(longEmoji !== "query" && longEmoji!.msg && Array.from(longEmoji!.msg).length).toBe(MSG_MAX);
      expect(longEmoji !== "query" && longEmoji!.msg?.endsWith("…")).toBe(true);
    });

    it("fuzzes 400 stateful applyReport / idleRecords / recordsAgent transitions; bounds records <= 64 and preserves root", () => {
      const rng = makePrng(0x7501cafe);
      const records: StatusRecords = new Map();
      const ids = ["", "a", "a/b", "a/b/c", ...Array.from({ length: 90 }, (_, k) => `worker-${k}`)];
      const states: StatusReport["state"][] = ["idle", "working", "blocked", "done", "error", "clear"];

      // Always seed root first and re-seed after root clear to verify root is never evicted by child overflow
      applyReport(records, { id: "", state: "done", app: "claude-code" }, 1000);

      for (let step = 0; step < 400; step++) {
        const op = rng.int(0, 9);
        const now = 1000 + step * 10;
        if (op < 7) {
          const id = rng.pick(ids);
          const state = rng.pick(states);
          const app = rng.bool() ? rng.pick(["claude-code", "codex", "custom", null]) : null;
          applyReport(records, { id, state, app, ...(state === "blocked" ? { kind: "permission" } : {}) }, now);
        } else if (op < 9) {
          idleRecords(records, ["working", "done", "error"], rng.bool(), now);
        } else {
          // Ensure root survives child flood (> 64 children)
          applyReport(records, { id: "", state: "working", app: "codex" }, now);
          for (let c = 0; c < 70; c++) {
            applyReport(records, { id: `flood-${step}-${c}`, state: "working", app: null }, now + c);
          }
          expect(records.has("")).toBe(true);
        }

        expect(records.size).toBeLessThanOrEqual(64);
        const agent = recordsAgent(records, now);
        if (agent !== null) {
          expect(STATE_PRIORITY).toContain(agent.state);
          expect(agent.source).toBe("osc7501");
          expect(typeof agent.since).toBe("number");
        }
      }

      // Prototype-chain app names do not leak Object.prototype properties
      for (const key of PROTO_KEYS) {
        expect(agentName(key)).toBe(key);
      }

      // Roll-up & countAgents fuzz
      const statesOnly: readonly (AgentState | null | undefined)[] = [...STATE_PRIORITY, null, undefined];
      for (let i = 0; i < 100; i++) {
        const panes = Array.from({ length: rng.int(0, 8) }, () => {
          const s = rng.pick(statesOnly);
          return { agent: s ? { app: "codex", state: s, since: 1, source: "osc7501" as const } : null };
        });
        const rolled = tabAgentState({ panes });
        const expected = rollUp(panes.map((p) => p.agent?.state));
        expect(rolled).toBe(expected);
        const counts = countAgents([{ panes }]);
        const total = Object.values(counts).reduce((a, b) => a + b, 0);
        expect(total).toBe(panes.filter((p) => p.agent !== null).length);
      }
    });

    it("fuzzes 400 seeded OSC 7 / OSC 9;9 / OSC 9;4 payloads without throwing and respects bounds", () => {
      const rng = makePrng(0x05c70909);
      for (let i = 0; i < 400; i++) {
        const prefix = rng.pick(["file://host/", "file:///", "file://", "9;", '9;"', "4;", ""]);
        const data = prefix + rng.str(120, ADVERSARIAL_TOKENS) + (prefix === '9;"' ? '"' : "");

        const p7 = parseOsc7(data);
        if (p7 !== null) {
          expect(p7.startsWith("/")).toBe(true);
        }
        const h7 = osc7Host(data);
        if (h7 !== null) {
          expect(h7).toBe(h7.toLowerCase());
        }
        const p99 = parseOsc99(data);
        if (p99 !== undefined) {
          expect(typeof p99).toBe("string");
        }
        const prog = parseOscProgress(data);
        if (prog !== undefined && prog !== null) {
          expect([1, 2, 3, 4]).toContain(prog.state);
          expect(prog.value).toBeGreaterThanOrEqual(0);
          expect(prog.value).toBeLessThanOrEqual(100);
        }
      }
    });
  });

  describe("expect.ts (ExpectRunner / unescapeSend)", () => {
    it("fuzzes 500 seeded ANSI/control/surrogate/NUL chunks and enforces once & cooldown invariants", () => {
      const rng = makePrng(0x65787031);
      const ansiPieces = [
        "\x1b[31m",
        "\x1b[0;1;38;5;208m",
        "\x1b[?1049h",
        "\x1b]0;title\x07",
        "\x1b]7501;state=working\x1b\\",
        "\x1b]unterminated",
        "\x1b[12345",
        "\x1b=",
        "Password: ",
        "login:",
        "y/n?",
        ...ADVERSARIAL_TOKENS,
      ];

      const rules: ExpectRule[] = [
        { pattern: "password:", send: "secret\\r\\n", once: true },
        { pattern: "y/n?", send: "y\\t\\\\\\n", once: false },
        { pattern: "", send: "ignored", once: false },
      ];
      const runner = new ExpectRunner(rules);
      let onceCount = 0;
      let lastRepeatAt = -Infinity;

      for (let i = 0; i < 500; i++) {
        const chunk = Array.from({ length: rng.int(0, 20) }, () => rng.pick(ansiPieces)).join("");
        const now = i * 250;
        const replies = runner.feed(chunk, now);
        expect(replies.length).toBeLessThanOrEqual(1);
        for (const r of replies) {
          expect(typeof r).toBe("string");
          if (r === "secret\r\n") onceCount++;
          if (r === "y\t\\\n") {
            expect(now - lastRepeatAt).toBeGreaterThanOrEqual(2000);
            lastRepeatAt = now;
          }
        }

        // unescapeSend never throws on arbitrary escape strings
        const rawSend = rng.str(40, ["\\", "r", "n", "t", "x", ...ADVERSARIAL_TOKENS]);
        expect(typeof unescapeSend(rawSend)).toBe("string");
      }

      expect(onceCount).toBeLessThanOrEqual(1);
      runner.reset();
      expect(runner.feed("\x1b[32mPa\x1b[0mssword:", 100_000)).toEqual(["secret\r\n"]);
    });

    it("ANSI stripping stays linear on 50KB pathological unclosed ESC/OSC/CSI bursts", () => {
      const runner = new ExpectRunner([{ pattern: "DONE", send: "ok\\n", once: true }]);
      const t0 = performance.now();
      const burst = "\x1b]".repeat(10_000) + "\x1b[0;1;2;3".repeat(4_000) + "a".repeat(20_000) + "DONE";
      const out = runner.feed(burst, 1000);
      expect(out).toEqual(["ok\n"]);
      expect(performance.now() - t0).toBeLessThan(250);
    });
  });

  describe("fold.ts (fold)", () => {
    it("satisfies idempotence, NFC/NFD equivalence, diacritic stripping, and Turkish I/ı parity across 500 fuzz strings", () => {
      const rng = makePrng(0x666f6c64);
      const unicodeAlpha = [
        ..."abcXYZıİğüşöçĞÜŞÖÇéèêëñßΐΩ",
        "\u0300",
        "\u0301",
        "\u0307",
        "\u0308",
        "\u030A",
        "\u0327",
        "\uD800",
        "\uDFFF",
        "\0",
        "🙂",
        "1\uFE0F\u20E3",
      ];

      for (let i = 0; i < 500; i++) {
        const s = rng.str(64, unicodeAlpha);
        const f = fold(s);
        expect(fold(f)).toBe(f); // idempotent
        expect(fold(s.normalize("NFC"))).toBe(fold(s.normalize("NFD"))); // NFC == NFD
        expect(/\p{M}/u.test(f)).toBe(false); // no combining marks left
        expect(f.includes("ı")).toBe(false); // no Turkish dotless i left
      }

      expect(fold("LINUX")).toBe("linux");
      expect(fold("İSTANBUL")).toBe("istanbul");
      expect(fold("IĞDIR")).toBe("igdir");
      expect(fold("caf\u00e9")).toBe(fold("cafe\u0301"));
      expect(fold("\u00C5ngstr\u00f6m")).toBe(fold("A\u030Angstro\u0308m"));
    });
  });

  describe("vncKeys.ts (RFB decoder, YUV, keysyms, canvas mapping, wheel accumulator)", () => {
    it("fuzzes 600 seeded binary frames (all opcodes, truncated, huge dims, multi-rect, non-zero byteOffset)", () => {
      const rng = makePrng(0x766e6331);
      for (let i = 0; i < 600; i++) {
        const len = rng.int(0, 256);
        const pad = rng.int(0, 7);
        const backing = rng.bytes(pad + len + 4);
        const slice = backing.subarray(pad, pad + len);
        if (len > 0 && i < 450) {
          // Bias opcode toward valid opcodes 1..9 so inner branches are heavily exercised
          slice[0] = rng.int(1, 9);
          // Also bias small w/h sometimes to reach successful decode paths
          if (len >= 9 && rng.bool()) {
            const view = new DataView(slice.buffer, slice.byteOffset, slice.byteLength);
            view.setUint16(5, rng.int(0, 6), true);
            view.setUint16(7, rng.int(0, 6), true);
          }
        }

        const frame = decodeVncFrame(slice);
        if (frame === null) continue;

        if (frame.op === 1 || frame.op === 9) {
          expect(frame.rgba.byteLength).toBe(frame.w * frame.h * 4);
        } else if (frame.op === 5) {
          for (const r of frame.rects) {
            expect(r.w).toBeGreaterThan(0);
            expect(r.h).toBeGreaterThan(0);
            expect(r.rgba.byteLength).toBe(r.w * r.h * 4);
          }
        } else if (frame.op === 6 || frame.op === 7) {
          if (frame.op === 6) {
            expect(frame.w % 2).toBe(0);
            expect(frame.h % 2).toBe(0);
          }
          expect(frame.yPlane.byteLength).toBe(frame.w * frame.h);
          expect(frame.uPlane.byteLength).toBe(frame.chromaW * frame.chromaH);
          expect(frame.vPlane.byteLength).toBe(frame.chromaW * frame.chromaH);
          const rgba = yuvPlanesToRgba(frame.w, frame.h, frame.yPlane, frame.uPlane, frame.vPlane, frame.chromaW, frame.chromaH);
          expect(rgba.byteLength).toBe(frame.w * frame.h * 4);
          for (let a = 3; a < rgba.length; a += 4) expect(rgba[a]).toBe(255);
          // Reuse buffer path
          const reused = yuvPlanesToRgba(frame.w, frame.h, frame.yPlane, frame.uPlane, frame.vPlane, frame.chromaW, frame.chromaH, rgba);
          expect(reused).toBe(rgba);
        } else if (frame.op === 8) {
          expect(frame.jpeg.byteLength).toBeGreaterThanOrEqual(1);
        }
      }

      // Max uint16 dimensions do not overflow or throw
      const maxDim = new Uint8Array([1, 0, 0, 0, 0, 0xff, 0xff, 0xff, 0xff, 0, 0, 0, 0]);
      expect(decodeVncFrame(maxDim)).toBeNull();
      // Odd YUV420 dims rejected
      const oddYuv = new Uint8Array(64);
      oddYuv[0] = 6;
      oddYuv[5] = 3;
      oddYuv[7] = 2;
      expect(decodeVncFrame(oddYuv)).toBeNull();
    });

    it("fuzzes keyEventToKeysym, domButtonsToVncMask, mapCanvasPoint, mapSlicePoint, WheelAccumulator & rdpWheelEvents", () => {
      const rng = makePrng(0x766e6332);
      const keys = [
        "Shift",
        "Control",
        "Alt",
        "AltGraph",
        "Meta",
        "OS",
        "Enter",
        "Backspace",
        "Escape",
        "F1",
        "F12",
        "Delete",
        "Unidentified",
        "Dead",
        "",
        "a",
        "~",
        "\u00a0",
        "\u00ff",
        "ğ",
        "中",
        "🙂",
        "\uD800",
        "\uDFFF",
        "\0",
        "\n",
        "\x1f",
      ];

      for (let i = 0; i < 400; i++) {
        const key = rng.bool() ? rng.pick(keys) : rng.str(4, ADVERSARIAL_TOKENS);
        if (PROTO_KEYS.includes(key as (typeof PROTO_KEYS)[number])) continue;
        const sym = keyEventToKeysym({ key, code: rng.pick(["ShiftRight", "ControlRight", "AltRight", "MetaRight", ""]), location: rng.int(0, 3) });
        if (sym !== null) {
          expect(typeof sym).toBe("number");
          expect(Number.isInteger(sym)).toBe(true);
          expect(sym).toBeGreaterThanOrEqual(0x20);
        }
      }

      // Lone surrogates and control chars must map to null
      expect(keyEventToKeysym({ key: "\uD800", code: "", location: 0 })).toBeNull();
      expect(keyEventToKeysym({ key: "\uDFFF", code: "", location: 0 })).toBeNull();
      expect(keyEventToKeysym({ key: "\0", code: "", location: 0 })).toBeNull();
      expect(keyEventToKeysym({ key: "\x1b", code: "", location: 0 })).toBeNull();

      for (let i = 0; i < 200; i++) {
        const mask = domButtonsToVncMask(rng.int(-1000, 1000));
        expect(mask).toBeGreaterThanOrEqual(0);
        expect(mask).toBeLessThanOrEqual(7);

        const fbW = rng.int(-5, 3840);
        const fbH = rng.int(-5, 2160);
        const rect = { left: rng.int(-200, 200), top: rng.int(-200, 200), width: rng.int(-10, 1920), height: rng.int(-10, 1080) };
        const pt = mapCanvasPoint(rng.int(-500, 3000), rng.int(-500, 3000), rect, fbW, fbH);
        if (fbW > 0 && fbH > 0 && rect.width > 0 && rect.height > 0) {
          expect(pt.x).toBeGreaterThanOrEqual(0);
          expect(pt.x).toBeLessThanOrEqual(fbW - 1);
          expect(pt.y).toBeGreaterThanOrEqual(0);
          expect(pt.y).toBeLessThanOrEqual(fbH - 1);
        } else {
          expect(pt).toEqual({ x: 0, y: 0 });
        }

        const slice = { ox: rng.int(0, 1920), oy: rng.int(0, 1080), vw: Math.max(0, fbW), vh: Math.max(0, fbH) };
        const sp = mapSlicePoint(rng.int(-500, 4000), rng.int(-500, 4000), rect, slice, 3840, 2160, rng.bool());
        expect(Number.isFinite(sp.x)).toBe(true);
        expect(Number.isFinite(sp.y)).toBe(true);
      }

      // WheelAccumulator & rdpWheelEvents bounded chunking on finite scrolls
      const wheel = new WheelAccumulator();
      for (let i = 0; i < 150; i++) {
        const mode = rng.int(0, 2);
        const limit = mode === 2 ? 4 : mode === 1 ? 30 : 1200;
        const dx = rng.int(-limit, limit);
        const dy = rng.int(-limit, limit);
        const speed = rng.pick([0.5, 1, 2, 3]);
        const events = rdpWheelEvents(wheel, { deltaX: dx, deltaY: dy, deltaMode: mode } as WheelEvent, speed);
        for (const [vy, vx] of events) {
          expect(Math.abs(vy)).toBeLessThanOrEqual(240);
          expect(Math.abs(vx)).toBeLessThanOrEqual(240);
          expect(vy !== 0 || vx !== 0).toBe(true);
        }
        if (i % 25 === 0) wheel.reset();
      }
    });

    it("keyEventToKeysym returns null (not Object.prototype properties) for 'toString'/'constructor'", () => {
      for (const key of PROTO_KEYS) {
        expect(keyEventToKeysym({ key, code: "", location: 0 })).toBeNull();
      }
    });

    it("rdpWheelEvents returns [] instead of hanging on Infinity/NaN inputs", () => {
      const wheel = new WheelAccumulator();
      expect(rdpWheelEvents(wheel, { deltaX: Infinity, deltaY: 0, deltaMode: 0 } as WheelEvent, 1)).toEqual([]);
      expect(rdpWheelEvents(wheel, { deltaX: 0, deltaY: -Infinity, deltaMode: 0 } as WheelEvent, 1)).toEqual([]);
      expect(rdpWheelEvents(wheel, { deltaX: 120, deltaY: 120, deltaMode: 0 } as WheelEvent, Infinity)).toEqual([]);
      expect(rdpWheelEvents(wheel, { deltaX: NaN, deltaY: 120, deltaMode: 0 } as WheelEvent, 1)).toEqual([]);
    });
  });

  describe("rdpScancodes.ts (codeToRdpScancode / guessRdpKeyboardLayout / isLocalShortcut)", () => {
    it("fuzzes 400 seeded key codes, language arrays, and shortcuts without throwing", () => {
      const rng = makePrng(0x7363616e);
      const knownCodes = ["Escape", "KeyA", "Enter", "MetaLeft", "ArrowUp", "NumpadEnter", "F12", "UnknownCode", ""];
      const langs = ["en-US", "en-GB", "tr-TR", "TR", "pt-BR", "pt-PT", "zh-CN", "de", "fr-CA", "", "---", "xx-YY", "\0", "\uD800"];

      for (let i = 0; i < 400; i++) {
        const code = rng.bool() ? rng.pick(knownCodes) : rng.str(16, ADVERSARIAL_TOKENS);
        if (!PROTO_KEYS.includes(code as (typeof PROTO_KEYS)[number])) {
          const sc = codeToRdpScancode(code);
          if (sc !== null) {
            expect(Number.isInteger(sc.scancode)).toBe(true);
            expect(sc.scancode).toBeGreaterThanOrEqual(1);
            expect(sc.scancode).toBeLessThanOrEqual(0xff);
            expect(typeof sc.extended).toBe("boolean");
          }
        }

        const list = Array.from({ length: rng.int(0, 5) }, () => (rng.bool() ? rng.pick(langs) : rng.str(10, ADVERSARIAL_TOKENS)))
          .filter((l) => !PROTO_KEYS.includes(l.split("-")[0].toLowerCase() as (typeof PROTO_KEYS)[number]));
        const klid = guessRdpKeyboardLayout(list);
        expect(typeof klid).toBe("number");
        expect(Number.isInteger(klid)).toBe(true);
        expect(klid).toBeGreaterThanOrEqual(0);

        const shortcut = isLocalShortcut({
          altKey: rng.bool(),
          ctrlKey: rng.bool(),
          metaKey: rng.bool(),
          key: rng.str(6, ["Tab", "w", "W", "t", "r", "q", "n", "a", ...ADVERSARIAL_TOKENS]),
        } as KeyboardEvent);
        expect(typeof shortcut).toBe("boolean");
      }
    });

    it("codeToRdpScancode returns null (not Object.prototype properties) for 'toString'/'constructor'", () => {
      for (const key of PROTO_KEYS) {
        expect(codeToRdpScancode(key)).toBeNull();
      }
    });

    it("guessRdpKeyboardLayout returns 0 (not Object constructor) for ['constructor']", () => {
      expect(guessRdpKeyboardLayout(["constructor"])).toBe(0);
    });
  });
});

// ============================================================================
// 2. ReDoS & CATASTROPHIC BACKTRACKING RESISTANCE (keywordHighlight.ts)
// ============================================================================

describe("2. ReDoS & catastrophic backtracking resistance (keywordHighlight.ts)", () => {
  let stopWorkers: () => Promise<void>;

  beforeAll(async () => {
    stopWorkers = await useNodeRegexWorker();
  });

  afterAll(async () => {
    await stopWorkers();
  });

  const makeRule = (pattern: string, extra: Partial<HighlightRule> = {}): HighlightRule => ({
    id: extra.id ?? pattern.slice(0, 32),
    pattern,
    regex: false,
    caseSensitive: false,
    wholeWord: true,
    color: "red",
    enabled: true,
    notify: false,
    slow: false,
    ...extra,
  });

  /** Runs an async regex check with fake timeout clock and real Node worker thread (fast & deterministic). */
  async function expectWorkerTimeout(fn: () => Promise<unknown>): Promise<unknown> {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let done = false;
      let result: unknown;
      void fn().then((r) => {
        result = r;
        done = true;
      });
      await vi.waitUntil(() => vi.getTimerCount() > 0, { timeout: 5_000 });
      vi.advanceTimersByTime(TEST_REGEX_TIMEOUT_MS);
      await vi.waitUntil(() => done, { timeout: 5_000 });
      return result;
    } finally {
      vi.useRealTimers();
    }
  }

  it.each([
    String.raw`(a+)+$`,
    String.raw`([a-zA-Z]+)*b`,
    String.raw`((a+)+)+b`,
    String.raw`(a|aa)+$`,
    String.raw`([a-z0-9]+)*!`,
    String.raw`^(.*?,){11}P`,
    String.raw`\w*\w*\w*\w*!`,
  ])("regexTooSlow terminates catastrophic pattern %s via worker timeout without blocking main thread", async (evil) => {
    const slow = await expectWorkerTimeout(() => regexTooSlow(evil, false));
    expect(slow).toBe(true);
  });

  it("recovers cleanly after worker termination and handles runtime ReDoS on non-HOSTILE alphabets while preserving sibling rules", async () => {
    // Pattern `(b+)+c` is NOT tripped by HOSTILE (which uses 'a', ',', '0'), but IS caught at runtime on 'b' input
    const onSlow = vi.fn();
    const compiled = compileRules([
      makeRule(String.raw`(b+)+c`, { id: "evil-b", regex: true }),
      makeRule(String.raw`ERR-\d+`, { id: "good-re", regex: true, color: "yellow" }),
      makeRule("CRITICAL", { id: "good-plain", regex: false, color: "green" }),
    ]);

    const line = "b".repeat(80) + "! CRITICAL ERR-42";
    const [matches] = (await expectWorkerTimeout(() => regexMatches([line], compiled, onSlow))) as [
      Awaited<ReturnType<typeof matchText>>,
    ];
    expect(onSlow).toHaveBeenCalledWith("evil-b");
    expect(matches.some((m) => line.slice(m.start, m.end) === "ERR-42")).toBe(true);

    // Subsequent normal regex works after worker restart
    expect(await regexTooSlow(String.raw`\b(WARN|ERROR)\b`, false)).toBe(false);
    const full = await matchText("CRITICAL ERR-99", compiled.slice(1), () => {});
    expect(full.map((m) => "CRITICAL ERR-99".slice(m.start, m.end))).toEqual(["CRITICAL", "ERR-99"]);
  });

  it("bounds zero-length regex matches, huge 200KB line buffers, and plain-rule metacharacter escaping", async () => {
    // Zero-length regexes cannot infinite-loop and emit no empty spans
    const zeroRules = compileRules([
      makeRule("a*", { id: "z1", regex: true }),
      makeRule("^", { id: "z2", regex: true }),
      makeRule("(?=x)", { id: "z3", regex: true }),
    ]);
    const zeroMatches = await matchText("bbbbbbbbxx", zeroRules, () => {});
    for (const m of zeroMatches) expect(m.end).toBeGreaterThan(m.start);

    // Huge 200KB buffer is capped at MAX_SCAN_CHARS and completes quickly
    const hugeLine = "error ".repeat(35_000);
    const t0 = performance.now();
    const plainCompiled = compileRules([
      makeRule("error", { id: "p1" }),
      // Plain rules with ReDoS-looking literals are escaped and never backtrack
      makeRule("(a+)+$, ([a-zA-Z]+)*b, .*+?^${}()|[]\\", { id: "p2", wholeWord: false }),
    ]);
    const matches = await matchText(hugeLine, plainCompiled, () => {});
    expect(performance.now() - t0).toBeLessThan(200);
    expect(matches.length).toBeLessThanOrEqual(50);
    for (let i = 0; i < matches.length; i++) {
      expect(matches[i].end).toBeLessThanOrEqual(MAX_SCAN_CHARS);
      if (i > 0) expect(matches[i - 1].end).toBeLessThanOrEqual(matches[i].start);
    }

    // Escaped ReDoS literal matches verbatim in linear time on long alternating input
    const evilInput = "a".repeat(900) + "(a+)+$";
    const litMatches = await matchText(evilInput, plainCompiled, () => {});
    expect(litMatches.map((m) => evilInput.slice(m.start, m.end))).toEqual(["(a+)+$"]);
  });

  it("fuzzes 200 invalid/random regex syntaxes, cleanRules, resolveMatches, and paletteColors", () => {
    const rng = makePrng(0x7265646f);
    const reTokens = ["(", ")", "[", "]", "{", "}", "*", "+", "?", "\\", "|", "^", "$", ".", "a", "0", "9", ",", "\0", "\uD800"];

    for (let i = 0; i < 200; i++) {
      const pat = rng.str(40, reTokens);
      const err = patternError(pat, true);
      expect(err === null || err === "invalid").toBe(true);
      expect(patternError(pat, false)).toBeNull();

      // compileRules never throws on either regex or plain mode
      const compiled = compileRules([
        makeRule(pat, { id: `re-${i}`, regex: true }),
        makeRule(pat, { id: `pl-${i}`, regex: false }),
      ]);
      for (const c of compiled) {
        if (!c.regex) expect(c.re).toBeInstanceOf(RegExp);
      }
      expect(Array.isArray(ruleWords(pat))).toBe(true);
    }

    // cleanRules bounds & sanitization
    const noisy = Array.from({ length: 120 }, (_, i) =>
      i % 5 === 0
        ? null
        : {
            id: i % 7 === 0 ? "dup" : i % 11 === 0 ? "x".repeat(80) : `r-${i}`,
            pattern: "p".repeat(300),
            regex: i % 2 === 0,
            color: i % 3 === 0 ? "not-a-color" : rng.pick(HIGHLIGHT_COLORS),
          },
    );
    const cleaned = cleanRules(noisy);
    expect(cleaned.length).toBeLessThanOrEqual(MAX_RULES);
    const seenIds = new Set<string>();
    for (const r of cleaned) {
      expect(seenIds.has(r.id)).toBe(false);
      seenIds.add(r.id);
      expect(r.id.length).toBeLessThanOrEqual(64);
      expect(r.pattern.length).toBeLessThanOrEqual(MAX_PATTERN_LEN);
      expect(HIGHLIGHT_COLORS).toContain(r.color);
    }
    expect(cleanRules("not-an-array").length).toBeGreaterThan(0);

    // resolveMatches non-overlap & sort invariant
    for (let i = 0; i < 100; i++) {
      const raw = Array.from({ length: rng.int(0, 80) }, () => {
        const start = rng.int(0, 100);
        return { start, end: start + rng.int(1, 20), rule: rng.int(0, 10) };
      });
      const resolved = resolveMatches(raw);
      expect(resolved.length).toBeLessThanOrEqual(50);
      for (let j = 1; j < resolved.length; j++) {
        expect(resolved[j - 1].end).toBeLessThanOrEqual(resolved[j].start);
      }
    }

    // paletteColors always yields valid #RRGGBB hexes and finite contrast in [1, 21]
    const weirdColors = ["", "#fff", "#GGGGGG", "rgb(1,2,3)", "#000000", "#ffffff", "#123456", undefined];
    for (let i = 0; i < 60; i++) {
      const palette = paletteColors({
        background: rng.pick(weirdColors),
        red: rng.pick(weirdColors),
        brightRed: rng.pick(weirdColors),
        green: rng.pick(weirdColors),
        yellow: rng.pick(weirdColors),
        blue: rng.pick(weirdColors),
        cyan: rng.pick(weirdColors),
        magenta: rng.pick(weirdColors),
      });
      for (const c of HIGHLIGHT_COLORS as readonly HighlightColor[]) {
        expect(palette[c]).toMatch(/^#[0-9a-f]{6}$/i);
        const ratio = contrast(palette[c], "#000000");
        expect(ratio).toBeGreaterThanOrEqual(1);
        expect(ratio).toBeLessThanOrEqual(21.01);
      }
    }
  });
});

// ============================================================================
// 3. CROSS-OS PATH & SHELL PARITY (shell.ts, protocols.ts, fileEdits.ts, fm/util.ts)
// ============================================================================

describe("3. Cross-OS path & shell parity", () => {
  describe("shell.ts (Windows \\\\?\\, WSL UNC, drives, mixed slashes, Unicode NFC/NFD, metacharacters)", () => {
    it("localCwd rejects all UNC, device, WSL UNC (mixed-case distros), automount, relative, and control-char paths", () => {
      const rejected = [
        // Extended-length & device paths
        "\\\\?\\C:\\Users\\alice",
        "\\\\?\\UNC\\server\\share\\dir",
        "\\\\.\\COM1",
        "//?/C:/Users/alice",
        // WSL UNC paths with mixed-case distro names
        "\\\\wsl.localhost\\Ubuntu\\home\\alice",
        "\\\\wsl.localhost\\UBUNTU\\home\\alice",
        "\\\\wsl.localhost\\Ubuntu-24.04\\var\\log",
        "\\\\WSL.LOCALHOST\\Debian\\root",
        "\\\\wsl$\\Ubuntu\\home\\alice",
        "\\\\WSL$\\Ubuntu-24.04\\home\\alice",
        "//wsl.localhost/Ubuntu/home/alice",
        "//wsl$/Debian/etc",
        // UNC network shares & mixed leading slashes
        "\\\\server\\share",
        "\\\\server\\share\\sub\\",
        "//server/share",
        "//server/share/",
        "\\/server\\share",
        "/\\server/share",
        "//",
        "\\\\",
        "///",
        // Automount paths (case-insensitive)
        "/net",
        "/net/",
        "/net/nas/share",
        "/NET/nas",
        "/Network",
        "/Network/Servers/nas",
        "/network/host",
        // Relative / drive-relative / empty
        "",
        ".",
        "relative/path",
        "C:",
        "C:relative\\path",
        // Control chars, NUL, newlines, oversized (> 4096)
        "/tmp/a\0b",
        "/tmp/a\nb",
        "/tmp/a\rb",
        "/tmp/a\x1bb",
        "/tmp/a\x7fb",
        "C:\\Users\\a\tb",
        "/" + "a".repeat(4096),
      ];
      for (const p of rejected) {
        expect(localCwd(p), JSON.stringify(p)).toBeNull();
      }
    });

    it("localCwd accepts mapped drives, root paths, mixed slashes, trailing slashes, OSC 7 drive form, Unicode NFC/NFD, and metacharacters", () => {
      const accepted: [string, string][] = [
        ["/", "/"],
        ["/home/alice/", "/home/alice/"],
        ["C:\\", "C:\\"],
        ["Z:\\", "Z:\\"],
        ["d:/", "d:/"],
        ["C:\\Users\\Alice\\", "C:\\Users\\Alice\\"],
        ["C:/Users\\Alice/proj\\", "C:/Users\\Alice/proj\\"],
        ["/C:/Users/Alice", "C:/Users/Alice"],
        ["/c:/", "c:/"],
        ["/C:", "C:/"],
        ["/z:\\work", "z:\\work"],
        // Unicode NFC vs NFD preserved verbatim
        ["/home/caf\u00e9", "/home/caf\u00e9"],
        ["/home/cafe\u0301", "/home/cafe\u0301"],
        ["C:\\Users\\caf\u00e9", "C:\\Users\\caf\u00e9"],
        ["C:\\Users\\cafe\u0301", "C:\\Users\\cafe\u0301"],
        // Shell metacharacters are valid directory names on POSIX/Windows (only C0/DEL blocked)
        ["/tmp/$HOME/`id`;|&\"' space", "/tmp/$HOME/`id`;|&\"' space"],
        ["C:\\Work\\a & b\\$100", "C:\\Work\\a & b\\$100"],
        // Exact max length (4096) allowed
        ["/" + "a".repeat(4095), "/" + "a".repeat(4095)],
      ];
      for (const [input, expected] of accepted) {
        expect(localCwd(input), JSON.stringify(input)).toBe(expected);
      }

      // OSC 7 -> localCwd integration (percent-encoded colon, spaces, encoded slashes -> UNC rejection)
      expect(localCwd(parseOsc7("file:///C:/Users/Alice%20Smith")!)).toBe("C:/Users/Alice Smith");
      expect(localCwd(parseOsc7("file:///C%3A/Work")!)).toBe("C:/Work");
      expect(localCwd(parseOsc7("file://host/%2Fserver/share")!)).toBeNull(); // "//server/share" rejected
      expect(localCwd(parseOsc7("file:///%5C%5Cserver%5Cshare")!)).toBeNull(); // "/\\server\share" rejected
      expect(localCwd(parseOsc7("file://host/home/caf%C3%A9")!)).toBe("/home/caf\u00e9");
      expect(localCwd(parseOsc7("file://host/home/cafe%CC%81")!)).toBe("/home/cafe\u0301");
    });

    it("windowsCwd, isPlainWsl, parseOsc99, and isLocalHost handle Windows/WSL/Git-Bash cross-OS forms", () => {
      // Git Bash drive letters, trailing slashes, mixed slashes
      expect(windowsCwd("/c")).toBe("C:\\");
      expect(windowsCwd("/c/")).toBe("C:\\");
      expect(windowsCwd("/z/Users/Alice/")).toBe("Z:\\Users\\Alice\\");
      expect(windowsCwd("/d/a\\b/c")).toBe("D:\\a\\b\\c");
      // Non-Git-Bash paths pass through unchanged
      expect(windowsCwd("/")).toBe("/");
      expect(windowsCwd("/mnt/c/Users")).toBe("/mnt/c/Users");
      expect(windowsCwd("\\\\?\\C:\\Users\\Alice")).toBe("\\\\?\\C:\\Users\\Alice");
      expect(windowsCwd("\\\\wsl.localhost\\Ubuntu\\home")).toBe("\\\\wsl.localhost\\Ubuntu\\home");
      expect(windowsCwd("\\\\wsl$\\Ubuntu\\home")).toBe("\\\\wsl$\\Ubuntu\\home");
      expect(windowsCwd("\\\\server\\share")).toBe("\\\\server\\share");

      // isPlainWsl
      expect(isPlainWsl("wsl")).toBe(true);
      expect(isPlainWsl("wsl.exe")).toBe(true);
      expect(isPlainWsl("C:\\Windows\\System32\\wsl.exe")).toBe(true);
      expect(isPlainWsl("C:/Windows/System32/WSL.EXE")).toBe(true);
      expect(isPlainWsl("\\\\?\\C:\\Windows\\System32\\wsl.exe")).toBe(true);
      expect(isPlainWsl("/mnt/c/Windows/System32/wsl.exe")).toBe(true);
      expect(isPlainWsl("wsl:Ubuntu")).toBe(false);
      expect(isPlainWsl("wsl:UBUNTU-24.04")).toBe(false);
      expect(isPlainWsl("notwsl.exe")).toBe(false);
      expect(isPlainWsl(null)).toBe(false);

      // parseOsc99 with Windows/WSL/root paths
      expect(parseOsc99('9;"\\\\?\\C:\\Users\\a b"')).toBe("\\\\?\\C:\\Users\\a b");
      expect(parseOsc99('9;"\\\\wsl.localhost\\Ubuntu-24.04\\home\\dev"')).toBe("\\\\wsl.localhost\\Ubuntu-24.04\\home\\dev");
      expect(parseOsc99("9;\\\\wsl$\\Debian\\root")).toBe("\\\\wsl$\\Debian\\root");
      expect(parseOsc99("9;C:\\")).toBe("C:\\");
      expect(parseOsc99("9;/")).toBe("/");

      // Case-insensitive host parity
      expect(isLocalHost("LOCALHOST", "box")).toBe(true);
      expect(isLocalHost("MyBox.corp.local", "MYBOX")).toBe(true);
      expect(isLocalHost("WORKSTATION-123456", "workstation-123")).toBe(true);
    });

    it("cdLine & unsafeForTerminal safely quote all shell metacharacters across 300 seeded paths", () => {
      const rng = makePrng(0x63643031);
      const metaAlpha = ["/", "a", " ", "$", "`", ";", "|", "&", '"', "'", "(", ")", "*", "?", "~", "#", "-", "caf\u00e9", "cafe\u0301"];

      // Unsafe characters: CR, LF, NUL, control chars, backslash (Windows/fish), '!' (csh)
      for (const bad of ["\n", "\r", "\0", "\t", "\x1b", "\x7f", "\\", "!"]) {
        expect(unsafeForTerminal(`/tmp/a${bad}b`), JSON.stringify(bad)).toBe(true);
      }
      // Windows paths with backslashes are flagged unsafe for raw POSIX terminal cd
      for (const win of ["C:\\Users\\a", "\\\\?\\C:\\a", "\\\\wsl.localhost\\Ubuntu\\home", "\\\\server\\share"]) {
        expect(unsafeForTerminal(win), win).toBe(true);
      }

      // Safe metacharacters must round-trip identically through strict POSIX single-quote decoding
      for (let i = 0; i < 300; i++) {
        const path = "/" + rng.str(40, metaAlpha);
        expect(unsafeForTerminal(path)).toBe(false);
        const line = cdLine(path);
        expect(decodePosixCdArg(line)).toBe(path);
      }
    });

    it("extractRemotePath rejects shell metacharacters & Windows backslashes, normalizes relative paths, preserves Unicode NFC/NFD", () => {
      for (const bad of [
        "/tmp/foo$bar",
        "/tmp/`id`",
        "/tmp/a;b",
        "/tmp/a|b",
        "/tmp/a&b",
        "/tmp/a*b",
        "/tmp/a?b",
        "C:\\Users\\alice\\file.txt",
        "\\\\?\\C:\\file.txt",
        "\\\\wsl.localhost\\Ubuntu\\home\\a",
        "\\\\server\\share\\a",
        "/tmp/a\nb",
        "/tmp/a\rb",
        "/tmp/a\0b",
        "/",
      ]) {
        expect(extractRemotePath(bad, "/srv/app"), JSON.stringify(bad)).toBeNull();
      }

      expect(extractRemotePath("'/srv/caf\u00e9/file name.txt:42:7'", null)).toBe("/srv/caf\u00e9/file name.txt");
      expect(extractRemotePath('"/srv/cafe\u0301/file name.txt:42"', null)).toBe("/srv/cafe\u0301/file name.txt");
      expect(extractRemotePath("./sub/../ok.ts:9", "/srv/app/")).toBe("/srv/app/ok.ts");
      expect(extractRemotePath("../../etc/hosts", "/")).toBe("/etc/hosts");
      expect(extractRemotePath("a/b/", "/srv")).toBe("/srv/a/b");
    });
  });

  describe("fm/util.ts Cross-OS path & EOL parity", () => {
    it("handles \\\\?\\, \\\\wsl.localhost\\, \\\\wsl$\\ (mixed-case distros), drives, UNC, mixed slashes, roots, and case collisions", () => {
      // isWinPath
      for (const wp of [
        "C:\\",
        "c:/Users/Alice",
        "Z:\\dir\\sub\\",
        "\\\\?\\C:\\Users\\Alice",
        "\\\\wsl.localhost\\Ubuntu\\home\\dev",
        "\\\\wsl.localhost\\UBUNTU-24.04\\home",
        "\\\\wsl$\\Debian\\root",
        "\\\\server\\share\\file.txt",
      ]) {
        expect(isWinPath(wp), wp).toBe(true);
      }
      for (const pp of ["/", "//", "/home/alice", "/mnt/c/Users", ""]) {
        expect(isWinPath(pp), pp).toBe(false);
      }

      // Root & parent traversal parity
      expect(parentPath("/")).toBeNull();
      expect(parentPath("///")).toBeNull();
      expect(parentPath("/a/")).toBe("/");
      expect(parentPath("C:\\")).toBe("");
      expect(parentPath("C:///")).toBe("");
      expect(parentPath("C:\\Users\\")).toBe("C:\\");
      expect(parentPath("C:/Users\\Alice/")).toBe("C:/Users");
      expect(parentPath("\\\\server\\share")).toBeNull();
      expect(parentPath("\\\\server\\share\\")).toBeNull();
      expect(parentPath("\\\\server\\share\\sub")).toBe("\\\\server\\share");
      expect(parentPath("\\\\wsl.localhost\\Ubuntu\\home")).toBe("\\\\wsl.localhost\\Ubuntu");
      expect(parentPath("\\\\wsl.localhost\\Ubuntu")).toBeNull();
      expect(parentPath("\\\\wsl$\\Debian\\etc")).toBe("\\\\wsl$\\Debian");
      expect(parentPath("\\\\wsl$\\Debian")).toBeNull();
      expect(parentPath("\\\\?\\C:\\Users")).toBe("\\\\?\\C:");
      expect(parentPath("\\\\?\\C:")).toBeNull();

      // joinPath preserves separator style & avoids double trailing separators
      expect(joinPath("/", "etc")).toBe("/etc");
      expect(joinPath("/var/", "log")).toBe("/var/log");
      expect(joinPath("C:\\", "Users")).toBe("C:\\Users");
      expect(joinPath("C:\\Users", "Alice")).toBe("C:\\Users\\Alice");
      expect(joinPath("C:/Users/", "Alice")).toBe("C:/Users/Alice");
      expect(joinPath("\\\\wsl.localhost\\Ubuntu", "home")).toBe("\\\\wsl.localhost\\Ubuntu\\home");
      expect(joinPath("\\\\wsl$\\Ubuntu\\", "home")).toBe("\\\\wsl$\\Ubuntu\\home");
      expect(joinPath("\\\\?\\C:\\Users", "caf\u00e9")).toBe("\\\\?\\C:\\Users\\caf\u00e9");

      // relativeParts: case-insensitive on Windows/UNC/WSL (mixed-case distro!), case-sensitive on POSIX, blocks traversal
      expect(relativeParts("C:\\Users\\Alice", "c:/users/ALICE/docs/a.txt")).toEqual(["docs", "a.txt"]);
      expect(relativeParts("\\\\wsl.localhost\\Ubuntu", "\\\\wsl.localhost\\UBUNTU\\home\\dev")).toEqual(["home", "dev"]);
      expect(relativeParts("\\\\wsl$\\Ubuntu-24.04", "\\\\WSL$\\ubuntu-24.04/var/log")).toEqual(["var", "log"]);
      expect(relativeParts("\\\\?\\C:\\Work", "\\\\?\\c:\\work\\sub\\file.txt")).toEqual(["sub", "file.txt"]);
      expect(relativeParts("\\\\server\\share", "\\\\SERVER\\SHARE\\a\\b")).toEqual(["a", "b"]);
      expect(relativeParts("/Home/Alice", "/home/alice/docs")).toBeNull(); // POSIX is case-sensitive
      expect(relativeParts("/home/alice", "/home/alice/docs")).toEqual(["docs"]);
      expect(relativeParts("C:\\Users", "C:\\Users\\..\\Windows")).toBeNull();
      expect(relativeParts("\\\\wsl.localhost\\Ubuntu", "\\\\wsl.localhost\\Ubuntu\\..\\Debian")).toBeNull();
      expect(relativeParts("/home", "/home/a\0b")).toBeNull();

      // baseName & isSafeName
      expect(fmBaseName("C:\\Users\\Alice\\")).toBe("Alice");
      expect(fmBaseName("\\\\wsl.localhost\\Ubuntu\\home\\dev/")).toBe("dev");
      expect(fmBaseName("/var/log/")).toBe("log");
      expect(isSafeName("caf\u00e9.txt")).toBe(true);
      expect(isSafeName("cafe\u0301.txt")).toBe(true);
      for (const bad of ["", ".", "..", "a/b", "a\\b", "a\0b"]) {
        expect(isSafeName(bad), JSON.stringify(bad)).toBe(false);
      }
    });

    it("fuzzes detectEol / toLf / restoreEol / eolKind across LF, CRLF, CR, mixed, BOM, Unicode, and NUL", () => {
      const rng = makePrng(0x656f6c31);
      const chunks = ["hello", "caf\u00e9", "cafe\u0301", "$PATH", "\0", "🙂", "line"];
      for (let i = 0; i < 200; i++) {
        const bom = rng.bool() ? "\uFEFF" : "";
        const eol = rng.pick(["\n", "\r\n", "\r"] as const);
        const body = Array.from({ length: rng.int(1, 10) }, () => rng.pick(chunks)).join(eol);
        const raw = bom + body;
        const fmt = detectEol(raw);
        expect(fmt.bom).toBe(bom.length > 0);
        if (body.includes(eol)) expect(fmt.eol).toBe(eol);
        expect(restoreEol(toLf(raw), fmt)).toBe(raw);
        const kind = eolKind(raw);
        expect(["lf", "crlf", "mixed"]).toContain(kind);
      }
      expect(eolKind("a\r\nb\nc")).toBe("mixed");
      expect(eolKind("a\rb")).toBe("mixed");
      expect(eolKind("a\r\nb\r\n")).toBe("crlf");
      expect(eolKind("a\nb\n")).toBe("lf");
    });
  });

  describe("protocols.ts (parseQuickConnectUri / formatProfileTarget / bracketHost)", () => {
    it("handles cross-OS -i key paths (Windows, \\\\?\\, WSL UNC, UNC shares), IPv6, NFC/NFD paths, and 300 fuzz inputs", () => {
      const keyPaths = [
        "~/.ssh/id_ed25519",
        "C:\\Users\\Alice\\.ssh\\id_ed25519",
        "\\\\?\\C:\\keys\\prod.pem",
        "\\\\wsl.localhost\\Ubuntu\\home\\dev\\.ssh\\id_rsa",
        "\\\\wsl$\\UBUNTU-24.04\\root\\.ssh\\id_rsa",
        "\\\\fileserver\\share\\keys\\bastion.key",
      ];
      for (const kp of keyPaths) {
        const parsed = parseQuickConnectUri(`ssh -i ${kp} -p 2222 alice@bastion.example.com`);
        expect(parsed, kp).toEqual({
          protocol: "ssh",
          sftp: false,
          schemeGiven: false,
          username: "alice",
          host: "bastion.example.com",
          port: 2222,
          portGiven: true,
          keyPath: kp,
          path: null,
        });
      }

      // Mixed-case schemes, IPv6, root & double-slash paths, Unicode NFC/NFD, metacharacters
      expect(parseQuickConnectUri("SFTP://user@[::1]:2222/var/www/")).toMatchObject({
        protocol: "ssh",
        sftp: true,
        host: "::1",
        port: 2222,
        path: "/var/www/",
      });
      expect(parseQuickConnectUri("sftp://host/")).toMatchObject({ host: "host", path: "/" });
      expect(parseQuickConnectUri("sftp://host//double/slash/")).toMatchObject({ host: "host", path: "//double/slash/" });
      expect(parseQuickConnectUri("sftp://host/caf%C3%A9")).toMatchObject({ path: "/caf\u00e9" });
      expect(parseQuickConnectUri("sftp://host/cafe%CC%81")).toMatchObject({ path: "/cafe\u0301" });
      expect(parseQuickConnectUri("sftp://host/$HOME/`cmd`;|&")).toMatchObject({ path: "/$HOME/`cmd`;|&" });
      expect(parseQuickConnectUri("RDP://admin@10.0.0.5")).toMatchObject({ protocol: "rdp", port: 3389, username: "admin" });
      expect(parseQuickConnectUri("vnc://[::1]:5901")).toMatchObject({ protocol: "vnc", host: "::1", port: 5901 });

      // Port boundaries
      expect(parseQuickConnectUri("ssh://host:0")).toBeNull();
      expect(parseQuickConnectUri("ssh://host:1")?.port).toBe(1);
      expect(parseQuickConnectUri("ssh://host:65535")?.port).toBe(65535);
      expect(parseQuickConnectUri("ssh://host:65536")).toBeNull();

      // Seeded fuzz (avoiding known "constructor://" prototype bug tested below)
      const rng = makePrng(0x70726f74);
      const prefixes = ["ssh://", "sftp://", "ftp://", "rdp://", "vnc://", "ssh -p ", "ssh -i ", "http://", ""];
      for (let i = 0; i < 300; i++) {
        const input = rng.pick(prefixes) + rng.str(80, ADVERSARIAL_TOKENS);
        if (/^constructor:\/\//i.test(input.trim())) continue;
        const res = parseQuickConnectUri(input);
        if (res === null) continue;
        expect(res.host.length).toBeGreaterThan(0);
        expect(res.port).toBeGreaterThanOrEqual(1);
        expect(res.port).toBeLessThanOrEqual(65535);
        expect(Object.hasOwn(PROTOCOL_META, res.protocol)).toBe(true);
      }

      // bracketHost & formatProfileTarget parity
      expect(bracketHost("::1")).toBe("[::1]");
      expect(bracketHost("[::1]")).toBe("[::1]");
      expect(bracketHost("127.0.0.1")).toBe("127.0.0.1");
      expect(
        formatProfileTarget({ protocol: "s3", host: "HTTPS://s3.example.com///", port: 443, username: "", s3: { bucket: "logs" } as Profile["s3"] }),
      ).toBe("s3.example.com/logs");
      expect(formatProfileTarget({ protocol: "ssh", host: "::1", port: 2222, username: "root" })).toBe("root@[::1]:2222");
      expect(getProtocolMeta(null).id).toBe("ssh");
    });

    it("parseQuickConnectUri('constructor://example.com') returns null without crashing", () => {
      expect(parseQuickConnectUri("constructor://example.com")).toBeNull();
    });
  });

  describe("fileEdits.ts (fileTarget, writesInPlace, Cross-OS recordFileEdit)", () => {
    it("fileTarget & writesInPlace handle POSIX, Windows, WSL UNC, mixed slashes, roots, Unicode NFC/NFD, and metacharacters", () => {
      expect(fileTarget("alice@web:22", "/etc/nginx/nginx.conf")).toBe("alice@web:/etc/nginx/nginx.conf");
      expect(fileTarget("alice@[::1]:2222", "/")).toBe("alice@[::1]:/");
      expect(fileTarget("host:21", "C:\\Users\\Alice\\file.txt")).toBe("host:C:\\Users\\Alice\\file.txt");
      expect(fileTarget("host:22", "\\\\?\\C:\\Work\\a/b\\c.txt")).toBe("host:\\\\?\\C:\\Work\\a/b\\c.txt");
      expect(fileTarget("host:22", "\\\\wsl.localhost\\Ubuntu\\home\\caf\u00e9")).toBe("host:\\\\wsl.localhost\\Ubuntu\\home\\caf\u00e9");
      expect(fileTarget("host:22", "\\\\wsl$\\UBUNTU\\home\\cafe\u0301")).toBe("host:\\\\wsl$\\UBUNTU\\home\\cafe\u0301");
      expect(fileTarget("host:443", "/tmp/$HOME/`id`;|&\"' space/")).toBe("host:/tmp/$HOME/`id`;|&\"' space/");

      const protocols: Protocol[] = ["ssh", "ftp", "ftps", "ftpes", "s3", "webdav", "webdavs"];
      for (const protocol of protocols) {
        expect(writesInPlace({ protocol, sudo: false } as Parameters<typeof writesInPlace>[0])).toBe(protocol === "ftp");
        expect(writesInPlace({ protocol, sudo: true } as Parameters<typeof writesInPlace>[0])).toBe(true);
      }
    });

    it("fileTarget preserves unbracketed IPv6 host from formatProfileTarget on default port", () => {
      const label = formatProfileTarget({ protocol: "ssh", host: "::1", port: 22, username: "user" });
      expect(fileTarget(label, "/etc/hosts")).toBe("user@::1:/etc/hosts");
      expect(extractRemotePath("'/srv/file.txt':42:7", null)).toBe("/srv/file.txt");
    });

    it("recordFileEdit preserves CRLF+BOM, Unicode NFC/NFD paths, and shell metacharacters without throwing", async () => {
      localStorage.clear();
      const ctx = await loadApp();
      try {
        const hist = await import("./history.svelte");
        const edits = await import("./fileEdits");
        ctx.io.handlers.vault_status = () => ({ exists: true, unlocked: true, legacyProfiles: false, id: "v-cross-os" });
        ctx.io.handlers.versions_list = () => [];
        let seq = 0;
        ctx.io.handlers.versions_put = ({ version }) => {
          const v = version as FileVersionInput;
          return { ...v, before: undefined, after: undefined, id: `ver-${++seq}`, added: 1, removed: 1 };
        };
        await ctx.vaultOpened();
        await settle();
        hist.history.loaded = true;

        const trickyPath = "/srv/caf\u00e9/cafe\u0301/$var `cmd`;|&\"' name.conf";
        await edits.recordFileEdit({
          sessionId: "sess-cross-os",
          profileId: "p1",
          protocol: "sftp",
          host: "deploy@[::1]:2222",
          path: trickyPath,
          before: "\uFEFFa=1\r\nb=2\r\n",
          after: "\uFEFFa=2\r\nb=2\r\n",
          sudo: false,
        });
        edits.endFileEdit("sess-cross-os");

        const stored = ctx.io.of("versions_put").map((x) => x.version as FileVersionInput);
        expect(stored).toHaveLength(1);
        expect(stored[0]).toMatchObject({
          path: trickyPath,
          eol: "crlf",
          bom: true,
        });
        const ev = hist.history.events.find((e) => e.type === "file.edit");
        expect(ev?.target).toBe(`deploy@[::1]:${trickyPath}`);
        expect(ev?.label).toBe("$var `cmd`;|&\"' name.conf");
      } finally {
        await disposeApp(ctx);
        clearMocks();
        vi.restoreAllMocks();
      }
    });
  });
});
