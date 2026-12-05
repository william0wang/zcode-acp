/**
 * The Relay Bridge's V2 face (ADR-0040 §2), driven through the real SDK
 * router over a fake upstream agent: lifecycle, the handshake, session
 * creation, the Bridge Queue behind `session/prompt`, cancel, upstream asks
 * and config options. Session bookkeeping (list / resume / close / archive /
 * rename / delete) lives in relay-sessions.test.ts.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import { AcpRelayServer } from "../src/relay/server.js";
import type { UpstreamResult } from "../src/relay/upstream.js";
import {
  answer,
  BARE_CAPS,
  connect,
  FakeUpstream,
  FULL_CAPS,
  newSession,
  open,
  PROFILE,
  refuse,
  startRelay,
  until,
  V1_INITIALIZE,
  WORKSPACE,
} from "./relay-helpers.js";
import { V2_INITIALIZE } from "./v2-helpers.js";

const text = (value: string): Array<Record<string, unknown>> => [{ type: "text", text: value }];

/** Hold every `session/prompt` upstream until the test releases it, in order. */
function holdPrompts(upstream: FakeUpstream): Array<(result: UpstreamResult) => void> {
  const releases: Array<(result: UpstreamResult) => void> = [];
  upstream.responders.set(
    "session/prompt",
    () =>
      new Promise<UpstreamResult>((resolve) => {
        releases.push((result) => resolve(result));
      }),
  );
  return releases;
}

const DONE: UpstreamResult = { ok: true, result: { stopReason: "end_turn" } };

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("AcpRelayServer lifecycle", () => {
  it("records the Capability Contract and mounts only what the engine advertises", async () => {
    const { relay } = await startRelay();
    expect(relay.capabilities).toMatchObject({
      protocolVersion: 1,
      agentInfo: { name: "fake-agent", version: "0.1.0" },
      loadSession: true,
      session: {
        list: true,
        resume: true,
        close: true,
        fork: true,
        delete: true,
        title: true,
      },
      prompt: { image: true },
      mcp: { http: true },
    });
    expect(relay.renameSession).toBeTypeOf("function");
    expect(relay.deleteSession).toBeTypeOf("function");
    expect(relay.backendKind).toBe("antigravity");

    const bare = await startRelay({ ok: true, result: BARE_CAPS });
    expect(bare.relay.capabilities?.session).toEqual({
      list: false,
      resume: false,
      close: false,
      fork: false,
      delete: false,
      title: false,
      archive: false,
    });
    expect(bare.relay.renameSession).toBeUndefined();
    expect(bare.relay.deleteSession).toBeUndefined();
  });

  it("throws and reaps the upstream when the handshake is refused", async () => {
    const upstream = new FakeUpstream();
    upstream.handshake = { ok: false, error: { code: -32000, message: "Authentication required" } };
    const relay = new AcpRelayServer(PROFILE, WORKSPACE, async () => upstream);
    await expect(relay.start({ env: {} })).rejects.toThrow(
      /engine "antigravity" handshake failed: \[-32000\] Authentication required/,
    );
    expect(upstream.closed).toBe(true);
    expect(relay.upstream).toBeNull();
  });

  it("names the timeout when the upstream never answers the handshake", async () => {
    const upstream = new FakeUpstream();
    upstream.handshake = {
      ok: false,
      error: { code: -32000, message: "request timed out" },
      transportError: true,
    };
    const relay = new AcpRelayServer(PROFILE, WORKSPACE, async () => upstream);
    await expect(relay.start({ env: {} })).rejects.toThrow(/handshake failed: .*timed out/);
    expect(upstream.closed).toBe(true);
  });

  it("shutdown answers open asks as cancelled and closes the upstream", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const sid = await newSession(client, upstream, "s1");
    // An ask the attached client never answers.
    upstream.ask(5, "session/request_permission", {
      sessionId: sid,
      toolCall: { title: "rm" },
      options: [],
    });
    await until(() =>
      expect(client.asked.map((a) => a.method)).toContain("session/request_permission"),
    );

    await relay.shutdown();
    expect(upstream.closed).toBe(true);
    await until(() =>
      expect(upstream.replies()).toEqual([
        { id: 5, result: { outcome: { outcome: "cancelled" } } },
      ]),
    );
    expect(relay.upstream).toBeNull();
  });

  it("the upstream dying cancels its open asks and reports the death", async () => {
    const { relay, upstream } = await startRelay();
    const dead = vi.fn();
    relay.onUpstreamDead = dead;

    upstream.ask(5, "elicitation/create", { sessionId: "s1", message: "Which?" });
    upstream.die();
    expect(dead).toHaveBeenCalledTimes(1);
    await until(() =>
      expect(upstream.replies()).toEqual([{ id: 5, result: { action: "cancel" } }]),
    );
  });

  it("answers a client of a dead upstream with a clear error", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    upstream.die();
    const response = await client.request("session/list", {});
    expect(response.error).toMatchObject({ code: -32603, message: /antigravity" is not running/ });
  });
});

