// Usage (from the worktree root): OUT_DIR=benchmarks/results/06 npx vitest run --config benchmarks/frontend/vitest.config.ts
import { defineConfig } from "vitest/config";
import { svelte } from "@sveltejs/vite-plugin-svelte";

export default defineConfig({
  plugins: [svelte()],
  test: { root: import.meta.dirname, include: ["*.bench.test.ts"], testTimeout: 300_000 },
});
