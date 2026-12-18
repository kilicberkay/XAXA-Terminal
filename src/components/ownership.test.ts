// @vitest-environment node
import { compile } from "svelte/compiler";
import { describe, expect, it } from "vitest";

// In development mode, Svelte warns with ownership_invalid_mutation when a $state prop that came in without bind
// is mutated in place. The tests mount the component without a parent, so the warning does not show
// at runtime; we look for the check the compiler adds instead.
const sources = import.meta.glob<string>("./*.svelte", { query: "?raw", import: "default", eager: true });
// bound with bind:form, no warning
const bound = new Set(["./KeygenPanel.svelte"]);

describe("prop ownership", () => {
  it("components do not mutate unbound props in place", () => {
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
