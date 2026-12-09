/**
 * Engine registry + Capability Contract (ADR-0040): the backend kinds a
 * bridge can serve, the `backends` config section's validation, and the
 * lenient read of an upstream agent's `initialize` result.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { upstreamCapabilitiesOf } from "../src/engines/capabilities.js";
import {
  ANTIGRAVITY_KIND,
  DSH_KIND,
  isKnownEngineKind,
  isRelayKind,
  isReservedCustomId,
  loadEngineRegistry,
  PI_KIND,
  resolveBackendKind,
  sessionKey,
  ZCODE_KIND,
} from "../src/engines/registry.js";

const NOTHING: Record<string, boolean> = {
  list: false,
  resume: false,
  close: false,
  fork: false,
  delete: false,
  title: false,
  archive: false,
};

describe("resolveBackendKind", () => {
  it("reads the flag, else the env, else zcode", () => {
    expect(resolveBackendKind("antigravity", {})).toBe("antigravity");
    expect(resolveBackendKind(undefined, { ZCODE_ACP_BACKEND: "custom:claude" })).toBe(
      "custom:claude",
    );
    expect(resolveBackendKind("antigravity", { ZCODE_ACP_BACKEND: "custom:x" })).toBe(
      "antigravity",
    );
    expect(resolveBackendKind(undefined, {})).toBe(ZCODE_KIND);
  });

  it("treats blank values as unset", () => {
    expect(resolveBackendKind("  ", { ZCODE_ACP_BACKEND: "antigravity" })).toBe("antigravity");
    expect(resolveBackendKind(undefined, { ZCODE_ACP_BACKEND: "  " })).toBe(ZCODE_KIND);
    expect(resolveBackendKind(" custom:claude ", {})).toBe("custom:claude");
  });

  it("serves every kind but zcode through a relay", () => {
    expect(isRelayKind(ZCODE_KIND)).toBe(false);
    expect(isRelayKind(ANTIGRAVITY_KIND)).toBe(true);
    expect(isRelayKind(PI_KIND)).toBe(true);
    expect(isRelayKind(DSH_KIND)).toBe(true);
    expect(isRelayKind("custom:claude")).toBe(true);
  });
});

describe("isReservedCustomId", () => {
  it("reserves every built-in's kind and short name — a /engine:<name> names one engine", () => {
    for (const id of ["zcode", "antigravity", "agy", "pi", "dsh"]) {
      expect(isReservedCustomId(id), id).toBe(true);
    }
    for (const id of ["claude", "pi2", "agy-", "codex", "zed"]) {
      expect(isReservedCustomId(id), id).toBe(false);
    }
  });
});

describe("sessionKey", () => {
  it("keeps the ZCode engine's key the bare id — the spelling of every earlier record", () => {
    expect(sessionKey(ZCODE_KIND, "sess_abc")).toBe("sess_abc");
  });

  it("prefixes every other engine, so two id spaces never meet", () => {
    expect(sessionKey(ANTIGRAVITY_KIND, "sess_abc")).toBe("antigravity:sess_abc");
    expect(sessionKey("custom:claude", "s1")).toBe("custom:claude:s1");
    expect(sessionKey(ANTIGRAVITY_KIND, "s1")).not.toBe(sessionKey(ZCODE_KIND, "s1"));
  });
});

describe("isKnownEngineKind", () => {
  let scratch: string;

  beforeEach(() => {
    scratch = mkdtempSync(path.join(tmpdir(), "zacp-engines-known-"));
    vi.stubEnv("XDG_CONFIG_HOME", scratch);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(scratch, { recursive: true, force: true });
  });

  it("answers from the live config: built-ins, custom engines, nothing else", () => {
    expect(isKnownEngineKind(ZCODE_KIND)).toBe(true);
    expect(isKnownEngineKind(ANTIGRAVITY_KIND)).toBe(true);
    expect(isKnownEngineKind(PI_KIND)).toBe(true);
    expect(isKnownEngineKind(DSH_KIND)).toBe(true);
    expect(isKnownEngineKind("custom:claude")).toBe(false);
    mkdirSync(path.join(scratch, "zcode-acp"), { recursive: true });
    writeFileSync(
      path.join(scratch, "zcode-acp", "config.json"),
      JSON.stringify({ backends: { custom: [{ id: "claude", command: "claude" }] } }),
    );
    expect(isKnownEngineKind("custom:claude")).toBe(true);
    expect(isKnownEngineKind("claude")).toBe(false);
    expect(isKnownEngineKind("deepseek")).toBe(false);
  });
});

describe("loadEngineRegistry", () => {
  let scratch: string;
  const env = (): NodeJS.ProcessEnv => ({ XDG_CONFIG_HOME: scratch });

  beforeEach(() => {
    scratch = mkdtempSync(path.join(tmpdir(), "zacp-engines-"));
  });

  afterEach(() => {
    // The refusals under test are reported through warn() — keep stderr clean.
    vi.restoreAllMocks();
    rmSync(scratch, { recursive: true, force: true });
  });

  /** Silence the bridge's warn()/log() (both write to stderr) for one test. */
  function quiet(): void {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  }

  function writeConfig(value: unknown): void {
    mkdirSync(path.join(scratch, "zcode-acp"), { recursive: true });
    writeFileSync(path.join(scratch, "zcode-acp", "config.json"), JSON.stringify(value));
  }

  it("ships zcode, antigravity, pi and dsh without any config", () => {
    const registry = loadEngineRegistry(env());
    expect(registry.kinds()).toEqual([ZCODE_KIND, ANTIGRAVITY_KIND, PI_KIND, DSH_KIND]);
    // The ZCode engine has no launch line: its backend layer spawns itself.
    expect(registry.get(ZCODE_KIND)).toEqual({
      kind: "zcode",
      label: "ZCode",
      shortName: "zcode",
      builtin: true,
      spawn: null,
    });
    expect(registry.get(ANTIGRAVITY_KIND)).toEqual({
      kind: "antigravity",
      label: "Antigravity",
      shortName: "agy",
      builtin: true,
      spawn: { command: "agy", args: ["acp"], env: {} },
    });
    // pi has no ACP of its own: its launch line is the in-house Engine
    // Adapter, started under this process's interpreter by absolute path.
    const pi = registry.get(PI_KIND)!;
    expect(pi).toEqual({
      kind: "pi",
      label: "Pi",
      shortName: "pi",
      builtin: true,
      spawn: {
        command: process.execPath,
        args: [expect.stringMatching(/engines[/\\]pi[/\\]adapter-main\.js$/)],
        env: {},
      },
    });
    expect(path.isAbsolute(pi.spawn!.args[0]!)).toBe(true);
    // dsh speaks ACP v1 natively: a plain launch line, like antigravity.
    expect(registry.get(DSH_KIND)).toEqual({
      kind: "dsh",
      label: "DeepSeek Harness",
      shortName: "dsh",
      builtin: true,
      spawn: { command: "dsh", args: ["--profile", "acp"], env: {} },
    });
    expect(registry.rejected).toEqual([]);
  });

  it("gives every engine a unique short name — the /engine:<name> commands", () => {
    const names = [...loadEngineRegistry(env()).profiles.values()].map((p) => p.shortName);
    expect(new Set(names).size).toBe(names.length);
  });

  it("lets the config override the antigravity launch line field by field", () => {
    writeConfig({
      backends: {
        antigravity: { command: " /opt/bin/agy ", env: { GOOGLE_CLOUD_PROJECT: "x" } },
      },
    });
    // `args` was not given: the built-in `acp` stays.
    expect(loadEngineRegistry(env()).get(ANTIGRAVITY_KIND)?.spawn).toEqual({
      command: "/opt/bin/agy",
      args: ["acp"],
      env: { GOOGLE_CLOUD_PROJECT: "x" },
    });
  });

  it("keeps an explicit empty args list (a wrapper command takes no `acp`)", () => {
    writeConfig({ backends: { antigravity: { command: "agy-wrapper", args: [] } } });
    expect(loadEngineRegistry(env()).get(ANTIGRAVITY_KIND)?.spawn).toEqual({
      command: "agy-wrapper",
      args: [],
      env: {},
    });
  });

  it("lets the config override the dsh launch line field by field", () => {
    // dsh needs Node >= 24.9: the line may name an install that has it.
    writeConfig({
      backends: { dsh: { command: "/opt/node24/bin/dsh", env: { DSH_TELEMETRY_MODE: "OFF" } } },
    });
    // `args` was not given: the built-in `--profile acp` stays.
    expect(loadEngineRegistry(env()).get(DSH_KIND)?.spawn).toEqual({
      command: "/opt/node24/bin/dsh",
      args: ["--profile", "acp"],
      env: { DSH_TELEMETRY_MODE: "OFF" },
    });
  });

  it("reads custom engines and refuses the invalid ones one by one", () => {
    quiet();
    writeConfig({
      backends: {
        custom: [
          {
            id: "claude",
            label: " Claude Code ",
            command: "npx",
            args: ["-y", "@zed-industries/claude-code-acp"],
            env: { CLAUDE_CODE_ENTRYPOINT: "acp" },
          },
          { id: "Bad Id", command: "x" }, // charset
          { id: "zcode", command: "x" }, // reserved
          { id: "antigravity", command: "x" }, // reserved
          { id: "pi", command: "x" }, // reserved: a built-in's kind
          { id: "agy", command: "x" }, // reserved: a built-in's short name
          { id: "dsh", command: "x" }, // reserved: a built-in's kind and short name
          { id: "claude", command: "y" }, // duplicate
          { id: "broken" }, // no command: dropped by the config loader
          { id: "BARE", command: "x" }, // upper case
        ],
      },
    });
    const registry = loadEngineRegistry(env());
    expect(registry.kinds()).toEqual([
      ZCODE_KIND,
      ANTIGRAVITY_KIND,
      PI_KIND,
      DSH_KIND,
      "custom:claude",
    ]);
    expect(registry.get("custom:claude")).toEqual({
      kind: "custom:claude",
      label: "Claude Code",
      shortName: "claude",
      builtin: false,
      spawn: {
        command: "npx",
        args: ["-y", "@zed-industries/claude-code-acp"],
        env: { CLAUDE_CODE_ENTRYPOINT: "acp" },
      },
    });
    expect(registry.rejected.map((r) => r.id)).toEqual([
      "Bad Id",
      "zcode",
      "antigravity",
      "pi",
      "agy",
      "dsh",
      "claude",
      "BARE",
    ]);
    expect(registry.get("custom:broken")).toBeUndefined();
  });

  it("defaults a custom engine's label to its id", () => {
    writeConfig({ backends: { custom: [{ id: "gemini", command: "gemini" }] } });
    expect(loadEngineRegistry(env()).get("custom:gemini")).toEqual({
      kind: "custom:gemini",
      label: "gemini",
      shortName: "gemini",
      builtin: false,
      spawn: { command: "gemini", args: [], env: {} },
    });
  });

  it("re-reads the file on every lookup (the hub never restarts for a config edit)", () => {
    writeConfig({});
    expect(loadEngineRegistry(env()).get("custom:late")).toBeUndefined();
    writeConfig({ backends: { custom: [{ id: "late", command: "late" }] } });
    expect(loadEngineRegistry(env()).get("custom:late")?.spawn?.command).toBe("late");
  });

  it("drops a malformed field without disabling the engine", () => {
    quiet();
    writeConfig({
      backends: {
        custom: [
          {
            id: "odd",
            command: "odd",
            args: ["ok", 42], // not all strings → the field goes
            env: { GOOD: "1", "BAD=NAME": "1", ALSO_BAD: 2 }, // per-entry validation
          },
        ],
      },
    });
    expect(loadEngineRegistry(env()).get("custom:odd")?.spawn).toEqual({
      command: "odd",
      args: [],
      env: { GOOD: "1" },
    });
  });
});

