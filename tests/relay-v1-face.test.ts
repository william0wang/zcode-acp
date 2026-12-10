/**
 * The Relay Bridge's V1 face: the same relay as relay-server.test.ts drives,
 * spoken to the way an ACP v1 editor does (2026-12-05) — answered at turn end,
 * no V2-only update kind, the upstream's v1 methods passed through verbatim,
 * an operation offered exactly when its route exists.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import { messages } from "../src/i18n.js";
import { watchHostedIdle } from "../src/relay/run.js";
import { HOST_CLIENT_NAME } from "../src/relay/hosted-relay.js";
import type { UpstreamResult } from "../src/relay/upstream.js";
import { AGENT_INFO } from "../src/utils.js";
import {
  answer,
  connect,
  connectV1,
  FakeUpstream,
  FULL_CAPS,
  newSession,
  newSessionV1,
  open,
  refuse,
  startRelay,
  until,
  V1_INITIALIZE,
  WORKSPACE,
} from "./relay-helpers.js";
import { TestClient } from "./v2-helpers.js";

type Msg = Record<string, unknown>;

const text = (value: string): Array<Record<string, unknown>> => [{ type: "text", text: value }];
const chunk = (value: string): Record<string, unknown> => ({
  sessionUpdate: "agent_message_chunk",
  content: { type: "text", text: value },
});

const DONE: UpstreamResult = { ok: true, result: { stopReason: "end_turn" } };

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

let nextId = 1000;

/**
 * A request the test does not want to time out on: sent, then awaited for as
 * long as the test drives the turn (TestClient.request bounds its own wait).
 */
async function slowRequest(client: TestClient, method: string, params: unknown): Promise<Msg> {
  const id = nextId++;
  await client.send({ jsonrpc: "2.0", id, method, params });
  await vi.waitFor(() => expect(client.received.some((m) => m.id === id)).toBe(true), {
    timeout: 5_000,
  });
  return client.received.find((m) => m.id === id)!;
}

const cancel = (client: TestClient, sessionId: string): Promise<void> =>
  client.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("the V1 face: handshake", () => {
  it("answers protocolVersion 1 with the engine's declaration and the engine named in agentInfo", async () => {
    const { relay } = await startRelay();
    const client = await connectV1(relay);
    expect(client.received[0]!.result).toEqual({
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: {
          list: {},
          resume: {},
          close: {},
          fork: {},
          delete: {},
          title: {},
        },
        promptCapabilities: { image: {} },
        // The engine's own declaration, stdio transport included.
        mcpCapabilities: { stdio: {}, http: {} },
      },
      agentInfo: {
        name: AGENT_INFO.name,
        title: AGENT_INFO.title,
        version: AGENT_INFO.version,
        _meta: { engine: { kind: "antigravity", label: "Antigravity" } },
      },
    });
  });

  it("offers an operation exactly when its route exists", async () => {
    const { relay, upstream } = await startRelay({
      ok: true,
      result: { protocolVersion: 1, agentCapabilities: {} },
    });
    const client = await connectV1(relay);
    expect((client.received[0]!.result as Msg)["agentCapabilities"]).toEqual({
      sessionCapabilities: { close: {} },
    });
    for (const method of [
      "session/load",
      "session/resume",
      "session/fork",
      "session/set_title",
      "session/delete",
      "authenticate",
    ]) {
      const response = await client.request(method, { sessionId: "s1", cwd: WORKSPACE });
      expect(response.error, method).toMatchObject({ code: -32601 });
    }
    expect(upstream.methods()).toEqual(["initialize"]);
    // The close is the relay's own: served whatever the engine declares.
    expect((await client.request("session/close", { sessionId: "s1" })).result).toEqual({});
  });

  it("rewrites a malformed upstream value to what the routes really do", async () => {
    const { relay, upstream } = await startRelay({
      ok: true,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: {},
          sessionCapabilities: { list: true, resume: "yes", title: {}, status: {} },
          promptCapabilities: { image: {} },
        },
        authMethods: [{ id: "oauth", name: "OAuth" }],
      },
    });
    const client = await connectV1(relay);
    expect((client.received[0]!.result as Msg)["agentCapabilities"]).toEqual({
      loadSession: true,
      sessionCapabilities: { list: {}, resume: {}, title: {}, close: {} },
      promptCapabilities: { image: {} },
    });
    // A strict client chokes on none of it, and a route is behind each key.
    answer(upstream, "session/load", {});
    expect(
      (await client.request("session/load", { sessionId: "s1", cwd: WORKSPACE })).error,
    ).toBeUndefined();
    expect(
      (await client.request("session/resume", { sessionId: "s1", cwd: WORKSPACE })).error,
    ).toBeUndefined();
    expect(
      (await client.request("session/fork", { sessionId: "s1", cwd: WORKSPACE })).error,
    ).toMatchObject({
      code: -32601,
    });
  });

  it("passes the agent's own sign-in through, verbatim", async () => {
    const { relay, upstream } = await startRelay({
      ok: true,
      result: { ...FULL_CAPS, authMethods: [{ id: "oauth", name: "OAuth" }] },
    });
    const client = await connectV1(relay);
    expect((client.received[0]!.result as Msg)["authMethods"]).toEqual([
      { id: "oauth", name: "OAuth" },
    ]);
    answer(upstream, "authenticate", {});
    expect(await client.request("authenticate", { methodId: "oauth" })).toMatchObject({
      result: {},
    });
    expect(upstream.paramsOf("authenticate")).toEqual({ methodId: "oauth" });

    refuse(upstream, "authenticate", { code: -32000, message: "browser could not open" });
    expect((await client.request("authenticate", { methodId: "oauth" })).error).toEqual({
      code: -32000,
      message: "browser could not open",
    });
  });
});

