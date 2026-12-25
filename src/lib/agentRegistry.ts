/**
 * Data-driven registry of terminal AI coding agents:
 * - Launch / resume commands
 * - OSC 7501 app id & OS foreground process matching
 * - PATH installation detection (cached per session)
 */
import { api } from "./api";

export type AgentOscSupport = "native" | "config" | "bridge";
export type AgentBridgeKind = "opencode-plugin" | "pi-extension" | "commandcode-hook";

export interface AgentDef {
  id: string;
  name: string;
  bin: string;
  aliases: readonly string[];
  launchCmd: string;
  resumeCmd?: string;
  osc7501: AgentOscSupport;
  bridgeKind?: AgentBridgeKind;
  /** Shown in primary launch pickers when installed (or as default fallback) */
  featured?: boolean;
}

export const BUILTIN_AGENTS: readonly AgentDef[] = [
  {
    id: "claude-code",
    name: "Claude Code",
    bin: "claude",
    aliases: ["claude-code", "claude"],
    launchCmd: "claude",
    resumeCmd: "claude --continue",
    osc7501: "native",
    featured: true,
  },
  {
    id: "codex",
    name: "Codex",
    bin: "codex",
    aliases: ["codex"],
    launchCmd: "codex",
    resumeCmd: "codex resume --last",
    osc7501: "native",
    featured: true,
  },
  {
    id: "antigravity",
    name: "Antigravity",
    bin: "agy",
    aliases: ["antigravity", "agy"],
    launchCmd: "agy",
    osc7501: "native",
    featured: true,
  },
  {
    id: "opencode",
    name: "OpenCode",
    bin: "opencode",
    aliases: ["opencode", "open-code"],
    launchCmd: "opencode",
    resumeCmd: "opencode -c",
    osc7501: "config",
    bridgeKind: "opencode-plugin",
    featured: true,
  },
  {
    id: "oh-my-pi",
    name: "Oh My Pi",
    bin: "omp",
    aliases: ["oh-my-pi", "omp", "oh_my_pi"],
    launchCmd: "omp",
    resumeCmd: "omp -c",
    osc7501: "native",
    bridgeKind: "pi-extension",
    featured: true,
  },
  {
    id: "pi",
    name: "Pi",
    bin: "pi",
    aliases: ["pi", "pi-coding-agent"],
    launchCmd: "pi",
    resumeCmd: "pi -c",
    osc7501: "bridge",
    bridgeKind: "pi-extension",
    featured: true,
  },
  {
    id: "command-code",
    name: "Command Code",
    bin: "cmd",
    aliases: ["command-code", "commandcode"],
    launchCmd: "cmd",
    osc7501: "bridge",
    bridgeKind: "commandcode-hook",
    featured: true,
  },
  {
    id: "gemini-cli",
    name: "Gemini CLI",
    bin: "gemini",
    aliases: ["gemini-cli", "gemini"],
    launchCmd: "gemini",
    osc7501: "native",
    featured: true,
  },
  {
    id: "aider",
    name: "Aider",
    bin: "aider",
    aliases: ["aider"],
    launchCmd: "aider",
    osc7501: "bridge",
  },
  {
    id: "cursor-agent",
    name: "Cursor Agent",
    bin: "cursor-agent",
    aliases: ["cursor-agent"],
    launchCmd: "cursor-agent",
    osc7501: "native",
  },
  {
    id: "amp",
    name: "Amp",
    bin: "amp",
    aliases: ["amp"],
    launchCmd: "amp",
    osc7501: "native",
  },
  {
    id: "goose",
    name: "Goose",
    bin: "goose",
    aliases: ["goose"],
    launchCmd: "goose",
    osc7501: "bridge",
  },
];

const BY_ID = new Map<string, AgentDef>();
const BY_ALIAS = new Map<string, AgentDef>();
for (const def of BUILTIN_AGENTS) {
  BY_ID.set(def.id, def);
  BY_ALIAS.set(def.id.toLowerCase(), def);
  BY_ALIAS.set(def.bin.toLowerCase(), def);
  for (const a of def.aliases) BY_ALIAS.set(a.toLowerCase(), def);
}

/** Looks up an agent definition by id, binary, or OSC 7501 app alias */
export function findAgentDef(idOrAlias: string | null | undefined): AgentDef | null {
  if (!idOrAlias) return null;
  const low = idOrAlias.trim().toLowerCase();
  if (!low) return null;
  return BY_ALIAS.get(low) ?? null;
}

const isWindows = (): boolean => typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent);

/** Matches an OS foreground process name against known coding agents (ignores Windows `cmd.exe` shell false positives) */
export function matchAgentProcess(procName: string | null | undefined): AgentDef | null {
  if (!procName) return null;
  const name = procName.trim().toLowerCase();
  const clean = name.replace(/\.exe$/, "");
  if (!clean) return null;
  // On Windows `cmd` is the system shell, elsewhere it is Command Code's binary
  if (clean === "cmd" && (name !== clean || isWindows())) return null;
  return BY_ALIAS.get(clean) ?? null;
}

let cachedInstalled: Set<string> | null = null;
let detectInFlight: Promise<Set<string>> | null = null;

/** Detects installed agent binaries in PATH (cached per session; safe in tests without Tauri runtime) */
export async function detectInstalledAgents(refresh = false): Promise<Set<string>> {
  if (!refresh && cachedInstalled) return cachedInstalled;
  if (!refresh && detectInFlight) return detectInFlight;
  const isWin = isWindows();
  // On Windows skip probing bare `cmd` so Windows `cmd.exe` never false-matches Command Code
  const bins = [
    ...new Set(BUILTIN_AGENTS.map((a) => a.bin).filter((b) => !(isWin && b.toLowerCase() === "cmd"))),
  ];
  detectInFlight = api
    .localDetectAgents(bins)
    .then((found) => {
      cachedInstalled = new Set(found.map((b) => b.toLowerCase()));
      return cachedInstalled;
    })
    .catch(() => cachedInstalled ?? new Set<string>())
    .finally(() => {
      detectInFlight = null;
    });
  return detectInFlight;
}

export function installedAgentsSnapshot(): Set<string> | null {
  return cachedInstalled;
}

export function resetAgentRegistryCache(): void {
  cachedInstalled = null;
  detectInFlight = null;
}
