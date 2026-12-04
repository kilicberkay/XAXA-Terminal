<script lang="ts">
  import { open as openFile } from "@tauri-apps/plugin-dialog";
  import { version } from "../../package.json";
  import { app } from "../lib/app.svelte";
  import {
    clamp,
    cleanEditor,
    MAX_EDITOR_LEN,
    setTheme,
    settings,
    type CursorStyle,
    type Theme,
  } from "../lib/settings.svelte";
  import { errorText, toast } from "../lib/toast.svelte";
  import { checkNow, updates } from "../lib/updates.svelte";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";
  import SecuritySettings from "./security/SecuritySettings.svelte";

  const THEMES: { value: Theme; label: string }[] = [
    { value: "light", label: "Açık" },
    { value: "dark", label: "Koyu" },
    { value: "system", label: "Sistem" },
  ];
  const CURSORS: { value: CursorStyle; label: string }[] = [
    { value: "block", label: "Blok" },
    { value: "bar", label: "Çizgi" },
    { value: "underline", label: "Alt çizgi" },
  ];
  const SWITCHES: { key: "cursorBlink" | "copyOnSelect"; label: string; help: string }[] = [
    { key: "cursorBlink", label: "İmleç yanıp sönsün", help: "Terminal imleci odaktayken yanıp söner." },
    { key: "copyOnSelect", label: "Seçince panoya kopyala", help: "Terminalde seçilen metin hemen panoya kopyalanır." },
  ];
  const SESSION_SWITCHES: { key: "restoreTabs" | "autoReconnect"; label: string; help: string }[] = [
    {
      key: "restoreTabs",
      label: "Sekmeleri geri yükle",
      help: "Kasa açılınca son açık sekmeler ve bölmeler yeniden açılır. Yalnızca profil kimlikleri saklanır.",
    },
    {
      key: "autoReconnect",
      label: "Kopunca yeniden bağlan",
      help: "Beklenmedik kopmada SSH bağlantısı kendiliğinden yeniden denenir (parola sormadan bağlanabilenler).",
    },
  ];

  // Aralık dışı değer sınıra çekilir ve alana geri yazılır
  function setNum(input: HTMLInputElement, key: "fontSize" | "scrollback", min: number, max: number): void {
    settings[key] = clamp(input.valueAsNumber, min, max, settings[key]);
    input.value = String(settings[key]);
  }

  function setEditor(input: HTMLInputElement): void {
    settings.externalEditor = cleanEditor(input.value);
    input.value = settings.externalEditor;
  }

  let updateResult = $state("");

  async function checkUpdatesNow(): Promise<void> {
    updateResult = "";
    try {
      const u = await checkNow();
      updateResult = u ? `Yeni sürüm var: v${u.version}` : "En güncel sürümü kullanıyorsunuz.";
      if (u) updates.dialogOpen = true;
    } catch (e) {
      toast(`Güncelleme denetlenemedi: ${errorText(e)}`, "error");
    }
  }

  async function browseEditor(): Promise<void> {
    try {
      const path = await openFile({ title: "Harici editör seç", multiple: false, directory: false });
      if (typeof path === "string") settings.externalEditor = cleanEditor(path);
    } catch (e) {
      toast(errorText(e), "error");
    }
  }
</script>

