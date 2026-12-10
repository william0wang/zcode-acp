/**
 * The relay's upstream link (ADR-0040) against a REAL child process: a mock
 * ACP v1 stdio agent speaking strict JSON-RPC 2.0. Covers the framing
 * dialect, the request/response mapping, notifications, the agent's own
 * requests (including one whose id collides with a pending request of ours),
 * death, timeouts, and the process-group teardown.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import type { EngineProfile } from "../src/engines/registry.js";
import {
  AcpUpstream,
  describeUpstreamError,
  launchUpstream,
  type UpstreamRequest,
} from "../src/relay/upstream.js";

/**
 * The mock agent. Every frame it receives that is not a request of ours is
 * reported back as an `observed` notification, so the test can read exactly
 * what reached the wire.
 */
const MOCK_AGENT = `
const readline = require("node:readline");
const out = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
const reply = (id, result) => out({ id, result });
const fail = (id, code, message, data) => out({ id, error: data === undefined ? { code, message } : { code, message, data } });
process.on("SIGTERM", () => { if (process.env.MOCK_IGNORE_SIGTERM === "1") return; process.exit(0); });
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) { out({ method: "observed", params: { notification: msg } }); return; }
  if (msg.method === undefined) { out({ method: "observed", params: { response: msg } }); return; }
  switch (msg.method) {
    case "initialize":
      reply(msg.id, { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { list: {} } }, agentInfo: { name: "mock-agent", version: "1.0.0" } });
      return;
    case "echo":
      reply(msg.id, { ...msg.params, wire: { jsonrpc: msg.jsonrpc, idType: typeof msg.id }, env: { MOCK_EXTRA: process.env.MOCK_EXTRA, BASE: process.env.BASE } });
      return;
    case "fail":
      fail(msg.id, -32000, "auth required", { hint: "run the agent's login" });
      return;
    case "bridge-env":
      // The bridge's own variable names this agent can see.
      reply(msg.id, Object.keys(process.env).filter((key) => key.startsWith("ZCODE_ACP_")).sort());
      return;
    case "ask":
      out({ id: msg.params.id, method: "session/request_permission", params: { sessionId: "s1", toolCall: { title: "rm" } } });
      return;
    case "collide":
      out({ id: msg.id, method: "session/request_permission", params: { sessionId: "s1" } });
      return;
    case "echo-method":
      // A non-conforming agent: the method echoed on its response.
      out({ id: msg.id, method: "echo-method", result: { echoed: true } });
      return;
    case "notify":
      out({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } } } });
      reply(msg.id, {});
      return;
    case "slow":
      setTimeout(() => reply(msg.id, {}), Number(msg.params.ms));
      return;
    case "die":
      process.exit(3);
      return;
    default:
      fail(msg.id, -32601, "method not found: " + msg.method);
  }
});
`;

function profile(command = process.execPath, args = ["-e", MOCK_AGENT]): EngineProfile {
  return {
    kind: "custom:mock",
    label: "Mock",
    shortName: "mock",
    builtin: false,
    spawn: { command, args, env: {} },
  };
}

interface Observed {
  notification?: { jsonrpc?: string; id?: unknown; method?: string; params?: unknown };
  response?: { jsonrpc?: string; id?: unknown; result?: unknown; error?: unknown };
}

/** A launched mock agent with its inbound frames collected. */
class Harness {
  readonly observed: Observed[] = [];
  readonly requests: UpstreamRequest[] = [];
  readonly notifications: Array<[string, Record<string, unknown>]> = [];
  dead = 0;
  readonly upstream: AcpUpstream;

  private constructor(upstream: AcpUpstream) {
    this.upstream = upstream;
  }

  static async start(env: Record<string, string> = {}): Promise<Harness> {
    const spawn = { command: process.execPath, args: ["-e", MOCK_AGENT], env };
    const upstream = await launchUpstream(
      { ...profile(), spawn },
      { env: { PATH: process.env.PATH } },
    );
    const harness = new Harness(upstream);
    upstream.onNotification = (method, params) => {
      harness.notifications.push([method, params]);
      if (method === "observed") harness.observed.push(params as unknown as Observed);
    };
    upstream.onRequest = (request) => {
      harness.requests.push(request);
    };
    upstream.onReaderDead = () => {
      harness.dead++;
    };
    return harness;
  }

  /** Wait until `count` requests of ours reached the agent. */
  async requestCount(count: number): Promise<UpstreamRequest> {
    await vi.waitFor(() => expect(this.requests.length).toBeGreaterThanOrEqual(count));
    return this.requests[count - 1]!;
  }

  async observedResponse(count: number): Promise<Observed["response"]> {
    await vi.waitFor(() =>
      expect(this.observed.filter((o) => o.response).length).toBeGreaterThanOrEqual(count),
    );
    return this.observed.filter((o) => o.response)[count - 1]!.response;
  }

