/**
 * Test seam for the Relay Bridge (ADR-0040): a recording stand-in for an
 * engine's upstream ACP v1 agent, and connection helpers that drive the
 * relay's two faces through the real SDK router — one router per connection,
 * exactly as `relayRouter` mounts them in production.
 */

import { expect, vi } from "vitest";

import type { EngineProfile } from "../src/engines/registry.js";
import { relayRouter } from "../src/relay/run.js";
import { AcpRelayServer } from "../src/relay/server.js";
import type {
  UpstreamError,
  UpstreamHandle,
  UpstreamRequest,
  UpstreamResult,
} from "../src/relay/upstream.js";
import { duplex, TestClient, V2_INITIALIZE } from "./v2-helpers.js";

export const PROFILE: EngineProfile = {
  kind: "antigravity",
  label: "Antigravity",
  shortName: "agy",
  builtin: true,
  spawn: { command: "agy", args: ["acp"], env: {} },
};

export const WORKSPACE = "/work/repo";

/** An upstream that advertises every session operation a relay can gate on. */
export const FULL_CAPS = {
  protocolVersion: 1,
  agentInfo: { name: "fake-agent", version: "0.1.0" },
  agentCapabilities: {
    loadSession: {},
    sessionCapabilities: { list: {}, resume: {}, close: {}, fork: {}, delete: {}, title: {} },
    promptCapabilities: { image: {} },
    // The pi adapter's own declaration: stdio beside http.
    mcpCapabilities: { stdio: {}, http: {} },
  },
};

/** An upstream that answers the handshake and nothing else about itself. */
export const BARE_CAPS = { protocolVersion: 1, agentCapabilities: {} };

export interface SentFrame {
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: UpstreamError;
}

/** A recording stand-in for a launched upstream agent. */
export class FakeUpstream implements UpstreamHandle {
  isDead = false;
  closed = false;
  onNotification?: (method: string, params: Record<string, unknown>) => void;
  onRequest?: (request: UpstreamRequest) => void;
  onReaderDead?: () => void;

  readonly calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  readonly sent: SentFrame[] = [];
  /** Per-method responder; an unhandled method answers `{}`. */
  readonly responders = new Map<
    string,
    (params: Record<string, unknown>) => UpstreamResult | Promise<UpstreamResult>
  >();
  handshake: UpstreamResult = { ok: true, result: FULL_CAPS };

  initialize(): Promise<UpstreamResult> {
    // The handshake is an upstream call like any other.
    this.calls.push({ method: "initialize", params: {} });
    return Promise.resolve(this.handshake);
  }

  async call(method: string, params: Record<string, unknown> = {}): Promise<UpstreamResult> {
    this.calls.push({ method, params });
    const respond = this.responders.get(method);
    return respond ? respond(params) : { ok: true, result: {} };
  }

  notify(method: string, params?: Record<string, unknown>): void {
    this.sent.push({ method, params });
  }

  reply(id: number | string, result: unknown): void {
    this.sent.push({ id, result });
  }

