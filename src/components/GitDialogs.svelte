<script lang="ts" module>
  import type { MenuItem } from "./ContextMenu.svelte";
  import { t } from "../lib/i18n.svelte";
  import { actionKeys, type ActionId } from "../lib/leaderKeys";
  import { api } from "../lib/api";
  import { folderHead, forceRefreshRepo, projectKey, repoChanges, shellDistro, type Project } from "../lib/projects.svelte";
  import { dismiss, errorText, toast, toasts } from "../lib/toast.svelte";

  export interface ChangesTarget {
    root: string;
    distro: string | null;
    name: string;
    /** Optional agent pane to send review notes to */
    agentPane?: { paneId: string; termId: string | null; label: string } | null;
    /** Limits the dialog to an agent review's files (see GitChangesDialog) */
    review?: { base: string | null; paths: string[] } | null;
  }

  interface Repo {
    root: string;
    distro: string | null;
    shell: string | null;
    name: string;
    /** Checked-out branch, or the short id of a detached HEAD */
    branch: string;
    agentPane?: { paneId: string; termId: string | null; label: string } | null;
    review?: { base: string | null; paths: string[] } | null;
    /** Where the changes dialog starts, when not in the file list */
    start?: ActionId;
  }
  const shown = $state<{ kind: "changes" | "branch" | "worktree" | "remove" | null; repo: Repo | null }>({ kind: null, repo: null });
  let nextHostId = 1;
  const hostState = $state<{ active: number }>({ active: 0 });
  const mountedHosts: number[] = [];

  /** Opens the read-only git changes dialog for a repository */
  export function openGitChanges(repo: { root: string; distro: string | null; shell: string | null; name: string; branch: string }, start?: ActionId): void {
    Object.assign(shown, { kind: "changes", repo: { ...repo, start } });
  }

  /** Opens the new branch dialog for a repository */
  export function openGitBranch(repo: { root: string; distro: string | null; shell: string | null; name: string; branch: string }): void {
    Object.assign(shown, { kind: "branch", repo });
  }

  /** Opens the new worktree dialog for a repository */
  export function openGitWorktree(repo: { root: string; distro: string | null; shell: string | null; name: string; branch: string }): void {
    Object.assign(shown, { kind: "worktree", repo });
  }

  /** Opens the remove worktree confirmation dialog (handles open terminals, Windows locks, and optional branch deletion) */
  export function openGitWorktreeRemove(repo: { root: string; distro: string | null; shell: string | null; name: string; branch: string }): void {
    Object.assign(shown, { kind: "remove", repo });
  }

  /** Opens the read-only git changes dialog (optionally linked to an agent pane for sending review notes) */
  export function openChangesDialog(target: ChangesTarget): void {
    Object.assign(shown, {
      kind: "changes",
      repo: {
        root: target.root,
        distro: target.distro,
        shell: null,
        name: target.name,
        branch: "",
        agentPane: target.agentPane ?? null,
        review: target.review ?? null,
      },
    });
  }

  const syncing = new Set<string>();

  /** Fetch, pull or push without the Git changes dialog; one at a time per repository */
  export async function syncRepo(repo: { root: string; distro: string | null; name: string }, op: "fetch" | "pull" | "push"): Promise<void> {
    const key = projectKey(repo.root, repo.distro);
    if (syncing.has(key)) return;
    syncing.add(key);
    toast(`${repo.name}: ${t(`git.${op}`)}…`, "info", 0);
    const running = toasts.at(-1)?.id;
    try {
      await api.gitSync(repo.root, repo.distro, op);
      toast(`${repo.name}: ${t(`git.syncDone.${op}`)}`, "success");
    } catch (e) {
      toast(`${repo.name}: ${errorText(e)}`, "error");
    } finally {
      syncing.delete(key);
      if (running !== undefined) dismiss(running);
      forceRefreshRepo(repo.root, repo.distro);
    }
  }

  /** The git items of a project's menu; none outside a repository */
  export function gitMenu(g: Project): MenuItem[] {
    if (!g.branch || !g.cwd) return [];
    const repo: Repo = { root: g.cwd, distro: shellDistro(g.shell ?? null), shell: g.shell ?? null, name: g.name, branch: g.branch };
    const show = (kind: "changes" | "branch" | "worktree" | "remove") => () => Object.assign(shown, { kind, repo });
    const c = repoChanges(repo.root, repo.distro);
    const head = folderHead(repo.root, repo.distro);
    const isWorktree = !!(c?.worktree || g.worktreeOf || head?.worktreeOf);
    const dirty = !!c && c.files + c.untracked > 0;
    return [
      { label: t("git.showChanges"), icon: "code", sep: true, keys: actionKeys("gitChanges"), run: show("changes") },
      { label: t("git.pull"), icon: "arrow-down", keys: actionKeys("gitPull"), run: () => void syncRepo(repo, "pull") },
      { label: t("git.push"), icon: "arrow-up", keys: actionKeys("gitPush"), run: () => void syncRepo(repo, "push") },
      { label: t("git.branchName"), icon: "git-branch", keys: actionKeys("newBranch"), run: show("branch") },
      { label: t("git.newWorktree"), icon: "git-branch", keys: actionKeys("newWorktree"), run: show("worktree") },
      // Show even while git_change_summary is pending/failed by falling back to head.worktreeOf
      ...(isWorktree
        ? [
            {
              label: t("git.removeWorktree"),
              icon: "trash",
              danger: true,
              disabled: dirty,
              hint: dirty ? t("git.notClean") : undefined,
              run: show("remove"),
            } satisfies MenuItem,
          ]
        : []),
    ];
  }
</script>

