import { t } from "./i18n.svelte";
import { SHORTCUT_LABELS, shortcut, type ShortcutId } from "./settings.svelte";

/** Names of the actions that have no app shortcut of their own */
const ACTION_LABELS = {
  gitPull: "git.pull",
  gitPush: "git.push",
  gitFetch: "git.fetch",
  commit: "git.commit",
  stageAll: "git.stageAll",
  switchBranch: "git.switchBranch",
  gitRefresh: "git.refresh",
  newBranch: "git.branchName",
  newWorktree: "git.newWorktree",
  duplicateTab: "tabMenu.duplicate",
  pinTab: "tabMenu.pin",
  allTabs: "tabs.allTabs",
  tabMenu: "tabMenu.open",
  find: "terminal.search",
  equalPanes: "terminal.equalPanes",
  fileFocus: "fm.focusList",
  fileCopy: "fm.copyOther",
  fileMove: "fm.moveOther",
  newFolder: "fm.newFolder",
  fileRename: "fm.rename",
  hiddenFiles: "fm.showHidden",
  fileCompare: "fm.compare",
  fileFilter: "fm.filterLabel",
  newSession: "sidebar.newSession",
  sessionSearch: "sidebar.searchSessions",
  quickConnect: "sidebar.quickLabel",
  reconnect: "tabMenu.reconnect",
  editSession: "app.editProfile",
  transfers: "status.transfers",
  pauseTransfers: "transferQueue.pauseAll",
  cancelTransfers: "fmTransfers.cancelAll",
  clearTransfers: "palette.clearFinishedTransfers",
  history: "status.history",
  snippets: "status.snippets",
  forwards: "tabs.forwards",
  closeDrawer: "drawer.close",
  fullScreen: "desktop.fullscreen",
  screenshot: "desktop.screenshot",
  viewOnly: "desktop.viewOnly",
  ctrlAltDel: "desktop.sendCtrlAltDel",
  disconnectDesktop: "desktop.disconnect",
  toastAction: "palette.toastAction",
} as const;
export type ActionId = ShortcutId | keyof typeof ACTION_LABELS;

export const actionLabel = (id: ActionId): string =>
  t(id in SHORTCUT_LABELS ? SHORTCUT_LABELS[id as ShortcutId] : ACTION_LABELS[id as keyof typeof ACTION_LABELS]);

/**
 * Keys after the leader (Ctrl+Shift+K), in the order the key menu shows them. In a focused view (the Git changes
 * dialog, a list) the last letter alone does the same. No I (Turkish keyboards type ı there) and no sign but the comma:
 * others need Shift or AltGr on many layouts.
 */
export const LEADER_KEYS: Partial<Record<ActionId, string>> = {
  showProjects: "P",
  nextWaitingAgent: "A",
  lock: "L",
  shortcutList: "H",
  settings: ",",
  palette: "Space",
  toastAction: "Z",
  gitChanges: "G G",
  commit: "G C",
  gitPull: "G P",
  gitPush: "G Shift+P",
  gitFetch: "G F",
  stageAll: "G A",
  newBranch: "G N",
  switchBranch: "G B",
  newWorktree: "G W",
  gitRefresh: "G R",
  newTab: "T N",
  closeTab: "T X",
  renameTab: "T R",
  reopenTab: "T U",
  duplicateTab: "T D",
  pinTab: "T P",
  allTabs: "T A",
  tabMenu: "T O",
  find: "T F",
  toggleBroadcast: "T M",
  toggleRecording: "T L",
  splitPane: "W R",
  splitDown: "W B",
  closePane: "W X",
  zoomPane: "W Z",
  equalPanes: "W E",
  fileFocus: "F T",
  fileCopy: "F C",
  fileMove: "F M",
  newFolder: "F N",
  fileRename: "F R",
  hiddenFiles: "F H",
  fileCompare: "F S",
  fileFilter: "F F",
  newSession: "S N",
  sessionSearch: "S F",
  quickConnect: "S Q",
  reconnect: "S C",
  editSession: "S E",
  transfers: "Q Q",
  pauseTransfers: "Q P",
  cancelTransfers: "Q X",
  clearTransfers: "Q C",
  toggleSidebar: "V S",
  togglePanels: "V F",
  history: "V H",
  clipboardHistory: "V C",
  snippets: "V N",
  forwards: "V T",
  closeDrawer: "V X",
  fullScreen: "D F",
  screenshot: "D S",
  viewOnly: "D V",
  ctrlAltDel: "D C",
  disconnectDesktop: "D X",
};
/** The key menu runs these itself: the menu stays open for the next arrow */
export const ARROW_KEYS: Partial<Record<ActionId, string>> = {
  tabLeft: "T ←",
  tabRight: "T →",
  moveTabLeft: "T Shift+←",
  moveTabRight: "T Shift+→",
};
/** Names of the groups, by their letter */
export const LEADER_GROUPS: Record<string, string> = {
  G: "palette.groupGit",
  T: "palette.groupTabs",
  W: "palette.groupPanes",
  F: "palette.groupFiles",
  S: "sidebar.sessions",
  Q: "status.transfers",
  V: "palette.groupPanels",
  D: "profile.groupDesktop",
};

