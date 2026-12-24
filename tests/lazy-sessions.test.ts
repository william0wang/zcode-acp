/**
 * lazy-sessions.ts tests — the durable alias store that keeps lazy session/new
 * placeholders resolvable across bridge restarts.
 *
 * The store writes ~/.zcode/v2/acp-lazy-sessions.json (path derived from HOME
 * at call time); tests stub HOME and mock node:fs so nothing touches disk.
 */

import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  loadAliasesByZcodeSid,
  lookupLazySession,
  lookupModelChoiceByZcodeSid,
  recordAdvertisedModel,
  recordMaterializedSession,
  rememberLazySession,
} from "../src/lazy-sessions.js";

const mockFiles = new Map<string, string>();
const mockDirs = new Set<string>();
/** Explicit mtimes for files the sweep's statSync consults (absent = now). */
const mockMtimes = new Map<string, number>();
const STORE = path.resolve("/fake-home", ".zcode", "v2", "acp-lazy-sessions.json");

// The real lock uses node:fs/promises, outside the fake filesystem below.
vi.mock("../src/settings/file-lock.js", () => ({
  withFileLock: async (_file: string, edit: () => Promise<void>) => edit(),
}));

vi.mock("node:fs", async () => {
  const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
  return {
    ...actual,
    existsSync: (p: string) => mockFiles.has(p) || mockDirs.has(p),
    readFileSync: (p: string) => {
      if (mockFiles.has(p)) return mockFiles.get(p)!;
      throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
    },
    writeFileSync: (p: string, data: string) => {
      mockDirs.add(path.dirname(p));
      mockFiles.set(p, String(data));
    },
    renameSync: (from: string, to: string) => {
      mockFiles.set(to, mockFiles.get(from) ?? "");
      mockFiles.delete(from);
    },
    readdirSync: (d: string) =>
      [...mockFiles.keys()].filter((k) => path.dirname(k) === d).map((k) => path.basename(k)),
    statSync: (p: string) => ({ mtimeMs: mockMtimes.get(p) ?? Date.now() }),
    unlinkSync: (p: string) => {
      mockFiles.delete(p);
      mockMtimes.delete(p);
    },
    mkdirSync: (p: string) => {
      mockDirs.add(String(p));
    },
  };
});