describe("the V1 face: session/new", () => {
  it("forwards the workspace and the MCP servers as they came, and nothing of the client's _meta", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connectV1(relay);
    const legacyEntry = {
      name: "ctx7",
      command: "npx",
      args: ["-y", "@upstash/context7-mcp"],
      env: { CTX_KEY: "v" },
    };
    answer(upstream, "session/new", { sessionId: "s1", modes: { currentModeId: "code" } });
    const response = await client.request("session/new", {
      cwd: WORKSPACE,
      mcpServers: [legacyEntry],
      _meta: { zcode: { intent: "auto" } },
    });
    expect(response.result).toEqual({ sessionId: "s1", modes: { currentModeId: "code" } });
    expect(upstream.paramsOf("session/new")).toEqual({ cwd: WORKSPACE, mcpServers: [legacyEntry] });

    const pairEntry = {
      name: "ctx7",
      command: "npx",
      args: [],
      env: [{ name: "CTX_KEY", value: "v" }],
    };
    await client.request("session/new", { cwd: WORKSPACE, mcpServers: [pairEntry] });
    expect(upstream.paramsOf("session/new", 1)).toEqual({
      cwd: WORKSPACE,
      mcpServers: [pairEntry],
    });
  });

  it("sends an empty list when the client sent none, and passes an upstream refusal through", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connectV1(relay);
    answer(upstream, "session/new", { sessionId: "s1" });
    expect((await client.request("session/new", { cwd: WORKSPACE })).result).toEqual({
      sessionId: "s1",
    });
    expect(upstream.paramsOf("session/new")).toEqual({ cwd: WORKSPACE, mcpServers: [] });

    refuse(upstream, "session/new", { code: -32603, message: "no provider configured" });
    expect((await client.request("session/new", { cwd: WORKSPACE, mcpServers: [] })).error).toEqual(
      {
        code: -32603,
        message: "no provider configured",
      },
    );
  });
});