  replyError(id: number | string, error: UpstreamError): void {
    this.sent.push({ id, error });
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  // ---------- test helpers ----------

  /** The upstream pushes one `session/update`. */
  push(sessionId: string, update: Record<string, unknown>): void {
    this.onNotification?.("session/update", { sessionId, update });
  }

  /** The upstream asks the client something. */
  ask(id: number | string, method: string, params: Record<string, unknown>): void {
    this.onRequest?.({ id, method, params });
  }

  /** The upstream's process went away. */
  die(): void {
    this.isDead = true;
    this.onReaderDead?.();
  }

  methods(): string[] {
    return this.calls.map((c) => c.method);
  }

  /** Parameters of the nth call to `method` (0-based). */
  paramsOf(method: string, index = 0): Record<string, unknown> {
    const call = this.calls.filter((c) => c.method === method)[index];
    expect(call, `upstream call #${index} to ${method}`).toBeDefined();
    return call!.params;
  }

  replies(): SentFrame[] {
    return this.sent.filter((f) => f.id !== undefined);
  }
}

/** Answer `method` upstream with a fixed result. */
export function answer(upstream: FakeUpstream, method: string, result: unknown): void {
  upstream.responders.set(method, () => ({ ok: true, result }));
}

export function refuse(upstream: FakeUpstream, method: string, error: UpstreamError): void {
  upstream.responders.set(method, () => ({ ok: false, error }));
}

/** Let `method` upstream settle only when the returned function is called. */
export function hold<T extends UpstreamResult>(
  upstream: FakeUpstream,
  method: string,
): (result: T) => void {
  let release!: (result: T) => void;
  upstream.responders.set(
    method,
    () =>
      new Promise<UpstreamResult>((resolve) => {
        release = (result) => resolve(result);
      }),
  );
  // The responder runs on the next call; the test awaits that first.
  return (result: T) => release(result);
}

/** A started relay over a fake upstream. */
export async function startRelay(
  handshake: UpstreamResult = { ok: true, result: FULL_CAPS },
): Promise<{ relay: AcpRelayServer; upstream: FakeUpstream }> {
  const upstream = new FakeUpstream();
  upstream.handshake = handshake;
  const relay = new AcpRelayServer(PROFILE, WORKSPACE, async () => upstream);
  await relay.start({ env: {} });
  return { relay, upstream };
}

/** Open one connection on the relay's two-face router (no handshake). */
function mount(relay: AcpRelayServer): TestClient {
  const d = duplex();
  relayRouter(relay).connect(d.agentSide as never);
  return new TestClient(d.clientSide);
}

/** Open one V2 connection on the relay (no handshake). */
export function open(relay: AcpRelayServer): TestClient {
  return mount(relay);
}

/** Open one V2 connection on the relay and run the handshake. */
export async function connect(relay: AcpRelayServer): Promise<TestClient> {
  const client = open(relay);
  const response = await client.request("initialize", V2_INITIALIZE);
  expect(response.error).toBeUndefined();
  return client;
}

/** What an ACP v1 editor sends as its handshake. */
export const V1_INITIALIZE = {
  protocolVersion: 1,
  clientCapabilities: { fs: {}, terminal: false },
  clientInfo: { name: "test-editor", version: "0.0.0" },
};

/** Open one V1 connection on the relay and run the handshake. */
export async function connectV1(
  relay: AcpRelayServer,
  initialize: Record<string, unknown> = V1_INITIALIZE,
): Promise<TestClient> {
  const client = open(relay);
  const response = await client.request("initialize", initialize);
  expect(response.error).toBeUndefined();
  expect(response.result).toMatchObject({ protocolVersion: 1 });
  return client;
}

/** Create a session over the V1 face; the upstream names it `name`. */
export async function newSessionV1(
  client: TestClient,
  upstream: FakeUpstream,
  name: string,
): Promise<string> {
  answer(upstream, "session/new", { sessionId: name, configOptions: [] });
  const response = await client.request("session/new", { cwd: WORKSPACE, mcpServers: [] });
  expect(response.error).toBeUndefined();
  expect(response.result).toMatchObject({ sessionId: name });
  return name;
}

/** Create a session and return its id (the upstream names it `name`). */
export async function newSession(
  client: TestClient,
  upstream: FakeUpstream,
  name: string,
): Promise<string> {
  answer(upstream, "session/new", { sessionId: name, configOptions: [] });
  const response = await client.request("session/new", { cwd: WORKSPACE, mcpServers: [] });
  expect(response.error).toBeUndefined();
  expect(response.result).toMatchObject({ sessionId: name });
  return name;
}

/** Wait until `check` passes (real timers; the default 1 s bound). */
export async function until(check: () => void): Promise<void> {
  await vi.waitFor(check);
}
