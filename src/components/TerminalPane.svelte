<script lang="ts">
  import { onMount, tick, untrack } from "svelte";
  import { listen } from "@tauri-apps/api/event";
  import { Terminal, type ITheme } from "@xterm/xterm";
  import { FitAddon } from "@xterm/addon-fit";
  import { SearchAddon, type ISearchOptions } from "@xterm/addon-search";
  import { WebglAddon } from "@xterm/addon-webgl";
  import { api } from "../lib/api";
  import {
    app,
    cancelReconnect,
    closePane,
    connectTab,
    focusPane,
    markExited,
    openSearch,
    RECONNECT_TRIES,
    reconnectNow,
    restartPane,
    sendInput,
    sessionLogFailed,
    setJoined,
    setPaneCwd,
    setPaneTerm,
    splitPane,
    stopSessionLog,
    tabStatus,
    type Pane,
    type Tab,
  } from "../lib/app.svelte";
  import { settings, ui } from "../lib/settings.svelte";
  import { parseOsc7 } from "../lib/shell";
  import { isRtl, t } from "../lib/i18n.svelte";
  import { errorText, toast } from "../lib/toast.svelte";
  import ContextMenu, { type MenuItem } from "./fm/ContextMenu.svelte";
  import Icon from "./Icon.svelte";

  let { tab, pane }: { tab: Tab; pane: Pane } = $props();

  const FONT = '"Geist Mono Variable", ui-monospace, monospace';
  // Terminal yüzeyi uygulama temasını izler: her tema için okunaklı 16 renk
  const DARK: ITheme = {
    foreground: "#e4e4e7",
    black: "#27272a",
    red: "#f87171",
    green: "#4ade80",
    yellow: "#facc15",
    blue: "#60a5fa",
    magenta: "#f472b6",
    cyan: "#22d3ee",
    white: "#d4d4d8",
    brightBlack: "#71717a",
    brightRed: "#fca5a5",
    brightGreen: "#86efac",
    brightYellow: "#fde047",
    brightBlue: "#93c5fd",
    brightMagenta: "#f9a8d4",
    brightCyan: "#67e8f9",
    brightWhite: "#fafafa",
    cursor: "#ff6fa1",
    selectionBackground: "rgba(247, 74, 135, 0.35)",
    scrollbarSliderBackground: "rgba(255, 255, 255, 0.12)",
    scrollbarSliderHoverBackground: "rgba(255, 255, 255, 0.22)",
    scrollbarSliderActiveBackground: "rgba(255, 255, 255, 0.3)",
  };
  // Açık zeminde sarı/beyaz okunmaz: koyulaştırılmış tonlar (zinc-100 zeminde normal renkler en az ~4.5:1)
  const LIGHT: ITheme = {
    foreground: "#27272a",
    black: "#27272a",
    red: "#b91c1c",
    green: "#15803d",
    yellow: "#946008",
    blue: "#1d4ed8",
    magenta: "#a21caf",
    cyan: "#0e7490",
    white: "#6a6a72",
    brightBlack: "#52525b",
    brightRed: "#dc2626",
    brightGreen: "#16a34a",
    brightYellow: "#ca8a04",
    brightBlue: "#2563eb",
    brightMagenta: "#c026d3",
    brightCyan: "#0891b2",
    brightWhite: "#a1a1aa",
    cursor: "#c02863",
    selectionBackground: "rgba(247, 74, 135, 0.25)",
    scrollbarSliderBackground: "rgba(0, 0, 0, 0.15)",
    scrollbarSliderHoverBackground: "rgba(0, 0, 0, 0.25)",
    scrollbarSliderActiveBackground: "rgba(0, 0, 0, 0.35)",
  };

  function xtermTheme(): ITheme {
    const bg = getComputedStyle(document.documentElement).getPropertyValue("--term-bg").trim() || "#18181b";
    return { ...(ui.dark ? DARK : LIGHT), background: bg, cursorAccent: bg };
  }

  let root: HTMLDivElement | undefined = $state();
  let host: HTMLDivElement;
  let term = $state.raw<Terminal>();
  let fit: FitAddon | undefined;
  let sent = { cols: 0, rows: 0 };
  let exitShown = false;
  /** Bu bileşenin açtığı terminal (bölme sıfırlanınca pane.termId önce null olur) */
  let openedId: string | null = null;

  const multi = $derived(app.multiExec && pane.joined);
  const focused = $derived(tab.focusedPane === pane.id);
  const status = $derived(tabStatus(tab));
  const lost = $derived(tab.kind === "ssh" && status === "closed");
  const header = $derived(tab.panes.length > 1 || app.multiExec || pane.logging);

  // ---- Arama ----
  // Dekorasyon renkleri #RRGGBB olmalı: birincil renk her temanın terminal zemini üzerine önceden karıştırıldı
  const DECORATIONS: Record<"dark" | "light", ISearchOptions["decorations"]> = {
    dark: {
      matchBackground: "#5b273b",
      matchOverviewRuler: "#f74a87",
      activeMatchBackground: "#c02863",
      activeMatchBorder: "#ff9bbd",
      activeMatchColorOverviewRuler: "#ff9bbd",
    },
    light: {
      matchBackground: "#f5cfdd",
      matchOverviewRuler: "#f74a87",
      activeMatchBackground: "#f69fbe",
      activeMatchBorder: "#c02863",
      activeMatchColorOverviewRuler: "#c02863",
    },
  };
  let search: SearchAddon | undefined;
  let searchOpen = $state(false);
  let query = $state("");
  let caseSensitive = $state(false);
  let wholeWord = $state(false);
  let regex = $state(false);
  let invalid = $state(false);
  let results = $state<{ index: number; count: number } | null>(null);
  let searchInput = $state<HTMLInputElement>();
  let seenSearchSeq = untrack(() => pane.searchSeq);

  const resultText = $derived(
    !results || !query
      ? ""
      : results.count === 0
        ? "0/0"
        : results.index < 0
          ? `${results.count}+`
          : `${results.index + 1}/${results.count}`,
  );

  function find(dir: 1 | -1, incremental = false): void {
    if (!search) return;
    invalid = false;
    if (!query) {
      search.clearDecorations();
      results = null;
      return;
    }
    const opts: ISearchOptions = { caseSensitive, wholeWord, regex, incremental, decorations: DECORATIONS[ui.dark ? "dark" : "light"] };
    try {
      if (dir === 1) search.findNext(query, opts);
      else search.findPrevious(query, opts);
    } catch {
      // Geçersiz düzenli ifade
      invalid = true;
      results = null;
      search.clearDecorations();
    }
  }

  // Eklenti seçenek değişikliğini algılamıyor (lastSearchOptions karşılaştırmadan önce yazılıyor): önbellek temizlenir
  function refind(): void {
    search?.clearDecorations();
    find(1, true);
  }

  async function showSearch(): Promise<void> {
    searchOpen = true;
    await tick();
    searchInput?.select();
  }

  function closeSearch(): void {
    searchOpen = false;
    search?.clearDecorations();
    results = null;
    term?.focus();
  }

  // Araç çubuğundaki arama düğmesi
  $effect(() => {
    if (pane.searchSeq === seenSearchSeq) return;
    seenSearchSeq = pane.searchSeq;
    void showSearch();
  });

  // ---- Yeniden bağlanma geri sayımı ----
  let now = $state(Date.now());
  $effect(() => {
    if (!tab.reconnect) return;
    now = Date.now();
    const t = setInterval(() => (now = Date.now()), 500);
    return () => clearInterval(t);
  });
  const reconnectSecs = $derived(
    tab.reconnect?.at ? Math.max(0, Math.ceil((tab.reconnect.at - now) / 1000)) : null,
  );

  function refit(): void {
    if (!term || !fit || !host.offsetWidth || !host.offsetHeight) return;
    fit.fit();
    if (pane.termId && (term.cols !== sent.cols || term.rows !== sent.rows)) {
      sent = { cols: term.cols, rows: term.rows };
      api.termResize(pane.termId, term.cols, term.rows).catch(() => {});
    }
  }

  function copy(): void {
    const s = term?.getSelection();
    if (s) navigator.clipboard.writeText(s).catch((e) => toast(t("terminal.copyFailed", { error: errorText(e) }), "error"));
  }

  async function paste(): Promise<void> {
    try {
      const text = await navigator.clipboard.readText();
      if (text) term?.paste(text);
      term?.focus();
    } catch (e) {
      toast(t("terminal.pasteFailed", { error: errorText(e) }), "error");
    }
  }

  // ---- Sağ tık menüsü ----
  let menu = $state<{ x: number; y: number; items: MenuItem[] } | null>(null);

  function openMenu(x: number, y: number): void {
    const items: MenuItem[] = [];
    if (term?.hasSelection()) items.push({ label: t("termMenu.copy"), icon: "copy", run: copy });
    items.push(
      { label: t("termMenu.paste"), icon: "import", run: () => void paste() },
      { label: t("termMenu.selectAll"), icon: "check", run: () => term?.selectAll() },
      { label: t("termMenu.find"), icon: "search", sep: true, run: () => openSearch(pane) },
      { label: t("termMenu.clear"), icon: "trash", run: () => term?.clear() },
      { label: t("terminal.splitRow"), icon: "split-h", sep: true, run: () => splitPane(tab, "row") },
      { label: t("terminal.splitCol"), icon: "split-v", run: () => splitPane(tab, "col") },
    );
    menu = { x, y, items };
  }

  function menuAtHost(): void {
    const r = host.getBoundingClientRect();
    openMenu(isRtl() ? r.right - 24 : r.left + 24, r.top + 24);
  }

  function closeMenu(): void {
    menu = null;
    term?.focus();
  }

  onMount(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ro = new ResizeObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(refit, 60);
    });

    (async () => {
      // Ölçüm doğru olsun diye font yüklenmeden terminal açılmaz
      await document.fonts.load(`${settings.fontSize}px ${FONT}`).catch(() => {});
      await document.fonts.ready;
      if (disposed) return;

      const t = new Terminal({
        fontFamily: FONT,
        fontSize: settings.fontSize,
        scrollback: settings.scrollback,
        cursorStyle: settings.cursorStyle,
        cursorBlink: settings.cursorBlink,
        theme: xtermTheme(),
        // Arama dekorasyonları (eşleşme vurgusu ve sayacı) önerilen API'yi kullanır
        allowProposedApi: true,
      });
      fit = new FitAddon();
      t.loadAddon(fit);
      search = new SearchAddon();
      t.loadAddon(search);
      search.onDidChangeResults(({ resultIndex, resultCount }) => {
        results = { index: resultIndex, count: resultCount };
      });
      t.open(host);
      // GPU çizimi yoğun çıktıda çok daha hızlı; WebGL yoksa veya bağlam kaybolursa varsayılan DOM çizimine dönülür.
      // preserveDrawingBuffer: WebKit dalgalı tema geçişinde tuvalin son karesini yakalayabilsin (yoksa terminal
      // eski/yeni temayı dalgadan bağımsız gösteriyordu)
      try {
        const gl = new WebglAddon(true);
        gl.onContextLoss(() => gl.dispose());
        t.loadAddon(gl);
      } catch {
        // WebGL desteklenmiyor: DOM çizimi
      }
      t.attachCustomKeyEventHandler((e) => {
        if (e.type === "keydown" && (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey && !e.ctrlKey && !e.altKey))) {
          e.preventDefault();
          menuAtHost();
          return false;
        }
        if (e.type !== "keydown" || !e.ctrlKey || !e.shiftKey || e.altKey) return true;
        if (e.code === "KeyC") copy();
        else if (e.code === "KeyV") void paste();
        else if (e.code === "KeyF") openSearch(pane);
        else return true;
        e.preventDefault(); // tarayıcının kendi yapıştırması ikinci kez yazmasın
        return false;
      });
      t.onData((d) => sendInput(pane, d));
      // OSC 7 (file://host/yol): uzak kabuğun klasörü dosya panelince izlenir; yerel sekmelerde şimdilik yok
      if (tab.kind === "ssh")
        t.parser.registerOscHandler(7, (data) => {
          const cwd = parseOsc7(data);
          if (cwd && cwd !== pane.cwd) setPaneCwd(pane, cwd);
          return true;
        });
      t.onSelectionChange(() => {
        if (settings.copyOnSelect && t.hasSelection()) copy();
      });
      term = t;
      if (host.offsetWidth && host.offsetHeight) fit.fit();
      ro.observe(host);

      const out = (b: Uint8Array) => {
        if (!disposed) t.write(b);
      };
      try {
        const id =
          tab.kind === "ssh"
            ? await api.sshOpenShell(tab.connId!, t.cols, t.rows, out)
            : await api.localOpen(tab.shell, null, t.cols, t.rows, out);
        if (disposed) {
          api.termClose(id).catch(() => {});
          return;
        }
        openedId = id;
        setPaneTerm(pane, id);
        sent = { cols: t.cols, rows: t.rows };
        refit(); // açılış sırasında boyut değiştiyse
      } catch (e) {
        if (disposed) return;
        t.write(`\x1b[31m${errorText(e)}\x1b[0m\r\n`);
        markExited(pane, null);
      }
    })();

    const unlistenLog = listen<{ termId: string; message: string }>("session-log-error", (e) => {
      if (openedId && e.payload.termId === openedId) sessionLogFailed(pane, e.payload.message);
    });

    return () => {
      disposed = true;
      clearTimeout(timer);
      ro.disconnect();
      void unlistenLog.then((u) => u());
      // Bölme kapanınca veya yeniden başlatılınca kayıt da biter (kayıt yoksa arka uçta etkisiz)
      if (openedId) api.sessionLogStop(openedId).catch(() => {});
      if (openedId) api.termClose(openedId).catch(() => {});
      term?.dispose();
    };
  });

  // Ayarlar ve tema açık terminallere canlı uygulanır
  $effect(() => {
    const { fontSize, scrollback, cursorStyle, cursorBlink } = settings;
    void ui.dark;
    if (!term) return;
    term.options.fontSize = fontSize;
    term.options.scrollback = scrollback;
    term.options.cursorStyle = cursorStyle;
    term.options.cursorBlink = cursorBlink;
    term.options.theme = xtermTheme();
    refit();
  });

  $effect(() => {
    if (term && pane.exited && !exitShown) {
      exitShown = true;
      term.write(`\r\n\x1b[2m[${t("terminal.exited", { code: pane.exitCode ?? "?" })}]\x1b[0m\r\n`);
    }
  });

  // Etkin sekmede odaklı bölme klavye odağını alır (bölme içi etkileşimli kontrollerden odağı çalmaz)
  $effect(() => {
    if (!term || app.activeId !== tab.id || !focused) return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && root?.contains(active) && !host?.contains(active)) {
      if (active.closest("button, input, select, textarea, a, [tabindex]")) return;
      if (untrack(() => searchOpen) && active.closest('[role="search"]')) return;
    }
    term.focus();
  });
