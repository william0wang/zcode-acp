/**
 * History from the engine's own store (ADR-0040): `AntigravityHistory` reads
 * a conversation the way `agy`'s own replay sends it, and the relay serves it
 * where it answered "History not replayed" — a client attaching while a turn
 * runs, on both faces, and one whose replay the agent refused.
 *
 * The store under test is a real SQLite file with the agent's own `steps`
 * table, filled through a minimal protobuf writer: the reader's SQL, its
 * snapshot handling and its decoded-view cache run exactly as in production.
 */

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

import { AntigravityHistory } from "../src/engines/antigravity/history.js";
import type { HistoryRead } from "../src/engines/history.js";
import type { UpstreamResult } from "../src/relay/upstream.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  answer,
  connect,
  connectV1,
  type FakeUpstream,
  hold,
  newSession,
  newSessionV1,
  refuse,
  startRelay,
  until,
  WORKSPACE,
} from "./relay-helpers.js";
import type { TestClient } from "./v2-helpers.js";

// ---------- a minimal protobuf writer ----------

function varint(n: number): number[] {
  const out: number[] = [];
  for (;;) {
    const byte = n & 0x7f;
    n = Math.floor(n / 128);
    if (n === 0) {
      out.push(byte);
      return out;
    }
    out.push(byte | 0x80);
  }
}

const tag = (field: number, wire: number): number[] => varint(field * 8 + wire);

/** A length-delimited field: a string, a nested message, or bytes. */
const bytes = (field: number, value: Uint8Array): number[] => [
  ...tag(field, 2),
  ...varint(value.length),
  ...value,
];
const str = (field: number, value: string): number[] =>
  bytes(field, new Uint8Array(Buffer.from(value, "utf8")));
const int = (field: number, value: number): number[] => [...tag(field, 0), ...varint(value)];
const message = (...parts: number[][]): Uint8Array => new Uint8Array(parts.flat());

// ---------- the store's rows, as the agent writes them ----------

const USER_INPUT = 14;
const PLANNER_RESPONSE = 15;
const ERROR_MESSAGE = 17;
const CHECKPOINT = 23;
const GENERIC = 132;
const RUNNING = 2;
const DONE = 3;
const CANCELED = 6;
const GENERATING = 8;
const QUEUED = 11;

const step = (type: number, field: number, body: Uint8Array): Uint8Array =>
  message(int(1, type), bytes(field, body));

/** CortexStepUserInput: the prompt as the user sent it. */
const userInput = (prompt: string): Uint8Array => step(USER_INPUT, 19, message(str(2, prompt)));

/** CortexStepPlannerResponse: a thought, then the reply. */
const planner = (thinking: string, reply: string): Uint8Array =>
  step(PLANNER_RESPONSE, 20, message(str(3, thinking), str(1, reply)));

/** CortexStepErrorMessage → CortexErrorDetails.user_error_message. */
const errorStep = (reason: string): Uint8Array =>
  step(ERROR_MESSAGE, 24, message(bytes(3, message(str(1, reason)))));

/** CortexStepMetadata.tool_call (ChatToolCall). */
const toolCall = (id: string, name: string, args: unknown): Uint8Array =>
  message(str(1, id), str(2, name), str(3, JSON.stringify(args)));
const metadata = (call: Uint8Array): Uint8Array => message(bytes(4, call));

/** A `google.protobuf.Any` carrying one of the agent's result payloads. */
const payload = (type: string, value: Uint8Array): number[] =>
  bytes(6, message(str(1, `type.googleapis.com/exa.cortex.core.tools.${type}`), bytes(2, value)));
const readFile = (file: string): Uint8Array => message(str(3, file));
const runCommand = (exitCode?: number): Uint8Array =>
  message(...(exitCode === undefined ? [] : [int(1, exitCode)]));

/** A generic tool step: the display output, then its typed payload. */
const generic = (output: string, result?: number[]): Uint8Array =>
  step(GENERIC, 140, message(bytes(2, message(str(1, output), ...(result ?? [])))));

