import { beforeAll, describe, expect, it } from "vitest";
import { classify, errorReport, failedItems, groupFailed, kindHint, kindTitle, type ErrorKind } from "./transferErrors";
import type { Transfer } from "./transfers.svelte";

beforeAll(async () => {
  await (await import("./i18n.svelte")).ready;
});

const reply = (key: string, code = 550) => `${key}|${JSON.stringify({ code, reply: `${code} reply text` })}`;

describe("classify", () => {
  const cases: [string, ErrorKind][] = [
    [reply("err.ftp.denied"), "permission"],
    [reply("err.ftp.nameRefused", 553), "nameRefused"],
    ["err.fs.denied", "permission"],
    [reply("err.ftp.unavailable"), "notFound"],
    ["err.fs.notFound", "notFound"],
    [reply("err.ftp.noSpace", 452), "space"],
    ['err.sftp.noSpace|{"reply":"no space"}', "space"],
    [reply("err.ftp.quota", 552), "quota"],
    ['err.sftp.quota|{"reply":"quota"}', "quota"],
    ['err.sftp.readOnly|{"reply":"read-only"}', "readOnly"],
    [reply("err.ftp.busy", 421), "busy"],
    ['err.ftp.tooManyConnections|{"error":"421 Too many users"}', "busy"],
    [reply("err.ftp.serverError", 451), "server"],
    ['err.ftp.error|{"error":"odd","code":450}', "server"],
    ['err.ftp.error|{"error":"odd","code":500}', "unknown"],
    ['err.ftp.error|{"error":"odd"}', "unknown"],
    ['err.sftp.error|{"error":"odd"}', "unknown"],
    [reply("err.ftp.closedByServer", 421), "closed"],
    [reply("err.ftp.dataFailed", 426), "connection"],
    ['err.ftp.dataUnreachable|{"error":"refused"}', "connection"],
    ['err.ftp.connectionLost|{"error":"reset"}', "connection"],
    ["err.ftp.notFound", "connection"],
    ["err.sftp.timeout", "connection"],
    ['err.http.connection|{"error":"timed out"}', "connection"],
    [reply("err.ftp.notLoggedIn", 530), "auth"],
    [reply("err.ftp.cannotResume", 554), "resume"],
    ['err.fs.locked|{"error":"in use"}', "locked"],
    ["err.fs.diskFull", "diskFull"],
    ['err.fs.unsafeName|{"name":"readme"}', "unsafeName"],
    ["err.fs.notUtf8", "unsafeName"],
    ["err.fs.special", "specialEntry"],
    ['err.fs.error|{"error":"odd"}', "unknown"],
    ["err.sftp.cancelled", "unknown"],
    ['err.sftp.skipped|{"count":1,"names":"a","items":"[]"}', "partial"],
    ['err.ftp.skipped|{"count":1,"names":"a","items":"[]"}', "partial"],
    ["plain OS text", "unknown"],
    ["err.ftp.busy|{broken json", "unknown"],
    ["", "unknown"],
  ];
  it.each(cases)("%s → %s", (raw, kind) => expect(classify(raw).kind).toBe(kind));

  it("extracts code and reply; plain text has neither", () => {
    expect(classify(reply("err.ftp.denied"))).toMatchObject({ key: "err.ftp.denied", code: 550, reply: "550 reply text" });
    expect(classify("boom")).toEqual({ raw: "boom", key: "", kind: "unknown", transient: false, actions: ["retry", "copy"] });
  });

  it("transient kinds and actions", () => {
    const of = (raw: string) => {
      const { transient, actions } = classify(raw);
      return { transient, actions };
    };
    expect(of(reply("err.ftp.busy", 421))).toEqual({ transient: true, actions: ["retry", "copy"] });
    expect(of('err.sftp.noSpace|{"reply":"x"}')).toEqual({ transient: true, actions: ["retry", "copy"] });
    expect(of('err.fs.locked|{"error":"x"}').transient).toBe(true);
    expect(of("err.fs.denied")).toEqual({ transient: false, actions: ["retry", "reveal", "copy"] });
    expect(of("err.fs.notFound")).toEqual({ transient: false, actions: ["reveal", "copy"] });
    expect(of('err.sftp.readOnly|{"reply":"x"}').actions).toEqual(["reveal", "copy"]);
    expect(of(reply("err.ftp.quota", 552))).toEqual({ transient: false, actions: ["copy"] });
    expect(of("err.fs.diskFull")).toEqual({ transient: false, actions: ["retry", "copy"] });
    expect(of(reply("err.ftp.cannotResume", 554)).actions).toEqual(["restart", "copy"]);
    expect(of('err.sftp.skipped|{"count":1}').actions).toEqual(["retry", "copy"]);
    expect(of(reply("err.ftp.notLoggedIn", 530))).toEqual({ transient: false, actions: ["retry", "copy"] });
    expect(of(reply("err.ftp.closedByServer", 421))).toEqual({ transient: true, actions: ["retry", "copy"] });
    // A dropped transfer session (no close event) resumes on its own; so does a refused extra login
    expect(of('err.ftp.connectionLost|{"error":"reset"}')).toEqual({ transient: true, actions: ["retry", "copy"] });
    expect(of("err.sftp.timeout").transient).toBe(true);
    expect(of('err.ftp.tooManyConnections|{"error":"x"}').transient).toBe(true);
    expect(of(reply("err.ftp.nameRefused", 553))).toEqual({ transient: false, actions: ["retry", "reveal", "copy"] });
    // Retrying an unsafe name would overwrite the sibling it collides with
    expect(of('err.fs.unsafeName|{"name":"readme"}')).toEqual({ transient: false, actions: ["reveal", "copy"] });
    expect(of("err.fs.notUtf8").actions).not.toContain("retry");
    expect(of("err.fs.special")).toEqual({ transient: false, actions: ["reveal", "copy"] });
  });

  it("every kind has a translated title and hint", () => {
    const kinds: ErrorKind[] = ["permission", "notFound", "space", "quota", "readOnly", "busy", "server", "connection", "closed", "auth", "resume", "locked", "diskFull", "nameRefused", "unsafeName", "specialEntry", "partial", "unknown"];
    for (const k of kinds) {
      expect(kindTitle(k)).not.toContain("transfers.kind");
      expect(kindHint(k)).not.toContain("transfers.kind");
    }
    expect(kindTitle("permission")).toBe("Permission denied");
    // A 421 is the server's doing, not the user's network
    expect(kindHint("closed")).toMatch(/connection limit or an idle timeout/);
    expect(kindHint("closed")).not.toMatch(/network/);
  });
});