<script lang="ts">
  import { onMount } from "svelte";
  import { app, closePane, otherWindows, paneLabel } from "../lib/app.svelte";
  import { removeRecentProject } from "../lib/projectPins.svelte";
  import { forgetRepoCache, worktreePanes, type ProjectRow } from "../lib/projects.svelte";
  import ConfirmDialog from "./ConfirmDialog.svelte";
  import GitBranchDialog from "./GitBranchDialog.svelte";
  import GitChangesDialog from "./GitChangesDialog.svelte";
  import GitWorktreeDialog from "./GitWorktreeDialog.svelte";

  const OPEN_PANES_LIST_MAX = 5;
  let deleteBranch = $state(false);

  const hostId = nextHostId++;
  onMount(() => {
    mountedHosts.push(hostId);
    hostState.active = mountedHosts[0];
    return () => {
      const idx = mountedHosts.indexOf(hostId);
      if (idx >= 0) mountedHosts.splice(idx, 1);
      hostState.active = mountedHosts[0] ?? 0;
    };
  });
  const isActiveHost = $derived(hostState.active === hostId);
  const close = (): void => {
    deleteBranch = false;
    Object.assign(shown, { kind: null, repo: null });
  };

  async function remove(repo: Repo, openPanes: ProjectRow[]): Promise<void> {
    const delBranch = deleteBranch;
    close();
    // git refuses to remove a worktree with changes: find out before its terminals (an agent's, maybe) are closed
    try {
      const c = await api.gitChangeSummary(repo.root, repo.distro);
      if (c && c.files + c.untracked > 0) {
        toast(t("git.removeDirty", { name: repo.name }), "error");
        return;
      }
    } catch (e) {
      toast(errorText(e), "error");
      return;
    }
    if (openPanes.length) {
      const termIds = openPanes.map(({ pane }) => pane.termId).filter((id): id is string => !!id);
      for (const { tab, pane } of openPanes) {
        if (app.tabs.includes(tab) && tab.panes.includes(pane)) closePane(tab, pane.id);
      }
      if (termIds.length) await Promise.allSettled(termIds.map((id) => api.termClose(id)));
    }
    try {
      const branchError = await api.gitWorktreeRemove(repo.root, repo.distro, undefined, delBranch || undefined);
      forgetRepoCache(repo.root, repo.distro);
      removeRecentProject(repo.root, repo.distro);
      toast(t("git.removed"), "success");
      if (branchError) toast(t("git.branchKept", { error: errorText(branchError) }), "error");
    } catch (e) {
      const params = { name: repo.name, error: errorText(e) };
      toast(t(openPanes.length ? "git.removeFailedClosed" : "git.removeFailed", params), "error");
    }
  }
</script>

{#if isActiveHost && shown.repo}
  {@const repo = shown.repo}
  {#if shown.kind === "changes"}
    {#key `${repo.root}\n${repo.distro ?? ""}\n${repo.review?.base ?? ""}`}
      <GitChangesDialog
        root={repo.root}
        distro={repo.distro}
        name={repo.name}
        shell={repo.shell}
        start={repo.start}
        agentPane={repo.agentPane ?? null}
        review={repo.review ?? null}
        onclose={close}
      />
    {/key}
  {:else if shown.kind === "branch"}
    <GitBranchDialog root={repo.root} distro={repo.distro} name={repo.name} base={repo.branch} onclose={close} />
  {:else if shown.kind === "worktree"}
    {#key `${repo.root}\n${repo.distro ?? ""}`}
      <GitWorktreeDialog root={repo.root} distro={repo.distro} shell={repo.shell} name={repo.name} base={repo.branch} onclose={close} />
    {/key}
  {:else if shown.kind === "remove"}
    {@const openPanes = worktreePanes(repo.root, repo.distro, app.tabs)}
    {@const wtKey = projectKey(repo.root, repo.distro)}
    {@const otherWinOpen = [...otherWindows.values()].some((w) => w.projects?.some((p) => p.key === wtKey))}
    <ConfirmDialog
      open
      title={t("git.removeTitle")}
      action={openPanes.length ? t("git.closeAndRemove") : t("git.remove")}
      icon="trash"
      onconfirm={() => void remove(repo, openPanes)}
      onclose={close}
    >
      <p>{t("git.removeBody", { name: repo.name })}</p>
      <p class="mt-2 break-all font-mono text-xs text-muted" dir="ltr">{repo.root}</p>
      <label class="mt-3 flex cursor-pointer items-center gap-2 text-xs text-fg-2">
        <input type="checkbox" bind:checked={deleteBranch} />
        <span class={deleteBranch ? "font-medium text-danger" : ""}>{t("git.deleteBranchToo")}</span>
      </label>
      {#if otherWinOpen}
        <p class="mt-2 rounded-lg border border-warn-line bg-warn-soft p-2 text-xs text-warn-fg" role="status">
          {t("git.removeOtherWindowWarn")}
        </p>
      {/if}
      {#if openPanes.length}
        <div class="mt-3 rounded-lg border border-warn-line bg-warn-soft p-2.5 text-xs text-warn-fg" role="status">
          <p class="font-medium">{t("git.removeOpenTerminals", { count: openPanes.length })}</p>
          <ul class="mt-1 list-disc space-y-0.5 ps-4">
            {#each openPanes.slice(0, OPEN_PANES_LIST_MAX) as { tab, pane } (pane.id)}
              <li class="truncate">{paneLabel(tab, pane)}</li>
            {/each}
          </ul>
          {#if openPanes.length > OPEN_PANES_LIST_MAX}
            <p class="mt-1 opacity-80">{t("git.removeOpenMore", { count: openPanes.length - OPEN_PANES_LIST_MAX })}</p>
          {/if}
        </div>
      {/if}
    </ConfirmDialog>
  {/if}
{/if}
