/**
 * Engine probe (ADR-0040): one throwaway handshake against an engine's
 * upstream agent, mapped to a verdict a settings surface can show. No auth
 * is orchestrated — the agent's own -32000 wording surfaces as a warning.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  clearEngineProbeCache,
  ENGINE_HANDSHAKE_TIMEOUT_MS,
  probeEngine,
} from "../src/engines/probe.js";
import { DSH_KIND, loadEngineRegistry, type EngineProfile } from "../src/engines/registry.js";
import type { UpstreamHandle, UpstreamResult } from "../src/relay/upstream.js";

const ANTIGRAVITY: EngineProfile = {
  kind: "antigravity",
  label: "Antigravity",
  shortName: "agy",
  builtin: true,
  spawn: { command: "agy", args: ["acp"], env: {} },
};

const ZCODE: EngineProfile = {
  kind: "zcode",
  label: "ZCode",
  shortName: "zcode",
  builtin: true,
  spawn: null,
};

const OK_HANDSHAKE: UpstreamResult = {
  ok: true,
  result: {
    protocolVersion: 1,
    agentInfo: { name: "Antigravity", version: "9.9.9" },
    agentCapabilities: { sessionCapabilities: { list: {}, resume: {} } },
  },
};

/** A recording stand-in for a launched upstream agent. */
function fakeLaunch(initialize: () => Promise<UpstreamResult>) {
  const events: string[] = [];
  const upstream: UpstreamHandle = {
    isDead: false,
    initialize: () => {
      events.push("initialize");
      return initialize();
    },
    call: async () => ({ ok: true, result: {} }),
    notify: () => undefined,
    reply: () => undefined,
    replyError: () => undefined,
    close: async () => {
      events.push("close");
    },
  };
  const launch = vi.fn(async (): Promise<UpstreamHandle> => {
    events.push("launch");
    return upstream;
  });
  return { launch, events };
}

afterEach(() => {
  clearEngineProbeCache();
});

