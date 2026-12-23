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

  const pager = { pattern: "--More--", send: " ", once: false };

  it("a pager that waits is answered when the cooldown ends", () => {
    const r = new ExpectRunner([pager]);
    expect(r.feed("page 1\r\n--More--", 0)).toEqual([" "]);
    expect(r.wait(0)).toBeNull();
    expect(r.feed("\b\b page 2\r\n--More-- ", 100)).toEqual([]);
    expect(r.wait(100)).toBe(1900);
    expect(r.feed("", 1999)).toEqual([]);
    expect(r.feed("", 2000)).toEqual([" "]);
    expect(r.wait(2000)).toBeNull();
    // Passed by in the meantime: nobody waits for an answer any more
    expect(r.feed("page 3\r\n--More--", 2100)).toEqual([]);
    expect(r.feed("\r\nswitch# ", 2200)).toEqual([]);
    expect(r.wait(2200)).toBeNull();
    expect(r.feed("", 5000)).toEqual([]);
    expect(r.feed("show clock\r\n", 5000)).toEqual([]);
  });

  it("a second prompt in the same output is answered next", () => {
    const r = new ExpectRunner([
      { pattern: "Press RETURN", send: "\\r", once: true },
      { pattern: "login:", send: "alice\\r", once: true },
    ]);
    expect(r.feed("Press RETURN\r\nlogin: ", 0)).toEqual(["\r"]);
    const wait = r.wait(0)!;
    expect(wait).toBeGreaterThan(0);
    expect(r.feed("", wait)).toEqual(["alice\r"]);
    expect(r.wait(wait)).toBeNull();
  });

  it("a repeating secret goes out once per prompt", () => {
    const secret = { pattern: "password:", send: "fake-pw\\r", once: false };
    const r = new ExpectRunner([secret]);
    expect(r.feed("Password: ", 0)).toEqual(["fake-pw\r"]);
    // The same prompt drawn again, also after a message and after the cooldown
    expect(r.feed("\rPassword: ", 100)).toEqual([]);
    expect(r.feed("\r\n%LINK-3-UPDOWN: up\r\nPassword: ", 200)).toEqual([]);
    expect(r.wait(200)).toBeNull();
    expect(r.feed("", 5000)).toEqual([]);
    // Logged in: the prompts above must not put it on the command line
    expect(r.feed("\r\nswitch# ", 5000)).toEqual([]);

    const late = new ExpectRunner([secret]);
    late.feed("Password: ", 0);
    expect(late.feed("\r\nPassword: ", 9000)).toEqual([]);
    const short = new ExpectRunner([{ ...secret, pattern: "password" }]);
    short.feed("Password: ", 0);
    expect(short.feed("\r\nPassword: ", 9000)).toEqual([]);
    // Refused and asked again: a new prompt
    expect(late.feed("\r\nLogin incorrect\r\nPassword: ", 9500)).toEqual(["fake-pw\r"]);
  });

  it("the echo of an answer is not a prompt", () => {
    const r = new ExpectRunner([{ pattern: "status", send: "show status\\r", once: false }]);
    expect(r.feed("status? ", 0)).toEqual(["show status\r"]);
    expect(r.feed("show status\r\n", 100)).toEqual([]);
    expect(r.feed("", 5000)).toEqual([]);
    expect(r.feed("\r\nshow status", 6000)).toEqual([]);
  });

  it("rules that trigger each other stop until the user types", () => {
    const r = new ExpectRunner([
      { pattern: "ping", send: "a", once: false },
      { pattern: "pong", send: "b", once: false },
    ]);
    let now = 0;
    const run = () => {
      let answers = 0;
      for (let i = 0; i < 2000; i++) answers += r.feed(i % 2 ? "\r\nx\r\npong" : "\r\nx\r\nping", (now += 2000)).length;
      return answers;
    };
    expect(run()).toBe(200);
    expect(run()).toBe(0);
    r.typed();
    expect(run()).toBe(200);
  });
});
