<script module lang="ts">
  interface PendingDelete {
    list: Profile[];
    undo: () => void;
  }
  // Outside the component: the delete and its Undo go on while the sidebar is hidden
  let hiddenIds = $state<string[]>([]);
  let pendingDelete: PendingDelete | null = null;
  let flushingDelete: Promise<void> = Promise.resolve();
  let flushHook: (() => Promise<void>) | null = null;
  // Locked from another window or the backend: the delete cannot run anymore, so the item comes back
  $effect.root(() => {
    $effect(() => {
      if (app.vault !== "unlocked") untrack(() => pendingDelete?.undo());
    });
  });
</script>

<script lang="ts">
  import { onDestroy, tick, untrack } from "svelte";
  import {
    api,
    PROFILE_COLORS,
    SERIAL_DATA_BITS,
    SERIAL_DEFAULTS,
    SERIAL_FLOW_CONTROLS,
    SERIAL_PARITIES,
    SERIAL_STOP_BITS,
    splitTags,
    TAG_MAX,
    type Profile,
    type ProfileColor,
    profileInput,
    type ProfileInput,
    type SerialSettings,
  } from "../lib/api";
  import { actionKeys } from "../lib/leaderKeys";
  import { isMac, keyHint, shortcut } from "../lib/settings.svelte";
  import {
    activeTab,
    app,
    beforeLock,
    beforeQuit,
    closeTab,
    COLOR_CLASS,
    ask,
    disconnectProfile,
    forgetRecent,
    launchInNewPane,
    loadProfiles,
    MAX_PANES,
    otherWaiting,
    profileSessions,
    showPane,
    type Pane,
    type Tab,
    openLocal,
    openProfile,
    openSerial,
    profileTarget,
    quickConnect,
    readStore,
    setMultiExec,
    writeStore,
  } from "../lib/app.svelte";
  import { countAgents } from "../lib/agentStatus";
  import { fold } from "../lib/fold";
  import { isRtl, locale, t } from "../lib/i18n.svelte";
  import Rich from "./Rich.svelte";
  import { copyText, dismiss, errorText, toast, toasts, UNDO_MS } from "../lib/toast.svelte";
  import { record, type HistoryType } from "../lib/history.svelte";
  import { creds, identityOf, resolveProfile, usesLogin } from "../lib/credentials.svelte";
  import { getProtocolMeta, isFileProtocol } from "../lib/protocols";
  import ContextMenu, { closedByPress, type MenuItem } from "./ContextMenu.svelte";
  import DragChip from "./DragChip.svelte";
  import GroupDefaultsDialog from "./GroupDefaultsDialog.svelte";
  import GroupPicker from "./GroupPicker.svelte";
  import Icon from "./Icon.svelte";
  import ConfirmDialog from "./ConfirmDialog.svelte";
  import Modal from "./Modal.svelte";
  import ProjectsView from "./ProjectsView.svelte";

  const COLLAPSED_KEY = "xaxa.sidebarCollapsed";
  const SHELLS_KEY = "xaxa.shellsOpen";
  const WIDTH_KEY = "xaxa.sidebarWidth";
  const SORT_KEY = "xaxa.sidebarSort";
  const MIN_WIDTH = 200;
  const MAX_WIDTH = 420;
  const DEFAULT_WIDTH = 256;

  function loadCollapsed(): Record<string, boolean> {
    try {
      const v = JSON.parse(readStore(COLLAPSED_KEY) ?? "{}");
      if (!v || typeof v !== "object" || Array.isArray(v)) return {};
      const out: Record<string, boolean> = {};
      for (const [k, val] of Object.entries(v)) if (typeof val === "boolean") out[k] = val;
      return out;
    } catch {
      return {};
    }
  }

  function loadWidth(): number {
    const raw = readStore(WIDTH_KEY);
    const n = raw !== null ? Number(raw) : NaN;
    return Number.isFinite(n) ? Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round(n))) : DEFAULT_WIDTH;
  }

  let search = $state("");
  let quick = $state("");
  let quickError = $state(false);
  let collapsed = $state<Record<string, boolean>>(loadCollapsed());
  let shellsOpen = $state(readStore(SHELLS_KEY) !== "0");
  /** Multi-selection; the range anchor is the last clicked row button */
  let selectedIds = $state<string[]>([]);
  let anchor: HTMLElement | null = null;
  let width = $state(loadWidth());
  let resizing = $state(false);
  let sortBy = $state<"name" | "recent">(readStore(SORT_KEY) === "recent" ? "recent" : "name");

  const searching = $derived(search.trim().length > 0);
  const narrow = $derived(width < 220);
  const VIEWS = [
    { id: "connections", label: "sidebar.connections", icon: "server" },
    { id: "projects", label: "sidebar.projects", icon: "folder" },
  ] as const;
  /** Agents waiting here and in the tab windows (badge on the Projects segment) */
  const waitingCount = $derived(countAgents(app.tabs).blocked + otherWaiting());

  function setSort(next: "name" | "recent"): void {
    sortBy = next;
    writeStore(SORT_KEY, next);
  }

  function toggleGroup(group: string): void {
    collapsed[group] = !collapsed[group];
    writeStore(COLLAPSED_KEY, JSON.stringify(collapsed));
  }

  function toggleShells(): void {
    shellsOpen = !shellsOpen;
    writeStore(SHELLS_KEY, shellsOpen ? "1" : "0");
  }

  function profileStatus(id: string): "connected" | "connecting" | null {
    const conns = Object.values(app.connections);
    if (conns.some((c) => c.profileId === id && c.status === "connected")) return "connected";
    if (
      conns.some((c) => c.profileId === id && c.status === "connecting") ||
      app.tabs.some((tab) => (tab.req?.profileId === id || tab.ftpReq?.profileId === id || tab.s3Req?.profileId === id || tab.webdavReq?.profileId === id || tab.vncReq?.profileId === id || tab.rdpReq?.profileId === id) && tab.connecting)
    ) {
      return "connecting";
    }
    return null;
  }

  const isSshProfile = (p: Profile): boolean => !p.protocol || p.protocol === "ssh";
  const isFtpProfile = (p: Profile): boolean => isFileProtocol(p.protocol);

  function jumpTitle(jumpId: string): string {
    const target = app.profiles.find((x) => x.id === jumpId)?.name;
    if (target) {
      return t("sidebar.jumpVia", { name: target });
    }
    return t("sidebar.jumpBadge");
  }

  let cancelResize: (() => void) | null = null;
  onDestroy(() => cancelResize?.());

  function startResize(e: PointerEvent): void {
    if (e.button !== 0 || resizing) return;
    e.preventDefault();
    resizing = true;
    const startX = e.clientX;
    const startW = width;
    const dir = isRtl() ? -1 : 1;
    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId) return;
      width = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round(startW + (ev.clientX - startX) * dir)));
    };
    const cleanup = () => {
      resizing = false;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      window.removeEventListener("blur", onUp);
      cancelResize = null;
    };
    const onUp = (ev: PointerEvent | FocusEvent) => {
      if ("pointerId" in ev && ev.pointerId !== e.pointerId) return;
      cleanup();
      writeStore(WIDTH_KEY, String(width));
    };
    cancelResize = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    // Alt+Tab mid-drag: the pointerup goes to another window
    window.addEventListener("blur", onUp);
  }

  function resizeKey(e: KeyboardEvent): void {
    const step = 16;
    const dir = isRtl() ? -1 : 1;
    if (e.key === "ArrowRight") {
      e.preventDefault();
      width = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, width + step * dir));
      writeStore(WIDTH_KEY, String(width));
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      width = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, width - step * dir));
      writeStore(WIDTH_KEY, String(width));
    }
  }
  let menu = $state<{ x: number; y: number; items: MenuItem[]; trigger: HTMLElement | null } | null>(null);
  /** Delete confirmation, only asked when other sessions use the deleted ones as their jump host */
  let deleting = $state<{ list: Profile[]; dependents: Profile[] } | null>(null);
  let moving = $state<Profile[] | null>(null);
  let moveTarget = $state("");
  /** from null: "New group…" (the new session editor opens with the group filled in) */
  let renaming = $state<{ from: string | null; to: string; merge?: boolean } | null>(null);
  let removingGroup = $state<string | null>(null);
  /** Group whose defaults are being edited */
  let defaultsGroup = $state<string | null>(null);
  let bulk = $state<BulkEdit | null>(null);

  // A lock empties app.profiles: menus, dialogs and selections holding profile data close with it
  $effect(() => {
    if (app.vault !== "locked" && app.vault !== "setup") return;
    menu = null;
    deleting = null;
    moving = null;
    renaming = null;
    removingGroup = null;
    defaultsGroup = null;
    bulk = null;
    selectedIds = [];
  });

  const UNGROUPED = "";
  /** Favorites are also listed as a separate group at the top (the profile stays in its own group too) */
  const FAVORITES = "\u0000favorites";

  /** "/" separates nested groups ("Staging/DB"); the data model stays plain text */
  const groupPath = (p: Profile): string => cleanPath(p.group ?? "");
  const cleanPath = (g: string): string =>
    g
      .split("/")
      .map((s) => s.trim())
      .filter(Boolean)
      .join("/");
  /** The group itself and all its subgroups */
  const underGroup = (path: string, g: string): boolean => path === g || path.startsWith(`${g}/`);
  /** Paths of the parent groups ("a/b/c" → "a", "a/b") */
  const ancestors = (path: string): string[] =>
    path.split("/").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("/"));
  const cmpPath = (a: string, b: string): number => {
    const x = a.split("/");
    const y = b.split("/");
    for (let i = 0; i < Math.min(x.length, y.length); i++) {
      const c = x[i].localeCompare(y[i], locale());
      if (c) return c;
    }
    return x.length - y.length;
  };

  const colorLabel = (p: Profile): string => (p.color ? `${p.color} ${t(`profile.color_${p.color}`)}` : "");

  /** Free text plus `color:`, `proto:`, `group:` and `tag:` filters (each matches a part of the value) */
  const matcher = $derived.by(() => {
    const filters: [string, string][] = [];
    const words: string[] = [];
    for (const tok of search.trim().split(/\s+/)) {
      const m = /^(color|proto|group|tag):(.*)$/i.exec(tok);
      if (m) filters.push([m[1].toLowerCase(), fold(m[2])]);
      else if (tok) words.push(tok);
    }
    const q = fold(words.join(" "));
    return (p: Profile): boolean =>
      filters.every(([k, v]) =>
        k === "tag"
          ? (p.tags ?? []).some((tag) => fold(tag).includes(v))
          : fold(k === "color" ? colorLabel(p) : k === "proto" ? (p.protocol ?? "ssh") : groupPath(p)).includes(v),
      ) &&
      fold(
        `${p.name} ${p.protocol ?? "ssh"} ${resolveProfile(p).username}@${p.host} ${p.group ?? ""} ${colorLabel(p)} ${(p.tags ?? []).join(" ")} ${p.notes ?? ""}`,
      ).includes(q);
  });

  const groups = $derived.by(() => {
    const map = new Map<string, Profile[]>();
    const favs: Profile[] = [];
    for (const p of app.profiles) {
      if (hiddenIds.includes(p.id) || (searching && !matcher(p))) continue;
      const g = groupPath(p) || UNGROUPED;
      map.set(g, [...(map.get(g) ?? []), p]);
      // Parent groups without direct profiles also show as headers
      for (const a of ancestors(g)) if (!map.has(a)) map.set(a, []);
      if (p.favorite) favs.push(p);
    }
    const byName = (a: Profile, b: Profile) => a.name.localeCompare(b.name, locale());
    const rank = (p: Profile) => {
      const i = app.recent.indexOf(p.id);
      return i < 0 ? Infinity : i;
    };
    // Recently used: recent ones first, the rest by name (Infinity - Infinity = NaN → by name)
    const order = sortBy === "recent" ? (a: Profile, b: Profile) => rank(a) - rank(b) || byName(a, b) : byName;
    for (const list of [...map.values(), favs]) list.sort(order);
    // Subgroups right below their parent; ungrouped profiles last
    const paths = [...map.keys()].sort((a, b) => (a === UNGROUPED ? 1 : b === UNGROUPED ? -1 : cmpPath(a, b)));
    const sections = paths.map((path) => ({
      path,
      depth: ancestors(path).length,
      list: map.get(path)!,
      total:
        path === UNGROUPED
          ? map.get(path)!.length
          : paths.filter((o) => underGroup(o, path)).reduce((n, o) => n + map.get(o)!.length, 0),
    }));
    return favs.length && !searching ? [{ path: FAVORITES, depth: 0, list: favs, total: favs.length }, ...sections] : sections;
  });

  /** Rows on screen: search-matching and not inside a collapsed group (a lone Ungrouped list has no header to collapse) */
  const visibleIds = $derived(
    new Set(
      groups
        .filter(
          (s) =>
            searching ||
            (!ancestors(s.path).some((a) => collapsed[a]) &&
              (!collapsed[s.path] || (groups.length === 1 && s.path === UNGROUPED))),
        )
        .flatMap((s) => s.list.map((p) => p.id)),
    ),
  );
  // Rows leaving the screen (search, collapse, delete) leave the selection, so bulk actions never hit hidden rows
  $effect(() => {
    if (selectedIds.some((id) => !visibleIds.has(id))) selectedIds = selectedIds.filter((id) => visibleIds.has(id));
  });
  const selectedProfiles = $derived(app.profiles.filter((p) => selectedIds.includes(p.id) && visibleIds.has(p.id)));
  const inGroup = (g: string) => app.profiles.filter((p) => underGroup(groupPath(p), g));
  const rowsOf = (el: HTMLElement) => [...(el.closest("nav")?.querySelectorAll<HTMLElement>("[data-row]") ?? [])];

  function selectRow(e: MouseEvent | KeyboardEvent, row: HTMLElement): void {
    const id = row.dataset.id ?? "";
    if (e.shiftKey) {
      // The range follows visible order; duplicate rows in Favorites count once
      const rows = rowsOf(row);
      const b = rows.indexOf(row);
      const a = anchor && rows.includes(anchor) ? rows.indexOf(anchor) : b;
      selectedIds = [...new Set(rows.slice(Math.min(a, b), Math.max(a, b) + 1).map((r) => r.dataset.id ?? ""))];
      if (a === b) anchor = row;
      return;
    }
    if (e.ctrlKey || e.metaKey) {
      selectedIds = selectedIds.includes(id) ? selectedIds.filter((x) => x !== id) : [...selectedIds, id];
    } else {
      selectedIds = [id];
    }
    anchor = row;
  }

  /**
   * Saves a change for many profiles one by one (change null = nothing to do for that one), then refreshes the list once.
   * A failed save does not stop the rest; a partial result is reported as "X of N updated".
   */
  function saveMany(
    list: Profile[],
    change: (p: Profile) => Partial<ProfileInput> | null,
    done: (count: number) => string,
  ): Promise<Set<string>> {
    const run = saving.then(() => saveEach(list, change, done));
    saving = run.catch(() => {});
    return run;
  }
  /** A save replaces the whole profile: the next action waits for the one before it and its reload */
  let saving: Promise<unknown> = Promise.resolve();

  async function saveEach(
    list: Profile[],
    change: (p: Profile) => Partial<ProfileInput> | null,
    done: (count: number) => string,
  ): Promise<Set<string>> {
    const saved = new Set<string>();
    let count = 0;
    let error: unknown = null;
    for (const { id } of list) {
      // As it is now: `list` may be older than another action or a sync
      const p = app.profiles.find((x) => x.id === id);
      const c = p && change(p);
      if (!c) continue;
      count++;
      try {
        await api.profileSave({ ...profileInput(p), ...c });
        saved.add(id);
      } catch (e) {
        error ??= e;
      }
    }
    if (!count) return saved;
    if (error === null) toast(done(saved.size), "success");
    else if (saved.size) toast(t("sidebar.updatedPartial", { done: saved.size, count, error: errorText(error) }), "error");
    else toast(errorText(error), "error");
    await loadProfiles();
    return saved;
  }

  /** Leaving every group: what the profile inherited (login, jump host and SSH keepalive) becomes its own */
  function ownDefaults(p: Profile): Partial<ProfileInput> {
    const r = resolveProfile(p);
    const i = identityOf(p);
    const ssh = (p.protocol ?? "ssh") === "ssh";
    return {
      ...(i && !p.identityId && { identityId: i.id }),
      ...(r.username !== p.username && { username: r.username }),
      ...((ssh || p.protocol === "vnc" || p.protocol === "rdp") && r.jumpProfileId !== p.jumpProfileId && { jumpProfileId: r.jumpProfileId }),
      ...(ssh && r.keepaliveSecs !== p.keepaliveSecs && { keepaliveSecs: r.keepaliveSecs }),
    };
  }

  /** The fields ownDefaults changes, with the values they had (undo puts them back) */
  function ownBefore(p: Profile): Partial<ProfileInput> {
    return Object.fromEntries(Object.keys(ownDefaults(p)).map((k) => [k, p[k as keyof ProfileInput] ?? null]));
  }

  /** False when some of the sessions could not be saved */
  async function setGroup(
    list: Profile[],
    group: string | ((p: Profile) => string),
    done?: string,
    type: HistoryType = "group.move",
    name = typeof group === "string" ? group : "",
    defaults?: { from: string; to: string },
  ): Promise<boolean> {
    const target = (p: Profile) => (typeof group === "string" ? group : group(p)).trim() || null;
    // Read now: removing a group deletes the defaults its sessions take along
    const plan = new Map(list.map((p) => [p.id, { to: target(p), own: ownDefaults(p), before: ownBefore(p) }]));
    // History restores each profile's old group and the fields leaving it copied in
    const moves: { id: string; group: string | null; before?: Partial<ProfileInput> }[] = [];
    const saved = await saveMany(
      list,
      (p) => {
        const { to, own, before } = plan.get(p.id)!;
        if ((p.group?.trim() || null) === to) return null;
        moves.push({ id: p.id, group: p.group ?? null, ...(!to && { before }) });
        return { group: to, ...(!to && own) };
      },
      (count) => done ?? t("sidebar.moved", { count }),
    );
    const doneMoves = moves.filter((m) => saved.has(m.id));
    const all = doneMoves.length === moves.length;
    if (doneMoves.length) record(type, name, { count: doneMoves.length, restore: { kind: "groups", moves: doneMoves, ...(all && defaults && { defaults }) } });
    return all;
  }

  const updated = (count: number): string => t("sidebar.updated", { count });

  async function setColor(list: Profile[], color: ProfileColor | null): Promise<void> {
    await saveMany(list, (p) => ((p.color ?? null) === color ? null : { color }), updated);
  }

  async function setFavorite(list: Profile[], favorite: boolean): Promise<void> {
    await saveMany(list, (p) => (!!p.favorite === favorite ? null : { favorite }), updated);
  }

  function colorItems(list: Profile[]): MenuItem[] {
    return [
      { icon: "x", label: t("profile.colorNone"), run: () => void setColor(list, null) },
      ...PROFILE_COLORS.map((c): MenuItem => ({
        icon: "dot",
        label: t(`profile.color_${c}`),
        swatch: COLOR_CLASS[c],
        run: () => void setColor(list, c),
      })),
    ];
  }

  /** Every tag in use, case-insensitively unique (first spelling wins), sorted */
  const allTags = $derived.by(() => {
    const seen = new Map<string, string>();
    for (const p of app.profiles) for (const tag of p.tags ?? []) if (!seen.has(tag.toLowerCase())) seen.set(tag.toLowerCase(), tag);
    return [...seen.values()].sort((a, b) => a.localeCompare(b, locale()));
  });
  const hasTag = (p: Profile, tag: string): boolean => (p.tags ?? []).some((x) => x.toLowerCase() === tag.toLowerCase());

  /** Adds `add` and drops `remove` (case-insensitive); null when nothing changes */
  function retag(p: Profile, add: string[], remove: string[]): Partial<ProfileInput> | null {
    const drop = new Set(remove.map((x) => x.toLowerCase()));
    const tags = (p.tags ?? []).filter((x) => !drop.has(x.toLowerCase()));
    for (const tag of add) if (!tags.some((x) => x.toLowerCase() === tag.toLowerCase())) tags.push(tag);
    const same = tags.length === (p.tags ?? []).length && tags.every((x, i) => x === p.tags?.[i]);
    return same ? null : { tags };
  }

  /** Each existing tag toggles on all of `list`: checked = every profile has it (click removes it), otherwise adds it */
  function tagItems(list: Profile[]): MenuItem[] {
    return [
      ...allTags.map((tag): MenuItem => {
        const all = list.every((p) => hasTag(p, tag));
        return {
          icon: all ? "check" : "plus",
          label: tag,
          run: () => void saveMany(list, (p) => (all ? retag(p, [], [tag]) : retag(p, [tag], [])), updated),
        };
      }),
      {
        icon: "pencil",
        label: t("sidebar.tagsEdit"),
        sep: allTags.length > 0,
        run: () => {
          startBulk(list);
          if (bulk) bulk.on.tagsAdd = true;
        },
      },
    ];
  }

  // ---- Copy, open, live sessions ----
  /** Quotes a shell argument only when needed */
  const shq = (s: string): string => (/^[\w@%+=:,./~-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);
  const hostPort = (p: Profile): string => `${p.username ? `${p.username}@` : ""}${p.host.includes(":") ? `[${p.host}]` : p.host}:${p.port}`;
  /** The jump host as connections use it: inherited group jump and identity/group-default usernames applied */
  function jumpOf(p: Profile): Profile | undefined {
    const j = p.jumpProfileId && app.profiles.find((x) => x.id === p.jumpProfileId);
    return j ? resolveProfile(j) : undefined;
  }

  function sshCommand(raw: Profile): string {
    const p = resolveProfile(raw);
    const jump = jumpOf(p);
    const dest = `${p.username ? `${p.username}@` : ""}${p.host}`;
    return [
      "ssh",
      "-p",
      String(p.port),
      ...(p.auth === "key" && p.keyPath ? ["-i", shq(p.keyPath)] : []),
      // Usernames may hold any printable text (an imported config or vault): quoted so a paste cannot run it
      ...(jump ? ["-J", shq(hostPort(jump))] : []),
      // A leading "-" would make ssh read the destination as an option (-oProxyCommand=…)
      ...(dest.startsWith("-") ? ["--"] : []),
      shq(dest),
    ].join(" ");
  }

  /** OpenSSH config blocks for the SSH profiles (passwords are never part of it) */
  function sshConfig(list: Profile[]): string {
    const quote = (s: string) => (/\s/.test(s) ? `"${s}"` : s);
    return list
      .filter(isSshProfile)
      .map(resolveProfile)
      .map((p) => {
        const jump = jumpOf(p);
        return [
          `Host ${p.name.trim().replace(/[\s*?!,]+/g, "-")}`,
          `  HostName ${p.host}`,
          `  Port ${p.port}`,
          p.username && `  User ${p.username}`,
          p.auth === "key" && p.keyPath && `  IdentityFile ${quote(p.keyPath)}`,
          jump && `  ProxyJump ${hostPort(jump)}`,
          p.forwardAgent && "  ForwardAgent yes",
          p.keepaliveSecs && `  ServerAliveInterval ${p.keepaliveSecs}`,
        ]
          .filter(Boolean)
          .join("\n");
      })
      .join("\n\n")
      .concat("\n");
  }

  const copy = (text: string, target?: string) => copyText(text, t("sidebar.copied"), "app", target);

  /** Above this many logins at once the user is asked */
  const MANY = 10;
  async function openEach(list: Profile[]): Promise<void> {
    if (list.length > MANY) {
      const title = t("sidebar.openManyTitle", { count: list.length });
      if (!(await ask<boolean>({ type: "confirm", title, body: t("sidebar.openManyBody"), action: t("sidebar.connectAll") }))) return;
    }
    for (const p of list) void openProfile(p, "ssh");
  }

  const tileable = (list: Profile[]): Profile[] => list.filter((p) => isSshProfile(p) || p.protocol === "telnet");

  /** SSH and Telnet profiles side by side in one tab with broadcast input on; the tab itself is the first SSH profile's */
  async function openTiled(list: Profile[]): Promise<void> {
    const all = tileable(list);
    const first = all.find(isSshProfile);
    if (!first) return;
    const open = [first, ...all.filter((p) => p !== first)].slice(0, MAX_PANES);
    const out = list.filter((p) => !open.includes(p));
    if (out.length) {
      const names = out.slice(0, 5).map((p) => p.name).join(", ") + (out.length > 5 ? ", …" : "");
      toast(t("sidebar.tiledLeftOut", { count: out.length, names }), "info", 10_000);
    }
    const opening = [openProfile(first, "ssh")];
    const tab = activeTab();
    if (!tab) return;
    for (const p of open.slice(1)) opening.push(launchInNewPane(tab, isSshProfile(p) ? { kind: "ssh", profile: p } : { kind: "telnet", profile: p }));
    const before = app.multiExec;
    setMultiExec(true);
    await Promise.allSettled(opening);
    // None of them connected (a lock keeps the tab with its reason): neither the tab nor broadcast input stays for the next terminals
    if (app.vault === "unlocked" && !tab.connId && !tab.connecting && !tab.panes.some((p) => p.source || p.connecting)) closeTab(tab.id, false);
    if (!before && !app.tabs.includes(tab) && !app.tabs.some((x) => x.panes.some((p) => p.joined))) app.multiExec = false;
  }

  // ---- Bulk edit: only ticked fields are applied ----
  type BulkField = "username" | "keyPath" | "jump" | "keepalive" | "agent" | "autoLog" | "tagsAdd" | "tagsRemove";
  interface BulkEdit {
    list: Profile[];
    on: Record<BulkField, boolean>;
    username: string;
    keyPath: string;
    jump: string;
    keepalive: string;
    agent: boolean;
    autoLog: boolean;
    /** Comma-separated */
    tagsAdd: string;
    tagsRemove: string;
  }

  function startBulk(list: Profile[]): void {
    bulk = {
      list,
      on: { username: false, keyPath: false, jump: false, keepalive: false, agent: false, autoLog: false, tagsAdd: false, tagsRemove: false },
      username: "",
      keyPath: "",
      jump: "",
      keepalive: "",
      agent: true,
      autoLog: true,
      tagsAdd: "",
      tagsRemove: "",
    };
  }

  /** A jump host can't use a jump itself */
  const jumpChoices = $derived(app.profiles.filter((p) => isSshProfile(p) && !p.jumpProfileId && !hiddenIds.includes(p.id)));

  const bulkError = $derived.by(() => {
    if (!bulk) return null;
    if (bulk.on.username && !bulk.username.trim()) return t("profile.usernameRequired");
    if (bulk.on.keyPath && !bulk.keyPath.trim()) return t("profile.keyFileRequired");
    const k = bulk.keepalive.trim();
    if (bulk.on.keepalive && k && !(/^\d+$/.test(k) && (Number(k) === 0 || (Number(k) >= 5 && Number(k) <= 3600))))
      return t("profile.keepaliveRange");
    if (bulk.on.tagsAdd && splitTags(bulk.tagsAdd).some((x) => x.length > TAG_MAX)) return t("profile.tagTooLong", { max: TAG_MAX });
    return null;
  });

  function submitBulk(e: SubmitEvent): void {
    e.preventDefault();
    if (!bulk || bulkError || !Object.values(bulk.on).some(Boolean)) return;
    const b = $state.snapshot(bulk);
    bulk = null;
    // An S3 "user name" is its access key, and an identity brings its own login
    const takesUser = (p: Profile) => usesLogin(p.protocol) && !identityOf(p);
    const skipped = b.on.username ? b.list.filter((p) => !takesUser(p)).length : 0;
    if (skipped) toast(t("sidebar.usernameSkipped", { count: skipped }), "info");
    const change = (p: Profile): Partial<ProfileInput> | null => {
      const ssh = isSshProfile(p);
      const c: Partial<ProfileInput> = {};
      if (b.on.username && takesUser(p)) c.username = b.username.trim();
      if (ssh && b.on.keyPath) Object.assign(c, { auth: "key", keyPath: b.keyPath.trim() });
      if (ssh && b.on.jump && p.id !== b.jump) c.jumpProfileId = b.jump || null;
      if (ssh && b.on.keepalive) c.keepaliveSecs = b.keepalive.trim() ? Number(b.keepalive.trim()) : null;
      if (ssh && b.on.agent) c.forwardAgent = b.agent;
      if (!isFtpProfile(p) && b.on.autoLog) c.autoLog = b.autoLog;
      if (b.on.tagsAdd || b.on.tagsRemove)
        Object.assign(c, retag(p, b.on.tagsAdd ? splitTags(b.tagsAdd) : [], b.on.tagsRemove ? splitTags(b.tagsRemove) : []));
      return Object.keys(c).length ? c : null;
    };
    void saveMany(b.list, change, updated).then((saved) => {
      // The form comes back for the sessions that could not be saved
      const failed = new Set(b.list.filter((p) => change(p) && !saved.has(p.id)).map((p) => p.id));
      if (failed.size && !bulk && app.vault === "unlocked") bulk = { ...b, list: app.profiles.filter((p) => failed.has(p.id)) };
    });
  }

  function submitMove(e: SubmitEvent): void {
    e.preventDefault();
    if (!moving) return;
    const list = moving;
    moving = null;
    void setGroup(list, moveTarget);
  }

  /** When the merge question came up: it takes the place of Save, so a double click or second Enter must not answer it */
  let mergeAskedAt = -Infinity;

  function submitRename(e: SubmitEvent): void {
    e.preventDefault();
    if (!renaming || (renaming.merge && performance.now() - mergeAskedAt < 400)) return;
    const { from } = renaming;
    const to = cleanPath(renaming.to);
    if (!to) return;
    if (from === null) {
      renaming = null;
      app.editor = { profile: null, draft: { group: to } };
      return;
    }
    if (to === from) {
      renaming = null;
      return;
    }
    // Renaming onto an existing group merges both: asked once
    if (!renaming.merge && app.profiles.some((p) => underGroup(groupPath(p), to) && !underGroup(groupPath(p), from))) {
      renaming.merge = true;
      mergeAskedAt = performance.now();
      return;
    }
    renaming = null;
    // Undo moves the defaults back too, unless the new name had its own: the two cannot be told apart then
    const withDefaults = Object.keys(creds.groupDefaults);
    const tookDefaults = withDefaults.some((k) => underGroup(k, from)) && !withDefaults.some((k) => underGroup(k, to) && !underGroup(k, from));
    const moveDefaults = groupDefaultsMover(from, to);
    // Subgroups move to the new prefix too ("Staging/DB" → "Test/DB")
    void setGroup(
      inGroup(from),
      (p) => to + groupPath(p).slice(from.length),
      t("sidebar.groupRenamed", { name: to }),
      "group.rename",
      `${from} → ${to}`,
      tookDefaults ? { from, to } : undefined,
    ).then(moveDefaults);
  }

  function removeGroup(): void {
    if (removingGroup === null) return;
    const g = removingGroup;
    removingGroup = null;
    void setGroup(inGroup(g), "", t("sidebar.groupRemoved", { name: g }), "group.remove", g).then(groupDefaultsMover(g, ""));
  }

  /**
   * Group defaults follow a rename and go with a removal (`to` = ""): called with the result of setGroup, as a session left
   * behind still inherits them
   */
  function groupDefaultsMover(from: string, to: string): (all: boolean) => void {
    const any = Object.keys(creds.groupDefaults).some((k) => underGroup(k, from));
    return (all) => {
      if (any && all) api.groupDefaultsMove(from, to).then(loadProfiles, (e) => toast(errorText(e), "error"));
    };
  }

  // ---- Drag and drop: dropping a row (or the selection) on a group header changes its group ----
  // No HTML5 DnD: Tauri's file drop support disables it on Windows (WebView2) (see FilePane)
  const DRAG_THRESHOLD = 4;
  let press: { x: number; y: number; pointer: number; id: string } | null = null;
  let drag = $state<{ x: number; y: number; list: Profile[] } | null>(null);
  let dropGroup = $state<string | null>(null);
  let suppressClick = false;

  // jsdom has no elementFromPoint: fall back to the event target
  function groupAt(e: PointerEvent): string | null {
    const el = document.elementFromPoint
      ? document.elementFromPoint(e.clientX, e.clientY)
      : e.target instanceof Element ? e.target : null;
    const h = el?.closest<HTMLElement>("[data-drop-group], [data-drop-favorites], [data-row-drop-group], [data-row-drop-favorites]");
    if (!h) return null;
    if (h.hasAttribute("data-drop-favorites") || h.hasAttribute("data-row-drop-favorites")) return FAVORITES;
    return h.dataset.dropGroup ?? h.dataset.rowDropGroup ?? null;
  }

  function endDrag(): void {
    press = null;
    drag = null;
    dropGroup = null;
  }

  function onWindowPointerMove(e: PointerEvent): void {
    if (!press || e.pointerId !== press.pointer) return;
    if (e.pointerType === "mouse" && !(e.buttons & 1)) return endDrag();
    if (!drag) {
      if (Math.hypot(e.clientX - press.x, e.clientY - press.y) < DRAG_THRESHOLD) return;
      const id = press.id;
      const list = selectedIds.includes(id) ? selectedProfiles : app.profiles.filter((p) => p.id === id);
      if (!list.length) return endDrag();
      drag = { x: e.clientX, y: e.clientY, list };
    }
    drag.x = e.clientX;
    drag.y = e.clientY;
    dropGroup = groupAt(e);
  }

  function onWindowPointerUp(e: PointerEvent): void {
    if (!press || e.pointerId !== press.pointer) return;
    const d = drag;
    const target = d ? groupAt(e) : null;
    endDrag();
    if (!d) return;
    // The click that follows the drop must not change the selection
    suppressClick = true;
    setTimeout(() => (suppressClick = false));
    // Dropping on Favorites pins the rows (they keep their group)
    if (target === FAVORITES) void setFavorite(d.list, true);
    else if (target !== null) void setGroup(d.list, target);
  }

  function onWindowKeydown(e: KeyboardEvent): void {
    if (e.key !== "Escape" || !drag) return;
    e.preventDefault();
    e.stopPropagation();
    endDrag();
  }

  // ---- Serial port ----
  // Suggestions only: any rate the adapter accepts can be typed (custom and >921600 rates for USB adapters)
  const BAUDS = [1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600, 1000000, 1500000, 2000000, 3000000];
  let serialOpen = $state(false);
  let serialPorts = $state<string[]>([]);
  let serialPort = $state("");
  /** The device was typed or chosen by the user: the list never replaces it */
  let serialTyped = false;
  let serialBaud = $state(115200);
  const serialLine = $state<SerialSettings>({ ...SERIAL_DEFAULTS });
  let serialLoading = $state(false);

  async function loadSerialPorts(): Promise<void> {
    serialLoading = true;
    try {
      serialPorts = await api.serialPorts();
      if (!serialPort || (!serialTyped && !serialPorts.includes(serialPort))) {
        serialPort = serialPorts[0] ?? "";
        serialTyped = false;
      }
    } catch (e) {
      serialPorts = [];
      toast(errorText(e), "error");
    } finally {
      serialLoading = false;
    }
  }

  /** One device can have two names: a by-id link on Linux, tty.* and cu.* on macOS */
  const serialDevices = $derived(
    serialPorts.filter((p) => !p.startsWith("/dev/serial/") && !(p.startsWith("/dev/tty.") && serialPorts.includes(p.replace("tty.", "cu.")))).length,
  );

  function showSerial(): void {
    serialOpen = true;
    void loadSerialPorts();
  }

  function connectSerial(e: SubmitEvent): void {
    e.preventDefault();
    const baud = Math.trunc(Number(serialBaud));
    if (!serialPort.trim() || !(baud >= 1)) return;
    openSerial(serialPort.trim(), baud, { ...serialLine });
    serialOpen = false;
  }

  /** Down (and Enter on the view switch) goes to the first row of the list, or its search while it is empty */
  function intoList(e: KeyboardEvent): void {
    const row =
      undoScope?.querySelector<HTMLElement>("nav :is([data-header], [data-row], [data-inactive-project])") ??
      undoScope?.querySelector<HTMLElement>("#sessions-search, #projects-filter");
    if (!row || row === e.target) return;
    e.preventDefault();
    row.focus();
  }

  function submitQuick(e: SubmitEvent): void {
    e.preventDefault();
    if (!quick.trim()) return;
    quickError = !quickConnect(quick);
    if (!quickError) quick = "";
  }

  /** Right-click, the "…" button and the keyboard all act on the selection when the row is part of it */
  const targetsOf = (p: Profile): Profile[] =>
    selectedProfiles.length > 1 && selectedIds.includes(p.id) ? selectedProfiles : [p];

  function openMenu(p: Profile, x: number, y: number, trigger: HTMLElement | null = null): void {
    const list = targetsOf(p);
    const allFav = list.every((q) => q.favorite);
    const favItem: MenuItem = {
      icon: "star",
      label: t(allFav ? "sidebar.unfavorite" : "sidebar.favorite"),
      run: () => void setFavorite(list, !allFav),
    };
    const colorItem: MenuItem = { icon: "palette", label: t("profile.color"), children: colorItems(list) };
    const groupItems: MenuItem[] = [
      {
        icon: "arrow-right",
        label: list.length > 1 ? t("sidebar.moveToGroupCount", { count: list.length }) : t("sidebar.moveToGroup"),
        sep: true,
        run: () => {
          moveTarget = "";
          moving = list;
        },
      },
      ...(list.some((q) => q.group?.trim())
        ? [{ icon: "x", label: t("sidebar.removeFromGroup"), run: () => void setGroup(list, "") } satisfies MenuItem]
        : []),
    ];
    if (list.length > 1) {
      const ssh = list.filter(isSshProfile);
      menu = {
        x,
        y,
        trigger,
        items: [
          {
            icon: "plug",
            label: t("sidebar.openAll"),
            children: [
              { icon: "plus", label: t("sidebar.openEachTab"), run: () => void openEach(list) },
              { icon: "layout-grid", label: t("sidebar.openTiled"), disabled: !ssh.length || tileable(list).length < 2, run: () => void openTiled(list) },
            ],
          },
          colorItem,
          { icon: "tag", label: t("profile.tags"), children: tagItems(list) },
          favItem,
          { icon: "pencil", label: t("sidebar.bulkEdit"), run: () => startBulk(list) },
          { icon: "copy", label: t("sidebar.copySshConfig"), disabled: !ssh.length, run: () => void copy(sshConfig(list)) },
          ...groupItems,
          { icon: "trash", label: t("sidebar.deleteCount", { count: list.length }), danger: true, sep: true, keys: "Delete", run: () => askDelete(list) },
        ],
      };
      return;
    }
    const meta = getProtocolMeta(p.protocol);
    const connectItems: MenuItem[] = meta.canSftp
      ? [
          { icon: "terminal", label: t("sidebar.sshTerminal"), keys: "Enter", run: () => openProfile(p, "ssh") },
          { icon: "sftp", label: "SFTP", run: () => openProfile(p, "sftp") },
        ]
      : [{ icon: meta.icon, label: meta.label, keys: "Enter", run: () => openProfile(p, "ssh") }];
    const live = profileSessions(p.id);
    const liveItems: MenuItem[] = live.length
      ? [
          { icon: "arrow-right", label: t("sidebar.goToSession"), run: () => goTo(live[0]) },
          { icon: "unplug", label: t("sidebar.disconnect"), run: () => void disconnectProfile(p.id) },
        ]
      : [];
    const sshItems: MenuItem[] = isSshProfile(p)
      ? [{ icon: "copy", label: t("sidebar.copySshCommand"), run: () => void copy(sshCommand(p), p.name) }]
      : [];
    menu = {
      x,
      y,
      trigger,
      items: [
        ...connectItems,
        ...liveItems,
        { icon: "pencil", label: t("sidebar.edit"), sep: true, keys: "F2", run: () => (app.editor = { profile: p }) },
        { icon: "copy", label: t("sidebar.duplicate"), keys: "Ctrl+D", run: () => duplicate(p) },
        favItem,
        colorItem,
        ...sshItems,
        { icon: "copy", label: t("sidebar.copyHost"), run: () => void copy(p.host, p.name) },
        ...groupItems,
        { icon: "trash", label: t("common.delete"), danger: true, sep: true, keys: "Delete", run: () => askDelete([p]) },
      ],
    };
  }

  function goTo({ tab, pane }: { tab: Tab; pane?: Pane }): void {
    app.activeId = tab.id;
    if (pane) showPane(tab, pane);
    app.focusSeq++;
  }

  /** Profiles under a header: the favorites, the ungrouped ones or a group with its subgroups */
  const membersOf = (group: string): Profile[] =>
    (group === FAVORITES
      ? app.profiles.filter((p) => p.favorite)
      : group === UNGROUPED
        ? app.profiles.filter((p) => !groupPath(p))
        : inGroup(group)
    ).filter((p) => !hiddenIds.includes(p.id));

  function openGroupMenu(group: string, x: number, y: number, trigger: HTMLElement | null = null): void {
    const editable = group !== FAVORITES && group !== UNGROUPED;
    const members = membersOf(group);
    const anyOpen = groups.some((s) => !collapsed[s.path]);
    const groupOnly: MenuItem[] = editable
      ? [
          { icon: "palette", label: t("sidebar.colorAll"), children: colorItems(members) },
          { icon: "plus", label: t("sidebar.newSessionInGroup"), run: () => (app.editor = { profile: null, draft: { group } }) },
          { icon: "sliders", label: t("sidebar.groupDefaults"), run: () => (defaultsGroup = group) },
        ]
      : [];
    const manage: MenuItem[] = editable
      ? [
          { icon: "pencil", label: t("sidebar.renameGroup"), sep: true, run: () => (renaming = { from: group, to: group }) },
          { icon: "trash", label: t("sidebar.removeGroup"), danger: true, run: () => (removingGroup = group) },
        ]
      : [];
    menu = {
      x,
      y,
      trigger,
      items: [
        { icon: "plug", label: t("sidebar.connectAll"), disabled: !members.length, run: () => void openEach(members) },
        {
          icon: "list-checks",
          label: t("sidebar.selectAll"),
          run: () => {
            // The group and its subgroups open, so the selection stays on screen
            for (const k of Object.keys(collapsed)) if (underGroup(k, group)) delete collapsed[k];
            writeStore(COLLAPSED_KEY, JSON.stringify(collapsed));
            selectedIds = members.filter((p) => visibleIds.has(p.id)).map((p) => p.id);
          },
        },
        ...groupOnly,
        { icon: "folder-plus", label: t("sidebar.newGroup"), run: () => (renaming = { from: null, to: editable ? `${group}/` : "" }) },
        {
          icon: anyOpen ? "chevron-right" : "chevron-down",
          label: t(anyOpen ? "sidebar.collapseAll" : "sidebar.expandAll"),
          sep: true,
          run: () => {
            collapsed = anyOpen ? Object.fromEntries(groups.map((s) => [s.path, true])) : {};
            writeStore(COLLAPSED_KEY, JSON.stringify(collapsed));
          },
        },
        ...manage,
      ],
    };
  }

  function closeMenu(): void {
    menu?.trigger?.focus();
    menu = null;
  }

  /** The copy opens unsaved in the editor: the vault password/TOTP is not copied, so the user can enter it */
  function duplicate(p: Profile): void {
    const { id: _, hasSecret, hasTotp, hasProxySecret, hasEmbeddedKey, ...rest } = p;
    app.editor = { profile: null, draft: { ...rest, name: t("sidebar.copyName", { name: p.name }).slice(0, 100) } };
    if (hasSecret || hasTotp || hasProxySecret || hasEmbeddedKey) toast(t("sidebar.duplicateNoSecret"), "info");
  }

  // ---- Delete with Undo: rows hide at once, the real delete runs when the Undo toast expires ----

  /** Other sessions using a deleted one as their jump host would block the delete: asked first, listing them */
  function askDelete(list: Profile[]): void {
    const ids = new Set(list.map((p) => p.id));
    const dependents = app.profiles.filter(
      (p) => !ids.has(p.id) && !hiddenIds.includes(p.id) && !!p.jumpProfileId && ids.has(p.jumpProfileId),
    );
    if (dependents.length) deleting = { list, dependents };
    else deleteProfiles(list);
  }

  function deleteProfiles(list: Profile[]): void {
    // shortcut: one pending delete at a time; a new delete commits the previous one at once
    void flushDelete();
    const ids = list.map((p) => p.id);
    // The focused row goes away: focus moves to its neighbour instead of <body>
    const rows = [...(undoScope?.querySelectorAll<HTMLElement>("[data-row]") ?? [])];
    const gone = (r: HTMLElement) => ids.includes(r.dataset.id ?? "");
    const at = Math.max(rows.indexOf((menu?.trigger ?? document.activeElement) as HTMLElement), rows.findIndex(gone));
    const neighbour = rows.slice(at).find((r) => !gone(r)) ?? rows.slice(0, Math.max(at, 0)).filter((r) => !gone(r)).at(-1);
    void tick().then(() => {
      if (document.activeElement === document.body) (neighbour ?? undoScope?.querySelector<HTMLElement>("[data-header]"))?.focus();
    });
    hiddenIds = [...hiddenIds, ...ids];
    selectedIds = selectedIds.filter((id) => !ids.includes(id));
    const entry: PendingDelete = {
      list,
      undo: () => {
        if (pendingDelete !== entry) return;
        pendingDelete = null;
        for (const x of toasts.filter((x) => x.action?.run === entry.undo)) dismiss(x.id);
        hiddenIds = hiddenIds.filter((id) => !ids.includes(id));
      },
    };
    pendingDelete = entry;
    toast(
      list.length > 1 ? t("sidebar.deletedMany", { count: list.length }) : t("sidebar.deleted", { name: list[0].name }),
      "info",
      UNDO_MS,
      { label: t("sidebar.undo"), run: entry.undo },
      // The toast's timer (paused while hovered or focused) decides when the delete runs
      () => void commitDelete(entry),
    );
  }

  function flushDelete(): Promise<void> {
    const entry = pendingDelete;
    if (!entry) return flushingDelete;
    flushingDelete = flushingDelete.then(() => commitDelete(entry));
    return flushingDelete;
  }

  async function commitDelete(entry: PendingDelete): Promise<void> {
    if (pendingDelete === entry) pendingDelete = null;
    // Undo no longer works: its toast goes
    for (const x of toasts.filter((x) => x.action?.run === entry.undo)) dismiss(x.id);
    // The backend deletes the password/TOTP with the profile; not deleted separately (so a rejected jump host keeps its password).
    // In bulk delete, a jump host is deleted after the profiles that use it.
    const order: Profile[] = [];
    let rest = entry.list;
    while (rest.length) {
      const free = rest.filter((p) => !rest.some((o) => o.jumpProfileId === p.id));
      // The backend prevents cycles; if one happens anyway, the rest are tried in turn
      const next = free.length ? free : rest;
      order.push(...next);
      rest = rest.filter((p) => !next.includes(p));
    }
    let error = "";
    let done = 0;
    for (const p of order) {
      try {
        await api.profileDelete(p.id);
        done++;
        record("profile.delete", p.name, { target: `${p.host}:${p.port}`, restore: { kind: "profile", id: p.id } });
        forgetRecent(p.id);
      } catch (e) {
        error ||= order.length > 1 ? t("session.labeledError", { label: p.name, error: errorText(e) }) : errorText(e);
      }
    }
    // The rows come back; the reload drops the ones already deleted
    if (error) toast(order.length > 1 ? t("sidebar.deletedPartial", { done, count: order.length, error }) : error, "error");
    await loadProfiles();
    const ids = entry.list.map((p) => p.id);
    hiddenIds = hiddenIds.filter((id) => !ids.includes(id));
  }

  // Quitting and locking commit it, also while the sidebar is hidden: the hook stays until the next sidebar's replaces it
  for (const hooks of [beforeQuit, beforeLock]) {
    if (flushHook) hooks.delete(flushHook);
    hooks.add(flushDelete);
  }
  flushHook = flushDelete;

  /**
   * Ctrl/Cmd+Z in this panel (or with focus lost after the deleted row went) undoes the pending delete. Not from the
   * terminal or other views; text fields keep their own undo.
   */
  let undoScope: HTMLElement | undefined = $state();
  function undoKey(e: KeyboardEvent): void {
    if (!pendingDelete || e.key.toLowerCase() !== "z" || !(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey) return;
    if (!(e.target instanceof Element)) return;
    if (e.target !== document.body && !undoScope?.contains(e.target)) return;
    if (e.target.closest("input, textarea, select, [contenteditable='true']")) return;
    e.preventDefault();
    pendingDelete.undo();
  }

  function confirmDelete(): void {
    if (!deleting) return;
    const { list, dependents } = deleting;
    deleting = null;
    deleteProfiles([...list, ...dependents]);
  }

  function rowTarget(p: Profile): string {
    const full = profileTarget(p);
    const user = resolveProfile(p).username.trim().toLowerCase();
    const name = p.name.trim().toLowerCase();
    if (user && (name === user || name.replace(/\s+/g, "-") === user) && full.toLowerCase().startsWith(`${user}@`)) {
      return full.slice(user.length + 1);
    }
    return full;
  }

</script>

<aside
  bind:this={undoScope}
  class="relative flex shrink-0 flex-col border-e border-line bg-surface"
  style="width: {width}px"
  aria-label={t("sidebar.sessions")}
>
  <div class="flex h-10 shrink-0 items-center border-b border-line px-1.5">
    <!-- svelte-ignore a11y_interactive_supports_focus -->
    <div
      class="segmented w-full"
      role="radiogroup"
      aria-label={t("sidebar.view")}
      onkeydown={(e) => {
        if (e.key === "ArrowDown" || e.key === "Enter") return intoList(e);
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
        e.preventDefault();
        const group = e.currentTarget;
        const at = e.key === "Home" ? 0 : e.key === "End" ? VIEWS.length - 1 : VIEWS.findIndex((v) => v.id !== app.sidebarView);
        app.sidebarView = VIEWS[at].id;
        void tick().then(() => group.querySelector<HTMLElement>('[aria-checked="true"]')?.focus());
      }}
    >
      {#each VIEWS as v (v.id)}
        {@const checked = app.sidebarView === v.id}
        {@const label = v.id === "projects" && waitingCount ? t("sidebar.projectsWaiting", { count: waitingCount }) : t(v.label)}
        <button
          type="button"
          class="segment min-w-0 {narrow ? 'px-1' : 'px-2'}"
          role="radio"
          aria-checked={checked}
          aria-label={narrow || label !== t(v.label) ? label : undefined}
          title={narrow ? label : undefined}
          tabindex={checked ? 0 : -1}
          onclick={() => (app.sidebarView = v.id)}
        >
          {#if narrow}<Icon name={v.icon} size={14} />{:else}<span class="truncate">{t(v.label)}</span>{/if}
          {#if v.id === "projects" && waitingCount}
            <span
              class="flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-primary-700 px-1 text-[10px] font-medium text-on-accent tabular-nums"
              aria-hidden="true"
              data-waiting-badge>{waitingCount}</span
            >
          {/if}
        </button>
      {/each}
    </div>
  </div>

  {#if app.sidebarView === "projects"}
    <ProjectsView {narrow} />
  {:else}
  <div class="space-y-1.5 border-b border-line p-1.5">
    <div class="flex items-center gap-0.5">
    <div class="relative min-w-0 flex-1">
      <Icon name="search" size={13} class="pointer-events-none absolute start-2 top-1/2 -translate-y-1/2 text-muted" />
      <input class="field field-sm ps-7" id="sessions-search" type="search" placeholder={t("sidebar.search")} title={keyHint(t("sidebar.searchHint"), actionKeys("sessionSearch"))} onkeydown={(e) => e.key === "ArrowDown" && !e.isComposing && intoList(e)} aria-label={t("sidebar.searchSessions")} bind:value={search} />
    </div>
    <!-- A single button that toggles between the two modes, to save space in the narrow sidebar -->
    <button
      type="button"
      class="btn-icon"
      aria-label="{t('sidebar.sort')}: {t(sortBy === 'recent' ? 'sidebar.sortRecent' : 'sidebar.sortName')}"
      title="{t('sidebar.sort')}: {t(sortBy === 'recent' ? 'sidebar.sortRecent' : 'sidebar.sortName')}"
      onclick={() => setSort(sortBy === "recent" ? "name" : "recent")}
    >
      <Icon name={sortBy === "recent" ? "clock" : "sort-az"} />
    </button>
    <button
      type="button"
      class="btn-icon"
      aria-label={t("sidebar.importSshConfig")}
      title={t("sidebar.importSshConfig")}
      onclick={() => (app.sshImportOpen = true)}
    >
      <Icon name="import" />
    </button>
    <button
      type="button"
      class="btn-icon"
      aria-label={t("sidebar.newSession")}
      title={keyHint(t("sidebar.newSession"), actionKeys("newSession"))}
      onclick={() => (app.editor = { profile: null })}
    >
      <Icon name="plus" />
    </button>
    </div>
    <form onsubmit={submitQuick}>
      <div class="relative">
        <Icon name="zap" size={13} class="pointer-events-none absolute start-2 top-1/2 -translate-y-1/2 text-muted" />
        <input
          id="quick-connect"
          class="field field-sm ps-7 font-mono text-xs"
          dir="ltr"
          placeholder={t("sidebar.quickPlaceholder")}
          aria-label={t("sidebar.quickLabel")}
          aria-invalid={quickError}
          aria-describedby={quickError ? "quick-error" : undefined}
          title={keyHint(t("sidebar.quickHelp"), actionKeys("quickConnect"))}
          spellcheck="false"
          autocomplete="off"
          bind:value={quick}
          oninput={() => (quickError = false)}
        />
      </div>
      {#if quickError}
        <p id="quick-error" class="field-error">{t("sidebar.quickFormat")}</p>
      {/if}
    </form>
  </div>

  <div aria-live="polite">
    <!-- Only a multi-selection gets the bulk bar; a single row uses its context menu -->
    {#if selectedProfiles.length > 1}
      <div class="flex h-8 items-center gap-1 border-b border-line pe-1.5 ps-3 text-xs text-subtle">
        <span class="flex-1 truncate">{t("sidebar.selectedCount", { count: selectedProfiles.length })}</span>
        <button
          type="button"
          class="btn btn-ghost btn-xs"
          aria-haspopup="menu"
          data-menu-for="bulk-actions"
          aria-expanded={menu?.trigger?.dataset.menuFor === "bulk-actions"}
          onclick={(e) => {
            if (closedByPress(e.currentTarget)) return;
            const r = e.currentTarget.getBoundingClientRect();
            openMenu(selectedProfiles[0], isRtl() ? r.right : r.left, r.bottom + 4, e.currentTarget);
          }}
        >
          {t("sidebar.actions")}
        </button>
        <button
          type="button"
          class="btn-icon size-6"
          aria-label={t("sidebar.clearSelection")}
          title={t("sidebar.clearSelection")}
          onclick={() => (selectedIds = [])}
        >
          <Icon name="x" size={14} />
        </button>
      </div>
    {/if}
  </div>

  <!-- Esc is the keyboard equivalent of clicking the empty area -->
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions, a11y_click_events_have_key_events -->
  <nav
    class="min-h-0 flex-1 overflow-y-auto p-1.5 text-sm {drag ? 'cursor-grabbing select-none' : ''}"
    aria-label={t("sidebar.sessionList")}
    onclick={(e) => {
      // Empty space below or between the rows clears the selection (not the click that ends a drag)
      if (e.target === e.currentTarget && !suppressClick) selectedIds = [];
    }}
    onkeydown={(e) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.code === "KeyA") {
        e.preventDefault();
        selectedIds = [...new Set(rowsOf(e.currentTarget).map((r) => r.dataset.id ?? ""))];
      } else if (e.key === "Escape" && selectedIds.length) {
        e.preventDefault();
        selectedIds = [];
      }
    }}
  >
    {#each groups as { path: group, depth, list, total } (group)}
      {@const showHeader = groups.length > 1 || group !== UNGROUPED}
      {@const isExpanded = searching || !collapsed[group]}
      <!-- Subgroups of a collapsed parent group are hidden -->
      {#if searching || !ancestors(group).some((a) => collapsed[a])}
      {#if showHeader}
        <button
          type="button"
          class="flex h-7 w-full items-center gap-1 rounded-md px-1.5 text-xs font-medium focus-visible:-outline-offset-2 {dropGroup === group
            ? 'bg-accent-soft text-fg ring-1 ring-primary-500 ring-inset'
            : 'text-subtle hover:bg-wash hover:text-fg'}"
          style={depth ? `padding-inline-start: ${0.375 + depth * 0.75}rem` : undefined}
          title={depth ? group : undefined}
          aria-expanded={isExpanded}
          data-drop-group={group === FAVORITES ? undefined : group}
          data-drop-favorites={group === FAVORITES || undefined}
          data-header={group}
          onclick={() => toggleGroup(group)}
          oncontextmenu={(e) => {
            e.preventDefault();
            openGroupMenu(group, e.clientX, e.clientY);
          }}
          onkeydown={(e) => {
            const back = isRtl() ? "ArrowRight" : "ArrowLeft";
            const forward = isRtl() ? "ArrowLeft" : "ArrowRight";
            if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
              e.preventDefault();
              const r = e.currentTarget.getBoundingClientRect();
              openGroupMenu(group, isRtl() ? r.right - 24 : r.left + 24, r.bottom, e.currentTarget);
            } else if ((e.key === back && isExpanded) || (e.key === forward && !isExpanded)) {
              e.preventDefault();
              if (!searching) toggleGroup(group);
            } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              // To the next/previous row or header, so collapsed groups stay reachable
              e.preventDefault();
              const items = [...(e.currentTarget.closest("nav")?.querySelectorAll<HTMLElement>("[data-row], [data-header]") ?? [])];
              items[items.indexOf(e.currentTarget) + (e.key === "ArrowDown" ? 1 : -1)]?.focus();
            }
          }}
        >
          <Icon name={isExpanded ? "chevron-down" : "chevron-right"} size={14} class="text-muted rtl:-scale-x-100" />
          {#if group === FAVORITES}<Icon name="star" size={12} class="text-warning" />{/if}
          <span class="truncate">{group === FAVORITES ? t("sidebar.favorites") : group.split("/").at(-1) || t("sidebar.ungrouped")}</span>
          <span class="ms-auto tabular-nums text-muted">{total}</span>
        </button>
      {/if}
      {#if (isExpanded || !showHeader) && list.length}
        <ul class="mb-1">
          {#each list as p (p.id)}
            {@const status = profileStatus(p.id)}
            {@const selected = selectedIds.includes(p.id)}
            {@const meta = getProtocolMeta(p.protocol)}
            {@const helpKey = meta.isFileProtocol
              ? "sidebar.rowHelpFtp"
              : meta.id === "ssh"
                ? "sidebar.rowHelp"
                : meta.id === "serial"
                  ? "sidebar.rowHelpSerial"
                  : meta.id === "telnet"
                    ? "sidebar.rowHelpTelnet"
                    : "sidebar.rowHelpDesktop"}
            <li
              class="group relative flex items-center rounded-md {selected ? 'bg-accent-soft' : 'hover:bg-wash'}"
              data-selected={selected || undefined}
              data-color={p.color || undefined}
              data-row-drop-group={group === FAVORITES ? undefined : group}
              data-row-drop-favorites={group === FAVORITES || undefined}
              oncontextmenu={(e) => {
                e.preventDefault();
                if (!selected) selectedIds = [p.id];
                openMenu(p, e.clientX, e.clientY);
              }}
            >
              <button
                type="button"
                class="flex min-w-0 flex-1 items-center gap-2 rounded-md py-0.5 pe-2 focus-visible:-outline-offset-2 {showHeader ? 'ps-6' : 'ps-2'}"
                style={depth ? `padding-inline-start: ${1.5 + depth * 0.75}rem` : undefined}
                title={[
                  t(helpKey, {
                    name: p.name,
                    proto: meta.label,
                  }),
                  p.tags?.length ? p.tags.map((tag) => `#${tag}`).join(" ") : "",
                  p.notes ?? "",
                ]
                  .filter(Boolean)
                  .join("\n\n")}
                data-row
                data-id={p.id}
                aria-pressed={selected}
                onclick={(e) => {
                  if (!suppressClick) selectRow(e, e.currentTarget);
                }}
                ondblclick={() => openProfile(p, "ssh")}
                onpointerdown={(e) => {
                  if (e.button === 0 && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
                    press = { x: e.clientX, y: e.clientY, pointer: e.pointerId, id: p.id };
                  }
                }}
                onkeydown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    openProfile(p, "ssh");
                  } else if (e.key === " " && (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey) {
                    // Ctrl/Cmd+Space toggles the row in the selection (Space alone would select only it)
                    e.preventDefault();
                    selectRow(e, e.currentTarget);
                  } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                    // Arrow keys move between rows (each row's buttons stay on Tab); Shift extends the selection
                    e.preventDefault();
                    const rows = rowsOf(e.currentTarget);
                    const next = rows[rows.indexOf(e.currentTarget) + (e.key === "ArrowDown" ? 1 : -1)];
                    if (!next) return;
                    if (e.shiftKey && (!anchor || !rows.includes(anchor))) anchor = e.currentTarget;
                    if (e.shiftKey) selectRow(e, next);
                    next.focus();
                  } else if (e.key === "Home" || e.key === "End") {
                    e.preventDefault();
                    const rows = rowsOf(e.currentTarget);
                    rows[e.key === "Home" ? 0 : rows.length - 1]?.focus();
                  } else if (e.key === "Delete") {
                    e.preventDefault();
                    askDelete(targetsOf(p));
                  } else if (e.key === "F2") {
                    e.preventDefault();
                    app.editor = { profile: p };
                  } else if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.code === "KeyD") {
                    e.preventDefault();
                    duplicate(p);
                  } else if (e.key === (isRtl() ? "ArrowRight" : "ArrowLeft") && showHeader) {
                    // Back to the group header, collapsing the group
                    e.preventDefault();
                    const headers = e.currentTarget.closest("nav")?.querySelectorAll<HTMLElement>("[data-header]") ?? [];
                    const h = [...headers].find((x) => x.dataset.header === group);
                    if (!searching && !collapsed[group]) toggleGroup(group);
                    h?.focus();
                  } else if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
                    e.preventDefault();
                    const r = e.currentTarget.getBoundingClientRect();
                    openMenu(p, isRtl() ? r.right - 24 : r.left + 24, r.bottom, e.currentTarget);
                  }
                }}
              >
                {#if p.color}
                  <span class="absolute inset-y-1.5 start-1 w-1 rounded-full {COLOR_CLASS[p.color]}" aria-hidden="true"></span>
                  <span class="sr-only">{t(`profile.color_${p.color}`)}</span>
                {/if}
                <span class="relative shrink-0">
                  <Icon name={meta.icon} size={14} class="text-muted" />
                  {#if status}
                    <span
                      class="absolute -end-0.5 -bottom-0.5 size-2 rounded-full ring-1 ring-surface {status === 'connected'
                        ? 'bg-success-border'
                        : 'bg-warning-border animate-pulse'}"
                      data-status={status}
                      title={status === "connected"
                        ? t("sidebar.statusConnected")
                        : t("sidebar.statusConnecting")}
                    ></span>
                  {/if}
                </span>
                <span class="min-w-0 flex-1 text-start">
                  <span class="flex items-center gap-1.5">
                    <span class="block truncate text-[13px] leading-5 text-fg">{p.name}</span>
                    {#if p.protocol && p.protocol !== "ssh"}
                      <span
                        class="inline-flex shrink-0 items-center rounded bg-wash px-1 text-[11px] leading-4 font-medium uppercase text-muted"
                      >
                        {p.protocol}
                      </span>
                    {/if}
                    {#if resolveProfile(p).jumpProfileId}
                      <span
                        class="inline-flex shrink-0 items-center rounded bg-wash px-1 text-[11px] leading-4 font-medium text-muted"
                        title={jumpTitle(resolveProfile(p).jumpProfileId ?? "")}
                      >
                        {t("sidebar.jumpBadge")}
                      </span>
                    {/if}
                    {#if p.tags?.length}
                      <span class="flex min-w-0 gap-1 overflow-hidden" data-tags>
                        {#each p.tags as tag (tag)}
                          <span class="max-w-16 shrink-0 truncate rounded bg-wash px-1 text-[11px] leading-4 text-muted">{tag}</span>
                        {/each}
                      </span>
                    {/if}
                  </span>
                  <span class="block truncate font-mono text-[11px] leading-3.5 text-muted" dir="ltr" title={profileTarget(p)}>{rowTarget(p)}</span>
                </span>
              </button>
              <!-- Background matches the row color (surface + selection/hover tint); the left edge fades with a mask -->
              <div
                class="pointer-events-none absolute inset-y-0 inset-e-1 flex items-center ps-6 opacity-0 transition-opacity [mask-image:linear-gradient(to_left,#000_calc(100%-1.5rem),transparent)] group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100 rtl:[mask-image:linear-gradient(to_right,#000_calc(100%-1.5rem),transparent)] {selected
                  ? 'bg-[linear-gradient(var(--accent-soft),var(--accent-soft)),linear-gradient(var(--surface),var(--surface))]'
                  : 'bg-[linear-gradient(var(--wash),var(--wash)),linear-gradient(var(--surface),var(--surface))]'}"
              >
                <button
                  type="button"
                  class="btn-icon"
                  aria-label={meta.id === "ssh" ? t("sidebar.sshTerminalFor", { name: p.name }) : `${meta.label}: ${p.name}`}
                  title={meta.id === "ssh" ? t("sidebar.sshTerminal") : meta.label}
                  onclick={() => openProfile(p, "ssh")}
                >
                  <Icon name={meta.id === "ssh" ? "terminal" : meta.icon} size={14} />
                </button>
                {#if meta.canSftp}
                  <button type="button" class="btn-icon" aria-label={t("sidebar.sftpFor", { name: p.name })} title="SFTP" onclick={() => openProfile(p, "sftp")}>
                    <Icon name="sftp" size={14} />
                  </button>
                {/if}
                <button
                  type="button"
                  class="btn-icon"
                  aria-label={t("sidebar.moreFor", { name: p.name })}
                  aria-haspopup="menu"
                  data-menu-for={`more-${p.id}`}
                  aria-expanded={menu?.trigger?.dataset.menuFor === `more-${p.id}`}
                  title={t("sidebar.more")}
                  onclick={(e) => {
                    if (closedByPress(e.currentTarget)) return;
                    // Same as right-click: a row outside the selection becomes the selection
                    if (!selected) selectedIds = [p.id];
                    const r = e.currentTarget.getBoundingClientRect();
                    openMenu(p, isRtl() ? r.right : r.left, r.bottom + 4, e.currentTarget);
                  }}
                >
                  <Icon name="more" size={14} />
                </button>
              </div>
            </li>
          {/each}
        </ul>
      {/if}
      {/if}
    {:else}
      {#if !search && app.profilesStatus === "loading"}
        <p class="empty" role="status">{t("common.loading")}</p>
      {:else if !search && app.profilesStatus === "error"}
        <p class="empty" role="alert">{t("sidebar.loadFailed")}</p>
        <button type="button" class="btn btn-sm mx-auto flex" onclick={() => {
          app.profilesStatus = "loading";
          void loadProfiles();
        }}>
          {t("common.retry")}
        </button>
      {:else}
      <p class="empty" role="status">
        {t(search ? "sidebar.noMatch" : "sidebar.empty")}
      </p>
      {#if !search && !app.profiles.length}
        <button type="button" class="btn btn-sm mx-auto flex" onclick={() => (app.sshImportOpen = true)}>
          <Icon name="import" size={14} />{t("sidebar.importSshConfig")}
        </button>
      {/if}
      {/if}
    {/each}
  </nav>

  <!-- Bottom sections scroll together so they never squeeze the session list out on short windows -->
  <div class="max-h-[40vh] min-h-0 overflow-y-auto">
  <div class="border-t border-line p-1.5 text-sm">
    <div class="flex items-center">
      <button
        type="button"
        class="flex h-7 flex-1 items-center gap-1 rounded-md px-1.5 hover:bg-wash focus-visible:-outline-offset-2"
        aria-expanded={shellsOpen}
        onclick={toggleShells}
      >
        <Icon name={shellsOpen ? "chevron-down" : "chevron-right"} size={14} class="text-muted rtl:-scale-x-100" />
        <span class="eyebrow">{t("sidebar.localTerminal")}</span>
      </button>
      <button
        type="button"
        class="btn-icon size-6"
        aria-label={t("sidebar.serialPort")}
        title={t("sidebar.serialPort")}
        onclick={showSerial}
      >
        <Icon name="usb" size={14} />
      </button>
      <button
        type="button"
        class="btn-icon size-6"
        aria-label={t("sidebar.openDefaultShell")}
        title={keyHint(t("sidebar.localTerminalShortcut"), shortcut("newTab"))}
        onclick={() => openLocal(null)}
      >
        <Icon name="plus" size={14} />
      </button>
    </div>
    {#if shellsOpen}
      <ul>
        {#each app.shells as s (s.id)}
          <li>
            <button
              type="button"
              class="flex h-7 w-full items-center gap-2 rounded-md pe-2 ps-6 text-fg-2 hover:bg-wash focus-visible:-outline-offset-2"
              title={[s.path, ...s.args].join(" ")}
              onclick={() => openLocal(s)}
            >
              <Icon name="terminal" size={14} class="text-muted" />
              <span class="truncate">{s.name}</span>
            </button>
          </li>
        {:else}
          <li class="py-1 ps-6 text-xs text-muted">{t("sidebar.noShells")}</li>
        {/each}
      </ul>
    {/if}
  </div>
  </div>
  {/if}

  <!-- svelte-ignore a11y_no_noninteractive_element_interactions, a11y_no_noninteractive_tabindex -->
  <div
    role="separator"
    aria-orientation="vertical"
    aria-label={t("sidebar.resize")}
    aria-valuenow={width}
    aria-valuemin={MIN_WIDTH}
    aria-valuemax={MAX_WIDTH}
    tabindex="0"
    class="absolute inset-y-0 -end-1 z-10 w-2 cursor-col-resize transition-colors hover:bg-primary-500/30 focus-visible:bg-primary-500/40 {resizing ? 'bg-primary-500/40' : ''}"
    onpointerdown={startResize}
    ondblclick={() => {
      width = DEFAULT_WIDTH;
      writeStore(WIDTH_KEY, String(width));
    }}
    onkeydown={resizeKey}
  ></div>
</aside>

{#if defaultsGroup !== null}
  <GroupDefaultsDialog group={defaultsGroup} onclose={() => (defaultsGroup = null)} />
{/if}

{#if menu}
  <!-- A row opened from the keyboard is a trigger too, but not a menu button -->
  <ContextMenu x={menu.x} y={menu.y} items={menu.items} button={menu.trigger?.dataset.menuFor ? menu.trigger : undefined} onclose={closeMenu} />
{/if}

<svelte:window
  onpointermove={onWindowPointerMove}
  onpointerup={onWindowPointerUp}
  onpointercancel={endDrag}
  onkeydown={(e) => (onWindowKeydown(e), undoKey(e))}
  onbeforeunload={() => void flushDelete()}
/>

{#if drag}
  <DragChip x={drag.x} y={drag.y} text={t("dnd.items", { count: drag.list.length })} />
{/if}


<Modal bind:open={serialOpen} title={t("sidebar.serialTitle")}>
  <form id="serial-form" class="space-y-3" onsubmit={connectSerial}>
    <div>
      <label class="label" for="serial-port">{t("sidebar.serialDevice")}</label>
      <div class="flex gap-2">
        <input
          id="serial-port"
          class="field font-mono text-xs"
          dir="ltr"
          list="serial-ports"
          bind:value={serialPort}
          oninput={() => (serialTyped = true)}
          placeholder="/dev/ttyUSB0 · COM3"
          spellcheck="false"
          autocomplete="off"
        />
        <datalist id="serial-ports">
          {#each serialPorts as sp (sp)}<option value={sp}></option>{/each}
        </datalist>
        <button
          type="button"
          class="btn-icon shrink-0"
          aria-label={t("sidebar.serialRefresh")}
          title={t("sidebar.serialRefresh")}
          disabled={serialLoading}
          onclick={loadSerialPorts}
        >
          <Icon name="refresh" size={14} class={serialLoading ? "animate-spin" : ""} />
        </button>
      </div>
      <p class="help">{serialDevices ? t("sidebar.serialFound", { count: serialDevices }) : t("sidebar.serialNone")}</p>
    </div>
    <div>
      <label class="label" for="serial-baud">{t("sidebar.serialBaud")}</label>
      <input id="serial-baud" class="field font-mono" dir="ltr" type="number" min="1" max="4294967295" step="1" required list="serial-bauds" bind:value={serialBaud} />
      <datalist id="serial-bauds">
        {#each BAUDS as b (b)}<option value={b}></option>{/each}
      </datalist>
    </div>
    <div class="grid grid-cols-2 gap-3">
      <div>
        <label class="label" for="serial-data-bits">{t("sidebar.serialDataBits")}</label>
        <select id="serial-data-bits" class="field" bind:value={serialLine.dataBits}>
          {#each SERIAL_DATA_BITS as b (b)}<option value={b}>{b}</option>{/each}
        </select>
      </div>
      <div>
        <label class="label" for="serial-parity">{t("sidebar.serialParity")}</label>
        <select id="serial-parity" class="field" bind:value={serialLine.parity}>
          {#each SERIAL_PARITIES.filter((p) => !isMac() || (p !== "mark" && p !== "space")) as p (p)}<option value={p}>{t(`sidebar.serialParity_${p}`)}</option>{/each}
        </select>
      </div>
      <div>
        <label class="label" for="serial-stop-bits">{t("sidebar.serialStopBits")}</label>
        <select id="serial-stop-bits" class="field" bind:value={serialLine.stopBits}>
          {#each SERIAL_STOP_BITS as b (b)}<option value={b}>{b}</option>{/each}
        </select>
      </div>
      <div>
        <label class="label" for="serial-flow">{t("sidebar.serialFlow")}</label>
        <select id="serial-flow" class="field" bind:value={serialLine.flowControl}>
          {#each SERIAL_FLOW_CONTROLS as f (f)}<option value={f}>{t(`sidebar.serialFlow_${f}`)}</option>{/each}
        </select>
      </div>
    </div>
  </form>
  {#snippet footer()}
    <button type="button" class="btn" onclick={() => (serialOpen = false)}>{t("common.cancel")}</button>
    <button type="submit" form="serial-form" class="btn btn-primary" disabled={!serialPort.trim()}>
      <Icon name="plug" size={14} />{t("sidebar.serialConnect")}
    </button>
  {/snippet}
</Modal>

<ConfirmDialog
  open={!!deleting}
  title={t((deleting?.list.length ?? 0) > 1 ? "sidebar.deleteManyTitle" : "sidebar.deleteTitle")}
  action={t("sidebar.deleteCount", { count: (deleting?.list.length ?? 0) + (deleting?.dependents.length ?? 0) })}
  icon="trash"
  onconfirm={confirmDelete}
  onclose={() => (deleting = null)}
>
  {#if deleting}
    <div class="flex gap-2 rounded-lg border border-warn-line bg-warn-soft p-3 text-xs text-warn-fg" role="alert">
      <Icon name="alert" size={14} class="mt-0.5 shrink-0 text-warn-strong" />
      <div>
        <p>{t("sidebar.jumpDependents")}</p>
        <ul class="mt-1 list-disc ps-4">
          {#each deleting.dependents as d (d.id)}<li><strong class="text-fg-strong">{d.name}</strong></li>{/each}
        </ul>
      </div>
    </div>
  {/if}
</ConfirmDialog>

<Modal open={!!moving} title={t("sidebar.moveTitle")} onclose={() => (moving = null)}>
  <form id="move-form" onsubmit={submitMove}>
    <label class="label" for="move-group">{t("profile.group")}</label>
    <GroupPicker id="move-group" bind:value={moveTarget} placeholder={t("profile.noGroup")} />
    <p class="help">{t("sidebar.moveHelp", { count: moving?.length ?? 0 })}</p>
  </form>
  {#snippet footer()}
    <button type="button" class="btn" onclick={() => (moving = null)}>{t("common.cancel")}</button>
    <button type="submit" form="move-form" class="btn btn-primary">{t("sidebar.move")}</button>
  {/snippet}
</Modal>

<Modal
  open={!!renaming}
  title={t(renaming?.from === null ? "sidebar.newGroupTitle" : "sidebar.renameGroup")}
  onclose={() => (renaming = null)}
>
  {#if renaming}
    <form id="rename-group-form" onsubmit={submitRename}>
      <label class="label" for="rename-group">{t("sidebar.groupName")}</label>
      <!-- svelte-ignore a11y_autofocus -->
      <input
        id="rename-group"
        class="field"
        bind:value={renaming.to}
        oninput={() => renaming && (renaming.merge = false)}
        maxlength="100"
        autofocus
        spellcheck="false"
        autocomplete="off"
        aria-invalid={!cleanPath(renaming.to)}
        aria-describedby={cleanPath(renaming.to) ? undefined : "rename-group-err"}
      />
      {#if !cleanPath(renaming.to)}<p id="rename-group-err" class="field-error">{t("sidebar.groupNameRequired")}</p>{/if}
      {#if renaming.from === null}<p class="help">{t("sidebar.newGroupHelp")}</p>{/if}
      {#if renaming.merge}
        <p class="mt-2 rounded-lg border border-warn-line bg-warn-soft p-2 text-xs text-warn-fg" role="alert">
          {t("sidebar.mergeConfirm", { name: cleanPath(renaming.to) })}
        </p>
      {/if}
    </form>
  {/if}
  {#snippet footer()}
    <button type="button" class="btn" onclick={() => (renaming = null)}>{t("common.cancel")}</button>
    <button type="submit" form="rename-group-form" class="btn btn-primary" disabled={!renaming || !cleanPath(renaming.to)}>
      {t(renaming?.merge ? "sidebar.merge" : renaming?.from === null ? "sidebar.next" : "common.save")}
    </button>
  {/snippet}
</Modal>

<ConfirmDialog
  open={removingGroup !== null}
  title={t("sidebar.removeGroup")}
  action={t("sidebar.removeGroup")}
  onconfirm={removeGroup}
  onclose={() => (removingGroup = null)}
>
  <p class="text-fg-2">
    <Rich key="sidebar.removeGroupConfirm" params={{ name: removingGroup ?? "" }} tagClass="text-fg-strong" />
  </p>
</ConfirmDialog>

<Modal open={!!bulk} title={t("sidebar.bulkEditTitle", { count: bulk?.list.length ?? 0 })} onclose={() => (bulk = null)}>
  {#if bulk}
    <form id="bulk-form" class="space-y-3" onsubmit={submitBulk} novalidate>
      <p class="help mt-0">{t("sidebar.bulkEditHelp")}</p>
      <div>
        <label class="check"><input type="checkbox" bind:checked={bulk.on.username} />{t("profile.username")}</label>
        <input class="field" aria-label={t("profile.username")} disabled={!bulk.on.username} bind:value={bulk.username} spellcheck="false" autocomplete="off" />
      </div>
      <div>
        <label class="check"><input type="checkbox" bind:checked={bulk.on.keyPath} />{t("profile.keyFile")}</label>
        <input class="field font-mono text-xs" dir="ltr" aria-label={t("profile.keyFile")} disabled={!bulk.on.keyPath} bind:value={bulk.keyPath} spellcheck="false" autocomplete="off" />
      </div>
      <div>
        <label class="check"><input type="checkbox" bind:checked={bulk.on.jump} />{t("profile.jump")}</label>
        <select class="field" aria-label={t("profile.jump")} disabled={!bulk.on.jump} bind:value={bulk.jump}>
          <option value="">{t("profile.jumpNone")}</option>
          {#each jumpChoices as j (j.id)}<option value={j.id}>{j.name}</option>{/each}
        </select>
      </div>
      <div>
        <label class="check"><input type="checkbox" bind:checked={bulk.on.keepalive} />{t("profile.keepaliveSecs")}</label>
        <input class="field" inputmode="numeric" aria-label={t("profile.keepaliveSecs")} disabled={!bulk.on.keepalive} bind:value={bulk.keepalive} placeholder="30" />
      </div>
      <div class="grid grid-cols-2 gap-3">
        <div>
          <label class="check"><input type="checkbox" bind:checked={bulk.on.agent} />{t("profile.forwardAgent")}</label>
          <select class="field" aria-label={t("profile.forwardAgent")} disabled={!bulk.on.agent} bind:value={bulk.agent}>
            <option value={true}>{t("sidebar.bulkOn")}</option>
            <option value={false}>{t("sidebar.bulkOff")}</option>
          </select>
        </div>
        <div>
          <label class="check"><input type="checkbox" bind:checked={bulk.on.autoLog} />{t("profile.autoLog")}</label>
          <select class="field" aria-label={t("profile.autoLog")} disabled={!bulk.on.autoLog} bind:value={bulk.autoLog}>
            <option value={true}>{t("sidebar.bulkOn")}</option>
            <option value={false}>{t("sidebar.bulkOff")}</option>
          </select>
        </div>
      </div>
      <div class="grid grid-cols-2 gap-3">
        <div>
          <label class="check"><input type="checkbox" bind:checked={bulk.on.tagsAdd} />{t("sidebar.tagsAdd")}</label>
          <input class="field" aria-label={t("sidebar.tagsAdd")} disabled={!bulk.on.tagsAdd} bind:value={bulk.tagsAdd} placeholder="web, prod" spellcheck="false" autocomplete="off" />
        </div>
        <div>
          <label class="check"><input type="checkbox" bind:checked={bulk.on.tagsRemove} />{t("sidebar.tagsRemove")}</label>
          <input class="field" aria-label={t("sidebar.tagsRemove")} disabled={!bulk.on.tagsRemove} bind:value={bulk.tagsRemove} spellcheck="false" autocomplete="off" />
        </div>
      </div>
      <p class="field-error min-h-4" role="alert">{bulkError ?? ""}</p>
    </form>
  {/if}
  {#snippet footer()}
    <button type="button" class="btn" onclick={() => (bulk = null)}>{t("common.cancel")}</button>
    <button
      type="submit"
      form="bulk-form"
      class="btn btn-primary"
      disabled={!!bulkError || !bulk || !Object.values(bulk.on).some(Boolean)}
    >
      {t("common.save")}
    </button>
  {/snippet}
</Modal>
