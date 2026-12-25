<script lang="ts">
  import { api } from "../lib/api";
  import { answer, app, prompt, type SecretKind } from "../lib/app.svelte";
  import { rich, t, type Segment } from "../lib/i18n.svelte";
  import { copyText, errorText, toast } from "../lib/toast.svelte";
  import Icon from "./Icon.svelte";
  import ConfirmDialog from "./ConfirmDialog.svelte";
  import Modal from "./Modal.svelte";
  import PasswordInput from "./security/PasswordInput.svelte";

  const copyFingerprint = (fp: string) => copyText(fp, t("security.khCopied"), "app");

  /** Field label and prompt text per secret kind */
  const SECRET_KEYS: Record<SecretKind, [string, string]> = {
    password: ["connect.password", "connect.enterPassword"],
    passphrase: ["connect.passphrase", "connect.enterPassphrase"],
    proxyPassword: ["connect.proxyPassword", "connect.enterProxyPassword"],
  };

  // The secret stays here only until it is submitted
  let secret = $state("");
  let save = $state(false);
  let confirmed = $state(false);

  function submitSecret(e: SubmitEvent): void {
    e.preventDefault();
    const p = prompt.current;
    if (!p || !secret) return;
    const value = { secret, save };
    reset();
    answer(p, value);
  }

  // Answers are not kept in reactive state: read from the form on submit; {#key} resets the fields each round
  function submitInteractive(e: SubmitEvent): void {
    e.preventDefault();
    const p = prompt.current;
    if (p?.type !== "interactive") return;
    const form = e.currentTarget as HTMLFormElement;
    const values = p.prompts.map((_, i) => (form.querySelector(`#interactive-${i}`) as HTMLInputElement | null)?.value ?? "");
    form.reset();
    answer(p, values);
  }

  function submitVars(e: SubmitEvent): void {
    e.preventDefault();
    const p = prompt.current;
    if (p?.type !== "vars") return;
    const form = e.currentTarget as HTMLFormElement;
    const values = Object.fromEntries(
      p.vars.map((v, i) => [v, (form.querySelector(`#snippet-var-${i}`) as HTMLInputElement | null)?.value ?? ""]),
    );
    answer(p, values);
  }

  const codeLike = (text: string): boolean => /code|kod|otp|token|verification|doğrulama|pin/i.test(text);

  /** Fills the first code-like field (else the first field) with the profile's current TOTP code */
  async function fillTotp(profileId: string, prompts: { text: string }[]): Promise<void> {
    const asked = prompt.current;
    try {
      const { code } = await api.totpCode(profileId);
      // The next server's prompt has the same field ids
      if (prompt.current !== asked) return;
      const i = Math.max(0, prompts.findIndex((q) => codeLike(q.text)));
      const input = document.getElementById(`interactive-${i}`) as HTMLInputElement | null;
      if (!input) return;
      input.value = code;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.focus();
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  function reset(): void {
    secret = "";
    save = false;
    confirmed = false;
  }

  // Every prompt starts empty: {#key} swaps the Modal without a close event when the queue advances (e.g. the tab closed),
  // so a typed password, save flag or MITM confirmation must not carry over to the next server.
  // While the vault is locked the pending request is hidden (shown again on unlock); a typed password is cleared.
  $effect.pre(() => {
    const p = prompt.current;
    void app.vault;
    reset();
    // Asked again after a rejected secret: the choice made for it still stands
    if (p?.type === "secret") save = p.canSave && !!p.save;
  });

  // The next prompt appears where the answered one was: a click, submit, Enter or Esc that began on one prompt (double
  // click, second or held Enter) must not answer the next. Typed characters always pass.
  const GUARD_MS = 400;
  let last: typeof prompt.current = null;
  let leftAt = -Infinity;
  let guardUntil = -Infinity;
  let clickedOn: typeof prompt.current = null;
  let pressedOn: typeof prompt.current = null;
  $effect.pre(() => {
    const p = prompt.current;
    if (p === last) return;
    const now = performance.now();
    if (last) leftAt = now;
    // Also when the same connection asks again a moment later
    if (p && now - leftAt < GUARD_MS) guardUntil = now + GUARD_MS;
    last = p;
  });
  const guarded = (): boolean => !!prompt.current && performance.now() < guardUntil;

  function swallow(e: Event): void {
    e.preventDefault();
    e.stopImmediatePropagation();
  }
  function guardClick(e: MouseEvent): void {
    // A slow double click outlasts the guard; a third click is an answer again
    const stray = guarded() || (!!prompt.current && e.detail === 2 && clickedOn !== prompt.current);
    if (e.detail < 2) clickedOn = prompt.current;
    if (stray) swallow(e);
  }
  function guardKey(e: KeyboardEvent): void {
    if ((e.key !== "Enter" && e.key !== "Escape") || e.isComposing) return;
    if (!e.repeat) pressedOn = guarded() ? null : prompt.current;
    if (prompt.current && pressedOn !== prompt.current) swallow(e);
  }
</script>

<svelte:window onclickcapture={guardClick} onsubmitcapture={(e) => guarded() && swallow(e)} onkeydowncapture={guardKey} />

<!-- Host key dialogs of a chain with a jump host: which hop the key belongs to -->
{#snippet hopNote(p: { hop: "jump" | "target"; target: string; viaJump: boolean })}
  {#if p.viaJump}
    <p class="text-xs text-fg-2">
      {@render segs(rich(p.hop === "jump" ? "connect.hostKeyHopJump" : "connect.hostKeyHopTarget", { target: p.target }))}
    </p>
  {/if}
{/snippet}

<!-- <b>: highlighted server name, <code>: monospace target -->
{#snippet segs(list: Segment[])}{#each list as s, i (i)}{#if s.tag === "b"}<strong class="font-semibold" dir="ltr">{s.text}</strong>{:else if s.tag === "code"}<span class="font-mono text-fg-strong" dir="ltr">{s.text}</span>{:else}{s.text}{/if}{/each}{/snippet}

{#if prompt.current && app.vault === "unlocked"}
  {@const p = prompt.current}
  {#key p}
    {#if p.type === "hostKeyUnknown"}
      <Modal open title={t("connect.unknownTitle")} onclose={() => answer(p, false)}>
        <div class="space-y-3">
          <p class="text-fg-2">
            {@render segs(rich("connect.unknownText", { address: `${p.info.host}:${p.info.port}` }))}
          </p>
          {@render hopNote(p)}
          <dl class="space-y-1 rounded-lg border border-line bg-wash p-3 text-xs">
            <dt class="text-muted">{t("connect.algorithm")}</dt>
            <dd class="font-mono text-fg" dir="ltr">{p.info.algorithm}</dd>
            <dt class="pt-1 text-muted">{t("connect.fingerprint")}</dt>
            <dd class="flex items-center justify-between gap-2 font-mono break-all text-fg-strong select-text" dir="ltr"><span>{p.info.fingerprint}</span><button
                type="button"
                class="btn-icon shrink-0"
                aria-label={t("connect.copyFingerprint")}
                title={t("connect.copyFingerprint")}
                onclick={() => copyFingerprint(p.info.fingerprint)}
              ><Icon name="copy" size={14} /></button></dd>
          </dl>
          <p class="text-xs text-subtle">
            {t("connect.unknownHelp")}
          </p>
          <p class="text-xs text-subtle">{t("connect.connectOnceHelp")}</p>
        </div>
        {#snippet footer()}
          <!-- svelte-ignore a11y_autofocus -->
          <button type="button" class="btn" autofocus onclick={() => answer(p, false)}>{t("common.cancel")}</button>
          <button type="button" class="btn" onclick={() => answer(p, "once")}>{t("connect.connectOnce")}</button>
          <button type="button" class="btn btn-primary" onclick={() => answer(p, true)}>
            <Icon name="shield" size={14} />
            {t("connect.trust")}
          </button>
        {/snippet}
      </Modal>
    {:else if p.type === "hostKeyChanged"}
      <Modal open title={t("connect.changedTitle")} width="max-w-lg" onclose={() => (reset(), answer(p, false))}>
        <div class="space-y-3">
          <div class="flex gap-3 rounded-lg border border-danger/30 bg-danger-soft p-3 text-danger">
            <Icon name="shield-alert" size={20} class="mt-0.5" />
            <p class="text-sm">
              {@render segs(rich("connect.changedText", { address: `${p.info.host}:${p.info.port}` }))}
            </p>
          </div>
          {@render hopNote(p)}
          <dl class="space-y-1 rounded-lg border border-line bg-wash p-3 text-xs">
            <dt class="text-muted">{t("connect.savedFingerprint")}</dt>
            <dd class="font-mono break-all text-fg select-text" dir="ltr">{p.previous}</dd>
            <dt class="pt-1 text-muted">{t("connect.newFingerprint", { algorithm: p.info.algorithm })}</dt>
            <dd class="flex items-center justify-between gap-2 font-mono break-all text-danger select-text" dir="ltr"><span>{p.info.fingerprint}</span><button
                type="button"
                class="btn-icon shrink-0"
                aria-label={t("connect.copyFingerprint")}
                title={t("connect.copyFingerprint")}
                onclick={() => copyFingerprint(p.info.fingerprint)}
              ><Icon name="copy" size={14} /></button></dd>
          </dl>
          <label class="check items-start">
            <input type="checkbox" class="mt-0.5" bind:checked={confirmed} />
            {t("connect.confirmChange")}
          </label>
        </div>
        {#snippet footer()}
          <!-- svelte-ignore a11y_autofocus -->
          <button type="button" class="btn" autofocus onclick={() => (reset(), answer(p, false))}>{t("common.cancel")}</button>
          <button
            type="button"
            class="btn btn-danger"
            disabled={!confirmed}
            onclick={() => {
              reset();
              answer(p, true);
            }}
          >
            {t("connect.replaceAndConnect")}
          </button>
        {/snippet}
      </Modal>
    {:else if p.type === "tlsCert"}
      {@const changed = !!p.info.previous}
      {@const address = `${p.info.host}:${p.info.port}`}
      <Modal
        open
        title={t(changed ? "connect.tlsCertChangedTitle" : "connect.tlsCertTitle")}
        width="max-w-lg"
        onclose={() => (reset(), answer(p, false))}
      >
        <div class="space-y-3">
          {#if changed}
            <div class="flex gap-3 rounded-lg border border-danger/30 bg-danger-soft p-3 text-danger">
              <Icon name="shield-alert" size={20} class="mt-0.5" />
              <p class="text-sm">{@render segs(rich("connect.tlsCertChangedText", { address }))}</p>
            </div>
          {:else}
            <p class="text-fg-2">{@render segs(rich("connect.tlsCertText", { address }))}</p>
          {/if}
          <dl class="space-y-1 rounded-lg border border-line bg-wash p-3 text-xs">
            <dt class="text-muted">{t("connect.tlsCertProblem")}</dt>
            <dd class="text-fg">{t(`connect.tlsCertReason.${p.info.reason}`)}</dd>
            {#if changed}
              <dt class="pt-1 text-muted">{t("connect.savedFingerprint")}</dt>
              <dd class="font-mono break-all text-fg select-text" dir="ltr">{p.info.previous}</dd>
            {/if}
            <dt class="pt-1 text-muted">{t("connect.tlsCertFingerprint")}</dt>
            <dd class="flex items-center justify-between gap-2 font-mono break-all select-text {changed ? 'text-danger' : 'text-fg-strong'}" dir="ltr"><span>{p.info.fingerprint}</span><button
                type="button"
                class="btn-icon shrink-0"
                aria-label={t("connect.copyFingerprint")}
                title={t("connect.copyFingerprint")}
                onclick={() => copyFingerprint(p.info.fingerprint)}
              ><Icon name="copy" size={14} /></button></dd>
          </dl>
          <p class="text-xs text-subtle">{t("connect.tlsCertHelp")}</p>
          {#if changed}
            <label class="check items-start">
              <input type="checkbox" class="mt-0.5" bind:checked={confirmed} />
              {t("connect.tlsCertConfirmChange")}
            </label>
          {/if}
        </div>
        {#snippet footer()}
          <!-- svelte-ignore a11y_autofocus -->
          <button type="button" class="btn" autofocus onclick={() => (reset(), answer(p, false))}>{t("common.cancel")}</button>
          <button
            type="button"
            class="btn {changed ? 'btn-danger' : 'btn-primary'}"
            disabled={changed && !confirmed}
            onclick={() => {
              reset();
              answer(p, true);
            }}
          >
            <Icon name="shield" size={14} />
            {t("connect.tlsCertAccept")}
          </button>
        {/snippet}
      </Modal>
    {:else if p.type === "confirm"}
      <ConfirmDialog open title={p.title} action={p.action} onconfirm={() => answer(p, true)} onclose={() => answer(p, false)}>
        <p class="text-fg-2">{p.body}</p>
      </ConfirmDialog>
    {:else if p.type === "vars"}
      <Modal open title={p.name || t("snippets.varsTitle")} onclose={() => answer(p, null)}>
        <form id="vars-form" class="space-y-3" onsubmit={submitVars}>
          <p class="help">{t("snippets.varsHelp")}</p>
          {#each p.vars as v, i (v)}
            <div>
              <label class="label font-mono" for="snippet-var-{i}" dir="ltr">{v}</label>
              <!-- svelte-ignore a11y_autofocus -->
              <input id="snippet-var-{i}" class="field font-mono" dir="ltr" spellcheck="false" autocomplete="off" autofocus={i === 0} />
            </div>
          {/each}
        </form>
        {#snippet footer()}
          <button type="button" class="btn" onclick={() => answer(p, null)}>{t("common.cancel")}</button>
          <button type="submit" form="vars-form" class="btn btn-primary">{t("snippets.varsRun")}</button>
        {/snippet}
      </Modal>
    {:else if p.type === "interactive"}
      <Modal
        open
        title={p.hop === "jump" ? t("connect.verifyJumpTitle", { target: p.target }) : t("connect.verifyTitle")}
        onclose={() => answer(p, null)}
      >
        <form id="interactive-form" class="space-y-3" onsubmit={submitInteractive}>
          <p class="text-fg-2">
            {@render segs(rich("connect.verifyText", { target: p.target }))}
          </p>
          {#if p.name}<p class="font-medium text-fg-strong">{p.name}</p>{/if}
          {#if p.instructions}<p class="help whitespace-pre-line">{errorText(p.instructions)}</p>{/if}
          {#each p.prompts as q, i (i)}
            {@const qLabel = q.text === "connect.password" ? t(q.text) : q.text.trim() || t("connect.answerN", { n: i + 1 })}
            {#if q.echo}
              <div>
                <label class="label" for="interactive-{i}">{qLabel}</label>
                <!-- svelte-ignore a11y_autofocus -->
                <input
                  id="interactive-{i}"
                  name="r{i}"
                  class="field"
                  type="text"
                  autocomplete={codeLike(q.text) ? "one-time-code" : "off"}
                  spellcheck="false"
                  autofocus={i === 0}
                />
              </div>
            {:else}
              <PasswordInput
                id="interactive-{i}"
                label={qLabel}
                autocomplete={codeLike(q.text) ? "one-time-code" : "off"}
                autofocus={i === 0}
              />
            {/if}
          {/each}
          {#if p.totpProfileId && p.prompts.length}
            {@const id = p.totpProfileId}
            <button type="button" class="btn btn-sm" onclick={() => fillTotp(id, p.prompts)}>{t("connect.fillTotp")}</button>
          {/if}
        </form>
        {#snippet footer()}
          <button type="button" class="btn" onclick={() => answer(p, null)}>{t("common.cancel")}</button>
          <button type="submit" form="interactive-form" class="btn btn-primary">{t("connect.verify")}</button>
        {/snippet}
      </Modal>
    {:else}
      {@const label = t(SECRET_KEYS[p.kind][0])}
      <!-- A proxy prompt names the proxy itself, not the jump host -->
      {@const viaJump = p.hop === "jump" && p.kind !== "proxyPassword"}
      <Modal
        open
        title={viaJump ? t("connect.jumpTitle", { target: p.target }) : label}
        onclose={() => (reset(), answer(p, null))}
      >
        <form id="secret-form" class="space-y-3" onsubmit={submitSecret}>
          <p class="text-fg-2">
            {@render segs(rich(SECRET_KEYS[p.kind][1], { target: p.target }))}
            {#if viaJump}<span class="text-muted">{t("connect.viaJump")}</span>{/if}
          </p>
          <PasswordInput
            id="secret"
            {label}
            bind:value={secret}
            error={p.error ?? ""}
            autocomplete="off"
            autofocus
          />
          {#if p.canSave}
            <label class="check">
              <input type="checkbox" bind:checked={save} />
              {t("connect.saveToVault")}
            </label>
          {/if}
        </form>
        {#snippet footer()}
          <button type="button" class="btn" onclick={() => (reset(), answer(p, null))}>{t("common.cancel")}</button>
          <button type="submit" form="secret-form" class="btn btn-primary" disabled={!secret}>{t("connect.connect")}</button>
        {/snippet}
      </Modal>
    {/if}
  {/key}
{/if}
