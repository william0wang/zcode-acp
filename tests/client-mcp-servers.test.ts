/**
 * Client-declared `mcpServers` on both faces → the backend's wire shape
 * (src/config/client-mcp-servers.ts).
 *
 * The backend's `session/create` takes one shape only (strict zod, 4.0.0): a
 * stdio entry is `{name, command, args, env}` with `env` a REQUIRED
 * `[{name, value}]` array and no `type`, an http one `{name, type, url,
 * headers}`, neither with `_meta`. The V1 face must keep taking the SDK 1.x
 * spelling (`env` / `headers` as string maps), which the SDK 2.12.0 schema
 * dropped; the V2 face takes the SDK's typed spelling and must not forward it
 * as is (T3 Code's `{type: "stdio", …}` failed every session's create —
 * issue #457).
 *
 * Harness: the real protocol router over an in-memory transport
 * (tests/v2-helpers.ts) on a recording fake backend whose `session/create`
 * is strict like the real one — it answers -32602 in the backend's own
 * wording for any entry that is not wire-shaped, so a create that succeeds
 * here is one the real backend takes (the matrix was measured live, 4.0.0).
 */

import { describe, expect, it, vi } from "vitest";

import type { ZcodeBackend } from "../src/backend/client.js";
import type { ZcodeMessage } from "../src/backend/types.js";
import { toWireMcpServers } from "../src/config/client-mcp-servers.js";
import { ensureRealSession } from "../src/handlers/session.js";
import { ZcodeAcpServer } from "../src/server.js";
import { connect, connectV2, faces, type TestClient } from "./v2-helpers.js";

// session/new probes the initial model catalog by launching the real CLI,
// which syncs the official plugins under HOME — never inside a test
// (same mock as session-lazy.test.ts).
vi.mock("../src/config/initial-model-catalog.js", () => ({
  probeInitialModelCatalog: async () => null,
}));
vi.mock("../src/tasks-index.js", () => ({
  upsertSessionTask: async () => true,
  updateSessionTitle: async () => true,
}));
vi.mock("../src/lazy-sessions.js", () => ({
  rememberLazySession: () => {},
  recordMaterializedSession: () => {},
  recordAdvertisedModel: () => {},
  recordModelChoice: () => {},
  lookupLazySession: () => undefined,
  lookupModelChoiceByZcodeSid: () => undefined,
}));

const HOME = process.env.HOME!;
const SESSION = "sess_v2";
const ZSID = "zs_v2";

/** The SDK 1.x spelling: string maps, optional fields, no `type` on stdio. */
const CLASSIC_STDIO = { name: "notes", command: "npx", args: ["-y", "notes"], env: { TOKEN: "t" } };
const CLASSIC_HTTP = {
  name: "remote",
  type: "http",
  url: "https://mcp.example.com/x",
  headers: { Authorization: "Bearer a" },
};
/** The same two servers in the backend's wire shape. */
const WIRE_STDIO = {
  name: "notes",
  command: "npx",
  args: ["-y", "notes"],
  env: [{ name: "TOKEN", value: "t" }],
};
const WIRE_HTTP = {
  name: "remote",
  type: "http",
  url: "https://mcp.example.com/x",
  headers: [{ name: "Authorization", value: "Bearer a" }],
};
/** What T3 Code sends on the V2 face (issue #457): the SDK 2.12.0 spelling. */
const T3_STDIO = {
  type: "stdio",
  name: "t3-code",
  command: "node",
  args: ["apps/server/dist/index.js"],
  env: [{ name: "T3", value: "1" }],
  _meta: { t3: true },
};

const isPairs = (value: unknown): boolean =>
  Array.isArray(value) &&
  value.every(
    (pair) =>
      !!pair &&
      typeof pair === "object" &&
      typeof (pair as { name?: unknown }).name === "string" &&
      typeof (pair as { value?: unknown }).value === "string",
  );

