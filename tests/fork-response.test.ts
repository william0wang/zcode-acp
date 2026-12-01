/**
 * V1 `session/fork` speaks the ACP draft's pure `ForkSessionResponse` shape,
 * while shared `fork()` stays lean for `forkV2()` and `/fork`.
 *
 * The V1 method name and `sessionCapabilities.fork` advertisement are the
 * draft's, so a V1 draft client (Martty's /fork, editors, Paseo) reads the new
 * session from `sessionId`. The bridge used to pass the backend's result
 * through, which names it `forkedSessionId`, and such a client answered
 * "session/fork returned no sessionId". These tests lock the pure V1 draft
 * response (without leaking ZCode backend fields), the lean shared `fork()`
 * core, scope inheritance, V1 holder attachment, and deferred slash-command
 * announcement.
 */

import type * as acp from "@agentclientprotocol/sdk/unstable";
import { describe, expect, it, vi } from "vitest";

import { fork, forkV1 } from "../src/handlers/extensions.js";
import { ZcodeAcpServer } from "../src/server.js";
import { ZCODE_CREDS_PATH } from "../src/utils.js";
import { connect, faces } from "./v2-helpers.js";

// Deterministic model catalog in the hermetic HOME so buildConfigOptions()
// always produces `model` and `thought` options without reading the host's
// live provider table.
const FAKE_CONFIG = {
  provider: {
    "builtin:bigmodel-coding-plan": {
      name: "GLM Coding Plan",
      kind: "anthropic",
      enabled: true,
      options: { baseURL: "https://example.test/api", apiKey: "plan-token" },
      models: {
        "GLM-5.3": { limit: { context: 1000000 }, reasoning: { variants: ["low", "high", "max"] } },
      },
    },
  },
};

vi.mock("../src/backend/resolve.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  builtinProviderEnv: () => ({}),
}));

delete process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE;

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    existsSync: (p: string) => {
      if (typeof p === "string" && p.includes("zcode-builtin.json")) return false;
      return actual.existsSync(p);
    },
    readFileSync: (...args: unknown[]) => {
      if (args[0] === ZCODE_CREDS_PATH) return JSON.stringify(FAKE_CONFIG);
      return (actual.readFileSync as (...a: unknown[]) => unknown)(...args);
    },
  };
});

const SOURCE_ACP = "sess_source_acp";
const SOURCE_ZCODE = "sess_source_zcode";
const FORK = "sess_fork";
const SNAPSHOT = {
  session: { sessionId: FORK, workspace: { workspacePath: "/tmp/fork-ws" } },
};

/** Fake backend: records every request; forks and reads per spec. */
class FakeBackend {
  isDead = false;
  calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  snapshot: unknown = SNAPSHOT;

