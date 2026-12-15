<script lang="ts" module>
  import type { MenuItem } from "./ContextMenu.svelte";
  import { t } from "../lib/i18n.svelte";
  import { shellDistro, type Project } from "../lib/projects.svelte";

  interface Repo {
    root: string;
    distro: string | null;
    name: string;
  }
  const shown = $state<{ kind: "changes" | null; repo: Repo | null }>({ kind: null, repo: null });

  /** The git items of a project's menu; none outside a repository */
  export function gitMenu(g: Project): MenuItem[] {
    if (!g.branch || !g.cwd) return [];
    const repo: Repo = { root: g.cwd, distro: shellDistro(g.shell ?? null), name: g.name };
    return [{ label: t("git.showChanges"), icon: "code", sep: true, run: () => Object.assign(shown, { kind: "changes", repo }) }];
  }
</script>

<script lang="ts">
  import GitChangesDialog from "./GitChangesDialog.svelte";

  const close = (): void => void Object.assign(shown, { kind: null, repo: null });
</script>

{#if shown.repo}
  {@const repo = shown.repo}
  {#if shown.kind === "changes"}
    <GitChangesDialog root={repo.root} distro={repo.distro} name={repo.name} onclose={close} />
  {/if}
{/if}
