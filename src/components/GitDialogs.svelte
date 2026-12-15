<script lang="ts" module>
  import type { MenuItem } from "./ContextMenu.svelte";
  import { t } from "../lib/i18n.svelte";
  import { repoChanges, shellDistro, type Project } from "../lib/projects.svelte";

  interface Repo {
    root: string;
    distro: string | null;
    shell: string | null;
    name: string;
    /** Checked-out branch, or the short id of a detached HEAD */
    branch: string;
  }
  const shown = $state<{ kind: "changes" | "worktree" | "remove" | null; repo: Repo | null }>({ kind: null, repo: null });
  let nextHostId = 1;
  const hostState = $state<{ active: number }>({ active: 0 });
  const mountedHosts: number[] = [];

  /** Opens the read-only git changes dialog for a repository */
  export function openGitChanges(repo: { root: string; distro: string | null; shell: string | null; name: string; branch: string }): void {
    Object.assign(shown, { kind: "changes", repo });
  }

  /** Opens the new worktree dialog for a repository */
  export function openGitWorktree(repo: { root: string; distro: string | null; shell: string | null; name: string; branch: string }): void {
    Object.assign(shown, { kind: "worktree", repo });
  }

  /** The git items of a project's menu; none outside a repository */
  export function gitMenu(g: Project): MenuItem[] {
    if (!g.branch || !g.cwd) return [];
    const repo: Repo = { root: g.cwd, distro: shellDistro(g.shell ?? null), shell: g.shell ?? null, name: g.name, branch: g.branch };
    const show = (kind: "changes" | "worktree" | "remove") => () => Object.assign(shown, { kind, repo });
    const c = repoChanges(repo.root, repo.distro);
    const dirty = !!c && c.files + c.untracked > 0;
    return [
      { label: t("git.showChanges"), icon: "code", sep: true, run: show("changes") },
      { label: t("git.newWorktree"), icon: "git-branch", run: show("worktree") },
      // Only a clean linked worktree: git refuses the others (never forced here)
      ...(c?.worktree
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
  import { api } from "../lib/api";
  import { errorText, toast } from "../lib/toast.svelte";
  import ConfirmDialog from "./ConfirmDialog.svelte";
  import GitChangesDialog from "./GitChangesDialog.svelte";
  import GitWorktreeDialog from "./GitWorktreeDialog.svelte";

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

  const close = (): void => void Object.assign(shown, { kind: null, repo: null });

  async function remove(repo: Repo): Promise<void> {
    close();
    try {
      await api.gitWorktreeRemove(repo.root, repo.distro);
      toast(t("git.removed"), "success");
    } catch (e) {
      toast(errorText(e), "error");
    }
  }
</script>

{#if isActiveHost && shown.repo}
  {@const repo = shown.repo}
  {#if shown.kind === "changes"}
    <GitChangesDialog root={repo.root} distro={repo.distro} name={repo.name} onclose={close} />
  {:else if shown.kind === "worktree"}
    <GitWorktreeDialog root={repo.root} distro={repo.distro} shell={repo.shell} name={repo.name} base={repo.branch} onclose={close} />
  {:else if shown.kind === "remove"}
    <ConfirmDialog open title={t("git.removeTitle")} action={t("git.remove")} icon="trash" onconfirm={() => void remove(repo)} onclose={close}>
      <p>{t("git.removeBody", { name: repo.name })}</p>
      <p class="mt-2 break-all font-mono text-xs text-muted" dir="ltr">{repo.root}</p>
    </ConfirmDialog>
  {/if}
{/if}