// The agent's own two-line stamp on a file read, which its replay drops.
const STAMP = "Created at: 2026-12-05T14:03:22+08:00\nFinished at: 2026-12-05T14:03:23+08:00\n";

interface Row {
  idx: number;
  type: number;
  status: number;
  payload: Uint8Array;
  metadata?: Uint8Array;
}

type DatabaseSyncCtor = (typeof import("node:sqlite"))["DatabaseSync"];
type Sqlite = InstanceType<DatabaseSyncCtor>;

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
  DatabaseSync: DatabaseSyncCtor;
};

/** One conversation store with the agent's own `steps` table, in WAL mode. */
class Store {
  readonly file: string;
  private writer: Sqlite | null = null;

  constructor(
    dir: string,
    readonly sessionId: string,
    private readonly Ctor: DatabaseSyncCtor = DatabaseSync,
  ) {
    this.file = path.join(dir, `${sessionId}.db`);
    const db = new Ctor(this.file);
    db.exec("PRAGMA journal_mode = WAL");
    db.exec(
      "CREATE TABLE `steps` (`idx` integer,`step_type` integer NOT NULL DEFAULT 0," +
        "`status` integer NOT NULL DEFAULT 0,`has_subtrajectory` numeric NOT NULL DEFAULT false," +
        "`metadata` blob,`error_details` blob,`permissions` blob,`task_details` blob," +
        "`render_info` blob,`step_payload` blob,`step_format` integer NOT NULL DEFAULT 0," +
        "PRIMARY KEY (`idx`))",
    );
    db.close();
  }

  /** The agent holds the store open while a turn runs on it. */
  open(): void {
    this.writer = new this.Ctor(this.file);
  }

  close(): void {
    this.writer?.close();
    this.writer = null;
  }

  put(row: Row): void {
    const own = !this.writer;
    const db = this.writer ?? new this.Ctor(this.file);
    db.prepare(
      "INSERT OR REPLACE INTO steps (idx, step_type, status, metadata, step_payload) " +
        "VALUES (?, ?, ?, ?, ?)",
    ).run(row.idx, row.type, row.status, row.metadata ?? null, row.payload);
    if (own) db.close();
  }
}

let dir = "";

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "zacp-relay-history-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const history = (cwd = WORKSPACE): AntigravityHistory =>
  new AntigravityHistory({ conversationsDir: dir, cwd });

/** The read's frames; a read that failed fails the test with its reason. */
function updatesOf(read: HistoryRead): Record<string, unknown>[] {
  expect(read, read.ok ? "" : `${read.reason}: ${read.detail}`).toMatchObject({ ok: true });
  return read.ok ? read.updates : [];
}

const text = (value: string): Array<Record<string, unknown>> => [{ type: "text", text: value }];

const chunk = (sessionUpdate: string, body: string): Record<string, unknown> => ({
  sessionUpdate,
  content: { type: "text", text: body },
});

/** A conversation two turns long; its rows are the agent's own shapes. */
function twoTurns(store: Store): void {
  store.put({ idx: 0, type: USER_INPUT, status: DONE, payload: userInput("first question") });
  store.put({ idx: 1, type: PLANNER_RESPONSE, status: DONE, payload: planner("hmm", "hi") });
  store.put({
    idx: 2,
    type: GENERIC,
    status: DONE,
    payload: generic(`${STAMP}line1\nline2`, payload("ReadFile", readFile("/work/repo/src/a.ts"))),
    // The model asked for the file as it spelled it; the payload has the file.
    metadata: metadata(toolCall("call_1", "read_file", { Path: "src/a.ts" })),
  });
  store.put({
    idx: 3,
    type: GENERIC,
    status: DONE,
    payload: generic("ok", payload("RunCommand", runCommand(1))),
    metadata: metadata(
      toolCall("call_2", "run_command", {
        CommandLine: "pnpm test",
        WaitMsBeforeAsync: 1000,
        toolSummary: "Run tests",
      }),
    ),
  });
  store.put({ idx: 4, type: ERROR_MESSAGE, status: DONE, payload: errorStep("quota exhausted") });
  store.put({ idx: 5, type: CHECKPOINT, status: DONE, payload: message() });
}

