// shell.test.mjs'deki temel durumlara ek uç durumlar
import { describe, expect, it } from "vitest";
import { cdLine, OSC7_HOOK, parseOsc7, unsafeForTerminal } from "./shell";

describe("parseOsc7 uç durumları", () => {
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

describe("cdLine / unsafeForTerminal uç durumları", () => {
  it("kabuk açılımı tek tırnakta etkisiz kalır", () => {
    expect(cdLine("/$(rm -rf ~)/`x`/$HOME")).toBe(" cd -- '/$(rm -rf ~)/`x`/$HOME'\r");
    expect(cdLine("-rf")).toBe(" cd -- '-rf'\r");
    expect(cdLine("''")).toBe(" cd -- ''\\'''\\'''\r");
  });

  it("sekme, ESC ve NUL güvensiz; Unicode ve boşluk güvenli", () => {
    expect(unsafeForTerminal("/a\tb")).toBe(true);
    expect(unsafeForTerminal("/a\x1b[31m")).toBe(true);
    expect(unsafeForTerminal("/a\0")).toBe(true);
    expect(unsafeForTerminal("/şğü 日本 🙂")).toBe(false);
    expect(unsafeForTerminal("/a\x80")).toBe(false);
  });

  it("OSC7_HOOK çıkış kodunu korur ve iki kez kurulmaz", () => {
    expect(OSC7_HOOK).toContain("local r=$?");
    expect(OSC7_HOOK).toContain("return $r");
    expect(OSC7_HOOK).toContain("*__xaxa_osc7*) ;;");
  });
});
