import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { afterEach, expect, it, vi } from "vitest";

import * as aliases from "../src/relay/engine-aliases.js";
import { EngineRouter } from "../src/relay/engine-router.js";
import type { Frame, SpawnRelayFn } from "../src/relay/hosted-relay.js";
import { withFileLock } from "../src/settings/file-lock.js";
import { duplex, TestClient } from "./v2-helpers.js";

afterEach(() => {
  vi.restoreAllMocks();
});

async function connect() {
  const env = { ZCODE_HOME: mkdtempSync(path.join(homedir(), "router-")) };
  const file = path.join(env.ZCODE_HOME, "v2", "acp-engine-aliases.json");
  const sent: Frame[] = [];
  let child: EventEmitter & { stdout: PassThrough };
  const emit = (frame: Frame) => child.stdout.write(JSON.stringify(frame) + "\n");
  const die = () => child.emit("exit", 1);
  const spawnRelay: SpawnRelayFn = (kind) => {
    const proc = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    });
    const restarted = Boolean(child);
    if (kind === "pi") child = proc;
    proc.stdin.on("data", (line) => {
      const frame = JSON.parse(line) as Frame;
      sent.push(frame);
      if (!frame.method || frame.id === undefined || frame.method === "session/fork") return;
      const id = frame.id;
      const reply = (result: Frame) => proc.stdout.write(JSON.stringify({ id, result }) + "\n");
      if (frame.method === "initialize") {
        const sessionCapabilities = kind === "pi" ? { list: {} } : {};
        reply({ agentCapabilities: { loadSession: true, sessionCapabilities } });
      } else if (frame.method === "session/list") {
        reply({ sessions: [{ sessionId: "other", cwd: "/work" }] });
      } else if (frame.method === "session/load" && restarted) {
        emit({ id, error: { code: -32002, message: "gone" } });
      } else if (frame.method !== "session/prompt" || restarted) {
        reply({ sessionId: restarted ? "replacement" : "inner" });
      }
    });
    return proc as unknown as ReturnType<SpawnRelayFn>;
  };
  const router = new EngineRouter({
    env,
    hooks: { cwd: () => "/work", retireOnEngine: async () => {} },
    spawnRelay,
  });
  const { agentSide, clientSide } = duplex();
  const engine = new TestClient(router.wrap(agentSide as never) as never);
  engine.autoAnswer = () => ({ sessionId: "outer" });
  const editor = new TestClient(clientSide);
  await editor.request("initialize", { protocolVersion: 1 });
  return { editor, sent, env, file, die, emit };
}

function prompt(sessionId: string, text: string) {
  return { sessionId, prompt: [{ type: "text", text }] };
}

it("orders first use of a composite id, its prompt and cancellation without blocking ZCode", async () => {
  const { editor, sent, env, file } = await connect();
  const sessionId = aliases.compositeEngineSessionId("pi", "inner");
  await withFileLock(file, async () => {
    await editor.send({ id: 10, method: "session/prompt", params: prompt(sessionId, "hello") });
    await editor.send({ method: "$/cancel_request", params: { requestId: 10 } });
    await editor.send({ id: 11, method: "session/set_mode", params: { sessionId } });
    await editor.request("session/new", {});
    expect(sent).toHaveLength(0);
  });
  await vi.waitFor(() => expect(sent.at(-1)?.method).toBe("session/set_mode"));
  expect(sent.map((frame) => frame.method)).toEqual([
    "initialize",
    "session/load",
    "session/prompt",
    "$/cancel_request",
    "session/set_mode",
  ]);
  expect(sent[3].params).toEqual({ requestId: sent[2].id });
  expect(aliases.engineAliasOf(sessionId, env)?.started).toBe(true);
});

it("routes updates during bind and lets an unsent first prompt retry on a new relay", async () => {
  const { editor, env, file, die, emit, sent } = await connect();
  await editor.request("session/new", {});
  const writes = vi.spyOn(aliases, "recordEngineAlias");
  await withFileLock(file, async () => {
    await editor.send({ id: 10, method: "session/prompt", params: prompt("outer", "/engine:pi") });
    await vi.waitFor(() => expect(writes).toHaveBeenCalledOnce());
    emit({
      method: "session/update",
      params: { sessionId: "inner", update: { sessionUpdate: "current_mode_update" } },
    });
    await vi.waitFor(() => expect(editor.updateKinds("outer")).toContain("current_mode_update"));
    expect(editor.received.some((frame) => frame.id === 10)).toBe(false);
  });
  await vi.waitFor(() =>
    expect(editor.received).toContainEqual(expect.objectContaining({ id: 10 })),
  );
  expect(aliases.engineAliasOf("outer", env)?.sessionId).toBe("inner");
  await withFileLock(file, async () => {
    await editor.send({ id: 11, method: "session/prompt", params: prompt("outer", "hello") });
    await vi.waitFor(() => expect(writes).toHaveBeenCalledTimes(2));
    die();
  });
  await vi.waitFor(() =>
    expect(editor.received.filter((f) => f.id === 11)).toMatchObject([{ error: { code: -32603 } }]),
  );
  expect(sent.some((frame) => frame.method === "session/prompt")).toBe(false);
  expect(aliases.engineAliasOf("outer", env)?.started).toBeUndefined();
  const retry = await editor.request("session/prompt", prompt("outer", "retry"));
  expect(retry.error).toBeUndefined();
  expect(sent.at(-1)?.params).toMatchObject({ sessionId: "replacement" });
  expect(aliases.engineAliasOf("outer", env)?.started).toBe(true);

  // This time the prompt did reach the relay, so a refused load must not recreate it.
  die();
  const next = await editor.request("session/prompt", prompt("outer", "next"));
  expect(next.error).toMatchObject({ code: -32603 });
  expect(sent.at(-1)?.method).toBe("session/load");
  expect(aliases.engineAliasOf("outer", env)?.started).toBe(true);
});

