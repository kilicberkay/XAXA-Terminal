// @vitest-environment node
import { compile } from "svelte/compiler";
import { describe, expect, it } from "vitest";

// Svelte, bind olmadan gelen $state prop'un yerinde değiştirilmesini geliştirme modunda
// ownership_invalid_mutation ile uyarır. Testler bileşeni üst bileşensiz kurduğu için uyarı
// çalışma anında görünmez; derleyicinin eklediği denetimi doğrudan ararız.
const sources = import.meta.glob<string>("./*.svelte", { query: "?raw", import: "default", eager: true });
// bind:form ile bağlanır, uyarı vermez
const bound = new Set(["./KeygenPanel.svelte"]);

describe("prop sahipliği", () => {
  it("bileşenler bağlanmamış prop'ları yerinde değiştirmez", () => {
    const files = Object.keys(sources);
    expect(files).toContain("./DesktopTab.svelte");
    const offenders = files.filter((f) => {
      if (bound.has(f)) return false;
      const { js } = compile(sources[f], { filename: f, dev: true, generate: "client" });
      return js.code.includes("$$ownership_validator.mutation(");
    });
    expect(offenders).toEqual([]);
  });
});
