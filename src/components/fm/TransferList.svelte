<script lang="ts" module>
  type Filter = "all" | "active" | "queued" | "failed" | "done";
  /** The list filter of each connection, kept while the app runs */
  const filters = $state<Record<string, Filter>>({});
  /** Whether each connection's list is collapsed, kept across remounts */
  const collapsedBy = $state<Record<string, boolean>>({});
  /** Rows rendered at most; the rest stay reachable through the filter, search and Ctrl+A */
  const MAX_ROWS = 300;
</script>

<script lang="ts">
  import { tick, untrack } from "svelte";
  import { SvelteSet } from "svelte/reactivity";
  import { fmtDate, fmtNumber, isRtl, locale, t } from "../../lib/i18n.svelte";
  import { actionKeys, viewAction } from "../../lib/leaderKeys";
  import { keyHint } from "../../lib/settings.svelte";
  import { copyText, errorText } from "../../lib/toast.svelte";
  import {
    classify,
    errorReport,
    failedItems,
    groupFailed,
    kindHint,
    kindTitle,
    RETRY_DELAYS,
    type ErrorInfo,
    type FailedItem,
  } from "../../lib/transferErrors";
  import {
    canPauseTransfer,
    cancelTransfer,
    cancelTransfers,
    clearTransfers,
    compareChecksum,
    connScope,
    isAutoPaused,
    moveTransfer,
    moveTransferTop,
    pauseAll,
    pauseTransfer,
    pauseTransfers,
    protocolOf,
    removeTransfers,
    restartTransfer,
    restartTransfers,
    resumeAll,
    canOverwrite,
    canRetryFailed,
    overwriteTransfer,
    resumeTransfer,
    resumeTransfers,
    retryFailed,
    retryFailedItems,
    retryNow,
    transferCounts,
    transferSummary,
    transfers,
    transferLog,
    type Transfer,
    type TransferLogEntry,
  } from "../../lib/transfers.svelte";
  import ConfirmDialog from "../ConfirmDialog.svelte";
  import ContextMenu, { closedByPress, type MenuItem } from "../ContextMenu.svelte";
  import Icon from "../Icon.svelte";
  import Modal from "../Modal.svelte";
  import { capturePointer } from "../pointerDrag";
  import { formatSize } from "./util";

  let { connId, onreveal }: { connId: string; onreveal?: (t: Transfer, end: "from" | "to") => void } = $props();
  const uid = $props.id();

  /** Everything the list needs to know about its transfers, in one pass: each file that ends changes it */
  function survey() {
    const list: Transfer[] = [];
    const by: Record<Filter, Transfer[]> = { all: list, active: [], queued: [], failed: [], done: [] };
    const states = new Map<string, string>();
    /** 1-based place of each waiting transfer in this connection's queue (start order over the waiting transfers using
     * it: a server-to-server copy waits in both its source and target connection's lines) */
    const positions = new Map<string, number>();
    let [finished, userPaused, ticking, anyPausable] = [false, false, false, false];
    let activeN = 0;
    for (const x of transfers) {
      // A server-to-server copy shows on both of its connections
      if (x.connId !== connId && x.dstConnId !== connId) continue;
      const state = stateOf(x);
      list.push(x);
      by[BUCKET[state] ?? "done"].push(x);
      states.set(x.id, state);
      if (state === "queued") positions.set(x.id, positions.size + 1);
      finished ||= isFinished(x) && state !== "retry";
      userPaused ||= state === "paused";
      ticking ||= state === "retry" || state === "running";
      anyPausable ||= pausable(x);
      if (isActive(x)) activeN++;
    }
    return { list, by, states, positions, finished, userPaused, ticking, anyPausable, activeN, base: transferCounts(connId) };
  }
  // In a long list small files end many times a second: it is read again at most every 250 ms then
  let frozen = $state.raw<ReturnType<typeof survey> | null>(null);
  let thawed = true;
  const facts = $derived(frozen ?? survey());
  $effect(() => {
    if (facts.list.length <= MAX_ROWS || untrack(() => frozen)) return;
    if (thawed) {
      thawed = false;
      return;
    }
    frozen = facts;
    setTimeout(() => {
      thawed = true;
      frozen = null;
    }, 250);
  });
  const { list, base, finished, userPaused, anyPausable, activeN } = $derived(facts);
  const sum = $derived(transferSummary(connId, base));
  const busy = $derived(sum.active + sum.queued);
  const failedN = $derived(sum.failed + sum.partial);
  const allFailed = $derived(sum.failed > 0 && !sum.partial && !sum.done && !busy && !sum.paused);
  const aggregate = $derived(
    [
      fmtNumber(Math.floor(sum.pct) / 100, { style: "percent" }),
      sum.rate > 0 ? speedText(sum.rate) : "",
      sum.eta !== null ? `~${formatEta(Math.ceil(sum.eta))}` : "",
    ]
      .filter(Boolean)
      .join(" · "),
  );

  const ROW_ORDER: Filter[] = ["active", "queued", "failed", "done"];
  const FILTERS: Filter[] = ["all", "active", "queued", "failed", "done"];
  /** Filter of each `stateOf`, the others are done; one waiting for its automatic retry counts as queued (as in transferSummary) */
  const BUCKET: Record<string, Filter> = {
    running: "active", paused: "active", reconnect: "active", queued: "queued", retry: "queued", error: "failed", partial: "failed",
  };
  const filter = $derived(filters[connId] ?? "all");
  let query = $state("");
  const view = $derived.by(() => {
    const q = list.length > 10 ? query.trim().toLowerCase() : "";
    const match = (rows: Transfer[]) =>
      q ? rows.filter((x) => [x.name, x.from, x.to].some((s) => s.toLowerCase().includes(q))) : rows;
    const found = match(facts.by[filter]);
    // Not every row is drawn: the working ones must not be behind hundreds of finished ones
    return found.length <= MAX_ROWS || filter !== "all" ? found : ROW_ORDER.flatMap((f) => match(facts.by[f]));
  });

  const shown = $derived(view.length > MAX_ROWS ? view.slice(0, MAX_ROWS) : view);
  const collapsed = $derived(collapsedBy[connId] ?? false);
  /** Overall "done / all" jobs of this connection (cancelled ones left out) */
  const jobsN = $derived(sum.done + busy + sum.paused + failedN);
  let listHeight = $state(180);
  const clampHeight = (h: number) => Math.round(Math.max(110, Math.min(Math.max(220, window.innerHeight * 0.5), h)));
  function startResize(e: PointerEvent): void {
    const startY = e.clientY;
    const startH = listHeight;
    capturePointer(e, (ev) => (listHeight = clampHeight(startH + (startY - ev.clientY))));
  }

  let logOpen = $state(false);
  const scope = $derived(connScope(connId));
  const log = $derived(transferLog.filter((x) => x.connId === connId || x.dstConnId === connId || (scope !== undefined && x.scopes?.includes(scope))));
  let detailsOpen = $state(false);
  let detailsId = $state("");
  const details = $derived(transfers.find((x) => x.id === detailsId));

  const expanded = new SvelteSet<string>();
  const selected = new SvelteSet<string>();
  $effect(() => {
    if (detailsOpen && !details) detailsOpen = false;
    for (const id of [...expanded]) if (!facts.states.has(id)) expanded.delete(id);
    for (const id of [...selected]) if (!facts.states.has(id)) selected.delete(id);
  });
  let cursorId = $state<string | null>(null);
  let anchorId: string | null = null;
  /** Roving tabindex: the row (and its buttons) in the Tab order */
  const focusId = $derived(view.some((x) => x.id === cursorId) ? cursorId : view[0]?.id);
  let grid: HTMLDivElement | undefined = $state();
  let menu = $state<{ x: number; y: number; items: MenuItem[]; opener?: HTMLElement } | null>(null);
  let moreButton = $state<HTMLButtonElement>();

  // Countdown of automatic retries and time elapsed: ticks only while one is shown
  let now = $state(Date.now());
  const ticking = $derived(facts.ticking);
  $effect(() => {
    if (!ticking) return;
    now = Date.now();
    const id = setInterval(() => (now = Date.now()), 1000);
    return () => clearInterval(id);
  });

  // Screen readers hear state changes (finished, failed, partly failed), never progress ticks
  const seen = new Map<string, string>();
  let announcement = $state("");
  $effect(() => {
    const said: string[] = [];
    const { states } = facts;
    for (const [i, [id, s]] of [...states].entries()) {
      const prev = seen.get(id);
      seen.set(id, s);
      if (prev === undefined || prev === s) continue;
      const x = list[i];
      if (s === "done") said.push(t("fmTransfers.announce.done", { name: x.name }));
      else if (s === "partial") said.push(t("fmTransfers.announce.partial", { name: x.name, count: failedCount(x.error ?? "") }));
      else if (s === "error") said.push(t("fmTransfers.announce.failed", { name: x.name, error: kindTitle(classify(x.error ?? "").kind) }));
    }
    for (const id of seen.keys()) if (!states.has(id)) seen.delete(id);
    if (!said.length) return;
    // Cleared first so the same sentence twice in a row is read again
    const text = said.join(" ");
    announcement = "";
    void tick().then(() => (announcement = text));
  });

  function isFinished(x: Transfer): boolean {
    return x.status === "done" || x.status === "error" || x.status === "cancelled";
  }

  function stateOf(x: Transfer): string {
    if (x.status === "paused" && isAutoPaused(x)) return "reconnect";
    if (x.status !== "error") return x.status;
    if (x.retryAt !== null) return "retry";
    return classify(x.error ?? "").kind === "partial" ? "partial" : "error";
  }

  // Unit abbreviations come from Intl per language (en: 3m 15s, tr: 3d 15sn)
  const unit = (n: number, u: "second" | "minute" | "hour") => fmtNumber(n, { style: "unit", unit: u, unitDisplay: "narrow" });

  function formatEta(secs: number): string {
    if (secs < 60) return unit(secs, "second");
    const h = Math.floor(secs / 3600);
    const m = Math.floor((secs % 3600) / 60);
    const s = secs % 60;
    if (h > 0) return m > 0 ? `${unit(h, "hour")} ${unit(m, "minute")}` : unit(h, "hour");
    return s > 0 ? `${unit(m, "minute")} ${unit(s, "second")}` : unit(m, "minute");
  }

  // LRI…PDI: keep a size with Latin units ("1,0 MiB", "4.0 MiB/s") from being reversed in a right-to-left sentence
  function isolate(s: string): string {
    return isRtl() ? String.fromCodePoint(0x2066) + s + String.fromCodePoint(0x2069) : s;
  }
  function size(n: number): string {
    return isolate(formatSize(n, locale()));
  }
  function speedText(n: number): string {
    return isolate(t("fmTransfers.rate", { size: formatSize(n, locale()) }));
  }
  const percent = (p: number) => fmtNumber(p / 100, { style: "percent" });

  /** A transfer or a log entry */
  type Stats = Omit<TransferLogEntry, "at">;

  const statusText = (x: Stats) =>
    x.status === "paused" ? t("transferQueue.status.paused") : t(`fmTransfers.status.${x.status}`);

  /** Seconds of the last run (running: so far); none for a paused, waiting or cancelled one */
  function runSeconds(x: Stats): number | null {
    if (!x.startedAt) return null;
    if (x.status === "running") return Math.max(0, (now - x.startedAt) / 1000);
    if ((x.status === "done" || x.status === "error") && x.finishedAt) return Math.max(0, (x.finishedAt - x.startedAt) / 1000);
    return null;
  }

  /** Seconds of all runs together: a pause in between is not counted, a resumed transfer does not start over */
  function seconds(x: Stats): number | null {
    const last = runSeconds(x);
    if (last === null) return null;
    // Once ended, elapsed already includes the last run (entries of older versions lack it)
    return x.status === "running" ? last + (x.elapsed ?? 0) / 1000 : x.elapsed !== undefined ? x.elapsed / 1000 : last;
  }

  /** Average bytes per second of the last run, counting only bytes it transferred itself (not resumed ones) */
  function rate(x: Stats): number | null {
    const secs = runSeconds(x);
    return secs !== null && secs > 0 ? Math.max(0, x.done - (x.resumedDone ?? 0)) / secs : null;
  }

  /** Finished: "12 files · 340 MB · 41s"; the file count only once the backend reported the final one */
  function summary(x: Stats): string {
    const secs = seconds(x);
    return [
      x.paths && x.files !== undefined ? t("fmTransfers.files", { count: x.files }) : "",
      x.total ? size(x.total) : "",
      secs !== null ? formatEta(Math.ceil(secs)) : "",
    ]
      .filter(Boolean)
      .join(" · ");
  }

  /** Transferred files of a partial job; unknown (null) when failed + retried entries outnumber the reported file count */
  const okCount = (x: Stats & { retried?: number }, failed: number) => {
    const rem = failed + (x.retried ?? 0);
    return x.files !== undefined && x.files >= rem ? x.files - rem : null;
  };

  /** Real number of failed entries of a partial job: the backend's count, its item list is bounded */
  function failedCount(raw: string): number {
    const n = failedItems(raw).length;
    try {
      return Math.max(n, Number(JSON.parse(raw.slice(raw.indexOf("|") + 1)).count) || 0);
    } catch {
      return n;
    }
  }

  // The FTP reply already starts with its code ("553 Could not create file."); SFTP codes mean nothing to users.
  const replyText = (info: ErrorInfo) => info.reply ?? (info.code !== undefined ? String(info.code) : "");

  /** Second line of a failed row: the server reply or the message; a partial job's failures by kind */
  function errorLine(raw: string): string {
    const info = classify(raw);
    if (info.kind === "partial") {
      const groups = groupFailed(failedItems(raw));
      if (groups.length) return groups.map((g) => `${kindTitle(g.kind)} ×${fmtNumber(g.items.length)}`).join(" · ");
    }
    return info.reply ? replyText(info) : errorText(raw);
  }

  function detail(x: Transfer): string {
    if (x.status === "error" && x.retryAt !== null) {
      const tries = RETRY_DELAYS[classify(x.error ?? "").kind]?.length ?? x.attempt + 1;
      const secs = Math.max(0, Math.ceil((x.retryAt - now) / 1000));
      return t("fmTransfers.retryIn", { n: x.attempt + 1, max: tries, time: formatEta(secs) });
    }
    if (x.status === "error") {
      const info = classify(x.error ?? "");
      if (info.kind !== "partial") return kindTitle(info.kind);
      const failed = failedCount(info.raw);
      const ok = okCount(x, failed);
      const text = t("fmTransfers.failedCount", { count: fmtNumber(failed) });
      return ok === null ? text : `${fmtNumber(ok)}/${fmtNumber(x.files ?? 0)} · ${text}`;
    }
    if (x.status === "queued") return t("fmTransfers.queuedAt", { n: queuePos(x) });
    if (x.status === "running" && !x.total && x.files !== undefined) return t("fm.scanning", { count: x.files });
    if (x.status === "done") {
      const base =
        x.retried && x.files !== undefined
          ? `${fmtNumber(okCount(x, 0) ?? x.files)}/${fmtNumber(x.files)} · ${t("fmTransfers.retried", { count: fmtNumber(x.retried) })}`
          : statusText(x);
      const skipped = x.skippedByPolicy ? `⤼ ${t("fmTransfers.skipped", { count: fmtNumber(x.skippedByPolicy) })}` : "";
      return [base, summary(x), skipped].filter(Boolean).join(" · ");
    }
    if (x.status === "paused" && isAutoPaused(x)) return t("fmTransfers.waitingReconnect");
    if (x.status !== "running" || !x.total) return statusText(x);
    if (x.checking) return `${t("fmTransfers.checking")} · ${size(x.done)} / ${size(x.total)}`;
    const speed = x.rate > 0 || x.stalled ? x.rate : (rate(x) ?? 0);
    const eta = speed > 0 ? Math.ceil(Math.max(0, x.total - x.done) / speed) : null;
    const progress = t("fmTransfers.progress", { done: size(x.done), total: size(x.total), rate: speedText(speed) });
    return [
      progress,
      eta !== null ? t("status.transfersLeft", { time: formatEta(eta) }) : "",
      t("fmTransfers.elapsed", { time: formatEta(Math.floor(seconds(x) ?? 0)) }),
    ]
      .filter(Boolean)
      .join(" · ");
  }

  const queuePos = (x: Transfer) => facts.positions.get(x.id) ?? 0;

  /** A planned path relative to the transferred folder (paths are remote: the source of a download, the target of an upload) */
  function relative(x: Transfer, path: string): string {
    for (const root of [x.from, x.to]) {
      const prefix = root.endsWith("/") ? root : `${root}/`;
      if (path.startsWith(prefix)) return path.slice(prefix.length);
    }
    return path;
  }

  function retry(xs: Transfer[]): void {
    const partial = xs.filter((x) => stateOf(x) === "partial");
    const failed = xs.filter((x) => x.status === "error" && !partial.includes(x));
    restartTransfers(xs.filter((x) => x.status === "cancelled"));
    for (const x of partial) retryFailedItems(x.id);
    resumeTransfers(failed);
  }

  const canRetry = (x: Transfer) => x.status === "cancelled" || canRetryFailed(x);
  /** Failed, with an automatic retry scheduled: still pausable and cancellable */
  const waiting = (x: Transfer) => x.status === "error" && x.retryAt !== null;
  /** S3/WebDAV cannot resume, so they offer only cancel */
  const pausable = (x: Transfer) => canPauseTransfer(x) && (x.status === "running" || x.status === "queued" || waiting(x));
  const isActive = (x: Transfer) => x.status === "running" || x.status === "queued" || x.status === "paused" || waiting(x);
  let cancelAllOpen = $state(false);
  const cancelAll = (xs: Transfer[]) => cancelTransfers(xs);
  const canRetryGroup = (items: FailedItem[]) => classify(items[0]?.error ?? "").actions.includes("retry");

  const copy = (text: string) => copyText(text, t("fmTransfers.copied"), "app");

  /** "Show in folder" opens the destination; a server-to-server copy's one may be on another connection's file manager */
  const canReveal = (x: Transfer) => !!onreveal && (x.direction !== "remote" || x.dstConnId === connId);
  const reveal = (x: Transfer) => onreveal?.(x, "to");

  function openDetails(x: Transfer): void {
    detailsId = x.id;
    detailsOpen = true;
  }

  function toggle(id: string): void {
    if (expanded.has(id)) expanded.delete(id);
    else expanded.add(id);
  }

  /** The row's selection when it is part of a multi-selection, else the row itself */
  function targets(x: Transfer): Transfer[] {
    const sel = view.filter((y) => selected.has(y.id));
    return selected.has(x.id) && sel.length > 1 ? sel : [x];
  }

  function remove(xs: Transfer[]): void {
    const ids = xs.filter(isFinished).map((x) => x.id);
    if (ids.length) removeTransfers(ids);
  }

  function focusRow(i: number): void {
    const x = shown[Math.max(0, Math.min(i, shown.length - 1))];
    if (!x) return;
    cursorId = x.id;
    grid?.querySelector<HTMLElement>(`[data-id="${CSS.escape(x.id)}"]`)?.focus();
  }

  function onRowClick(e: MouseEvent, x: Transfer, i: number): void {
    cursorId = x.id;
    if (e.shiftKey && anchorId) {
      const a = view.findIndex((y) => y.id === anchorId);
      if (a >= 0) {
        selected.clear();
        for (const y of view.slice(Math.min(a, i), Math.max(a, i) + 1)) selected.add(y.id);
        return;
      }
    }
    anchorId = x.id;
    if (e.ctrlKey || e.metaKey) {
      if (selected.has(x.id)) selected.delete(x.id);
      else selected.add(x.id);
    } else if (!(e.target as Element).closest("button")) {
      selected.clear();
      selected.add(x.id);
    }
  }

  function onRowKey(e: KeyboardEvent, x: Transfer, i: number): void {
    if (e.target !== e.currentTarget) return;
    const mod = e.ctrlKey || e.metaKey || e.altKey;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      focusRow(i + (e.key === "ArrowDown" ? 1 : -1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (e.shiftKey) openDetails(x);
      else if (isFinished(x)) toggle(x.id);
    } else if (e.key === "Delete") {
      e.preventDefault();
      remove(targets(x));
      void tick().then(() => focusRow(i));
    } else if (e.key.toLowerCase() === "a" && (e.ctrlKey || e.metaKey) && !e.altKey) {
      e.preventDefault();
      selected.clear();
      for (const y of view) selected.add(y.id);
    } else if (e.key.toLowerCase() === "r" && !mod) {
      e.preventDefault();
      retry(targets(x));
    } else if (viewAction(e, "Q")) {
      e.preventDefault();
      const id = viewAction(e, "Q");
      if (id === "pauseTransfers") (anyPausable ? pauseAll : resumeAll)(connId);
      else if (id === "clearTransfers") clearTransfers(connId, "finished");
      else if (id === "cancelTransfers" && activeN) cancelAllOpen = true;
    } else if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
      e.preventDefault();
      const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
      openRowMenu(x, isRtl() ? r.right - 16 : r.left + 16, r.bottom);
    }
  }

  function openRowMenu(x: Transfer, px: number, py: number): void {
    if (!selected.has(x.id)) {
      selected.clear();
      selected.add(x.id);
    }
    cursorId = x.id;
    const sel = targets(x);
    const many = (label: string, xs: Transfer[]) =>
      sel.length > 1 ? t("fmTransfers.forSelection", { action: label, count: fmtNumber(xs.length) }) : label;
    const items: MenuItem[] = [];
    const retryable = sel.filter(canRetry);
    const replaceable = sel.filter(canOverwrite);
    if (replaceable.length)
      items.push({ label: many(t("fm.overwrite"), replaceable), icon: "upload", run: () => replaceable.forEach((y) => overwriteTransfer(y.id)) });
    if (retryable.length)
      items.push({ label: many(t("transferQueue.retry"), retryable), icon: "refresh", keys: "R", run: () => retry(retryable) });
    const resumable = sel.filter((y) => stateOf(y) === "paused");
    if (sel.length > 1) {
      const running = sel.filter(pausable);
      if (running.length) items.push({ label: many(t("transferQueue.pause"), running), icon: "pause", run: () => pauseTransfers(running) });
      if (resumable.length) items.push({ label: many(t("transferQueue.resume"), resumable), icon: "play", run: () => resumeTransfers(resumable) });
    }
    if (sel.length === 1) {
      if (pausable(x))
        items.push({ label: t("transferQueue.pause"), icon: "pause", run: () => void pauseTransfer(x.id) });
      if (resumable.length) items.push({ label: t("transferQueue.resume"), icon: "play", run: () => resumeTransfer(x.id) });
      if (x.status === "queued")
        items.push({
          label: t("transferQueue.moveTop"),
          icon: "arrow-up",
          run: () => {
            moveTransferTop(x.id, connId);
          },
        });
      if (x.error) items.push({ label: t("fmTransfers.copyError"), icon: "copy", sep: true, run: () => void copy(errorText(x.error ?? "")) });
      items.push({ label: t("fmTransfers.copySource"), icon: "copy", sep: !x.error, run: () => void copy(x.from) });
      items.push({ label: t("fmTransfers.copyTarget"), icon: "copy", run: () => void copy(x.to) });
      const protocol = protocolOf(x);
      if (x.status === "done" && x.direction !== "remote" && (protocol === "sftp" || protocol === "ftp") && x.files === undefined) {
        const [remote, local] = x.direction === "upload" ? [x.to, x.from] : [x.from, x.to];
        items.push({ label: t("fm.checksum"), icon: "check", run: () => void compareChecksum(protocol, x.connId, remote, local) });
      }
      if (canReveal(x)) items.push({ label: t("fmTransfers.reveal"), icon: "folder", run: () => reveal(x) });
    }
    const removable = sel.filter(isFinished);
    if (removable.length) items.push({ label: many(t("fmTransfers.remove"), removable), icon: "trash", sep: true, keys: "Delete", run: () => remove(removable) });
    const cancellable = sel.filter(isActive);
    if (cancellable.length)
      items.push({
        label: many(t("fmTransfers.cancel"), cancellable),
        icon: "x",
        danger: true,
        sep: !removable.length,
        run: () => cancelAll(cancellable),
      });
    menu = { x: px, y: py, items };
  }

  function openMoreMenu(e: MouseEvent): void {
    if (closedByPress(e.currentTarget as HTMLElement)) return;
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const items: MenuItem[] = [{ label: t("fmTransfers.log"), icon: "clock", run: () => (logOpen = true) }];
    if (finished) items.push(...clearItems());
    menu = { x: isRtl() ? r.right : r.left, y: r.bottom, items, opener: e.currentTarget as HTMLElement };
  }

  function clearItems(): MenuItem[] {
    const items: MenuItem[] = [];
    if (sum.done) items.push({ label: t("fmTransfers.clearDone"), icon: "check", run: () => clearTransfers(connId, "done") });
    if (list.some((x) => x.status === "error" && x.retryAt === null))
      items.push({ label: t("fmTransfers.clearFailed"), icon: "alert", run: () => clearTransfers(connId, "failed") });
    items.push({ label: t("fmTransfers.clearFinished"), icon: "trash", run: () => clearTransfers(connId, "finished") });
    items[0].sep = true;
    return items;
  }

  function segKeys(e: KeyboardEvent): void {
    const btns = [...(e.currentTarget as HTMLElement).querySelectorAll<HTMLButtonElement>("button")];
    const i = btns.indexOf(document.activeElement as HTMLButtonElement);
    const step = (e.key === "ArrowRight") !== isRtl() ? 1 : -1;
    const next =
      e.key === "Home" ? btns[0]
      : e.key === "End" ? btns.at(-1)
      : e.key === "ArrowLeft" || e.key === "ArrowRight" ? btns[(i + step + btns.length) % btns.length]
      : undefined;
    if (!next) return;
    e.preventDefault();
    next.focus();
    next.click();
  }

  // Log: errors are stored raw and translated here
  type LogFilter = "all" | "errors" | "skipped";
  let logFilter = $state<LogFilter>("all");
  let logQuery = $state("");
  const isSkipped = (e: TransferLogEntry) => !!e.error && classify(e.error).kind === "partial";
  const logView = $derived.by(() => {
    const q = logQuery.trim().toLowerCase();
    return log.filter(
      (e) =>
        (logFilter === "all" || (logFilter === "errors" ? e.status === "error" : isSkipped(e))) &&
        (!q || [e.name, e.from, e.to, e.error ? errorText(e.error) : ""].some((s) => s.toLowerCase().includes(q))),
    );
  });

  const when = (ms: number) => fmtDate(ms, { dateStyle: "short", timeStyle: "medium" });
  const logText = () =>
    logView
      .map((e) =>
        [`${when(e.at)} ${statusText(e)} ${e.name}`, `  ${e.from} → ${e.to}`, ...(e.error ? [`  ${errorText(e.error)}`] : [])].join("\n"),
      )
      .join("\n");