/**
 * The backend's verdict on one entry of `mcpServers`, in its own wording;
 * null when the entry is wire-shaped.
 */
function backendVerdict(entry: unknown, index: number): string | null {
  const at = `Invalid params — mcpServers.${index}`;
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return `${at}: Invalid input`;
  const e = entry as Record<string, unknown>;
  const keys = Object.keys(e);
  const stdio = ["name", "command", "args", "env"];
  const http = ["name", "type", "url", "headers"];
  const extra = keys.find((key) => !stdio.includes(key) && !http.includes(key));
  if (extra) return `${at}: Unrecognized key: "${extra}"`;
  if (keys.length === stdio.length && stdio.every((key) => key in e)) {
    return typeof e.command === "string" && Array.isArray(e.args) && isPairs(e.env)
      ? null
      : `${at}: Invalid input`;
  }
  if (keys.length === http.length && http.every((key) => key in e)) {
    return (e.type === "http" || e.type === "sse") &&
      typeof e.url === "string" &&
      isPairs(e.headers)
      ? null
      : `${at}: Invalid input`;
  }
  return `${at}: Invalid input`;
}

type Call = { method: string; params: Record<string, unknown> };

/** Recording fake backend, strict about `mcpServers` like the real one. */
function makeServer(): { server: ZcodeAcpServer; calls: Call[] } {
  const calls: Call[] = [];
  let created = 0;
  const backend = {
    isDead: false,
    request: async (id: number, method: string, params: unknown) => {
      const p = (params ?? {}) as Record<string, unknown>;
      calls.push({ method, params: p });
      if (method === "session/create" && Array.isArray(p.mcpServers)) {
        const bad = p.mcpServers.map(backendVerdict).find((verdict) => verdict !== null);
        if (bad) return { id, error: { code: -32602, message: bad } };
      }
      switch (method) {
        case "session/create":
          created += 1;
          return { id, result: { session: { sessionId: `sess_created_${created}`, title: "" } } };
        case "session/read":
          return { id, result: { projection: { status: "idle" }, settings: {} } };
        case "session/messages":
          return { id, result: { messages: [] satisfies ZcodeMessage[] } };
        default:
          return { id, result: {} };
      }
    },
    registerEventListener: () => {},
    unregisterEventListener: () => {},
  } as unknown as ZcodeBackend;
  const server = new ZcodeAcpServer();
  server.backend = backend;
  return { server, calls };
}

const creates = (calls: Call[]): Call[] => calls.filter((c) => c.method === "session/create");

/** A V1 connection over the router, handshaken. */
async function connectV1(server: ZcodeAcpServer): Promise<TestClient> {
  const client = connect(faces(server));
  const response = await client.request("initialize", {
    protocolVersion: 1,
    clientInfo: { name: "probe-v1", version: "0" },
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
  });
  expect(response.error).toBeUndefined();
  return client;
}

const errorText = (response: { error?: { code?: number; message?: string } }): string =>
  response.error ? `${response.error.code} ${response.error.message}` : "(no error)";