beforeEach(() => {
  mockFiles.clear();
  mockDirs.clear();
  mockMtimes.clear();
  vi.stubEnv("HOME", "/fake-home");
  vi.stubEnv("ZCODE_HOME", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("lazy session alias store", () => {
  it("writes under ZCODE_HOME when it is set, ignoring HOME", async () => {
    const customHome = "/custom-zcode";
    vi.stubEnv("ZCODE_HOME", customHome);

    await rememberLazySession("acp_env", "/tmp/ws");

    expect(mockFiles.has(path.resolve(customHome, "v2", "acp-lazy-sessions.json"))).toBe(true);
    expect(mockFiles.has(STORE)).toBe(false);
    expect(lookupLazySession("acp_env")).toEqual({
      cwd: "/tmp/ws",
      createdAt: expect.any(Number),
    });
  });

  it("records a placeholder at session/new and reads it back", async () => {
    await rememberLazySession("acp_1", "/tmp/ws");

    expect(lookupLazySession("acp_1")).toEqual({ cwd: "/tmp/ws", createdAt: expect.any(Number) });
    expect(lookupLazySession("acp_missing")).toBeUndefined();
  });

  it("attaches the backend session id at materialization, keeping cwd and createdAt", async () => {
    await rememberLazySession("acp_1", "/tmp/ws");
    await recordMaterializedSession("acp_1", "sess_1", "/tmp/ws");

    const rec = lookupLazySession("acp_1");
    expect(rec?.zcodeSid).toBe("sess_1");
    expect(rec?.cwd).toBe("/tmp/ws");
    expect(rec?.createdAt).toBeTypeOf("number");
  });

  it("drops expired NEVER-USED placeholders on load and rewrites the file", () => {
    const old = Date.now() - 31 * 24 * 60 * 60 * 1000; // older than the 30-day TTL
    mockFiles.set(STORE, JSON.stringify({ stale: { cwd: "/tmp/ws", createdAt: old } }));

    expect(lookupLazySession("stale")).toBeUndefined();
    expect(JSON.parse(mockFiles.get(STORE)!)).toEqual({});
  });

  it("keeps an expired record that MATERIALIZED — the alias is the thread's only link", () => {
    const old = Date.now() - 31 * 24 * 60 * 60 * 1000; // older than the 30-day TTL
    mockFiles.set(
      STORE,
      JSON.stringify({
        used_old: { cwd: "/tmp/ws", createdAt: old, zcodeSid: "sess_live" },
        unused_old: { cwd: "/tmp/ws", createdAt: old },
      }),
    );

    expect(lookupLazySession("used_old")?.zcodeSid).toBe("sess_live");
    const table = JSON.parse(mockFiles.get(STORE)!) as Record<string, unknown>;
    expect(Object.keys(table)).toEqual(["used_old"]); // the placeholder was pruned
  });

  it("tolerates a corrupt store file", () => {
    mockFiles.set(STORE, "{not json");

    expect(lookupLazySession("acp_1")).toBeUndefined();
    expect(lookupLazySession("constructor")).toBeUndefined();
  });

  it("keeps recoverable aliases on both sides of a null row across the next session/new", async () => {
    const session = { cwd: "/tmp/ws", zcodeSid: "sess_1" };
    const legacy = {
      ...session,
      modelChoice: { model: "p\\m", thought: "", at: 20 },
      extra: { version: 2 },
    };
    const newer = { ...session, createdAt: 1, modelChoice: { at: 10, thought: "high" } };
    const pending = { cwd: "/tmp/ws", createdAt: Date.now(), advertisedModel: "p\\m" };
    const badTimes = { ...session, createdAt: "99", modelChoice: { at: "99", thought: "low" } };
    const badChoice = { ...session, modelChoice: { at: 30, thought: false } };
    const raw = JSON.stringify({ badTimes, legacy, broken: null, newer, badChoice, pending });
    mockFiles.set(STORE, raw);

    expect.soft(lookupLazySession("newer")).toEqual(newer);
    expect(mockFiles.get(STORE)).toBe(raw);
    await rememberLazySession("next", "/tmp/next");

    expect(lookupLazySession("legacy")).toEqual(legacy);
    expect(lookupLazySession("newer")).toEqual(newer);
    expect(lookupLazySession("badTimes")?.zcodeSid).toBe("sess_1");
    expect(lookupLazySession("pending")).toEqual(pending);
    expect(lookupLazySession("next")?.cwd).toBe("/tmp/next");
    expect.soft(loadAliasesByZcodeSid().get("sess_1")).toBe("newer");
    expect(lookupModelChoiceByZcodeSid("sess_1")).toEqual(legacy.modelChoice);
  });

  it("ignores malformed rows without rewriting the store or reviving a broken backend id", () => {
    const pending = { cwd: "/tmp/ws", createdAt: Date.now() };
    const invalid = {
      array: [],
      primitive: 42,
      missingCwd: { zcodeSid: "sess_1" },
      invalidCwd: { ...pending, cwd: 12 },
      noTime: { cwd: "/tmp/ws" },
      emptyId: { ...pending, zcodeSid: "" },
      blankId: { ...pending, zcodeSid: "  " },
      nullId: { ...pending, zcodeSid: null },
      wrongId: { ...pending, zcodeSid: 42 },
    };
    const raw = JSON.stringify({ pending, ...invalid });
    mockFiles.set(STORE, raw);

    expect(lookupLazySession("pending")).toEqual(pending);
    for (const id of Object.keys(invalid)) expect.soft(lookupLazySession(id), id).toBeUndefined();
    expect(mockFiles.get(STORE)).toBe(raw);
  });

  it("does not treat array indices as aliases", () => {
    mockFiles.set(STORE, JSON.stringify([{ cwd: "/tmp/ws", zcodeSid: "sess_1" }]));
    expect(lookupLazySession("0")).toBeUndefined();
  });

  it("only resolves own aliases, including special names after a merge and reload", async () => {
    expect.soft(lookupLazySession("toString")).toBeUndefined();
    await rememberLazySession("__proto__", "/tmp/one");
    await recordAdvertisedModel("constructor", "p\\m");
    expect.soft(lookupLazySession("constructor")).toBeUndefined();
    expect(lookupLazySession("cwd")).toBeUndefined();

    await rememberLazySession("constructor", "/tmp/two");
    expect(lookupLazySession("__proto__")?.cwd).toBe("/tmp/one");
    expect(lookupLazySession("constructor")?.cwd).toBe("/tmp/two");
  });

  it("writes atomically — no .tmp leftovers at the store path", async () => {
    await rememberLazySession("acp_1", "/tmp/ws");
    await recordMaterializedSession("acp_1", "sess_1", "/tmp/ws");

    const paths = [...mockFiles.keys()];
    expect(paths).toEqual([STORE]);
    // The final content is complete, parseable JSON.
    expect(() => JSON.parse(mockFiles.get(STORE)!)).not.toThrow();
  });

  it("merges over the on-disk table, preserving a concurrent writer's record", async () => {
    // Process A's placeholder…
    await rememberLazySession("acp_a", "/tmp/ws");
    // …then process B replaces the file wholesale (its own snapshot). Process
    // A's next write must re-read and keep B's record, not clobber it.
    mockFiles.set(STORE, JSON.stringify({ acp_b: { cwd: "/tmp/other", createdAt: Date.now() } }));

    await rememberLazySession("acp_c", "/tmp/third");

    const table = JSON.parse(mockFiles.get(STORE)!) as Record<string, { cwd: string }>;
    expect(Object.keys(table).sort()).toEqual(["acp_b", "acp_c"]);
  });

  it("sweeps stale atomic-write tmp leftovers on the next persist", async () => {
    const stale = `${STORE}.tmp-999`;
    const fresh = `${STORE}.tmp-123`;
    mockFiles.set(stale, "{}");
    mockFiles.set(fresh, "{}");
    mockMtimes.set(stale, Date.now() - 2 * 60 * 60 * 1000); // 2h old — sweep
    mockMtimes.set(fresh, Date.now()); // a live writer's tmp — keep

    await rememberLazySession("acp_1", "/tmp/ws");

    expect(mockFiles.has(stale)).toBe(false);
    expect(mockFiles.has(fresh)).toBe(true);
  });
});