</script>

{#snippet segments(label: string, items: { id: string; label: string; count: number }[], value: string, set: (v: string) => void)}
  <!-- Arrow keys, Home and End move between the options (roving tabindex); scrolls sideways when the pane is too narrow -->
  <div class="segmented h-7 max-w-full overflow-x-auto" role="toolbar" aria-label={label} tabindex="-1" onkeydown={segKeys}>
    {#each items as s (s.id)}
      <button
        type="button"
        class="segment px-2 focus-visible:-outline-offset-2 {s.count ? '' : 'text-muted'}"
        aria-pressed={value === s.id}
        tabindex={value === s.id ? 0 : -1}
        onclick={() => set(s.id)}
      >
        {s.label}
        <span class="tabular-nums text-subtle">{fmtNumber(s.count)}</span>
      </button>
    {/each}
  </div>
{/snippet}

<!-- "Server: {reply}" with the reply isolated, so "553 Could not create file." keeps its order in a right-to-left sentence -->
{#snippet serverReply(reply: string)}
  {@const [pre, post] = t("fmTransfers.serverReply", { reply: "\u0000" }).split("\u0000")}
  {pre}<bdi>{reply}</bdi>{post}
{/snippet}

<div class="sr-only" aria-live="polite">{announcement}</div>

{#if list.length || log.length}
  <section class="@container relative shrink-0 border-t border-line bg-surface text-xs" aria-label={t("fmTransfers.title")}>
    {#if !collapsed && list.length}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
      <div
        class="h-1.5 w-full cursor-row-resize transition-colors hover:bg-primary-500/35 focus-visible:bg-primary-500/50 focus-visible:outline-none"
        role="separator"
        aria-orientation="horizontal"
        aria-label={t("fmTransfers.resize")}
        aria-valuenow={listHeight}
        aria-valuemin={110}
        aria-valuemax={500}
        tabindex="0"
        onpointerdown={startResize}
        onkeydown={(e) => {
          if (e.key === "ArrowUp") {
            e.preventDefault();
            listHeight = clampHeight(listHeight + 24);
          } else if (e.key === "ArrowDown") {
            e.preventDefault();
            listHeight = clampHeight(listHeight - 24);
          }
        }}
      ></div>
    {/if}
    <div class="flex min-h-8 flex-wrap items-center gap-1 ps-1 pe-1.5 py-0.5">
      <button
        type="button"
        class="btn-icon size-6"
        aria-expanded={!collapsed}
        aria-controls="{uid}-list"
        aria-label={t(collapsed ? "fmTransfers.show" : "fmTransfers.hide")}
        title={t(collapsed ? "fmTransfers.show" : "fmTransfers.hide")}
        onclick={() => (collapsedBy[connId] = !collapsed)}
      >
        <Icon name={collapsed ? "chevron-right" : "chevron-down"} size={14} class="rtl:-scale-x-100" />
      </button>
      <h3 class="eyebrow min-w-0 shrink-0">{t("fmTransfers.title")}</h3>
      {#if busy}
        <span class="badge">{t("fmTransfers.active", { count: busy })}</span>
        <span class="shrink-0 tabular-nums text-muted">{t("fmTransfers.doneOf", { done: fmtNumber(sum.done), total: fmtNumber(jobsN) })}</span>
        <span class="hidden shrink-0 tabular-nums text-muted @min-[28rem]:inline">{aggregate}</span>
      {:else if userPaused}
        <span class="badge"><Icon name="pause" size={12} />{t("transferQueue.status.paused")}</span>
      {:else if sum.paused}
        <span class="badge"><Icon name="unplug" size={12} />{t("fmTransfers.waitingReconnect")}</span>
      {:else if sum.done && !failedN}
        <span class="badge"><Icon name="check" size={12} class="text-success" />{t("fmTransfers.completedCount", { count: fmtNumber(sum.done) })}</span>
      {/if}
      {#if failedN}
        <span class="badge {sum.failed ? 'text-danger' : 'text-warning'}">
          <Icon name="alert" size={12} />{t("fmTransfers.failedCount", { count: fmtNumber(failedN) })}
        </span>
      {/if}
      <div class="ms-auto flex shrink-0 items-center gap-1">
        {#if failedN && list.some(canRetryFailed)}
          <button
            type="button"
            class="btn btn-ghost btn-xs"
            aria-label={t("transferQueue.retryFailed")}
            title={t("transferQueue.retryFailed")}
            onclick={() => retryFailed(connId)}
          >
            <Icon name="refresh" size={12} />
            <span class="hidden @min-[28rem]:inline">{t("transferQueue.retryFailed")}</span>
          </button>
        {/if}
        <!-- Both while some run and others wait for the user (added with "Add to queue", or paused) -->
        {#if anyPausable}
          <button
            type="button"
            class="btn-icon size-6"
            aria-label={t("transferQueue.pauseAll")}
            title={keyHint(t("transferQueue.pauseAll"), actionKeys("pauseTransfers"))}
            onclick={() => pauseAll(connId)}
          >
            <Icon name="pause" size={14} />
          </button>
        {/if}
        {#if userPaused}
          <button
            type="button"
            class="btn-icon size-6"
            aria-label={t("transferQueue.resumeAll")}
            title={keyHint(t("transferQueue.resumeAll"), actionKeys("pauseTransfers"))}
            onclick={() => resumeAll(connId)}
          >
            <Icon name="play" size={14} />
          </button>
        {/if}
        {#if finished && !busy}
          <button
            type="button"
            class="btn btn-ghost btn-xs"
            aria-label={t("fmTransfers.clearFinished")}
            title={keyHint(t("fmTransfers.clearFinished"), actionKeys("clearTransfers"))}
            onclick={() => clearTransfers(connId, "finished")}
          >
            <Icon name="trash" size={12} />
            <span class="hidden @min-[28rem]:inline">{t("fmTransfers.clearFinished")}</span>
          </button>
        {/if}
        {#if activeN}
          <button
            type="button"
            class="btn-icon size-6"
            aria-label={t("fmTransfers.cancelAll")}
            title={keyHint(t("fmTransfers.cancelAll"), actionKeys("cancelTransfers"))}
            onclick={() => (cancelAllOpen = true)}
          >
            <Icon name="x" size={14} />
          </button>
        {/if}
        {#if log.length}
          <button
            type="button"
            class="btn-icon size-6"
            aria-label={t("fmTransfers.log")}
            title={t("fmTransfers.log")}
            onclick={() => (logOpen = true)}
          >
            <Icon name="clock" size={14} />
          </button>
        {/if}
        <button
          bind:this={moreButton}
          type="button"
          class="btn-icon size-6"
          aria-haspopup="menu"
          aria-expanded={menu?.opener === moreButton}
          aria-label={t("fmTransfers.moreActions")}
          title={t("fmTransfers.moreActions")}
          onclick={openMoreMenu}
        >
          <Icon name="more" size={14} />
        </button>
      </div>
    </div>
    {#if busy || failedN}
      {@const tone = !failedN ? "bg-primary-500" : allFailed ? "bg-danger-border" : "bg-warning-border"}
      {#if busy}
        <div
          class="h-1 w-full overflow-hidden bg-line"
          role="progressbar"
          aria-label={t("fmTransfers.overallProgress")}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(sum.pct)}
          aria-valuetext={aggregate}
        >
          <div class="h-full {tone} transition-[width]" style="inline-size: {sum.pct}%"></div>
        </div>
      {:else}
        <div class="h-1 w-full {tone}" aria-hidden="true"></div>
      {/if}
    {/if}
    {#if !collapsed}
      {#if list.length}
        <div class="flex flex-wrap items-center gap-1.5 border-t border-hairline px-1.5 py-1">
          {@render segments(
            t("fmTransfers.filterLabel"),
            FILTERS.map((f) => ({ id: f, label: t(`fmTransfers.filter.${f}`), count: facts.by[f].length })),
            filter,
            (v) => (filters[connId] = v as Filter),
          )}
          {#if list.length > 10}
            <input
              type="search"
              class="field field-sm ms-auto w-40 min-w-0"
              placeholder={t("fmTransfers.search")}
              aria-label={t("fmTransfers.search")}
              bind:value={query}
            />
          {/if}
        </div>
      {/if}
      <div
        bind:this={grid}
        id="{uid}-list"
        role="list"
        aria-label={t("fmTransfers.listLabel")}
        class="overflow-auto border-t border-hairline"
        style:max-height="{listHeight}px"
      >
        {#each shown as x, i (x.id)}
          {@const pct = x.total ? Math.min(100, Math.max(0, Math.round((x.done / x.total) * 100))) : x.status === "done" ? 100 : 0}
          {@const st = stateOf(x)}
          {@const tab = x.id === focusId ? 0 : -1}
          {@const open = expanded.has(x.id)}
          {@const info = x.error ? classify(x.error) : null}
          {@const text = detail(x)}
          <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions (rows are a roving-tabindex list with keyboard actions) -->
          <div
            role="listitem"
            data-id={x.id}
            tabindex={tab}
            class="px-2 py-1.5 [contain-intrinsic-size:auto_2.25rem] [content-visibility:auto] focus-visible:-outline-offset-2 {selected.has(x.id) ? 'bg-accent-soft' : ''}"
            onclick={(e) => onRowClick(e, x, i)}
            onkeydown={(e) => onRowKey(e, x, i)}
            oncontextmenu={(e) => {
              e.preventDefault();
              openRowMenu(x, e.clientX, e.clientY);
            }}
          >
            <div>
              {#if selected.has(x.id)}<span class="sr-only">{t("fmTransfers.selected")}</span>{/if}
              <div class="flex items-center gap-2">
                {#if x.direction === "remote"}
                  <span class="w-3.5 shrink-0 text-center text-muted" title={t("fmTransfers.remoteCopy")}>
                    <span aria-hidden="true">⇄</span><span class="sr-only">{t("fmTransfers.remoteCopy")}</span>
                  </span>
                {:else}
                  <Icon name={x.direction === "upload" ? "upload" : "download"} size={14} class="text-muted" />
                {/if}
                <div class="min-w-0 flex-1">
                  <button
                    type="button"
                    class="group flex w-full flex-wrap gap-x-2 rounded text-start @min-[24rem]:flex-nowrap"
                    aria-haspopup="dialog"
                    aria-expanded={detailsOpen && detailsId === x.id}
                    tabindex={tab}
                    onclick={(e) => {
                      if (!e.shiftKey && !e.ctrlKey && !e.metaKey) openDetails(x);
                    }}
                  >
                    <span class="min-w-[8ch] flex-1 truncate text-fg-2 group-hover:underline" dir="auto" title="{x.from} → {x.to}">{x.name}</span>
                    <span
                      class="flex max-w-full min-w-0 items-center gap-1 tabular-nums @min-[24rem]:max-w-[60%] {st === 'error'
                        ? 'text-danger'
                        : st === 'partial' || st === 'retry'
                          ? 'text-warning'
                          : st === 'done'
                            ? 'text-success'
                            : 'text-muted'}"
                      title={text}
                    >
                      {#if st === "done"}<Icon name="check" size={12} class="shrink-0" />
                      {:else if st === "error" || st === "partial"}<Icon name="alert" size={12} class="shrink-0" />
                      {:else if st === "retry"}<Icon name="refresh" size={12} class="shrink-0" />
                      {:else if st === "cancelled"}<Icon name="x" size={12} class="shrink-0" />
                      {:else if st === "paused"}<Icon name="pause" size={12} class="shrink-0" />
                      {:else if st === "reconnect"}<Icon name="unplug" size={12} class="shrink-0" />
                      {:else if st === "queued"}<Icon name="clock" size={12} class="shrink-0" />{/if}
                      <span class="truncate">{text}</span>
                    </span>
                  </button>
                  {#if x.status === "error" && x.error}
                    {@const line = errorLine(x.error)}
                    <p class="truncate {st === 'error' ? 'text-danger' : 'text-warning'}" dir="auto" title={line}>{line}</p>
                  {:else if isActive(x)}
                    <div
                      class="mt-1 h-1 overflow-hidden rounded-full bg-line"
                      role="progressbar"
                      aria-label={t("fmTransfers.progressLabel", { name: x.name })}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={pct}
                      aria-valuetext={x.total ? t("fmTransfers.valueText", { done: size(x.done), total: size(x.total), pct: percent(pct) }) : undefined}
                    >
                      <div class="h-full {x.status === 'paused' ? 'bg-muted' : 'bg-primary-500'} transition-[width]" style="inline-size: {pct}%"></div>
                    </div>
                    {#if x.current && x.current !== x.name}<p class="truncate text-muted" dir="ltr" title={x.current}>{x.current}</p>{/if}
                  {/if}
                </div>
                {#if x.status === "queued"}
                  <button
                    type="button"
                    class="btn-icon size-6"
                    tabindex={tab}
                    aria-label={t("transferQueue.moveUpLabel", { name: x.name })}
                    title={t("transferQueue.moveUp")}
                    onclick={() => moveTransfer(x.id, -1, connId)}
                  >
                    <Icon name="arrow-up" size={14} />
                  </button>
                  <button
                    type="button"
                    class="btn-icon size-6"
                    tabindex={tab}
                    aria-label={t("transferQueue.moveDownLabel", { name: x.name })}
                    title={t("transferQueue.moveDown")}
                    onclick={() => moveTransfer(x.id, 1, connId)}
                  >
                    <Icon name="arrow-down" size={14} />
                  </button>
                {/if}
                {#if pausable(x)}
                  <button
                    type="button"
                    class="btn-icon size-6"
                    tabindex={tab}
                    aria-label={t("transferQueue.pauseLabel", { name: x.name })}
                    title={t("transferQueue.pause")}
                    onclick={() => pauseTransfer(x.id)}
                  >
                    <Icon name="pause" size={14} />
                  </button>
                {:else if st === "paused"}
                  <button
                    type="button"
                    class="btn-icon size-6"
                    tabindex={tab}
                    aria-label={t("transferQueue.resumeLabel", { name: x.name })}
                    title={t("transferQueue.resume")}
                    onclick={() => resumeTransfer(x.id)}
                  >
                    <Icon name="play" size={14} />
                  </button>
                {/if}
                {#if st === "retry"}
                  <button
                    type="button"
                    class="btn-icon size-6"
                    tabindex={tab}
                    aria-label={t("fmTransfers.retryNowLabel", { name: x.name })}
                    title={t("fmTransfers.retryNow")}
                    onclick={() => retryNow(x.id)}
                  >
                    <Icon name="refresh" size={14} />
                  </button>
                {:else if canRetry(x)}
                  <button
                    type="button"
                    class="btn-icon size-6"
                    tabindex={tab}
                    aria-label={t("transferQueue.retryLabel", { name: x.name })}
                    title={t("transferQueue.retry")}
                    onclick={() => retry([x])}
                  >
                    <Icon name="refresh" size={14} />
                  </button>
                {/if}
                {#if isActive(x)}
                  <button
                    type="button"
                    class="btn-icon size-6"
                    tabindex={tab}
                    aria-label={t("fmTransfers.cancelLabel", { name: x.name })}
                    title={t("fmTransfers.cancel")}
                    onclick={() => cancelTransfer(x.id)}
                  >
                    <Icon name="x" size={14} />
                  </button>
                {:else if x.status !== "done"}
                  <button
                    type="button"
                    class="btn-icon size-6"
                    tabindex={tab}
                    aria-label={t("fmTransfers.removeLabel", { name: x.name })}
                    title={t("fmTransfers.remove")}
                    onclick={() => remove([x])}
                  >
                    <Icon name="trash" size={14} />
                  </button>
                {/if}
                {#if isFinished(x)}
                  <button
                    type="button"
                    class="btn-icon size-6"
                    tabindex={tab}
                    aria-expanded={open}
                    aria-controls="transfer-more-{x.id}"
                    aria-label={t("fmTransfers.moreLabel", { name: x.name })}
                    title={t("fmTransfers.more")}
                    onclick={() => toggle(x.id)}
                  >
                    <Icon name={open ? "chevron-down" : "chevron-right"} size={14} class="rtl:-scale-x-100" />
                  </button>
                {/if}
              </div>
              {#if open}
                <div id="transfer-more-{x.id}" class="mt-1.5 space-y-1.5 rounded-md bg-wash px-2 py-1.5 text-fg-2">
                  {#if info && info.kind !== "partial"}<p>{kindHint(info.kind)}</p>{/if}
                  <p class="flex min-w-0 gap-1.5">
                    <span class="shrink-0 text-fg-3">{t("fm.transferTo")}</span>
                    <span class="truncate font-mono" dir="ltr" title={x.to}>{x.to}</span>
                  </p>
                  {#if info?.reply}
                    {@const reply = replyText(info)}
                    <p class="flex min-w-0 items-center gap-1">
                      <span class="min-w-0 flex-1 truncate" title={reply}>{@render serverReply(reply)}</span>
                      <button
                        type="button"
                        class="btn-icon size-6"
                        tabindex={tab}
                        aria-label={t("fmTransfers.copyReply")}
                        title={t("fmTransfers.copyReply")}
                        onclick={() => copy(reply)}
                      >
                        <Icon name="copy" size={12} />
                      </button>
                    </p>
                  {/if}
                  {#if info?.kind === "partial"}
                    {#each groupFailed(failedItems(info.raw)) as g (g.kind)}
                      <div class="flex items-center gap-2">
                        <div class="min-w-0 flex-1">
                          <p class="font-medium">{kindTitle(g.kind)} ×{fmtNumber(g.items.length)}</p>
                          <p class="truncate font-mono text-subtle" dir="auto">
                            {g.items
                              .slice(0, 2)
                              .map((it) => it.rel)
                              .join(", ")}{g.items.length > 2 ? ` ${t("fmTransfers.andMore", { count: fmtNumber(g.items.length - 2) })}` : ""}
                          </p>
                        </div>
                        {#if canRetryGroup(g.items)}
                          <button
                            type="button"
                            class="btn btn-ghost btn-xs"
                            tabindex={tab}
                            onclick={() => retryFailedItems(x.id, g.items.map((it) => it.rel))}
                          >
                            {t("fmTransfers.retryThese")}
                          </button>
                        {/if}
                      </div>
                    {/each}
                  {/if}
                  <div class="flex flex-wrap items-center gap-1">
                    {#if canOverwrite(x)}
                      <button type="button" class="btn btn-ghost btn-xs" tabindex={tab} onclick={() => overwriteTransfer(x.id)}>
                        <Icon name="upload" size={12} />{t("fm.overwrite")}
                      </button>
                    {/if}
                    {#each info?.actions ?? [] as a (a)}
                      {#if a === "retry" && canRetry(x)}
                        <button type="button" class="btn btn-ghost btn-xs" tabindex={tab} onclick={() => retry([x])}>
                          <Icon name="refresh" size={12} />{t("transferQueue.retry")}
                        </button>
                      {:else if a === "restart"}
                        <button type="button" class="btn btn-ghost btn-xs" tabindex={tab} onclick={() => restartTransfer(x.id)}>
                          <Icon name="refresh" size={12} />{t("fmTransfers.restart")}
                        </button>
                      {:else if a === "reveal" && canReveal(x)}
                        <button type="button" class="btn btn-ghost btn-xs" tabindex={tab} onclick={() => reveal(x)}>
                          <Icon name="folder" size={12} />{t("fmTransfers.reveal")}
                        </button>
                      {:else if a === "copy"}
                        <button type="button" class="btn btn-ghost btn-xs" tabindex={tab} onclick={() => copy(errorReport(x))}>
                          <Icon name="copy" size={12} />{t("fmTransfers.copyDetails")}
                        </button>
                      {/if}
                    {/each}
                    {#if !info && canReveal(x)}
                      <button type="button" class="btn btn-ghost btn-xs" tabindex={tab} onclick={() => reveal(x)}>
                        <Icon name="folder" size={12} />{t("fmTransfers.reveal")}
                      </button>
                    {/if}
                    <button
                      type="button"
                      class="btn btn-ghost btn-xs ms-auto"
                      tabindex={tab}
                      aria-haspopup="dialog"
                      aria-expanded={detailsOpen && detailsId === x.id}
                      onclick={() => openDetails(x)}
                    >
                      {t("fmTransfers.allDetails")}
                    </button>
                  </div>
                </div>
              {/if}
            </div>
          </div>
        {/each}
        {#if view.length > shown.length}
          <div role="listitem" class="px-2 py-1.5 text-muted">{t("fmTransfers.moreRows", { count: view.length - shown.length, n: fmtNumber(view.length - shown.length) })}</div>
        {/if}
      </div>
    {/if}
  </section>
{/if}

{#if menu}
  <ContextMenu x={menu.x} y={menu.y} items={menu.items} button={menu.opener} onclose={() => (menu = null)} />
{/if}

<ConfirmDialog
  bind:open={cancelAllOpen}
  title={t("fmTransfers.cancelAll")}
  action={t("fmTransfers.cancelAll")}
  icon="x"
  onconfirm={() => {
    cancelAllOpen = false;
    cancelAll(list.filter(isActive));
  }}
>
  <p class="text-fg-2">{t("fmTransfers.cancelAllConfirm", { count: fmtNumber(activeN) })}</p>
</ConfirmDialog>

<Modal bind:open={logOpen} title={t("fmTransfers.log")} width="max-w-lg">
  {#if log.length}
    <div class="mb-2 flex flex-wrap items-center gap-2">
      {@render segments(
        t("fmTransfers.logFilter"),
        [
          { id: "all", label: t("fmTransfers.filter.all"), count: log.length },
          { id: "errors", label: t("fmTransfers.log.errors"), count: log.filter((e) => e.status === "error").length },
          { id: "skipped", label: t("fmTransfers.log.skipped"), count: log.filter(isSkipped).length },
        ],
        logFilter,
        (v) => (logFilter = v as LogFilter),
      )}
      <input
        type="search"
        class="field field-sm w-auto min-w-0 flex-1"
        placeholder={t("fmTransfers.searchLog")}
        aria-label={t("fmTransfers.searchLog")}
        bind:value={logQuery}
      />
      <button type="button" class="btn btn-ghost btn-xs" disabled={!logView.length} onclick={() => copy(logText())}>
        <Icon name="copy" size={12} />{t("fmTransfers.copyLog")}
      </button>
    </div>
    {#if logView.length}
      <ul class="max-h-72 divide-y divide-line overflow-auto text-xs">
        {#each logView as entry (entry)}
          <li class="py-2">
            <p class="flex flex-wrap items-center gap-x-2">
              {#if entry.direction === "remote"}
                <span class="text-muted" title={t("fmTransfers.remoteCopy")} aria-hidden="true">⇄</span>
              {:else}
                <Icon name={entry.direction === "upload" ? "upload" : "download"} size={14} />
              {/if}
              <strong class="break-all" dir="auto">{entry.name}</strong>
              <span>{[statusText(entry), entry.status === "done" ? summary(entry) : ""].filter(Boolean).join(" · ")}</span>
              <time datetime={new Date(entry.at).toISOString()}>{when(entry.at)}</time>
            </p>
            <p class="break-all" dir="ltr">{entry.from} → {entry.to}</p>
            {#if entry.error}
              {@const info = classify(entry.error)}
              <details class="mt-1">
                <summary class="cursor-pointer {info.kind === 'partial' ? 'text-warning' : 'text-danger'}">{kindTitle(info.kind)}</summary>
                <div class="mt-1 space-y-0.5 ps-4">
                  <p class="break-all" dir="auto">{errorText(entry.error)}</p>
                  {#if info.reply}<p class="break-all">{@render serverReply(replyText(info))}</p>{/if}
                  {#each failedItems(entry.error) as it (it.rel)}
                    <p class="break-all font-mono" dir="auto">{it.rel}: <bdi class="text-muted">{errorText(it.error)}</bdi></p>
                  {/each}
                </div>
              </details>
            {/if}
          </li>
        {/each}
      </ul>
    {:else}
      <p class="text-muted">{t("fmTransfers.noMatch")}</p>
    {/if}
  {:else}
    <p>{t("fmTransfers.noLog")}</p>
  {/if}
</Modal>

<Modal bind:open={detailsOpen} title={details?.name ?? ""} width="max-w-lg">
  {#if details}
    {@const x = details}
    {@const secs = seconds(x)}
    {@const speed = rate(x)}
    {@const info = x.error ? classify(x.error) : null}
    {@const failed = info?.kind === "partial" ? failedCount(info.raw) : 0}
    {#if info?.kind === "partial"}
      <p class="mb-3 flex items-center gap-1.5 font-medium text-warning">
        <Icon name="alert" size={14} />{t("fmTransfers.partialHeadline", { failed: fmtNumber(failed), total: fmtNumber(Math.max(x.files ?? 0, failed)) })}
      </p>
      {#each groupFailed(failedItems(info.raw)) as g, gi (g.kind)}
        <details class="mb-2 rounded-lg border border-line" open={gi === 0}>
          <summary class="cursor-pointer px-3 py-1.5 text-xs font-medium text-fg-2">{kindTitle(g.kind)} ×{fmtNumber(g.items.length)}</summary>
          <div class="border-t border-line px-3 py-2 text-xs">
            <p class="text-muted">{kindHint(g.kind)}</p>
            <!-- svelte-ignore a11y_no_noninteractive_tabindex (a scrollable list must be reachable by keyboard) -->
            <ul class="mt-2 max-h-40 space-y-0.5 overflow-auto font-mono text-fg-2" aria-label={kindTitle(g.kind)} tabindex="0">
              {#each g.items as it (it.rel)}
                {@const why = classify(it.error)}
                <li class="truncate" dir="auto" title="{it.rel}: {errorText(it.error)}">
                  {it.rel} <bdi class="text-muted">{why.reply ? replyText(why) : errorText(it.error)}</bdi>
                </li>
              {/each}
            </ul>
            {#if canRetryGroup(g.items)}
              <button type="button" class="btn btn-ghost btn-xs mt-2" onclick={() => retryFailedItems(x.id, g.items.map((it) => it.rel))}>
                {t("fmTransfers.retryThese")}
              </button>
            {/if}
          </div>
        </details>
      {/each}
    {:else if info}
      <p class="mb-1 flex items-center gap-1.5 font-medium text-danger"><Icon name="alert" size={14} />{kindTitle(info.kind)}</p>
      <p class="mb-3 text-xs text-muted">{kindHint(info.kind)}</p>
    {/if}
    <dl class="grid grid-cols-[auto_1fr] items-baseline gap-x-3 gap-y-1.5 rounded-lg bg-wash px-3 py-2 text-xs">
      <!-- An error replaces the status row: "Status: Error" would only repeat it -->
      {#if info && info.kind !== "partial"}
        <dt class="text-subtle">{t("fmTransfers.status.error")}</dt>
        <dd class="break-words text-danger" dir="auto">{errorText(info.raw)}</dd>
      {:else}
        <dt class="text-subtle">{t("fmTransfers.statusLabel")}</dt>
        <dd class={info?.kind === "partial" ? "text-warning" : x.status === "done" ? "text-success" : "text-fg-2"}>
          {statusText(x)}
        </dd>
      {/if}
      {#if info?.reply}
        <dt class="text-subtle">{t("fmTransfers.server")}</dt>
        <dd class="break-all font-mono" dir="auto">{replyText(info)}</dd>
      {/if}
      <dt class="text-subtle">{t("fm.transferFrom")}</dt>
      <dd class="min-w-0 break-all font-mono text-fg-strong" dir="ltr">{x.from}</dd>
      <dt class="text-subtle">{t("fm.transferTo")}</dt>
      <dd class="min-w-0 break-all font-mono text-fg-strong" dir="ltr">{x.to}</dd>
      {#if x.total}
        <dt class="text-subtle">{t("fmTransfers.transferred")}</dt>
        <dd class="tabular-nums">{x.status === "done" ? size(x.total) : `${size(x.done)} / ${size(x.total)}`}</dd>
      {/if}
      {#if x.files !== undefined || x.skippedByPolicy}
        <dt class="text-subtle">{t("fmTransfers.fileList")}</dt>
        <dd class="flex flex-wrap items-center gap-x-3 tabular-nums">
          {#if okCount(x, failed) !== null}
            <span class="inline-flex items-center gap-1"><Icon name="check" size={12} class="text-success" />{t("fmTransfers.okCount", { count: fmtNumber(okCount(x, failed) ?? 0) })}</span>
          {/if}
          {#if failed}
            <span class="inline-flex items-center gap-1"><Icon name="alert" size={12} class="text-warning" />{t("fmTransfers.failedCount", { count: fmtNumber(failed) })}</span>
          {/if}
          {#if x.retried}
            <span class="inline-flex items-center gap-1"><Icon name="refresh" size={12} class="text-muted" />{t("fmTransfers.retried", { count: fmtNumber(x.retried) })}</span>
          {/if}
          {#if x.skippedByPolicy}
            <span><span aria-hidden="true">⤼</span> {t("fmTransfers.skipped", { count: fmtNumber(x.skippedByPolicy) })}</span>
          {/if}
        </dd>
      {/if}
      {#if secs !== null}
        <dt class="text-subtle">{t("fmTransfers.duration")}</dt>
        <dd class="tabular-nums">{formatEta(Math.ceil(secs))}</dd>
      {/if}
      {#if speed}
        <dt class="text-subtle">{t("fmTransfers.speed")}</dt>
        <dd class="tabular-nums">{speedText(speed)}</dd>
      {/if}
      {#if x.startedAt}
        <dt class="text-subtle">{t("fmTransfers.started")}</dt>
        <dd class="tabular-nums">{when(x.startedAt)}</dd>
      {/if}
    </dl>
    {#if x.paths?.length}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex (a scrollable list must be reachable by keyboard) -->
      <ul
        class="mt-3 max-h-48 space-y-0.5 overflow-auto rounded-lg border border-line bg-wash p-2 font-mono text-xs text-fg-2"
        aria-label={t("fmTransfers.fileList")}
        tabindex="0"
      >
        {#each x.paths as path (path)}
          <li class="truncate" dir="auto" title={path}>{relative(x, path)}</li>
        {/each}
        {#if (x.files ?? 0) > x.paths.length}
          <li class="text-muted">{t("fm.andMore", { count: (x.files ?? 0) - x.paths.length })}</li>
        {/if}
      </ul>
    {/if}
  {/if}
  {#snippet footer()}
    {#if details}
      {@const x = details}
      <button type="button" class="btn btn-ghost btn-sm me-auto" onclick={() => copy(errorReport(x))}>
        <Icon name="copy" size={14} />{t("fmTransfers.copyDetails")}
      </button>
      <button type="button" class="btn btn-sm" onclick={() => (detailsOpen = false)}>{t("common.close")}</button>
      {#if canOverwrite(x)}
        <button
          type="button"
          class="btn btn-sm"
          onclick={() => {
            overwriteTransfer(x.id);
            detailsOpen = false;
          }}
        >
          <Icon name="upload" size={14} />{t("fm.overwrite")}
        </button>
      {/if}
      {#if canRetryFailed(x)}
        <button
          type="button"
          class="btn btn-primary btn-sm"
          onclick={() => {
            retry([x]);
            detailsOpen = false;
          }}
        >
          <Icon name="refresh" size={14} />{t(classify(x.error ?? "").kind === "partial" ? "fmTransfers.retryFailedItems" : "transferQueue.retry")}
        </button>
      {/if}
    {/if}
  {/snippet}
</Modal>