describe("the V1 face: session/prompt", () => {
  it("answers when the turn ends, with the upstream's answer after its last chunk", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connectV1(relay);
    const releases = holdPrompts(upstream);
    const sid = await newSessionV1(client, upstream, "s1");

    const pending = slowRequest(client, "session/prompt", {
      sessionId: sid,
      prompt: text("hello"),
    });
    await until(() => expect(releases).toHaveLength(1));
    expect(upstream.paramsOf("session/prompt")).toMatchObject({
      sessionId: sid,
      prompt: text("hello"),
    });
    upstream.push(sid, chunk("Hel"));
    upstream.push(sid, chunk("lo"));
    releases[0]!({ ok: true, result: { stopReason: "end_turn", usage: { inputTokens: 3 } } });

    const response = await pending;
    // The upstream's answer, plus the relay's LLM-only clock (ADR-0037).
    expect(response.result).toEqual({
      stopReason: "end_turn",
      usage: { inputTokens: 3 },
      _meta: { zcode: { usage: { llmMs: expect.any(Number) } } },
    });
    const at = (pred: (m: Msg) => boolean): number => client.received.findIndex(pred);
    expect(at((m) => m.id === response.id)).toBeGreaterThan(
      at(
        (m) =>
          (m.params as { update?: Msg } | undefined)?.update?.sessionUpdate ===
          "agent_message_chunk",
      ),
    );
    // Its own message it rendered already; v1 has no state snapshot to show.
    expect(client.updateKinds(sid)).toEqual(["agent_message_chunk", "agent_message_chunk"]);
  });

  it("echoes the user's row to every other connection but the sender", async () => {
    const { relay, upstream } = await startRelay();
    const sender = await connectV1(relay);
    const other = await connectV1(relay);
    const releases = holdPrompts(upstream);
    const sid = await newSessionV1(sender, upstream, "s1");

    const pending = slowRequest(sender, "session/prompt", {
      sessionId: sid,
      prompt: text("hello"),
    });
    await until(() => expect(releases).toHaveLength(1));
    expect(sender.updateKinds(sid)).toEqual([]);
    expect(other.updateKinds(sid)).toEqual(["user_message_chunk"]);
    expect(other.sessionUpdates(sid)[0]!.update).toMatchObject({ content: { text: "hello" } });

    releases[0]!(DONE);
    await pending;
  });

  it("runs one prompt at a time: the second waits for the first turn to end", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connectV1(relay);
    const releases = holdPrompts(upstream);
    const sid = await newSessionV1(client, upstream, "s1");

    const first = slowRequest(client, "session/prompt", { sessionId: sid, prompt: text("one") });
    const second = slowRequest(client, "session/prompt", { sessionId: sid, prompt: text("two") });
    await until(() => expect(releases).toHaveLength(1));
    expect(upstream.calls.filter((c) => c.method === "session/prompt")).toHaveLength(1);

    releases[0]!(DONE);
    await first;
    await until(() => expect(releases).toHaveLength(2));
    expect(upstream.paramsOf("session/prompt", 1).prompt).toEqual(text("two"));
    releases[1]!(DONE);
    await second;
  });

  it("reports a failed turn as the upstream's error, and in the transcript too", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connectV1(relay);
    const releases = holdPrompts(upstream);
    const sid = await newSessionV1(client, upstream, "s1");

    const pending = slowRequest(client, "session/prompt", {
      sessionId: sid,
      prompt: text("hello"),
    });
    await until(() => expect(releases).toHaveLength(1));
    releases[0]!({
      ok: false,
      error: { code: -32000, message: "Authentication required", data: { kind: "auth" } },
    });

    expect((await pending).error).toEqual({
      code: -32000,
      message: "Authentication required",
      data: { kind: "auth" },
    });
    // No `session.notices` advertised: the reason arrives as an agent chunk.
    expect(client.sessionUpdates(sid).at(-1)!.update).toMatchObject({
      sessionUpdate: "agent_message_chunk",
      content: { text: "Prompt failed\n[-32000] Authentication required" },
    });
  });

  it("keeps the notice kind for a client that advertised session.notices", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connectV1(relay, {
      ...V1_INITIALIZE,
      clientCapabilities: { session: { notices: {} } },
    });
    const releases = holdPrompts(upstream);
    const sid = await newSessionV1(client, upstream, "s1");

    const pending = slowRequest(client, "session/prompt", {
      sessionId: sid,
      prompt: text("hello"),
    });
    await until(() => expect(releases).toHaveLength(1));
    releases[0]!({ ok: false, error: { code: -32000, message: "Authentication required" } });
    await pending;
    expect(client.sessionUpdates(sid).at(-1)!.update).toMatchObject({
      sessionUpdate: "notice",
      severity: "error",
      title: "Prompt failed",
    });
  });

  it("refuses an empty prompt and a session it does not hold", async () => {
    const { relay } = await startRelay();
    const client = await connectV1(relay);
    const sid = await newSessionV1(client, relay.upstream!, "s1");
    expect(
      (await client.request("session/prompt", { sessionId: sid, prompt: [] })).error,
    ).toMatchObject({
      code: -32602,
    });
    expect(
      (await client.request("session/prompt", { sessionId: "nope", prompt: text("x") })).error,
    ).toMatchObject({
      code: -32002,
    });
  });

  it("cancel reaches the upstream for a prompt in flight, and the turn ends cancelled", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connectV1(relay);
    const releases = holdPrompts(upstream);
    const sid = await newSessionV1(client, upstream, "s1");

    const pending = slowRequest(client, "session/prompt", {
      sessionId: sid,
      prompt: text("hello"),
    });
    await until(() => expect(releases).toHaveLength(1));
    await cancel(client, sid);
    await until(() =>
      expect(upstream.sent).toContainEqual({
        method: "session/cancel",
        params: { sessionId: sid },
      }),
    );
    releases[0]!({ ok: true, result: { stopReason: "cancelled" } });
    expect((await pending).result).toEqual({ stopReason: "cancelled" });
  });

  it("a cancelled prompt request means the same as session/cancel for the turn", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connectV1(relay);
    const releases = holdPrompts(upstream);
    const sid = await newSessionV1(client, upstream, "s1");

    // Some hosts cancel the request itself instead of sending `session/cancel`.
    const id = nextId++;
    await client.send({
      jsonrpc: "2.0",
      id,
      method: "session/prompt",
      params: { sessionId: sid, prompt: text("hello") },
    });
    await until(() => expect(releases).toHaveLength(1));
    await client.send({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: id } });
    await until(() =>
      expect(upstream.sent).toContainEqual({
        method: "session/cancel",
        params: { sessionId: sid },
      }),
    );
    releases[0]!({ ok: true, result: { stopReason: "cancelled" } });
    await vi.waitFor(() => expect(client.received.some((m) => m.id === id)).toBe(true));
    expect(client.received.find((m) => m.id === id)!.result).toEqual({ stopReason: "cancelled" });
  });

  it("forwards the upstream's permission ask verbatim and returns the client's answer", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connectV1(relay);
    client.autoAnswer = () => ({ outcome: { outcome: "selected", optionId: "allow" } });
    const releases = holdPrompts(upstream);
    const sid = await newSessionV1(client, upstream, "s1");

    const pending = slowRequest(client, "session/prompt", {
      sessionId: sid,
      prompt: text("hello"),
    });
    await until(() => expect(releases).toHaveLength(1));
    const ask = {
      sessionId: sid,
      toolCall: { toolCallId: "t1", title: "bash", kind: "execute", status: "pending" },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    };
    upstream.ask(7, "session/request_permission", ask);
    await until(() => expect(client.asked).toHaveLength(1));
    expect(client.asked[0]!.method).toBe("session/request_permission");
    expect(client.asked[0]!.params).toEqual(ask);
    await until(() =>
      expect(upstream.replies()).toContainEqual({
        id: 7,
        result: { outcome: { outcome: "selected", optionId: "allow" } },
      }),
    );
    releases[0]!(DONE);
    await pending;
  });

  const form = (sessionId: string): Record<string, unknown> => ({
    sessionId,
    mode: "form",
    message: "Which?",
    requestedSchema: {
      type: "object",
      properties: { q_0: { type: "string", title: "Which?", oneOf: [{ const: "a", title: "a" }] } },
      required: [],
    },
  });

  it("an upstream's form reaches the V2 app and an editor only on its own word", async () => {
    const { relay, upstream } = await startRelay();
    const app = await connect(relay);
    const plain = await connectV1(relay);
    const declared = await connectV1(relay, {
      ...V1_INITIALIZE,
      clientCapabilities: { fs: {}, terminal: false, elicitation: { form: {} } },
    });
    plain.autoAnswer = () => ({ action: "cancel" });
    declared.autoAnswer = () => ({ action: "accept", content: { q_0: "a" } });
    const releases = holdPrompts(upstream);
    const sid = await newSessionV1(plain, upstream, "s1");

    const pending = slowRequest(plain, "session/prompt", {
      sessionId: sid,
      prompt: text("hello"),
    });
    await until(() => expect(releases).toHaveLength(1));
    const ask = form(sid);
    upstream.ask(8, "elicitation/create", ask);
    await until(() =>
      expect(upstream.replies()).toContainEqual({
        id: 8,
        result: { action: "accept", content: { q_0: "a" } },
      }),
    );
    expect(declared.asked.map((a) => [a.method, a.params])).toEqual([["elicitation/create", ask]]);
    // A V2 holder declares the form and needs no word for it.
    expect(app.asked.map((a) => [a.method, a.params])).toEqual([["elicitation/create", ask]]);
    // An editor that declared nothing is never sent what it cannot take.
    expect(plain.asked).toEqual([]);
    releases[0]!(DONE);
    await pending;
  });

  it("an upstream's form with nobody able to take it fails at once, and nobody is asked", async () => {
    const { relay, upstream } = await startRelay();
    const plain = await connectV1(relay);
    const releases = holdPrompts(upstream);
    const sid = await newSessionV1(plain, upstream, "s1");

    const pending = slowRequest(plain, "session/prompt", {
      sessionId: sid,
      prompt: text("hello"),
    });
    await until(() => expect(releases).toHaveLength(1));
    upstream.ask(9, "elicitation/create", form(sid));
    // Not held for a client that can answer: none is coming (the default
    // timeout is "forever").
    await until(() =>
      expect(upstream.replies()).toContainEqual({
        id: 9,
        error: { code: -32601, message: "no attached client can answer an elicitation" },
      }),
    );
    expect(plain.asked).toEqual([]);
    releases[0]!(DONE);
    await pending;
  });
});

