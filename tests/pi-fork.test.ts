import * as sessions from "../src/engines/pi/sessions.js";
import { TestClient, duplex } from "./v2-helpers.js";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { PiAgent } from "../src/engines/pi/agent.js";
import { PiRpcProcess } from "../src/engines/pi/rpc.js";
import { homedir } from "node:os";
import path from "node:path";

afterEach(() => {
  vi.restoreAllMocks();
});

// Use the adapter's ACP surface and real session discovery. Only the pi binary is fake.
async function fixture() {
  const root = mkdtempSync(path.join(homedir(), "pi-fork-"));
  const source = path.join(root, "source");
  const target = path.join(root, "target");
  const agentDir = path.join(root, "agent");
  mkdirSync(source);
  mkdirSync(target);
  const entries = [
    { id: "u1", parentId: null, type: "message", message: { role: "user", content: "one" } },
    { id: "u2", parentId: "u1", type: "message", message: { role: "user", content: "two" } },
  ];

  function save(cwd: string, custom = true, recordedCwd = cwd) {
    const dir = custom
      ? path.join(cwd, "history")
      : path.join(agentDir, "sessions", sessions.encodedCwdDir(cwd));
    if (custom) {
      mkdirSync(path.join(cwd, ".pi"));
      writeFileSync(
        path.join(cwd, ".pi", "settings.json"),
        JSON.stringify({ sessionDir: "history" }),
      );
    }
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "source.jsonl");
    const rows = [{ type: "session", id: "original", cwd: recordedCwd }, ...entries];
    writeFileSync(file, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
    return file;
  }

  const copies: unknown[] = [];
  vi.spyOn(sessions, "findExecutable").mockReturnValue(process.execPath);
  vi.spyOn(PiRpcProcess, "launch").mockImplementation(({ spec, cwd }) => {
    let sessionId = "original";
    return {
      cwd,
      alive: true,
      close: async () => {},
      async request(command: Record<string, unknown>) {
        switch (command.type) {
          case "get_available_models":
            return { models: [{ provider: "test", id: "model" }] };
          case "get_entries":
            return { entries, leafId: "u2" };
          case "get_state":
            return { sessionId };
          case "fork":
          case "clone":
            copies.push({ cwd, file: spec.args[0], command });
            sessionId = "copy";
        }
        return {};
      },
    } as unknown as PiRpcProcess;
  });
  const agent = new PiAgent({
    env: { PI_CODING_AGENT_DIR: agentDir },
    launch: ({ sessionFile }) => ({
      command: process.execPath,
      args: sessionFile ? [sessionFile] : [],
      env: {},
    }),
  });
  const stream = duplex();
  agent.buildApp().connect(stream.agentSide as never);
  const client = new TestClient(stream.clientSide);
  onTestFinished(async () => {
    client.close();
    await agent.shutdown();
  });
  const init = await client.request("initialize", {
    protocolVersion: 1,
    clientCapabilities: { session: { cursors: {} } },
  });
  expect(init.error).toBeUndefined();
  const params = { sessionId: "original", mcpServers: [] };
  const load = async () => {
    const reply = await client.request("session/load", { ...params, cwd: source });
    expect(reply.error).toBeUndefined();
  };
  const fork = (cwd: string, cursorId?: string) =>
    client.request("session/fork", { ...params, cwd, cursorId });
  return { source, target, save, copies, load, fork, client };
}

it.each([
  { custom: true, move: true },
  { custom: true, move: false },
  { custom: false, move: true },
])(
  "forks a loaded pi session (project sessionDir: $custom, change cwd: $move)",
  async ({ custom, move }) => {
    const { source, target, save, copies, load, fork } = await fixture();
    const file = save(source, custom);
    await load();
    const cwd = move ? target : source;
    expect(await fork(cwd, "after:u1")).toMatchObject({ result: { sessionId: "copy" } });
    expect(copies).toEqual([{ cwd, file, command: { type: "fork", entryId: "u2" } }]);
  },
);

it("clones the loaded source even if the destination has a copy with the same id", async () => {
  const { source, target, save, copies, load, fork } = await fixture();
  const file = save(source);
  await load();
  save(target);
  expect(await fork(target)).toMatchObject({ result: { sessionId: "copy" } });
  expect(copies).toEqual([{ cwd: target, file, command: { type: "clone" } }]);
});

it("uses the resume directory even when the file records a previous workspace", async () => {
  const { source, target, client, save, copies, fork } = await fixture();
  const file = save(source, true, path.join(source, "old"));
  const resume = await client.request("session/resume", {
    sessionId: "original",
    cwd: source,
    mcpServers: [],
  });
  expect(resume.error).toBeUndefined();
  expect(await fork(target)).toMatchObject({ result: { sessionId: "copy" } });
  expect(copies).toEqual([{ cwd: target, file, command: { type: "clone" } }]);
});

it.each([
  { custom: true, cursorId: undefined },
  { custom: false, cursorId: "after:u1" },
])(
  "rejects an empty fork cwd before launching a child (project sessionDir: $custom)",
  async ({ custom, cursorId }) => {
    const { source, target, client, save, copies, fork } = await fixture();
    // The file names a valid previous workspace, not a default fork destination.
    save(source, custom, target);
    const resume = await client.request("session/resume", {
      sessionId: "original",
      cwd: source,
      mcpServers: [],
    });
    expect(resume.error).toBeUndefined();
    vi.mocked(PiRpcProcess.launch).mockClear();
    expect(await fork("", cursorId)).toMatchObject({
      error: { code: -32602, message: expect.stringContaining("absolute") },
    });
    expect(PiRpcProcess.launch).not.toHaveBeenCalled();
    expect(copies).toEqual([]);
  },
);

it("still discovers a session in the requested project without a live child", async () => {
  const { target, save, copies, fork } = await fixture();
  const file = save(target);
  expect(await fork(target)).toMatchObject({ result: { sessionId: "copy" } });
  expect(copies).toEqual([{ cwd: target, file, command: { type: "clone" } }]);
});

it("discovers a new session once pi writes its first message in the source project", async () => {
  const { source, target, client, copies, fork, save } = await fixture();
  expect(await client.request("session/new", { cwd: source, mcpServers: [] })).toMatchObject({
    result: { sessionId: "original" },
  });
  const file = save(source);
  expect(await fork(target)).toMatchObject({ result: { sessionId: "copy" } });
  expect(copies).toEqual([{ cwd: target, file, command: { type: "clone" } }]);
});

it("validates the destination and keeps an unwritten session distinct from an unknown one", async () => {
  const { source, target, client, copies, fork } = await fixture();
  expect(await fork(target)).toMatchObject({
    error: { code: -32602, message: "unknown session: original" },
  });
  expect(await client.request("session/new", { cwd: source, mcpServers: [] })).toMatchObject({
    result: { sessionId: "original" },
  });
  expect(await fork("relative")).toMatchObject({
    error: { code: -32602, message: expect.stringContaining("absolute") },
  });
  expect(await fork(target)).toMatchObject({
    error: { code: -32602, message: "session has nothing to fork yet" },
  });
  expect(copies).toEqual([]);
});