  async request(
    id: number,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<{ id: number; result?: unknown; error?: unknown }> {
    this.calls.push({ method, params });
    if (method === "session/fork") {
      return {
        id,
        result: {
          forkedSessionId: FORK,
          parentSessionId: SOURCE_ZCODE,
          response: "",
          snapshot: this.snapshot,
        },
      };
    }
    if (method === "session/read") {
      return {
        id,
        result: { projection: { status: "idle" }, settings: { mode: { current: "yolo" } } },
      };
    }
    return { id, result: {} };
  }

  registerEventListener(): void {}
}

function makeServer(): { server: ZcodeAcpServer; backend: FakeBackend } {
  const server = new ZcodeAcpServer();
  server.registerSession(SOURCE_ACP, SOURCE_ZCODE);
  const backend = new FakeBackend();
  server.backend = backend as unknown as ZcodeAcpServer["backend"];
  server.markBackendLoaded(SOURCE_ACP);
  return { server, backend };
}

const SOURCE_MCP: acp.McpServer[] = [{ name: "source-mcp", command: "source-cmd" }];

describe("session/fork V1 response", () => {
  it("returns the pure ACP V1 shape without leaking ZCode backend fields", async () => {
    const { server } = makeServer();
    const result = await forkV1(server, { sessionId: SOURCE_ACP });
    expect(result.sessionId).toBe(FORK);
    expect(result).not.toHaveProperty("forkedSessionId");
    expect(result).not.toHaveProperty("parentSessionId");
    expect(result).not.toHaveProperty("snapshot");
    expect(result).not.toHaveProperty("response");
    // Later ACP calls address the fork by the returned id.
    expect(server.resolveSid(FORK)).toBe(FORK);
  });

  it("carries the modes and configOptions a resumed session gets", async () => {
    const { server } = makeServer();
    const result = await forkV1(server, { sessionId: SOURCE_ACP });
    expect(result.modes).toMatchObject({ currentModeId: "yolo" });
    const configOptions = result.configOptions ?? [];
    expect(configOptions.map((option) => option.id)).toEqual(
      expect.arrayContaining(["mode", "model"]),
    );
  });

  it("answers with sessionId and without modes when the mode cannot be read", async () => {
    const { server, backend } = makeServer();
    backend.request = async (id, method) => {
      if (method === "session/fork") {
        return {
          id,
          result: { forkedSessionId: FORK, response: "", snapshot: SNAPSHOT },
        };
      }
      throw new Error("read failed");
    };
    const result = await forkV1(server, { sessionId: SOURCE_ACP });
    expect(result.sessionId).toBe(FORK);
    expect(result).not.toHaveProperty("forkedSessionId");
    expect(result).not.toHaveProperty("modes");
    // The mode option needs the same read; the model and thought options do not.
    expect((result.configOptions ?? []).map((o) => o.id)).toEqual(["model", "thought"]);
  });

  it("rejects with -32603 when the backend names no fork", async () => {
    const { server, backend } = makeServer();
    backend.request = async (id) => ({ id, result: {} });
    await expect(forkV1(server, { sessionId: SOURCE_ACP })).rejects.toMatchObject({
      code: -32603,
      message: "fork returned no session",
    });
  });
});

describe("shared fork() core", () => {
  it("returns the backend result without issuing session/read", async () => {
    const { server, backend } = makeServer();
    const result = await fork(server, { sessionId: SOURCE_ACP });
    expect(result.forkedSessionId).toBe(FORK);
    expect(result).not.toHaveProperty("sessionId");
    expect(backend.calls.map((c) => c.method)).toEqual(["session/fork"]);
  });

  it("caches the fork snapshot's model list for the fork", async () => {
    const { server, backend } = makeServer();
    // The fork result carries no top-level settings: they live in its snapshot.
    backend.snapshot = {
      ...SNAPSHOT,
      settings: {
        model: {
          available: [
            {
              ref: { providerId: "builtin:bigmodel-coding-plan", modelId: "GLM-5.3" },
              reasoning: { defaultLevel: "high", levels: [{ value: "low" }, { value: "high" }] },
            },
          ],
        },
      },
    };
    await fork(server, { sessionId: SOURCE_ACP });
    expect(server.modelAvailability.get(FORK)).toMatchObject([
      { providerId: "builtin:bigmodel-coding-plan", modelId: "GLM-5.3", defaultLevel: "high" },
    ]);
  });
});

describe("session/fork request", () => {
  it("sends the backend its own params, whatever the draft's request carries", async () => {
    const { server, backend } = makeServer();
    await forkV1(server, {
      sessionId: SOURCE_ACP,
      cwd: "/tmp/elsewhere",
      mcpServers: [{ name: "fork-mcp", command: "fork-cmd" }],
    });
    expect(backend.calls.find((c) => c.method === "session/fork")?.params).toEqual({
      sessionId: SOURCE_ZCODE,
      target: { kind: "latestCheckpoint" },
    });
  });

  it("keeps the bridge's own target and checkpointId params", async () => {
    const { server, backend } = makeServer();
    await forkV1(server, {
      sessionId: SOURCE_ACP,
      checkpointId: "cp-1",
    });
    await forkV1(server, { sessionId: SOURCE_ACP, target: { kind: "turn", turnIndex: 3 } });
    const targets = backend.calls
      .filter((c) => c.method === "session/fork")
      .map((c) => c.params?.target);
    expect(targets).toEqual([
      { kind: "checkpoint", checkpointId: "cp-1" },
      { kind: "turn", turnIndex: 3 },
    ]);
  });
});

describe("session/fork scope", () => {
  it("gives the fork the source session's root; the draft's cwd is not applied", async () => {
    const { server } = makeServer();
    server.sessionCwds.set(SOURCE_ACP, "/tmp/source-ws");
    await forkV1(server, { sessionId: SOURCE_ACP, cwd: "/tmp/elsewhere" });
    expect(server.sessionCwds.get(FORK)).toBe("/tmp/source-ws");
  });

  it("falls back to the fork's own snapshot when the source has no root", async () => {
    const { server } = makeServer();
    await forkV1(server, { sessionId: SOURCE_ACP, cwd: "/tmp/elsewhere" });
    expect(server.sessionCwds.get(FORK)).toBe("/tmp/fork-ws");
  });

  it("remembers the draft's mcpServers for the fork, in the backend's wire shape", async () => {
    const { server } = makeServer();
    server.sessionMcpServers.set(SOURCE_ACP, SOURCE_MCP);
    // The SDK 1.x spelling (env as a string map, args absent) and the typed
    // V2 one both land as what session/create would take.
    await forkV1(server, {
      sessionId: SOURCE_ACP,
      mcpServers: [
        { name: "fork-mcp", command: "fork-cmd", env: { FORK: "1" } },
        { type: "stdio", name: "typed-mcp", command: "typed-cmd" },
      ],
    });
    expect(server.sessionMcpServers.get(FORK)).toEqual([
      { name: "fork-mcp", command: "fork-cmd", args: [], env: [{ name: "FORK", value: "1" }] },
      { name: "typed-mcp", command: "typed-cmd", args: [], env: [] },
    ]);
  });

  it("rejects an entry the backend has no field for, before forking", async () => {
    const { server, backend } = makeServer();
    await expect(
      forkV1(server, { sessionId: SOURCE_ACP, mcpServers: [{ bogus: true }] }),
    ).rejects.toMatchObject({ code: -32602 });
    expect(backend.calls).toEqual([]);
    expect(server.sessionMcpServers.has(FORK)).toBe(false);
  });

  it("keeps the source's MCP servers when the draft's list is empty or absent", async () => {
    for (const params of [{ mcpServers: [] }, {}]) {
      const { server } = makeServer();
      server.sessionMcpServers.set(SOURCE_ACP, SOURCE_MCP);
      await forkV1(server, { sessionId: SOURCE_ACP, ...params });
      expect(server.sessionMcpServers.get(FORK)).toBe(SOURCE_MCP);
    }
  });

  it("registers the fork as live in the current backend", async () => {
    const { server } = makeServer();
    await forkV1(server, { sessionId: SOURCE_ACP });
    expect(server.isBackendSessionLive(FORK)).toBe(true);
    expect(server.sessionAliases(FORK)).toContain(FORK);
  });
});

describe("session/fork V1 router", () => {
  it("answers in pure V1 shape, tracks holder, and announces available commands", async () => {
    const { server } = makeServer();
    server.sessionCwds.set(SOURCE_ACP, "/tmp/source-ws");
    const c = connect(faces(server));
    try {
      const init = await c.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
      expect(init.result).toMatchObject({ protocolVersion: 1 });

      const resp = await c.request("session/fork", {
        sessionId: SOURCE_ACP,
        cwd: "/tmp/elsewhere",
        mcpServers: [],
      });
      expect(resp.result).toMatchObject({
        sessionId: FORK,
        modes: { currentModeId: "yolo" },
      });
      expect(resp.result).not.toHaveProperty("forkedSessionId");
      expect(server.clients.holdersOf([FORK])).toHaveLength(1);
      await vi.waitFor(() => expect(c.updateKinds(FORK)).toContain("available_commands_update"));
    } finally {
      c.close();
    }
  });

  it("rejects malformed mcpServers on the V1 route with -32602 without calling backend", async () => {
    const { server, backend } = makeServer();
    const c = connect(faces(server));
    try {
      await c.request("initialize", { protocolVersion: 1, clientCapabilities: {} });

      const resp = await c.request("session/fork", {
        sessionId: SOURCE_ACP,
        cwd: "/tmp/elsewhere",
        mcpServers: [{ bogus: true }],
      });
      expect(resp.error).toMatchObject({ code: -32602 });
      expect(resp.error?.message).toContain("mcpServers.0");
      expect(backend.calls).toEqual([]);
    } finally {
      c.close();
    }
  });
});
