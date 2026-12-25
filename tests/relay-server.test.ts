/**
 * The Relay Bridge's V2 face (ADR-0040 §2), driven through the real SDK
 * router over a fake upstream agent: lifecycle, the handshake, session
 * creation, the Bridge Queue behind `session/prompt`, cancel, upstream asks
 * and config options. Session bookkeeping (list / resume / close / archive /
 * rename / delete) lives in relay-sessions.test.ts.
 */

import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { messages } from "../src/i18n.js";
import { createFileHandler } from "../src/remote/file-endpoint.js";
import { AcpRelayServer } from "../src/relay/server.js";
import { withFileLock } from "../src/settings/file-lock.js";
import type { UpstreamResult } from "../src/relay/upstream.js";
import {
  answer,
  BARE_CAPS,
  connect,
  connectV1,
  FakeUpstream,
  FULL_CAPS,
  newSession,
  newSessionV1,
  open,
  PROFILE,
  refuse,
  startRelay,
  until,
  V1_INITIALIZE,
  WORKSPACE,
} from "./relay-helpers.js";
import { V2_INITIALIZE, type TestClient } from "./v2-helpers.js";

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

/** One GET through the relay's /fs handler: the status, headers and body a proxied client gets. */
async function fsGet(handler: ReturnType<typeof createFileHandler>, url: string) {
  const res = {
    status: 200,
    headers: {} as Record<string, string | number>,
    body: "",
    headersSent: false,
    writableEnded: false,
    writeHead(code: number, headers: Record<string, string | number>) {
      this.status = code;
      this.headers = headers;
      this.headersSent = true;
      return this;
    },
    end(body?: unknown) {
      if (body !== undefined) this.body = String(body);
      this.writableEnded = true;
      return this;
    },
    destroy() {
      this.writableEnded = true;
    },
  };
  handler(
    { on() {}, url, method: "GET" } as unknown as IncomingMessage,
    res as unknown as ServerResponse,
  );
  await vi.waitFor(() => expect(res.writableEnded).toBe(true));
  return res;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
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
      mcp: { stdio: true, http: true },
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
          mcp: { stdio: {}, http: {} },
        },
        _meta: { zcode: { fs: true } },
      },
    });
  });

  it("advertises nothing an engine did not announce — archive and file access excepted (bridge-owned)", async () => {
    const { relay } = await startRelay({ ok: true, result: BARE_CAPS });
    const response = await open(relay).request("initialize", V2_INITIALIZE);
    expect(response.result?.capabilities).toEqual({
      session: { archive: {} },
      // Declared for every engine: the /fs endpoint is the relay's own and
      // needs nothing from the engine.
      _meta: { zcode: { fs: true } },
    });
  });

  it("does not advertise MCP over ACP without mcp/message forwarding", async () => {
    const { relay } = await startRelay({
      ok: true,
      result: {
        protocolVersion: 1,
        agentCapabilities: { mcpCapabilities: { stdio: {}, http: {}, sse: {}, acp: {} } },
      },
    });
    const response = await open(relay).request("initialize", V2_INITIALIZE);
    expect(response.result?.capabilities.session.mcp).toEqual({ stdio: {}, http: {}, sse: {} });
  });

  it("declares what serves a session's files: the endpoint is the relay's own and knows every session's root", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const root = await mkdtemp(path.join(tmpdir(), "relay-fs-"));
    try {
      await writeFile(path.join(root, "notes.txt"), "line one\nline two\n", "utf8");
      answer(upstream, "session/new", { sessionId: "s1", configOptions: [] });
      const created = await client.request("session/new", { cwd: root, mcpServers: [] });
      expect(created.error).toBeUndefined();

      const handler = createFileHandler(relay);
      const listed = await fsGet(handler, "/fs/list?sessionId=s1");
      expect(listed.status).toBe(200);
      expect(JSON.parse(listed.body)).toMatchObject({
        root: await realpath(root),
        entries: [{ name: "notes.txt", kind: "file" }],
      });
      // A line window of a file under the root, the way a viewer asks for it.
      const file = await fsGet(handler, "/fs/file?sessionId=s1&path=notes.txt&line=2&limit=5");
      expect(file.status).toBe(200);
      expect(file.headers["X-Zcode-First-Line"]).toBe("2");
      expect(file.body).toBe("line two\n");
      // The Session Root holds on this face too: a file that exists outside it is refused.
      const outside = path.join(tmpdir(), "relay-fs-outside.txt");
      await writeFile(outside, "secret\n");
      try {
        const escape = await fsGet(
          handler,
          `/fs/file?sessionId=s1&path=${encodeURIComponent(outside)}`,
        );
        expect(escape.status).toBe(403);
      } finally {
        await rm(outside, { force: true });
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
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
  it("projects group IDs in config options without changing flat or V2 options", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const flat = { value: "other", name: "Other" };
    const group = {
      name: "Vendor",
      options: [{ value: "fast", name: "Fast" }],
      _meta: { vendor: "example" },
    };
    const alreadyV2 = { ...group, groupId: "v2" };
    const configOptions = [
      {
        id: "model",
        name: "Model",
        type: "select",
        currentValue: "fast",
        options: [{ ...group, group: "v1" }, alreadyV2],
      },
      { id: "mode", name: "Mode", type: "select", currentValue: "other", options: [flat] },
    ];
    answer(upstream, "session/new", { sessionId: "s1", configOptions });

    const response = await client.request("session/new", { cwd: WORKSPACE });
    expect(response.error).toBeUndefined();
    const grouped = response.result.configOptions[0];
    expect(grouped).toMatchObject({ configId: "model", category: "model" });
    expect(grouped.options).toEqual([{ ...group, groupId: "v1" }, alreadyV2]);
    expect(response.result.configOptions[1].options).toEqual([flat]);
  });

  it("keeps each session's latest projected commands in new, resume and fork responses", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const start = { cwd: WORKSPACE };
    const command = (name: string) => ({
      name,
      description: `Run ${name}`,
      input: { hint: "argument" },
    });
    const projected = (name: string) => ({
      ...command(name),
      type: "command",
      input: { hint: "argument", type: "text" },
    });
    const update = (sid: string, availableCommands: ReturnType<typeof command>[]) =>
      upstream.push(sid, { sessionUpdate: "available_commands_update", availableCommands });

    upstream.responders.set("session/new", () => {
      update("command-source", [command("first")]);
      return { ok: true, result: { sessionId: "command-source" } };
    });
    const created = await client.request("session/new", start);
    expect(created.result.availableCommands).toEqual([projected("first")]);

    update("command-source", [command("second")]);
    const sessionId = "command-source";
    const resume = () => client.request("session/resume", { ...start, sessionId });
    expect((await resume()).result.availableCommands).toEqual([projected("second")]);

    upstream.responders.set("session/fork", () => {
      update("command-fork", [command("fork-only")]);
      return { ok: true, result: { sessionId: "command-fork" } };
    });
    const forked = await client.request("session/fork", { ...start, sessionId, cursorId: null });
    expect(forked.result.availableCommands).toEqual([projected("fork-only")]);
    expect((await resume()).result.availableCommands).toEqual([projected("second")]);

    update("command-source", []);
    expect((await resume()).result.availableCommands).toEqual([]);
  });

  it("harvests the command menu an open, resume or fork answer carries itself", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const start = { cwd: WORKSPACE };
    const command = (name: string) => ({
      name,
      description: `Run ${name}`,
      input: { hint: "argument" },
    });
    const projected = (name: string) => ({
      ...command(name),
      type: "command",
      input: { hint: "argument", type: "text" },
    });

    // An engine that answers the menu in the response and never announces an
    // `available_commands_update` still fills the client's `/` menu.
    upstream.responders.set("session/new", () => ({
      ok: true,
      result: { sessionId: "answer-only", availableCommands: [command("from-answer")] },
    }));
    const created = await client.request("session/new", start);
    expect(created.result.availableCommands).toEqual([projected("from-answer")]);

    // A resume that reaches the upstream (the relay holds nothing for the
    // session yet) harvests the answer's own list the same way.
    upstream.responders.set("session/resume", () => ({
      ok: true,
      result: { sessionId: "answer-resume", availableCommands: [command("resumed")] },
    }));
    const resumed = await client.request("session/resume", {
      ...start,
      sessionId: "answer-resume",
    });
    expect(resumed.result.availableCommands).toEqual([projected("resumed")]);

    upstream.responders.set("session/fork", () => ({
      ok: true,
      result: { sessionId: "answer-fork", availableCommands: [command("forked")] },
    }));
    const forked = await client.request("session/fork", {
      ...start,
      sessionId: "answer-resume",
      cursorId: null,
    });
    expect(forked.result.availableCommands).toEqual([projected("forked")]);

    // A later `available_commands_update` still updates what the answers seeded.
    upstream.push("answer-only", {
      sessionUpdate: "available_commands_update",
      availableCommands: [command("later")],
    });
    const reattached = await client.request("session/resume", {
      ...start,
      sessionId: "answer-only",
    });
    expect(reattached.result.availableCommands).toEqual([projected("later")]);
  });

  it("lets a command frame that raced the answer win over the answer's own list", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    // The upstream announced the menu while the resume was in flight; its
    // answer still carries an older copy of it.
    upstream.responders.set("session/resume", () => {
      upstream.push("raced", {
        sessionUpdate: "available_commands_update",
        availableCommands: [{ name: "live", description: "Live", input: { hint: "a" } }],
      });
      return {
        ok: true,
        result: {
          sessionId: "raced",
          availableCommands: [{ name: "stale", description: "Stale", input: { hint: "a" } }],
        },
      };
    });
    const resumed = await client.request("session/resume", { cwd: WORKSPACE, sessionId: "raced" });
    expect(resumed.result.availableCommands).toEqual([
      { name: "live", description: "Live", type: "command", input: { hint: "a", type: "text" } },
    ]);
  });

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
      // The id the row was reported under: an upstream that announces fork
      // cursors anchors them on it (ADR-0042).
      _meta: { zcode: { messageId } },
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

    releases[0]({
      ok: true,
      result: {
        stopReason: "end_turn",
        usage: { totalTokens: 5, inputTokens: 5, outputTokens: 0 },
      },
    });
    await until(() => expect(client.updateKinds(sid)).toHaveLength(6));
    expect(relay.busy()).toBe(false);
    const updates = client.sessionUpdates(sid).map((p) => p.update);
    expect(updates).toEqual([
      { sessionUpdate: "user_message", messageId, content: text("hello") },
      { sessionUpdate: "state_update", state: "running" },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hi!" } },
      {
        sessionUpdate: "token_usage",
        usage: { totalTokens: 5, inputTokens: 5, outputTokens: 0 },
      },
      {
        sessionUpdate: "usage_update",
        cumulativeUsage: { totalTokens: 5, inputTokens: 5, outputTokens: 0 },
      },
      {
        sessionUpdate: "state_update",
        state: "idle",
        stopReason: "end_turn",
        // The relay's own turn clocks (ADR-0037), and no rate: the usage
        // reports no output tokens. The removed `usage` field stays off.
        _meta: { zcode: { turnMs: expect.any(Number), llmMs: expect.any(Number) } },
      },
    ]);
  });

  it("replaces the cumulative total each turn and splits it by the model the session named", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const modelOption = (currentValue: string) => ({
      type: "select",
      id: "model",
      name: "model",
      category: "model",
      currentValue,
      options: [],
    });
    answer(upstream, "session/new", {
      sessionId: "s1",
      configOptions: [modelOption("anthropic/claude-a")],
    });
    const created = await client.request("session/new", { cwd: WORKSPACE, mcpServers: [] });
    expect(created.error).toBeUndefined();
    const sid = "s1";
    const releases = holdPrompts(upstream);

    await client.request("session/prompt", { sessionId: sid, prompt: text("one") });
    await until(() => expect(upstream.methods()).toContain("session/prompt"));
    releases[0]({
      ok: true,
      result: {
        stopReason: "end_turn",
        usage: { totalTokens: 150, inputTokens: 120, outputTokens: 30, cachedReadTokens: 100 },
      },
    });
    await until(() =>
      expect(
        client.sessionUpdates(sid).filter((p) => p.update.sessionUpdate === "usage_update"),
      ).toHaveLength(1),
    );

    upstream.push(sid, {
      sessionUpdate: "config_option_update",
      configOptions: [modelOption("anthropic/claude-b")],
    });
    await client.request("session/prompt", { sessionId: sid, prompt: text("two") });
    await until(() =>
      expect(upstream.methods().filter((m) => m === "session/prompt")).toHaveLength(2),
    );
    releases[1]({
      ok: true,
      result: {
        stopReason: "end_turn",
        usage: {
          totalTokens: 15,
          inputTokens: 10,
          outputTokens: 5,
          cachedReadTokens: 0,
        },
      },
    });
    await until(() =>
      expect(
        client.sessionUpdates(sid).filter((p) => p.update.sessionUpdate === "usage_update"),
      ).toHaveLength(2),
    );

    const trail = client
      .sessionUpdates(sid)
      .map((p) => p.update)
      .filter(
        (u) =>
          u.sessionUpdate === "token_usage" ||
          u.sessionUpdate === "usage_update" ||
          (u.sessionUpdate === "state_update" && u.state === "idle"),
      );
    expect(trail).toEqual([
      {
        sessionUpdate: "token_usage",
        usage: {
          totalTokens: 150,
          inputTokens: 120,
          outputTokens: 30,
          cachedReadTokens: 100,
        },
        model: "anthropic/claude-a",
      },
      {
        sessionUpdate: "usage_update",
        cumulativeUsage: {
          totalTokens: 150,
          inputTokens: 120,
          outputTokens: 30,
          cachedReadTokens: 100,
          models: [
            {
              model: "anthropic/claude-a",
              usage: {
                totalTokens: 150,
                inputTokens: 120,
                outputTokens: 30,
                cachedReadTokens: 100,
              },
            },
          ],
        },
      },
      expect.objectContaining({ sessionUpdate: "state_update", state: "idle" }),
      {
        sessionUpdate: "token_usage",
        usage: {
          totalTokens: 15,
          inputTokens: 10,
          outputTokens: 5,
          cachedReadTokens: 0,
        },
        model: "anthropic/claude-b",
      },
      {
        sessionUpdate: "usage_update",
        cumulativeUsage: {
          totalTokens: 165,
          inputTokens: 130,
          outputTokens: 35,
          cachedReadTokens: 100,
          models: [
            {
              model: "anthropic/claude-a",
              usage: {
                totalTokens: 150,
                inputTokens: 120,
                outputTokens: 30,
                cachedReadTokens: 100,
              },
            },
            {
              model: "anthropic/claude-b",
              usage: {
                totalTokens: 15,
                inputTokens: 10,
                outputTokens: 5,
                cachedReadTokens: 0,
              },
            },
          ],
        },
      },
      expect.objectContaining({ sessionUpdate: "state_update", state: "idle" }),
    ]);
  });

  it("starts the cumulative total over after the session is closed and reopened", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const sid = await newSession(client, upstream, "s1");
    const releases = holdPrompts(upstream);
    const totals = (): unknown[] =>
      client
        .sessionUpdates(sid)
        .filter(
          (p) =>
            p.update.sessionUpdate === "usage_update" && p.update.cumulativeUsage !== undefined,
        )
        .map((p) => (p.update.cumulativeUsage as { totalTokens: number }).totalTokens);

    await client.request("session/prompt", { sessionId: sid, prompt: text("one") });
    await until(() => expect(upstream.methods()).toContain("session/prompt"));
    releases[0]({
      ok: true,
      result: {
        stopReason: "end_turn",
        usage: { totalTokens: 100, inputTokens: 80, outputTokens: 20 },
      },
    });
    await until(() => expect(totals()).toEqual([100]));

    // The close retires the session and its ledger; the reopen starts at zero.
    expect((await client.request("session/close", { sessionId: sid })).error).toBeUndefined();
    answer(upstream, "session/resume", {});
    const reopened = await client.request("session/resume", { sessionId: sid, cwd: WORKSPACE });
    expect(reopened.error).toBeUndefined();

    await client.request("session/prompt", { sessionId: sid, prompt: text("two") });
    await until(() =>
      expect(upstream.methods().filter((m) => m === "session/prompt")).toHaveLength(2),
    );
    releases[1]({
      ok: true,
      result: {
        stopReason: "end_turn",
        usage: { totalTokens: 10, inputTokens: 8, outputTokens: 2 },
      },
    });
    await until(() => expect(totals()).toEqual([100, 10]));
  });

  it("the time a turn waits on the user's answer is not LLM time", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const sid = await newSession(client, upstream, "s1");
    const releases = holdPrompts(upstream);
    await client.request("session/prompt", { sessionId: sid, prompt: text("delete it") });
    await until(() => expect(upstream.methods()).toContain("session/prompt"));

    // The agent asks before it runs the tool, and nobody answers for a while.
    upstream.ask(7, "session/request_permission", {
      sessionId: sid,
      toolCall: { title: "rm" },
      options: [{ optionId: "allow", name: "Allow", kind: "allow" }],
    });
    await until(() => expect(client.asked).toHaveLength(1));
    await sleep(60);
    await client.send({
      jsonrpc: "2.0",
      id: client.asked[0]!.id,
      result: { outcome: { outcome: "selected", optionId: "allow" } },
    });
    await until(() => expect(upstream.replies()).toHaveLength(1));
    releases[0]({ ok: true, result: { stopReason: "end_turn", usage: { outputTokens: 10 } } });
    await until(() => expect(relay.busy()).toBe(false));

    const meta = client.sessionUpdates(sid).at(-1)?.update["_meta"] as {
      zcode: { turnMs: number; llmMs: number };
    };
    expect(meta.zcode.llmMs).toBeLessThan(meta.zcode.turnMs);
    // The 60 ms the answer took is out of the LLM clock.
    expect(meta.zcode.turnMs - meta.zcode.llmMs).toBeGreaterThanOrEqual(40);
  });

  // The stream proves when a request began to generate; thought tokens the
  // usage bills without streaming them were made during that "wait".
  it.each([
    {
      name: "leaves the clock once a stream proves it",
      usage: { outputTokens: 2 },
      subtracts: true,
    },
    {
      name: "stays in the clock behind thought the stream never showed",
      usage: { outputTokens: 27, thoughtTokens: 25 },
      subtracts: false,
    },
  ])("the wait for a request's first output $name", async ({ usage, subtracts }) => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const sid = await newSession(client, upstream, "s1");
    const releases = holdPrompts(upstream);
    await client.request("session/prompt", { sessionId: sid, prompt: text("hello") });
    await until(() => expect(upstream.methods()).toContain("session/prompt"));

    // The model is silent for a while, then streams.
    await sleep(60);
    upstream.push(sid, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "He" },
    });
    upstream.push(sid, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "llo" },
    });
    releases[0]({ ok: true, result: { stopReason: "end_turn", usage } });
    await until(() => expect(relay.busy()).toBe(false));

    const meta = client.sessionUpdates(sid).at(-1)?.update["_meta"] as {
      zcode: { turnMs: number; llmMs: number };
    };
    // The silent 60 ms before the first chunk.
    if (subtracts) {
      expect(meta.zcode.turnMs - meta.zcode.llmMs).toBeGreaterThanOrEqual(40);
    } else {
      expect(meta.zcode.turnMs - meta.zcode.llmMs).toBeLessThan(40);
    }
  });

  it("a turn that reported no usage publishes no clocks", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const sid = await newSession(client, upstream, "s1");
    const releases = holdPrompts(upstream);
    await client.request("session/prompt", { sessionId: sid, prompt: text("hello") });
    await until(() => expect(upstream.methods()).toContain("session/prompt"));

    releases[0]({ ok: true, result: { stopReason: "end_turn" } });
    await until(() => expect(relay.busy()).toBe(false));
    // No usage block upstream: neither standard usage update is synthesized.
    expect(client.updateKinds(sid)).toEqual(["user_message", "state_update", "state_update"]);
    expect(client.sessionUpdates(sid).at(-1)?.update).toEqual({
      sessionUpdate: "state_update",
      state: "idle",
      stopReason: "end_turn",
    });
  });

  it("a turn that reported output tokens publishes its rate beside the clocks", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const sid = await newSession(client, upstream, "s1");
    const releases = holdPrompts(upstream);
    await client.request("session/prompt", { sessionId: sid, prompt: text("hello") });
    await until(() => expect(upstream.methods()).toContain("session/prompt"));

    releases[0]({ ok: true, result: { stopReason: "end_turn", usage: { outputTokens: 50 } } });
    await until(() => expect(relay.busy()).toBe(false));
    const meta = client.sessionUpdates(sid).at(-1)?.update["_meta"] as {
      zcode: { turnMs: number; llmMs: number; tps?: number };
    };
    // The relay's own division, to one decimal: nothing is left to the client.
    expect(meta.zcode.tps).toBe(Math.round(500_000 / meta.zcode.llmMs) / 10);
  });

  it("the V1 answer carries the clocks and the rate beside the usage", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connectV1(relay);
    const sid = await newSessionV1(client, upstream, "s1");
    const releases = holdPrompts(upstream);
    const pending = client.request("session/prompt", { sessionId: sid, prompt: text("hello") });
    await until(() => expect(upstream.methods()).toContain("session/prompt"));

    releases[0]({ ok: true, result: { stopReason: "end_turn", usage: { outputTokens: 10 } } });
    const response = await pending;
    expect(response.error).toBeUndefined();
    // The tokens where ACP puts them; the relay's figures beside them.
    expect(response.result).toMatchObject({
      stopReason: "end_turn",
      usage: { outputTokens: 10 },
    });
    const extras = (response.result as { _meta?: { zcode?: { usage?: Record<string, number> } } })
      ._meta?.zcode?.usage;
    // toMatchObject passes an undefined property: presence is asserted apart.
    expect(extras).toHaveProperty("llmMs");
    expect(extras).toHaveProperty("tps");
    expect(extras?.tps).toBe(Math.round(100_000 / (extras?.llmMs as number)) / 10);
  });

  it("an upstream's fork cursor reaches every holder as it came, the sender included", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const sid = await newSession(client, upstream, "s1");
    const releases = holdPrompts(upstream);

    await client.request("session/prompt", { sessionId: sid, prompt: text("hello") });
    await until(() => expect(upstream.methods()).toContain("session/prompt"));
    const messageId = (
      upstream.paramsOf("session/prompt")["_meta"] as { zcode: { messageId: string } }
    ).zcode.messageId;
    const cursor = {
      sessionUpdate: "cursor_update",
      cursorId: "after:pi-entry-1",
      anchor: { type: "user_message", messageId, position: "after" },
      capabilities: { fork: {} },
    };
    upstream.push(sid, cursor);
    await until(() => expect(client.updateKinds(sid)).toContain("cursor_update"));
    expect(client.sessionUpdates(sid).map((p) => p.update)).toContainEqual(cursor);
    releases[0](DONE);
    await until(() => expect(relay.busy()).toBe(false));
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
      // The row's id again: an upstream that announces fork cursors anchors on it.
      _meta: { zcode: { messageId: (second.result as { messageId: string }).messageId } },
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

  it("a prompt retried concurrently with the same idempotency key runs once", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "relay-prompt-race-test-"));
    vi.stubEnv("ZCODE_HOME", home);
    try {
      const { relay, upstream } = await startRelay();
      const client = await connect(relay);
      const sid = await newSession(client, upstream, "s1");
      const releases = holdPrompts(upstream);
      const params = { sessionId: sid, prompt: text("hello"), idempotencyKey: "k1" };

      const [first, retry] = await Promise.all([
        client.request("session/prompt", params),
        client.request("session/prompt", params),
      ]);
      expect(retry.result).toEqual(first.result);
      await until(() =>
        expect(upstream.methods().filter((method) => method === "session/prompt")).toHaveLength(1),
      );
      releases[0](DONE);
      await relay.shutdown();
    } finally {
      vi.unstubAllEnvs();
      await rm(home, { recursive: true, force: true });
    }
  });

  it("a keyed prompt cancelled while waiting for the durable lock is not inserted", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "relay-prompt-cancel-lock-test-"));
    vi.stubEnv("ZCODE_HOME", home);
    const lockPath = path.join(home, "v2", "acp-relay-prompt-keys.json");
    let releaseHolder!: () => void;
    let lockAcquired!: () => void;
    const acquired = new Promise<void>((resolve) => (lockAcquired = resolve));
    const holder = withFileLock(lockPath, async () => {
      lockAcquired();
      await new Promise<void>((resolve) => (releaseHolder = resolve));
    });
    await acquired;

    try {
      const { relay, upstream } = await startRelay();
      const client = await connect(relay);
      const sid = await newSession(client, upstream, "cancel-during-idempotency-lock");
      const params = { sessionId: sid, prompt: text("hello"), idempotencyKey: "cancel-key" };
      const firstRequest = client.request("session/prompt", params);
      const duplicateRequest = client.request("session/prompt", params);
      const flights = (relay as unknown as { promptKeys: Map<string, unknown> }).promptKeys;
      await until(() => expect(flights.size).toBe(1));
      await client.send({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId: sid },
      });
      releaseHolder();
      await holder;

      const cancelled = await firstRequest;
      expect(cancelled.error).toMatchObject({
        code: -32603,
        data: { type: "relay_prompt_failed", reasonCode: "cancelledBeforeInsertion" },
      });
      expect((await duplicateRequest).error).toEqual(cancelled.error);
      expect(upstream.methods()).not.toContain("session/prompt");

      const releases = holdPrompts(upstream);
      const retried = await client.request("session/prompt", params);
      expect(retried.error).toBeUndefined();
      await until(() =>
        expect(upstream.methods().filter((method) => method === "session/prompt")).toHaveLength(1),
      );
      releases[0](DONE);
      await relay.shutdown();
    } finally {
      releaseHolder();
      await holder.catch(() => undefined);
      vi.unstubAllEnvs();
      await rm(home, { recursive: true, force: true });
    }
  });

  it.each([
    ["session close", "sessionClosed"],
    ["relay shutdown", "relayShutdown"],
  ])("%s cancels a keyed prompt waiting for the durable lock", async (operation, reasonCode) => {
    const home = await mkdtemp(path.join(tmpdir(), "relay-prompt-close-lock-test-"));
    vi.stubEnv("ZCODE_HOME", home);
    const lockPath = path.join(home, "v2", "acp-relay-prompt-keys.json");
    let releaseHolder!: () => void;
    let lockAcquired!: () => void;
    const acquired = new Promise<void>((resolve) => (lockAcquired = resolve));
    const holder = withFileLock(lockPath, async () => {
      lockAcquired();
      await new Promise<void>((resolve) => (releaseHolder = resolve));
    });
    await acquired;

    try {
      const { relay, upstream } = await startRelay();
      const client = await connect(relay);
      const sid = await newSession(client, upstream, `close-${operation}`);
      const request = client.request("session/prompt", {
        sessionId: sid,
        prompt: text("hello"),
        idempotencyKey: "close-key",
      });
      const flights = (relay as unknown as { promptKeys: Map<string, unknown> }).promptKeys;
      await until(() => expect(flights.size).toBe(1));

      if (operation === "session close") {
        expect((await client.request("session/close", { sessionId: sid })).error).toBeUndefined();
      } else {
        await relay.shutdown();
      }
      releaseHolder();
      await holder;

      expect((await request).error).toMatchObject({
        code: -32603,
        data: { type: "relay_prompt_failed", reasonCode },
      });
      expect(upstream.methods()).not.toContain("session/prompt");
      if (operation !== "relay shutdown") await relay.shutdown();
    } finally {
      releaseHolder();
      await holder.catch(() => undefined);
      vi.unstubAllEnvs();
      await rm(home, { recursive: true, force: true });
    }
  });

  it("recognizes a prompt key after the relay is recreated", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "relay-prompt-key-test-"));
    vi.stubEnv("ZCODE_HOME", home);
    try {
      const firstRun = await startRelay();
      const firstClient = await connect(firstRun.relay);
      const sid = await newSession(firstClient, firstRun.upstream, "persisted-session");
      const first = await firstClient.request("session/prompt", {
        sessionId: sid,
        prompt: text("hello"),
        idempotencyKey: "restart-key",
      });
      await firstRun.relay.shutdown();

      const secondRun = await startRelay();
      const secondClient = await connect(secondRun.relay);
      await newSession(secondClient, secondRun.upstream, sid);
      const retry = await secondClient.request("session/prompt", {
        sessionId: sid,
        prompt: text("different retry payload"),
        idempotencyKey: "restart-key",
      });
      expect(retry.result).toEqual(first.result);
      expect(secondRun.upstream.methods().filter((method) => method === "session/prompt")).toEqual(
        [],
      );
      await secondRun.relay.shutdown();
    } finally {
      vi.unstubAllEnvs();
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("V1 session mutation routes", () => {
  it("uses the title accepted by the upstream in both the response and cache", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connectV1(relay);
    const sid = await newSessionV1(client, upstream, "s1");
    answer(upstream, "session/set_title", { title: "upstream title" });

    const result = await client.request("session/set_title", {
      sessionId: sid,
      title: "requested",
    });
    expect(result.result).toEqual({ title: "upstream title" });
    expect(relay.sessionTitles.get(sid)).toBe("upstream title");
  });

  it("uses the requested title when the upstream response has no title", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connectV1(relay);
    const sid = await newSessionV1(client, upstream, "s1");
    answer(upstream, "session/set_title", {});

    const result = await client.request("session/set_title", { sessionId: sid, title: "fallback" });
    expect(result.result).toEqual({ title: "fallback" });
    expect(relay.sessionTitles.get(sid)).toBe("fallback");
  });

  it("preserves upstream delete RPC code and data", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connectV1(relay);
    const sid = await newSessionV1(client, upstream, "s1");
    expect((await client.request("session/close", { sessionId: sid })).error).toBeUndefined();
    refuse(upstream, "session/delete", {
      code: -32017,
      message: "delete rejected",
      data: { reason: "locked" },
    });

    const result = await client.request("session/delete", { sessionId: sid });
    expect(result.error).toEqual({
      code: -32017,
      message: "delete rejected",
      data: { reason: "locked" },
    });
  });

  it("does not register session/list when the upstream lacks the capability", async () => {
    const { relay, upstream } = await startRelay({ ok: true, result: BARE_CAPS });
    const client = await connectV1(relay);

    const result = await client.request("session/list", {});
    expect(result.error).toMatchObject({ code: -32601 });
    expect(upstream.methods()).not.toContain("session/list");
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

describe("auto-compaction (relay face)", () => {
  const THRESHOLD = "100000";
  // The pi adapter's own spelling of its command list (`name` without the slash).
  const COMPACT_COMMANDS = {
    sessionUpdate: "available_commands_update",
    availableCommands: [
      { name: "compact", description: "Summarize the conversation to free context" },
    ],
  };
  const gauge = (used: number) => ({ sessionUpdate: "usage_update", used, size: 200_000 });
  const promptsOf = (upstream: FakeUpstream): string[] =>
    upstream.methods().filter((m) => m === "session/prompt");
  const statesOf = (client: TestClient, sid: string): unknown[] =>
    client
      .sessionUpdates(sid)
      .filter((p) => p.update.sessionUpdate === "state_update")
      .map((p) => p.update.state);
  const noticesOf = (client: TestClient, sid: string): unknown[] =>
    client
      .sessionUpdates(sid)
      .filter((p) => p.update.sessionUpdate === "notice")
      .map((p) => p.update.title);

  /** A session whose agent lists `/compact`, every upstream prompt held until released. */
  async function opened(
    client: TestClient,
    upstream: FakeUpstream,
  ): Promise<{ sid: string; releases: Array<(result: UpstreamResult) => void> }> {
    const sid = await newSession(client, upstream, "s1");
    upstream.push(sid, COMPACT_COMMANDS);
    return { sid, releases: holdPrompts(upstream) };
  }

  it("a turn that ends at or above the threshold compacts next, through the agent's own /compact", async () => {
    vi.stubEnv("ZCODE_ACP_AUTO_COMPACT_THRESHOLD", THRESHOLD);
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const { sid, releases } = await opened(client, upstream);
    await client.request("session/prompt", { sessionId: sid, prompt: text("hello") });
    await until(() => expect(promptsOf(upstream)).toHaveLength(1));
    // The turn's gauge frame lands before its answer.
    upstream.push(sid, gauge(120_000));
    releases[0]({ ok: true, result: { stopReason: "end_turn", usage: { outputTokens: 10 } } });

    // The compaction follows at once: the agent's `/compact`, on the same session.
    await until(() => expect(promptsOf(upstream)).toHaveLength(2));
    expect(upstream.paramsOf("session/prompt", 1)).toEqual({
      sessionId: sid,
      prompt: text("/compact"),
    });
    expect(relay.busy()).toBe(true);
    // Announced as the relay's doing, and never shown as a user's message.
    await until(() =>
      expect(noticesOf(client, sid)).toEqual([expect.stringMatching(/compact|压缩/u)]),
    );
    expect(
      client.sessionUpdates(sid).filter((p) => p.update.sessionUpdate === "user_message"),
    ).toHaveLength(1);

    // The agent's own notices and gauge pass through; its answer ends the busy window.
    upstream.push(sid, { sessionUpdate: "notice", severity: "info", title: "Context compacted" });
    upstream.push(sid, gauge(30_000));
    releases[1](DONE);
    await until(() => expect(relay.busy()).toBe(false));
    expect(statesOf(client, sid)).toEqual(["running", "idle", "running", "idle"]);
    // The compaction's idle snapshot replaces no readout of the turn before it.
    expect(client.sessionUpdates(sid).at(-1)?.update).toEqual({
      sessionUpdate: "state_update",
      state: "idle",
      stopReason: "end_turn",
    });
    // Under the threshold now: nothing else leaves.
    await sleep(20);
    expect(promptsOf(upstream)).toHaveLength(2);
  });

  it("asks nothing of an agent without /compact, and nothing below the threshold", async () => {
    vi.stubEnv("ZCODE_ACP_AUTO_COMPACT_THRESHOLD", THRESHOLD);
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const sid = await newSession(client, upstream, "s1");
    const releases = holdPrompts(upstream);

    // Above the threshold, an agent that lists no /compact.
    await client.request("session/prompt", { sessionId: sid, prompt: text("one") });
    await until(() => expect(promptsOf(upstream)).toHaveLength(1));
    upstream.push(sid, gauge(150_000));
    releases[0](DONE);
    await until(() => expect(relay.busy()).toBe(false));
    await sleep(20);
    expect(promptsOf(upstream)).toHaveLength(1);

    // An agent that lists it, a context under the threshold.
    upstream.push(sid, COMPACT_COMMANDS);
    await client.request("session/prompt", { sessionId: sid, prompt: text("two") });
    await until(() => expect(promptsOf(upstream)).toHaveLength(2));
    upstream.push(sid, gauge(90_000));
    releases[1](DONE);
    await until(() => expect(relay.busy()).toBe(false));
    await sleep(20);
    expect(promptsOf(upstream)).toHaveLength(2);
  });

  it("without a threshold nothing is ever asked", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const { sid, releases } = await opened(client, upstream);
    await client.request("session/prompt", { sessionId: sid, prompt: text("hello") });
    await until(() => expect(promptsOf(upstream)).toHaveLength(1));
    upstream.push(sid, gauge(190_000));
    releases[0](DONE);
    await until(() => expect(relay.busy()).toBe(false));
    await sleep(20);
    expect(promptsOf(upstream)).toHaveLength(1);
  });

  it("a prompt already waiting runs first; the compaction follows the last of them", async () => {
    vi.stubEnv("ZCODE_ACP_AUTO_COMPACT_THRESHOLD", THRESHOLD);
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const { sid, releases } = await opened(client, upstream);
    await client.request("session/prompt", { sessionId: sid, prompt: text("one") });
    await client.request("session/prompt", { sessionId: sid, prompt: text("two") });
    await until(() => expect(promptsOf(upstream)).toHaveLength(1));
    upstream.push(sid, gauge(150_000));

    releases[0](DONE);
    await until(() => expect(promptsOf(upstream)).toHaveLength(2));
    expect(upstream.paramsOf("session/prompt", 1)).toMatchObject({
      sessionId: sid,
      prompt: text("two"),
    });
    // The compaction is the relay's own input: no user row reports it.
    releases[1](DONE);
    await until(() => expect(promptsOf(upstream)).toHaveLength(3));
    expect(upstream.paramsOf("session/prompt", 2)).toEqual({
      sessionId: sid,
      prompt: text("/compact"),
    });
    releases[2](DONE);
    await until(() => expect(relay.busy()).toBe(false));
    expect(promptsOf(upstream)).toHaveLength(3);
  });

  it("a compaction that left the context as large does not repeat until usage grows by half a threshold", async () => {
    vi.stubEnv("ZCODE_ACP_AUTO_COMPACT_THRESHOLD", THRESHOLD);
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const { sid, releases } = await opened(client, upstream);

    // The compaction lands above the threshold: a floor of the engine's own.
    await client.request("session/prompt", { sessionId: sid, prompt: text("one") });
    await until(() => expect(promptsOf(upstream)).toHaveLength(1));
    upstream.push(sid, gauge(120_000));
    releases[0](DONE);
    await until(() => expect(promptsOf(upstream)).toHaveLength(2));
    upstream.push(sid, gauge(110_000));
    releases[1](DONE);
    await until(() => expect(relay.busy()).toBe(false));
    await sleep(20);
    expect(promptsOf(upstream)).toHaveLength(2);

    // Still inside the band (110,000 + 50,000): the next turn ends quietly…
    await client.request("session/prompt", { sessionId: sid, prompt: text("two") });
    await until(() => expect(promptsOf(upstream)).toHaveLength(3));
    upstream.push(sid, gauge(120_000));
    releases[2](DONE);
    await until(() => expect(relay.busy()).toBe(false));
    await sleep(20);
    expect(promptsOf(upstream)).toHaveLength(3);

    // …and one that grew past it compacts again.
    await client.request("session/prompt", { sessionId: sid, prompt: text("three") });
    await until(() => expect(promptsOf(upstream)).toHaveLength(4));
    upstream.push(sid, gauge(160_000));
    releases[3](DONE);
    await until(() => expect(promptsOf(upstream)).toHaveLength(5));
    expect(upstream.paramsOf("session/prompt", 4)).toEqual({
      sessionId: sid,
      prompt: text("/compact"),
    });
    releases[4](DONE);
    await until(() => expect(relay.busy()).toBe(false));
  });

  it("reads the command with or without its slash, in either face's spelling", async () => {
    vi.stubEnv("ZCODE_ACP_AUTO_COMPACT_THRESHOLD", THRESHOLD);
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const sid = await newSession(client, upstream, "s1");
    const releases = holdPrompts(upstream);

    // An agent that names it the way a client types it.
    upstream.push(sid, {
      sessionUpdate: "available_commands_update",
      commands: ["/compact"],
    });
    await client.request("session/prompt", { sessionId: sid, prompt: text("hello") });
    await until(() => expect(promptsOf(upstream)).toHaveLength(1));
    upstream.push(sid, gauge(150_000));
    releases[0](DONE);
    await until(() => expect(promptsOf(upstream)).toHaveLength(2));
    expect(upstream.paramsOf("session/prompt", 1)).toEqual({
      sessionId: sid,
      prompt: text("/compact"),
    });
    releases[1](DONE);
    await until(() => expect(relay.busy()).toBe(false));

    // A quiet turn under the threshold: the last compaction's band is forgotten.
    upstream.push(sid, gauge(30_000));
    await client.request("session/prompt", { sessionId: sid, prompt: text("two") });
    await until(() => expect(promptsOf(upstream)).toHaveLength(3));
    releases[2](DONE);
    await until(() => expect(relay.busy()).toBe(false));

    // A list that no longer names it withdraws the permission.
    upstream.push(sid, { sessionUpdate: "available_commands_update", availableCommands: [] });
    await client.request("session/prompt", { sessionId: sid, prompt: text("three") });
    await until(() => expect(promptsOf(upstream)).toHaveLength(4));
    upstream.push(sid, gauge(150_000));
    releases[3](DONE);
    await until(() => expect(relay.busy()).toBe(false));
    await sleep(20);
    expect(promptsOf(upstream)).toHaveLength(4);
  });

  it("a compaction the agent ends as anything but a turn's end is reported as failed, not completed", async () => {
    vi.stubEnv("ZCODE_ACP_AUTO_COMPACT_THRESHOLD", THRESHOLD);
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const { sid, releases } = await opened(client, upstream);
    await client.request("session/prompt", { sessionId: sid, prompt: text("hello") });
    await until(() => expect(promptsOf(upstream)).toHaveLength(1));
    upstream.push(sid, gauge(150_000));
    releases[0](DONE);
    await until(() => expect(promptsOf(upstream)).toHaveLength(2));
    releases[1]({ ok: true, result: { stopReason: "cancelled" } });
    await until(() => expect(relay.busy()).toBe(false));
    await until(() =>
      expect(noticesOf(client, sid).at(-1)).toBe(
        messages().autoCompactFailed('the agent ended it as "cancelled"'),
      ),
    );
    expect(statesOf(client, sid)).toEqual(["running", "idle", "running", "idle"]);
  });

  it("a cancel during the compaction does not stop it; the prompt queued behind it is dropped", async () => {
    vi.stubEnv("ZCODE_ACP_AUTO_COMPACT_THRESHOLD", THRESHOLD);
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const { sid, releases } = await opened(client, upstream);
    await client.request("session/prompt", { sessionId: sid, prompt: text("hello") });
    await until(() => expect(promptsOf(upstream)).toHaveLength(1));
    upstream.push(sid, gauge(150_000));
    releases[0](DONE);
    await until(() => expect(promptsOf(upstream)).toHaveLength(2));
    const queued = await client.request("session/prompt", { sessionId: sid, prompt: text("next") });
    expect(queued.result).toMatchObject({ _meta: { zcode: { delivery: "queued" } } });

    client.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: sid } });
    await until(() => expect(noticesOf(client, sid)).toContain("Queued prompts discarded"));
    // The agent is never told to stop: the summary in flight is worth finishing.
    expect(upstream.sent.filter((f) => f.method === "session/cancel")).toHaveLength(0);
    expect(relay.busy()).toBe(true);

    releases[1](DONE);
    await until(() => expect(relay.busy()).toBe(false));
    expect(promptsOf(upstream)).toHaveLength(2);
  });

  it("a failed compaction is a notice over a succeeded turn, and is not retried at every turn end", async () => {
    vi.stubEnv("ZCODE_ACP_AUTO_COMPACT_THRESHOLD", THRESHOLD);
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const { sid, releases } = await opened(client, upstream);
    await client.request("session/prompt", { sessionId: sid, prompt: text("hello") });
    await until(() => expect(promptsOf(upstream)).toHaveLength(1));
    upstream.push(sid, gauge(150_000));
    releases[0](DONE);
    await until(() => expect(promptsOf(upstream)).toHaveLength(2));
    releases[1]({ ok: false, error: { code: 1, message: "boom" } });
    await until(() => expect(relay.busy()).toBe(false));

    await until(() =>
      expect(noticesOf(client, sid).at(-1)).toBe(messages().autoCompactFailed("[1] boom")),
    );
    // The user's turn did not fail: the idle snapshot carries no error.
    expect(client.sessionUpdates(sid).at(-1)?.update).toEqual({
      sessionUpdate: "state_update",
      state: "idle",
      stopReason: "end_turn",
    });

    // The context is unchanged, so the band holds the next turn.
    await client.request("session/prompt", { sessionId: sid, prompt: text("again") });
    await until(() => expect(promptsOf(upstream)).toHaveLength(3));
    upstream.push(sid, gauge(150_000));
    releases[2](DONE);
    await until(() => expect(relay.busy()).toBe(false));
    await sleep(20);
    expect(promptsOf(upstream)).toHaveLength(3);
  });

  it("the queue a client reads never lists the relay's own prompt", async () => {
    vi.stubEnv("ZCODE_ACP_AUTO_COMPACT_THRESHOLD", THRESHOLD);
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const { sid, releases } = await opened(client, upstream);
    // Drain off: the compaction the turn arms then waits with the queue.
    await client.request("_zcode/queue/setAutoDrain", { sessionId: sid, autoDrain: false });
    await client.request("session/prompt", { sessionId: sid, prompt: text("hello") });
    await until(() => expect(promptsOf(upstream)).toHaveLength(1));
    upstream.push(sid, gauge(150_000));
    releases[0](DONE);
    await until(() => expect(relay.busy()).toBe(true));
    const view = await client.request("_zcode/queue/get", { sessionId: sid });
    expect(view.result).toMatchObject({ view: { queue: { items: [], autoDrain: false } } });

    // Back on: the compaction is what was waiting.
    await client.request("_zcode/queue/setAutoDrain", { sessionId: sid, autoDrain: true });
    await until(() => expect(promptsOf(upstream)).toHaveLength(2));
    expect(upstream.paramsOf("session/prompt", 1)).toEqual({
      sessionId: sid,
      prompt: text("/compact"),
    });
    releases[1](DONE);
    await until(() => expect(relay.busy()).toBe(false));
  });
});