describe("initialize (relay face)", () => {
  it("answers protocolVersion 2, names the engine and derives its capabilities", async () => {
    const { relay } = await startRelay();
    const response = await (await connect(relay)).request("initialize", V2_INITIALIZE);
    // (connect() already ran one initialize; a repeat is legal and idempotent.)
    expect(response.result).toMatchObject({
      protocolVersion: 2,
      info: {
        name: "zcode-acp-server",
        _meta: { engine: { kind: "antigravity", label: "Antigravity" } },
      },
      capabilities: {
        session: {
          fork: {},
          archive: {},
          delete: {},
          title: {},
          prompt: { image: {} },
          mcp: { http: {} },
        },
      },
    });
  });

  it("advertises nothing an engine did not announce — archive excepted (bridge-owned)", async () => {
    const { relay } = await startRelay({ ok: true, result: BARE_CAPS });
    const response = await open(relay).request("initialize", V2_INITIALIZE);
    expect(response.result?.capabilities).toEqual({ session: { archive: {} } });
  });

  it("routes each connection by its handshake: ACP v1 to the V1 face, v2 to the V2 face", async () => {
    const { relay } = await startRelay();
    const editor = await open(relay).request("initialize", V1_INITIALIZE);
    expect(editor.result).toMatchObject({
      protocolVersion: 1,
      agentCapabilities: { loadSession: true },
    });
    // The router never re-routes a connection: a v2 handshake on the same
    // one still lands on the face its first initialize chose.
    expect((await open(relay).request("initialize", V2_INITIALIZE)).result).toMatchObject({
      protocolVersion: 2,
    });
  });
});

describe("session/new (relay face)", () => {
  it("creates upstream with the workspace and the client's MCP servers in v1 shape", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    answer(upstream, "session/new", { sessionId: "s1", configOptions: [] });

    const response = await client.request("session/new", {
      cwd: WORKSPACE,
      mcpServers: [
        {
          name: "ctx7",
          type: "stdio",
          command: "npx",
          args: ["-y", "@upstash/context7-mcp"],
          env: [{ name: "CTX_KEY", value: "v" }],
        },
      ],
    });

    // V2 spells a stdio server with `type`; ACP v1 has no such key there.
    expect(upstream.paramsOf("session/new")).toEqual({
      cwd: WORKSPACE,
      mcpServers: [
        {
          name: "ctx7",
          command: "npx",
          args: ["-y", "@upstash/context7-mcp"],
          env: [{ name: "CTX_KEY", value: "v" }],
        },
      ],
    });
    expect(response.result).toMatchObject({
      sessionId: "s1",
      configOptions: expect.any(Array),
      availableCommands: [],
    });
    expect(relay.sessionCwds.get("s1")).toBe(WORKSPACE);
    expect(relay.collectSessionStatuses()).toEqual([
      { sessionId: "s1", status: "idle", updatedAt: expect.any(Number) },
    ]);
  });

  it("sends an empty server list when the client sends none", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    answer(upstream, "session/new", { sessionId: "s1" });
    const response = await client.request("session/new", { cwd: WORKSPACE });
    expect(response.error).toBeUndefined();
    expect(upstream.paramsOf("session/new")).toEqual({ cwd: WORKSPACE, mcpServers: [] });
  });

  it("surfaces the upstream's refusal with its own code and tracks nothing", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    refuse(upstream, "session/new", { code: -32602, message: "cwd does not exist" });

    const response = await client.request("session/new", { cwd: "/nope", mcpServers: [] });
    expect(response.error).toMatchObject({ code: -32602, message: "cwd does not exist" });
    expect(relay.collectSessionStatuses()).toEqual([]);
  });
});