const RUN_TESTS = { CommandLine: "pnpm test", WaitMsBeforeAsync: 1000, toolSummary: "Run tests" };

describe("AntigravityHistory", () => {
  it("reads a conversation at rest the way the agent's own replay sends it", () => {
    const store = new Store(dir, "c-at-rest");
    twoTurns(store);
    // At rest the agent checkpoints and removes the WAL: nothing is left beside the file.
    expect(existsSync(`${store.file}-wal`)).toBe(false);

    const read = history().read("c-at-rest");
    expect(read).toMatchObject({ ok: true, read: 6 });
    expect(updatesOf(read)).toEqual([
      chunk("user_message_chunk", "first question"),
      chunk("agent_thought_chunk", "hmm"),
      chunk("agent_message_chunk", "hi"),
      {
        sessionUpdate: "tool_call",
        toolCallId: "call_1",
        name: "read_file",
        args: { Path: "src/a.ts" },
        status: "completed",
        kind: "read",
        title: "File src/a.ts", // the payload's file, relative to the agent's directory
        locations: [{ path: "/work/repo/src/a.ts" }],
        rawInput: { Path: "src/a.ts" },
        rawOutput: "line1\nline2", // the agent's stamp is gone
        content: [{ type: "content", content: { type: "text", text: "line1\nline2" } }],
      },
      {
        sessionUpdate: "tool_call",
        toolCallId: "call_2",
        name: "run_command",
        args: RUN_TESTS,
        status: "completed",
        kind: "execute",
        title: "pnpm test",
        rawInput: RUN_TESTS,
        rawOutput: { output: "ok", exit_code: 1 },
        content: [{ type: "content", content: { type: "text", text: "ok" } }],
      },
      chunk("agent_message_chunk", "\n⚠ quota exhausted\n"),
    ]);
  });

  it("a turn in progress: what is done is complete, the running call has no output yet, a queued prompt is not history", () => {
    const store = new Store(dir, "c-running");
    store.open(); // the agent holds the store: everything is still in the WAL
    store.put({ idx: 0, type: USER_INPUT, status: DONE, payload: userInput("first") });
    store.put({
      idx: 1,
      type: GENERIC,
      status: RUNNING,
      payload: generic(""),
      metadata: metadata(toolCall("call_9", "run_command", { CommandLine: "sleep 9" })),
    });
    store.put({ idx: 2, type: USER_INPUT, status: QUEUED, payload: userInput("second") });

    const read = history().read("c-running");
    expect(read).toMatchObject({ ok: true, read: 3 });
    expect(updatesOf(read)).toEqual([
      chunk("user_message_chunk", "first"),
      {
        sessionUpdate: "tool_call",
        toolCallId: "call_9",
        name: "run_command",
        args: { CommandLine: "sleep 9" },
        status: "in_progress",
        kind: "execute",
        title: "sleep 9",
      },
    ]);
    store.close();
  });

  it("a reply still being generated is not history yet; one the user cancelled is", () => {
    const store = new Store(dir, "c-generating");
    store.open();
    store.put({ idx: 0, type: USER_INPUT, status: DONE, payload: userInput("first") });
    // Should the agent write a reply while it streams, a mid-turn attach reads this.
    store.put({
      idx: 1,
      type: PLANNER_RESPONSE,
      status: GENERATING,
      payload: planner("", "half a re"),
    });
    expect(updatesOf(history().read("c-generating"))).toEqual([
      chunk("user_message_chunk", "first"),
    ]);

    // The reply finished: it is history.
    store.put({
      idx: 1,
      type: PLANNER_RESPONSE,
      status: DONE,
      payload: planner("", "half a reply"),
    });
    expect(updatesOf(history().read("c-generating"))).toEqual([
      chunk("user_message_chunk", "first"),
      chunk("agent_message_chunk", "half a reply"),
    ]);

    // A reply cancelled midway stays in the conversation as far as it got.
    store.put({ idx: 2, type: USER_INPUT, status: DONE, payload: userInput("second") });
    store.put({
      idx: 3,
      type: PLANNER_RESPONSE,
      status: CANCELED,
      payload: planner("", "cut off"),
    });
    expect(updatesOf(history().read("c-generating")).slice(2)).toEqual([
      chunk("user_message_chunk", "second"),
      chunk("agent_message_chunk", "cut off"),
    ]);
    store.close();
  });

  it("decodes only what the agent wrote since the last read", () => {
    const store = new Store(dir, "c-incremental");
    store.open();
    store.put({ idx: 0, type: USER_INPUT, status: DONE, payload: userInput("first") });
    const call = metadata(toolCall("call_9", "run_command", { CommandLine: "sleep 9" }));
    store.put({ idx: 1, type: GENERIC, status: RUNNING, payload: generic(""), metadata: call });
    const history_ = history();

    const first = history_.read("c-incremental");
    expect(first).toMatchObject({ ok: true, read: 2 });

    // The turn moves: the call finishes, the reply lands.
    store.put({
      idx: 1,
      type: GENERIC,
      status: DONE,
      payload: generic("done", payload("RunCommand", runCommand(0))),
      metadata: call,
    });
    store.put({ idx: 2, type: PLANNER_RESPONSE, status: DONE, payload: planner("", "finished") });

    const second = history_.read("c-incremental");
    expect(second).toMatchObject({ ok: true, read: 2 });
    // The untouched row is the very frame object of the last read.
    expect(updatesOf(second)[0]).toBe(updatesOf(first)[0]);
    expect(updatesOf(second).slice(1)).toEqual([
      {
        sessionUpdate: "tool_call",
        toolCallId: "call_9",
        name: "run_command",
        args: { CommandLine: "sleep 9" },
        status: "completed",
        kind: "execute",
        title: "sleep 9",
        rawInput: { CommandLine: "sleep 9" },
        rawOutput: { output: "done", exit_code: 0 },
        content: [{ type: "content", content: { type: "text", text: "done" } }],
      },
      chunk("agent_message_chunk", "finished"),
    ]);

    // Nothing written since: nothing decoded.
    expect(history_.read("c-incremental")).toMatchObject({ ok: true, read: 0 });
    store.close();
  });

  it("a command whose exit code the agent does not know says so", () => {
    const store = new Store(dir, "c-exit");
    store.put({
      idx: 0,
      type: GENERIC,
      status: DONE,
      payload: generic("killed", payload("RunCommand", message(int(8, 1)))),
      metadata: metadata(toolCall("call_1", "run_command", { CommandLine: "yes" })),
    });
    expect(updatesOf(history().read("c-exit"))[0]).toMatchObject({
      rawOutput: { output: "killed", exit_code: null },
    });
  });

  it("a row that decodes as another type than its column says makes the conversation unreadable, and nothing cached survives", () => {
    const store = new Store(dir, "c-drift");
    store.put({ idx: 0, type: USER_INPUT, status: DONE, payload: userInput("first") });
    const history_ = history();
    expect(history_.read("c-drift")).toMatchObject({ ok: true, read: 1 });

    // An agent upgrade moved the fields: the payload's own type no longer matches its column.
    store.put({ idx: 1, type: USER_INPUT, status: DONE, payload: message(int(1, 99)) });
    expect(history_.read("c-drift")).toMatchObject({ ok: false, reason: "unreadable" });

    store.put({ idx: 1, type: USER_INPUT, status: DONE, payload: userInput("second") });
    // The view went with the failed read: everything is read again.
    expect(history_.read("c-drift")).toMatchObject({ ok: true, read: 2 });
  });

  it("a payload that is not protobuf is a gap in the history, said once; a store of nothing else is unreadable", () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const history_ = history();
      const mixed = new Store(dir, "c-mixed");
      mixed.put({ idx: 0, type: USER_INPUT, status: DONE, payload: userInput("first") });
      mixed.put({ idx: 1, type: USER_INPUT, status: DONE, payload: userInput("second") });
      mixed.put({
        idx: 2,
        type: USER_INPUT,
        status: DONE,
        payload: new Uint8Array(Buffer.from("{not protobuf")),
      });
      expect(updatesOf(history_.read("c-mixed"))).toEqual([
        chunk("user_message_chunk", "first"),
        chunk("user_message_chunk", "second"),
      ]);
      // The gap is the same row on a later read, and is not reported again.
      expect(updatesOf(history_.read("c-mixed"))).toHaveLength(2);
      expect(
        stderr.mock.calls
          .map((c) => String(c[0]))
          .join("")
          .match(/could not be decoded/g),
      ).toHaveLength(1);

      const broken = new Store(dir, "c-broken");
      broken.put({
        idx: 0,
        type: USER_INPUT,
        status: DONE,
        payload: new Uint8Array(Buffer.from("{not protobuf")),
      });
      expect(history_.read("c-broken")).toMatchObject({ ok: false, reason: "unreadable" });
    } finally {
      stderr.mockRestore();
    }
  });

  it("answers missing for a conversation it has no store for, and for an id that is not one", () => {
    const history_ = history();
    expect(history_.read("never-seen")).toEqual({ ok: false, reason: "missing" });
    expect(history_.read("../../etc/passwd")).toEqual({ ok: false, reason: "missing" });
  });

  it("keeps sixteen views and lets the least recently read give way; a deleted conversation is forgotten", () => {
    const history_ = history();
    for (let n = 0; n < 17; n += 1) {
      const store = new Store(dir, `c-${n}`);
      store.put({ idx: 0, type: USER_INPUT, status: DONE, payload: userInput(`prompt ${n}`) });
    }
    for (let n = 0; n < 16; n += 1) history_.read(`c-${n}`);
    expect(history_.read("c-0")).toMatchObject({ read: 0 }); // read again: the youngest of the sixteen

    history_.read("c-16"); // the seventeenth: the oldest view gives way
    expect(history_.read("c-1")).toMatchObject({ read: 1 });
    expect(history_.read("c-0")).toMatchObject({ read: 0 });

    history_.forget("c-0");
    expect(history_.read("c-0")).toMatchObject({ read: 1 });
  });
});

