import { afterEach, expect, it, vi } from "vitest";
import { dropPoint } from "./dropPosition";

afterEach(() => vi.unstubAllGlobals());

it("only Windows reports physical pixels: elsewhere the point is not divided by the screen scale", () => {
  vi.stubGlobal("devicePixelRatio", 2);
  const position = { x: 1000, y: 400, toLogical: (d: number) => ({ x: 1000 / d, y: 400 / d }) };
  vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15" });
  expect(dropPoint(position)).toEqual({ x: 1000, y: 400 });
  vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" });
  expect(dropPoint(position)).toEqual({ x: 500, y: 200 });
});
