export type DrawerId = "snippets" | "history" | "clipboard" | "transfers" | "connections" | "agents" | "whatsnew";

/**
 * The docked panel at the end edge of the window (App.svelte); one view at a time.
 * snippetDraft: command the snippet form opens with (clipboard history's "Save as snippet"), taken by SnippetsPanel.
 */
export const drawer = $state({ open: null as DrawerId | null, snippetDraft: null as string | null });

/** Where focus goes back when the drawer closes */
let returnTo: Element | null = null;

export function openDrawer(id: DrawerId, trigger?: Element | null): void {
  // Switching views keeps the element focused before the drawer first opened
  if (!drawer.open) returnTo = trigger ?? document.activeElement;
  drawer.open = id;
}

export function toggleDrawer(id: DrawerId, trigger?: Element | null): void {
  if (drawer.open === id) closeDrawer();
  else openDrawer(id, trigger);
}

/** restoreFocus: false on lock (the app is hidden) */
export function closeDrawer(restoreFocus = true): void {
  const id = drawer.open;
  if (!id) return;
  drawer.open = null;
  const target = returnTo;
  returnTo = null;
  if (!restoreFocus) return;
  const el =
    target instanceof HTMLElement && target.isConnected && target !== document.body
      ? target
      : document.querySelector<HTMLElement>(`[data-drawer-toggle="${id}"]`);
  el?.focus();
}
