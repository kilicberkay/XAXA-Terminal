/**
 * Copyable OSC 7501 status-reporting bridge configs/extensions for Settings (AiBridgeSettings).
 * Kept in `src/components/` so Rollup places these snippet templates in the lazy SettingsDialog chunk
 * instead of the eagerly preloaded `app-core` chunk.
 */

export interface AgentBridgeSnippet {
  id: string;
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
        instructionsKey: "broker.bridgeInstrOpencode",
        // The terminal part of a plugin: the server part runs in a shared background process without a terminal
        code: `// ~/.config/opencode/plugins/xaxa-status/tui.ts
import { writeFileSync } from "node:fs";
import { Plugin } from "@opencode/plugin/tui";

const emit = (state: string, extra = "") => {
  try {
    writeFileSync("/dev/tty", \`\\x1b]7501;app=opencode:state=\${state}\${extra}\\x1b\\\\\`);
  } catch {}
};

export default Plugin.define({
  id: "xaxa-status",
  setup(context) {
    const stops = [
      context.data.on("session.execution.started", () => emit("working")),
      context.data.on("permission.asked", () => emit("blocked", ":kind=permission")),
      context.data.on("permission.replied", () => emit("working")),
      context.data.on("session.execution.succeeded", () => emit("done")),
      context.data.on("session.execution.failed", () => emit("error")),
      context.data.on("session.execution.interrupted", () => emit("idle")),
    ];
    return () => stops.forEach((stop) => stop());
  },
});
`,
      };
    case "oh-my-pi":
      return {
        id: "oh-my-pi",
        instructionsKey: "broker.bridgeInstrOmp",
        code: `// xaxa-status.ts (Oh My Pi ExtensionAPI)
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
  pi.on("tool_approval_resolved", () => emit("working"));
  pi.on("plan_review_requested", () => emit("blocked", ":kind=question"));
  pi.on("plan_review_resolved", () => emit("working"));
  pi.on("agent_end", () => emit("done"));
  pi.on("session_shutdown", () => emit("clear"));
}
`,
      };
    case "pi":
      return {
        id: "pi",
        instructionsKey: "broker.bridgeInstrPi",
        code: `// xaxa-status.ts (Pi ExtensionAPI)
import { writeFileSync } from "node:fs";

const APP = "pi";
const emit = (state: string, extra = "") => {
  try {
    writeFileSync("/dev/tty", \`\\x1b]7501;app=\${APP}:state=\${state}\${extra}\\x1b\\\\\`);
  } catch {}
};

export default function xaxaStatus(pi: { on: (ev: string, fn: (...args: unknown[]) => void) => void }) {
  pi.on("agent_start", () => emit("working"));
  // Not agent_end: Pi may retry or go on with queued messages after it
  pi.on("agent_settled", () => emit("done"));
  pi.on("session_shutdown", () => emit("clear"));
}
`,
      };
    case "command-code":
      return {
        id: "command-code",
        instructionsKey: "broker.bridgeInstrCommandCode",
        code: `{
  "hooks": {
    "SessionStart": [
      { "hooks": [{ "type": "command", "command": "printf '\\u001b]7501;app=command-code:state=idle\\u001b\\\\' > /dev/tty 2>/dev/null || true" }] }
    ],
    "PreToolUse": [
      { "hooks": [{ "type": "command", "command": "printf '\\u001b]7501;app=command-code:state=working\\u001b\\\\' > /dev/tty 2>/dev/null || true" }] }
    ],
    "Stop": [
      { "hooks": [{ "type": "command", "command": "printf '\\u001b]7501;app=command-code:state=done\\u001b\\\\' > /dev/tty 2>/dev/null || true" }] }
    ]
  }
}
`,
      };
    default:
      return null;
  }
}
