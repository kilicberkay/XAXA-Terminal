// @vitest-environment node
import { describe, expect, it } from "vitest";
import { ExpectRunner, unescapeSend } from "./expect";

describe("ExpectRunner", () => {
  it("matches across chunk boundaries, strips ANSI escapes and respects once", () => {
    const r = new ExpectRunner([{ pattern: "continue connecting", send: "yes\\r", once: true }]);
    expect(r.feed("\x1b[33mAre you sure you want to con")).toEqual([]);
    expect(r.feed("tinue connecting (yes/no)?\x1b[0m ")).toEqual(["yes\r"]);
    // Once rule does not fire a second time
    expect(r.feed("continue connecting")).toEqual([]);
  });

  it("strips charset designations: tput sgr0 resets with ESC ( B", () => {
    const r = new ExpectRunner([{ pattern: "user@host$ ", send: "ls\\r", once: true }]);
    expect(r.feed("\x1b[1muser@host\x1b(B\x1b[m$ ")).toEqual(["ls\r"]);
  });

  it("repeating rules honor cooldown and reset clears state", () => {
    const r = new ExpectRunner([{ pattern: "--More--", send: " ", once: false }]);
    expect(r.feed("--More--", 1000)).toEqual([" "]);
    expect(r.feed("--More--", 1500)).toEqual([]);
    expect(r.feed("--More--", 3500)).toEqual([" "]);
    r.reset();
    expect(r.feed("--More--", 3600)).toEqual([" "]);
  });

  it("unescapes \\r, \\n, \\t and \\\\", () => {
    expect(unescapeSend("enable\\r\\t\\\\ok\\n")).toBe("enable\r\t\\ok\n");
  });

  it("ignores empty patterns, strips OSC/CSI sequences and handles multi-step login sequences", () => {
    const r = new ExpectRunner([
      { pattern: "", send: "BOOM", once: false },
      { pattern: "Username:", send: "admin\\r", once: true },
      { pattern: "Password:", send: "secret\\r", once: true },
    ]);
    // Empty pattern never fires
    expect(r.feed("hello world")).toEqual([]);
    // OSC title + CSI color right inside the prompt
    expect(r.feed("\x1b]0;switch\x07\x1b[1;32mUser\x1b[0mname: ")).toEqual(["admin\r"]);
    // Next step fires cleanly
    expect(r.feed("Password: ")).toEqual(["secret\r"]);
    // Large output flood stays bounded and still matches trailing prompt
    const r2 = new ExpectRunner([{ pattern: "Press any key", send: "\\r", once: true }]);
    expect(r2.feed("x".repeat(100_000) + "Press any key")).toEqual(["\r"]);
  });
});
