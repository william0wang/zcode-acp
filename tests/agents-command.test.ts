/**
 * `zcode-acp agents` (ADR-0040): the engine table with each engine's probe
 * verdict, and the editor configuration entries — the Universal Entry and one
 * per engine — printed for the user to paste.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  buildAgentsReport,
  distCliEntry,
  formatAgentsReport,
  launchEntry,
} from "../src/engines/agents-command.js";
import { clearEngineProbeCache } from "../src/engines/probe.js";
import type { LaunchFn, UpstreamHandle, UpstreamResult } from "../src/relay/upstream.js";

const CLI = "/opt/zcode-acp/dist/cli.js";

const CLAUDE = {
  kind: "custom:claude",
  label: "Claude Code",
  shortName: "claude",
  builtin: false,
  spawn: { command: "claude", args: [], env: {} },
};

/** An upstream that answers its handshake with a fixed result. */
function handle(handshake: UpstreamResult): UpstreamHandle {
  return {
    isDead: false,
    initialize: async () => handshake,
    call: async () => ({ ok: true, result: {} }),
    notify: () => undefined,
    reply: () => undefined,
    replyError: () => undefined,
    close: async () => undefined,
  };
}

/**
 * A launcher that answers per engine, every launch waiting on one gate — the
 * report can only finish once every probe was in flight together.
 */
function makeLaunch(): { launch: LaunchFn; launched: string[]; open: () => void } {
  const launched: string[] = [];
  let open!: () => void;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const handshakes: Record<string, UpstreamResult> = {
    antigravity: {
      ok: true,
      result: { protocolVersion: 1, agentInfo: { name: "agy", version: "1.5.21" } },
    },
    // pi not installed: the adapter's own truthful refusal.
    pi: {
      ok: false,
      error: {
        code: -32603,
        message: "pi is not on PATH — install it: npm i -g @earendil-works/pi-coding-agent",
      },
    },
    // dsh not installed: the transport's install hint.
    dsh: {
      ok: false,
      error: { code: -32603, message: "upstream agent is gone (dsh not found)" },
    },
    "custom:claude": { ok: false, error: { code: -32000, message: "Authentication required" } },
  };
  const launch: LaunchFn = async (profile) => {
    launched.push(profile.kind);
    await gate;
    return handle(handshakes[profile.kind] ?? { ok: true, result: {} });
  };
  return { launch, launched, open };
}

let scratch: string;

function writeConfig(value: unknown): void {
  mkdirSync(path.join(scratch, "zcode-acp"), { recursive: true });
  writeFileSync(path.join(scratch, "zcode-acp", "config.json"), JSON.stringify(value));
}

/** Build the report once every probeable engine is in flight (the ZCode engine has nothing to launch). */
async function reportWith(expectedLaunches: number) {
  const probes = makeLaunch();
  const pending = buildAgentsReport({ cliEntry: CLI, probe: { launch: probes.launch, env: {} } });
  try {
    await vi.waitFor(() => expect(probes.launched).toHaveLength(expectedLaunches));
  } finally {
    // A failed wait must not leave the gate shut: a stuck probe stays in the
    // probe module's in-flight map and would shadow the next test's.
    probes.open();
  }
  return pending;
}

beforeEach(() => {
  scratch = mkdtempSync(path.join(tmpdir(), "zacp-agents-"));
  vi.stubEnv("XDG_CONFIG_HOME", scratch);
  clearEngineProbeCache();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  clearEngineProbeCache();
  rmSync(scratch, { recursive: true, force: true });
});

describe("launchEntry", () => {
  it("runs the build's cli.js under the running interpreter, once per engine", () => {
    expect(launchEntry(CLI)).toEqual({
      name: "zcode-acp-server",
      command: process.execPath,
      args: [CLI, "server"],
    });
    expect(launchEntry(CLI, CLAUDE)).toEqual({
      name: "zcode-acp-server (Claude Code)",
      command: process.execPath,
      args: [CLI, "server", "--backend", "custom:claude"],
    });
  });

  it("points at the cli.js one level above its own module — dist/cli.js in a build", () => {
    const moduleDir = path.dirname(
      fileURLToPath(new URL("../src/engines/agents-command.ts", import.meta.url)),
    );
    expect(distCliEntry()).toBe(path.resolve(moduleDir, "..", "cli.js"));
    expect(path.basename(distCliEntry())).toBe("cli.js");
  });
});