  close(): Promise<void> {
    return this.upstream.close();
  }
}

// The transport's exit diagnostics (stderr tail, exit attribution) go to
// stderr through warn(); keep the run readable.
vi.spyOn(process.stderr, "write").mockImplementation(() => true);

/** Every upstream opened by a test, reaped after it. */
const closable: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  await Promise.all(closable.splice(0).map((c) => c.close()));
});

async function start(spawnEnv: Record<string, string> = {}): Promise<Harness> {
  const harness = await Harness.start(spawnEnv);
  closable.push(harness);
  return harness;
}

describe("AcpUpstream over a real stdio agent", () => {
  it("speaks JSON-RPC 2.0 and maps a result", async () => {
    const h = await start();
    const handshake = await h.upstream.initialize(10_000);
    expect(handshake).toEqual({
      ok: true,
      result: {
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { list: {} } },
        agentInfo: { name: "mock-agent", version: "1.0.0" },
      },
    });
    const echoed = await h.upstream.call("echo", { x: 1 });
    // Our frames carry `jsonrpc` and a numeric id.
    expect(echoed).toEqual({
      ok: true,
      result: {
        x: 1,
        wire: { jsonrpc: "2.0", idType: "number" },
        env: {},
      },
    });
    expect(h.upstream.isDead).toBe(false);
  });

  it("declares to its upstream what it forwards to its V2 clients: a form elicitation, the compaction lifecycle and fork cursors", async () => {
    // An agent that answers the handshake with what it was just declared.
    const agent = `
const readline = require("node:readline");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, declared: msg.params.clientCapabilities } }) + "\\n");
  }
});`;
    const upstream = await launchUpstream(profile(process.execPath, ["-e", agent]), {
      env: { PATH: process.env.PATH },
    });
    closable.push(upstream);
    expect(await upstream.initialize(10_000)).toEqual({
      ok: true,
      result: {
        protocolVersion: 1,
        declared: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          elicitation: { form: {} },
          session: { compaction: {}, cursors: {} },
        },
      },
    });
  });

  it("maps an error with its code and its data", async () => {
    const h = await start();
    const failed = await h.upstream.call("fail");
    expect(failed).toEqual({
      ok: false,
      error: { code: -32000, message: "auth required", data: { hint: "run the agent's login" } },
    });
    expect(describeUpstreamError(failed)).toBe("[-32000] auth required");
    const unknown = await h.upstream.call("no/such_method");
    expect(unknown).toEqual({
      ok: false,
      error: { code: -32601, message: "method not found: no/such_method" },
    });
  });

  it("hands every notification to onNotification, unparsed", async () => {
    const h = await start();
    await h.upstream.call("notify");
    expect(h.notifications[0]).toEqual([
      "session/update",
      {
        sessionId: "s1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "hi" },
        },
      },
    ]);
  });

  it("forwards the agent's own requests and carries our reply back", async () => {
    const h = await start();
    void h.upstream.call("ask", { id: 900 });
    const ask = await h.requestCount(1);
    expect(ask).toEqual({
      id: 900,
      method: "session/request_permission",
      params: { sessionId: "s1", toolCall: { title: "rm" } },
    });
    h.upstream.reply(ask.id, { outcome: { outcome: "cancelled" } });
    expect(await h.observedResponse(1)).toEqual({
      jsonrpc: "2.0",
      id: 900,
      result: { outcome: { outcome: "cancelled" } },
    });

    void h.upstream.call("ask", { id: "agent-2" });
    const second = await h.requestCount(2);
    h.upstream.replyError(second.id, { code: -32603, message: "nobody is attached" });
    expect(await h.observedResponse(2)).toEqual({
      jsonrpc: "2.0",
      id: "agent-2",
      error: { code: -32603, message: "nobody is attached" },
    });
  });

  it("an agent request whose id equals a pending request of ours is a REQUEST, never our answer", async () => {
    const h = await start();
    const pending = h.upstream.call("collide", {}, 300);
    const ask = await h.requestCount(1);
    expect(ask.method).toBe("session/request_permission");
    expect(ask.id).toBe(1); // the very id our in-flight `collide` request carries
    // The `collide` request itself is never answered by the agent: it times
    // out as a transport timeout instead of resolving with the request frame.
    const result = await pending;
    expect(result).toMatchObject({ ok: false, transportError: true });
    expect(describeUpstreamError(result)).toBe("[-32603] timeout");
  });

  it("a response that echoes the method is still our answer, never the agent's request", async () => {
    const h = await start();
    await h.upstream.initialize(10_000);
    expect(await h.upstream.call("echo-method", {}, 2_000)).toEqual({
      ok: true,
      result: { echoed: true },
    });
    // Nothing was taken for a request, so nothing was answered or left hanging.
    expect(h.requests).toEqual([]);
    expect(h.observed).toEqual([]);
  });

  it("refuses the agent's request at once when nobody answers requests", async () => {
    const h = await start();
    // Detach the hook: the relay is not wired (as during the handshake).
    h.upstream.onRequest = undefined;
    void h.upstream.call("ask", { id: 7 }, 5_000);
    await vi.waitFor(() => expect(h.observed.length).toBeGreaterThanOrEqual(1));
    expect((await h.observedResponse(1))?.error).toEqual({
      code: -32601,
      message: "method not found: session/request_permission",
    });
  });

  it("a reply that never comes is a transport timeout", async () => {
    const h = await start();
    const result = await h.upstream.call("slow", { ms: 400 }, 80);
    expect(result).toMatchObject({ ok: false, transportError: true });
    expect(describeUpstreamError(result)).toBe("[-32603] timeout");
  });

  it("the agent dying marks it dead, fires onReaderDead once and fails pending calls", async () => {
    const h = await start();
    const dying = h.upstream.call("die");
    expect(await dying).toMatchObject({
      ok: false,
      error: { code: -32603, message: "upstream agent is gone (stdout closed)" },
    });
    await vi.waitFor(() => expect(h.dead).toBe(1));
    expect(h.upstream.isDead).toBe(true);
    // A call on a dead upstream answers at once, never hangs.
    expect(await h.upstream.call("echo")).toMatchObject({ ok: false });
    expect(h.dead).toBe(1);
  });

  it("close() reaps the agent's process group", async () => {
    const h = await start();
    await h.upstream.initialize(10_000);
    const pid = h.upstream.proc.pid!;
    await h.close();
    expect(h.upstream.proc.exitCode !== null || h.upstream.proc.signalCode !== null).toBe(true);
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it("close() escalates to SIGKILL when the agent ignores SIGTERM", async () => {
    const h = await start({ MOCK_IGNORE_SIGTERM: "1" });
    await h.upstream.initialize(10_000);
    const exited = new Promise<void>((resolve) => h.upstream.proc.once("exit", () => resolve()));
    await h.close();
    await exited;
    expect(h.upstream.proc.signalCode).toBe("SIGKILL");
  }, 15_000);

  it("a binary that cannot be spawned fails the handshake with the install hint", async () => {
    const upstream = await launchUpstream(profile("/nonexistent/dir/agy"), {
      env: { PATH: process.env.PATH },
    });
    closable.push(upstream);
    const handshake = await upstream.initialize(10_000);
    expect(handshake.ok).toBe(false);
    expect(describeUpstreamError(handshake)).toMatch(
      /^\[-32603\] upstream agent is gone \(spawn failed: \/nonexistent\/dir\/agy not found — install the Mock agent/,
    );
    expect(upstream.isDead).toBe(true);
    await upstream.close(); // a no-op on a process that never was
  });
});

describe("launchUpstream", () => {
  it("layers the profile's env over the base environment", async () => {
    const spawn = {
      command: process.execPath,
      args: ["-e", MOCK_AGENT],
      env: { MOCK_EXTRA: "yes" },
    };
    const upstream = await launchUpstream(
      { ...profile(), spawn },
      { env: { PATH: process.env.PATH, BASE: "kept" } },
    );
    closable.push(upstream);
    const echoed = await upstream.call("echo", {});
    expect(echoed).toEqual({
      ok: true,
      result: {
        wire: { jsonrpc: "2.0", idType: "number" },
        env: { MOCK_EXTRA: "yes", BASE: "kept" },
      },
    });
  });

  it("strips the bridge's ZCODE_ACP_* plumbing out of the agent's env; the debug switch stays", async () => {
    // A third-party agent runs its own tools under this env: a hub-incubated
    // bridge's remote token must not be readable there.
    const spawn = {
      command: process.execPath,
      args: ["-e", MOCK_AGENT],
      env: { ZCODE_ACP_REMOTE_TOKEN: "hub-secret" },
    };
    const upstream = await launchUpstream(
      { ...profile(), spawn },
      {
        env: { PATH: process.env.PATH, ZCODE_ACP_RELAY_HOSTED: "1", ZCODE_ACP_DEBUG: "1" },
      },
    );
    closable.push(upstream);
    await upstream.initialize(10_000);
    expect(await upstream.call("bridge-env", {})).toEqual({
      ok: true,
      result: ["ZCODE_ACP_DEBUG"],
    });
  });

  it("refuses the zcode engine: it has no upstream agent to launch", async () => {
    const zcode: EngineProfile = {
      kind: "zcode",
      label: "ZCode",
      shortName: "zcode",
      builtin: true,
      spawn: null,
    };
    await expect(launchUpstream(zcode, { env: {} })).rejects.toThrow(/has no upstream agent/);
  });
});
