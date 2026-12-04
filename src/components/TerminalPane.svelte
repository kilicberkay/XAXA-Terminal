<script lang="ts">
  import { onMount } from "svelte";
  import { Terminal, type ITheme } from "@xterm/xterm";
  import { FitAddon } from "@xterm/addon-fit";
  import { WebglAddon } from "@xterm/addon-webgl";
  import { api } from "../lib/api";
  import {
    app,
    closePane,
    connectTab,
    focusPane,
    markExited,
    restartPane,
    sendInput,
    setJoined,
    setPaneCwd,
    setPaneTerm,
    tabStatus,
    type Pane,
    type Tab,
  } from "../lib/app.svelte";
  import { settings, ui } from "../lib/settings.svelte";
  import { parseOsc7 } from "../lib/shell";
  import { errorText, toast } from "../lib/toast.svelte";
  import Icon from "./Icon.svelte";

  let { tab, pane }: { tab: Tab; pane: Pane } = $props();

  const FONT = '"Geist Mono Variable", ui-monospace, monospace';
  // Terminal yüzeyi iki temada da koyu: sabit, okunaklı 16 renk
  const ANSI: ITheme = {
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
    scrollbarSliderBackground: "rgba(255, 255, 255, 0.12)",
    scrollbarSliderHoverBackground: "rgba(255, 255, 255, 0.22)",
    scrollbarSliderActiveBackground: "rgba(255, 255, 255, 0.3)",
  };

  function xtermTheme(): ITheme {
    const bg = getComputedStyle(document.documentElement).getPropertyValue("--term-bg").trim() || "#18181b";
    return { ...ANSI, background: bg, cursor: "#ff6fa1", cursorAccent: bg, selectionBackground: "rgba(247, 74, 135, 0.35)" };
  }

  let host: HTMLDivElement;
  let term = $state.raw<Terminal>();
  let fit: FitAddon | undefined;
  let sent = { cols: 0, rows: 0 };
  let exitShown = false;

  const multi = $derived(app.multiExec && pane.joined);
  const focused = $derived(tab.focusedPane === pane.id);
  const status = $derived(tabStatus(tab));
  const lost = $derived(tab.kind === "ssh" && status === "closed");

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
    if (s) navigator.clipboard.writeText(s).catch((e) => toast(`Panoya kopyalanamadı: ${errorText(e)}`, "error"));
  }

  async function paste(): Promise<void> {
    try {
      const text = await navigator.clipboard.readText();
      if (text) term?.paste(text);
      term?.focus();
    } catch (e) {
      toast(`Panodan okunamadı: ${errorText(e)}`, "error");
    }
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
      });
      fit = new FitAddon();
      t.loadAddon(fit);
      t.open(host);
      // GPU çizimi yoğun çıktıda çok daha hızlı; WebGL yoksa veya bağlam kaybolursa varsayılan DOM çizimine dönülür
      try {
        const gl = new WebglAddon();
        gl.onContextLoss(() => gl.dispose());
        t.loadAddon(gl);
      } catch {
        // WebGL desteklenmiyor: DOM çizimi
      }
      t.attachCustomKeyEventHandler((e) => {
        if (e.type !== "keydown" || !e.ctrlKey || !e.shiftKey || e.altKey) return true;
        if (e.code === "KeyC") copy();
        else if (e.code === "KeyV") void paste();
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
        setPaneTerm(pane, id);
        sent = { cols: t.cols, rows: t.rows };
        refit(); // açılış sırasında boyut değiştiyse
      } catch (e) {
        if (disposed) return;
        t.write(`\x1b[31m${errorText(e)}\x1b[0m\r\n`);
        markExited(pane, null);
      }
    })();

    return () => {
      disposed = true;
      clearTimeout(timer);
      ro.disconnect();
      if (pane.termId) api.termClose(pane.termId).catch(() => {});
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
      term.write(`\r\n\x1b[2m[oturum sonlandı: kod ${pane.exitCode ?? "?"}]\x1b[0m\r\n`);
    }
  });

  // Etkin sekmede odaklı bölme klavye odağını alır
  $effect(() => {
    if (term && app.activeId === tab.id && focused) term.focus();
  });
</script>

<div
  class="relative flex min-h-0 min-w-0 flex-1 flex-col bg-term-bg"
  onfocusin={() => focusPane(tab, pane)}
>
  {#if tab.panes.length > 1 || app.multiExec}
    <!-- Bölme başlığı terminal yüzeyinde: iki temada da koyu token'lar -->
    <div
      class="dark flex h-7 shrink-0 items-center gap-2 border-b border-white/5 pr-1 pl-2 text-xs {multi
        ? 'bg-primary-500/15 text-primary-200'
        : focused
          ? 'bg-white/[0.03] text-zinc-200'
          : 'text-zinc-500'}"
    >
      {#if app.multiExec}
        <label class="check gap-1.5 text-xs text-inherit" title="Bu terminal çoklu komuta katılsın">
          <input type="checkbox" class="size-3.5" checked={pane.joined} onchange={(e) => setJoined(pane, e.currentTarget.checked)} />
          Çoklu
        </label>
      {/if}
      <span class="min-w-0 flex-1 truncate font-mono">{tab.title} #{tab.panes.indexOf(pane) + 1}</span>
      <button
        type="button"
        class="btn-icon size-5"
        aria-label="Bölmeyi kapat"
        title="Bölmeyi kapat"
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
    role="presentation"
    oncontextmenu={(e) => {
      e.preventDefault();
      void paste();
    }}
  ></div>

  {#if multi}
    <div class="pointer-events-none absolute inset-0 z-10 ring-2 ring-primary-500 ring-inset"></div>
  {:else if focused && tab.panes.length > 1}
    <div class="pointer-events-none absolute inset-0 z-10 ring-1 ring-primary-500/50 ring-inset"></div>
  {/if}

  {#if tab.connecting && tab.connId}
    <div class="dark absolute inset-0 z-20 grid place-items-center bg-black/55 text-sm text-fg-2">
      <span class="flex items-center gap-2"><Icon name="refresh" size={14} class="animate-spin" />Yeniden bağlanıyor…</span>
    </div>
  {:else if lost || pane.exited}
    <div class="dark absolute inset-x-0 bottom-6 z-20 flex justify-center px-4">
      <div class="toast items-center py-2 pr-2 text-fg-2" role="status">
        <Icon name={lost ? "unplug" : "info"} class={lost ? "text-danger" : "text-muted"} />
        <span>{lost ? "Bağlantı koptu" : "Oturum sonlandı"}</span>
        <button
          type="button"
          class="btn btn-primary btn-sm ml-1"
          onclick={() => (lost ? connectTab(tab) : restartPane(tab, pane))}
        >
          <Icon name="refresh" size={14} />
          {tab.kind === "local" ? "Yeniden başlat" : "Yeniden bağlan"}
        </button>
      </div>
    </div>
  {/if}
</div>
