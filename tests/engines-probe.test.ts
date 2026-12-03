/**
 * Engine probe (ADR-0040): one throwaway handshake against an engine's
 * upstream agent, mapped to a verdict a settings surface can show. No auth
 * is orchestrated — the agent's own -32000 wording surfaces as a warning.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  clearEngineProbeCache,
  ENGINE_HANDSHAKE_TIMEOUT_MS,
  probeEngine,
} from "../src/engines/probe.js";
import type { EngineProfile } from "../src/engines/registry.js";
import type { UpstreamHandle, UpstreamResult } from "../src/relay/upstream.js";

const ANTIGRAVITY: EngineProfile = {
  kind: "antigravity",
  label: "Antigravity",
  builtin: true,
  spawn: { command: "agy", args: ["acp"], env: {} },
};

const ZCODE: EngineProfile = {
  kind: "zcode",
  label: "ZCode",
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
  it("reports ok with the agent's version and Capability Contract, and reaps the agent", async () => {
    const { launch, events } = fakeLaunch(async () => OK_HANDSHAKE);
    const probe = await probeEngine(ANTIGRAVITY, { launch });
    expect(probe).toMatchObject({
      kind: "antigravity",
      label: "Antigravity",
      builtin: true,
      probe: { status: "ok", version: "9.9.9" },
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
    expect(probe.probe.status).toBe("ok");
    expect(probe.probe.message).toMatch(/built-in ZCode engine/);
    expect(probe.capabilities).toBeNull();
    expect(launch).not.toHaveBeenCalled();
  });
});