describe("the V1 face: load, resume, list", () => {
  it("replays to the loading connection alone, and adds no replay marker", async () => {
    const { relay, upstream } = await startRelay();
    const loader = await connectV1(relay);
    const other = await connectV1(relay);
    upstream.responders.set("session/load", () => {
      upstream.push("s1", chunk("old 1\n"));
      upstream.push("s1", chunk("old 2\n"));
      return { ok: true, result: { configOptions: [] } };
    });

    const response = await loader.request("session/load", {
      sessionId: "s1",
      cwd: WORKSPACE,
      mcpServers: [],
    });
    expect(response.result).toEqual({ configOptions: [] });
    expect(upstream.paramsOf("session/load")).toEqual({
      sessionId: "s1",
      cwd: WORKSPACE,
      mcpServers: [],
    });
    expect(loader.updateKinds("s1")).toEqual(["agent_message_chunk", "agent_message_chunk"]);
    expect(other.updateKinds("s1")).toEqual([]);

    // The load answered: what follows is live, and everyone's.
    upstream.push("s1", chunk("new"));
    await until(() => expect(other.updateKinds("s1")).toEqual(["agent_message_chunk"]));
    expect(loader.updateKinds("s1")).toHaveLength(3);
  });

  it("never loads over a streaming prompt: the client attaches without the history", async () => {
    const { relay, upstream } = await startRelay();
    const driver = await connectV1(relay);
    const releases = holdPrompts(upstream);
    const sid = await newSessionV1(driver, upstream, "s1");
    const pending = slowRequest(driver, "session/prompt", { sessionId: sid, prompt: text("go") });
    await until(() => expect(releases).toHaveLength(1));

    const joiner = await connectV1(relay);
    expect(
      (await joiner.request("session/load", { sessionId: sid, cwd: WORKSPACE, mcpServers: [] }))
        .result,
    ).toEqual({});
    expect(upstream.methods()).not.toContain("session/load");
    expect(joiner.sessionUpdates(sid).at(-1)!.update).toMatchObject({
      sessionUpdate: "agent_message_chunk",
    });
    expect((joiner.sessionUpdates(sid).at(-1)!.update.content as { text: string }).text).toMatch(
      /^History not replayed\nA turn is running on this conversation\./,
    );

    releases[0]!(DONE);
    await pending;
  });

  it("resumes an open session without a second upstream call", async () => {
    const { relay, upstream } = await startRelay();
    const first = await connectV1(relay);
    const sid = await newSessionV1(first, upstream, "s1");
    const second = await connectV1(relay);
    expect(
      await second.request("session/resume", { sessionId: sid, cwd: WORKSPACE, mcpServers: [] }),
    ).toMatchObject({
      result: {},
    });
    expect(upstream.methods()).toEqual(["initialize", "session/new"]);
  });

  it("lists the workspace's sessions newest first, and refuses a cursor it did not mint", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connectV1(relay);
    answer(upstream, "session/list", {
      sessions: [
        { sessionId: "a", cwd: WORKSPACE, title: "Old", updatedAt: "2026-01-01T00:00:00Z" },
        { sessionId: "b", cwd: WORKSPACE, title: "New", updatedAt: "2026-06-01T00:00:00Z" },
        { sessionId: "far", cwd: "/elsewhere/project", title: "Another project" },
      ],
    });
    const response = await client.request("session/list", { cwd: WORKSPACE });
    expect(response.result).toEqual({
      sessions: [
        {
          sessionId: "b",
          cwd: WORKSPACE,
          title: "New",
          updatedAt: "2026-06-01T00:00:00Z",
          archived: false,
        },
        {
          sessionId: "a",
          cwd: WORKSPACE,
          title: "Old",
          updatedAt: "2026-01-01T00:00:00Z",
          archived: false,
        },
      ],
    });
    expect((await client.request("session/list", { cursor: "page_2" })).error).toMatchObject({
      code: -32602,
    });
  });

  it("keeps a closed conversation retired on an automatic attach, and reopens it for a person", async () => {
    const { relay, upstream } = await startRelay();
    answer(upstream, "session/load", {});
    const owner = await connectV1(relay);
    const sid = await newSessionV1(owner, upstream, "s1");
    expect(await owner.request("session/close", { sessionId: sid })).toMatchObject({
      result: { _meta: { zcode: { retired: true } } },
    });

    const auto = await connectV1(relay);
    expect(
      await auto.request("session/load", {
        sessionId: sid,
        cwd: WORKSPACE,
        mcpServers: [],
        _meta: { zcode: { intent: "auto" } },
      }),
    ).toMatchObject({ result: { _meta: { zcode: { sessionClosed: true } } } });
    expect(await relay.collectAdvertisedSessions()).toEqual([]);

    const person = await connectV1(relay);
    await person.request("session/load", { sessionId: sid, cwd: WORKSPACE, mcpServers: [] });
    expect((await relay.collectAdvertisedSessions()).map((s) => s.sessionId)).toEqual([sid]);
  });
});