describe("session/prompt (relay face)", () => {
  it("answers at insertion, runs one upstream prompt and reports the whole turn", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const sid = await newSession(client, upstream, "s1");
    const releases = holdPrompts(upstream);

    const response = await client.request("session/prompt", {
      sessionId: sid,
      prompt: text("hello"),
    });
    expect(response.result).toMatchObject({
      messageId: expect.any(String),
      _meta: { zcode: { delivery: "started" } },
    });
    const messageId = (response.result as { messageId: string }).messageId;
    // The turn starts one tick after the answer (so the answer is on the wire first).
    await until(() => expect(upstream.methods()).toContain("session/prompt"));
    expect(upstream.paramsOf("session/prompt")).toEqual({
      sessionId: sid,
      prompt: text("hello"),
    });
    expect(relay.busy()).toBe(true);

    // The stream reaches the client while the turn runs…
    upstream.push(sid, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Hi!" },
    });
    // …and the upstream's echo of the prompt is dropped: the relay reported it.
    upstream.push(sid, {
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "hello" },
    });
    await until(() =>
      expect(client.updateKinds(sid)).toEqual([
        "user_message",
        "state_update",
        "agent_message_chunk",
      ]),
    );

    releases[0]({ ok: true, result: { stopReason: "end_turn", usage: { inputTokens: 5 } } });
    await until(() => expect(client.updateKinds(sid)).toHaveLength(4));
    expect(relay.busy()).toBe(false);
    const updates = client.sessionUpdates(sid).map((p) => p.update);
    expect(updates).toEqual([
      { sessionUpdate: "user_message", messageId, content: text("hello") },
      { sessionUpdate: "state_update", state: "running" },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hi!" } },
      {
        sessionUpdate: "state_update",
        state: "idle",
        stopReason: "end_turn",
        usage: { inputTokens: 5 },
      },
    ]);
  });

  it("queues a second prompt behind the running one and runs it afterwards", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const sid = await newSession(client, upstream, "s1");
    const releases = holdPrompts(upstream);
    const promptCalls = (): number =>
      upstream.methods().filter((m) => m === "session/prompt").length;

    const first = await client.request("session/prompt", {
      sessionId: sid,
      prompt: text("one"),
    });
    await until(() => expect(promptCalls()).toBe(1));
    const second = await client.request("session/prompt", {
      sessionId: sid,
      prompt: text("two"),
    });
    expect(second.result).toMatchObject({
      _meta: { zcode: { delivery: "queued", position: 1 } },
    });
    expect(promptCalls()).toBe(1);
    expect(relay.busy()).toBe(true);

    releases[0](DONE);
    await until(() => expect(promptCalls()).toBe(2));
    expect(upstream.paramsOf("session/prompt", 1)).toEqual({
      sessionId: sid,
      prompt: text("two"),
    });
    // One `running` per turn started, one `idle` per turn ended.
    const states = (): string[] =>
      client
        .sessionUpdates(sid)
        .filter((p) => p.update.sessionUpdate === "state_update")
        .map((p) => String(p.update.state));
    await until(() => expect(states()).toEqual(["running", "idle", "running"]));

    releases[1](DONE);
    await until(() => expect(states()).toEqual(["running", "idle", "running", "idle"]));
    expect(relay.busy()).toBe(false);
    // Both inputs were reported at insertion, under the ids the client was answered.
    expect(
      client
        .sessionUpdates(sid)
        .filter((p) => p.update.sessionUpdate === "user_message")
        .map((p) => p.update.messageId),
    ).toEqual([
      (first.result as { messageId: string }).messageId,
      (second.result as { messageId: string }).messageId,
    ]);
  });

  it("a failed upstream prompt ends the turn with its error and a visible notice", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const sid = await newSession(client, upstream, "s1");
    refuse(upstream, "session/prompt", { code: 1301, message: "content blocked" });

    const response = await client.request("session/prompt", {
      sessionId: sid,
      prompt: text("hello"),
    });
    expect(response.error).toBeUndefined(); // the turn fails, not the request
    await until(() => expect(client.updateKinds(sid)).toHaveLength(4));
    expect(relay.busy()).toBe(false);
    expect(
      client
        .sessionUpdates(sid)
        .slice(-2)
        .map((p) => p.update),
    ).toEqual([
      {
        sessionUpdate: "notice",
        severity: "error",
        title: "Prompt failed",
        description: "[1301] content blocked",
      },
      {
        sessionUpdate: "state_update",
        state: "idle",
        stopReason: "error",
        error: { code: 1301, message: "content blocked" },
      },
    ]);
  });

  it("refuses an unknown session (-32002) and an empty prompt (-32602)", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const sid = await newSession(client, upstream, "s1");
    const unknown = await client.request("session/prompt", {
      sessionId: "nope",
      prompt: text("x"),
    });
    expect(unknown.error).toMatchObject({ code: -32002 });
    const empty = await client.request("session/prompt", { sessionId: sid, prompt: [] });
    expect(empty.error).toMatchObject({ code: -32602 });
    expect(upstream.methods()).not.toContain("session/prompt");
  });

  it("a prompt retried with the same idempotency key runs once", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const sid = await newSession(client, upstream, "s1");
    const releases = holdPrompts(upstream);

    const first = await client.request("session/prompt", {
      sessionId: sid,
      prompt: text("hello"),
      idempotencyKey: "k1",
    });
    const retry = await client.request("session/prompt", {
      sessionId: sid,
      prompt: text("hello"),
      idempotencyKey: "k1",
    });
    expect(retry.result).toEqual(first.result);
    await until(() =>
      expect(upstream.methods().filter((m) => m === "session/prompt")).toHaveLength(1),
    );
    releases[0](DONE);
  });
});

