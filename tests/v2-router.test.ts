/**
 * Protocol router over the two faces (ADR-0039): a connection's face is chosen
 * by its `initialize` (a repeated one before any other request moves it), the
 * V1 answer is byte-identical to the V1 app's own, and a V2 connection enters
 * the registry as a ClientHandle.
 */
import { agentProtocolRouter } from "@agentclientprotocol/sdk/experimental/v2";
import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { describe, expect, it, vi } from "vitest";

import { trackConnections, trackV2Connections } from "../src/remote/broadcast.js";
import { faceOf } from "../src/remote/client-handle.js";
import { ZcodeAcpServer } from "../src/server.js";
import { buildProtocolRouter, buildV1App, type ProtocolFaces } from "../src/index.js";
import { clientConnectionRoot, AGENT_INFO } from "../src/utils.js";

type Msg = Record<string, unknown>;

/** An in-memory ACP transport: parsed JSON-RPC messages both ways. */
function duplex() {
  const toAgent = new TransformStream<Msg, Msg>();
  const toClient = new TransformStream<Msg, Msg>();
  return {
    clientSide: { readable: toClient.readable, writable: toAgent.writable },
    agentSide: { readable: toAgent.readable, writable: toClient.writable },
  };
}

/** Drives one connection: sends raw messages, collects what comes back. */
class TestClient {
  readonly received: Msg[] = [];
  private readonly writer: WritableStreamDefaultWriter<Msg>;
  private nextId = 1;

  constructor(transport: { readable: ReadableStream<Msg>; writable: WritableStream<Msg> }) {
    this.writer = transport.writable.getWriter();
    void (async () => {
      const reader = transport.readable.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        this.received.push(value);
      }
    })();
  }

  send(message: Msg): Promise<void> {
    return this.writer.write(message);
  }

  async request(method: string, params: unknown): Promise<Msg> {
    const id = this.nextId++;
    await this.send({ jsonrpc: "2.0", id, method, params });
    await vi.waitFor(() => expect(this.received.some((m) => m.id === id)).toBe(true));
    return this.received.find((m) => m.id === id)!;
  }

  notifications(method: string): Msg[] {
    return this.received.filter((m) => m.method === method);
  }

  close(): void {
    void this.writer.abort(new Error("client closed"));
  }
}

function faces(server: ZcodeAcpServer): ProtocolFaces {
  const f = buildProtocolRouter(server, []);
  trackConnections(f.v1, server.clients);
  trackV2Connections(f.v2, server.clients);
  return f;
}

function connect(f: ProtocolFaces): TestClient {
  const d = duplex();
  f.router.connect(d.agentSide as never);
  return new TestClient(d.clientSide);
}

const V2_INITIALIZE = {
  protocolVersion: 2,
  info: { name: "zcode-acp-app", version: "1.0.0" },
  capabilities: { elicitation: { form: {}, url: {} }, session: { promptSuggestions: {} } },
};

// The committed pre-V2 app (zcode-acp-app <= 0.46.x): no clientInfo, the V1
// capability spelling. Installed builds keep sending it after the bridge
// upgrades; external editors and product clients share the face.
const LEGACY_APP_INITIALIZE = {
  protocolVersion: 1,
  clientCapabilities: { elicitation: { form: true } },
};

