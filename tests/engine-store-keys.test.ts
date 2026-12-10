/**
 * Engine-scoped keys in the shared session stores (ADR-0040): a ZCode session
 * keeps the bare id every record written before a second engine existed uses,
 * and any other engine's session is prefixed with its kind — one file per
 * store, two id spaces that never meet.
 */

import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

import {
  clearArchivedSessions,
  isArchivedSession,
  setSessionArchived,
} from "../src/archive-store.js";
import {
  clearClosedSessionIds,
  isClosedSessionId,
  recordClosedSessionIds,
} from "../src/closed-sessions.js";
import { zcodeHomeDir } from "../src/utils.js";

function archiveFile(): string {
  return path.join(zcodeHomeDir(), "v2", "acp-archived-sessions.json");
}

function closedFile(): string {
  return path.join(zcodeHomeDir(), "v2", "acp-closed-sessions.json");
}

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
}

function writeJson(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value));
}

beforeEach(() => {
  rmSync(archiveFile(), { force: true });
  rmSync(closedFile(), { force: true });
});

describe("archive store, keyed by engine", () => {
  it("archives a relay engine's session under its own key, apart from a ZCode session of the same id", async () => {
    await setSessionArchived("s1", true, "antigravity");
    expect(isArchivedSession("s1", "antigravity")).toBe(true);
    expect(isArchivedSession("s1")).toBe(false); // the ZCode engine's space
    expect(isArchivedSession("s1", "custom:claude")).toBe(false);
    // The file holds the prefixed key: a bridge older than engines reads
    // right past it instead of archiving one of its own sessions.
    expect(readJson(archiveFile())).toEqual({ archived: ["antigravity:s1"] });
  });

  it("keeps the ZCode engine's records the bare id, so an older bridge still reads them", async () => {
    await setSessionArchived("s1", true);
    expect(readJson(archiveFile())).toEqual({ archived: ["s1"] });
    expect(isArchivedSession("s1")).toBe(true);
    expect(isArchivedSession("s1", "antigravity")).toBe(false);
  });

  it("a file written before engines existed reads as the ZCode engine's", () => {
    writeJson(archiveFile(), { archived: ["s1", "s2"] });
    expect(isArchivedSession("s1")).toBe(true);
    expect(isArchivedSession("s1", "antigravity")).toBe(false);
    expect(isArchivedSession("s1", "custom:claude")).toBe(false);
  });

  it("clearing one engine's spellings leaves the other engine's flag alone", async () => {
    await setSessionArchived("s1", true);
    await setSessionArchived("s1", true, "antigravity");
    await clearArchivedSessions(["s1"], "antigravity");
    expect(isArchivedSession("s1")).toBe(true);
    expect(isArchivedSession("s1", "antigravity")).toBe(false);
  });

  it("an unparseable store reads as empty for a flag flip and a plain clear", async () => {
    mkdirSync(path.dirname(archiveFile()), { recursive: true });
    writeFileSync(archiveFile(), "{ not json");
    await expect(setSessionArchived("s2", true)).resolves.toBe(true);
    expect(isArchivedSession("s2")).toBe(true);
    expect(readJson(archiveFile())).toEqual({ archived: ["s2"] }); // the write replaced it
    writeFileSync(archiveFile(), "{ not json");
    await expect(clearArchivedSessions(["s2"])).resolves.toBe(true);
  });
});

describe("closed-session record, keyed by engine", () => {
  it("records a relay engine's close under its own key and clears only there", () => {
    recordClosedSessionIds(["s1"], "antigravity");
    expect(isClosedSessionId("s1", "antigravity")).toBe(true);
    expect(isClosedSessionId("s1")).toBe(false);
    expect(readJson(closedFile())).toEqual({ "antigravity:s1": expect.any(Number) });
    // The ZCode engine's space: nothing to clear, the record survives.
    clearClosedSessionIds(["s1"]);
    expect(isClosedSessionId("s1", "antigravity")).toBe(true);
    clearClosedSessionIds(["s1"], "antigravity");
    expect(isClosedSessionId("s1", "antigravity")).toBe(false);
  });

  it("keeps the ZCode engine's records the bare id", () => {
    recordClosedSessionIds(["s1"]);
    expect(readJson(closedFile())).toEqual({ s1: expect.any(Number) });
    expect(isClosedSessionId("s1")).toBe(true);
    expect(isClosedSessionId("s1", "antigravity")).toBe(false);
  });

  it("a record written before engines existed reads as the ZCode engine's", () => {
    writeJson(closedFile(), { s1: Date.now() });
    expect(isClosedSessionId("s1")).toBe(true);
    expect(isClosedSessionId("s1", "antigravity")).toBe(false);
  });
});