describe("session/cancel (relay face)", () => {
  it("drops queued prompts with a notice and stops the running one upstream", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const sid = await newSession(client, upstream, "s1");
    const releases = holdPrompts(upstream);
    await client.request("session/prompt", { sessionId: sid, prompt: text("one") });
    await client.request("session/prompt", { sessionId: sid, prompt: text("two") });
    await client.request("session/prompt", { sessionId: sid, prompt: text("three") });
    const cancels = (): number => upstream.sent.filter((f) => f.method === "session/cancel").length;

    client.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: sid } });
    await until(() =>
      expect(
        client.sessionUpdates(sid).filter((p) => p.update.sessionUpdate === "notice"),
      ).toHaveLength(1),
    );
    expect(
      client.sessionUpdates(sid).filter((p) => p.update.sessionUpdate === "notice")[0].update,
    ).toMatchObject({ severity: "warning", title: "Queued prompts discarded" });
    expect(cancels()).toBe(1);

    // The upstream acknowledges the stop; nothing queued runs after it.
    releases[0]({ ok: true, result: { stopReason: "cancelled" } });
    const stopReasons = (): unknown[] =>
      client
        .sessionUpdates(sid)
        .filter((p) => p.update.sessionUpdate === "state_update")
        .map((p) => p.update.stopReason);
    await until(() => expect(stopReasons()).toEqual([undefined, "cancelled"]));
    expect(relay.busy()).toBe(false);
    expect(upstream.methods().filter((m) => m === "session/prompt")).toHaveLength(1);

    // Nothing is running now: a second cancel does not reach the upstream.
    client.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: sid } });
    await sleep(20);
    expect(cancels()).toBe(1);
  });

  it("a cancel that lands before the prompt left stops it there: nothing reaches the upstream", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const sid = await newSession(client, upstream, "s1");
    const cancels = (): number => upstream.sent.filter((f) => f.method === "session/cancel").length;

    // Both frames leave in one tick: the cancel is handled inside the turn's own start,
    // before the prompt was sent. A cancel sent now would get there BEFORE the prompt.
    await Promise.all([
      client.send({
        jsonrpc: "2.0",
        id: 100,
        method: "session/prompt",
        params: { sessionId: sid, prompt: text("hi") },
      }),
      client.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: sid } }),
    ]);
    await until(() => expect(client.received.some((m) => m.id === 100)).toBe(true));
    // The client was told the turn started, so it is told how it ended.
    await until(() =>
      expect(client.updateKinds(sid)).toEqual(["user_message", "state_update", "state_update"]),
    );
    expect(client.sessionUpdates(sid)[2]?.update).toMatchObject({
      state: "idle",
      stopReason: "cancelled",
    });
    expect(upstream.methods()).not.toContain("session/prompt");
    expect(cancels()).toBe(0);
    expect(relay.busy()).toBe(false);
  });

  it("a forced close that catches a prompt before it left sends nothing upstream", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    answer(upstream, "session/list", {
      sessions: [{ sessionId: "c6", cwd: WORKSPACE, updatedAt: "2026-11-01T00:00:00.000Z" }],
    });
    await client.request("session/list", {});
    // A history replay in flight holds the prompt back — deterministically.
    const releases: Array<(result: UpstreamResult) => void> = [];
    upstream.responders.set(
      "session/load",
      () =>
        new Promise<UpstreamResult>((resolve) => {
          releases.push((result) => resolve(result));
        }),
    );
    const replaying = client.request("session/resume", {
      sessionId: "c6",
      cwd: WORKSPACE,
      replayFrom: { type: "start" },
    });
    await until(() => expect(releases).toHaveLength(1));
    await client.request("session/prompt", { sessionId: "c6", prompt: text("hi") });
    expect(relay.busy()).toBe(true);

    const closing = relay.closeSession("c6", { force: true });
    releases[0]({ ok: true, result: {} }); // the replay ends, the waiting prompt is let go
    await replaying;
    expect(await closing).toEqual({ aliases: ["c6"], terminate: expect.any(Object) });
    expect(upstream.methods()).not.toContain("session/prompt");
    expect(upstream.sent.filter((f) => f.method === "session/cancel")).toHaveLength(0);
    expect(upstream.methods()).toContain("session/close");
    expect(relay.busy()).toBe(false);
    expect(relay.collectSessionStatuses()).toEqual([]);
  });
});