describe("probeEngine", () => {
  it("reports ready with the agent's version and Capability Contract, and reaps the agent", async () => {
    const { launch, events } = fakeLaunch(async () => OK_HANDSHAKE);
    const probe = await probeEngine(ANTIGRAVITY, { launch });
    expect(probe).toMatchObject({
      kind: "antigravity",
      label: "Antigravity",
      builtin: true,
      probe: { status: "ready", version: "9.9.9" },
    });
    expect(probe.capabilities).toMatchObject({
      agentInfo: { name: "Antigravity", version: "9.9.9" },
      session: { list: true, resume: true, fork: false },
    });
    expect(events).toEqual(["launch", "initialize", "close"]);
    expect(launch).toHaveBeenCalledWith(ANTIGRAVITY, { env: undefined });
  });

  it("surfaces an auth-required answer as a warning with the agent's own wording", async () => {
    const { launch, events } = fakeLaunch(async () => ({
      ok: false,
      error: { code: -32000, message: "Authentication required. Run `agy auth login`." },
    }));
    const probe = await probeEngine(ANTIGRAVITY, { launch });
    expect(probe.probe.status).toBe("warning");
    expect(probe.probe.message).toBe("[-32000] Authentication required. Run `agy auth login`.");
    expect(probe.capabilities).toBeNull();
    expect(events).toEqual(["launch", "initialize", "close"]);
  });

  it("reports any other handshake error as an error", async () => {
    const { launch } = fakeLaunch(async () => ({
      ok: false,
      error: { code: -32603, message: "boom" },
    }));
    expect((await probeEngine(ANTIGRAVITY, { launch })).probe).toMatchObject({
      status: "error",
      message: "[-32603] boom",
    });
  });

  it("names the timeout when the agent never answers", async () => {
    const { launch } = fakeLaunch(async () => ({
      ok: false,
      error: { code: -32000, message: "request timed out" },
      transportError: true,
    }));
    expect((await probeEngine(ANTIGRAVITY, { launch })).probe).toMatchObject({
      status: "error",
      message: `handshake timed out after ${ENGINE_HANDSHAKE_TIMEOUT_MS}ms`,
    });
  });

  it("reports an agent that cannot be spawned, without a handshake", async () => {
    const launch = vi.fn(async (): Promise<UpstreamHandle> => {
      throw new Error("spawn agy ENOENT");
    });
    const probe = await probeEngine(ANTIGRAVITY, { launch });
    expect(probe.probe).toEqual({
      status: "error",
      message: "spawn agy ENOENT",
      checkedAt: expect.any(Number),
    });
  });

  it("never throws when the handshake itself rejects", async () => {
    const { launch, events } = fakeLaunch(async () => {
      throw new Error("transport exploded");
    });
    const probe = await probeEngine(ANTIGRAVITY, { launch });
    expect(probe.probe.status).toBe("error");
    expect(events).toContain("close");
  });

  it("a built-in dsh that is not installed is an error naming the engine — the real registry and transport", async () => {
    // The real registry, its dsh launch line pointed at a path that cannot
    // exist: what a machine without dsh reads in the settings surface.
    const scratch = mkdtempSync(path.join(tmpdir(), "zacp-probe-dsh-"));
    try {
      mkdirSync(path.join(scratch, "zcode-acp"), { recursive: true });
      writeFileSync(
        path.join(scratch, "zcode-acp", "config.json"),
        JSON.stringify({ backends: { dsh: { command: "/nonexistent/dir/dsh" } } }),
      );
      const profile = loadEngineRegistry({ XDG_CONFIG_HOME: scratch }).get(DSH_KIND)!;
      const probe = await probeEngine(profile, { env: { PATH: process.env.PATH } });
      expect(probe).toMatchObject({ kind: "dsh", label: "DeepSeek Harness", builtin: true });
      expect(probe.probe.status).toBe("error");
      expect(probe.probe.message).toMatch(
        /upstream agent is gone \(spawn failed: \/nonexistent\/dir\/dsh not found — install the DeepSeek Harness agent/,
      );
      expect(probe.capabilities).toBeNull();
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("caches per launch line until forced or cleared", async () => {
    const { launch } = fakeLaunch(async () => OK_HANDSHAKE);
    await probeEngine(ANTIGRAVITY, { launch });
    await probeEngine(ANTIGRAVITY, { launch });
    expect(launch).toHaveBeenCalledTimes(1);
    await probeEngine(ANTIGRAVITY, { launch, force: true });
    expect(launch).toHaveBeenCalledTimes(2);
    clearEngineProbeCache();
    await probeEngine(ANTIGRAVITY, { launch });
    expect(launch).toHaveBeenCalledTimes(3);
  });

  it("caches each launch line separately (a config edit is a new key)", async () => {
    const { launch } = fakeLaunch(async () => OK_HANDSHAKE);
    await probeEngine(ANTIGRAVITY, { launch });
    await probeEngine(
      { ...ANTIGRAVITY, spawn: { command: "/opt/agy", args: ["acp"], env: {} } },
      { launch },
    );
    expect(launch).toHaveBeenCalledTimes(2);
  });

  it("answers for the ZCode engine without launching anything", async () => {
    const { launch } = fakeLaunch(async () => OK_HANDSHAKE);
    const probe = await probeEngine(ZCODE, { launch });
    expect(probe.probe.status).toBe("ready");
    expect(probe.probe.message).toMatch(/built-in ZCode engine/);
    expect(probe.capabilities).toBeNull();
    expect(launch).not.toHaveBeenCalled();
  });

  it("runs one probe per launch line at a time — a second reader joins the first", async () => {
    let release!: (result: UpstreamResult) => void;
    const gate = new Promise<UpstreamResult>((resolve) => {
      release = resolve;
    });
    const { launch } = fakeLaunch(() => gate);
    const first = probeEngine(ANTIGRAVITY, { launch });
    const second = probeEngine(ANTIGRAVITY, { launch });
    // Two settings reads racing before the handshake answered: one agent.
    expect(launch).toHaveBeenCalledTimes(1);
    release(OK_HANDSHAKE);
    expect(await second).toBe(await first);
    expect((await first).probe.status).toBe("ready");
  });

  it("a forced probe never joins one that started before the ask", async () => {
    let release!: (result: UpstreamResult) => void;
    const gate = new Promise<UpstreamResult>((resolve) => {
      release = resolve;
    });
    const slow = fakeLaunch(() => gate);
    const quick = fakeLaunch(async () => OK_HANDSHAKE);
    const stale = probeEngine(ANTIGRAVITY, { launch: slow.launch });
    const fresh = await probeEngine(ANTIGRAVITY, { launch: quick.launch, force: true });
    expect(quick.launch).toHaveBeenCalledTimes(1);
    expect(fresh.probe.version).toBe("9.9.9");
    release(OK_HANDSHAKE);
    await stale;
  });

  it("a probe started before a refresh never lands its verdict over the fresh one", async () => {
    let release!: (result: UpstreamResult) => void;
    const gate = new Promise<UpstreamResult>((resolve) => {
      release = resolve;
    });
    const slow = fakeLaunch(() => gate);
    const quick = fakeLaunch(async () => OK_HANDSHAKE);
    const stale = probeEngine(ANTIGRAVITY, { launch: slow.launch });
    clearEngineProbeCache();
    await probeEngine(ANTIGRAVITY, { launch: quick.launch, force: true });

    // The older probe finishes LAST, with the verdict the user refreshed
    // away from (they signed in between the two): it answers its own caller
    // and then stays out of the cache.
    release({ ok: false, error: { code: -32000, message: "Authentication required" } });
    expect((await stale).probe.status).toBe("warning");
    expect((await probeEngine(ANTIGRAVITY, { launch: slow.launch })).probe.status).toBe("ready");
    expect(slow.launch).toHaveBeenCalledTimes(1);
  });

  it("a forced refresh of several engines in parallel caches every one of them", async () => {
    // The refresh endpoint fires one forced probe per engine in the same
    // tick: one engine's "look again" must not invalidate another's verdict.
    const agy = fakeLaunch(async () => OK_HANDSHAKE);
    const claudeCode = fakeLaunch(async () => OK_HANDSHAKE);
    const claude: EngineProfile = {
      kind: "custom:claude",
      label: "Claude Code",
      shortName: "claude",
      builtin: false,
      spawn: { command: "claude-code-acp", args: [], env: {} },
    };
    clearEngineProbeCache();
    await Promise.all([
      probeEngine(ANTIGRAVITY, { launch: agy.launch, force: true }),
      probeEngine(claude, { launch: claudeCode.launch, force: true }),
    ]);

    // The next plain read answers from the cache: no agent is spawned again.
    await probeEngine(ANTIGRAVITY, { launch: agy.launch });
    await probeEngine(claude, { launch: claudeCode.launch });
    expect(agy.launch).toHaveBeenCalledTimes(1);
    expect(claudeCode.launch).toHaveBeenCalledTimes(1);
  });
});