/** The leader and the keys after it, e.g. "Ctrl+Shift+K G P"; "" without keys or while the leader is off */
export function leaderSequence(id: ActionId): string {
  const keys = LEADER_KEYS[id] ?? ARROW_KEYS[id];
  return keys && shortcut("leader") ? `${shortcut("leader")} ${keys}` : "";
}

/** The keys to show for an action where there is room for one: its shortcut, else its keys in the key menu */
export const actionKeys = (id: ActionId): string => (id in SHORTCUT_LABELS && shortcut(id as ShortcutId)) || leaderSequence(id);

const ARROWS: Record<string, string> = { ArrowLeft: "←", ArrowRight: "→", ArrowUp: "↑", ArrowDown: "↓" };

/** The key in the form of LEADER_KEYS, without modifiers */
function plainKey(e: KeyboardEvent): string | undefined {
  if (ARROWS[e.key]) return ARROWS[e.key];
  // The letter on the key cap, so the menu is right on AZERTY and Turkish F too
  if (/^[a-z]$/i.test(e.key)) return e.key.toUpperCase();
  if (e.key === " ") return "Space";
  // AZERTY types its digits with Shift: the key counts
  const digit = /^(?:Digit|Numpad)([1-9])$/.exec(e.code);
  if (digit && e.key.length === 1) return digit[1];
  if (e.key === ",") return ",";
  // The physical key only where the layout has no Latin letters, or an input method hides the key
  if (e.isComposing || e.key === "Process" || e.key === "Unidentified" || (/^\p{L}+$/u.test(e.key) && !/\p{Script=Latin}/u.test(e.key)))
    return e.code === "Comma" ? "," : /^Key([A-Z])$/.exec(e.code)?.[1];
  return undefined;
}

/**
 * Which of the menu's keys was pressed. The leader's Ctrl+Shift may still be held: that Shift is not part of the key, so
 * a letter that also exists with Shift (pull, push) is not guessed; an arrow counts as the plain one.
 */
export function pressedKey(e: KeyboardEvent, keys: readonly string[]): string | undefined {
  if (e.altKey || e.getModifierState?.("AltGraph")) return undefined;
  const key = plainKey(e);
  if (!key) return undefined;
  const shifted = `Shift+${key}`;
  const held = e.ctrlKey || e.metaKey;
  if (held && e.shiftKey && keys.includes(key) && keys.includes(shifted)) return /[←→↑↓]/.test(key) ? key : undefined;
  return (e.shiftKey ? [shifted, key] : [key]).find((k) => keys.includes(k));
}

/** The letter that runs the action in its own view: the last one of its keys */
export const viewKey = (id: ActionId): string => LEADER_KEYS[id]?.split(" ").at(-1) ?? "";

/** The action of a single key in a view of that group; none while typing in a field, for a held key or with a modifier */
export function viewAction(e: KeyboardEvent, group: string): ActionId | undefined {
  if (e.repeat || e.isComposing || e.ctrlKey || e.metaKey) return undefined;
  if (e.target instanceof Element && e.target.closest("input, textarea, select, [contenteditable]")) return undefined;
  const ids = (Object.keys(LEADER_KEYS) as ActionId[]).filter((id) => LEADER_KEYS[id]!.startsWith(`${group} `));
  const key = pressedKey(e, ids.map(viewKey));
  return key ? ids.find((id) => viewKey(id) === key) : undefined;
}

let frame = 0;
/**
 * A held key repeats faster than a slow tab can be drawn: one step per frame, and repeats that waited behind that work are
 * dropped, so nothing moves on after the key is released.
 */
export function skipRepeat(e: KeyboardEvent): boolean {
  if (e.repeat && (frame || performance.now() - e.timeStamp > 150)) return true;
  frame ||= requestAnimationFrame(() => (frame = 0));
  return false;
}