describe("upstream asks (relay face)", () => {
  it("forwards a permission request to the client, answers the upstream, and tracks the state", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const sid = await newSession(client, upstream, "s1");
    const releases = holdPrompts(upstream);
    client.autoAnswer = () => ({ outcome: { outcome: "selected", optionId: "allow" } });

    await client.request("session/prompt", { sessionId: sid, prompt: text("delete it") });
    await until(() => expect(upstream.methods()).toContain("session/prompt"));
    upstream.ask(7, "session/request_permission", {
      sessionId: sid,
      toolCall: { title: "Delete a file" },
      options: [{ optionId: "allow", name: "Allow", kind: "allow" }],
    });
    await until(() =>
      expect(upstream.replies()).toEqual([
        { id: 7, result: { outcome: { outcome: "selected", optionId: "allow" } } },
      ]),
    );
    expect(client.asked.map((a) => a.method)).toEqual(["session/request_permission"]);
    // The registry's V2 handle projects the request (a permission ask gains its title).
    expect(client.asked[0]?.params).toMatchObject({ sessionId: sid, title: "Delete a file" });
    await until(() =>
      expect(
        client
          .sessionUpdates(sid)
          .filter((p) => p.update.sessionUpdate === "state_update")
          .map((p) => p.update.state),
      ).toEqual(["running", "requires_action", "running"]),
    );
    releases[0](DONE);
  });

  it("holds an ask while nobody is attached, then re-asks the client that resumes", async () => {
    const { relay, upstream } = await startRelay();
    const sid = "s1";
    upstream.ask(7, "session/request_permission", {
      sessionId: sid,
      toolCall: { title: "Write a file" },
      options: [],
    });
    await sleep(10);
    expect(upstream.replies()).toEqual([]); // not declined: it waits

    const client = await connect(relay);
    client.autoAnswer = () => ({ outcome: { outcome: "cancelled" } });
    await newSession(client, upstream, "other");
    answer(upstream, "session/resume", {});
    await client.request("session/resume", { sessionId: sid, cwd: WORKSPACE });
    await until(() =>
      expect(upstream.replies()).toEqual([
        { id: 7, result: { outcome: { outcome: "cancelled" } } },
      ]),
    );
  });

  it("refuses an upstream request the relay does not forward", async () => {
    const { relay, upstream } = await startRelay();
    await connect(relay);
    upstream.ask(8, "fs/read_text_file", { sessionId: "s1", path: "/etc/hosts" });
    await until(() =>
      expect(upstream.replies()).toEqual([
        { id: 8, error: { code: -32601, message: "bridge unsupported: fs/read_text_file" } },
      ]),
    );
  });
});