describe("failed items", () => {
  const skipped = (items: unknown) => `err.sftp.skipped|${JSON.stringify({ count: 3, names: "a", items })}`;

  it("parses the items of a skipped error; keeps only well-formed entries inside the root", () => {
    const items = [
      { rel: "a/b.php", error: "err.fs.denied", extra: 1 },
      { rel: "../escape", error: "err.fs.denied" },
      { rel: "/abs", error: "err.fs.denied" },
      { rel: "c", error: 5 },
      null,
    ];
    expect(failedItems(skipped(JSON.stringify(items)))).toEqual([{ rel: "a/b.php", error: "err.fs.denied" }]);
  });

  it("anything else yields []", () => {
    expect(failedItems(null)).toEqual([]);
    expect(failedItems("err.fs.denied")).toEqual([]);
    expect(failedItems(skipped("[{not json"))).toEqual([]);
    expect(failedItems(skipped('{"rel":"a"}'))).toEqual([]);
    expect(failedItems('err.sftp.skipped|{"count":1}')).toEqual([]);
    expect(failedItems("err.sftp.skipped|{broken")).toEqual([]);
  });

  it("groups by kind, biggest group first", () => {
    const items = [
      { rel: "a", error: "err.fs.notFound" },
      { rel: "b", error: "err.fs.denied" },
      { rel: "c", error: 'err.ftp.denied|{"code":550,"reply":"no"}' },
    ];
    expect(groupFailed(items)).toEqual([
      { kind: "permission", items: [items[1], items[2]] },
      { kind: "notFound", items: [items[0]] },
    ]);
    expect(groupFailed([])).toEqual([]);
  });
});

describe("errorReport", () => {
  const base: Transfer = {
    id: "id1", connId: "c1", direction: "upload", from: "/local/dir", to: "/remote/dir", name: "dir", status: "error",
    done: 10, total: 100, current: "", error: null, startedAt: 1_700_000_000_000, finishedAt: 1_700_000_060_000,
    resumedDone: 0, resume: false, protocol: "ftp", rate: 0, attempt: 3, retryAt: null,
  };

  it("lists the job, the translated error and the raw code/reply", () => {
    const text = errorReport({ ...base, error: 'err.ftp.busy|{"code":421,"reply":"421 Too many users"}' });
    for (const line of ["Name: dir", "Direction: upload", "From: /local/dir", "To: /remote/dir", "Protocol: ftp", "Status: error",
      "Bytes: 10 / 100", "Automatic retries: 3", "Kind: busy", "Reply: 421 Too many users",
      'Raw: err.ftp.busy|{"code":421,"reply":"421 Too many users"}'])
      expect(text).toContain(line);
    expect(text).toMatch(/^Error: .+/m);
    // The FTP reply carries its code (as the backend sends it, a string); a bare code is printed once
    expect(text).not.toContain("Code:");
    const bare = errorReport({ ...base, error: 'err.ftp.nameRefused|{"code":"553","reply":"553"}' });
    expect(bare).toMatch(/^Reply: 553$/m);
    expect(bare).not.toContain("Code:");
    expect(errorReport({ ...base, error: 'err.sftp.noSpace|{"code":4,"reply":"no space"}' })).toContain("Code: 4\nReply: no space");
  });

  it("lists failed items with their reasons", () => {
    const items = JSON.stringify([{ rel: "a/b.php", error: "err.fs.denied" }]);
    const text = errorReport({ ...base, protocol: "sftp", error: `err.sftp.skipped|${JSON.stringify({ count: 1, names: "b.php", items })}` });
    expect(text).toContain("Protocol: sftp");
    expect(text).toContain("Failed items (1):\n  a/b.php: Access denied [err.fs.denied]");
    expect(text).not.toContain("Raw:");
  });
});