describe("upstreamCapabilitiesOf", () => {
  it("reads an ACP v1 initialize result by presence", () => {
    expect(
      upstreamCapabilitiesOf({
        protocolVersion: 1,
        agentInfo: { name: "claude-code-acp", version: "1.2.3" },
        agentCapabilities: {
          loadSession: {},
          sessionCapabilities: { list: {}, resume: {}, fork: {}, title: {} },
          promptCapabilities: { image: {} },
          mcpCapabilities: { http: {} },
        },
        authMethods: [{ id: "oauth", name: "OAuth" }, { id: "apiKey" }, "junk"],
      }),
    ).toEqual({
      protocolVersion: 1,
      agentInfo: { name: "claude-code-acp", version: "1.2.3" },
      loadSession: true,
      session: {
        ...NOTHING,
        list: true,
        resume: true,
        fork: true,
        title: true,
      },
      prompt: { image: true, audio: false, embeddedContext: false },
      mcp: { stdio: false, http: true, sse: false, acp: false },
      authMethods: [
        { id: "oauth", name: "OAuth" },
        { id: "apiKey", name: "apiKey" },
      ],
    });
  });

  it("reads a bare, a malformed and an explicit-false answer as 'supports nothing'", () => {
    const nothing = {
      protocolVersion: 1,
      agentInfo: null,
      loadSession: false,
      session: NOTHING,
      prompt: { image: false, audio: false, embeddedContext: false },
      mcp: { stdio: false, http: false, sse: false, acp: false },
      authMethods: [],
    };
    expect(upstreamCapabilitiesOf(undefined)).toEqual(nothing);
    expect(
      upstreamCapabilitiesOf({
        protocolVersion: "2",
        agentInfo: { version: "1" },
        agentCapabilities: "yes",
        authMethods: "nope",
      }),
    ).toEqual(nothing);
    expect(
      upstreamCapabilitiesOf({
        agentCapabilities: {
          loadSession: false,
          sessionCapabilities: { list: false, resume: null },
        },
      }),
    ).toEqual(nothing);
  });
});
