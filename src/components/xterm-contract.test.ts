// Contract tests against the real @xterm/xterm (the other terminal tests use fakes): behavior TerminalPane relies on
// that an xterm upgrade could change without a type error.
import { SearchAddon } from "@xterm/addon-search";
import { Terminal } from "@xterm/xterm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { STATUS_QUERY_REPLY } from "../lib/agentStatus";
import { programState, searchPattern } from "../lib/terminalState";

const terms: Terminal[] = [];
afterEach(() => terms.splice(0).forEach((t) => t.dispose()));

function terminal(): Terminal {
  const t = new Terminal({ allowProposedApi: true });
  terms.push(t);
  return t;
}
const written = (t: Terminal, data: string) => new Promise<void>((resolve) => t.write(data, resolve));

describe("xterm contract", () => {
  it("an OSC 7501 query answered from its handler goes out before xterm's DA1 reply to the CSI c in the same chunk", async () => {
    const t = terminal();
    const out: string[] = [];
    // Like TerminalPane: the reply is sent synchronously from the OSC handler
    t.parser.registerOscHandler(7501, (data) => {
      if (data === "?") out.push(STATUS_QUERY_REPLY);
      return true;
    });
    t.onData((d) => out.push(d));
    await written(t, "\x1b]7501;?\x1b\\\x1b[c");
    expect(out).toHaveLength(2);
    expect(out[0]).toBe(STATUS_QUERY_REPLY);
    expect(out[1]).toMatch(/^\x1b\[\?[\d;]+c$/);
  });

  it("_core.coreService.onUserInput exists and fires for user input only, right before onData", async () => {
    const t = terminal();
    const core = (t as unknown as { _core?: { coreService?: { onUserInput?: (fn: () => void) => { dispose(): void } } } })._core
      ?.coreService;
    expect(typeof core?.onUserInput).toBe("function");
    const events: string[] = [];
    core!.onUserInput!(() => events.push("user"));
    t.onData((d) => events.push(d));
    t.input("y");
    await written(t, "\x1b[c"); // DA1: a terminal reply, not user input
    expect(events[0]).toBe("user");
    expect(events[1]).toBe("y");
    expect(events.slice(2)).toHaveLength(1);
    expect(events[2]).toMatch(/^\x1b\[\?[\d;]+c$/);
  });

  it("programState gives another terminal the full-screen program's screen, cursor and modes", async () => {
    const from = terminal();
    await written(from, "$ vim\r\n\x1b[?1049h\x1b[?1h\x1b=\x1b[?2004h\x1b[?1002h\x1b[?1006h\x1b[?1004h\x1b[?25l\x1b[2;3Hhello\x1b[5;7H");
    const to = terminal();
    await written(to, programState(from));
    const b = to.buffer.active;
    expect([b.type, b.cursorX, b.cursorY]).toEqual(["alternate", 6, 4]);
    expect(b.getLine(1)?.translateToString(true)).toBe("  hello");
    expect(to.modes).toEqual(from.modes);
    expect(programState(to)).toBe(programState(from));
    expect(programState(to)).toContain("\x1b[?1006h");
    expect(programState(to)).toContain("\x1b[?25l");
    // Back at the shell nothing is left over
    expect(programState(terminal())).toBe("");
  });

  it("a whole-word search finds the word on a line where it is first part of a longer one", async () => {
    const t = terminal();
    const search = new SearchAddon();
    t.loadAddon(search);
    await written(t, "logger failed to log");
    // Selecting needs a terminal on the page
    const select = vi.spyOn(t, "select").mockImplementation(() => {});
    vi.spyOn(t, "clearSelection").mockImplementation(() => {});
    expect(search.findNext(searchPattern("log", false, true), { regex: true })).toBe(true);
    expect(select).toHaveBeenCalledWith(17, 0, 3);
    expect(search.findNext(searchPattern("fail", false, true), { regex: true })).toBe(false);
    expect(searchPattern("a.b", false, true)).toContain("a\\.b");
    expect(searchPattern("a.b", false, false)).toBe("a.b");
  });

  it("OSC 8 cells expose extended.urlId and _core._oscLinkService.getLinkData(urlId).uri", async () => {
    const t = terminal();
    await written(t, "\x1b]8;;https://example.com/docs\x1b\\docs\x1b]8;;\x1b\\ plain");
    const line = t.buffer.active.getLine(0)!;
    const linkedCell = line.getCell(0) as unknown as { extended?: { urlId?: number } };
    const plainCell = line.getCell(5) as unknown as { extended?: { urlId?: number } };
    const urlId = linkedCell.extended?.urlId;
    expect(urlId).toBeGreaterThan(0);
    expect(plainCell.extended?.urlId ?? 0).toBe(0);
    const svc = (
      t as unknown as { _core?: { _oscLinkService?: { getLinkData?: (id: number) => { uri?: string } | undefined } } }
    )._core?._oscLinkService;
    expect(svc?.getLinkData?.(urlId!)?.uri).toBe("https://example.com/docs");
  });
});
