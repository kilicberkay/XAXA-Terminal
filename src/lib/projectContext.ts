// Leaf helper for resolving a local pane's project display name without circular imports between app, notify and projects
import { isPlainWsl } from "./shell";

type RootLookup = (cwd: string, distro: string | null) => string | null;
let rootLookup: RootLookup | null = null;

/** Registered by projects.svelte.ts so notify.ts can resolve git repository roots without importing projects.svelte.ts */
export function registerRootLookup(fn: RootLookup): void {
  rootLookup = fn;
}

/** The folder a project is known by: the repository root of `cwd` if resolved, else `cwd` itself */
export const projectDir = (cwd: string, distro: string | null): string => rootLookup?.(cwd, distro) ?? cwd;

/** Last non-empty path segment (works for both POSIX and Windows paths) */
export function folderName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.at(-1) ?? path;
}

/**
 * Display name of a local pane's project (its git repository root folder if resolved, else its localCwd folder).
 * Returns null for remote panes, plain WSL shells, or panes without a known local folder.
 */
export function resolveProjectName(
  isLocal: boolean,
  cwd: string | null | undefined,
  remoteHost: string | null | undefined,
  shell: string | null,
): string | null {
  if (!isLocal || !cwd || remoteHost || isPlainWsl(shell)) return null;
  const distro = shell?.startsWith("wsl:") ? shell.slice(4) : null;
  return folderName(projectDir(cwd, distro));
}
