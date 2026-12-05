/**
 * Engine Binding store and composite ids (the Universal Entry's alias table):
 * durable across bridge processes, written atomically, read fresh.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  compositeEngineSessionId,
  engineAliasOf,
  outerIdFor,
  parseCompositeEngineSessionId,
  readEngineAliases,
  recordEngineAlias,
  removeEngineAlias,
} from "../src/relay/engine-aliases.js";

let scratch: string;
let env: NodeJS.ProcessEnv;
const store = (): string => path.join(scratch, ".zcode", "v2", "acp-engine-aliases.json");

const AGY = { kind: "antigravity", sessionId: "up-1", cwd: "/work/repo", at: 1 };

beforeEach(() => {
  scratch = mkdtempSync(path.join(tmpdir(), "zacp-engine-aliases-"));
  env = { HOME: scratch };
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(scratch, { recursive: true, force: true });
});

describe("the engine alias store", () => {
  it("reads empty until something is recorded, then fresh on every lookup", () => {
    expect(readEngineAliases(env)).toEqual({});
    expect(engineAliasOf("sess_a", env)).toBeUndefined();
    recordEngineAlias("sess_a", AGY, env);
    expect(engineAliasOf("sess_a", env)).toEqual(AGY);
    expect(outerIdFor("antigravity", "up-1", env)).toBe("sess_a");
    // Another process wrote in the meantime: the next read sees it.
    const table = readEngineAliases(env);
    table["sess_b"] = { kind: "pi", sessionId: "p-9", cwd: "/work", at: 2 };
    writeFileSync(store(), JSON.stringify(table));
    expect(engineAliasOf("sess_b", env)).toMatchObject({ kind: "pi", sessionId: "p-9" });
  });

  it("writes through a temp file and a rename, and never leaves the temp behind", () => {
    recordEngineAlias("sess_a", AGY, env);
    const dir = path.dirname(store());
    expect(readdirSync(dir)).toEqual(["acp-engine-aliases.json"]);
    expect(JSON.parse(readFileSync(store(), "utf8"))).toEqual({ sess_a: AGY });
  });

  it("merges at write: a record another process added survives this process's write", () => {
    recordEngineAlias("sess_a", AGY, env);
    const table = readEngineAliases(env);
    table["sess_other"] = { kind: "pi", sessionId: "p-1", cwd: "/x", at: 5 };
    writeFileSync(store(), JSON.stringify(table));
    recordEngineAlias("sess_mine", { ...AGY, sessionId: "up-2" }, env);
    expect(Object.keys(readEngineAliases(env)).sort()).toEqual([
      "sess_a",
      "sess_mine",
      "sess_other",
    ]);
  });

  it("removes a binding, and writes nothing when there is none", () => {
    vi.spyOn(Date, "now").mockReturnValue(42);
    recordEngineAlias("sess_a", AGY, env);
    const before = readFileSync(store(), "utf8");
    removeEngineAlias("nope", env);
    expect(readFileSync(store(), "utf8")).toBe(before);
    removeEngineAlias("sess_a", env);
    expect(readEngineAliases(env)).toEqual({});
    expect(outerIdFor("antigravity", "up-1", env)).toBeUndefined();
  });

  it("reads a corrupt or half-written file as empty and recovers on the next write", () => {
    mkdirSync(path.dirname(store()), { recursive: true });
    writeFileSync(store(), "{ not json");
    expect(readEngineAliases(env)).toEqual({});
    writeFileSync(store(), JSON.stringify({ a: "junk", b: { kind: "pi" }, c: { ...AGY } }));
    expect(readEngineAliases(env)).toEqual({ c: AGY });
  });

  it("stamps a missing time and warns instead of throwing when the write fails", () => {
    const warn = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    recordEngineAlias("sess_a", { ...AGY, at: 0 }, env);
    expect(engineAliasOf("sess_a", env)?.at).toBeGreaterThan(0);
    // A directory in the file's place: the rename cannot land.
    rmSync(scratch, { recursive: true, force: true });
    mkdirSync(store(), { recursive: true });
    expect(() => recordEngineAlias("sess_b", AGY, env)).not.toThrow();
    expect(warn).toHaveBeenCalled();
  });
});

describe("composite engine ids", () => {
  it("round-trips any engine kind and session id", () => {
    for (const [kind, sessionId] of [
      ["antigravity", "up-1"],
      ["custom:claude", "s/with odd:chars"],
      ["pi", "a".repeat(300)],
    ]) {
      const id = compositeEngineSessionId(kind, sessionId);
      expect(id).toMatch(/^e:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+$/);
      expect(parseCompositeEngineSessionId(id)).toEqual({ kind, sessionId });
    }
  });

  it("parses only an id this module minted", () => {
    expect(parseCompositeEngineSessionId("sess_abc")).toBeUndefined();
    expect(parseCompositeEngineSessionId("e:")).toBeUndefined();
    expect(parseCompositeEngineSessionId("e:bm90LWtpbmQ6dXA")).toBeUndefined();
    // Same prefix, but not a clean round-trip.
    const id = compositeEngineSessionId("antigravity", "up-1");
    expect(parseCompositeEngineSessionId(`${id}x`)).toBeUndefined();
    expect(parseCompositeEngineSessionId(id.replace("e:", "f:"))).toBeUndefined();
  });

  it("is valid JSON-RPC payload and path material", () => {
    const id = compositeEngineSessionId("custom:claude", "s 1/2");
    expect(() => JSON.parse(JSON.stringify({ sessionId: id }))).not.toThrow();
    expect(id).not.toMatch(/[/\\ ]/);
    expect(existsSync(id)).toBe(false);
  });
});