describe("session/resume replay contract (relay face)", () => {
  /** A stored conversation the tests read through the relay's history seam. */
  function withHistory(relay: AcpRelayServer, updates: Array<Record<string, unknown>>): void {
    relay.history = {
      read: () => ({ ok: true, updates, read: updates.length }),
      forget: () => undefined,
    };
  }

  async function startNoStoreRelay(): Promise<{ relay: AcpRelayServer; upstream: FakeUpstream }> {
    const upstream = new FakeUpstream();
    const relay = new AcpRelayServer(
      {
        ...PROFILE,
        kind: "custom:replay-test",
        label: "Replay test",
        shortName: "replay-test",
        builtin: false,
      },
      WORKSPACE,
      async () => upstream,
    );
    await relay.start({ env: {} });
    return { relay, upstream };
  }

  /** One turn: a user row, a reply chunk, and (optionally) a tool card. */
  const turn = (n: number, tool = false): Array<Record<string, unknown>> => [
    { sessionUpdate: "user_message_chunk", content: { type: "text", text: `question ${n}` } },
    { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: `thinking ${n}` } },
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `answer ${n}` } },
    ...(tool
      ? [
          {
            sessionUpdate: "tool_call",
            toolCallId: `tc_${n}`,
            title: "Read a file",
            status: "completed",
            kind: "read",
          },
        ]
      : []),
  ];

  it("reports full upstream replay metadata without creating a history cursor", async () => {
    const { relay, upstream } = await startNoStoreRelay();
    const client = await connect(relay);
    expect(relay.history).toBeUndefined();
    upstream.responders.set("session/load", () => {
      for (const update of [...turn(1), ...turn(2)]) upstream.push("s1", update);
      return { ok: true, result: {} };
    });

    const response = await client.request("session/resume", {
      sessionId: "s1",
      cwd: WORKSPACE,
      replayFrom: { type: "_zcode_tail", limit: 1 },
    });

    expect(response.error).toBeUndefined();
    const meta = (response.result as { _meta: { zcode: { replayMeta: Record<string, unknown> } } })
      ._meta.zcode.replayMeta;
    expect(meta).toMatchObject({
      hasMore: false,
      lastMessageId: null,
      replayedMessages: 4,
      replayedTurns: 2,
      totalMessages: 4,
      totalTurns: 2,
    });
    expect(meta).not.toHaveProperty("cursor");
    expect(client.sessionUpdates("s1").map((entry) => entry.update.sessionUpdate)).toEqual([
      "state_update",
      "user_message_chunk",
      "agent_thought_chunk",
      "agent_message_chunk",
      "user_message_chunk",
      "agent_thought_chunk",
      "agent_message_chunk",
      "replay_complete",
      "state_update",
    ]);
    expect(client.sessionUpdates("s1")[0]?.update).toMatchObject({
      state: "running",
      _meta: { zcode: { loading: { stage: "resume" } } },
    });
    expect(client.sessionUpdates("s1").at(-1)?.update).toMatchObject({ state: "idle" });

    const earlier = await client.request("_zcode/session/load_earlier", {
      sessionId: "s1",
      before: "not-a-store-cursor",
      limit: 50,
    });
    expect(earlier.error).toMatchObject({ code: -32601 });
  });

  it("restores the current snapshot after an upstream replay fails", async () => {
    const { relay, upstream } = await startNoStoreRelay();
    const client = await connect(relay);
    expect(relay.history).toBeUndefined();
    refuse(upstream, "session/load", { code: -32000, message: "load refused" });
    // A closed view drops every later session/update of that session, so the
    // snapshot has to go out before the closed view is restored.
    await client.request("session/close", { sessionId: "s1" });
    const before = client.sessionUpdates("s1").length;

    const response = await client.request("session/resume", {
      sessionId: "s1",
      cwd: WORKSPACE,
      replayFrom: { type: "_zcode_tail", limit: 30 },
    });

    expect(response.error).toMatchObject({ code: -32000, message: "load refused" });
    expect(
      client
        .sessionUpdates("s1")
        .slice(before)
        .map((entry) => entry.update),
    ).toEqual([
      {
        sessionUpdate: "state_update",
        state: "running",
        _meta: { zcode: { loading: { stage: "resume" } } },
      },
      { sessionUpdate: "state_update", state: "idle" },
    ]);
  });

  it("serves the clients' _zcode_tail attach from the engine's store", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const stored = [...turn(1), ...turn(2), ...turn(3)];
    withHistory(relay, stored);
    answer(upstream, "session/resume", {});

    const response = await client.request("session/resume", {
      sessionId: "s1",
      cwd: WORKSPACE,
      replayFrom: { type: "_zcode_tail", limit: 30 },
    });
    expect(response.error).toBeUndefined();
    // The whole history fits the limit: every frame came back, in order.
    const kinds = client.updateKinds("s1").filter((k) => k !== "state_update");
    expect(kinds).toEqual([
      "user_message_chunk",
      "agent_thought_chunk",
      "agent_message_chunk",
      "user_message_chunk",
      "agent_thought_chunk",
      "agent_message_chunk",
      "user_message_chunk",
      "agent_thought_chunk",
      "agent_message_chunk",
      "replay_complete",
    ]);
    expect(client.updateKinds("s1")).toContain("replay_complete");
    // The upstream was RESUMED, not loaded: a load would replay the agent's
    // own history over the slice.
    expect(upstream.methods()).toContain("session/resume");
    expect(upstream.methods()).not.toContain("session/load");
    // The count the client reconciles on: 3 user + 3 assistant messages.
    expect(response.result).toMatchObject({
      _meta: { zcode: { replayMeta: { totalMessages: 6, hasMore: false, turnActive: false } } },
    });
  });

  it("slices the tail on a turn boundary and pages the rest with load_earlier", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const stored = [...turn(1), ...turn(2), ...turn(3)];
    withHistory(relay, stored);
    answer(upstream, "session/resume", {});

    const response = await client.request("session/resume", {
      sessionId: "s1",
      cwd: WORKSPACE,
      replayFrom: { type: "_zcode_tail", limit: 2 },
    });
    expect(response.error).toBeUndefined();
    const meta = (response.result as { _meta: { zcode: { replayMeta: Record<string, unknown> } } })
      ._meta.zcode.replayMeta;
    expect(meta).toMatchObject({ totalMessages: 6, hasMore: true });
    // Two messages is less than one turn, so the slice opens at turn 3's start
    // rather than mid-exchange.
    expect(client.updateKinds("s1").filter((k) => k !== "state_update")).toEqual([
      "user_message_chunk",
      "agent_thought_chunk",
      "agent_message_chunk",
      "replay_complete",
    ]);

    const earlier = await client.request("_zcode/session/load_earlier", {
      sessionId: "s1",
      before: meta.cursor,
      limit: 50,
    });
    expect(earlier.error).toBeUndefined();
    const page = client
      .sessionUpdates("s1")
      .slice(-6)
      .map((p) => p.update.sessionUpdate);
    expect(page).toEqual([
      "user_message_chunk",
      "agent_thought_chunk",
      "agent_message_chunk",
      "user_message_chunk",
      "agent_thought_chunk",
      "agent_message_chunk",
    ]);
    // Every paged frame is marked, so a live turn's updates can be told apart.
    for (const entry of client.sessionUpdates("s1").slice(-6)) {
      expect((entry.update._meta as { zcode?: { earlierPage?: boolean } }).zcode?.earlierPage).toBe(
        true,
      );
    }
    expect(earlier.result).toMatchObject({ replayMeta: { hasMore: false, totalMessages: 6 } });
  });

  it("never opens a slice inside a user message that spans several frames", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const row = (text: string) => ({
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text },
    });
    const reply = (n: number) => ({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `answer ${n}` },
    });
    // Turn 2's prompt is two frames — `/compact`, then the question sent right
    // after it — which a client folds into ONE bubble.
    withHistory(relay, [
      row("question 1"),
      reply(1),
      row("/compact"),
      row("question 2"),
      reply(2),
      row("question 3"),
      reply(3),
    ]);
    answer(upstream, "session/resume", {});

    // Three messages from the end is turn 2's reply, so the slice opens at
    // that turn — on its FIRST frame. Opening on the second cut `/compact`
    // off the bubble, and paging back then split one message into two.
    const response = await client.request("session/resume", {
      sessionId: "s1",
      cwd: WORKSPACE,
      replayFrom: { type: "_zcode_tail", limit: 3 },
    });
    expect(response.error).toBeUndefined();
    const userTexts = client
      .sessionUpdates("s1")
      .filter((entry) => entry.update.sessionUpdate === "user_message_chunk")
      .map((entry) => (entry.update.content as { text: string }).text);
    expect(userTexts).toEqual(["/compact", "question 2", "question 3"]);
    expect(response.result).toMatchObject({
      _meta: { zcode: { replayMeta: { totalMessages: 6, totalTurns: 3 } } },
    });
  });

  it("keeps older pages out of the handoff transcript", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    withHistory(relay, [...turn(1), ...turn(2), ...turn(3)]);
    answer(upstream, "session/resume", {});
    const response = await client.request("session/resume", {
      sessionId: "s1",
      cwd: WORKSPACE,
      replayFrom: { type: "_zcode_tail", limit: 2 },
    });
    const meta = (response.result as { _meta: { zcode: { replayMeta: { cursor: string } } } })._meta
      .zcode.replayMeta;
    const earlier = await client.request("_zcode/session/load_earlier", {
      sessionId: "s1",
      before: meta.cursor,
      limit: 50,
    });
    expect(earlier.error).toBeUndefined();
    // The transcript is newest-last. The page just sent is OLDER than what the
    // attach left here: observed, it would land after the newest turns (and,
    // past the cache's cap, push them out).
    const transcript = await relay.exportTranscript("s1");
    expect(transcript?.entries.map((entry) => `${entry.role}:${entry.text}`)).toEqual([
      "user:question 3",
      "assistant:answer 3",
    ]);
  });

  it("a limit-0 attach replays nothing and answers the reconcile metadata", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    withHistory(relay, [...turn(1), ...turn(2)]);
    answer(upstream, "session/resume", {});

    const response = await client.request("session/resume", {
      sessionId: "s1",
      cwd: WORKSPACE,
      replayFrom: { type: "_zcode_tail", limit: 0 },
    });
    expect(response.error).toBeUndefined();
    expect(client.updateKinds("s1").filter((k) => k !== "state_update")).toEqual([
      "replay_complete",
    ]);
    const meta = (response.result as { _meta: { zcode: { replayMeta: Record<string, unknown> } } })
      ._meta.zcode.replayMeta;
    expect(meta).toMatchObject({ totalMessages: 4, hasMore: true });
    // Its cursor pages the WHOLE tail (it anchors at the end of history).
    const earlier = await client.request("_zcode/session/load_earlier", {
      sessionId: "s1",
      before: meta.cursor,
      limit: 50,
    });
    expect(earlier.error).toBeUndefined();
    // Two turns of three frames each, on top of the attach's replay_complete.
    const replayed = client
      .updateKinds("s1")
      .filter((k) => k !== "state_update" && k !== "replay_complete");
    expect(replayed).toHaveLength(6);
  });

  it("answers the reconcile attach with the count its tail attach reported", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    withHistory(relay, [...turn(1), ...turn(2)]);
    answer(upstream, "session/resume", {});

    // No `replayFrom`: the product clients' re-entry. It replays nothing —
    // not even a `replay_complete` — and answers the count their tail attach
    // did, so an unchanged conversation keeps its painted view. Without it
    // every re-entry read "history moved" and replayed the tail wholesale.
    const response = await client.request("session/resume", { sessionId: "s1", cwd: WORKSPACE });
    expect(response.error).toBeUndefined();
    expect(client.updateKinds("s1").filter((k) => k !== "state_update")).toEqual([]);
    expect(response.result).toMatchObject({
      _meta: {
        zcode: { replayMeta: { totalMessages: 4, replayedMessages: 0, turnActive: false } },
      },
    });
  });

  it("marks the reconcile attach's metadata while a turn is running", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    withHistory(relay, [...turn(1)]);
    answer(upstream, "session/resume", {});
    await client.request("session/resume", { sessionId: "s1", cwd: WORKSPACE });
    const releases = holdPrompts(upstream);
    await client.request("session/prompt", { sessionId: "s1", prompt: text("hello") });
    await until(() => expect(upstream.methods()).toContain("session/prompt"));

    // A second client re-enters mid-turn. The store holds nothing of the
    // running turn, so the count alone reads "unchanged" — the flag is what
    // sends the client to a tail replay.
    const other = await connect(relay);
    const response = await other.request("session/resume", { sessionId: "s1", cwd: WORKSPACE });
    expect(response.error).toBeUndefined();
    expect(response.result).toMatchObject({
      _meta: { zcode: { replayMeta: { totalMessages: 2, turnActive: true } } },
    });
    releases[0](DONE);
    await until(() => expect(relay.busy()).toBe(false));
  });

  it("opens the session with no reconcile metadata when the store cannot be read", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    relay.history = { read: () => ({ ok: false, reason: "missing" }), forget: () => undefined };
    answer(upstream, "session/resume", {});

    // The store is not load-bearing here: nothing to compare against is the
    // answer a bridge without the field gives, and the client falls through
    // to a tail attach.
    const response = await client.request("session/resume", { sessionId: "s1", cwd: WORKSPACE });
    expect(response.error).toBeUndefined();
    expect((response.result as { _meta?: unknown })._meta).toBeUndefined();
  });

  it("counts a tool card the way a client folds it, not as its own frame", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    // A reply, a tool card, then more reply text. The card opens a message of
    // its own (the reply's last part is text), and the text after it folds
    // into THAT message — so the client builds three, not four.
    withHistory(relay, [
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: "go" } },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "one" } },
      {
        sessionUpdate: "tool_call",
        toolCallId: "tc_1",
        title: "Read",
        status: "completed",
      },
      { sessionUpdate: "tool_call_update", toolCallId: "tc_1", status: "completed" },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "two" } },
    ]);
    answer(upstream, "session/resume", {});
    const response = await client.request("session/resume", {
      sessionId: "s1",
      cwd: WORKSPACE,
      replayFrom: { type: "_zcode_tail", limit: 0 },
    });
    // user, reply "one", the card's message (which "two" folds into).
    expect(response.result).toMatchObject({
      _meta: { zcode: { replayMeta: { totalMessages: 3 } } },
    });
  });

  it("expires a cursor the store no longer supports", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    withHistory(relay, [...turn(1), ...turn(2), ...turn(3)]);
    answer(upstream, "session/resume", {});
    const response = await client.request("session/resume", {
      sessionId: "s1",
      cwd: WORKSPACE,
      replayFrom: { type: "_zcode_tail", limit: 2 },
    });
    const meta = (response.result as { _meta: { zcode: { replayMeta: { cursor: string } } } })._meta
      .zcode.replayMeta;
    // The conversation shrank (a compaction dropped turns).
    withHistory(relay, [...turn(1)]);
    const earlier = await client.request("_zcode/session/load_earlier", {
      sessionId: "s1",
      before: meta.cursor,
      limit: 50,
    });
    expect(earlier.error).toMatchObject({ code: -32602, message: "cursor expired" });
  });

  it("rejects a cursor this face never minted", async () => {
    const { relay } = await startRelay();
    const client = await connect(relay);
    const response = await client.request("session/resume", {
      sessionId: "s1",
      cwd: WORKSPACE,
      replayFrom: { type: "turn_17" },
    });
    expect(response.error).toMatchObject({ code: -32602 });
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