it.each([false, true])(
  "lists a later binding from another writer (switched back: %s)",
  async (back) => {
    const { editor, env, sent } = await connect();
    await editor.request("session/new", {});
    await editor.request("session/prompt", prompt("outer", "/engine:pi"));
    if (back) await editor.request("session/prompt", prompt("outer", "/engine:zcode"));
    await aliases.recordEngineAlias(
      "outer",
      { kind: "pi", sessionId: "other", cwd: "/work", at: 2 },
      env,
    );
    const list = await editor.request("session/list", {});
    expect(list.result).toMatchObject({ sessions: [{ sessionId: "outer" }] });
    if (back) {
      await editor.request("session/load", { sessionId: "outer" });
      expect(sent.at(-1)).toMatchObject({ method: "session/load", params: { sessionId: "other" } });
    }
  },
);

it("never redirects a queued cancel to a later request reusing the editor id", async () => {
  const { editor, sent, env, file } = await connect();
  const sessionId = aliases.compositeEngineSessionId("pi", "inner");
  await aliases.recordEngineAlias(
    "other",
    { kind: "pi", sessionId: "second", cwd: "/work", at: 1, started: true },
    env,
  );
  let between: Promise<void>;
  await withFileLock(file, async () => {
    await editor.send({ id: 10, method: "session/load", params: { sessionId } });
    await editor.send({ id: 11, method: "session/prompt", params: prompt(sessionId, "first") });
    await editor.send({ method: "$/cancel_request", params: { requestId: 10 } });
    await editor.request("session/new", {});
    // Hold the lock between the composite binding and its first prompt.
    between = withFileLock(file, async () => {
      await vi.waitFor(() => expect(editor.received.some((f) => f.id === 10)).toBe(true));
      await editor.send({ id: 10, method: "session/prompt", params: prompt("other", "second") });
      await vi.waitFor(() => expect(sent.at(-1)?.method).toBe("session/prompt"));
    });
  });
  await between!;
  await editor.request("session/set_mode", { sessionId });
  expect(sent.filter((f) => f.method === "$/cancel_request")).toEqual([]);
  const second = sent.find((f) => f.method === "session/prompt")!;
  await editor.send({ method: "$/cancel_request", params: { requestId: 10 } });
  await vi.waitFor(() => expect(sent.at(-1)?.params).toEqual({ requestId: second.id }));
});

async function beginFork() {
  const { editor, file, sent, emit } = await connect();
  await editor.request("session/new", {});
  await editor.request("session/prompt", prompt("outer", "/engine:pi"));
  await editor.send({ id: 10, method: "session/fork", params: { sessionId: "outer" } });
  await vi.waitFor(() => expect(sent.at(-1)?.method).toBe("session/fork"));
  return { editor, file, sent, emit, forkId: sent.at(-1)!.id };
}

it("announces a fork before its updates while permission answers still flow", async () => {
  const { editor, file, sent, emit, forkId } = await beginFork();
  const fork = aliases.compositeEngineSessionId("pi", "forked");
  const kinds = ["available_commands_update", "usage_update", "available_commands_update"];
  await withFileLock(file, async () => {
    emit({ id: forkId, result: { sessionId: "forked" } });
    for (const sessionUpdate of kinds) {
      emit({
        method: "session/update",
        params: { sessionId: "forked", update: { sessionUpdate } },
      });
    }
    editor.autoAnswer = () => ({});
    emit({ id: 55, method: "session/request_permission", params: { sessionId: "inner" } });
    await vi.waitFor(() => expect(sent.at(-1)?.id).toBe(55));
    expect(editor.received.some((f) => f.id === 10)).toBe(false);
    expect(editor.updateKinds(fork)).toEqual([]);
  });
  await vi.waitFor(() => expect(editor.updateKinds(fork)).toEqual(kinds));
  expect(editor.received.at(-kinds.length - 1)).toMatchObject({
    id: 10,
    result: { sessionId: fork },
  });
});

it("keeps updates ahead of a prompt answer when a listed fork is already in use", async () => {
  const { editor, file, sent, emit, forkId } = await beginFork();
  const sessionId = aliases.compositeEngineSessionId("pi", "other");
  expect((await editor.request("session/list", {})).result).toMatchObject({
    sessions: [{ sessionId }],
  });
  await editor.send({ id: 11, method: "session/prompt", params: prompt(sessionId, "continue") });
  await vi.waitFor(() => expect(sent.at(-1)?.method).toBe("session/prompt"));
  const job = sent.at(-1)!;
  await withFileLock(file, async () => {
    emit({ id: forkId, result: { sessionId: "other" } });
    emit({
      method: "session/update",
      params: { sessionId: "other", update: { sessionUpdate: "agent_message_chunk" } },
    });
    emit({ id: job.id, result: { stopReason: "end_turn" } });
    await vi.waitFor(() => expect(editor.received.at(-1)?.id).toBe(11));
    expect.soft(editor.updateKinds(sessionId)).toEqual(["agent_message_chunk"]);
  });
  await vi.waitFor(() => expect(editor.received.some((f) => f.id === 10)).toBe(true));
});