describe("the V1 face: close", () => {
  it("ends only the closing connection's view while another connection holds the session", async () => {
    const { relay, upstream } = await startRelay();
    answer(upstream, "session/load", {});
    const first = await connectV1(relay);
    const sid = await newSessionV1(first, upstream, "s1");
    const second = await connectV1(relay);
    await second.request("session/load", { sessionId: sid, cwd: WORKSPACE, mcpServers: [] });

    expect((await first.request("session/close", { sessionId: sid })).result).toEqual({});
    upstream.push(sid, chunk("still live"));
    await until(() => expect(second.updateKinds(sid)).toContain("agent_message_chunk"));
    expect(first.updateKinds(sid)).toEqual([]);

    // A load reopens the view — and goes to the upstream, the session being open.
    await first.request("session/load", { sessionId: sid, cwd: WORKSPACE, mcpServers: [] });
    upstream.push(sid, chunk("again"));
    await until(() => expect(first.updateKinds(sid)).toEqual(["agent_message_chunk"]));
  });
});

describe("the V1 face: pass-through methods", () => {
  it("forwards set_mode, set_config_option, set_title and fork verbatim", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connectV1(relay);
    const sid = await newSessionV1(client, upstream, "s1");

    answer(upstream, "session/set_mode", {});
    expect(
      await client.request("session/set_mode", { sessionId: sid, modeId: "code" }),
    ).toMatchObject({
      result: {},
    });
    expect(upstream.paramsOf("session/set_mode")).toEqual({ sessionId: sid, modeId: "code" });

    const option = { id: "model", name: "Model", currentValue: "gpt" } as const;
    answer(upstream, "session/set_config_option", { configOptions: [option] });
    expect(
      await client.request("session/set_config_option", {
        sessionId: sid,
        configId: "model",
        value: "claude",
      }),
    ).toMatchObject({ result: { configOptions: [option] } });
    expect(upstream.paramsOf("session/set_config_option")).toEqual({
      sessionId: sid,
      configId: "model",
      value: "claude",
    });

    answer(upstream, "session/set_title", {});
    expect(
      await client.request("session/set_title", { sessionId: sid, title: "Refactor" }),
    ).toMatchObject({
      result: { title: "Refactor" },
    });
    expect(upstream.paramsOf("session/set_title")).toEqual({ sessionId: sid, title: "Refactor" });

    answer(upstream, "session/fork", { sessionId: "forked" });
    expect(
      await client.request("session/fork", {
        sessionId: sid,
        cwd: WORKSPACE,
        mcpServers: [],
        _meta: { zcode: { intent: "auto" } },
      }),
    ).toMatchObject({ result: { sessionId: "forked" } });
    expect(upstream.paramsOf("session/fork")).toEqual({
      sessionId: sid,
      cwd: WORKSPACE,
      mcpServers: [],
    });
    // The fork is the bridge's to prompt, like any session it opened.
    answer(upstream, "session/prompt", { stopReason: "end_turn" });
    expect(
      (await client.request("session/prompt", { sessionId: "forked", prompt: text("hi") })).result,
    ).toEqual({
      stopReason: "end_turn",
    });
  });

  it("deletes a stored session through the upstream, refuses a live one, and maps a refusal", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connectV1(relay);
    const sid = await newSessionV1(client, upstream, "s1");
    // A session with activity on this bridge is not deleted from under it.
    expect((await client.request("session/delete", { sessionId: sid })).error).toMatchObject({
      code: 409,
      message: "session is live — stop or close it first",
    });
    expect(upstream.methods()).not.toContain("session/delete");

    answer(upstream, "session/list", { sessions: [{ sessionId: "old", cwd: WORKSPACE }] });
    await client.request("session/list", { cwd: WORKSPACE });
    answer(upstream, "session/delete", {});
    expect(await client.request("session/delete", { sessionId: "old" })).toMatchObject({
      result: {},
    });
    expect(upstream.paramsOf("session/delete")).toEqual({ sessionId: "old" });

    // A refusal rides the hub route's outcome shape: 502, the upstream's
    // code in the message (the V2 face's mapping, shared).
    refuse(upstream, "session/delete", { code: -32003, message: "not allowed" });
    expect((await client.request("session/delete", { sessionId: "old" })).error).toEqual({
      code: 502,
      message: "[-32003] not allowed",
    });
  });
});

