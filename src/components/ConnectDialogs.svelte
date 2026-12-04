<script lang="ts">
  import { answer, app, prompt } from "../lib/app.svelte";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";

  // Gizli bilgi yalnızca gönderilene kadar burada durur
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

  // Yanıtlar reaktif durumda tutulmaz: gönderimde formdan okunur, {#key} her turda alanları yeniler
  function submitInteractive(e: SubmitEvent): void {
    e.preventDefault();
    const p = prompt.current;
    if (p?.type !== "interactive") return;
    const form = e.currentTarget as HTMLFormElement;
    const data = new FormData(form);
    const values = p.prompts.map((_, i) => String(data.get(`r${i}`) ?? ""));
    form.reset();
    answer(p, values);
  }

  const codeLike = (text: string): boolean => /code|kod|otp|token|verification|doğrulama|pin/i.test(text);

  function reset(): void {
    secret = "";
    save = false;
    confirmed = false;
  }

  // Kasa kilitliyken bekleyen istek gizlenir (kilit açılınca yeniden gösterilir); yazılmış parola silinir
  $effect(() => {
    if (app.vault !== "unlocked") reset();
  });
</script>

{#if prompt.current && app.vault === "unlocked"}
  {@const p = prompt.current}
  {#key p}
    {#if p.type === "hostKeyUnknown"}
      <Modal open title="Bilinmeyen sunucu anahtarı" onclose={() => answer(p, false)}>
        <div class="space-y-3">
          <p class="text-fg-2">
            <span class="font-mono text-fg-strong">{p.info.host}:{p.info.port}</span> sunucusuna ilk kez bağlanıyorsunuz.
            Sunucunun kimliği doğrulanamadı.
          </p>
          <dl class="space-y-1 rounded-lg border border-line bg-wash p-3 text-xs">
            <dt class="text-muted">Algoritma</dt>
            <dd class="font-mono text-fg">{p.info.algorithm}</dd>
            <dt class="pt-1 text-muted">Parmak izi</dt>
            <dd class="font-mono break-all text-fg-strong select-text">{p.info.fingerprint}</dd>
          </dl>
          <p class="text-xs text-subtle">
            Parmak izini sunucu yöneticisinden aldığınız değerle karşılaştırın. Güvenirseniz anahtar known_hosts dosyasına
            eklenir ve sonraki bağlantılarda doğrulanır.
          </p>
        </div>
        {#snippet footer()}
          <button type="button" class="btn" onclick={() => answer(p, false)}>İptal</button>
          <!-- svelte-ignore a11y_autofocus -->
          <button type="button" class="btn btn-primary" autofocus onclick={() => answer(p, true)}>
            <Icon name="shield" size={14} />
            Güven ve bağlan
          </button>
        {/snippet}
      </Modal>
    {:else if p.type === "hostKeyChanged"}
      <Modal open title="UYARI: Sunucu anahtarı değişti" width="max-w-lg" onclose={() => (reset(), answer(p, false))}>
        <div class="space-y-3">
          <div class="flex gap-3 rounded-lg border border-red-300 bg-danger-soft p-3 text-danger dark:border-red-900">
            <Icon name="shield-alert" size={20} class="mt-0.5" />
            <p class="text-sm">
              <strong class="font-semibold">{p.info.host}:{p.info.port}</strong> sunucusunun anahtarı kayıtlı olandan farklı.
              Bu, birinin bağlantınızı dinlediği (ortadaki adam saldırısı) anlamına gelebilir. Sunucu yeniden kurulmadıysa
              veya anahtarı bilerek değiştirilmediyse bağlanmayın.
            </p>
          </div>
          <dl class="space-y-1 rounded-lg border border-line bg-wash p-3 text-xs">
            <dt class="text-muted">Kayıtlı parmak izi</dt>
            <dd class="font-mono break-all text-fg select-text">{p.previous}</dd>
            <dt class="pt-1 text-muted">Yeni parmak izi ({p.info.algorithm})</dt>
            <dd class="font-mono break-all text-danger select-text">{p.info.fingerprint}</dd>
          </dl>
          <label class="check items-start">
            <input type="checkbox" class="mt-0.5" bind:checked={confirmed} />
            Anahtar değişikliğinin beklendiğini doğruladım; eski anahtarın yerine yenisi yazılsın.
          </label>
        </div>
        {#snippet footer()}
          <!-- svelte-ignore a11y_autofocus -->
          <button type="button" class="btn" autofocus onclick={() => (reset(), answer(p, false))}>İptal</button>
          <button
            type="button"
            class="btn btn-danger"
            disabled={!confirmed}
            onclick={() => {
              reset();
              answer(p, true);
            }}
          >
            Anahtarı değiştir ve bağlan
          </button>
        {/snippet}
      </Modal>
    {:else if p.type === "interactive"}
      <Modal
        open
        title={p.hop === "jump" ? `Doğrulama — atlama sunucusu: ${p.target}` : "Doğrulama"}
        onclose={() => answer(p, null)}
      >
        <form id="interactive-form" class="space-y-3" onsubmit={submitInteractive}>
          <p class="text-fg-2">
            <span class="font-mono text-fg-strong">{p.target}</span> ek doğrulama istiyor.
          </p>
          {#if p.name}<p class="font-medium text-fg-strong">{p.name}</p>{/if}
          {#if p.instructions}<p class="help whitespace-pre-line">{p.instructions}</p>{/if}
          {#each p.prompts as q, i (i)}
            <div>
              <label class="label" for="interactive-{i}">{q.text.trim() || `Yanıt ${i + 1}`}</label>
              <!-- svelte-ignore a11y_autofocus -->
              <input
                id="interactive-{i}"
                name="r{i}"
                class="field"
                type={q.echo ? "text" : "password"}
                autocomplete={codeLike(q.text) ? "one-time-code" : "off"}
                spellcheck="false"
                autofocus={i === 0}
              />
            </div>
          {/each}
        </form>
        {#snippet footer()}
          <button type="button" class="btn" onclick={() => answer(p, null)}>İptal</button>
          <button type="submit" form="interactive-form" class="btn btn-primary">Doğrula</button>
        {/snippet}
      </Modal>
    {:else}
      {@const label = p.kind === "passphrase" ? "Anahtar parolası" : "Parola"}
      <Modal
        open
        title={p.hop === "jump" ? `Atlama sunucusu: ${p.target}` : label}
        onclose={() => (reset(), answer(p, null))}
      >
        <form id="secret-form" class="space-y-3" onsubmit={submitSecret}>
          <p class="text-fg-2">
            <span class="font-mono text-fg-strong">{p.target}</span>
            {p.kind === "passphrase" ? "için özel anahtarın parolasını girin." : "için parolayı girin."}
            {#if p.hop === "jump"}<span class="text-muted">Hedef sunucuya bu atlama sunucusu üzerinden bağlanılıyor.</span>{/if}
          </p>
          {#if p.error}
            <p id="secret-err" class="flex items-center gap-2 rounded-lg bg-danger-soft px-3 py-2 text-xs text-danger" role="alert">
              <Icon name="alert" size={14} />{p.error}
            </p>
          {/if}
          <div>
            <label class="label" for="secret-input">{label}</label>
            <!-- svelte-ignore a11y_autofocus -->
            <input
              id="secret-input"
              class="field"
              type="password"
              autocomplete="off"
              autofocus
              aria-invalid={!!p.error}
              aria-describedby={p.error ? "secret-err" : undefined}
              bind:value={secret}
            />
          </div>
          {#if p.canSave}
            <label class="check">
              <input type="checkbox" bind:checked={save} />
              Kasaya kaydet
            </label>
          {/if}
        </form>
        {#snippet footer()}
          <button type="button" class="btn" onclick={() => (reset(), answer(p, null))}>İptal</button>
          <button type="submit" form="secret-form" class="btn btn-primary" disabled={!secret}>Bağlan</button>
        {/snippet}
      </Modal>
    {/if}
  {/key}
{/if}
