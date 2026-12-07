// A copy of the FilePane `entries` + `view` derivation: $state (deep proxy) vs $state.raw comparison.
export interface E { name: string; path: string; kind: "dir" | "file"; size: number; mtime: number | null; perms: number | null }

export function makeModel(raw: boolean) {
  // As in FilePane: the array is assigned to the variable as a whole
  let deep = $state<E[]>([]);
  let flat = $state.raw<E[]>([]);
  const entries = () => (raw ? flat : deep);
  let sortAsc = $state(true);
  const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
  const view = $derived.by(() => {
    const list = entries().filter((e) => !e.name.startsWith("."));
    const dir = sortAsc ? 1 : -1;
    return list.sort((a, b) => {
      const da = a.kind === "dir" ? 0 : 1;
      const db = b.kind === "dir" ? 0 : 1;
      if (da !== db) return da - db;
      return collator.compare(a.name, b.name) * dir;
    });
  });
  return {
    set(e: E[]) { if (raw) flat = e; else deep = e; },
    flip() { sortAsc = !sortAsc; },
    read: () => view.length,
  };
}
