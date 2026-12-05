/**
 * The relay entry's engine resolution (ADR-0040): what `--backend <kind>` /
 * `ZCODE_ACP_BACKEND` must name for a relay bridge to start.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { relayProfileFor, runRelay } from "../src/relay/run.js";

let scratch: string;

beforeEach(() => {
  scratch = mkdtempSync(path.join(tmpdir(), "zacp-relayrun-"));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(scratch, { recursive: true, force: true });
});

describe("relayProfileFor", () => {
  it("resolves a built-in engine to its launch line", () => {
    vi.stubEnv("XDG_CONFIG_HOME", scratch);
    expect(relayProfileFor("antigravity")).toEqual({
      kind: "antigravity",
      label: "Antigravity",
      shortName: "agy",
      builtin: true,
      spawn: { command: "agy", args: ["acp"], env: {} },
    });
  });

  it("resolves the built-in pi engine to the Engine Adapter under this interpreter", () => {
    vi.stubEnv("XDG_CONFIG_HOME", scratch);
    const pi = relayProfileFor("pi");
    expect(pi).toMatchObject({ kind: "pi", label: "Pi", shortName: "pi", builtin: true });
    expect(pi.spawn?.command).toBe(process.execPath);
    expect(pi.spawn?.args).toHaveLength(1);
    expect(pi.spawn?.args[0]).toMatch(/engines[/\\]pi[/\\]adapter-main\.js$/);
  });

  it("resolves a custom engine from the live config", () => {
    mkdirSync(path.join(scratch, "zcode-acp"), { recursive: true });
    writeFileSync(
      path.join(scratch, "zcode-acp", "config.json"),
      JSON.stringify({
        backends: { custom: [{ id: "mock", command: "/opt/mock", args: ["acp"] }] },
      }),
    );
    vi.stubEnv("XDG_CONFIG_HOME", scratch);
    expect(relayProfileFor("custom:mock").spawn).toEqual({
      command: "/opt/mock",
      args: ["acp"],
      env: {},
    });
  });

  it("throws for an unknown kind, naming the ones that exist", () => {
    vi.stubEnv("XDG_CONFIG_HOME", scratch);
    // A bare id is not a custom kind; a rejected config entry never registered.
    expect(() => relayProfileFor("claude")).toThrow(
      /unknown backend "claude" — known: zcode, antigravity, pi/,
    );
    expect(() => relayProfileFor("custom:claude")).toThrow(/unknown backend "custom:claude"/);
  });

  it("an unknown kind on the entry is a usage error: one line, exit 1, no stack", async () => {
    vi.stubEnv("XDG_CONFIG_HOME", scratch);
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await expect(runRelay("claude", "serve")).rejects.toThrow(/unknown backend "claude"/);
    expect(exit).toHaveBeenCalledWith(1);
    expect(stderr).toHaveBeenCalledTimes(1);
    expect(String(stderr.mock.calls[0]![0])).toMatch(/^zcode-acp: unknown backend "claude"/);
  });
});
