import { describe, expect, it } from "vitest";
import { fillSnippet, mergeSnippets, NAME_MAX, parseSnippets, snippetError, snippetVars } from "./snippets";

describe("snippetError", () => {
  it("temel doğrulama kuralları", () => {
    expect(snippetError("ad", "ls")).toBeNull();
    expect(snippetError("  ", "ls")).toBeTruthy();
    expect(snippetError("a".repeat(61), "ls")).toBeTruthy();
    expect(snippetError("a".repeat(60), "ls")).toBeNull();
    expect(snippetError("ad", " \n ")).toBeTruthy();
  });

  it("ad sınırı kırpılmış uzunluğa uygulanır", () => {
    expect(snippetError(`  ${"a".repeat(NAME_MAX)}  `, "ls")).toBeNull();
    expect(snippetError("a".repeat(NAME_MAX + 1), "ls")).toBe("snippetsLib.nameTooLong");
  });

  it("hata önceliği: ad, sonra komut", () => {
    expect(snippetError("", "")).toBe("snippetsLib.nameRequired");
    expect(snippetError("ad", "\t")).toBe("snippetsLib.commandRequired");
  });
});

describe("parseSnippets", () => {
  it("null, bozuk JSON, nesne ve karışık dizide geçerli kayıtları ayıklar", () => {
    expect(parseSnippets(null)).toEqual([]);
    expect(parseSnippets("{bozuk")).toEqual([]);
    expect(parseSnippets('{"a":1}')).toEqual([]);
    const raw = JSON.stringify([
      { id: "1", name: " Disk ", command: "df -h", execute: true },
      { id: "1", name: "kopya", command: "x", execute: false },
      { id: "2", name: "", command: "x" },
      { id: "3", name: "çok satır", command: "a\nb", execute: "evet" },
      { name: "id yok", command: "x" },
      null,
      "metin",
    ]);
    expect(parseSnippets(raw)).toEqual([
      { id: "1", name: "Disk", command: "df -h", execute: true },
      { id: "3", name: "çok satır", command: "a\nb", execute: false },
    ]);
  });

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
  it("aynı kimlikte mevcut kaydı korur, yenileri ekler", () => {
    const a = { id: "1", name: "a", command: "x", execute: false };
    const b = { id: "2", name: "b", command: "y", execute: true };
    expect(mergeSnippets([a], [{ ...a, name: "eski" }, b])).toEqual([a, b]);
    expect(mergeSnippets([], [])).toEqual([]);
  });

  it("girdileri değiştirmez, sırayı korur", () => {
    const a = [{ id: "1", name: "a", command: "x", execute: false }];
    const b = [{ id: "2", name: "b", command: "y", execute: false }];
    const out = mergeSnippets(a, b);
    expect(out).toEqual([...a, ...b]);
    expect(a).toHaveLength(1);
    expect(out).not.toBe(a);
  });
});

describe("snippetVars / fillSnippet", () => {
  it("değişkenleri sırayla ve tekrarsız bulur, boşlukları yok sayar", () => {
    expect(snippetVars("systemctl restart {{service}} && journalctl -u {{ service }} -n {{lines}}")).toEqual(["service", "lines"]);
    expect(snippetVars("echo {{}} {{1x}} {x}")).toEqual([]);
  });
  it("değerleri yerleştirir, eksik değer boş kalır", () => {
    expect(fillSnippet("tail -n {{n}} {{file}}", { n: "50" })).toBe("tail -n 50 ");
    expect(fillSnippet("echo {{ a }}{{a}}", { a: "$1" })).toBe("echo $1$1");
  });
});