describe("toWireMcpServers", () => {
  it("reads no list as none, and an empty list as empty", () => {
    expect(toWireMcpServers(undefined)).toBeUndefined();
    expect(toWireMcpServers(null)).toBeUndefined();
    expect(toWireMcpServers([])).toEqual([]);
  });

  it("takes the SDK 1.x spelling: string maps, optional fields, no type on stdio", () => {
    expect(toWireMcpServers([CLASSIC_STDIO, CLASSIC_HTTP])).toEqual([WIRE_STDIO, WIRE_HTTP]);
    expect(toWireMcpServers([{ name: "bare", command: "run" }])).toEqual([
      { name: "bare", command: "run", args: [], env: [] },
    ]);
    expect(toWireMcpServers([{ name: "s", type: "sse", url: "https://s.example.com" }])).toEqual([
      { name: "s", type: "sse", url: "https://s.example.com", headers: [] },
    ]);
  });

  it("takes the SDK 2.12.0 spelling and drops what the backend has no field for", () => {
    // T3 Code's V2 entry: the `type` and the `_meta` are the schema's, not the wire's.
    expect(toWireMcpServers([T3_STDIO])).toEqual([
      {
        name: "t3-code",
        command: "node",
        args: ["apps/server/dist/index.js"],
        env: [{ name: "T3", value: "1" }],
      },
    ]);
    expect(
      toWireMcpServers([
        {
          type: "http",
          name: "h",
          url: "https://h.example.com",
          headers: [{ name: "a", value: "b", _meta: { x: 1 } }],
          _meta: { h: true },
        },
      ]),
    ).toEqual([
      {
        name: "h",
        type: "http",
        url: "https://h.example.com",
        headers: [{ name: "a", value: "b" }],
      },
    ]);
  });

  it("is idempotent on the wire shape", () => {
    expect(toWireMcpServers([WIRE_STDIO, WIRE_HTTP])).toEqual([WIRE_STDIO, WIRE_HTTP]);
  });

  it("refuses a transport the backend has no field for, naming the index", () => {
    expect(() => toWireMcpServers([WIRE_STDIO, { type: "_custom", name: "custom-mcp" }])).toThrow(
      expect.objectContaining({
        code: -32602,
        message: 'mcpServers.1: Unsupported MCP transport: "_custom"',
      }),
    );
  });

  it("refuses a malformed entry in the backend's own wording", () => {
    const cases: Array<[unknown, string]> = [
      ["x", "mcpServers: Invalid input"],
      [[{ name: "s", command: "run", bogus: 1 }], 'mcpServers.0: Unrecognized key: "bogus"'],
      [["run"], "mcpServers.0: Invalid input"],
      [[{ name: "s" }], "mcpServers.0.command: Invalid input"],
      [[{ name: "s", command: "run", args: ["ok", 5] }], "mcpServers.0.args: Invalid input"],
      [[{ name: "s", command: "run", env: "PATH=/bin" }], "mcpServers.0.env: Invalid input"],
      [
        [WIRE_HTTP, { name: "s", command: "run", env: [{ name: "A", value: 7 }] }],
        "mcpServers.1.env.value: Invalid input",
      ],
      [[{ name: "h", type: "http", url: 1, headers: [] }], "mcpServers.0.url: Invalid input"],
      [
        [{ name: "h", type: "http", url: "https://h", headers: { a: 1 } }],
        "mcpServers.0.headers.a: Invalid input",
      ],
    ];
    for (const [entries, message] of cases) {
      let caught: unknown;
      try {
        toWireMcpServers(entries);
      } catch (error) {
        caught = error;
      }
      expect(caught, JSON.stringify(entries)).toMatchObject({ code: -32602, message });
    }
  });
});

describe("V1 face", () => {
  it("accepts the SDK 1.x spelling on session/new again and sends the backend the wire shape", async () => {
    // 0.98.0 (SDK 2.12.0) answered this request with -32602 at the router.
    const { server, calls } = makeServer();
    const client = await connectV1(server);
    const created = await client.request("session/new", {
      cwd: HOME,
      mcpServers: [CLASSIC_STDIO, CLASSIC_HTTP],
    });
    expect(errorText(created)).toBe("(no error)");
    const sid = (created.result as { sessionId: string }).sessionId;
    expect(server.sessionMcpServers.get(sid)).toEqual([WIRE_STDIO, WIRE_HTTP]);

    await ensureRealSession(server, sid);
    expect(creates(calls)).toHaveLength(1);
    expect(creates(calls)[0]!.params.mcpServers).toEqual([WIRE_STDIO, WIRE_HTTP]);
  });

  it("takes the same spelling on session/resume", async () => {
    const { server } = makeServer();
    server.registerSession(SESSION, ZSID);
    const client = await connectV1(server);
    const resumed = await client.request("session/resume", {
      sessionId: SESSION,
      cwd: HOME,
      mcpServers: [CLASSIC_STDIO],
    });
    expect(errorText(resumed)).toBe("(no error)");
    expect(server.sessionMcpServers.get(SESSION)).toEqual([WIRE_STDIO]);
  });

  it("keeps the SDK's required fields: session/new without cwd is still -32602", async () => {
    const { server } = makeServer();
    const client = await connectV1(server);
    const created = await client.request("session/new", { mcpServers: [] });
    expect(created.error).toMatchObject({ code: -32602 });
  });

  it("rejects a malformed entry with its index and records no placeholder", async () => {
    const { server } = makeServer();
    const client = await connectV1(server);
    const created = await client.request("session/new", {
      cwd: HOME,
      mcpServers: [{ name: "s", command: "run", bogus: 1 }],
    });
    expect(created.error).toMatchObject({
      code: -32602,
      message: 'mcpServers.0: Unrecognized key: "bogus"',
    });
    expect(server.pendingSessions.size).toBe(0);
  });
});

