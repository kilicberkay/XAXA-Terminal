import { app, COLOR_CLASS, type LaunchTarget } from "../lib/app.svelte";
import { t } from "../lib/i18n.svelte";
import type { MenuItem } from "./ContextMenu.svelte";

/**
 * Pane launcher: local shells (including WSL distros), a separator, SSH and Telnet profiles (favorites first, then by name)
 * with their group as a hint and their color label as a dot; ContextMenu adds a filter field to long lists.
 * FTP profiles are left out: they have no terminal.
 */
export function launchItems(run: (target: LaunchTarget) => void): MenuItem[] {
  const shells: MenuItem[] = app.shells.length
    ? app.shells.map((s) => ({ label: s.name, icon: "terminal", run: () => run({ kind: "local", shell: s }) }))
    : [{ label: t("session.localTitle"), icon: "terminal", run: () => run({ kind: "local", shell: null }) }];
  const profiles = app.profiles
    .filter((p) => (p.protocol ?? "ssh") === "ssh" || p.protocol === "telnet")
    .sort(
      (a, b) => Number(!!b.favorite) - Number(!!a.favorite) || a.name.localeCompare(b.name),
    );
  return [
    ...shells,
    ...profiles.map((p, i): MenuItem => {
      const telnet = p.protocol === "telnet";
      const group = p.group?.trim();
      return {
        label: p.name,
        icon: telnet ? "terminal" : "server",
        sep: i === 0,
        // The protocol name tells a Telnet host from an SSH one (and the filter finds it)
        hint: telnet ? [group, "Telnet"].filter(Boolean).join(" · ") : group || undefined,
        swatch: p.color ? COLOR_CLASS[p.color] : undefined,
        run: () => run(telnet ? { kind: "telnet", profile: p } : { kind: "ssh", profile: p }),
      };
    }),
  ];
}
