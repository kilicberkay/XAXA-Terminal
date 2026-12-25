// commandItems: what the palette and the key menu share
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearMocks, flush, mockApi } from "./test-utils";

// jsdom does not provide matchMedia; settings.svelte calls it while the module loads
vi.hoisted(() => {
  window.matchMedia ??= ((media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} })) as never;
});
const ask = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/plugin-dialog", () => ({ ask, save: vi.fn(), open: vi.fn() }));

import { transfers, type Transfer } from "../lib/transfers.svelte";
import { toasts } from "../lib/toast.svelte";
import { commandItems, runAction, viewItems, type ActionItem } from "./actions";

beforeEach(() => {
  mockApi({});
  ask.mockReset();
  transfers.length = 0;
});
afterEach(() => {
  transfers.length = 0;
  clearMocks();
});

it("a mounted view's commands are in the list and run by their id; they go with the view", () => {
  const run = vi.fn();
  const view = (): ActionItem[] => [
    { id: "action:newFolder", category: "action", categoryLabel: "Files", label: "New folder", icon: "folder-plus", action: "newFolder", run },
  ];
  const labels = () => commandItems().filter((i) => i.action === "newFolder").map((i) => i.label);
  expect(labels()).toEqual([]);
  viewItems.add(view);
  try {
    expect(labels()).toEqual(["New folder"]);
    runAction("newFolder");
    expect(run).toHaveBeenCalledOnce();
  } finally {
    viewItems.delete(view);
  }
  expect(labels()).toEqual([]);
  runAction("newFolder");
  expect(run).toHaveBeenCalledOnce();
});

it("an action that is not available here says so instead of doing nothing", () => {
  toasts.length = 0;
  runAction("newFolder");
  runAction("gitFetch");
  expect(toasts.map((x) => x.message)).toEqual([expect.stringMatching(/^.+: not available here$/), expect.stringMatching(/repository/i)]);
  toasts.length = 0;
});

it("cancelling all transfers asks first; a refusal keeps them", async () => {
  expect(commandItems().some((i) => i.action === "cancelTransfers")).toBe(false);
  for (const [id, connId] of [["a", "c1"], ["b", "c2"]])
    transfers.push({ id, connId, direction: "upload", from: "/a", to: "/b", name: id, bytes: 0, total: 1, status: "queued", error: null, retryAt: null } as unknown as Transfer);
  ask.mockResolvedValueOnce(false);
  runAction("cancelTransfers");
  await flush();
  expect(ask.mock.calls[0][0]).toContain("2");
  expect(transfers.map((x) => x.status)).toEqual(["queued", "queued"]);
  ask.mockResolvedValueOnce(true);
  runAction("cancelTransfers");
  await flush();
  expect(transfers.map((x) => x.status)).toEqual(["cancelled", "cancelled"]);
});