describe("session/set_config_option (relay face)", () => {
  it("translates the v2 option onto the v1 wire shape", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const sid = await newSession(client, upstream, "s1");
    answer(upstream, "session/set_config_option", { configOptions: [] });

    const id = await client.request("session/set_config_option", {
      sessionId: sid,
      configId: "model",
      type: "id",
      value: "glm-5",
    });
    expect(id.error).toBeUndefined();
    const bool = await client.request("session/set_config_option", {
      sessionId: sid,
      configId: "autoApprove",
      type: "boolean",
      value: true,
    });
    expect(bool.result).toEqual({ configOptions: [] });

    expect(upstream.paramsOf("session/set_config_option", 0)).toEqual({
      sessionId: sid,
      configId: "model",
      value: "glm-5", // ACP v1 takes an id as the bare string — no `type: "id"`
    });
    expect(upstream.paramsOf("session/set_config_option", 1)).toEqual({
      sessionId: sid,
      configId: "autoApprove",
      type: "boolean", // the boolean form is shared
      value: true,
    });
  });

  it("surfaces the engine's refusal", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const sid = await newSession(client, upstream, "s1");
    refuse(upstream, "session/set_config_option", { code: -32602, message: "unknown option" });
    const response = await client.request("session/set_config_option", {
      sessionId: sid,
      configId: "nope",
      type: "id",
      value: "x",
    });
    expect(response.error).toMatchObject({ code: -32602, message: "unknown option" });
  });
});

describe("RemoteBridgeTarget basics", () => {
  it("names its workspace and engine", async () => {
    const { relay } = await startRelay();
    expect(relay.backendKind).toBe("antigravity");
    expect(relay.workspaceLabel()).toBe(WORKSPACE);
    expect(relay.projectCwd()).toBe(WORKSPACE);
    expect(await relay.collectAdvertisedSessions()).toEqual([]);
    expect(relay.busy()).toBe(false);
  });
});

it("FULL_CAPS stays the superset the relay can gate on", () => {
  // A flag dropped from the fixture would silently un-gate the tests above.
  expect(FULL_CAPS.agentCapabilities.sessionCapabilities).toEqual({
    list: {},
    resume: {},
    close: {},
    fork: {},
    delete: {},
    title: {},
  });
});
