import { app, type LaunchTarget } from "../lib/app.svelte";
import { t } from "../lib/i18n.svelte";
import type { MenuItem } from "./ContextMenu.svelte";

/**
 * Pane launcher: local shells (including WSL distros), a separator, SSH profiles (favorites first, then by name).
 * shortcut: no search, profiles are a flat list; if profiles grow a lot, switch to a searchable command-palette picker.
 */
export function launchItems(run: (target: LaunchTarget) => void): MenuItem[] {
  const shells: MenuItem[] = app.shells.length
    ? app.shells.map((s) => ({ label: s.name, icon: "terminal", run: () => run({ kind: "local", shell: s }) }))
    : [{ label: t("session.localTitle"), icon: "terminal", run: () => run({ kind: "local", shell: null }) }];
  const profiles = app.profiles
    .filter((p) => (p.protocol ?? "ssh") === "ssh")
    .sort(
      (a, b) => Number(!!b.favorite) - Number(!!a.favorite) || a.name.localeCompare(b.name),
    );
  return [
    ...shells,
    ...profiles.map(
      (p, i): MenuItem => ({ label: p.name, icon: "server", sep: i === 0, run: () => run({ kind: "ssh", profile: p }) }),
    ),
  ];
}