// ---------- the relay ----------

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

/** A request the test does not want to time out on: the turn it starts is held. */
async function slowRequest(client: TestClient, method: string, params: unknown) {
  const id = nextId++;
  await client.send({ jsonrpc: "2.0", id, method, params });
  await vi.waitFor(() => expect(client.received.some((m) => m.id === id)).toBe(true), {
    timeout: 5_000,
  });
  return client.received.find((m) => m.id === id)!;
}

/** The turn a prompt starts, written the way the agent writes one while it runs. */
function writeRunningTurn(store: Store, prompt: string): void {
  store.put({ idx: 0, type: USER_INPUT, status: DONE, payload: userInput("earlier question") });
  store.put({
    idx: 1,
    type: PLANNER_RESPONSE,
    status: DONE,
    payload: planner("", "earlier answer"),
  });
  store.put({ idx: 2, type: USER_INPUT, status: DONE, payload: userInput(prompt) });
  store.put({
    idx: 3,
    type: GENERIC,
    status: RUNNING,
    payload: generic(""),
    metadata: metadata(toolCall("call_1", "run_command", { CommandLine: "sleep 9" })),
  });
}

// The history as each face spells it: V2 has no `tool_call`, only its update (src/v2/project.ts).
const V1_TURN_KINDS = [
  "user_message_chunk",
  "agent_message_chunk",
  "user_message_chunk",
  "tool_call",
];
const V2_TURN_KINDS = [...V1_TURN_KINDS.slice(0, 3), "tool_call_update"];
const END_TURN = { ok: true, result: { stopReason: "end_turn" } } satisfies UpstreamResult;