describe("protocol router", () => {
  it("answers a V1 handshake exactly like the V1 app connected directly", async () => {
    const direct = new ZcodeAcpServer();
    const d1 = duplex();
    buildV1App(direct, []).connect(d1.agentSide as never);
    const directClient = new TestClient(d1.clientSide);
    const params = {
      protocolVersion: 1,
      clientInfo: { name: "zed", version: "2026.1" },
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
    };
    const expected = await directClient.request("initialize", params);

    const routed = new ZcodeAcpServer();
    const routedClient = connect(faces(routed));
    const actual = await routedClient.request("initialize", params);

    expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
    expect(actual.result).toMatchObject({
      protocolVersion: 1,
      agentInfo: { name: AGENT_INFO.name },
      agentCapabilities: { quota: {} },
    });
    expect(routed.clients.v2Handles()).toHaveLength(0);
    expect(routed.clients.size).toBe(1);
  });

  it("routes a V2 handshake to the V2 face and records the client as a handle", async () => {
    const server = new ZcodeAcpServer();
    const client = connect(faces(server));
    const response = await client.request("initialize", V2_INITIALIZE);

    expect(response.error).toBeUndefined();
    expect(response.result).toMatchObject({
      protocolVersion: 2,
      info: { name: AGENT_INFO.name, version: AGENT_INFO.version },
      capabilities: {
        session: {
          prompt: { image: {}, embeddedContext: {} },
          mcp: { http: {} },
          fork: {},
          archive: {},
          title: {},
        },
        quota: {},
      },
    });
    // Nothing a product client does not call is declared.
    const caps = (response.result as { capabilities: v2.AgentCapabilities }).capabilities;
    expect(caps.auth).toBeUndefined();
    expect(caps.providers).toBeUndefined();
    expect(caps.session?.status).toBeUndefined();
    expect(caps.session?.options).toBeUndefined();
    expect(caps.session?.delete).toBeUndefined();
    expect((response.result as { authMethods?: unknown }).authMethods).toBeUndefined();

    const handles = server.clients.v2Handles();
    expect(handles).toHaveLength(1);
    expect(faceOf(handles[0])).toBe("v2");
    expect(handles[0]!.name).toBe("zcode-acp-app");
    expect(server.clients.nameOf(handles[0]!)).toBe("zcode-acp-app");
    expect(typeof clientConnectionRoot(handles[0])).toBe("object");
    expect(handles[0]!.capabilities).toEqual(V2_INITIALIZE.capabilities);
    expect(server.clients.snapshot()).toContain(handles[0]);
  });

  it("rejects requests before initialize with -32600 on both faces", async () => {
    const server = new ZcodeAcpServer();
    const client = connect(faces(server));
    const early = await client.request("session/list", {});
    expect(early.error).toMatchObject({ code: -32600 });
    const response = await client.request("initialize", V2_INITIALIZE);
    expect(response.result).toMatchObject({ protocolVersion: 2 });
  });

  it("re-routes a connection on a repeated initialize until another request fixes its face", async () => {
    const server = new ZcodeAcpServer();
    const client = connect(faces(server));
    const first = await client.request("initialize", V2_INITIALIZE);
    expect(first.result).toMatchObject({ protocolVersion: 2 });
    expect(server.clients.v2Handles()).toHaveLength(1);

    // No other request in between: the SDK router (2.13.1+) negotiates again
    // and moves the connection to the other face. The V2 handle must not
    // outlive the V2 route it belongs to.
    const lower = await client.request("initialize", { protocolVersion: 1 });
    expect(lower.result).toMatchObject({ protocolVersion: 1 });
    await vi.waitFor(() => expect(server.clients.v2Handles()).toHaveLength(0));
    expect(server.clients.size).toBe(1);

    // Any other request fixes the face for good: a later initialize reaches
    // the V1 app, which answers as V1 (session/status stays off the face).
    const unknown = await client.request("session/status", { sessionId: "s" });
    expect(unknown.error).toMatchObject({ code: -32601 });
    const repeated = await client.request("initialize", V2_INITIALIZE);
    expect(repeated.result).toMatchObject({ protocolVersion: 1 });
    expect(server.clients.v2Handles()).toHaveLength(0);
  });

  it("moves a V1 connection to V2 the same way and forgets the V1 connection", async () => {
    const server = new ZcodeAcpServer();
    const client = connect(faces(server));
    const v1 = await client.request("initialize", { protocolVersion: 1 });
    expect(v1.result).toMatchObject({ protocolVersion: 1 });
    expect(server.clients.size).toBe(1);

    const higher = await client.request("initialize", V2_INITIALIZE);
    expect(higher.result).toMatchObject({ protocolVersion: 2 });
    // The registry counts both faces: the V2 handle alone must remain.
    await vi.waitFor(() =>
      expect(server.clients.snapshot().every((cx) => faceOf(cx) === "v2")).toBe(true),
    );
    expect(server.clients.v2Handles()).toHaveLength(1);
    expect(server.clients.size).toBe(1);
  });

  it("keeps V1-only methods off the V2 face and the V2-only initialize off V1", async () => {
    const server = new ZcodeAcpServer();
    const v2Client = connect(faces(server));
    await v2Client.request("initialize", V2_INITIALIZE);
    // session/load exists on the V1 face only (V2 uses session/resume).
    const load = await v2Client.request("session/load", { sessionId: "s" });
    expect(load.error).toMatchObject({ code: -32601 });

    const v1Client = connect(faces(server));
    const v1 = await v1Client.request("initialize", {
      protocolVersion: 1,
      clientInfo: { name: "zed" },
    });
    expect(v1.result).toMatchObject({ protocolVersion: 1 });
    expect(
      v1Client.received.some((m) => (m.result as { capabilities?: unknown })?.capabilities),
    ).toBe(false);
    expect(server.clients.v2Handles()).toHaveLength(1);
    expect(server.clients.size).toBe(2);
  });

  it("forgets a V2 handle once its connection closes", async () => {
    const server = new ZcodeAcpServer();
    const client = connect(faces(server));
    await client.request("initialize", V2_INITIALIZE);
    expect(server.clients.v2Handles()).toHaveLength(1);
    client.close();
    await vi.waitFor(() => expect(server.clients.v2Handles()).toHaveLength(0));
    expect(server.clients.size).toBe(0);
  });

  it("builds a router through the SDK factory with both faces configured", () => {
    const server = new ZcodeAcpServer();
    const f = faces(server);
    expect(f.router).toBeInstanceOf(agentProtocolRouter().constructor);
    expect(f.v1).toBeDefined();
    expect(f.v2).toBeDefined();
  });

  it("lands a pre-V2 app handshake on the V1 face beside a V2 client, V1 answer shape intact", async () => {
    const server = new ZcodeAcpServer();
    const v2Client = connect(faces(server));
    await v2Client.request("initialize", V2_INITIALIZE);

    const legacy = connect(faces(server));
    const response = await legacy.request("initialize", LEGACY_APP_INITIALIZE);

    expect(response.error).toBeUndefined();
    expect(response.result).toMatchObject({
      protocolVersion: 1,
      agentInfo: { name: AGENT_INFO.name },
      agentCapabilities: { _meta: { zcode: expect.any(Object) } },
    });
    // The V2 spellings never reach a V1 connection.
    expect(response.result).not.toHaveProperty("capabilities");
    expect(response.result).not.toHaveProperty("info");
    expect(server.clients.v2Handles()).toHaveLength(1);
    expect(server.clients.size).toBe(2);
  });

  it("serves the official surface on V1 and the V2-only private names on V2 alone", async () => {
    // Invalid params sort registration without running a handler (no backend
    // in this suite): a registered method answers -32602, an absent one -32601.
    const errorCode = async (client: TestClient, method: string) =>
      ((await client.request(method, {})).error as { code?: number } | undefined)?.code;
    const server = new ZcodeAcpServer();
    const legacy = connect(faces(server));
    await legacy.request("initialize", LEGACY_APP_INITIALIZE);
    const v2Client = connect(faces(server));
    await v2Client.request("initialize", V2_INITIALIZE);

    for (const method of [
      "session/load",
      "session/set_mode",
      "session/set_config_option",
      "_session/steering",
    ]) {
      expect(await errorCode(legacy, method), method).toBe(-32602);
    }
    // V1 private extension methods dropped 2026-12-25 (V1 serves the official
    // ACP surface alone): an absent method answers -32601.
    for (const method of [
      "session/load_earlier",
      "session/edit_user_message",
      "session/retry_turn",
      "session/setMode",
      "session/setThoughtLevel",
      "session/setModel",
      "session/goal",
      "session/compact",
      "session/cancelBackgroundTask",
      "account/usage_stats",
    ]) {
      expect(await errorCode(legacy, method), method).toBe(-32601);
    }
    // Renamed on V2 (ADR-0039): the bare names are gone there, the `_zcode/`
    // ones were never on V1. The private rewind methods are off the V2 face:
    // rewind is `session/rewind` there.
    for (const method of [
      "session/load",
      "session/load_earlier",
      "session/edit_user_message",
      "session/retry_turn",
    ]) {
      expect(await errorCode(v2Client, method), method).toBe(-32601);
    }
    expect(await errorCode(v2Client, "_zcode/session/load_earlier")).toBe(-32602);
    expect(await errorCode(legacy, "_zcode/session/load_earlier")).toBe(-32601);
    for (const method of ["_zcode/session/edit_user_message", "_zcode/session/retry_turn"]) {
      expect(await errorCode(v2Client, method), method).toBe(-32601);
      expect(await errorCode(legacy, method), method).toBe(-32601);
    }
    // The clients' wake probes ping `_zcode/ping`: a real method on V2, and
    // off V1 (a legacy client pings an absent `$/zcode/ping` and reads any
    // answer as alive).
    expect((await v2Client.request("_zcode/ping", {})).result).toEqual({});
    expect(await errorCode(legacy, "_zcode/ping"), "_zcode/ping").toBe(-32601);
  });

  it("negotiates on protocolVersion alone: 1 -> V1, 2 or newer -> V2, anything else refused", async () => {
    const server = new ZcodeAcpServer();
    const client = connect(faces(server));
    const zero = await client.request("initialize", {
      ...LEGACY_APP_INITIALIZE,
      protocolVersion: 0,
    });
    expect(zero.error).toMatchObject({ code: -32022, data: { requested: 0, supported: [1, 2] } });
    const missing = await client.request("initialize", { clientCapabilities: {} });
    expect(missing.error).toMatchObject({ code: -32602 });
    // A refused handshake leaves the connection usable.
    const legacy = await client.request("initialize", LEGACY_APP_INITIALIZE);
    expect(legacy.result).toMatchObject({ protocolVersion: 1 });

    // A client written for a newer draft gets the newest face configured.
    const newer = connect(faces(server));
    const future = await newer.request("initialize", { ...V2_INITIALIZE, protocolVersion: 3 });
    expect(future.result).toMatchObject({ protocolVersion: 2 });
  });
});
