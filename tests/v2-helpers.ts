/**
 * Test transport for the protocol router (ADR-0039): an in-memory ACP
 * connection that sends parsed JSON-RPC messages and collects what comes
 * back, shared by the V2 face tests.
 */
import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { expect, vi } from "vitest";

import { trackConnections, trackV2Connections } from "../src/remote/broadcast.js";
import { ZcodeAcpServer } from "../src/server.js";
import { buildProtocolRouter, type ProtocolFaces } from "../src/index.js";

type Msg = Record<string, unknown>;

/** An in-memory ACP transport: parsed JSON-RPC messages both ways. */
export function duplex() {
  const toAgent = new TransformStream<Msg, Msg>();
  const toClient = new TransformStream<Msg, Msg>();
  return {
    clientSide: { readable: toClient.readable, writable: toAgent.writable },
    agentSide: { readable: toAgent.readable, writable: toClient.writable },
  };
}

/** Drives one connection: sends raw messages, collects what comes back. */
export class TestClient {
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
        if (typeof value.method === "string" && value.id !== undefined) {
          this.asked.push({ id: value.id, method: String(value.method), params: (value.params ?? {}) as Record<string, unknown> });
          if (this.autoAnswer) {
            void this.send({ jsonrpc: "2.0", id: value.id, result: this.autoAnswer(String(value.method), (value.params ?? {}) as Record<string, unknown>) });
          }
        }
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

  /** Every `session/update` payload, in arrival order. */
  sessionUpdates(sessionId?: string): Array<{ sessionId: string; update: Record<string, unknown> }> {
    return this.notifications("session/update")
      .map((m) => m.params as { sessionId: string; update: Record<string, unknown> })
      .filter((p) => !sessionId || p.sessionId === sessionId);
  }

  /** Answers a server→client request automatically (`result` returned, `error` thrown). */
  autoAnswer: ((method: string, params: Record<string, unknown>) => unknown) | null = null;
  readonly asked: Array<{ id: unknown; method: string; params: Record<string, unknown> }> = [];

  /** Kinds of the `session/update` stream so far, in order. */
  updateKinds(sessionId?: string): string[] {
    return this.sessionUpdates(sessionId).map((p) => String(p.update.sessionUpdate));
  }

  close(): void {
    void this.writer.abort(new Error("client closed"));
  }
}

export const V2_INITIALIZE = {
  protocolVersion: 2,
  info: { name: "zcode-acp-app", version: "1.0.0" },
  capabilities: { elicitation: { form: {}, url: {} }, session: { promptSuggestions: {} } },
};

/** Build both faces and register connection tracking on the server's registry. */
export function faces(
  server: ZcodeAcpServer,
  commands: Parameters<typeof buildProtocolRouter>[1] = [],
): ProtocolFaces {
  const f = buildProtocolRouter(server, commands);
  trackConnections(f.v1, server.clients);
  trackV2Connections(f.v2, server.clients);
  return f;
}

/** Open one connection on the router. */
export function connect(f: ProtocolFaces): TestClient {
  const d = duplex();
  f.router.connect(d.agentSide as never);
  return new TestClient(d.clientSide);
}

/** A V2 handshake over a fresh connection; returns the connected client. */
export async function connectV2(
  server: ZcodeAcpServer,
  capabilities: Record<string, unknown> = V2_INITIALIZE.capabilities,
): Promise<TestClient> {
  const client = connect(faces(server));
  const response = await client.request("initialize", { ...V2_INITIALIZE, capabilities });
  expect(response.result).toMatchObject({ protocolVersion: 2 } satisfies Partial<v2.InitializeResponse>);
  return client;
}
