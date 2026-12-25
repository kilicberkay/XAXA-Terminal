<script lang="ts" module>
  /** Commit messages typed but not committed yet, by repository; for this run only */
  const commitDrafts = new Map<string, string>();
</script>

<script lang="ts">
  import { listen } from "@tauri-apps/api/event";
  import { onMount, tick, untrack } from "svelte";
  import { formatAgentFeedback } from "../lib/agentReview.svelte";
  import { api, type GitBranch, type GitChange, type GitChangedFiles, type GitChangeKind, type GitFileDiff } from "../lib/api";
  import { app, markAgentSeen } from "../lib/app.svelte";
  import { fold } from "../lib/fold";
  import { isRtl, t } from "../lib/i18n.svelte";
  import { folderHead, forceRefreshRepo, projectKey, repoChanges } from "../lib/projects.svelte";
  import { copyText, errorText, toast } from "../lib/toast.svelte";
  import { viewAction, viewKey, type ActionId } from "../lib/leaderKeys";
  import { keyHint, keyLabel } from "../lib/settings.svelte";
  import DiffView from "./fm/DiffView.svelte";
  import ContextMenu, { closedByPress, type MenuItem } from "./ContextMenu.svelte";
  import GitBranchDialog from "./GitBranchDialog.svelte";
  import { openGitWorktree } from "./GitDialogs.svelte";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";

  /** Repository changes viewer with search, refresh, stage/unstage, discard, quick commit, branch switcher & sync */
  let {
    root,
    distro,
    name,
    shell = null,
    start,
    agentPane = null,
    review = null,
    onclose,
  }: {
    root: string;
    distro: string | null;
    name: string;
    shell?: string | null;
    /** The action the dialog was opened for (key menu): the focus starts at its control */
    start?: ActionId;
    /** When opened from an agent review, lets the user click a diff line and send a note to that agent */
    agentPane?: { paneId: string; termId: string | null; label: string } | null;
    /** An agent review: only its files, against the commit it started from when it moved HEAD (else HEAD) */
    review?: { base: string | null; paths: string[] } | null;
    onclose: () => void;
  } = $props();
  const uid = $props.id();

  const LETTER: Record<GitChangeKind, string> = { modified: "M", added: "A", deleted: "D", renamed: "R", untracked: "U", conflict: "C" };
  const COLOR: Record<GitChangeKind, string> = {
    modified: "text-info",
    added: "text-success",
    deleted: "text-danger",
    renamed: "text-info",
    untracked: "text-success",
    conflict: "text-link",
  };
  const note = "rounded-lg border border-warn-line bg-warn-soft p-3 text-sm text-warn-fg";

  let list = $state<GitChangedFiles | null>(null);
  let error = $state("");
  let fileFilter = $state("");
  /** Path of the file picked in the list */
  let selected = $state<string | null>(null);
  /** The last answer and the file it is for: it stays, under that file's name, until the picked file's one is there */
  let shown = $state<{ path: string; diff: GitFileDiff | null; error: string } | null>(null);
  let selectedLine = $state<{ side: "left" | "right"; line: number; text: string } | null>(null);
  let feedbackNote = $state("");
  let sending = $state(false);
  let busyOp = $state<string | null>(null);
  const draftKey = $derived(projectKey(root, distro));
  // svelte-ignore state_referenced_locally
  let commitMsg = $state(commitDrafts.get(draftKey) ?? "");
  let confirmDiscard = $state<string | null>(null);
  let discardTimer: ReturnType<typeof setTimeout> | undefined;
  let branches = $state<GitBranch[]>([]);
  let currentBranch = $derived(branches.find((b) => b.current)?.name ?? "");
  let creating = $state(false);
  let fileFilterEl = $state<HTMLInputElement>();
  /** Enter on a file: the focus goes to its diff once that is there */
  let toDiff = $state(false);
  let selectTimer: ReturnType<typeof setTimeout> | undefined;
  let hoverTimer: ReturnType<typeof setTimeout> | undefined;
  let gen = 0;
  let loadGen = 0;
  let grid: HTMLElement | undefined = $state();
  let content: HTMLElement | undefined = $state();

  const filteredFiles = $derived.by(() => {
    const all = list?.files ?? [];
    const q = fold(fileFilter.trim());
    if (!q) return all;
    return all.filter((f) => fold(f.path).includes(q) || fold(f.orig ?? "").includes(q));
  });

  const stagedFiles = $derived((list?.files ?? []).filter((f) => f.staged));
  /** git lists a nested repository (or a worktree) as one entry ending in "/" */
  const isNestedRepo = (f: GitChange): boolean => f.path.endsWith("/");
  /**
   * What staging everything adds. Not conflicted files: staging one marks it resolved (markers and all). Nor nested
   * repositories and names that are not UTF-8 (U+FFFD): git or the backend refuses them, and the other files with them.
   */
  const stageable = (files: GitChange[]): GitChange[] =>
    files.filter((f) => (!f.staged || f.unstaged) && f.kind !== "conflict" && !isNestedRepo(f) && !f.path.includes("\uFFFD"));
  const unstagedFiles = $derived(stageable(list?.files ?? []));
  const hasConflicts = $derived((list?.files ?? []).some((f) => f.kind === "conflict"));
  const shownFile = $derived((list?.files ?? []).find((f) => f.path === shown?.path) ?? null);
  /** The file named above the diff */
  const namedFile = $derived(shownFile ?? (list?.files ?? []).find((f) => f.path === selected) ?? null);

  function splitPath(path: string): { name: string; dir: string } {
    // A nested repository's own trailing "/" stays in its name
    const slash = path.slice(0, -1).lastIndexOf("/");
    return slash >= 0 ? { name: path.slice(slash + 1), dir: path.slice(0, slash) } : { name: path, dir: "" };
  }

  /** A paths list for git: a rename's old path too (it is staged as deleted) */
  const withOrig = (files: GitChange[]): string[] => files.flatMap((f) => (f.orig ? [f.path, f.orig] : [f.path]));

  /**
   * The agent pane's live terminal (its termId may have changed since the dialog opened), only while the agent itself
   * runs there and reports it (OSC 7501): once it exits, a note would be typed into the shell and run as a command.
   * Not while it waits on a permission prompt or question (the note could pick an option), nor after an error or once
   * the program has exited (its done/error outlives it until the pane gets input).
   */
  function liveAgentPane(): { termId: string; pane: (typeof app.tabs)[number]["panes"][number] } | null {
    if (!agentPane) return null;
    const found = app.tabs.flatMap((tb) => tb.panes).find((p) => p.id === agentPane.paneId);
    if (!found?.termId || found.exited) return null;
    const a = found.agent;
    if (a?.source !== "osc7501" || a.ended || (a.state !== "working" && a.state !== "idle" && a.state !== "done"))
      return null;
    return { termId: found.termId, pane: found };
  }
  const liveAgent = $derived(liveAgentPane());

  /** The picked file stays picked, with its line selection and note; everything shown stays until the answer is there */
  async function loadFiles(): Promise<void> {
    const lg = ++loadGen;
    try {
      let l = await api.gitChangedFiles(root, distro, review?.base ?? null);
      if (lg !== loadGen) return;
      if (review) {
        const keep = new Set(review.paths);
        l = { ...l, files: l.files.filter((f) => keep.has(f.path) || (f.orig !== null && keep.has(f.orig))) };
      }
      error = "";
      list = l;
      const same = l.files.find((f) => f.path === selected);
      const target = same ?? l.files[0];
      if (target) void select(target, !!same);
      else {
        gen++;
        selected = null;
        shown = null;
      }
    } catch (e) {
      if (lg === loadGen) error = errorText(e);
    }
  }

  function loadBranches(): void {
    if (review || typeof api.gitBranches !== "function") return;
    api.gitBranches(root, distro).then(
      (b) => (branches = b ?? []),
      () => {},
    );
  }

  /** Changes made outside the dialog (a terminal, an agent): the index or HEAD moved, or the change counts did */
  function refreshFromOutside(): void {
    if (!busyOp) void loadFiles();
  }
  // The branches only when HEAD moved to another one: a stage or a commit does not change them
  let seenBranch: string | null | undefined;
  $effect(() => {
    const head = folderHead(root, distro);
    const now = head && (head.branch ?? head.sha);
    if (seenBranch && now && now !== seenBranch) untrack(loadBranches);
    seenBranch = now ?? seenBranch;
  });

  onMount(() => {
    void loadFiles();
    loadBranches();
    let unlisten: (() => void) | null = null;
    let disposed = false;
    // Mocked environments (tests) may fail to unlisten: nothing to clean up there
    const stop = (u: (() => void) | null) => {
      try {
        void Promise.resolve(u?.()).catch(() => {});
      } catch {
        // see above
      }
    };
    const rk = projectKey(root, distro);
    listen<{ root: string; distro: string | null }>("git-changed", ({ payload }) => {
      if (!disposed && payload?.root && projectKey(payload.root, payload.distro ?? null) === rk) refreshFromOutside();
    }).then(
      (u) => (disposed ? stop(u) : (unlisten = u)),
      () => {},
    );
    return () => {
      disposed = true;
      stop(unlisten);
      clearTimeout(discardTimer);
      clearTimeout(selectTimer);
      clearTimeout(hoverTimer);
      gen++;
    };
  });

  let seenSummary: string | null = null;
  $effect(() => {
    const now = JSON.stringify(repoChanges(root, distro));
    if (seenSummary !== null && now !== seenSummary) untrack(refreshFromOutside);
    seenSummary = now;
  });

  /** The files can be handled here: not in an agent's review, nor a nested repository */
  const canChange = (f: GitChange): boolean => !review && !isNestedRepo(f) && typeof api.gitStage === "function";
  /** The one row the Tab key stops at */
  const tabRow = $derived((filteredFiles.find((f) => f.path === selected) ?? filteredFiles[0])?.path);
  const rowOf = (path: string | null | undefined): HTMLElement | undefined =>
    [...(grid?.querySelectorAll<HTMLElement>("[data-file]") ?? [])].find((li) => li.dataset.file === path);
  const focusRow = (path = tabRow): void => rowOf(path)?.querySelector<HTMLElement>("[data-file-row]")?.focus();

  /** The arrows show each file they pass; held down, only the one they stop at is read */
  function moveTo(f: GitChange, held: boolean): void {
    clearTimeout(selectTimer);
    if (f.path !== selected) {
      if (held) {
        gen++;
        selected = f.path;
        selectedLine = null;
        feedbackNote = "";
        selectTimer = setTimeout(() => void select(f), 120);
      } else void select(f);
    }
    focusRow(f.path);
  }

  function disarm(): void {
    confirmDiscard = null;
    clearTimeout(discardTimer);
  }

  const actions: Partial<Record<ActionId, () => void>> = {
    commit: () => content?.querySelector<HTMLElement>("[data-commit]")?.focus(),
    stageAll: () => unstagedFiles.length && stageAll(),
    switchBranch: openBranches,
    newBranch: () => (creating = true),
    newWorktree: () => openGitWorktree({ root, distro, shell, name, branch: currentBranch || "HEAD" }),
    gitFetch: () => void syncRemote("fetch"),
    gitPull: () => void syncRemote("pull"),
    gitPush: () => void syncRemote("push"),
    gitRefresh: refresh,
  };

  /** The letters of the key menu's git group work alone here, except while typing; the file list takes the arrows */
  function onkeydown(e: KeyboardEvent): void {
    const dialog = content?.closest("dialog");
    const target = e.target as Element;
    // The branch menu has its own keys
    if (target.closest?.('[role="menu"]')) return;
    // The new branch dialog on top has its own keys; with the focus lost the key arrives at the body
    if (!dialog || (target.closest?.("dialog") ?? (creating ? null : dialog)) !== dialog || e.isComposing) return;
    // A held key presses a button again and again: that must not answer the question its first press asked
    if (e.repeat && (e.key === "Enter" || e.key === " ") && target.closest("button")) return e.preventDefault();
    if (e.key === "Escape" && confirmDiscard) {
      e.preventDefault();
      focusRow(confirmDiscard);
      return disarm();
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const inList = target.closest<HTMLElement>("[data-file]");
    const file = filteredFiles.find((f) => f.path === (inList?.dataset.file ?? selected));
    if (inList && file) {
      const i = filteredFiles.indexOf(file);
      const to = { ArrowDown: filteredFiles[i + 1], ArrowUp: filteredFiles[i - 1], Home: filteredFiles[0], End: filteredFiles.at(-1) }[e.key];
      if (["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) e.preventDefault();
      if (to) return moveTo(to, e.repeat);
      if (target.matches("[data-file-row]") && (e.key === "Enter" || e.key === " ")) {
        e.preventDefault();
        if (e.key === "Enter") {
          if (file.path !== selected) void select(file);
          toDiff = true;
        } else if (canChange(file) && !busyOp) void toggleStage(file);
        return;
      }
    }
    if (target.closest("input, textarea, select") || e.repeat || busyOp || review) return;
    if (e.key.toLowerCase() === "d" && file && canChange(file)) {
      e.preventDefault();
      // Asks only: the answer is Enter on the button that now has the focus, never the same key again
      if (confirmDiscard !== file.path) askDiscard(file);
      void tick().then(() => rowOf(file.path)?.querySelector<HTMLElement>("[data-discard]")?.focus());
      return;
    }
    if (e.key === "/" && fileFilterEl) {
      e.preventDefault();
      return fileFilterEl.focus();
    }
    const id = viewAction(e, "G");
    if (!id) return;
    e.preventDefault();
    actions[id]?.();
  }

  $effect(() => {
    if (!toDiff || shown?.path !== selected) return;
    toDiff = false;
    grid?.querySelector<HTMLElement>("[data-diff] [tabindex='0']")?.focus();
  });

  // Once, when the first answer is there: at the control the dialog was opened for, else in the file list
  let started = false;
  $effect(() => {
    if (started || !list || (start === "switchBranch" && !branches.length)) return;
    started = true;
    if (content?.contains(document.activeElement)) return;
    const at = start === "stageAll" ? "[data-stage-all]" : start === "commit" ? "[data-commit]" : start === "switchBranch" ? "[data-branches]" : null;
    const el = at && content?.querySelector<HTMLElement>(`${at}:not(:disabled)`);
    if (el) el.focus();
    else focusRow();
    if (start === "switchBranch") openBranches();
  });

  /** The last read files, so going to one shows it at once; it is still read again then. Oldest first. */
  const known = new Map<string, GitFileDiff>();
  async function readDiff(f: GitChange): Promise<GitFileDiff> {
    const diff = await api.gitFileDiff(root, distro, f.path, f.orig, review?.base ?? null);
    known.delete(f.path);
    known.set(f.path, diff);
    if (known.size > 20) known.delete(known.keys().next().value!);
    return diff;
  }
  /** Ahead of the user, one git at a time. An error is told when the file is opened. */
  async function readAhead(files: (GitChange | undefined)[], g = gen): Promise<void> {
    for (const f of files) if (f && g === gen && !known.has(f.path)) await readDiff(f).catch(() => {});
  }

  /** again: the same file is read again; its line selection and note stay */
  async function select(f: GitChange, again = false): Promise<void> {
    const g = ++gen;
    selected = f.path;
    const last = known.get(f.path);
    if (last && !again) shown = { path: f.path, diff: last, error: "" };
    if (!again) {
      selectedLine = null;
      feedbackNote = "";
    }
    try {
      const diff = await readDiff(f);
      if (g !== gen) return;
      shown = { path: f.path, diff, error: "" };
      const i = filteredFiles.findIndex((x) => x.path === f.path);
      if (i >= 0) void readAhead([filteredFiles[i + 1], filteredFiles[i - 1]]);
    } catch (e) {
      if (g === gen) shown = { path: f.path, diff: null, error: errorText(e) };
    }
  }

  /** false: it failed (said in a toast) or another one was running */
  async function runGitAction(op: string, fn: () => Promise<unknown>, successToast?: string): Promise<boolean> {
    if (busyOp) return false;
    const from = document.activeElement;
    busyOp = op;
    try {
      await fn();
      if (successToast) toast(successToast, "success");
      forceRefreshRepo(root, distro);
      await loadFiles();
      loadBranches();
      return true;
    } catch (e) {
      toast(errorText(e), "error");
      // It may have done a part (staged some files): the next commit must not go by the old list
      void loadFiles();
      return false;
    } finally {
      busyOp = null;
      void refocus(from);
    }
  }

  /** The browser takes the focus off a button that is disabled while an action runs, or gone after it */
  async function refocus(from: Element | null): Promise<void> {
    await tick();
    if (!grid || document.activeElement !== document.body) return;
    if (from instanceof HTMLElement) from.focus({ preventScroll: true });
    if (document.activeElement === document.body) grid.querySelector<HTMLElement>("[data-file-row][aria-current]")?.focus();
  }

  function stageAll(): void {
    void runGitAction("stageAll", () => api.gitStage(root, distro, unstagedFiles.map((f) => f.path)));
  }

  function refresh(): void {
    forceRefreshRepo(root, distro);
    void loadFiles();
    loadBranches();
  }

  async function toggleStage(f: GitChange): Promise<void> {
    if (f.staged && !f.unstaged) {
      await runGitAction(`unstage:${f.path}`, () => api.gitUnstage(root, distro, withOrig([f])));
    } else {
      await runGitAction(`stage:${f.path}`, () => api.gitStage(root, distro, [f.path]));
    }
  }

  function askDiscard(f: GitChange): void {
    disarm();
    confirmDiscard = f.path;
    discardTimer = setTimeout(disarm, 3500);
  }

  async function discardFile(f: GitChange, e: MouseEvent): Promise<void> {
    // The second half of a double click is not an answer to the question the first half asked
    if (confirmDiscard === f.path && e.detail > 1) return;
    if (confirmDiscard !== f.path) return askDiscard(f);
    disarm();
    await runGitAction(`discard:${f.path}`, () => api.gitDiscard(root, distro, f.path, f.kind === "untracked", f.orig));
  }

  async function doCommit(e: SubmitEvent): Promise<void> {
    e.preventDefault();
    const msg = commitMsg.trim();
    if (!msg || busyOp || hasConflicts) return;
    await runGitAction(
      "commit",
      async () => {
        // If nothing is staged yet, stage all changes before committing so quick-commit "just works": as they are now,
        // not as last listed. Conflicted files stay out (git then refuses to commit).
        if (!stagedFiles.length) {
          const now = await api.gitChangedFiles(root, distro, null);
          // Staged elsewhere meanwhile (a terminal, an agent): that is what gets committed
          if (!now.files.some((f) => f.staged)) {
            if (now.truncated) throw t("git.truncated", { shown: now.files.length });
            const paths = stageable(now.files).map((f) => f.path);
            if (paths.length) await api.gitStage(root, distro, paths);
          }
        }
        await api.gitCommit(root, distro, msg);
        commitMsg = "";
        commitDrafts.delete(draftKey);
      },
      t("git.committed"),
    );
  }

  async function switchBranch(target: string): Promise<void> {
    if (target === currentBranch) return;
    if (!(await runGitAction(`checkout:${target}`, () => api.gitCheckout(root, distro, target, false)))) loadBranches();
  }

  /** A menu, not a select: there an arrow key alone would check the next branch out */
  let branchMenu = $state<{ button: HTMLElement; items: MenuItem[] } | null>(null);
  function openBranches(): void {
    const button = content?.querySelector<HTMLElement>("[data-branches]");
    if (!button || !branches.length) return;
    branchMenu = {
      button,
      items: branches.map((b) => ({ label: b.name, icon: "git-branch", checked: b.current, run: () => void switchBranch(b.name) })),
    };
  }

  async function syncRemote(op: "fetch" | "pull" | "push"): Promise<void> {
    await runGitAction(op, () => api.gitSync(root, distro, op), t(`git.syncDone.${op}`));
  }

  async function sendToAgent(e: SubmitEvent): Promise<void> {
    e.preventDefault();
    const live = liveAgentPane();
    if (!live || !agentPane || !selected || !selectedLine || sending) return;
    sending = true;
    try {
      const msg = formatAgentFeedback(selected, selectedLine.line, selectedLine.text, feedbackNote);
      await api.termWrite(live.termId, `${msg}\r`);
      if (live.pane) markAgentSeen(live.pane);
      toast(t("git.sentToAgent", { agent: agentPane.label }), "success");
      selectedLine = null;
      feedbackNote = "";
    } catch (err) {
      toast(errorText(err), "error");
    } finally {
      sending = false;
    }
  }
</script>

{#snippet key(keys: string)}<span class="kbd h-4 px-1 text-[10px]" dir="ltr" aria-hidden="true">{keyLabel(keys)}</span>{/snippet}

<svelte:window onkeydowncapture={onkeydown} />

<Modal open title={t("git.changesTitle", { name })} width="max-w-[min(96vw,96rem)]" {onclose}>
  <!-- One height in every state (Modal's 90vh without its header and padding): the list and the diff scroll in it. In a
       narrow or very low window they keep a usable height and the whole content scrolls. -->
  <div class="flex min-h-[calc(90vh-5rem)] flex-col md:h-[calc(90vh-5rem)]" data-changes bind:this={content}>
    {#if !review}
      <div class="mb-3 flex shrink-0 flex-wrap items-center gap-2 border-b border-line pb-2.5 text-xs">
        {#if branches.length > 0}
          <div class="flex items-center gap-1.5">
            <Icon name="git-branch" size={13} class="text-muted" />
            <button
              type="button"
              class="field field-sm flex h-7 w-auto max-w-[14rem] items-center gap-1.5 py-0 font-mono text-xs"
              dir="ltr"
              data-branches
              title={keyHint(t("git.switchBranch"), viewKey("switchBranch"))}
              aria-keyshortcuts={viewKey("switchBranch")}
              aria-haspopup="menu"
              aria-expanded={!!branchMenu}
              aria-label={`${t("git.switchBranch")}: ${currentBranch || "HEAD"}`}
              disabled={!!busyOp}
              onclick={(e) => !closedByPress(e.currentTarget) && openBranches()}
            >
              <span class="truncate">{currentBranch || "HEAD"}</span><Icon name="chevron-down" size={12} class="shrink-0 text-muted" />
            </button>
            {@render key(viewKey("switchBranch"))}
            <button type="button" class="btn btn-sm h-7 gap-1.5 px-2 text-xs" disabled={!!busyOp} aria-keyshortcuts={viewKey("newBranch")} onclick={actions.newBranch}>
              {t("git.branchName")}{@render key(viewKey("newBranch"))}
            </button>
          </div>
        {/if}
        <div class="ms-auto flex items-center gap-1">
          {#if typeof api.gitSync === "function"}
            <button
              type="button"
              class="btn btn-sm h-7 gap-1.5 px-2 text-xs"
              disabled={!!busyOp}
              aria-busy={busyOp === "fetch"}
              aria-keyshortcuts={viewKey("gitFetch")}
              onclick={() => void syncRemote("fetch")}
            >
              {t("git.fetch")}{@render key(viewKey("gitFetch"))}
            </button>
            <button
              type="button"
              class="btn btn-sm h-7 gap-1.5 px-2 text-xs"
              disabled={!!busyOp}
              aria-busy={busyOp === "pull"}
              aria-keyshortcuts={viewKey("gitPull")}
              onclick={() => void syncRemote("pull")}
            >
              {t("git.pull")}{@render key(viewKey("gitPull"))}
            </button>
            <button
              type="button"
              class="btn btn-sm h-7 gap-1.5 px-2 text-xs"
              disabled={!!busyOp}
              aria-busy={busyOp === "push"}
              aria-keyshortcuts={viewKey("gitPush")}
              onclick={() => void syncRemote("push")}
            >
              {t("git.push")}{@render key(viewKey("gitPush"))}
            </button>
          {/if}
          <button
            type="button"
            class="btn-icon h-7 w-7"
            title={keyHint(t("git.refresh"), viewKey("gitRefresh"))}
            aria-keyshortcuts={viewKey("gitRefresh")}
            aria-label={t("git.refresh")}
            disabled={!!busyOp}
            onclick={refresh}
          >
            <Icon name="refresh" size={13} class={busyOp ? "animate-spin" : ""} />
          </button>
        </div>
      </div>
    {/if}
    {#if !list?.files.length}
      {#if error}
        <p role="alert" class={note}>{error}</p>
      {:else if !list}
        <p role="status" class="text-xs text-muted">{t("git.loading")}</p>
      {:else}
        <p class="empty">{t("git.noChanges")}</p>
      {/if}
    {:else}
      <div
        bind:this={grid}
        class="grid gap-3 md:min-h-72 md:flex-1 md:grid-cols-[minmax(0,19rem)_minmax(0,1fr)] md:grid-rows-[minmax(0,1fr)]"
      >
        <div class="flex min-w-0 flex-col gap-2 md:min-h-0">
          {#if list.files.length > 5 || fileFilter}
            <input
              type="search"
              class="field field-sm h-7 shrink-0 text-xs"
              bind:this={fileFilterEl}
              bind:value={fileFilter}
              title={keyHint(t("git.filterFiles"), "/")}
              placeholder={t("git.filterFiles")}
              aria-label={t("git.filterFiles")}
              autocomplete="off"
              onkeydown={(e) => {
                if (e.key !== "ArrowDown" || e.isComposing) return;
                e.preventDefault();
                focusRow();
              }}
            />
          {/if}
          {#if !review && typeof api.gitStage === "function"}
            <div class="flex shrink-0 items-center justify-between gap-1 text-[11px] text-muted">
              <span>{t("git.fileCount", { count: filteredFiles.length })}</span>
              <div class="flex items-center gap-1">
                {#if unstagedFiles.length > 0}
                  <button
                    type="button"
                    class="rounded px-1.5 py-0.5 hover:bg-wash hover:text-fg focus-visible:-outline-offset-2 disabled:pointer-events-none disabled:opacity-40"
                    disabled={!!busyOp}
                    data-stage-all
                    aria-keyshortcuts={viewKey("stageAll")}
                    onclick={stageAll}
                  >
                    {t("git.stageAll")} {@render key(viewKey("stageAll"))}
                  </button>
                {/if}
                {#if stagedFiles.length > 0}
                  <button
                    type="button"
                    class="rounded px-1.5 py-0.5 hover:bg-wash hover:text-fg focus-visible:-outline-offset-2 disabled:pointer-events-none disabled:opacity-40"
                    disabled={!!busyOp}
                    onclick={() =>
                      void runGitAction("unstageAll", () =>
                        api.gitUnstage(root, distro, withOrig(stagedFiles)),
                      )}
                  >
                    {t("git.unstageAll")}
                  </button>
                {/if}
              </div>
            </div>
          {/if}
          <ul class="max-h-[clamp(8rem,calc(90vh-19rem),60vh)] space-y-0.5 md:max-h-none md:min-h-0 overflow-auto pe-4 pb-1 [scrollbar-gutter:stable]" aria-label={t("git.files")}>
            {#each filteredFiles as f (f.path)}
              {@const parts = splitPath(f.path)}
              <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
              <li
                class="group flex items-center gap-0.5"
                data-file={f.path}
                onpointerenter={() => {
                  clearTimeout(hoverTimer);
                  hoverTimer = setTimeout(() => void readAhead([f]), 60);
                }}
                onpointerleave={() => clearTimeout(hoverTimer)}
              >
                <button
                  type="button"
                  data-file-row
                  tabindex={f.path === tabRow ? 0 : -1}
                  aria-keyshortcuts={canChange(f) ? "Space D" : undefined}
                  class="flex min-w-0 flex-1 flex-col rounded-md px-2 py-1.5 text-start text-xs hover:bg-wash focus-visible:-outline-offset-2 {selected === f.path
                    ? 'bg-wash'
                    : ''}"
                  aria-current={selected === f.path ? "true" : undefined}
                  title={f.orig ? `${f.orig} → ${f.path}` : f.path}
                  onclick={() => void select(f)}
                >
                  <span class="flex w-full min-w-0 items-center gap-1.5">
                    <span class="w-3 shrink-0 font-mono {COLOR[f.kind]}" aria-hidden="true">{LETTER[f.kind]}</span>
                    {#if f.staged}
                      <span
                        class="h-1.5 w-1.5 shrink-0 rounded-full bg-success"
                        title={t("git.staged")}
                        aria-hidden="true"
                      ></span>
                      <span class="sr-only">{t("git.staged")}</span>
                    {/if}
                    <span dir="ltr" class="min-w-0 flex-1 truncate text-start font-mono font-medium text-fg">{parts.name}</span>
                    {#if (f.insertions ?? 0) > 0 || (f.deletions ?? 0) > 0}
                      <span dir="ltr" class="shrink-0 font-mono text-[10px] tabular-nums" aria-hidden="true">
                        {#if f.insertions}<span class="text-success">+{f.insertions}</span>{/if}
                        {#if f.deletions}<span class="text-danger">−{f.deletions}</span>{/if}
                      </span>
                    {/if}
                  </span>
                  {#if parts.dir || f.orig}
                    <span dir="ltr" class="w-full truncate ps-4.5 text-start font-mono text-[10px] text-muted">
                      {f.orig ? (parts.dir ? `${f.orig} → ${parts.dir}` : `← ${f.orig}`) : parts.dir}
                    </span>
                  {/if}
                  <span class="sr-only">{t(`git.kind.${f.kind}`)}</span>
                </button>
                {#if canChange(f)}
                  {@const armed = confirmDiscard === f.path}
                  <div
                    class="flex shrink-0 items-center gap-1 pe-1 transition-opacity {armed || selected === f.path
                      ? 'pointer-events-auto opacity-100'
                      : 'pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100'}"
                  >
                    <button
                      type="button"
                      tabindex="-1"
                      class="btn-icon h-7 w-7 focus-visible:-outline-offset-2"
                      title={keyHint(f.staged && !f.unstaged ? t("git.unstage") : t("git.stage"), "Space")}
                      aria-label={`${f.staged && !f.unstaged ? t("git.unstage") : t("git.stage")}: ${f.path}`}
                      disabled={!!busyOp}
                      onclick={() => void toggleStage(f)}
                    >
                      <Icon name={f.staged && !f.unstaged ? "minus" : "plus"} size={13} />
                    </button>
                    <button
                      type="button"
                      tabindex="-1"
                      data-discard
                      class="btn-icon h-7 w-7 focus-visible:-outline-offset-2 {armed ? 'bg-danger-soft text-danger' : 'hover:text-danger'}"
                      title={armed ? `${t("git.discard")}?` : keyHint(t("git.discard"), "D")}
                      aria-label={armed ? `${t("git.discard")}?: ${f.path}` : `${t("git.discard")}: ${f.path}`}
                      disabled={!!busyOp}
                      onclick={(e) => void discardFile(f, e)}
                    >
                      <Icon name={armed ? "check" : "undo"} size={13} />
                    </button>
                  </div>
                {/if}
              </li>
            {/each}
          </ul>
          {#if fileFilter.trim() && !filteredFiles.length}
            <p class="empty py-4">{t("palette.noResults")}</p>
          {/if}
          {#if list.truncated}<p class="text-xs text-muted">{t("git.truncated", { shown: list.files.length })}</p>{/if}
          {#if !review && typeof api.gitCommit === "function"}
            <!-- Sticky: the diff can be taller than a small window, the commit button stays in view -->
            <form class="sticky bottom-0 mt-auto flex shrink-0 flex-col gap-1.5 border-t border-line bg-surface pt-2" onsubmit={doCommit}>
              <input
                type="text"
                class="field field-sm text-xs"
                data-commit
                bind:value={commitMsg}
                onkeydown={(e) => {
                  // Enter submits the form itself; with Ctrl the browser does not
                  if (e.key !== "Enter" || !(e.ctrlKey || e.metaKey) || e.repeat || e.isComposing) return;
                  e.preventDefault();
                  e.currentTarget.form?.requestSubmit();
                }}
                oninput={() => commitDrafts.set(draftKey, commitMsg)}
                placeholder={t("git.commitPlaceholder")}
                title={keyHint(t("git.commit"), viewKey("commit"))}
                aria-label={t("git.commitPlaceholder")}
                autocomplete="off"
                disabled={!!busyOp || hasConflicts}
              />
              <button
                type="submit"
                class="btn btn-primary btn-sm w-full"
                disabled={!!busyOp || !commitMsg.trim() || hasConflicts}
                aria-describedby={hasConflicts ? `${uid}-conflicts` : undefined}
              >
                {stagedFiles.length ? t("git.commitStaged", { count: stagedFiles.length }) : t("git.commitAll")}
                <span class="font-mono text-[10px]" dir="ltr" aria-hidden="true">{keyLabel("Ctrl+Enter")}</span>
              </button>
              {#if hasConflicts}
                <p id="{uid}-conflicts" class="text-xs text-muted">{t("git.resolveConflicts")}</p>
              {/if}
            </form>
          {/if}
        </div>
        <!-- A slow answer dims the diff that is still shown; a fast one never does -->
        <div
          class="flex min-w-0 flex-col md:min-h-0 {shown && shown.path !== selected ? 'opacity-50 transition-opacity delay-300 duration-0' : ''}"
          aria-busy={shown?.path !== selected}
          data-diff
        >
          {#if namedFile}
            {@const sp = splitPath(namedFile.path)}
            <div class="mb-2 flex shrink-0 items-center gap-2 rounded-md border border-line bg-surface/70 px-2.5 py-1.5 text-xs">
              <span class="w-3 shrink-0 font-mono font-semibold {COLOR[namedFile.kind]}" aria-hidden="true"
                >{LETTER[namedFile.kind]}</span
              >
              <!-- One line: whitespace between the spans would show (and copy) as a space inside the path -->
              <div dir="ltr" class="min-w-0 flex-1 break-all font-mono" data-selected-file-path>
                {#if namedFile.orig}<span class="text-muted">{namedFile.orig} → </span>{/if}{#if sp.dir}<span class="text-muted">{sp.dir}/</span>{/if}<span class="font-semibold text-fg-strong">{sp.name}</span>
              </div>
              {#if canChange(namedFile)}
                {@const armed = confirmDiscard === namedFile.path}
                <button
                  type="button"
                  class="btn btn-sm h-6 shrink-0 gap-1 px-2 text-[11px] {armed ? 'bg-danger-soft text-danger' : 'hover:text-danger'}"
                  title={armed ? `${t("git.discard")}?` : keyHint(t("git.discard"), "D")}
                  aria-label={armed ? `${t("git.discard")}?` : t("git.discard")}
                  disabled={!!busyOp}
                  onclick={(e) => void discardFile(namedFile, e)}
                >
                  <Icon name={armed ? "check" : "undo"} size={12} />
                  {armed ? `${t("git.discard")}?` : t("git.discard")}{@render key(armed ? "Enter" : "D")}
                </button>
              {/if}
              <button
                type="button"
                class="btn-icon h-6 w-6 shrink-0"
                title={t("fmMenu.copyPath")}
                aria-label={t("fmMenu.copyPath")}
                onclick={() => void copyText(namedFile.path, t("fm.pathCopied"), "app")}
              >
                <Icon name="copy" size={12} />
              </button>
            </div>
          {/if}
          {#if !shown || !shownFile}
            <p role="status" class="text-xs text-muted">{t("git.loading")}</p>
          {:else if !shown.diff}
            <p role="alert" class={note}>{shown.error}</p>
          {:else if shown.diff.binary}
            <p role="status" class={note}>{t("git.binary")}</p>
          {:else if shown.diff.tooLarge}
            <p role="status" class={note}>{t("git.tooLarge")}</p>
          {:else}
            {#key shown.path}
              <DiffView
                fill
                before={shown.diff.before ?? ""}
                after={shown.diff.after ?? ""}
                beforeLabel={review?.base ? review.base.slice(0, 7) : "HEAD"}
                afterLabel={t("git.workingTree")}
                selectedLine={liveAgent ? selectedLine : null}
                onSelectLine={liveAgent
                  ? (sel) => {
                      // Not on the last file's diff while the picked one is read: the note names the picked file
                      if (shown?.path === selected) selectedLine = sel;
                    }
                  : undefined}
              />
            {/key}
            {#if liveAgent && agentPane && selected && selectedLine}
              <form
                class="mt-3 flex shrink-0 flex-wrap items-center gap-2 rounded-lg border border-line bg-surface p-2"
                onsubmit={sendToAgent}
                data-send-to-agent
              >
                <span dir="ltr" class="max-w-xs truncate rounded bg-wash px-1.5 py-0.5 font-mono text-xs text-fg-2" title={`${selected}:${selectedLine.line}`}>
                  {selected}:{selectedLine.line}
                </span>
                <input
                  type="text"
                  class="field field-sm min-w-0 flex-1"
                  bind:value={feedbackNote}
                  placeholder={t("git.sendToAgentPlaceholder", { agent: agentPane.label })}
                  aria-label={t("git.sendToAgentLabel")}
                  autocomplete="off"
                />
                <button type="submit" class="btn btn-primary btn-sm shrink-0" disabled={sending}>
                  {t("git.sendToAgent")}
                </button>
                <button
                  type="button"
                  class="btn-icon shrink-0"
                  aria-label={t("common.cancel")}
                  onclick={(e) => {
                    const host = e.currentTarget.closest("dialog");
                    selectedLine = null;
                    feedbackNote = "";
                    queueMicrotask(() => host?.querySelector<HTMLElement>("[data-diff-line], button")?.focus());
                  }}
                >
                  <Icon name="x" size={14} />
                </button>
              </form>
            {:else if liveAgent && agentPane}
              <p class="mt-2 text-xs text-muted">{t("git.selectLineHint", { agent: agentPane.label })}</p>
            {/if}
          {/if}
          <!-- A refresh that failed, last: nothing above it moves -->
          {#if error}<p role="alert" class="mt-2 {note}">{error}</p>{/if}
        </div>
      </div>
    {/if}
  </div>
  {#if branchMenu}
    {@const r = branchMenu.button.getBoundingClientRect()}
    <ContextMenu x={isRtl() ? r.right : r.left} y={r.bottom + 4} button={branchMenu.button} items={branchMenu.items} onclose={() => (branchMenu = null)} />
  {/if}
  {#if creating}
    <GitBranchDialog {root} {distro} {name} base={currentBranch || "HEAD"} onclose={() => (creating = false)} />
  {/if}
</Modal>