describe("V2 face", () => {
  it("advertises both MCP transports the backend serves", async () => {
    const { server } = makeServer();
    const client = await connectV2(server);
    const initialized = client.received.find((m) => m.id === 1);
    const capabilities = (initialized?.result as { capabilities?: { session?: { mcp?: unknown } } })
      .capabilities?.session?.mcp;
    expect(capabilities).toEqual({ stdio: {}, http: {} });
  });

  it("delivers T3 Code's typed stdio entry to the backend without its `type` (issue #457)", async () => {
    const { server, calls } = makeServer();
    const client = await connectV2(server);
    const created = await client.request("session/new", { cwd: HOME, mcpServers: [T3_STDIO] });
    expect(errorText(created)).toBe("(no error)");
    const sid = (created.result as { sessionId: string }).sessionId;

    await ensureRealSession(server, sid);
    expect(creates(calls)).toHaveLength(1);
    expect(creates(calls)[0]!.params.mcpServers).toEqual([
      {
        name: "t3-code",
        command: "node",
        args: ["apps/server/dist/index.js"],
        env: [{ name: "T3", value: "1" }],
      },
    ]);
  });

  it("drops the `_meta` the V2 schema allows on an http entry", async () => {
    const { server, calls } = makeServer();
    const client = await connectV2(server);
    const created = await client.request("session/new", {
      cwd: HOME,
      mcpServers: [
        { type: "http", name: "h", url: "https://h.example.com", headers: [], _meta: { h: 1 } },
      ],
    });
    expect(errorText(created)).toBe("(no error)");
    await ensureRealSession(server, (created.result as { sessionId: string }).sessionId);
    expect(creates(calls)[0]!.params.mcpServers).toEqual([
      { name: "h", type: "http", url: "https://h.example.com", headers: [] },
    ]);
  });

  it("refuses a transport the backend has no field for before recording the session", async () => {
    const { server } = makeServer();
    const client = await connectV2(server);
    const created = await client.request("session/new", {
      cwd: HOME,
      mcpServers: [{ type: "_custom", name: "custom-mcp" }],
    });
    expect(created.error).toMatchObject({
      code: -32602,
      message: 'mcpServers.0: Unsupported MCP transport: "_custom"',
    });
    expect(server.pendingSessions.size).toBe(0);
  });

  it("forwards the typed spelling on session/resume the same way", async () => {
    const { server } = makeServer();
    server.registerSession(SESSION, ZSID);
    const client = await connectV2(server);
    const resumed = await client.request("session/resume", {
      sessionId: SESSION,
      cwd: HOME,
      mcpServers: [T3_STDIO],
    });
    expect(errorText(resumed)).toBe("(no error)");
    expect(server.sessionMcpServers.get(SESSION)).toEqual([
      {
        name: "t3-code",
        command: "node",
        args: ["apps/server/dist/index.js"],
        env: [{ name: "T3", value: "1" }],
      },
    ]);
  });
});
