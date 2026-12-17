// @vitest-environment node
import { describe, expect, it } from "vitest";
import { fillSnippet, mergeSnippets, NAME_MAX, parseSnippets, rankSnippetsForProfile, snippetError, snippetVars } from "./snippets";

describe("snippetError", () => {
  it("basic validation rules", () => {
    expect(snippetError("name", "ls")).toBeNull();
    expect(snippetError("  ", "ls")).toBeTruthy();
    expect(snippetError("a".repeat(61), "ls")).toBeTruthy();
    expect(snippetError("a".repeat(60), "ls")).toBeNull();
    expect(snippetError("name", " \n ")).toBeTruthy();
  });

  it("name limit applies to the trimmed length", () => {
    expect(snippetError(`  ${"a".repeat(NAME_MAX)}  `, "ls")).toBeNull();
    expect(snippetError("a".repeat(NAME_MAX + 1), "ls")).toBe("snippetsLib.nameTooLong");
  });

  it("error priority: name, then command", () => {
    expect(snippetError("", "")).toBe("snippetsLib.nameRequired");
    expect(snippetError("name", "\t")).toBe("snippetsLib.commandRequired");
  });
});

describe("parseSnippets", () => {
  it("keeps valid records from null, corrupt JSON, an object and a mixed array", () => {
    expect(parseSnippets(null)).toEqual([]);
    expect(parseSnippets("{corrupt")).toEqual([]);
    expect(parseSnippets('{"a":1}')).toEqual([]);
    const raw = JSON.stringify([
      { id: "1", name: " Disk ", command: "df -h", execute: true },
      { id: "1", name: "copy", command: "x", execute: false },
      { id: "2", name: "", command: "x" },
      { id: "3", name: "multi line", command: "a\nb", execute: "yes" },
      { name: "no id", command: "x" },
      null,
      "text",
    ]);
    expect(parseSnippets(raw)).toEqual([
      { id: "1", name: "Disk", command: "df -h", execute: true },
      { id: "3", name: "multi line", command: "a\nb", execute: false },
    ]);
  });

  it("empty id, numeric id, missing command are skipped; command is not trimmed", () => {
    const raw = JSON.stringify([
      { id: "", name: "a", command: "x" },
      { id: 5, name: "a", command: "x" },
      { id: "1", name: "a" },
      { id: "2", name: "b", command: "  echo  \n", execute: 1 },
    ]);
    expect(parseSnippets(raw)).toEqual([{ id: "2", name: "b", command: "  echo  \n", execute: false }]);
  });

  it("an invalid first duplicate does not consume the id: the next valid record is taken", () => {
    const raw = JSON.stringify([
      { id: "1", name: "", command: "x" },
      { id: "1", name: "valid", command: "y" },
    ]);
    expect(parseSnippets(raw)).toEqual([{ id: "1", name: "valid", command: "y", execute: false }]);
  });

  it("JSON null and a string give an empty list", () => {
    expect(parseSnippets("null")).toEqual([]);
    expect(parseSnippets('"x"')).toEqual([]);
  });
});

describe("mergeSnippets", () => {
  it("keeps the existing record on the same id, appends new ones", () => {
    const a = { id: "1", name: "a", command: "x", execute: false };
    const b = { id: "2", name: "b", command: "y", execute: true };
    expect(mergeSnippets([a], [{ ...a, name: "old" }, b])).toEqual([a, b]);
    expect(mergeSnippets([], [])).toEqual([]);
  });

  it("does not mutate inputs, keeps order", () => {
    const a = [{ id: "1", name: "a", command: "x", execute: false }];
    const b = [{ id: "2", name: "b", command: "y", execute: false }];
    const out = mergeSnippets(a, b);
    expect(out).toEqual([...a, ...b]);
    expect(a).toHaveLength(1);
    expect(out).not.toBe(a);
  });
});

describe("snippetVars / fillSnippet", () => {
  it("finds variables in order without duplicates, ignores whitespace", () => {
    expect(snippetVars("systemctl restart {{service}} && journalctl -u {{ service }} -n {{lines}}")).toEqual(["service", "lines"]);
    expect(snippetVars("echo {{}} {{1x}} {x}")).toEqual([]);
  });
  it("fills in values, a missing value becomes empty", () => {
    expect(fillSnippet("tail -n {{n}} {{file}}", { n: "50" })).toBe("tail -n 50 ");
    expect(fillSnippet("echo {{ a }}{{a}}", { a: "$1" })).toBe("echo $1$1");
  });
});

describe("rankSnippetsForProfile", () => {
  it("floats snippets matching profile tags or group segments to the top stably", () => {
    const list = [
      { id: "1", name: "Disk free", command: "df -h", execute: true },
      { id: "2", name: "Docker ps", command: "docker ps -a", execute: true },
      { id: "3", name: "Postgres logs", command: "journalctl -u postgresql", execute: false },
    ];
    expect(rankSnippetsForProfile(list, { tags: ["docker"], group: "Prod/Postgres" }).map((s) => s.id)).toEqual([
      "2",
      "3",
      "1",
    ]);
    expect(rankSnippetsForProfile(list, null)).toBe(list);
  });
});
