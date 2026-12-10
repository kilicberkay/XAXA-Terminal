import { app, COLOR_CLASS, type LaunchTarget } from "../lib/app.svelte";
import { t } from "../lib/i18n.svelte";
import type { MenuItem } from "./ContextMenu.svelte";

/**
 * Pane launcher: local shells (including WSL distros), a separator, SSH profiles (favorites first, then by name)
 * with their group as a hint and their color label as a dot; ContextMenu adds a filter field to long lists.
 * Telnet hosts are not listed: a pane can only host a local shell or an SSH connection (PaneSource).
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
      (p, i): MenuItem => ({
        label: p.name,
        icon: "server",
        sep: i === 0,
        hint: p.group?.trim() || undefined,
        swatch: p.color ? COLOR_CLASS[p.color] : undefined,
        run: () => run({ kind: "ssh", profile: p }),
      }),
    ),
  ];
}