describe("buildAgentsReport", () => {
  it("probes every engine once, together, and gives each an entry", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true); // the refused entry
    writeConfig({
      backends: {
        custom: [
          { id: "claude", label: "Claude Code", command: "claude" },
          { id: "Bad Id", command: "x" },
        ],
      },
    });
    const report = await reportWith(4);

    expect(report.engines.map((e) => [e.profile.kind, e.probe.probe.status])).toEqual([
      ["zcode", "ready"],
      ["antigravity", "ready"],
      ["pi", "error"],
      ["dsh", "error"],
      ["custom:claude", "warning"],
    ]);
    expect(report.engines.map((e) => e.entry.args)).toEqual([
      [CLI, "server"],
      [CLI, "server", "--backend", "antigravity"],
      [CLI, "server", "--backend", "pi"],
      [CLI, "server", "--backend", "dsh"],
      [CLI, "server", "--backend", "custom:claude"],
    ]);
    expect(report.universal).toEqual(launchEntry(CLI));
    expect(report.rejected).toEqual([
      { id: "Bad Id", reason: expect.stringContaining("id must match") },
    ]);
    expect(report.engines[2]!.probe.probe.message).toMatch(/^\[-32603\] pi is not on PATH/);
  });

  it("lists the four built-ins when nothing is configured", async () => {
    const report = await reportWith(3);
    expect(report.engines.map((e) => e.profile.shortName)).toEqual(["zcode", "agy", "pi", "dsh"]);
    expect(report.rejected).toEqual([]);
  });
});

describe("formatAgentsReport", () => {
  it("prints the table, the Universal Entry, one entry per engine and a ready-only Zed block", async () => {
    writeConfig({
      backends: { custom: [{ id: "claude", label: "Claude Code", command: "claude" }] },
    });
    const text = formatAgentsReport(await reportWith(4));
    const lines = text.split("\n");

    const row = (engine: string): string => lines.find((l) => l.startsWith(engine))!;
    expect(row("ZCode")).toMatch(/^ZCode\s+zcode\s+built-in\s+ready$/);
    expect(row("Antigravity")).toMatch(/^Antigravity\s+agy\s+built-in\s+ready \(1\.5\.21\)$/);
    expect(row("Pi")).toMatch(/^Pi\s+pi\s+built-in\s+error — \[-32603\] pi is not on PATH/);
    expect(row("DeepSeek Harness")).toMatch(
      /^DeepSeek Harness\s+dsh\s+built-in\s+error — \[-32603\] upstream agent is gone/,
    );
    expect(row("Claude Code")).toMatch(
      /^Claude Code\s+claude\s+config\s+warning — \[-32000\] Authentication required$/,
    );

    expect(text).toContain(`  ${JSON.stringify(launchEntry(CLI))}`);
    // The first three switches, then an ellipsis for the rest.
    expect(text).toContain("/engine:agy, /engine:pi, /engine:dsh, …");
    expect(text).toContain(`  Claude Code: ${JSON.stringify(launchEntry(CLI, CLAUDE))}`);

    // The paste-ready Zed block carries what works today and names the rest.
    const zed = lines.slice(lines.findIndex((l) => l.startsWith("Zed —")));
    const block = zed.slice(2, zed.indexOf("  ]"));
    expect(block).toHaveLength(3); // the universal entry, Antigravity, Claude Code
    expect(block.some((l) => l.includes('"--backend","pi"'))).toBe(false);
    expect(text).toContain("  Not included (not ready):");
    expect(text).toContain("    Pi — error — [-32603] pi is not on PATH");
    expect(text).toContain("    DeepSeek Harness — error — [-32603] upstream agent is gone");
  });

  it("names a refused config entry with its reason", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    writeConfig({ backends: { custom: [{ id: "Bad Id", command: "x" }] } });
    expect(formatAgentsReport(await reportWith(3))).toContain("  Bad Id: id must match");
  });
});
