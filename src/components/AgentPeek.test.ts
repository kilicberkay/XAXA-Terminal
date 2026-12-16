import { fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import { paneActions, type Pane, type Tab } from "../lib/app.svelte";
import AgentPeek from "./AgentPeek.svelte";

afterEach(() => {
  paneActions.clear();
});

function makeTabAndPane(): { tab: Tab; pane: Pane } {
  const pane: Pane = {
    id: "p1",
    termId: "t1",
    key: 1,
    exited: false,
    exitCode: null,
    joined: false,
    cwd: null,
    logging: false,
    searchSeq: 0,
    agent: { app: "claude-code", state: "blocked", kind: "permission", msg: "Allow edit?", since: Date.now() - 30_000, source: "osc7501" },
  };
  const tab: Tab = {
    id: "tab1",
    kind: "local",
    title: "repo",
    shell: null,
    req: null,
    connId: null,
    connecting: false,
    panes: [pane],
    layout: { cols: 1, rows: 1 },
    focusedPane: pane.id,
    sidePanel: true,
    follow: true,
    offerSave: false,
    reconnect: null,
  };
  return { tab, pane };
}

describe("AgentPeek", () => {
  it("renders the last 15 non-empty lines from the pane buffer", () => {
    const { tab, pane } = makeTabAndPane();
    paneActions.set(pane.id, {
      clear: vi.fn(),
      reset: vi.fn(),
      jumpCommand: vi.fn(() => false),
      copyLastOutput: vi.fn(),
      hasCommands: vi.fn(() => false),
      text: vi.fn(async () => ""),
      reattach: vi.fn(async () => {}),
      tailLines: () => ["line A", "line B", "Allow tool? [y/n]"],
    });

    render(AgentPeek, { props: { tab, pane, onclose: vi.fn(), onjump: vi.fn() } });
    expect(screen.getByRole("dialog", { name: "Peek: Claude Code" })).toBeTruthy();
    expect(screen.getByText(/Allow tool\? \[y\/n\]/)).toBeTruthy();
  });

  it("closes on Space or Escape and jumps on Enter", async () => {
    const { tab, pane } = makeTabAndPane();
    const onclose = vi.fn();
    const onjump = vi.fn();
    render(AgentPeek, { props: { tab, pane, onclose, onjump } });

    await fireEvent.keyDown(window, { key: " " });
    expect(onclose).toHaveBeenCalledTimes(1);

    await fireEvent.keyDown(window, { key: "Escape" });
    expect(onclose).toHaveBeenCalledTimes(2);

    await fireEvent.keyDown(window, { key: "Enter" });
    expect(onjump).toHaveBeenCalledTimes(1);
  });

  it("shows empty placeholder when no terminal output is available", () => {
    const { tab, pane } = makeTabAndPane();
    render(AgentPeek, { props: { tab, pane, onclose: vi.fn(), onjump: vi.fn() } });
    expect(screen.getByText("No terminal output yet")).toBeTruthy();
  });

  it("does not hijack Enter or Space when focus is on a button inside the peek popover", async () => {
    const { tab, pane } = makeTabAndPane();
    const onclose = vi.fn();
    const onjump = vi.fn();
    render(AgentPeek, { props: { tab, pane, onclose, onjump } });
    const closeBtn = screen.getByRole("button", { name: "Close peek" });
    closeBtn.focus();
    await fireEvent.keyDown(closeBtn, { key: "Enter" });
    expect(onjump).not.toHaveBeenCalled();
    const jumpBtn = screen.getByRole("button", { name: "Jump to terminal" });
    jumpBtn.focus();
    await fireEvent.keyDown(jumpBtn, { key: " " });
    expect(onclose).not.toHaveBeenCalled();
  });

  it("auto-closes when the last tab containing the pane closes and sends inline quick replies", async () => {
    const { app } = await import("../lib/app.svelte");
    const { mockApi, clearMocks } = await import("./test-utils");
    const { flushSync } = await import("svelte");
    const ipc = mockApi({ term_write: () => null });
    const { tab, pane } = makeTabAndPane();
    pane.termId = "t-peek";
    pane.unread = true;
    app.tabs = [tab];
    const onclose = vi.fn();
    const onjump = vi.fn();
    try {
      render(AgentPeek, { props: { tab, pane, onclose, onjump } });
      const input = screen.getByRole<HTMLInputElement>("textbox", { name: "Note for agent" });
      await fireEvent.input(input, { target: { value: "y" } });
      await fireEvent.keyDown(input, { key: " " });
      expect(onclose).not.toHaveBeenCalled();
      await fireEvent.click(screen.getByRole("button", { name: "Send" }));
      for (let i = 0; i < 4; i++) await Promise.resolve();
      expect(ipc.argsOf("term_write")).toEqual([{ termId: "t-peek", data: "y\r" }]);
      expect(pane.unread).toBe(false);

      // Removing the last tab must auto-close Peek
      app.tabs = [];
      flushSync();
      expect(onclose).toHaveBeenCalledTimes(1);
    } finally {
      app.tabs = [];
      clearMocks();
    }
  });
});