describe("the relay serves the store's history", () => {
  it("V2: a resume-only engine serves explicit replay from its store", async () => {
    const { relay, upstream } = await startRelay({
      ok: true,
      result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } },
    });
    relay.history = history();
    twoTurns(new Store(dir, "s-resume-only"));
    const client = await connect(relay);
    const resume = (sessionId: string) =>
      client.request("session/resume", {
        sessionId,
        cwd: WORKSPACE,
        replayFrom: { type: "start" },
      });

    expect((await resume("s-resume-only")).error).toBeUndefined();
    expect(upstream.methods()).toEqual(["initialize", "session/resume"]);
    await until(() =>
      expect(client.updateKinds("s-resume-only")).toEqual([
        "user_message_chunk",
        "agent_thought_chunk",
        "agent_message_chunk",
        "tool_call_update",
        "tool_call_update",
        "agent_message_chunk",
        "replay_complete",
        "state_update",
      ]),
    );
    expect((await resume("s-missing")).error).toMatchObject({ code: -32602 });
    expect(client.updateKinds("s-missing")).toEqual([]);
    expect(upstream.methods()).toEqual(["initialize", "session/resume"]);
  });

  it("V2: a cold store replay finishes before a queued prompt starts upstream", async () => {
    const { relay, upstream } = await startRelay({
      ok: true,
      result: {
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { list: {}, resume: {} } },
      },
    });
    relay.history = history();
    const sessionId = "s-cold-replay";
    const store = new Store(dir, sessionId);
    store.put({ idx: 0, type: USER_INPUT, status: DONE, payload: userInput("earlier") });
    const replayer = await connect(relay);
    const driver = await connect(relay);
    answer(upstream, "session/list", { sessions: [{ sessionId, cwd: WORKSPACE }] });
    await driver.request("session/list", {});
    const releaseResume = hold(upstream, "session/resume");
    const pending = replayer.request("session/resume", {
      sessionId,
      cwd: WORKSPACE,
      replayFrom: { type: "start" },
    });
    await until(() => expect(upstream.methods()).toContain("session/resume"));
    const releases = holdPrompts(upstream);
    upstream.push(sessionId, { sessionUpdate: "session_info_update", title: "Opened title" });
    await until(() => expect(driver.updateKinds(sessionId)).toEqual(["session_info_update"]));
    try {
      await driver.request("session/prompt", { sessionId, prompt: text("next") });
      expect(upstream.methods()).not.toContain("session/prompt");
      expect(replayer.updateKinds(sessionId)).toEqual([]);
    } finally {
      releaseResume({ ok: true, result: {} });
    }
    expect((await pending).error).toBeUndefined();
    await until(() => expect(releases).toHaveLength(1));
    await until(() =>
      expect(replayer.updateKinds(sessionId)).toEqual([
        "user_message_chunk",
        "replay_complete",
        "session_info_update",
        "state_update",
        "user_message",
        "state_update",
      ]),
    );
    releases[0](END_TURN);
  });

  it("V2: a client attaching while a turn runs gets the history, closed by replay_complete", async () => {
    const { relay, upstream } = await startRelay();
    relay.history = history();
    const a = await connect(relay);
    const b = await connect(relay);
    const sid = await newSession(a, upstream, "s-running");
    const releases = holdPrompts(upstream);
    await a.request("session/prompt", { sessionId: sid, prompt: text("long") });
    await until(() => expect(releases).toHaveLength(1));
    const store = new Store(dir, sid);
    store.open();
    writeRunningTurn(store, "long");

    const resume = await b.request("session/resume", {
      sessionId: sid,
      cwd: WORKSPACE,
      replayFrom: { type: "start" },
    });
    expect(resume.error).toBeUndefined();
    // No load over a streaming prompt, and no notice in place of the history.
    expect(upstream.methods()).not.toContain("session/load");
    await until(() =>
      expect(b.updateKinds(sid)).toEqual([
        "user_message",
        "state_update",
        ...V2_TURN_KINDS,
        "replay_complete",
        "state_update",
      ]),
    );
    // The snapshot after the replay still says the turn runs.
    expect(b.sessionUpdates(sid).at(-1)!.update).toEqual({
      sessionUpdate: "state_update",
      state: "running",
    });
    // The running call came without output, under the id its live frames name.
    expect(b.sessionUpdates(sid).at(-3)!.update).toMatchObject({
      sessionUpdate: "tool_call_update",
      toolCallId: "call_1",
      status: "in_progress",
    });
    expect(a.updateKinds(sid)).not.toContain("tool_call_update"); // the history is the asker's alone

    // What the turn sends from here on follows the history, for everyone.
    upstream.push(sid, {
      sessionUpdate: "tool_call_update",
      toolCallId: "call_1",
      status: "completed",
    });
    await until(() => expect(a.updateKinds(sid).at(-1)).toBe("tool_call_update"));
    expect(b.updateKinds(sid).slice(-2)).toEqual(["state_update", "tool_call_update"]);
    store.close();
    releases[0](END_TURN);
  });

  it("V2: the handoff transcript then holds the store's record of the conversation", async () => {
    const { relay, upstream } = await startRelay();
    relay.history = history();
    const a = await connect(relay);
    const b = await connect(relay);
    const sid = await newSession(a, upstream, "s-handoff");
    const releases = holdPrompts(upstream);
    await a.request("session/prompt", { sessionId: sid, prompt: text("long") });
    await until(() => expect(releases).toHaveLength(1));
    writeRunningTurn(new Store(dir, sid), "long");
    await b.request("session/resume", {
      sessionId: sid,
      cwd: WORKSPACE,
      replayFrom: { type: "start" },
    });
    await until(() => expect(b.updateKinds(sid)).toContain("replay_complete"));

    expect((await relay.exportTranscript(sid))?.entries).toEqual([
      { role: "user", text: "earlier question", timestamp: expect.any(Number) },
      { role: "assistant", text: "earlier answer", timestamp: expect.any(Number) },
      { role: "user", text: "long", timestamp: expect.any(Number) },
    ]);
    releases[0](END_TURN);
  });

  it("V2: the handoff transcript keeps the reply still streaming; a queued prompt enters with its turn", async () => {
    const { relay, upstream } = await startRelay();
    relay.history = history();
    const a = await connect(relay);
    const b = await connect(relay);
    const sid = await newSession(a, upstream, "s-streaming");
    const releases = holdPrompts(upstream);
    await a.request("session/prompt", { sessionId: sid, prompt: text("long") });
    await until(() => expect(releases).toHaveLength(1));
    const store = new Store(dir, sid);
    store.open();
    writeRunningTurn(store, "long");
    const transcript = async () =>
      (await relay.exportTranscript(sid))!.entries.map((e) => `${e.role}:${e.text}`);
    const reply = (body: string) => ({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: body },
    });

    upstream.push(sid, reply("Sure, "));
    // It waits behind the turn, and is no part of the transcript until it runs.
    await a.request("session/prompt", { sessionId: sid, prompt: text("and then") });
    await vi.waitFor(async () =>
      expect(await transcript()).toEqual(["user:long", "assistant:Sure, "]),
    );

    await b.request("session/resume", {
      sessionId: sid,
      cwd: WORKSPACE,
      replayFrom: { type: "start" },
    });
    await until(() => expect(b.updateKinds(sid)).toContain("replay_complete"));
    // The store has the history and none of the reply being generated: the
    // part streamed before the attach is not lost behind it.
    upstream.push(sid, reply("adding it."));
    await vi.waitFor(async () =>
      expect(await transcript()).toEqual([
        "user:earlier question",
        "assistant:earlier answer",
        "user:long",
        "assistant:Sure, adding it.",
      ]),
    );

    // The waiting prompt's turn: its row comes with it.
    releases[0](END_TURN);
    await until(() => expect(releases).toHaveLength(2));
    upstream.push(sid, reply("second reply"));
    await vi.waitFor(async () =>
      expect(await transcript()).toEqual([
        "user:earlier question",
        "assistant:earlier answer",
        "user:long",
        "assistant:Sure, adding it.",
        "user:and then",
        "assistant:second reply",
      ]),
    );
    store.close();
    releases[1](END_TURN);
  });

  it("V1: the same history on `session/load`, with no replay marker", async () => {
    const { relay, upstream } = await startRelay();
    relay.history = history();
    const driver = await connectV1(relay);
    const releases = holdPrompts(upstream);
    const sid = await newSessionV1(driver, upstream, "s-v1");
    const pending = slowRequest(driver, "session/prompt", { sessionId: sid, prompt: text("go") });
    await until(() => expect(releases).toHaveLength(1));
    writeRunningTurn(new Store(dir, sid), "go");

    const joiner = await connectV1(relay);
    const loaded = await joiner.request("session/load", {
      sessionId: sid,
      cwd: WORKSPACE,
      mcpServers: [],
    });
    expect(loaded.result).toEqual({});
    expect(upstream.methods()).not.toContain("session/load");
    await until(() => expect(joiner.updateKinds(sid)).toEqual(V1_TURN_KINDS));
    const texts = joiner
      .sessionUpdates(sid)
      .map((p) => (p.update.content as { text?: string } | undefined)?.text ?? "");
    expect(texts).toEqual(["earlier question", "earlier answer", "go", ""]);
    releases[0](END_TURN);
    await pending;
  });

  it("V2: a replay the agent refused is answered from the store", async () => {
    const { relay, upstream } = await startRelay();
    relay.history = history();
    const a = await connect(relay);
    const sid = await newSession(a, upstream, "s-refused");
    twoTurns(new Store(dir, sid));
    refuse(upstream, "session/load", { code: -32602, message: "session is active" });

    const response = await a.request("session/resume", {
      sessionId: sid,
      cwd: WORKSPACE,
      replayFrom: { type: "start" },
    });
    expect(response.error).toBeUndefined();
    expect(upstream.methods()).toContain("session/load");
    await until(() =>
      expect(a.updateKinds(sid)).toEqual([
        "user_message_chunk",
        "agent_thought_chunk",
        "agent_message_chunk",
        "tool_call_update",
        "tool_call_update",
        "agent_message_chunk",
        "replay_complete",
        "state_update",
      ]),
    );
  });

  it("without a store to read, the notice stands", async () => {
    const { relay, upstream } = await startRelay();
    relay.history = history(); // mounted, but the agent wrote no store for this one yet
    const a = await connect(relay);
    const b = await connect(relay);
    const sid = await newSession(a, upstream, "s-nostore");
    const releases = holdPrompts(upstream);
    await a.request("session/prompt", { sessionId: sid, prompt: text("long") });
    await until(() => expect(releases).toHaveLength(1));

    const response = await b.request("session/resume", {
      sessionId: sid,
      cwd: WORKSPACE,
      replayFrom: { type: "start" },
    });
    expect(response.error).toBeUndefined();
    await until(() => expect(b.updateKinds(sid)).toContain("notice"));
    expect(
      b.sessionUpdates(sid).find((p) => p.update.sessionUpdate === "notice")!.update,
    ).toMatchObject({ title: "History not replayed" });
    releases[0](END_TURN);
  });
});
