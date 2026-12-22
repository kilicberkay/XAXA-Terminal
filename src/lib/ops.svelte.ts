// Long remote operations that are not transfers (recursive delete, permissions, S3 folder rename): entries done so far
import { onOpProgress } from "./api";

const counts = $state<Record<string, number>>({});
let listener: Promise<unknown> | null = null;

/** Starts following an operation; pass the id to its command as `opId` and end it with `endOp` */
export function beginOp(): string {
  listener ??= onOpProgress((e) => {
    if (e.id in counts) counts[e.id] = e.done;
  }).catch((e) => {
    listener = null;
    console.error("Could not set up the op-progress listener", e);
  });
  const id = crypto.randomUUID();
  counts[id] = 0;
  return id;
}

export function endOp(id: string): void {
  delete counts[id];
}

/** Files and folders the operation has finished so far */
export const opDone = (id: string | null): number => (id && counts[id]) || 0;
