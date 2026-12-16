<script lang="ts">
  import { onMount } from "svelte";
  import { formatAgentFeedback } from "../lib/agentReview.svelte";
  import { api, type GitChange, type GitChangedFiles, type GitChangeKind, type GitFileDiff } from "../lib/api";
  import { t } from "../lib/i18n.svelte";
  import { errorText, toast } from "../lib/toast.svelte";
  import DiffView from "./fm/DiffView.svelte";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";

  /** Read-only: the repository's uncommitted files and the diff of the selected one against HEAD */
  let {
    root,
    distro,
    name,
    agentPane = null,
    review = null,
    onclose,
  }: {
    root: string;
    distro: string | null;
    name: string;
    /** When opened from an agent review, lets the user click a diff line and send a note to that agent */
    agentPane?: { paneId: string; termId: string | null; label: string } | null;
    /** An agent review: only its files, against the commit it started from when it moved HEAD (else HEAD) */
    review?: { base: string | null; paths: string[] } | null;
    onclose: () => void;
  } = $props();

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
  /** Path of the file whose diff is shown */
  let selected = $state<string | null>(null);
  let diff = $state<GitFileDiff | null>(null);
  let diffError = $state("");
  let selectedLine = $state<{ side: "left" | "right"; line: number; text: string } | null>(null);
  let feedbackNote = $state("");
  let sending = $state(false);
  let gen = 0;

  onMount(() => {
    api.gitChangedFiles(root, distro, review?.base ?? null).then(
      (l) => {
        if (review) {
          const keep = new Set(review.paths);
          l = { ...l, files: l.files.filter((f) => keep.has(f.path) || (f.orig !== null && keep.has(f.orig))) };
        }
        list = l;
        if (l.files[0]) void select(l.files[0]);
      },
      (e) => (error = errorText(e)),
    );
  });

  async function select(f: GitChange): Promise<void> {
    const g = ++gen;
    selected = f.path;
    selectedLine = null;
    feedbackNote = "";
    diff = null;
    diffError = "";
    try {
      const d = await api.gitFileDiff(root, distro, f.path, f.orig, review?.base ?? null);
      if (g === gen) diff = d;
    } catch (e) {
      if (g === gen) diffError = errorText(e);
    }
  }

  async function sendToAgent(e: SubmitEvent): Promise<void> {
    e.preventDefault();
    if (!agentPane?.termId || !selected || !selectedLine || sending) return;
    sending = true;
    try {
      const msg = formatAgentFeedback(selected, selectedLine.line, selectedLine.text, feedbackNote);
      await api.termWrite(agentPane.termId, `${msg}\r`);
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

<Modal open title={t("git.changesTitle", { name })} width="max-w-6xl" {onclose}>
  {#if error}
    <p role="alert" class={note}>{error}</p>
  {:else if !list}
    <p role="status" class="text-xs text-muted">{t("git.loading")}</p>
  {:else if !list.files.length}
    <p class="empty">{t("git.noChanges")}</p>
  {:else}
    <div class="grid gap-3 md:grid-cols-[minmax(0,16rem)_minmax(0,1fr)]">
      <div class="min-w-0">
        <ul class="max-h-[60vh] overflow-auto" aria-label={t("git.files")}>
          {#each list.files as f (f.path)}
            <li>
              <button
                type="button"
                class="flex w-full items-center gap-2 rounded-md px-2 py-1 text-start text-xs hover:bg-wash focus-visible:-outline-offset-2 {selected === f.path
                  ? 'bg-wash'
                  : ''}"
                aria-current={selected === f.path ? "true" : undefined}
                title={f.orig ? `${f.orig} → ${f.path}` : f.path}
                onclick={() => void select(f)}
              >
                <span class="w-3 shrink-0 font-mono {COLOR[f.kind]}" aria-hidden="true">{LETTER[f.kind]}</span>
                <span dir="ltr" class="min-w-0 flex-1 truncate text-start font-mono text-fg">{f.path}</span>
                <span class="sr-only">{t(`git.kind.${f.kind}`)}</span>
              </button>
            </li>
          {/each}
        </ul>
        {#if list.truncated}<p class="mt-2 text-xs text-muted">{t("git.truncated", { shown: list.files.length })}</p>{/if}
      </div>
      <div class="min-w-0">
        {#if diffError}
          <p role="alert" class={note}>{diffError}</p>
        {:else if !diff}
          <p role="status" class="text-xs text-muted">{t("git.loading")}</p>
        {:else if diff.binary}
          <p role="status" class={note}>{t("git.binary")}</p>
        {:else if diff.tooLarge}
          <p role="status" class={note}>{t("git.tooLarge")}</p>
        {:else}
          <DiffView
            before={diff.before ?? ""}
            after={diff.after ?? ""}
            beforeLabel={review?.base ? review.base.slice(0, 7) : "HEAD"}
            afterLabel={t("git.workingTree")}
            selectedLine={agentPane?.termId ? selectedLine : null}
            onSelectLine={agentPane?.termId ? (sel) => (selectedLine = sel) : undefined}
          />
          {#if agentPane?.termId && selected && selectedLine}
            <form
              class="mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-line bg-surface p-2"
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
          {:else if agentPane?.termId}
            <p class="mt-2 text-xs text-muted">{t("git.selectLineHint", { agent: agentPane.label })}</p>
          {/if}
        {/if}
      </div>
    </div>
  {/if}
</Modal>
