import { expect, it } from "vitest";
import type { FileEntry } from "../../lib/api";
import { movedFiles, snapshot } from "./moveSource";

const e = (path: string, kind: FileEntry["kind"] = "file", size = 1, mtime: number | null = 5): FileEntry =>
  ({ path, name: path.split("/").at(-1)!, kind, size, mtime, perms: null });

it("a finished move deletes only files that were there before it and did not change", async () => {
  const tree: Record<string, FileEntry[]> = {
    "/a": [e("/a/same"), e("/a/grew"), e("/a/touched"), e("/a/gone"), e("/a/d", "dir")],
    "/a/d": [e("/a/d/deep")],
  };
  const list = async (path: string) => tree[path];
  const before = await snapshot("/a", list);
  expect(before.dirs).toEqual(["/a", "/a/d"]);
  tree["/a"] = [e("/a/same"), e("/a/grew", "file", 2), e("/a/touched", "file", 1, 6), e("/a/new"), e("/a/d", "dir")];
  expect(movedFiles(before, await snapshot("/a", list))).toEqual(["/a/same", "/a/d/deep"]);
});
