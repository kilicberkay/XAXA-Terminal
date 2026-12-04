<script lang="ts">
  import { untrack } from "svelte";
  import { open as openFile } from "@tauri-apps/plugin-dialog";
  import { api, type AuthMethod, type Profile } from "../lib/api";
  import { app, loadProfiles } from "../lib/app.svelte";
  import { errorText, toast } from "../lib/toast.svelte";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";

  let {
    profile,
    draft,
    onsaved,
    onclose,
  }: {
    profile: Profile | null;
    /** Yeni oturum için ön doldurma (ör. hızlı bağlantı) */
    draft?: Partial<Profile>;
    onsaved?: (p: Profile) => void;
    onclose: () => void;
  } = $props();

  const init = untrack(() => profile);
  const src = untrack(() => profile ?? draft);
  let open = $state(true);
  let busy = $state(false);
  let tried = $state(false);
  let f = $state({
    id: init?.id ?? "",
    name: src?.name ?? "",
    group: src?.group ?? "",
    host: src?.host ?? "",
    port: (src?.port ?? 22) as number | null,
    username: src?.username ?? "",
    auth: src?.auth ?? ("password" as AuthMethod),
    keyPath: src?.keyPath ?? "",
    /** "" = atlama yok */
    jump: src?.jumpProfileId ?? "",
  });
  let hasSecret = $state(init?.hasSecret ?? false);
  let saveSecret = $state(false);
  let secret = $state("");

  const AUTHS: { value: AuthMethod; label: string }[] = [
    { value: "password", label: "Parola" },
    { value: "key", label: "Özel anahtar" },
    { value: "agent", label: "SSH agent" },
  ];

  // Atlama profilinin kendisi atlama kullanamaz (backend kuralı): ne seçenek olur ne de başkasının atlamasıyken atlama alır
  const jumpOptions = $derived(app.profiles.filter((p) => p.id !== f.id && (!p.jumpProfileId || p.id === f.jump)));
  const isJumpHost = $derived(!!f.id && app.profiles.some((p) => p.jumpProfileId === f.id));
  const secretLabel = $derived(f.auth === "key" ? "Anahtar parolası" : "Parola");

  const groups = $derived([...new Set(app.profiles.map((p) => p.group?.trim()).filter((g) => !!g))].sort());

  // Backend kurallarının aynısı; son kontrol yine sunucu tarafında
  const errors = $derived({
    name: !f.name.trim() ? "Ad gerekli" : f.name.trim().length > 100 ? "Ad en fazla 100 karakter olabilir" : "",
    host: !f.host.trim() ? "Sunucu gerekli" : /\s/.test(f.host.trim()) ? "Sunucu adresi boşluk içeremez" : "",
    port: Number.isInteger(f.port) && f.port! >= 1 && f.port! <= 65535 ? "" : "Port 1–65535 arasında olmalı",
    username: f.username.trim() ? "" : "Kullanıcı adı gerekli",
    keyPath: f.auth === "key" && !f.keyPath.trim() ? "Özel anahtar dosyası gerekli" : "",
  });
  const err = (k: keyof typeof errors) => (tried ? errors[k] : "");

  async function browse(): Promise<void> {
    try {
      const path = await openFile({ title: "Özel anahtar seç", multiple: false, directory: false });
      if (typeof path === "string") f.keyPath = path;
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  async function save(e: SubmitEvent): Promise<void> {
    e.preventDefault();
    tried = true;
    if (Object.values(errors).some(Boolean)) return;
    busy = true;
    try {
      const saved = await api.profileSave({
        id: f.id,
        name: f.name.trim(),
        group: f.group.trim() || null,
        host: f.host.trim(),
        port: f.port!,
        username: f.username.trim(),
        auth: f.auth,
        keyPath: f.auth === "key" ? f.keyPath.trim() : null,
        jumpProfileId: isJumpHost ? null : f.jump || null,
      });
      f.id = saved.id; // gizli bilgi kaydı başarısız olursa tekrar denemede kopya oluşmasın
      if (saveSecret && secret && f.auth !== "agent") await api.secretSet(saved.id, secret);
      secret = "";
      toast("Oturum kaydedildi", "success");
      await loadProfiles();
      onsaved?.(saved);
      open = false;
    } catch (e) {
      toast(errorText(e), "error");
    } finally {
      busy = false;
    }
  }

  async function clearSecret(): Promise<void> {
    try {
      await api.secretClear(f.id);
      hasSecret = false;
      toast("Kayıtlı parola silindi", "success");
      await loadProfiles();
    } catch (e) {
      toast(errorText(e), "error");
    }
  }
</script>

<Modal
  bind:open
  title={init ? "Oturumu düzenle" : "Yeni SSH oturumu"}
  width="max-w-lg"
  onclose={() => {
    secret = "";
    onclose();
  }}
>
  <form id="profile-form" class="grid grid-cols-6 gap-x-3 gap-y-4" onsubmit={save} novalidate>
    <div class="col-span-3">
      <label class="label" for="pf-name">Ad</label>
      <!-- svelte-ignore a11y_autofocus -->
      <input
        id="pf-name"
        class="field"
        bind:value={f.name}
        maxlength="100"
        autofocus
        aria-invalid={!!err("name")}
        aria-describedby={err("name") ? "pf-name-err" : undefined}
      />
      {#if err("name")}<p id="pf-name-err" class="field-error">{err("name")}</p>{/if}
    </div>
    <div class="col-span-3">
      <label class="label" for="pf-group">Grup</label>
      <input id="pf-group" class="field" bind:value={f.group} list="pf-groups" placeholder="İsteğe bağlı" />
      <datalist id="pf-groups">
        {#each groups as g (g)}<option value={g}></option>{/each}
      </datalist>
    </div>
    <div class="col-span-4">
      <label class="label" for="pf-host">Sunucu</label>
      <input
        id="pf-host"
        class="field font-mono"
        bind:value={f.host}
        placeholder="ornek.com veya 192.0.2.5"
        spellcheck="false"
        aria-invalid={!!err("host")}
        aria-describedby={err("host") ? "pf-host-err" : undefined}
      />
      {#if err("host")}<p id="pf-host-err" class="field-error">{err("host")}</p>{/if}
    </div>
    <div class="col-span-2">
      <label class="label" for="pf-port">Port</label>
      <input
        id="pf-port"
        class="field font-mono"
        type="number"
        min="1"
        max="65535"
        bind:value={f.port}
        aria-invalid={!!err("port")}
        aria-describedby={err("port") ? "pf-port-err" : undefined}
      />
      {#if err("port")}<p id="pf-port-err" class="field-error">{err("port")}</p>{/if}
    </div>
    <div class="col-span-6">
      <label class="label" for="pf-user">Kullanıcı adı</label>
      <input
        id="pf-user"
        class="field font-mono"
        bind:value={f.username}
        spellcheck="false"
        autocomplete="off"
        aria-invalid={!!err("username")}
        aria-describedby={err("username") ? "pf-user-err" : undefined}
      />
      {#if err("username")}<p id="pf-user-err" class="field-error">{err("username")}</p>{/if}
    </div>

    <div class="col-span-6">
      <label class="label" for="pf-jump">Atlama sunucusu (ProxyJump)</label>
      <select id="pf-jump" class="field" bind:value={f.jump} disabled={isJumpHost} aria-describedby="pf-jump-help">
        <option value="">Yok</option>
        {#each jumpOptions as p (p.id)}
          <option value={p.id}>{p.name} ({p.username}@{p.host})</option>
        {/each}
      </select>
      <p id="pf-jump-help" class="help">
        {isJumpHost
          ? "Bu oturum başka oturumlar için atlama sunucusu; kendisi atlama kullanamaz."
          : "Bağlantı önce seçilen sunucu üzerinden kurulur. Atlama kullanan oturumlar listelenmez."}
      </p>
    </div>

    <div class="col-span-6">
      <span class="label" id="pf-auth">Kimlik doğrulama</span>
      <div class="segmented" role="group" aria-labelledby="pf-auth">
        {#each AUTHS as a (a.value)}
          <button type="button" class="segment" aria-pressed={f.auth === a.value} onclick={() => (f.auth = a.value)}>
            {a.label}
          </button>
        {/each}
      </div>
      {#if f.auth === "agent"}<p class="help">Çalışan SSH agent'taki anahtarlar kullanılır.</p>{/if}
    </div>

    {#if f.auth === "key"}
      <div class="col-span-6">
        <label class="label" for="pf-key">Özel anahtar dosyası</label>
        <div class="flex gap-2">
          <input
            id="pf-key"
            class="field font-mono text-xs"
            bind:value={f.keyPath}
            placeholder="~/.ssh/id_ed25519"
            spellcheck="false"
            aria-invalid={!!err("keyPath")}
            aria-describedby={err("keyPath") ? "pf-key-err" : undefined}
          />
          <button type="button" class="btn shrink-0" onclick={browse}>Gözat</button>
        </div>
        {#if err("keyPath")}<p id="pf-key-err" class="field-error">{err("keyPath")}</p>{/if}
      </div>
    {/if}

    {#if f.auth !== "agent"}
      <div class="col-span-6 space-y-3 rounded-lg border border-line p-3">
        <label class="check">
          <input type="checkbox" bind:checked={saveSecret} />
          {f.auth === "key" ? "Anahtar parolasını" : "Parolayı"} kasaya kaydet
        </label>
        {#if saveSecret}
          <div>
            <label class="label" for="pf-secret">{secretLabel}</label>
            <input id="pf-secret" class="field" type="password" bind:value={secret} autocomplete="off" aria-describedby="pf-secret-help" />
            <p id="pf-secret-help" class="help">Ana parolanızla şifrelenen kasada saklanır; bağlanırken sorulmaz.</p>
          </div>
        {/if}
        {#if hasSecret && f.id}
          <div class="flex items-center justify-between gap-2">
            <span class="badge"><Icon name="lock" size={11} />Kasada kayıtlı parola var</span>
            <button type="button" class="btn btn-ghost btn-sm text-danger" onclick={clearSecret}>Kayıtlı parolayı sil</button>
          </div>
        {/if}
      </div>
    {/if}
  </form>

  {#snippet footer()}
    <button type="button" class="btn" onclick={() => (open = false)}>Vazgeç</button>
    <button type="submit" form="profile-form" class="btn btn-primary" disabled={busy}>Kaydet</button>
  {/snippet}
</Modal>
