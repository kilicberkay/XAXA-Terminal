/**
 * Copyable OSC 7501 status-reporting bridge configs/extensions for Settings (AiBridgeSettings).
 * Kept in `src/components/` so Rollup places these snippet templates in the lazy SettingsDialog chunk
 * instead of the eagerly preloaded `app-core` chunk.
 */

export interface AgentBridgeSnippet {
  id: string;
  title: string;
  filename: string;
  instructionsKey: string;
  code: string;
}

export const BRIDGE_AGENT_OPTIONS = [
  { id: "opencode", labelKey: "broker.bridgeOptOpencode" },
  { id: "oh-my-pi", labelKey: "broker.bridgeOptOmp" },
  { id: "pi", labelKey: "broker.bridgeOptPi" },
  { id: "command-code", labelKey: "broker.bridgeOptCommandCode" },
] as const;

/** Generates copyable OSC 7501 status-reporting bridge configs/extensions for agents that need setup */
export function generateAgentBridge(agentId: string): AgentBridgeSnippet | null {
  switch (agentId) {
    case "opencode":
      return {
        id: "opencode",
        title: "OpenCode — OSC 7501 Plugin & Config",
        filename: ".opencode/plugins/xaxa-status.ts",
        instructionsKey: "broker.bridgeInstrOpencode",
        code: `// .opencode/plugins/xaxa-status.ts
import { writeFileSync } from "node:fs";

const emit = (state: string, extra = "") => {
  try {
    writeFileSync("/dev/tty", \`\\x1b]7501;app=opencode:state=\${state}\${extra}\\x1b\\\\\`);
  } catch {}
};

export default function xaxaStatusPlugin() {
  return {
    name: "xaxa-status",
    "tool.execute.before": async () => emit("working"),
    "permission.ask": async () => emit("blocked", ":kind=permission"),
    "session.idle": async () => emit("done"),
    "session.error": async () => emit("error"),
  };
}
`,
      };
    case "oh-my-pi":
      return {
        id: "oh-my-pi",
        title: "Oh My Pi — OSC 7501 Extension",
        filename: "~/.pi/agent/extensions/xaxa-status.ts",
        instructionsKey: "broker.bridgeInstrOmp",
        code: `// xaxa-status.ts (Pi / Oh My Pi ExtensionAPI)
import { writeFileSync } from "node:fs";

const APP = "oh-my-pi";
const emit = (state: string, extra = "") => {
  try {
    writeFileSync("/dev/tty", \`\\x1b]7501;app=\${APP}:state=\${state}\${extra}\\x1b\\\\\`);
  } catch {}
};

export default function xaxaStatus(pi: { on: (ev: string, fn: (...args: unknown[]) => void) => void }) {
  pi.on("agent_start", () => emit("working"));
  pi.on("tool_approval_requested", () => emit("blocked", ":kind=permission"));
  pi.on("plan_review_requested", () => emit("blocked", ":kind=question"));
  pi.on("agent_end", () => emit("done"));
  pi.on("session_shutdown", () => emit("clear"));
}
`,
      };
    case "pi":
      return {
        id: "pi",
        title: "Pi — OSC 7501 Extension",
        filename: "~/.pi/agent/extensions/xaxa-status.ts",
        instructionsKey: "broker.bridgeInstrPi",
        code: `// xaxa-status.ts (Pi / Oh My Pi ExtensionAPI)
import { writeFileSync } from "node:fs";

const APP = "pi";
const emit = (state: string, extra = "") => {
  try {
    writeFileSync("/dev/tty", \`\\x1b]7501;app=\${APP}:state=\${state}\${extra}\\x1b\\\\\`);
  } catch {}
};

export default function xaxaStatus(pi: { on: (ev: string, fn: (...args: unknown[]) => void) => void }) {
  pi.on("agent_start", () => emit("working"));
  pi.on("tool_approval_requested", () => emit("blocked", ":kind=permission"));
  pi.on("plan_review_requested", () => emit("blocked", ":kind=question"));
  pi.on("agent_end", () => emit("done"));
  pi.on("session_shutdown", () => emit("clear"));
}
`,
      };
    case "command-code":
      return {
        id: "command-code",
        title: "Command Code — OSC 7501 Hooks",
        filename: "~/.commandcode/settings.json",
        instructionsKey: "broker.bridgeInstrCommandCode",
        code: `{
  "hooks": {
    "SessionStart": [
      { "command": "printf '\\u001b]7501;app=command-code:state=idle\\u001b\\\\' > /dev/tty 2>/dev/null || true" }
    ],
    "PreToolUse": [
      { "command": "printf '\\u001b]7501;app=command-code:state=working\\u001b\\\\' > /dev/tty 2>/dev/null || true" }
    ],
    "Stop": [
      { "command": "printf '\\u001b]7501;app=command-code:state=done\\u001b\\\\' > /dev/tty 2>/dev/null || true" }
    ]
  }
}
`,
      };
    default:
      return null;
  }
}