describe("two faces on one relay", () => {
  it("a V1 editor and a V2 app watch the same turn, each in its own update kinds", async () => {
    const { relay, upstream } = await startRelay();
    const app = await connect(relay);
    const editor = await connectV1(relay);
    const releases = holdPrompts(upstream);
    const sid = await newSession(app, upstream, "s1");

    const pending = slowRequest(editor, "session/prompt", {
      sessionId: sid,
      prompt: text("hello"),
    });
    await until(() => expect(releases).toHaveLength(1));
    upstream.push(sid, chunk("Hi"));
    releases[0]!(DONE);
    await pending;

    expect(editor.updateKinds(sid)).toEqual(["agent_message_chunk"]);
    expect(app.updateKinds(sid)).toContain("agent_message_chunk");
    expect(app.updateKinds(sid)).toContain("state_update");
    // The V2 app gets the user's row in its own kind — the editor's echo rule
    // is the editor's alone.
    expect(app.updateKinds(sid)).toContain("user_message");
    expect(app.sessionUpdates(sid).some((p) => p.update.sessionUpdate === "replay_complete")).toBe(
      false,
    );
  });

  it("a compaction row and a fork cursor reach a V1 editor only on its own word; the V2 app needs none", async () => {
    const { relay, upstream } = await startRelay();
    const app = await connect(relay);
    const plain = await connectV1(relay);
    const declared = await connectV1(relay, {
      ...V1_INITIALIZE,
      clientCapabilities: { session: { compaction: {}, cursors: {} } },
    });
    const releases = holdPrompts(upstream);
    const sid = await newSession(app, upstream, "s1");

    await app.request("session/prompt", { sessionId: sid, prompt: text("hello") });
    await until(() => expect(releases).toHaveLength(1));
    const compaction = {
      sessionUpdate: "compaction_update",
      compactionId: "compact_1",
      status: "in_progress",
    };
    const cursor = {
      sessionUpdate: "cursor_update",
      cursorId: "after:pi-entry-1",
      anchor: { type: "user_message", messageId: "m1", position: "after" },
      capabilities: { fork: {} },
    };
    // A live user row is the relay's own report (dropped when the upstream
    // echoes it); a replayed one is history and keeps the id its cursor names.
    upstream.push(sid, compaction);
    upstream.push(sid, cursor);
    await until(() =>
      expect(declared.updateKinds(sid)).toEqual([
        "user_message_chunk",
        "compaction_update",
        "cursor_update",
      ]),
    );
    // V2 holders need no capability: the app got both, as they came.
    expect(app.sessionUpdates(sid).map((p) => p.update)).toContainEqual(compaction);
    expect(app.sessionUpdates(sid).map((p) => p.update)).toContainEqual(cursor);
    expect(declared.sessionUpdates(sid).map((p) => p.update)).toContainEqual(cursor);
    // An editor that declared neither is never sent what it cannot take: the
    // cursor is dropped, and the compaction still reaches it, as text.
    await until(() =>
      expect(plain.updateKinds(sid)).toEqual(["user_message_chunk", "agent_message_chunk"]),
    );
    expect(plain.sessionUpdates(sid)[1]!.update).toEqual(chunk(messages().compactionStarted));
    releases[0]!(DONE);
    await until(() => expect(relay.busy()).toBe(false));
  });

  it("a compaction a V1 editor cannot take as a row reaches it as text, each status its own line", async () => {
    const { relay, upstream } = await startRelay();
    const app = await connect(relay);
    const plain = await connectV1(relay);
    const told = await connectV1(relay, {
      ...V1_INITIALIZE,
      clientCapabilities: { session: { notices: {} } },
    });
    const releases = holdPrompts(upstream);
    const sid = await newSession(app, upstream, "s1");

    await app.request("session/prompt", { sessionId: sid, prompt: text("hello") });
    await until(() => expect(releases).toHaveLength(1));
    const row = (status: string, more: Msg = {}): Msg => ({
      sessionUpdate: "compaction_update",
      compactionId: "compact_1",
      status,
      ...more,
    });
    const rows = [
      row("in_progress"),
      row("completed", { summary: [{ type: "text", text: "what was said before" }] }),
      row("failed", { error: "disk full" }),
      row("cancelled"),
    ];
    for (const update of rows) upstream.push(sid, update);
    await until(() => expect(told.updateKinds(sid)).toHaveLength(5));
    await until(() => expect(plain.updateKinds(sid)).toHaveLength(5));
    await until(() =>
      expect(
        app.sessionUpdates(sid).filter((p) => p.update["sessionUpdate"] === "compaction_update"),
      ).toHaveLength(4),
    );
    const compactions = (client: TestClient): Msg[] =>
      client
        .sessionUpdates(sid)
        .slice(1)
        .map((p) => p.update);
    // As an agent message: a notice may go only to a client that asked for one.
    expect(compactions(plain)).toEqual([
      chunk(messages().compactionStarted),
      chunk(messages().compactionDone),
      chunk(messages().compactionFailed("disk full")),
      chunk(messages().compactionCancelled),
    ]);
    // A `session.notices` advertiser gets the notice itself. The summary stays
    // with the row: it is a card's, not a transcript's.
    expect(compactions(told)).toEqual([
      { sessionUpdate: "notice", severity: "info", title: messages().compactionStarted },
      { sessionUpdate: "notice", severity: "info", title: messages().compactionDone },
      {
        sessionUpdate: "notice",
        severity: "error",
        title: messages().compactionFailed("disk full"),
      },
      { sessionUpdate: "notice", severity: "warning", title: messages().compactionCancelled },
    ]);
    // The app needs no word for it: the rows as they came.
    expect(
      app
        .sessionUpdates(sid)
        .filter((p) => p.update["sessionUpdate"] === "compaction_update")
        .map((p) => p.update),
    ).toEqual(rows);
    releases[0]!(DONE);
    await until(() => expect(relay.busy()).toBe(false));
  });

  it("a replayed user row keeps the id its fork cursor hangs on, on both faces", async () => {
    const { relay, upstream } = await startRelay();
    const app = await connect(relay);
    const editor = await connectV1(relay, {
      ...V1_INITIALIZE,
      clientCapabilities: { fs: {}, terminal: false, session: { cursors: {} } },
    });
    // An engine's replay: each user row under its own id, its cursor behind it.
    const row = {
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "earlier" },
      messageId: "pi-entry-1",
    };
    const cursor = {
      sessionUpdate: "cursor_update",
      cursorId: "after:pi-entry-1",
      anchor: { type: "user_message", messageId: "pi-entry-1", position: "after" },
      capabilities: { fork: {} },
    };
    upstream.responders.set("session/load", () => {
      upstream.push("s1", row);
      upstream.push("s1", cursor);
      return { ok: true, result: { configOptions: [] } };
    });

    const loaded = await editor.request("session/load", {
      sessionId: "s1",
      cwd: WORKSPACE,
      mcpServers: [],
    });
    expect(loaded.result).toEqual({ configOptions: [] });
    expect(editor.sessionUpdates("s1").map((p) => p.update)).toEqual([row, cursor]);

    const resumed = await app.request("session/resume", {
      sessionId: "s1",
      cwd: WORKSPACE,
      replayFrom: { type: "start" },
    });
    expect(resumed.error).toBeUndefined();
    await until(() => expect(app.updateKinds("s1")).toContain("replay_complete"));
    // Or the cursor has no message to hang on.
    expect(app.sessionUpdates("s1").map((p) => p.update)).toContainEqual(row);
    expect(app.sessionUpdates("s1").map((p) => p.update)).toContainEqual(cursor);
  });

  it("a V2 app's prompt reaches the V1 editor as chunks alone", async () => {
    const { relay, upstream } = await startRelay();
    const app = await connect(relay);
    const editor = await connectV1(relay);
    const releases = holdPrompts(upstream);
    const sid = await newSession(app, upstream, "s1");

    // V2 answers at insertion.
    expect(
      await app.request("session/prompt", { sessionId: sid, prompt: text("hello") }),
    ).toMatchObject({
      result: { messageId: expect.any(String) },
    });
    await until(() => expect(releases).toHaveLength(1));
    upstream.push(sid, chunk("Hi"));
    releases[0]!(DONE);
    await until(() =>
      expect(editor.updateKinds(sid)).toEqual(["user_message_chunk", "agent_message_chunk"]),
    );
  });

  it("carries the upstream's command list to both faces — an engine's result field is not the channel", async () => {
    const { relay, upstream } = await startRelay();
    const app = await connect(relay);
    const editor = await connectV1(relay);
    const commands = [
      { name: "compact", description: "Summarize the conversation" },
      { name: "review", description: "Review the diff" },
    ];
    // The way an agent announces a list: after the response has gone out.
    let made = 0;
    upstream.responders.set("session/new", () => {
      made += 1;
      const sessionId = `s${made}`;
      setTimeout(
        () =>
          upstream.push(sessionId, {
            sessionUpdate: "available_commands_update",
            availableCommands: commands,
          }),
        0,
      );
      return { ok: true, result: { sessionId, configOptions: [], availableCommands: commands } };
    });

    expect(await app.request("session/new", { cwd: WORKSPACE, mcpServers: [] })).toMatchObject({
      result: { sessionId: "s1", availableCommands: [] },
    });
    expect(await editor.request("session/new", { cwd: WORKSPACE, mcpServers: [] })).toMatchObject({
      result: { sessionId: "s2" },
    });

    const list = (client: TestClient, sessionId: string): Record<string, unknown> | undefined =>
      client
        .sessionUpdates(sessionId)
        .find((p) => p.update.sessionUpdate === "available_commands_update")?.update;
    await until(() => expect(list(app, "s1")).toBeDefined());
    await until(() => expect(list(editor, "s2")).toBeDefined());
    // The V2 app reads typed entries out of an answer that said none.
    expect(list(app, "s1")).toEqual({
      sessionUpdate: "available_commands_update",
      availableCommands: commands.map((command) => ({ type: "command", ...command })),
    });
    expect(list(editor, "s2")).toEqual({
      sessionUpdate: "available_commands_update",
      availableCommands: commands,
    });
  });
});

