<script lang="ts">
  import { protocolName } from "../../lib/externalEdits.svelte";
  import { t } from "../../lib/i18n.svelte";
  import Icon from "../Icon.svelte";
  import Modal from "../Modal.svelte";
  import type { FileProtocol } from "./capabilities";

  let {
    open = $bindable(false),
    name,
    protocol,
    canExternal,
    onchoose,
  }: {
    open?: boolean;
    /** File name shown in the dialog */
    name: string;
    protocol: FileProtocol;
    /** The protocol supports external editing; otherwise that choice is disabled with the reason */
    canExternal: boolean;
    /** remember: write the choice to the remoteOpenWith setting */
    onchoose: (how: "internal" | "external", remember: boolean) => void;
  } = $props();

  const uid = $props.id();
  let remember = $state(false);

  $effect(() => {
    if (open) remember = false;
  });

  function choose(how: "internal" | "external"): void {
    if (how === "external" && !canExternal) return;
    open = false;
    onchoose(how, remember);
  }
</script>

<Modal bind:open title={t("fmEditor.openWithTitle")} describedby="{uid}-file">
  <!-- Enter anywhere but on a button (e.g. the checkbox) opens the built-in editor, the default -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="space-y-3"
    onkeydown={(e) => {
      if (e.key === "Enter" && !(e.target instanceof HTMLButtonElement)) {
        e.preventDefault();
        choose("internal");
      }
    }}
  >
    <p id="{uid}-file" class="break-all font-mono text-xs text-muted" dir="auto">{name}</p>
    <div class="grid gap-2">
      <!-- svelte-ignore a11y_autofocus -->
      <button type="button" class="btn btn-primary justify-start" autofocus onclick={() => choose("internal")}>
        <Icon name="edit" size={14} />{t("fmEditor.openWithBuiltin")}
      </button>
      <button
        type="button"
        class="btn justify-start"
        disabled={!canExternal}
        aria-describedby={canExternal ? undefined : `${uid}-why`}
        onclick={() => choose("external")}
      >
        <Icon name="file" size={14} />{t("fmEditor.openWithExternal")}
      </button>
      {#if !canExternal}
        <p id="{uid}-why" class="help">{t("fmEditor.openWithUnsupported", { protocol: protocolName(protocol) })}</p>
      {/if}
    </div>
    <label class="flex items-center gap-2 text-sm text-fg">
      <input type="checkbox" bind:checked={remember} aria-describedby="{uid}-remember" />
      {t("fmEditor.openWithRemember")}
    </label>
    <p id="{uid}-remember" class="help">{t("fmEditor.openWithRememberHelp")}</p>
  </div>
</Modal>
