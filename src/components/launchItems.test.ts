import { describe, expect, it, vi } from "vitest";
import type { Profile, ShellInfo } from "../lib/api";
import { app } from "../lib/app.svelte";
import { launchItems } from "./launchItems";

const shell = (id: string, name: string): ShellInfo => ({ id, name, path: id, args: [] });
const prof = (id: string, name: string, favorite = false): Profile => ({
  id,
  name,
  group: null,
  host: "192.0.2.1",
  port: 22,
  username: "root",
  auth: "password",
  keyPath: null,
  jumpProfileId: null,
  favorite,
  hasSecret: false,
});

describe("launchItems", () => {
  it("produces a default local shell item when the shell list is empty", () => {
    app.shells = [];
    app.profiles = [];
    const pick = vi.fn();
    const items = launchItems(pick);
    expect(items).toHaveLength(1);
    items[0].run!();
    expect(pick).toHaveBeenCalledWith({ kind: "local", shell: null });
  });

  it("lists shells and profiles (favorites first, alphabetical) with a separator", () => {
    app.shells = [shell("/bin/bash", "bash"), shell("/bin/zsh", "zsh")];
    app.profiles = [prof("p2", "Beta"), prof("p1", "Alpha"), prof("p3", "Zeta", true)];
    const pick = vi.fn();
    const items = launchItems(pick);
    expect(items.map((i) => i.label)).toEqual(["bash", "zsh", "Zeta", "Alpha", "Beta"]);
    expect(items[2].sep).toBe(true);
    items[2].run!();
    expect(pick).toHaveBeenCalledWith({ kind: "ssh", profile: app.profiles[2] });
  });

  it("shows each profile's group as a hint and its color label as a dot; FTP profiles are left out", () => {
    app.shells = [];
    app.profiles = [
      { ...prof("p1", "web"), group: " Prod ", color: "red" },
      { ...prof("p2", "plain") },
      { ...prof("p3", "files"), protocol: "ftp" },
    ];
    const items = launchItems(vi.fn());
    expect(items.map((i) => [i.label, i.hint, i.swatch])).toEqual([
      ["Local terminal", undefined, undefined],
      ["plain", undefined, undefined],
      ["web", "Prod", "bg-red-500"],
    ]);
  });

  it("lists Telnet profiles marked as Telnet; picking one launches a Telnet target", () => {
    app.shells = [];
    app.profiles = [
      { ...prof("p1", "web") },
      { ...prof("t1", "switch"), protocol: "telnet", port: 23, group: "Lab" },
      { ...prof("t2", "router"), protocol: "telnet", port: 23 },
    ];
    const pick = vi.fn();
    const items = launchItems(pick);
    expect(items.map((i) => [i.label, i.hint, i.icon])).toEqual([
      ["Local terminal", undefined, "terminal"],
      ["router", "Telnet", "terminal"],
      ["switch", "Lab · Telnet", "terminal"],
      ["web", undefined, "server"],
    ]);
    items[2].run!();
    expect(pick).toHaveBeenCalledWith({ kind: "telnet", profile: app.profiles[1] });
    items[3].run!();
    expect(pick).toHaveBeenLastCalledWith({ kind: "ssh", profile: app.profiles[0] });
  });
});
