// Contract tests against the real @xterm/xterm (the other terminal tests use fakes): behavior TerminalPane relies on
// that an xterm upgrade could change without a type error.
import { Terminal } from "@xterm/xterm";
import { afterEach, describe, expect, it } from "vitest";
import { STATUS_QUERY_REPLY } from "../lib/agentStatus";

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
});
