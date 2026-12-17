// @vitest-environment node
import { describe, expect, it } from "vitest";
import { cdLine, extractRemotePath, isLocalHost, isPlainWsl, localCwd, OSC7_HOOK, osc7Host, parseOsc7, parseOsc99, parseOscProgress, unsafeForTerminal, windowsCwd } from "./shell";

describe("parseOscProgress (OSC 9;4)", () => {
  it("reads state and percent, clears on 0 and ignores other OSC 9 text", () => {
    expect(parseOscProgress("4;1;42")).toEqual({ state: 1, value: 42 });
    expect(parseOscProgress("4;2;250")).toEqual({ state: 2, value: 100 });
    expect(parseOscProgress("4;3")).toEqual({ state: 3, value: 0 });
    expect(parseOscProgress("4;0;0")).toBeNull();
    expect(parseOscProgress("4;5;10")).toBeUndefined();
    expect(parseOscProgress("Build finished")).toBeUndefined();
    expect(parseOscProgress("4;1;1e9")).toBeUndefined();
  });
});

describe("parseOsc7", () => {
  it("sabit tohumlu rastgele girdilerde yalnızca sınırlı mutlak yollar üretir", () => {
    let seed = 0x58415841;
    const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
    const alphabet = "/%ABCDEF0123456789%üç \n\0";
    for (let i = 0; i < 512; i++) {
      let data = ["file://h/", "file://", ""][i % 3];
      const length = next() >>> 24;
      for (let j = 0; j < length; j++) data += alphabet[next() % alphabet.length];
      const path = parseOsc7(data);
      if (path !== null) {
        expect(path.startsWith("/")).toBe(true);
        expect(path.length).toBeLessThanOrEqual(data.length - "file://".length);
      } else {
        expect(data).not.toMatch(/^file:\/\/[^/]*\//);
      }
    }
  });

  it("basic paths, percent-encoding and invalid input", () => {
    expect(parseOsc7("file://web1/var/www/htdocs")).toBe("/var/www/htdocs");
    expect(parseOsc7("file:///tmp")).toBe("/tmp");
    expect(parseOsc7("file://h/d/a%20b%25c/ü'q")).toBe("/d/a b%c/ü'q");
    expect(parseOsc7("file://h/d/n%0Al")).toBe("/d/n\nl");
    expect(parseOsc7("file://h/raw/100%")).toBe("/raw/100%");
    expect(parseOsc7("http://h/x")).toBeNull();
    expect(parseOsc7("file://h")).toBeNull();
    expect(parseOsc7("")).toBeNull();
  });

  it("host name is ignored (the remote shell's HOSTNAME may differ from the connection name)", () => {
    expect(parseOsc7("file://other-host.example/srv/app")).toBe("/srv/app");
    expect(parseOsc7("file://[::1]/x")).toBe("/x");
  });

  it("percent-encoding: UTF-8 multibyte, upper/lower case, characters the hook encodes", () => {
    expect(parseOsc7("file://h/%C3%BC%c3%a7")).toBe("/üç");
    expect(parseOsc7("file://h/a%20b%25%09c")).toBe("/a b%\tc");
    expect(parseOsc7("file://h/%2F")).toBe("//");
  });

  it("invalid encoding returns raw", () => {
    expect(parseOsc7("file://h/%E0%A4%A")).toBe("/%E0%A4%A");
    expect(parseOsc7("file://h/%ZZ")).toBe("/%ZZ");
  });

  it("Windows path: drive letter comes under the root", () => {
    expect(parseOsc7("file:///C:/Users/Alice%20Smith")).toBe("/C:/Users/Alice Smith");
  });

  it("a path containing a newline is captured whole", () => {
    expect(parseOsc7("file://h/a\nb")).toBe("/a\nb");
  });

  it("file scheme is case-sensitive, prefix required", () => {
    expect(parseOsc7("FILE://h/x")).toBeNull();
    expect(parseOsc7(" file://h/x")).toBeNull();
    expect(parseOsc7("file:/x")).toBeNull();
  });
});

describe("cdLine / unsafeForTerminal", () => {
  it("basic paths and single-quote escaping", () => {
    expect(cdLine("/var/www")).toBe(" cd -- '/var/www'\r");
    expect(cdLine("/a b/it's")).toBe(" cd -- '/a b/it'\\''s'\r");
  });

  it("shell expansion has no effect inside single quotes", () => {
    expect(cdLine("/$(rm -rf ~)/`x`/$HOME")).toBe(" cd -- '/$(rm -rf ~)/`x`/$HOME'\r");
    expect(cdLine("-rf")).toBe(" cd -- '-rf'\r");
    expect(cdLine("''")).toBe(" cd -- ''\\'''\\'''\r");
  });

  it("control characters, backslash (fish) and exclamation mark (csh/tcsh) are unsafe; normal POSIX paths are safe", () => {
    expect(unsafeForTerminal("/a b/ü")).toBe(false);
    expect(unsafeForTerminal("/a\nb")).toBe(true);
    expect(unsafeForTerminal("/a\x15b")).toBe(true);
    expect(unsafeForTerminal("/a\x7fb")).toBe(true);
    expect(unsafeForTerminal("/a\tb")).toBe(true);
    expect(unsafeForTerminal("/a\x1b[31m")).toBe(true);
    expect(unsafeForTerminal("/a\0")).toBe(true);
    expect(unsafeForTerminal("/tmp/a\\';id;#")).toBe(true);
    expect(unsafeForTerminal("/tmp/foo\\bar")).toBe(true);
    expect(unsafeForTerminal("/tmp/foo!bar")).toBe(true);
    expect(unsafeForTerminal("/şğü 日本 🙂")).toBe(false);
    expect(unsafeForTerminal("/a\x80")).toBe(false);
  });

  it("OSC7_HOOK is one line, starts with a space, ends with CR, preserves the exit code and does not install twice", () => {
    expect(OSC7_HOOK.startsWith(" ")).toBe(true);
    expect(OSC7_HOOK.endsWith("\r")).toBe(true);
    expect(/[\n\r]/.test(OSC7_HOOK.slice(0, -1))).toBe(false);
    expect(OSC7_HOOK).toContain("local r=$?");
    expect(OSC7_HOOK).toContain("return $r");
    expect(OSC7_HOOK).toContain("*__xaxa_osc7*) ;;");
  });

  it("OSC7_HOOK: fish and POSIX shells split the line into the same eval arguments", () => {
    // Reads the words after each `eval` the way POSIX shells and fish do: fish also unescapes \' and \\ inside '…'
    const evalArgs = (line: string, fish: boolean) => {
      const out: string[] = [];
      for (let i = line.indexOf("eval "); i >= 0; i = line.indexOf("eval ", i)) {
        let word = "";
        let quoted = false;
        for (i += 5; i < line.length && (quoted || !/[\s;\r]/.test(line[i])); i++) {
          const c = line[i];
          if (c === "'") quoted = !quoted;
          else if (c === "\\" && (!quoted || (fish && /['\\]/.test(line[i + 1])))) word += line[++i];
          else word += c;
        }
        out.push(word);
      }
      return out;
    };
    const posix = evalArgs(OSC7_HOOK, false);
    expect(evalArgs(OSC7_HOOK, true)).toEqual(posix);
    expect(posix).toHaveLength(2);
    // The shell is told apart without reading a variable, so `set -u` shells don't fail
    expect(OSC7_HOOK).toMatch(/^ test '\\\\' = "\\\\" && eval '.*'; test '\\\\' = "\\\\" \|\| eval '/);
    expect(OSC7_HOOK).not.toMatch(/\$(FISH|ZSH|BASH)_VERSION\b/);
    expect(OSC7_HOOK).toContain("${HOSTNAME:-${HOST-}}");
    expect(posix[0]).toBe(
      'function __xaxa_osc7 --on-event fish_prompt; printf "\\e]7;file://%s%s\\a" $hostname (string escape --style=url -- $PWD); end',
    );
    expect(posix[1]).toMatch(/^__xaxa_osc7\(\)\{ local r=\$\?.*add-zsh-hook precmd __xaxa_osc7.*PROMPT_COMMAND=.*fi$/);
  });
});

describe("extractRemotePath", () => {
  it("extracts absolute, home-relative and :line:col paths", () => {
    expect(extractRemotePath("  '/etc/nginx/nginx.conf' ", null)).toBe("/etc/nginx/nginx.conf");
    expect(extractRemotePath("/var/log/app.log:128:4", null)).toBe("/var/log/app.log");
    expect(extractRemotePath("~/docker-compose.yml", null)).toBe("~/docker-compose.yml");
    expect(extractRemotePath("(/srv/app/config.json),", null)).toBe("/srv/app/config.json");
  });

  it("resolves relative paths against cwd and rejects non-paths", () => {
    expect(extractRemotePath("./src/main.rs:12", "/srv/app")).toBe("/srv/app/src/main.rs");
    expect(extractRemotePath("../shared/.env", "/srv/app")).toBe("/srv/shared/.env");
    expect(extractRemotePath("./src/main.rs", null)).toBeNull();
    expect(extractRemotePath("https://example.com/a/b", "/srv")).toBeNull();
    expect(extractRemotePath("line1\nline2", "/srv")).toBeNull();
    expect(extractRemotePath("plainword", "/srv")).toBeNull();
    expect(extractRemotePath("/", "/srv")).toBeNull();
  });
});

describe("local folder reports", () => {
  it("osc7Host: the lowercased host, empty for file:///", () => {
    expect(osc7Host("file://DevBox/home/user")).toBe("devbox");
    expect(osc7Host("file:///home/user")).toBe("");
    expect(osc7Host("http://devbox/x")).toBeNull();
  });

  it("parseOsc99: 9;9 quoted or not; other OSC 9 is not a folder", () => {
    expect(parseOsc99('9;"C:\\Users\\user"')).toBe("C:\\Users\\user");
    expect(parseOsc99("9;/home/user")).toBe("/home/user");
    expect(parseOsc99("4;1;40")).toBeUndefined();
    expect(parseOsc99("Build done")).toBeUndefined();
  });

  it("localCwd: absolute local paths only; never UNC, device, relative or control characters", () => {
    expect(localCwd("/home/user")).toBe("/home/user");
    expect(localCwd("C:\\src")).toBe("C:\\src");
    expect(localCwd("/C:/src")).toBe("C:/src");
    expect(localCwd("/c/src")).toBe("/c/src");
    for (const bad of ["\\\\server\\share", "//server/share", "\\\\?\\C:\\x", "\\\\wsl.localhost\\Ubuntu\\home", "src", "C:src", "", "/tmp/a\nb", "/net/fileserver/share", "/NET", "/Network/Servers/nas", "//net/x"])
      expect(localCwd(bad), bad).toBeNull();
  });

  it("localCwd keeps folders that only start like an automount one", () => {
    expect(localCwd("/netdata")).toBe("/netdata");
    expect(localCwd("/home/net/x")).toBe("/home/net/x");
  });

  it("isLocalHost: empty, localhost or this machine's name (any case, short or FQDN, NetBIOS prefix)", () => {
    for (const [host, name] of [
      ["", ""],
      ["localhost", "devbox"],
      ["DEVBOX", "devbox"],
      ["devbox.example.com", "devbox"],
      ["devbox", "devbox.example.com"],
      ["desktop-abcdefghijk", "DESKTOP-ABCDEFG"],
    ])
      expect(isLocalHost(host, name), `${host} ${name}`).toBe(true);
    for (const [host, name] of [
      ["web-01", "devbox"],
      ["web-01", ""],
      ["devbox2", "devbox"],
      ["devbox.example.com", "devbox2.example.com"],
      ["desktop-abcdefghijk", "DESKTOP-ABCDE"],
    ])
      expect(isLocalHost(host, name), `${host} ${name}`).toBe(false);
  });

  it("isPlainWsl: wsl.exe itself, not a distro or another shell", () => {
    expect(isPlainWsl("C:\\Windows\\System32\\wsl.exe")).toBe(true);
    expect(isPlainWsl("C:\\Windows\\System32\\WSL.EXE")).toBe(true);
    for (const other of ["wsl:Ubuntu", "C:\\Windows\\System32\\cmd.exe", "/usr/bin/bash", null]) expect(isPlainWsl(other)).toBe(false);
  });

  it("windowsCwd: Git Bash drive paths become Windows paths", () => {
    expect(windowsCwd("/c/Users/user")).toBe("C:\\Users\\user");
    expect(windowsCwd("/d")).toBe("D:\\");
    expect(windowsCwd("/home/user")).toBe("/home/user");
    expect(windowsCwd("C:\\x")).toBe("C:\\x");
  });
});