describe("a hosted relay", () => {
  it("does not count the process that spawned it as a guest", async () => {
    const { relay } = await startRelay();
    expect(relay.hasGuestClients()).toBe(false);
    await connectV1(relay, {
      ...V1_INITIALIZE,
      clientInfo: { name: HOST_CLIENT_NAME, version: "0" },
    });
    expect(relay.hasGuestClients()).toBe(false);
    const guest = await connectV1(relay);
    expect(relay.hasGuestClients()).toBe(true);
    guest.close();
    await until(() => expect(relay.hasGuestClients()).toBe(false));
  });

  it("exits once no guest is left and nothing runs", async () => {
    const { relay } = await startRelay();
    vi.useFakeTimers();

    // Idle from the start: one call, and no more.
    const onIdle = vi.fn();
    watchHostedIdle(relay, onIdle, 1_000, 100);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(onIdle).toHaveBeenCalledTimes(1);
    expect(relay.hasGuestClients()).toBe(false);

    // A guest keeps it up, and the clock restarts when the guest leaves.
    const guest = { notify: async () => undefined, request: async () => ({}) };
    relay.clients.add(guest);
    const later = vi.fn();
    watchHostedIdle(relay, later, 1_000, 100);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(later).not.toHaveBeenCalled();
    relay.clients.remove(guest);
    await vi.advanceTimersByTimeAsync(500);
    expect(later).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(600);
    expect(later).toHaveBeenCalledTimes(1);

    // A running turn keeps it up; the stop ends the watch for good.
    const busy = vi.spyOn(relay, "busy").mockReturnValue(true);
    const never = vi.fn();
    const stop = watchHostedIdle(relay, never, 1_000, 100);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(never).not.toHaveBeenCalled();
    busy.mockRestore();
    stop();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(never).not.toHaveBeenCalled();
  });
});

describe("relayRouter", () => {
  it("refuses a protocol version neither face speaks, and lists both", async () => {
    const { relay } = await startRelay();
    const client = open(relay);
    const response = await client.request("initialize", {
      protocolVersion: 0,
      clientCapabilities: {},
    });
    expect(response.error).toMatchObject({ code: -32022, data: { supported: [1, 2] } });
  });
});
