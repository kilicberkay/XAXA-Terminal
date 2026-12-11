<script lang="ts">
  import { rich } from "../lib/i18n.svelte";

  let {
    key,
    params,
    tag = "strong",
    tagClass,
    dir,
  }: {
    key: string;
    params?: Parameters<typeof rich>[1];
    /** Element for the translation's <b>/<code> parts */
    tag?: "strong" | "span" | "code";
    tagClass?: string;
    dir?: "ltr" | "auto";
  } = $props();
  // The markup stays on one line: any whitespace in it would become text in the sentence
</script>

{#each rich(key, params) as s, i (i)}{#if s.tag}<svelte:element this={tag} class={tagClass} {dir}>{s.text}</svelte:element>{:else}{s.text}{/if}{/each}
