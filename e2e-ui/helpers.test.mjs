import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { home, startDriver, stopDriver } from "./helpers.mjs";

test("reports a start error when the Selenium driver is missing", { timeout: 5000, skip: process.platform === "win32" }, async () => {
  const previous = process.env.TAURI_DRIVER;
  process.env.TAURI_DRIVER = path.join(home, "missing-tauri-driver");
  try {
    await assert.rejects(startDriver(), { code: "ENOENT" });
  } finally {
    if (previous === undefined) delete process.env.TAURI_DRIVER;
    else process.env.TAURI_DRIVER = previous;
    stopDriver();
    rmSync(home, { recursive: true, force: true });
  }
});
