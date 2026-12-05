import { describe, expect, it } from "vitest";
import { cdLine, OSC7_HOOK, parseOsc7, unsafeForTerminal } from "./shell";

describe("parseOsc7", () => {
  it("temel yollar, yüzde kodlaması ve geçersiz girdiler", () => {
    expect(parseOsc7("file://web1/var/www/htdocs")).toBe("/var/www/htdocs");
    expect(parseOsc7("file:///tmp")).toBe("/tmp");
    expect(parseOsc7("file://h/d/a%20b%25c/ü'q")).toBe("/d/a b%c/ü'q");
    expect(parseOsc7("file://h/d/n%0Al")).toBe("/d/n\nl");
    expect(parseOsc7("file://h/raw/100%")).toBe("/raw/100%");
    expect(parseOsc7("http://h/x")).toBeNull();
    expect(parseOsc7("file://h")).toBeNull();
    expect(parseOsc7("")).toBeNull();
  });

  it("ana makine adı yok sayılır (uzak kabuğun HOSTNAME'i bağlantı adından farklı olabilir)", () => {
    expect(parseOsc7("file://baska-makine.local/srv/app")).toBe("/srv/app");
    expect(parseOsc7("file://[::1]/x")).toBe("/x");
  });

  it("yüzde kodlaması: UTF-8 çok baytlı, büyük/küçük harf, kancanın kodladığı karakterler", () => {
    expect(parseOsc7("file://h/%C3%BC%c3%a7")).toBe("/üç");
    expect(parseOsc7("file://h/a%20b%25%09c")).toBe("/a b%\tc");
    expect(parseOsc7("file://h/%2F")).toBe("//");
  });

  it("geçersiz kodlama ham döner", () => {
    expect(parseOsc7("file://h/%E0%A4%A")).toBe("/%E0%A4%A");
    expect(parseOsc7("file://h/%ZZ")).toBe("/%ZZ");
  });

  it("Windows yolu: sürücü harfi kök altında gelir", () => {
    expect(parseOsc7("file:///C:/Users/Ali%20Veli")).toBe("/C:/Users/Ali Veli");
  });

  it("satır sonu içeren yol tek parça yakalanır", () => {
    expect(parseOsc7("file://h/a\nb")).toBe("/a\nb");
  });

  it("file şeması büyük/küçük harf duyarlı, önek şart", () => {
    expect(parseOsc7("FILE://h/x")).toBeNull();
    expect(parseOsc7(" file://h/x")).toBeNull();
    expect(parseOsc7("file:/x")).toBeNull();
  });
});

describe("cdLine / unsafeForTerminal", () => {
  it("temel yollar ve tek tırnak kaçışı", () => {
    expect(cdLine("/var/www")).toBe(" cd -- '/var/www'\r");
    expect(cdLine("/a b/it's")).toBe(" cd -- '/a b/it'\\''s'\r");
  });

  it("kabuk açılımı tek tırnakta etkisiz kalır", () => {
    expect(cdLine("/$(rm -rf ~)/`x`/$HOME")).toBe(" cd -- '/$(rm -rf ~)/`x`/$HOME'\r");
    expect(cdLine("-rf")).toBe(" cd -- '-rf'\r");
    expect(cdLine("''")).toBe(" cd -- ''\\'''\\'''\r");
  });

  it("kontrol karakterleri, ters eğik çizgi (fish) ve ünlem (csh/tcsh) güvensiz; normal POSIX yolları güvenli", () => {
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

  it("OSC7_HOOK tek satır, boşlukla başlar, CR ile biter, çıkış kodunu korur ve iki kez kurulmaz", () => {
    expect(OSC7_HOOK.startsWith(" ")).toBe(true);
    expect(OSC7_HOOK.endsWith("\r")).toBe(true);
    expect(/[\n\r]/.test(OSC7_HOOK.slice(0, -1))).toBe(false);
    expect(OSC7_HOOK).toContain("local r=$?");
    expect(OSC7_HOOK).toContain("return $r");
    expect(OSC7_HOOK).toContain("*__xaxa_osc7*) ;;");
  });
});
