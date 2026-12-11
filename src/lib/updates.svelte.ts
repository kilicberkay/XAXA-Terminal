import { relaunch } from "@tauri-apps/plugin-process";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { api } from "./api";
import { t } from "./i18n.svelte";
import { isMac, onWindows, settings } from "./settings.svelte";
import { errorText, toast } from "./toast.svelte";

const DAY = 24 * 60 * 60 * 1000;

/** Same repo as the updater endpoint in tauri.conf.json */
export const REPO_URL = "https://github.com/kilicberkay/xaxa-terminal";
/**
 * Bug report issue form (.github/ISSUE_TEMPLATE/bug_report.yml) prefilled by field id with the app version,
 * OS and, when known, the install type only: no hosts, paths or other user data. The user submits it.
 */
export function bugReportUrl(version: string): string {
  const os = isMac() ? "macOS" : onWindows() ? "Windows" : "Linux";
  const q = new URLSearchParams({ template: "bug_report.yml", version, os });
  // Only portable mode is certain from here; `managed` on Linux covers several package formats
  if (os === "Windows" && updates.managed) q.set("install", "Windows portable (.zip)");
  return `${REPO_URL}/issues/new?${q}`;
}
export const releaseUrl = (version: string): string => `${REPO_URL}/releases/tag/v${encodeURIComponent(version)}`;

/** Release notes of a downloaded update, shown once after the app restarts into that version */
const NOTES_KEY = "xaxa.whatsNew";

function keepNotes(u: Update): void {
  try {
    if (u.body?.trim()) localStorage.setItem(NOTES_KEY, JSON.stringify({ version: u.version, notes: u.body.trim() }));
  } catch {
    // storage full or restricted: the notes are just not shown after the restart
  }
}

/** Release notes (Markdown) as plain text: headings, bullets, bold and links lose their markup */
export function plainNotes(md: string): string {
  return md
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^(\s*)[-*+]\s+/gm, "$1• ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    .replace(/`([^`\n]+)`/g, "$1");
}

/** Notes saved for the running version; removed once read. Notes of a version not installed yet stay. */
export function takeWhatsNew(current: string): string | null {
  try {
    const saved = JSON.parse(localStorage.getItem(NOTES_KEY) ?? "null");
    if (saved?.version !== current || typeof saved.notes !== "string") return null;
    localStorage.removeItem(NOTES_KEY);
    return saved.notes;
  } catch {
    return null;
  }
}

/** idle → downloading → ready (downloaded in the background) → installed (awaiting restart) */
export type UpdatePhase = "idle" | "downloading" | "ready" | "installed";

export const updates = $state({
  /** New version announced by the server; its signature is verified on download */
  available: null as Update | null,
  checking: false,
  phase: "idle" as UpdatePhase,
  /** 0..1; null if the size is unknown */
  progress: null as number | null,
  dialogOpen: false,
  /** No in-app install: portable mode, a package manager (Arch) or a .deb/.rpm */
  managed: false,
  /** .deb/.rpm with no repository behind it: checks still run, the new version comes from the release page */
  packaged: false,
});

/** true: no checks at all (portable mode or a package manager updates the app) */
const checksOff = api.updatesManagedExternally().then(
  (m) => {
    updates.managed = !!m;
    updates.packaged = m === "package";
    return updates.managed && !updates.packaged;
  },
  () => false,
);

let inflight: Promise<Update | null> | null = null;

/** Queries latest.json on GitHub; null if there is no new version. Throws on error. */
export async function checkNow(): Promise<Update | null> {
  if (inflight) return inflight;
  if (updates.checking) return null;
  // Don't replace an update that is downloaded/downloading with one that isn't
  if (updates.phase !== "idle") return updates.available;
  let run: Promise<Update | null> | null = null;
  run = (async () => {
    try {
      if (await checksOff) throw new Error(t("update.managed"));
      updates.checking = true;
      try {
        const next = await check({ timeout: 30_000 });
        const old = updates.available as Update | null;
        // If a download started during the check, keep the current update and drop the new one
        if (updates.phase !== "idle") {
          if (next && next !== old) void next.close?.().catch(() => {});
          return old;
        }
        if (old && old !== next) void old.close?.().catch(() => {});
        updates.available = next;
        return updates.available;
      } finally {
        updates.checking = false;
      }
    } finally {
      if (inflight === run) inflight = null;
    }
  })();
  inflight = run;
  return run;
}

/** Automatic check: only if allowed; errors like no network / dev build are skipped silently */
export async function autoCheck(): Promise<void> {
  if (settings.checkUpdates !== true || updates.checking || inflight) return;
  if (await checksOff) return;
  if (settings.checkUpdates !== true || updates.checking || inflight) return;
  try {
    const found = await checkNow();
    if (found && settings.autoDownloadUpdates && updates.phase === "idle") {
      void downloadInBackground();
    }
  } catch (e) {
    console.debug("update check failed:", errorText(e));
  }
}

/** Silently downloads in the background and verifies the minisign signature; install happens on user approval or on exit. */
export async function downloadInBackground(): Promise<void> {
  const u = updates.available;
  if (!u || updates.managed || updates.phase !== "idle" || typeof u.download !== "function") return;
  updates.phase = "downloading";
  updates.progress = null;
  let total = 0;
  let done = 0;
  try {
    await u.download((ev) => {
      if (ev.event === "Started") total = ev.data.contentLength ?? 0;
      else if (ev.event === "Progress") {
        done += ev.data.chunkLength;
        updates.progress = total ? Math.min(1, done / total) : null;
      } else updates.progress = 1;
    });
    updates.phase = "ready";
    keepNotes(u);
  } catch (e) {
    updates.phase = "idle";
    updates.progress = null;
    console.debug("background update download failed:", errorText(e));
  }
}

let started = false;
/** Called the first time the vault unlocks: once after ~10 s, then every 24 h while running */
export function startAutoChecks(): void {
  if (started) return;
  started = true;
  setTimeout(autoCheck, 10_000);
  setInterval(autoCheck, DAY);
}

export async function downloadAndInstall(): Promise<void> {
  const u = updates.available;
  if (!u || updates.managed || (updates.phase !== "idle" && updates.phase !== "ready")) return;
  const alreadyDownloaded = updates.phase === "ready";
  updates.phase = "downloading";
  updates.progress = alreadyDownloaded ? 1 : null;
  let total = 0;
  let done = 0;
  try {
    // The signature is verified in Rust with the public key in tauri.conf.json; no install if it doesn't match.
    if (alreadyDownloaded && typeof u.install === "function") {
      await u.install();
    } else {
      await u.downloadAndInstall((ev) => {
        if (ev.event === "Started") total = ev.data.contentLength ?? 0;
        else if (ev.event === "Progress") {
          done += ev.data.chunkLength;
          updates.progress = total ? Math.min(1, done / total) : null;
        } else updates.progress = 1;
      });
    }
    updates.phase = "installed";
    keepNotes(u);
  } catch (e) {
    updates.phase = alreadyDownloaded ? "ready" : "idle";
    updates.progress = null;
    toast(t("update.installFailed", { error: errorText(e) }), "error");
  }
}

export async function restart(): Promise<void> {
  try {
    await relaunch();
  } catch (e) {
    toast(t("update.restartFailed", { error: errorText(e) }), "error");
  }
}
