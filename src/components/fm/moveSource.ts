import type { FileEntry } from "../../lib/api";

/** What a folder held before it was moved: files with their size and date, folders parents first */
export interface Snapshot {
  files: Map<string, string>;
  dirs: string[];
}

type List = (path: string) => Promise<FileEntry[]>;
const WORKERS = 4;

/** Everything below `root`, level by level */
export async function snapshot(root: string, list: List): Promise<Snapshot> {
  const files = new Map<string, string>();
  const dirs: string[] = [];
  let level = [root];
  while (level.length) {
    dirs.push(...level);
    const next: string[] = [];
    const queue = [...level];
    await Promise.all(Array.from({ length: WORKERS }, async () => {
      for (let dir = queue.shift(); dir !== undefined; dir = queue.shift())
        for (const e of await list(dir)) {
          if (e.kind === "dir") next.push(e.path);
          else files.set(e.path, `${e.kind}|${e.size}|${e.mtime}`);
        }
    }));
    level = next;
  }
  return { files, dirs };
}

/** The files a finished move may delete: there before the transfer and not changed since */
export const movedFiles = (before: Snapshot, now: Snapshot): string[] =>
  [...before.files].filter(([path, stat]) => now.files.get(path) === stat).map(([path]) => path);
