// snippets.test.mjs'deki temel durumlara ek uç durumlar
import { describe, expect, it } from "vitest";
import { mergeSnippets, NAME_MAX, parseSnippets, snippetError } from "./snippets";

describe("snippetError uç durumları", () => {
  it("ad sınırı kırpılmış uzunluğa uygulanır", () => {
    expect(snippetError(`  ${"a".repeat(NAME_MAX)}  `, "ls")).toBeNull();
    expect(snippetError("a".repeat(NAME_MAX + 1), "ls")).toBe("snippetsLib.nameTooLong");
  });

  it("hata önceliği: ad, sonra komut", () => {
    expect(snippetError("", "")).toBe("snippetsLib.nameRequired");
    expect(snippetError("ad", "\t")).toBe("snippetsLib.commandRequired");
  });
});

describe("parseSnippets uç durumları", () => {
  it("boş id, sayı id, eksik komut atlanır; komut kırpılmaz", () => {
    const raw = JSON.stringify([
      { id: "", name: "a", command: "x" },
      { id: 5, name: "a", command: "x" },
      { id: "1", name: "a" },
      { id: "2", name: "b", command: "  echo  \n", execute: 1 },
    ]);
    expect(parseSnippets(raw)).toEqual([{ id: "2", name: "b", command: "  echo  \n", execute: false }]);
  });

  it("geçersiz ilk kopya id'yi tüketmez: sonraki geçerli kayıt alınır", () => {
    const raw = JSON.stringify([
      { id: "1", name: "", command: "x" },
      { id: "1", name: "geçerli", command: "y" },
    ]);
    expect(parseSnippets(raw)).toEqual([{ id: "1", name: "geçerli", command: "y", execute: false }]);
  });

  it("JSON null ve metin boş liste verir", () => {
    expect(parseSnippets("null")).toEqual([]);
    expect(parseSnippets('"x"')).toEqual([]);
  });
});

describe("mergeSnippets", () => {
  it("girdileri değiştirmez, sırayı korur", () => {
    const a = [{ id: "1", name: "a", command: "x", execute: false }];
    const b = [{ id: "2", name: "b", command: "y", execute: false }];
    const out = mergeSnippets(a, b);
    expect(out).toEqual([...a, ...b]);
    expect(a).toHaveLength(1);
    expect(out).not.toBe(a);
  });
});