<Modal bind:open={app.settingsOpen} title="Ayarlar" width="max-w-xl">
  <div class="divide-y divide-line">
    <section class="space-y-3 pb-5" aria-labelledby="st-h-look">
      <h3 id="st-h-look" class="text-sm font-semibold text-fg-strong">Görünüm</h3>
      <div>
        <span class="label" id="st-theme">Tema</span>
        <div class="segmented" role="group" aria-labelledby="st-theme">
          {#each THEMES as t (t.value)}
            <button
              type="button"
              class="segment"
              aria-pressed={settings.theme === t.value}
              onclick={(e) => setTheme(t.value, e.currentTarget)}
            >
              {t.label}
            </button>
          {/each}
        </div>
      </div>
    </section>

    <section class="space-y-4 py-5" aria-labelledby="st-h-term">
      <h3 id="st-h-term" class="text-sm font-semibold text-fg-strong">Terminal</h3>
      <div class="grid grid-cols-2 gap-3">
        <div>
          <label class="label" for="st-font">Yazı boyutu</label>
          <!-- svelte-ignore a11y_autofocus -->
          <input
            id="st-font"
            class="field"
            type="number"
            min="10"
            max="24"
            autofocus
            aria-describedby="st-font-help"
            value={settings.fontSize}
            onchange={(e) => setNum(e.currentTarget, "fontSize", 10, 24)}
          />
          <p id="st-font-help" class="help">10–24 piksel</p>
        </div>
        <div>
          <label class="label" for="st-scroll">Geri kaydırma</label>
          <input
            id="st-scroll"
            class="field"
            type="number"
            min="1000"
            max="100000"
            step="1000"
            aria-describedby="st-scroll-help"
            value={settings.scrollback}
            onchange={(e) => setNum(e.currentTarget, "scrollback", 1000, 100000)}
          />
          <p id="st-scroll-help" class="help">1000–100000 satır</p>
        </div>
      </div>
      <div>
        <span class="label" id="st-cursor">İmleç biçimi</span>
        <div class="segmented" role="group" aria-labelledby="st-cursor">
          {#each CURSORS as c (c.value)}
            <button
              type="button"
              class="segment"
              aria-pressed={settings.cursorStyle === c.value}
              onclick={() => (settings.cursorStyle = c.value)}
            >
              {c.label}
            </button>
          {/each}
        </div>
      </div>
      {#each SWITCHES as s (s.key)}
        <div class="flex items-start justify-between gap-4">
          <div>
            <label class="text-sm text-fg" for="st-{s.key}">{s.label}</label>
            <p id="st-{s.key}-help" class="help">{s.help}</p>
          </div>
          <input
            id="st-{s.key}"
            type="checkbox"
            class="switch mt-0.5"
            role="switch"
            aria-describedby="st-{s.key}-help"
            bind:checked={settings[s.key]}
          />
        </div>
      {/each}
    </section>

    <section class="space-y-3 py-5" aria-labelledby="st-h-sessions">
      <h3 id="st-h-sessions" class="text-sm font-semibold text-fg-strong">Oturumlar</h3>
      {#each SESSION_SWITCHES as s (s.key)}
        <div class="flex items-start justify-between gap-4">
          <div>
            <label class="text-sm text-fg" for="st-{s.key}">{s.label}</label>
            <p id="st-{s.key}-help" class="help">{s.help}</p>
          </div>
          <input
            id="st-{s.key}"
            type="checkbox"
            class="switch mt-0.5"
            role="switch"
            aria-describedby="st-{s.key}-help"
            bind:checked={settings[s.key]}
          />
        </div>
      {/each}
    </section>

    <section class="space-y-3 py-5" aria-labelledby="st-h-files">
      <h3 id="st-h-files" class="text-sm font-semibold text-fg-strong">Dosyalar</h3>
      <div>
        <label class="label" for="st-editor">Harici editör</label>
        <div class="flex gap-2">
          <input
            id="st-editor"
            class="field font-mono text-xs"
            maxlength={MAX_EDITOR_LEN}
            spellcheck="false"
            autocomplete="off"
            placeholder="Sistem varsayılanı"
            aria-describedby="st-editor-help"
            value={settings.externalEditor}
            onchange={(e) => setEditor(e.currentTarget)}
          />
          <button type="button" class="btn shrink-0" onclick={browseEditor}>Gözat</button>
        </div>
        <p id="st-editor-help" class="help">Uzak dosyaları açan komut veya yol. Boşsa sistem varsayılanı. Ör: code</p>
      </div>
    </section>

    <section class="space-y-3 py-5" aria-labelledby="st-h-sec">
      <h3 id="st-h-sec" class="text-sm font-semibold text-fg-strong">Güvenlik ve gizlilik</h3>
      <SecuritySettings />
    </section>

    <section class="space-y-3 py-5" aria-labelledby="st-h-upd">
      <h3 id="st-h-upd" class="text-sm font-semibold text-fg-strong">Güncellemeler</h3>
      <div class="flex items-start justify-between gap-4">
        <div>
          <label class="text-sm text-fg" for="st-checkUpdates">Güncellemeleri otomatik denetle</label>
          <p id="st-checkUpdates-help" class="help">
            Açılışta ve günde bir kez GitHub'a yalnızca sürüm sorgusu gönderilir. Paketlerin imzası kurulmadan önce doğrulanır.
          </p>
        </div>
        <input
          id="st-checkUpdates"
          type="checkbox"
          class="switch mt-0.5"
          role="switch"
          aria-describedby="st-checkUpdates-help"
          checked={settings.checkUpdates === true}
          onchange={(e) => (settings.checkUpdates = e.currentTarget.checked)}
        />
      </div>
      <div class="flex items-center gap-3">
        <button type="button" class="btn btn-sm shrink-0" disabled={updates.checking} onclick={checkUpdatesNow}>
          <Icon name="refresh" size={14} class={updates.checking ? "animate-spin" : ""} />Şimdi denetle
        </button>
        <p class="min-w-0 text-xs text-muted" role="status">
          Kullanılan sürüm: <span class="font-mono">v{version}</span>{#if updateResult}<br />{updateResult}{/if}
        </p>
      </div>
    </section>

    <section class="space-y-2 pt-5" aria-labelledby="st-h-keys">
      <h3 id="st-h-keys" class="text-sm font-semibold text-fg-strong">Kısayollar</h3>
      <dl class="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-xs text-fg-2">
        <dt><span class="kbd">Ctrl+Shift+C</span> / <span class="kbd">Ctrl+Shift+V</span></dt>
        <dd>Kopyala / yapıştır (veya sağ tık)</dd>
        <dt><span class="kbd">Ctrl+Shift+F</span></dt>
        <dd>Terminalde ara</dd>
        <dt><span class="kbd">Ctrl+Shift+L</span></dt>
        <dd>Kasayı kilitle</dd>
      </dl>
    </section>
  </div>
</Modal>