</script>

<div
  bind:this={root}
  class="relative flex min-h-0 min-w-0 flex-1 flex-col bg-term-bg"
  onfocusin={() => focusPane(tab, pane)}
>
  {#if header}
    <div
      class="flex h-7 shrink-0 items-center gap-2 border-b border-hairline ps-2 pe-1 text-xs {multi
        ? 'bg-primary-500/15 text-primary-800 dark:text-primary-200'
        : focused
          ? 'bg-wash text-fg-2'
          : 'text-muted'}"
    >
      {#if app.multiExec}
        <label class="check gap-1.5 text-xs text-inherit" title={t("terminal.joinTitle")}>
          <input type="checkbox" class="size-3.5" checked={pane.joined} onchange={(e) => setJoined(pane, e.currentTarget.checked)} />
          {t("terminal.join")}
        </label>
      {/if}
      <span class="min-w-0 flex-1 truncate font-mono" dir="auto">{tab.title} #{tab.panes.indexOf(pane) + 1}</span>
      {#if pane.logging}
        <span class="flex shrink-0 items-center gap-1.5 rounded bg-red-500/15 px-1.5 py-0.5 text-[11px] font-medium text-danger" title={t("terminal.recordingTitle")}>
          <span class="size-1.5 animate-pulse rounded-full bg-red-500" aria-hidden="true"></span>{t("terminal.recording")}
        </span>
        <button
          type="button"
          class="btn-icon size-5"
          aria-label={t("terminal.stopRecording")}
          title={t("terminal.stopRecordingShort")}
          onclick={() => stopSessionLog(pane)}
        >
          <Icon name="stop" size={12} />
        </button>
      {/if}
      <button
        type="button"
        class="btn-icon size-5"
        aria-label={t("terminal.closePane")}
        title={t("terminal.closePane")}
        onclick={() => closePane(tab, pane.id)}
      >
        <Icon name="x" size={12} />
      </button>
    </div>
  {/if}

  <!-- Dolgu .xterm üzerinde: FitAddon üst öğenin dolgusunu hesaba katmaz, taşma olur -->
  <div
    bind:this={host}
    class="min-h-0 flex-1 overflow-hidden [&>.xterm]:px-2 [&>.xterm]:pt-1"
    dir="ltr"
    role="presentation"
    oncontextmenu={(e) => {
      e.preventDefault();
      // PuTTY alışkanlığı: ayar açıksa sağ tık doğrudan yapıştırır
      if (settings.rightClickPaste) void paste();
      else openMenu(e.clientX, e.clientY);
    }}
  ></div>

  {#if searchOpen}
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <div
      class="absolute end-3 z-30 flex items-center gap-0.5 rounded-lg border border-line bg-raised p-1 text-fg-2 shadow-lg {header ? 'top-9' : 'top-2'}"
      role="search"
      onkeydown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          closeSearch();
        }
      }}
    >
      <input
        bind:this={searchInput}
        bind:value={query}
        class="field h-7 w-48 text-xs"
        placeholder={t("terminal.searchPlaceholder")}
        aria-label={t("terminal.search")}
        aria-invalid={invalid}
        spellcheck="false"
        autocomplete="off"
        oninput={() => find(1, true)}
        onkeydown={(e) => {
          if (e.key !== "Enter") return;
          e.preventDefault();
          find(e.shiftKey ? -1 : 1);
        }}
      />
      <span class="w-12 shrink-0 text-center font-mono text-[11px] text-muted" aria-live="polite">{invalid ? t("terminal.searchError") : resultText}</span>
      <button type="button" class="btn-icon size-6 font-mono text-xs" aria-label={t("terminal.caseSensitive")} title={t("terminal.caseSensitiveShort")} aria-pressed={caseSensitive} onclick={() => ((caseSensitive = !caseSensitive), refind())}>Aa</button>
      <button type="button" class="btn-icon size-6 font-mono text-xs underline" aria-label={t("terminal.wholeWord")} title={t("terminal.wholeWord")} aria-pressed={wholeWord} onclick={() => ((wholeWord = !wholeWord), refind())}>ab</button>
      <button type="button" class="btn-icon size-6 font-mono text-xs" aria-label={t("terminal.regex")} title={t("terminal.regexShort")} aria-pressed={regex} onclick={() => ((regex = !regex), refind())}>.*</button>
      <button type="button" class="btn-icon size-6" aria-label={t("terminal.prevMatch")} title={t("terminal.prevMatchTitle")} onclick={() => find(-1)}>
        <Icon name="arrow-up" size={14} />
      </button>
      <button type="button" class="btn-icon size-6" aria-label={t("terminal.nextMatch")} title={t("terminal.nextMatchTitle")} onclick={() => find(1)}>
        <Icon name="arrow-down" size={14} />
      </button>
      <button type="button" class="btn-icon size-6" aria-label={t("terminal.closeSearch")} title={t("terminal.closeSearchTitle")} onclick={closeSearch}>
        <Icon name="x" size={14} />
      </button>
    </div>
  {/if}

  {#if multi}
    <div class="pointer-events-none absolute inset-0 z-10 ring-2 ring-primary-500 ring-inset"></div>
  {:else if focused && tab.panes.length > 1}
    <div class="pointer-events-none absolute inset-0 z-10 ring-1 ring-primary-500/50 ring-inset"></div>
  {/if}

  {#if tab.reconnect}
    <div class="absolute inset-x-0 bottom-6 z-20 flex justify-center px-4">
      <div class="toast items-center py-2 pe-2 text-fg-2">
        <Icon name="refresh" size={14} class="animate-spin text-muted" />
        <span role="status">
          {tab.reconnect.offline ? t("terminal.waitingNetwork") : t("terminal.reconnecting")} ({t("terminal.attempt", {
            attempt: tab.reconnect.attempt,
            total: RECONNECT_TRIES,
          })}<span aria-hidden="true">{reconnectSecs !== null ? t("terminal.inSeconds", { count: reconnectSecs }) : ""}</span
          >)
        </span>
        <button
          type="button"
          class="btn btn-primary btn-sm ms-1"
          disabled={tab.connecting || tab.reconnect.offline}
          onclick={() => reconnectNow(tab)}
        >
          {t("terminal.retryNow")}
        </button>
        <button type="button" class="btn btn-sm" onclick={() => cancelReconnect(tab)}>{t("terminal.cancel")}</button>
      </div>
    </div>
  {:else if tab.connecting && tab.connId}
    <div class="dark absolute inset-0 z-20 grid place-items-center bg-black/55 text-sm text-fg-2">
      <span class="flex items-center gap-2"><Icon name="refresh" size={14} class="animate-spin" />{t("terminal.reconnecting")}</span>
    </div>
  {:else if lost || pane.exited}
    <div class="absolute inset-x-0 bottom-6 z-20 flex justify-center px-4">
      <div class="toast items-center py-2 pe-2 text-fg-2" role="status">
        <Icon name={lost ? "unplug" : "info"} class={lost ? "text-danger" : "text-muted"} />
        <span>{lost ? t("terminal.connectionLost") : t("terminal.sessionEnded")}</span>
        <button
          type="button"
          class="btn btn-primary btn-sm ms-1"
          onclick={() => (lost ? connectTab(tab) : restartPane(tab, pane))}
        >
          <Icon name="refresh" size={14} />
          {tab.kind === "local" ? t("terminal.restart") : t("terminal.reconnect")}
        </button>
      </div>
    </div>
  {/if}
</div>

{#if menu}
  <ContextMenu x={menu.x} y={menu.y} items={menu.items} onclose={closeMenu} />
{/if}
