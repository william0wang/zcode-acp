/**
 * Engine router of the Universal Entry (ADR-0040): a fake ZCode engine behind
 * the router on in-memory streams, and hosted relays as fake child processes
 * answering JSON-RPC lines — the real `HostedRelay` reads and writes them.
 */

import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { EngineProfile, EngineRegistry } from "../src/engines/registry.js";
import { compositeEngineSessionId, engineAliasOf } from "../src/relay/engine-aliases.js";
import { EngineRouter, type EngineRouterHooks } from "../src/relay/engine-router.js";
import {
  HOST_CLIENT_NAME,
  hostedRelayEnv,
  hostedRelayLaunch,
  type SpawnRelayFn,
} from "../src/relay/hosted-relay.js";
import { resetRuntimeCache } from "../src/runtime.js";
import { duplex, TestClient } from "./v2-helpers.js";

type Msg = Record<string, unknown>;

interface Transport {
  readable: ReadableStream<Msg>;
  writable: WritableStream<Msg>;
}

const WORKSPACE = "/work/repo";

const PROFILES: EngineProfile[] = [
  { kind: "zcode", label: "ZCode", shortName: "zcode", builtin: true, spawn: null },
  {
    kind: "antigravity",
    label: "Antigravity",
    shortName: "agy",
    builtin: true,
    spawn: { command: "agy", args: ["acp"], env: {} },
  },
  {
    kind: "pi",
    label: "Pi",
    shortName: "pi",
    builtin: true,
    spawn: { command: "node", args: ["adapter.js"], env: {} },
  },
];

const REGISTRY: EngineRegistry = {
  profiles: new Map(PROFILES.map((profile) => [profile.kind, profile])),
  rejected: [],
  get: (kind) => PROFILES.find((profile) => profile.kind === kind),
  kinds: () => PROFILES.map((profile) => profile.kind),
};

/** What an ACP v1 editor sends as its handshake. */
const V1 = {
  protocolVersion: 1,
  clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false },
  clientInfo: { name: "zed", version: "0.200.0" },
};

const MARTTY = { ...V1, clientInfo: { name: "martty", version: "0.2" } };

const ZCODE_COMMANDS = [
  { name: "compact", description: "Compact the context" },
  { name: "usage", description: "Plan usage" },
];
const AGY_COMMANDS = [{ name: "review", description: "Review the diff" }];

/** A relay whose upstream advertises every session operation. */
const FULL_HELLO = {
  protocolVersion: 1,
  agentCapabilities: {
    loadSession: {},
    sessionCapabilities: { list: {}, resume: {}, close: {}, fork: {}, delete: {} },
  },
};

const text = (value: string): unknown[] => [{ type: "text", text: value }];
const textOf = (prompt: unknown): string =>
  Array.isArray(prompt)
    ? prompt
        .map((block) =>
          block && typeof block === "object" && "text" in block ? String(block.text) : "",
        )
        .join("")
    : "";
const tick = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve));

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

// ---------- the fake ZCode engine ----------

/** The engine's end of the wrapped connection: answers requests, pushes frames. */
class Peer {
  readonly received: Msg[] = [];
  readonly requests: Array<{ id: unknown; method: string; params: Msg }> = [];
  /** Return `{ result }` or `{ error }`; may push updates before answering. Null: the test answers. */
  respond: (method: string, params: Msg) => Msg | null = () => ({ result: {} });
  private readonly writer: WritableStreamDefaultWriter<Msg>;

  constructor(transport: Transport) {
    this.writer = transport.writable.getWriter();
    void (async () => {
      const reader = transport.readable.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        this.received.push(value);
        if (typeof value.method === "string" && value.id !== undefined) {
          const request = {
            id: value.id,
            method: value.method,
            params: (value.params ?? {}) as Msg,
          };
          this.requests.push(request);
          const answer = this.respond(request.method, request.params);
          if (answer) void this.send({ jsonrpc: "2.0", id: request.id, ...answer });
        }
      }
    })();
  }

  send(frame: Msg): Promise<void> {
    return this.writer.write(frame);
  }

  update(sessionId: string, update: Msg): Promise<void> {
    return this.send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
  }

  methods(): string[] {
    return this.requests.map((request) => request.method);
  }

  request(method: string): { id: unknown; method: string; params: Msg } | undefined {
    return this.requests.find((request) => request.method === method);
  }
}

// ---------- the fake hosted relay ----------

interface RelayScript {
  hello?: Msg;
  /** Exit with this text on stderr before the handshake is answered. */
  failStart?: string;
  /** Rows of `session/list`. */
  rows?: Msg[];
  /** `available_commands_update` sent for a new session; null for none. */
  commands?: Msg[] | null;
  newError?: { code: number; message: string };
  holdNew?: Promise<void>;
  holdList?: Promise<void>;
  /** Updates replayed by `session/load`. */
  replayOnLoad?: Msg[];
  /** Ask a permission in the middle of every prompt, until it is answered. */
  askOnPrompt?: boolean;
  /** Never answer `session/set_mode`. */
  holdSetMode?: boolean;
  /** Leave every `session/prompt` unanswered until the router cancels it. */
  holdPrompt?: boolean;
  /** Answer `session/resume` with this error — an engine that lost the conversation. */
  resumeError?: { code: number; message: string };
  /** Number the first session this relay creates from here (tells two relays' ids apart). */
  startFrom?: number;
}

/** A `zcode-acp server --backend <kind>` process: JSON-RPC lines over stdio. */
class FakeRelay extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  /** What the router wrote to the relay. */
  readonly received: Msg[] = [];
  /** What the relay wrote out. */
  readonly sent: Msg[] = [];
  killed: string | null = null;
  private counter = 100;
  private created = 0;
  private readonly askWaiters = new Map<number, () => void>();
  private readonly held = new Map<unknown, Msg>();
  private readonly prefix: string;

  constructor(
    readonly kind: string,
    readonly cwd: string,
    readonly env: NodeJS.ProcessEnv,
    readonly script: RelayScript = {},
  ) {
    super();
    this.prefix = kind === "pi" ? "p" : "up";
    this.created = script.startFrom ?? 0;
    createInterface({ input: this.stdin }).on("line", (line) => this.onLine(line));
  }

  get pid(): undefined {
    return undefined;
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    this.killed = signal;
    setImmediate(() => this.exit(0, signal));
    return true;
  }

  /** The process went away on its own. */
  die(stderr = ""): void {
    if (stderr) this.stderr.write(stderr);
    this.exit(1, null);
  }

  private exit(code: number, signal: string | null): void {
    this.stdout.end();
    this.emit("exit", code, signal);
  }

  write(frame: Msg): void {
    this.sent.push(frame);
    this.stdout.write(`${JSON.stringify(frame)}\n`);
  }

  push(method: string, params: Msg): void {
    this.write({ jsonrpc: "2.0", method, params });
  }

  update(sessionId: string, update: Msg): void {
    this.push("session/update", { sessionId, update });
  }

  answer(id: unknown, result: unknown): void {
    this.write({ jsonrpc: "2.0", id, result });
  }

  fail(id: unknown, error: { code: number; message: string }): void {
    this.write({ jsonrpc: "2.0", id, error });
  }

  requests(method: string): Msg[] {
    return this.received.filter((frame) => frame.method === method);
  }

  request(method: string): Msg | undefined {
    return this.requests(method)[0];
  }

  methods(): string[] {
    return this.received.flatMap((frame) =>
      typeof frame.method === "string" ? [frame.method] : [],
    );
  }

  /** The asks the relay is still waiting on, by the id it used. */
  asks(): Array<{ id: number; method: string; params: Msg }> {
    return [...this.askWaiters.keys()].map((id) => {
      const ask = this.sent.find((frame) => frame.id === id)!;
      return { id, method: ask.method as string, params: ask.params as Msg };
    });
  }

  private onLine(line: string): void {
    const frame = JSON.parse(line) as Msg;
    this.received.push(frame);
    if (frame.method === undefined) {
      const waiter = this.askWaiters.get(frame.id as number);
      if (waiter) {
        this.askWaiters.delete(frame.id as number);
        waiter();
      }
      return;
    }
    void this.handle(frame);
  }

  private async handle(frame: Msg): Promise<void> {
    const params = (frame.params ?? {}) as Msg;
    switch (frame.method) {
      case "initialize":
        if (this.script.failStart) {
          await tick();
          this.die(this.script.failStart);
          return;
        }
        this.answer(frame.id, this.script.hello ?? FULL_HELLO);
        return;
      case "session/new": {
        if (this.script.holdNew) await this.script.holdNew;
        if (this.script.newError) {
          this.fail(frame.id, this.script.newError);
          return;
        }
        const sessionId = `${this.prefix}-${++this.created}`;
        if (this.script.commands !== null) {
          this.update(sessionId, {
            sessionUpdate: "available_commands_update",
            availableCommands: this.script.commands ?? AGY_COMMANDS,
          });
        }
        this.answer(frame.id, {
          sessionId,
          configOptions: [
            {
              id: "model",
              name: "Model",
              category: "model",
              type: "select",
              currentValue: "m1",
              options: [{ value: "m1", name: "M1" }],
            },
          ],
          modes: { currentModeId: "build", availableModes: [{ id: "build", name: "Build" }] },
        });
        return;
      }
      case "session/list":
        if (this.script.holdList) await this.script.holdList;
        this.answer(frame.id, { sessions: this.script.rows ?? [] });
        return;
      case "session/resume":
        if (this.script.resumeError) {
          this.fail(frame.id, this.script.resumeError);
          return;
        }
        this.answer(frame.id, {});
        return;
      case "session/load":
        for (const update of this.script.replayOnLoad ?? []) {
          this.update(params.sessionId as string, update);
        }
        this.answer(frame.id, {});
        return;
      case "session/fork":
        this.answer(frame.id, { sessionId: `${this.prefix}-${++this.created}` });
        return;
      case "$/cancel_request": {
        // What an agent does with a cancelled prompt: it ends the turn cancelled.
        const prompt = this.held.get(params.requestId);
        if (prompt) {
          this.held.delete(params.requestId);
          this.answer(prompt.id, { stopReason: "cancelled" });
        }
        return;
      }
      case "session/prompt":
        if (this.script.holdPrompt) {
          this.held.set(frame.id, frame);
          return;
        }
        await this.prompt(frame, params);
        return;
      case "session/set_mode":
        if (!this.script.holdSetMode) this.answer(frame.id, {});
        return;
      default:
        this.answer(frame.id, {});
    }
  }

  private async prompt(frame: Msg, params: Msg): Promise<void> {
    const sessionId = params.sessionId as string;
    this.update(sessionId, {
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: textOf(params.prompt) },
    });
    if (this.script.askOnPrompt) {
      const id = this.counter++;
      this.write({
        jsonrpc: "2.0",
        id,
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: { toolCallId: "tc1", title: "run tests", kind: "execute" },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        },
      });
      await new Promise<void>((resolve) => this.askWaiters.set(id, resolve));
    }
    this.update(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `hello from ${this.kind}` },
    });
    this.answer(frame.id, { stopReason: "end_turn" });
  }
}

// ---------- the harness ----------

interface MountOptions {
  /** Reuse another harness's environment (and so its alias store). */
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  listBudgetMs?: number;
  callTimeoutMs?: number;
  scripts?: Map<string, RelayScript>;
}

interface Harness {
  router: EngineRouter;
  editor: TestClient;
  engine: Peer;
  relays: FakeRelay[];
  retire: ReturnType<typeof vi.fn>;
  env: NodeJS.ProcessEnv;
}

const scratches: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  resetRuntimeCache();
  for (const dir of scratches.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function mount(options: MountOptions = {}): Harness {
  let scratch = options.env?.HOME;
  if (!scratch) {
    scratch = mkdtempSync(path.join(tmpdir(), "zacp-engine-router-"));
    scratches.push(scratch);
  }
  const env = { HOME: scratch, ...(options.env ?? {}) };
  const relays: FakeRelay[] = [];
  const scripts = options.scripts ?? new Map<string, RelayScript>();
  const spawnRelay: SpawnRelayFn = (kind, cwd, childEnv) => {
    const relay = new FakeRelay(kind, cwd, childEnv, scripts.get(kind));
    relays.push(relay);
    return relay as unknown as ChildProcessWithoutNullStreams;
  };
  const retire = vi.fn(async () => undefined);
  const hooks: EngineRouterHooks = { cwd: () => WORKSPACE, retireOnEngine: retire };
  const router = new EngineRouter({
    hooks,
    registry: () => REGISTRY,
    env,
    spawnRelay,
    now: options.now,
    listBudgetMs: options.listBudgetMs,
    callTimeoutMs: options.callTimeoutMs,
  });
  const d = duplex();
  const wrapped = router.wrap(d.agentSide as never);
  const engine = new Peer(wrapped as unknown as Transport);
  const editor = new TestClient(d.clientSide);
  let sessions = 0;
  engine.respond = (method, params) => {
    const sid = params.sessionId as string;
    switch (method) {
      case "initialize":
        return { result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } };
      case "session/new": {
        const created = `t${++sessions}`;
        // As the ZCode engine does: its command list goes out before the answer.
        void engine.update(created, {
          sessionUpdate: "available_commands_update",
          availableCommands: ZCODE_COMMANDS,
        });
        return {
          result: {
            sessionId: created,
            modes: { currentModeId: "code", availableModes: [{ id: "code", name: "Code" }] },
            configOptions: [{ id: "thought", name: "Thought", category: "thought" }],
          },
        };
      }
      case "session/prompt":
        void engine.update(sid, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "hello from zcode" },
        });
        return { result: { stopReason: "end_turn" } };
      case "session/load":
        if (sid === "old") {
          void engine.update(sid, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "an old reply" },
          });
        }
        return { result: { configOptions: [] } };
      case "session/list":
        return { result: { sessions: [{ sessionId: "old", cwd: WORKSPACE, title: "old" }] } };
      default:
        return { result: {} };
    }
  };
  return { router, editor, engine, relays, retire, env };
}

async function handshake(h: Harness, initialize: Msg = V1): Promise<void> {
  const response = await h.editor.request("initialize", initialize);
  expect(response.result).toMatchObject({ protocolVersion: 1 });
}

/** Create a thread on the ZCode engine; its id as the editor knows it. */
async function newThread(h: Harness): Promise<string> {
  const response = await h.editor.request("session/new", {
    cwd: WORKSPACE,
    mcpServers: [{ name: "notes", command: "notes-mcp" }],
  });
  const sid = response.result?.sessionId;
  expect(typeof sid).toBe("string");
  return sid as string;
}

/** Run a `/engine:<name>` command; the text the editor was told. */
async function command(h: Harness, sessionId: string, name: string): Promise<string> {
  const before = h.editor.received.length;
  const response = await h.editor.request("session/prompt", {
    sessionId,
    prompt: text(`/${name}`),
  });
  expect(response.error, JSON.stringify(response)).toBeUndefined();
  expect(response.result).toEqual({ stopReason: "end_turn" });
  const chunks = h.editor.received
    .slice(before)
    .filter(
      (frame) =>
        frame.method === "session/update" &&
        (frame.params as { sessionId: string }).sessionId === sessionId,
    )
    .map((frame) => (frame.params as { update: Msg }).update)
    .filter((update) => update.sessionUpdate === "agent_message_chunk")
    .map((update) => (update.content as { text: string }).text);
  return chunks.at(-1) ?? "";
}

/** Command names of the last `available_commands_update` the editor got for the thread. */
function commandNames(h: Harness, sessionId: string): string[] {
  const lists = h.editor
    .sessionUpdates(sessionId)
    .filter((p) => p.update.sessionUpdate === "available_commands_update");
  const last = lists.at(-1)?.update.availableCommands as Array<{ name: string }> | undefined;
  return (last ?? []).map((entry) => entry.name);
}

/** Every frame the editor got for the thread since `before`; a response shows as `<response>`. */
function framesSince(h: Harness, sessionId: string, before: number): string[] {
  return h.editor.received.slice(before).flatMap((frame) => {
    if (frame.method === "session/update") {
      const params = frame.params as { sessionId: string; update: { sessionUpdate: string } };
      return params.sessionId === sessionId ? [params.update.sessionUpdate] : [];
    }
    return frame.method === undefined && frame.id !== undefined ? ["<response>"] : [];
  });
}

function relayOf(h: Harness, kind: string, which: "first" | "last"): FakeRelay {
  const matching = h.relays.filter((candidate) => candidate.kind === kind);
  const relay = which === "first" ? matching[0] : matching.at(-1);
  expect(relay, `a relay was spawned for ${kind}`).toBeDefined();
  return relay!;
}

const agy = (h: Harness): FakeRelay => relayOf(h, "antigravity", "first");
const pi = (h: Harness): FakeRelay => relayOf(h, "pi", "first");

describe("the engine router on an unbound thread", () => {
  it("passes every frame between the editor and the ZCode engine untouched", async () => {
    const h = mount();
    await handshake(h);
    const sid = await newThread(h);
    const response = await h.editor.request("session/prompt", {
      sessionId: sid,
      prompt: text("hello"),
    });
    expect(response.result).toEqual({ stopReason: "end_turn" });
    expect(h.engine.methods()).toEqual(["initialize", "session/new", "session/prompt"]);
    expect(h.engine.request("session/prompt")?.params).toEqual({
      sessionId: sid,
      prompt: text("hello"),
    });
    expect(h.editor.sessionUpdates(sid).at(-1)?.update).toEqual({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "hello from zcode" },
    });
    expect(h.relays).toHaveLength(0);
  });

  it("offers one /engine:<short> per other engine on a fresh thread, and withdraws them at its first message", async () => {
    const h = mount();
    await handshake(h);
    const before = h.editor.received.length;
    const sid = await newThread(h);
    // The engine's list went out ahead of its answer: the offer follows the answer.
    expect(framesSince(h, sid, before).slice(0, 3)).toEqual([
      "available_commands_update",
      "<response>",
      "available_commands_update",
    ]);
    expect(commandNames(h, sid)).toEqual(["compact", "usage", "engine:agy", "engine:pi"]);
    const offered = h.editor
      .sessionUpdates(sid)
      .at(-1)!
      .update.availableCommands.filter((entry: { name: string }) =>
        String(entry.name).startsWith("engine:"),
      );
    expect(offered[1]).toMatchObject({
      name: "engine:pi",
      description: "Run this thread on Pi instead of ZCode (until its first message)",
    });

    await h.editor.request("session/prompt", { sessionId: sid, prompt: text("hello") });
    expect(commandNames(h, sid)).toEqual(["compact", "usage"]);

    // A list the engine sends later for a started thread is not touched.
    await h.engine.update(sid, {
      sessionUpdate: "available_commands_update",
      availableCommands: [...ZCODE_COMMANDS, { name: "goal", description: "g" }],
    });
    await vi.waitFor(() => expect(commandNames(h, sid)).toEqual(["compact", "usage", "goal"]));
  });

  it("offers nothing to Martty or to a V2 client, and widens no list for them", async () => {
    for (const initialize of [MARTTY, { ...V1, protocolVersion: 2 }]) {
      const h = mount();
      await handshake(h, initialize);
      const sid = await newThread(h);
      await tick();
      expect(commandNames(h, sid)).toEqual(["compact", "usage"]);
      const listed = await h.editor.request("session/list", {});
      expect(listed.result).toEqual({
        sessions: [{ sessionId: "old", cwd: WORKSPACE, title: "old" }],
      });
      expect(h.relays).toHaveLength(0);
    }
  });

  it("answers a typed command where it is not offered, without a relay and without a model turn", async () => {
    const martty = mount();
    await handshake(martty, MARTTY);
    const sid = await newThread(martty);
    expect(await command(martty, sid, "engine:pi")).toBe(
      "Switching engines is not offered in the terminal — start the thread in an editor.",
    );
    // Martty tracks a turn by the running notifications: the short turn must end one.
    for (const method of ["$/zcode/turnState", "_zcode/turnState"]) {
      expect(martty.editor.notifications(method).at(-1)?.params).toEqual({
        sessionId: sid,
        running: false,
      });
    }

    const v2 = mount();
    await handshake(v2, { ...V1, protocolVersion: 2, clientInfo: { name: "cli", version: "1" } });
    const other = await newThread(v2);
    expect(await command(v2, other, "engine:agy")).toBe(
      "Switching engines is available in ACP v1 editors only.",
    );
    expect(v2.editor.notifications("$/zcode/turnState")).toHaveLength(0);
    for (const h of [martty, v2]) {
      expect(h.relays).toHaveLength(0);
      expect(h.engine.methods()).toEqual(["initialize", "session/new"]);
    }
  });

  it("names the known engines for an unknown one and leaves the thread fresh", async () => {
    const h = mount();
    await handshake(h);
    const sid = await newThread(h);
    expect(await command(h, sid, "engine:nope")).toBe(
      'No engine named "nope" here. Known: engine:zcode, engine:agy, engine:pi.',
    );
    expect(h.engine.methods()).toEqual(["initialize", "session/new"]);
    expect(await command(h, sid, "engine:pi")).toBe("This thread now runs on Pi.");
  });

  it("refuses the switch once the thread ran a message, or when it was never seen empty", async () => {
    const h = mount();
    await handshake(h);
    const started = await newThread(h);
    await h.editor.request("session/prompt", { sessionId: started, prompt: text("hello") });
    expect(await command(h, started, "engine:pi")).toBe(
      "/engine:pi works only before a thread's first message. Start a new thread to run it on Pi.",
    );
    // Conversation content reaching a thread ends its freshness too, whatever a load answers.
    const loaded = await newThread(h);
    await h.engine.update(loaded, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "a late replay" },
    });
    await tick();
    expect(await command(h, loaded, "engine:pi")).toContain(
      "works only before a thread's first message",
    );
    // A load that replayed nothing proves a thread as empty as a new one.
    const empty = await newThread(h);
    await h.editor.request("session/load", { sessionId: empty });
    expect(await command(h, empty, "engine:pi")).toBe("This thread now runs on Pi.");
    expect(h.relays).toHaveLength(1);
  });

  it("leaves a prompt that merely contains the command text to the engine", async () => {
    const h = mount();
    await handshake(h);
    const sid = await newThread(h);
    await h.editor.request("session/prompt", {
      sessionId: sid,
      prompt: text("use /engine:pi please"),
    });
    expect(h.engine.request("session/prompt")?.params.prompt).toEqual(
      text("use /engine:pi please"),
    );
    expect(h.relays).toHaveLength(0);
  });
});

describe("a thread bound to another engine", () => {
  it("binds a fresh thread on /engine:<short> and answers the command as a short turn", async () => {
    const h = mount({
      env: {
        ZCODE_ACP_REMOTE_ORIGIN: "serve",
        ZCODE_ACP_RESUME_SESSION: "sess_boot",
        ZCODE_ACP_TAB_TITLE: "x",
        PATH: "/usr/bin",
      },
    });
    await handshake(h);
    const sid = await newThread(h);
    const before = h.editor.received.length;
    expect(await command(h, sid, "engine:agy")).toBe("This thread now runs on Antigravity.");

    const relay = agy(h);
    expect(relay.cwd).toBe(WORKSPACE);
    expect(relay.env).toMatchObject({ ZCODE_ACP_RELAY_HOSTED: "1", PATH: "/usr/bin" });
    for (const name of [
      "ZCODE_ACP_REMOTE_ORIGIN",
      "ZCODE_ACP_RESUME_SESSION",
      "ZCODE_ACP_TAB_TITLE",
    ]) {
      expect(relay.env[name]).toBeUndefined();
    }
    expect(relay.request("initialize")?.params).toMatchObject({
      protocolVersion: 1,
      clientInfo: { name: HOST_CLIENT_NAME },
      clientCapabilities: V1.clientCapabilities,
    });
    // The engine's conversation is created where the editor created the thread, with its MCP servers.
    expect(relay.request("session/new")?.params).toMatchObject({
      cwd: WORKSPACE,
      mcpServers: [{ name: "notes", command: "notes-mcp" }],
    });
    expect(engineAliasOf(sid, h.env)).toMatchObject({
      kind: "antigravity",
      sessionId: "up-1",
      cwd: WORKSPACE,
    });
    expect(h.retire).toHaveBeenCalledWith(sid);

    // The relay's own frames for its new session, then the engine's choices, then the answer.
    expect(framesSince(h, sid, before)).toEqual([
      "available_commands_update",
      "config_option_update",
      "current_mode_update",
      "agent_message_chunk",
      "<response>",
    ]);
    expect(commandNames(h, sid)).toEqual(["review", "engine:zcode"]);
    const config = h.editor
      .sessionUpdates(sid)
      .find((p) => p.update.sessionUpdate === "config_option_update")!.update;
    expect(config.configOptions).toMatchObject([{ id: "model", currentValue: "m1" }]);
    // The ZCode engine never saw the command.
    expect(h.engine.methods()).toEqual(["initialize", "session/new"]);
  });

  it("shows only /engine:zcode when the engine offers no commands of its own", async () => {
    const h = mount({ scripts: new Map([["antigravity", { commands: null }]]) });
    await handshake(h);
    const sid = await newThread(h);
    expect(await command(h, sid, "engine:agy")).toBe("This thread now runs on Antigravity.");
    expect(commandNames(h, sid)).toEqual(["engine:zcode"]);
  });

  it("routes the thread's frames to the relay under the engine's session id and maps the answers back", async () => {
    const h = mount();
    await handshake(h);
    const sid = await newThread(h);
    await command(h, sid, "engine:pi");
    const relay = pi(h);

    const response = await h.editor.request("session/prompt", {
      sessionId: sid,
      prompt: text("hello pi"),
    });
    expect(response.result).toEqual({ stopReason: "end_turn" });
    const sent = relay.request("session/prompt")!;
    expect(sent.params).toMatchObject({ sessionId: "p-1", prompt: text("hello pi") });
    // The request id is the router's: the relay never sees the editor's.
    expect(sent.id).toMatch(/^f-er-[0-9a-f]{8}:\d+$/);
    expect(h.editor.updateKinds(sid).slice(-2)).toEqual([
      "user_message_chunk",
      "agent_message_chunk",
    ]);
    expect(h.engine.methods()).toEqual(["initialize", "session/new"]);

    // Residue the ZCode engine still sends for the thread never reaches the editor.
    await h.engine.update(sid, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "zcode residue" },
    });
    await h.engine.update("t-other", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "another thread" },
    });
    await vi.waitFor(() => expect(h.editor.sessionUpdates("t-other")).toHaveLength(1));
    const texts = h.editor
      .sessionUpdates(sid)
      .map((p) => (p.update.content as { text?: string } | undefined)?.text);
    expect(texts).not.toContain("zcode residue");

    // A cancel reaches the relay as the editor sent it, session id aside.
    await h.editor.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: sid } });
    await vi.waitFor(() =>
      expect(relay.received).toContainEqual({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId: "p-1" },
      }),
    );
  });

  it("brings a relay's ask to the editor under its own thread and carries the answer and a cancel back", async () => {
    const h = mount({ scripts: new Map([["antigravity", { askOnPrompt: true }]]) });
    await handshake(h);
    const sid = await newThread(h);
    await command(h, sid, "engine:agy");
    const relay = agy(h);

    const pending = h.editor.request("session/prompt", {
      sessionId: sid,
      prompt: text("run the tests"),
    });
    await vi.waitFor(() => expect(h.editor.asked).toHaveLength(1));
    const ask = h.editor.asked[0];
    expect(ask.method).toBe("session/request_permission");
    expect(String(ask.id)).toMatch(/^relay-er-[0-9a-f]{8}:\d+$/);
    expect(ask.params).toMatchObject({ sessionId: sid, toolCall: { toolCallId: "tc1" } });

    await h.editor.send({ jsonrpc: "2.0", id: ask.id, result: { outcome: { optionId: "allow" } } });
    expect((await pending).result).toEqual({ stopReason: "end_turn" });
    expect(relay.received).toContainEqual({
      jsonrpc: "2.0",
      id: 100,
      result: { outcome: { optionId: "allow" } },
    });

    // A cancelled ask: the cancel reaches the relay under the id it used.
    const second = h.editor.request("session/prompt", { sessionId: sid, prompt: text("again") });
    await vi.waitFor(() => expect(h.editor.asked).toHaveLength(2));
    const cancelled = h.editor.asked[1];
    await h.editor.send({
      jsonrpc: "2.0",
      method: "$/cancel_request",
      params: { requestId: cancelled.id },
    });
    await vi.waitFor(() =>
      expect(relay.received).toContainEqual({
        jsonrpc: "2.0",
        method: "$/cancel_request",
        params: { requestId: 101 },
      }),
    );
    // The relay's ask stays answerable after the cancel.
    await h.editor.send({ jsonrpc: "2.0", id: cancelled.id, result: { outcome: {} } });
    expect((await second).result).toEqual({ stopReason: "end_turn" });
  });

  it("carries the cancel of the editor's own request to the relay under the router's id", async () => {
    const h = mount({ scripts: new Map([["antigravity", { holdPrompt: true }]]) });
    await handshake(h);
    const sid = await newThread(h);
    await command(h, sid, "engine:agy");
    const relay = agy(h);

    await h.editor.send({
      jsonrpc: "2.0",
      id: "mine-7",
      method: "session/prompt",
      params: { sessionId: sid, prompt: text("a long turn") },
    });
    await vi.waitFor(() => expect(relay.request("session/prompt")).toBeDefined());
    const relayId = relay.request("session/prompt")!.id as string;
    const engineSaw = h.engine.received.length;

    await h.editor.send({
      jsonrpc: "2.0",
      method: "$/cancel_request",
      params: { requestId: "mine-7" },
    });
    await vi.waitFor(() =>
      expect(relay.received).toContainEqual({
        jsonrpc: "2.0",
        method: "$/cancel_request",
        params: { requestId: relayId },
      }),
    );
    // The ZCode engine was never asked: the request was never its.
    await vi.waitFor(() => expect(h.editor.received.some((f) => f.id === "mine-7")).toBe(true));
    expect(h.editor.received.find((f) => f.id === "mine-7")!.result).toEqual({
      stopReason: "cancelled",
    });
    expect(h.engine.received.slice(engineSaw).some((f) => f.method === "$/cancel_request")).toBe(
      false,
    );
  });

  it("keeps the frames of a thread the editor does not own away from the editor", async () => {
    const h = mount();
    await handshake(h);
    const sid = await newThread(h);
    await command(h, sid, "engine:agy");
    const relay = agy(h);
    const seen = h.editor.received.length;
    const engineSaw = h.engine.received.length;
    relay.update("up-77", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "somebody else's thread" },
    });
    relay.push("session/request_permission", {
      sessionId: "up-77",
      toolCall: { toolCallId: "tc", title: "t", kind: "execute" },
      options: [],
    });
    relay.push("session/request_permission", { options: [] });
    await tick();
    await tick();
    expect(h.editor.received).toHaveLength(seen);
    expect(h.engine.received).toHaveLength(engineSaw);
  });

  it("holds a thread's frames while its command is at work, then routes them by the outcome", async () => {
    const gate = deferred();
    const h = mount({ scripts: new Map([["antigravity", { holdNew: gate.promise }]]) });
    await handshake(h);
    const sid = await newThread(h);
    await h.editor.send({
      jsonrpc: "2.0",
      id: "cmd",
      method: "session/prompt",
      params: { sessionId: sid, prompt: text("/engine:agy") },
    });
    await vi.waitFor(() => expect(agy(h).request("session/new")).toBeDefined());
    const queued = h.editor.request("session/prompt", {
      sessionId: sid,
      prompt: text("too fast"),
    });
    await tick();
    expect(h.engine.requests.filter((request) => request.method === "session/prompt")).toHaveLength(
      0,
    );

    gate.resolve();
    expect((await queued).result).toEqual({ stopReason: "end_turn" });
    const relay = agy(h);
    expect(relay.methods()).toEqual(["initialize", "session/new", "session/prompt"]);
    expect(relay.request("session/prompt")?.params.sessionId).toBe("up-1");
    expect(h.engine.methods()).toEqual(["initialize", "session/new"]);
  });

  it("refuses a second engine for a thread that already runs on one", async () => {
    const h = mount();
    await handshake(h);
    const sid = await newThread(h);
    await command(h, sid, "engine:agy");
    expect(await command(h, sid, "engine:pi")).toBe(
      "/engine:pi works only before a thread's first message — this one already runs on Antigravity.",
    );
    expect(h.relays).toHaveLength(1);
  });

  it("withdraws /engine:zcode when the thread begins on the engine", async () => {
    const h = mount();
    await handshake(h);
    const sid = await newThread(h);
    await command(h, sid, "engine:agy");
    expect(commandNames(h, sid)).toEqual(["review", "engine:zcode"]);
    await h.editor.request("session/prompt", { sessionId: sid, prompt: text("go") });
    expect(commandNames(h, sid)).toEqual(["review"]);
    expect(await command(h, sid, "engine:zcode")).toBe(
      "/engine:zcode works only on a thread that was moved from ZCode before its first message.",
    );
  });

  it("answers a request in flight when the relay dies, and reopens the thread on the next relay", async () => {
    const h = mount({ scripts: new Map([["antigravity", { holdSetMode: true }]]) });
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await handshake(h);
    const sid = await newThread(h);
    await command(h, sid, "engine:agy");
    const first = agy(h);

    const inflight = h.editor.request("session/set_mode", { sessionId: sid, modeId: "build" });
    await vi.waitFor(() => expect(first.request("session/set_mode")).toBeDefined());
    first.die("upstream agent exited\n");
    expect((await inflight).error).toMatchObject({
      code: -32603,
      message: 'engine "antigravity" stopped while the request was in flight',
    });

    const response = await h.editor.request("session/prompt", {
      sessionId: sid,
      prompt: text("after the restart"),
    });
    expect(response.result).toEqual({ stopReason: "end_turn" });
    const second = relayOf(h, "antigravity", "last");
    expect(second).not.toBe(first);
    // The relay that restarted lost the thread: it is resumed before the prompt,
    // with the servers the editor created the thread with (a resume replaces them).
    expect(second.methods()).toEqual(["initialize", "session/resume", "session/prompt"]);
    expect(second.request("session/resume")?.params).toMatchObject({
      sessionId: "up-1",
      cwd: WORKSPACE,
      mcpServers: [{ name: "notes", command: "notes-mcp" }],
    });
    expect(second.request("session/prompt")?.params.sessionId).toBe("up-1");
  });

  it("reopens a thread with the MCP servers the editor declared last", async () => {
    const h = mount();
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await handshake(h);
    const sid = await newThread(h);
    await command(h, sid, "engine:agy");
    // A load re-declares the thread's servers: they are the thread's from now on.
    await h.editor.request("session/load", {
      sessionId: sid,
      cwd: WORKSPACE,
      mcpServers: [{ name: "ctx", command: "ctx-mcp", args: ["-y"] }],
    });
    agy(h).die();

    const response = await h.editor.request("session/prompt", {
      sessionId: sid,
      prompt: text("after the restart"),
    });
    expect(response.result).toEqual({ stopReason: "end_turn" });
    const resume = relayOf(h, "antigravity", "last").request("session/resume");
    expect(resume?.params).toEqual({
      sessionId: "up-1",
      cwd: WORKSPACE,
      mcpServers: [{ name: "ctx", command: "ctx-mcp", args: ["-y"] }],
    });
  });

  it("reopens through a load when the relay cannot resume, and the internal replay never reaches the editor", async () => {
    const scripts = new Map<string, RelayScript>([
      [
        "antigravity",
        {
          hello: {
            protocolVersion: 1,
            agentCapabilities: { loadSession: {}, sessionCapabilities: { list: {} } },
          },
          replayOnLoad: [
            {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "old history" },
            },
          ],
        },
      ],
    ]);
    const h = mount({ scripts });
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await handshake(h);
    const sid = await newThread(h);
    await command(h, sid, "engine:agy");
    agy(h).die();

    const response = await h.editor.request("session/prompt", {
      sessionId: sid,
      prompt: text("after the restart"),
    });
    expect(response.result).toEqual({ stopReason: "end_turn" });
    const relay = relayOf(h, "antigravity", "last");
    expect(relay.methods()).toEqual(["initialize", "session/load", "session/prompt"]);
    const texts = h.editor
      .sessionUpdates(sid)
      .filter((p) => p.update.sessionUpdate === "agent_message_chunk")
      .map((p) => (p.update.content as { text: string }).text);
    expect(texts).toEqual(["This thread now runs on Antigravity.", "hello from antigravity"]);
  });

  it("creates a never-prompted thread's conversation again when the relay lost it", async () => {
    // pi writes no file for an empty session: a relay that restarted cannot
    // reopen one, and there is nothing in it to lose.
    const scripts = new Map<string, RelayScript>([
      ["pi", { resumeError: { code: -32602, message: "unknown session: p-1" } }],
    ]);
    const h = mount({ scripts });
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await handshake(h);
    const sid = await newThread(h);
    await command(h, sid, "engine:pi");
    pi(h).die();
    scripts.get("pi")!.startFrom = 5;

    const response = await h.editor.request("session/prompt", {
      sessionId: sid,
      prompt: text("the first message"),
    });
    expect(response.result).toEqual({ stopReason: "end_turn" });
    const second = relayOf(h, "pi", "last");
    expect(second.methods()).toEqual([
      "initialize",
      "session/resume",
      "session/new",
      "session/prompt",
    ]);
    // Created as the thread was at first, servers included; the prompt rides the new id.
    expect(second.request("session/new")?.params).toEqual({
      cwd: WORKSPACE,
      mcpServers: [{ name: "notes", command: "notes-mcp" }],
    });
    expect(second.request("session/prompt")?.params.sessionId).toBe("p-6");
    expect(engineAliasOf(sid, h.env)).toMatchObject({
      kind: "pi",
      sessionId: "p-6",
      started: true,
    });
    const texts = h.editor
      .sessionUpdates(sid)
      .filter((p) => p.update.sessionUpdate === "agent_message_chunk")
      .map((p) => (p.update.content as { text: string }).text);
    expect(texts.at(-1)).toBe("hello from pi");
  });

  it("creates it again on a process that knows the thread from the alias store alone", async () => {
    const first = mount();
    await handshake(first);
    const sid = await newThread(first);
    await command(first, sid, "engine:pi");

    // The first process is gone with its relay; the thread never ran a prompt.
    const scripts = new Map<string, RelayScript>([
      ["pi", { resumeError: { code: -32602, message: "unknown session: p-1" }, startFrom: 5 }],
    ]);
    const second = mount({ env: first.env, scripts });
    await handshake(second);
    const response = await second.editor.request("session/prompt", {
      sessionId: sid,
      prompt: text("from the next process"),
    });
    expect(response.result).toEqual({ stopReason: "end_turn" });
    expect(pi(second).methods()).toEqual([
      "initialize",
      "session/resume",
      "session/new",
      "session/prompt",
    ]);
    expect(engineAliasOf(sid, second.env)).toMatchObject({
      kind: "pi",
      sessionId: "p-6",
      started: true,
    });
  });

  it("never creates a thread that ran a prompt again: its history is not the engine's to lose twice", async () => {
    const scripts = new Map<string, RelayScript>([
      ["pi", { resumeError: { code: -32602, message: "unknown session: p-1" } }],
    ]);
    const h = mount({ scripts });
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await handshake(h);
    const sid = await newThread(h);
    await command(h, sid, "engine:pi");
    await h.editor.request("session/prompt", {
      sessionId: sid,
      prompt: text("a message worth keeping"),
    });
    pi(h).die();

    const response = await h.editor.request("session/prompt", {
      sessionId: sid,
      prompt: text("after the restart"),
    });
    expect(response.error).toMatchObject({
      code: -32603,
      message: 'engine "pi" could not reopen the thread: unknown session: p-1',
    });
    expect(relayOf(h, "pi", "last").methods()).toEqual(["initialize", "session/resume"]);
    expect(engineAliasOf(sid, h.env)).toMatchObject({ sessionId: "p-1", started: true });
  });

  it("goes back to ZCode on /engine:zcode: the engine resumes the thread first, then the engine lets it go", async () => {
    const h = mount();
    await handshake(h);
    const sid = await newThread(h);
    await command(h, sid, "engine:agy");
    const relay = agy(h);
    const before = h.editor.received.length;

    expect(await command(h, sid, "engine:zcode")).toBe("This thread runs on ZCode again.");
    const resume = h.engine.request("session/resume")!;
    expect(resume.params).toMatchObject({
      sessionId: sid,
      cwd: WORKSPACE,
      mcpServers: [{ name: "notes", command: "notes-mcp" }],
    });
    expect(resume.id).toMatch(/^syn-er-[0-9a-f]{8}:\d+$/);
    // The synthetic request's answer never reaches the editor.
    expect(h.editor.received.slice(before).some((frame) => frame.id === resume.id)).toBe(false);
    expect(relay.request("session/close")?.params).toEqual({ sessionId: "up-1" });
    expect(engineAliasOf(sid, h.env)).toBeUndefined();
    expect(commandNames(h, sid)).toEqual(["compact", "usage", "engine:agy", "engine:pi"]);

    const response = await h.editor.request("session/prompt", {
      sessionId: sid,
      prompt: text("back home"),
    });
    expect(response.result).toEqual({ stopReason: "end_turn" });
    expect(h.engine.request("session/prompt")?.params.sessionId).toBe(sid);
    expect(relay.requests("session/prompt")).toHaveLength(0);
    expect(await command(h, sid, "engine:zcode")).toBe("This thread already runs on ZCode.");
  });

  it("leaves the thread on its engine when ZCode cannot reopen it", async () => {
    const h = mount();
    await handshake(h);
    const sid = await newThread(h);
    await command(h, sid, "engine:agy");
    const relay = agy(h);
    const respond = h.engine.respond;
    h.engine.respond = (method, params) =>
      method === "session/resume"
        ? { error: { code: -32004, message: "Session not found" } }
        : respond(method, params);

    expect(await command(h, sid, "engine:zcode")).toBe(
      "The thread stays on Antigravity: ZCode could not reopen it.",
    );
    expect(relay.requests("session/close")).toHaveLength(0);
    expect(engineAliasOf(sid, h.env)).toMatchObject({ kind: "antigravity", sessionId: "up-1" });
    const response = await h.editor.request("session/prompt", {
      sessionId: sid,
      prompt: text("still here"),
    });
    expect(response.result).toEqual({ stopReason: "end_turn" });
    expect(relay.request("session/prompt")?.params.sessionId).toBe("up-1");
  });

  it("keeps the command list ZCode announces while the thread is still bound, on a process that never saw it", async () => {
    const first = mount();
    await handshake(first);
    const sid = await newThread(first);
    await command(first, sid, "engine:agy");

    // The editor reopens the thread on a fresh process: nothing replays, so it may go back.
    const second = mount({ env: first.env });
    await handshake(second);
    await second.editor.request("session/load", { sessionId: sid, cwd: WORKSPACE, mcpServers: [] });
    const respond = second.engine.respond;
    second.engine.respond = (method, params) => {
      if (method !== "session/resume") return respond(method, params);
      // As ZCode does: its list goes out before the resume answers — while the
      // thread is still bound, so it is kept for the switch instead of shown.
      void second.engine.update(params.sessionId as string, {
        sessionUpdate: "available_commands_update",
        availableCommands: [...ZCODE_COMMANDS, { name: "goal", description: "g" }],
      });
      return { result: { configOptions: [] } };
    };

    expect(await command(second, sid, "engine:zcode")).toBe("This thread runs on ZCode again.");
    expect(commandNames(second, sid)).toEqual([
      "compact",
      "usage",
      "goal",
      "engine:agy",
      "engine:pi",
    ]);
    // The copy this process's relay loaded is let go of too.
    expect(relayOf(second, "antigravity", "first").request("session/close")?.params).toEqual({
      sessionId: "up-1",
    });
    expect(engineAliasOf(sid, second.env)).toBeUndefined();
  });

  it("never shows the editor a late answer to the router's own request", async () => {
    const h = mount({ callTimeoutMs: 20 });
    await handshake(h);
    const sid = await newThread(h);
    await command(h, sid, "engine:agy");
    const relay = agy(h);
    // ZCode answers the resume only long after the router gave up on it.
    h.engine.respond = (method) => (method === "session/resume" ? null : { result: {} });

    expect(await command(h, sid, "engine:zcode")).toBe(
      "The thread stays on Antigravity: ZCode could not reopen it.",
    );
    const before = h.editor.received.length;
    const resume = h.engine.request("session/resume")!;
    await h.engine.send({ jsonrpc: "2.0", id: resume.id, result: { configOptions: [] } });
    await tick();
    await tick();
    expect(h.editor.received.slice(before)).toHaveLength(0);
    expect(relay.requests("session/close")).toHaveLength(0);

    const response = await h.editor.request("session/prompt", {
      sessionId: sid,
      prompt: text("still here"),
    });
    expect(response.result).toEqual({ stopReason: "end_turn" });
    expect(relay.request("session/prompt")?.params.sessionId).toBe("up-1");
  });

  it("follows a fork on the bound thread to the engine's new thread, under a composite id", async () => {
    const h = mount();
    await handshake(h);
    const sid = await newThread(h);
    await command(h, sid, "engine:agy");
    const relay = agy(h);

    const response = await h.editor.request("session/fork", { sessionId: sid, cwd: WORKSPACE });
    const forked = compositeEngineSessionId("antigravity", "up-2");
    expect(response.result).toEqual({ sessionId: forked });
    expect(engineAliasOf(forked, h.env)).toMatchObject({ kind: "antigravity", sessionId: "up-2" });
    await h.editor.request("session/prompt", { sessionId: forked, prompt: text("on the fork") });
    expect(relay.requests("session/prompt").at(-1)?.params.sessionId).toBe("up-2");
    // A thread born on an engine is no ZCode thread: there is nothing to go back to.
    expect(await command(h, forked, "engine:zcode")).toBe(
      "/engine:zcode works only on a thread that was moved from ZCode before its first message.",
    );
  });
});

describe("a binding outlives the process that made it", () => {
  it("routes a thread by the alias store on a fresh process, reopening it on a new relay first", async () => {
    const first = mount();
    await handshake(first);
    const sid = await newThread(first);
    await command(first, sid, "engine:agy");

    const second = mount({ env: first.env });
    await handshake(second);
    const response = await second.editor.request("session/prompt", {
      sessionId: sid,
      prompt: text("from the next process"),
    });
    expect(response.result).toEqual({ stopReason: "end_turn" });
    expect(agy(second).methods()).toEqual(["initialize", "session/resume", "session/prompt"]);
    expect(second.engine.methods()).toEqual(["initialize"]);
  });

  it("addresses a listed thread of another engine by its composite id", async () => {
    const h = mount({
      scripts: new Map([["pi", { rows: [{ sessionId: "p-7", cwd: WORKSPACE, title: "draft" }] }]]),
    });
    await handshake(h);
    const listed = await h.editor.request("session/list", {});
    const sessions = listed.result!.sessions as Msg[];
    const row = sessions.find((entry) => entry.title === "Pi · draft")!;
    expect(row.sessionId).toBe(compositeEngineSessionId("pi", "p-7"));
    expect(sessions.map((entry) => entry.sessionId)).toEqual(["old", row.sessionId]);

    await h.editor.request("session/prompt", { sessionId: row.sessionId, prompt: text("hi") });
    const relay = pi(h);
    expect(relay.methods()).toEqual([
      "initialize",
      "session/list",
      "session/resume",
      "session/prompt",
    ]);
    expect(relay.request("session/prompt")?.params.sessionId).toBe("p-7");
    expect(engineAliasOf(row.sessionId as string, h.env)).toMatchObject({
      kind: "pi",
      sessionId: "p-7",
    });
  });
});

describe("an engine that will not start", () => {
  it("answers the command with the reason, binds nothing, and retries the start only on request", async () => {
    let clock = 1_000_000;
    const h = mount({
      now: () => clock,
      scripts: new Map([["antigravity", { failStart: "spawn agy ENOENT" }]]),
    });
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await handshake(h);
    const sid = await newThread(h);
    await tick();
    expect(await command(h, sid, "engine:agy")).toBe(
      'Could not move this thread to Antigravity: engine "antigravity" relay exited (code 1): spawn agy ENOENT',
    );
    expect(engineAliasOf(sid, h.env)).toBeUndefined();
    expect(h.retire).not.toHaveBeenCalled();
    // The engine in its cooldown leaves the thread's menu.
    expect(commandNames(h, sid)).toEqual(["compact", "usage", "engine:pi"]);

    // A list respects the cooldown: the broken engine is not respawned.
    await h.editor.request("session/list", {});
    await tick();
    expect(h.relays.filter((relay) => relay.kind === "antigravity")).toHaveLength(1);
    // An explicit command retries at once.
    expect(await command(h, sid, "engine:agy")).toContain("Could not move this thread");
    expect(h.relays.filter((relay) => relay.kind === "antigravity")).toHaveLength(2);
    // Past the cooldown a list starts it again.
    clock += 11 * 60_000;
    await h.editor.request("session/list", {});
    await vi.waitFor(() =>
      expect(h.relays.filter((relay) => relay.kind === "antigravity")).toHaveLength(3),
    );
  });

  it("leaves the thread fresh when the engine refuses the conversation", async () => {
    const h = mount({
      scripts: new Map([["pi", { newError: { code: -32603, message: "no model configured" } }]]),
    });
    await handshake(h);
    const sid = await newThread(h);
    expect(await command(h, sid, "engine:pi")).toBe(
      "Could not move this thread to Pi: no model configured",
    );
    expect(engineAliasOf(sid, h.env)).toBeUndefined();
    expect(await command(h, sid, "engine:agy")).toBe("This thread now runs on Antigravity.");
  });

  it("stops its hosted relays on the exit path", async () => {
    const h = mount();
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await handshake(h);
    const sid = await newThread(h);
    await command(h, sid, "engine:pi");
    h.router.stop();
    // The signal's effect (the relay's exit) lands on a later tick.
    await tick();
    expect(h.relays.map((relay) => [relay.kind, relay.killed])).toEqual([["pi", "SIGTERM"]]);
  });
});

describe("the session list", () => {
  it("merges the other engines' rows into the first page: bound threads by their outer id, the rest by composite ids", async () => {
    const scripts = new Map<string, RelayScript>([
      [
        "antigravity",
        {
          rows: [
            { sessionId: "up-1", cwd: WORKSPACE, title: "" },
            { sessionId: "up-9", cwd: WORKSPACE, title: "draft" },
          ],
        },
      ],
      ["pi", { rows: [{ sessionId: "p-3", cwd: WORKSPACE, title: "notes" }] }],
    ]);
    const h = mount({ scripts });
    await handshake(h);
    const sid = await newThread(h);
    await command(h, sid, "engine:agy");
    const relay = agy(h);

    const listed = await h.editor.request("session/list", { cwd: WORKSPACE });
    expect(listed.result).toEqual({
      sessions: [
        { sessionId: "old", cwd: WORKSPACE, title: "old" },
        { sessionId: sid, cwd: WORKSPACE, title: "Antigravity · New thread" },
        {
          sessionId: compositeEngineSessionId("antigravity", "up-9"),
          cwd: WORKSPACE,
          title: "Antigravity · draft",
        },
        {
          sessionId: compositeEngineSessionId("pi", "p-3"),
          cwd: WORKSPACE,
          title: "Pi · notes",
        },
      ],
    });
    expect(pi(h).request("session/list")?.params).toEqual({ cwd: WORKSPACE });

    // A later page is the ZCode engine's own.
    const next = await h.editor.request("session/list", { cwd: WORKSPACE, cursor: "page-2" });
    expect(next.result).toEqual({ sessions: [{ sessionId: "old", cwd: WORKSPACE, title: "old" }] });
    expect(relay.requests("session/list")).toHaveLength(1);
  });

  it("answers a failed ZCode list with the engine's error alone", async () => {
    const h = mount({
      scripts: new Map([["pi", { rows: [{ sessionId: "p-1", cwd: WORKSPACE, title: "draft" }] }]]),
    });
    await handshake(h);
    const respond = h.engine.respond;
    h.engine.respond = (method, params) =>
      method === "session/list"
        ? { error: { code: -32603, message: "list failed" } }
        : respond(method, params);

    const listed = await h.editor.request("session/list", {});
    // Rows are merged into a list, never into a refusal: `error` and `result`
    // together are not a JSON-RPC response.
    expect(listed).toEqual({
      jsonrpc: "2.0",
      id: expect.anything(),
      error: { code: -32603, message: "list failed" },
    });
    await vi.waitFor(() => expect(pi(h).requests("session/list")).toHaveLength(1));
  });

  it("asks nothing of an engine that lists nothing, and skips one that answers too late", async () => {
    const gate = deferred();
    const scripts = new Map<string, RelayScript>([
      [
        "antigravity",
        {
          hello: { protocolVersion: 1, agentCapabilities: { loadSession: {} } },
          rows: [{ sessionId: "up-1", cwd: WORKSPACE, title: "never listed" }],
        },
      ],
      [
        "pi",
        { holdList: gate.promise, rows: [{ sessionId: "p-1", cwd: WORKSPACE, title: "late" }] },
      ],
    ]);
    const h = mount({ scripts, listBudgetMs: 40 });
    await handshake(h);
    const listed = await h.editor.request("session/list", {});
    expect(listed.result).toEqual({
      sessions: [{ sessionId: "old", cwd: WORKSPACE, title: "old" }],
    });
    expect(agy(h).requests("session/list")).toHaveLength(0);
    gate.resolve();
  });
});

describe("the hosted relay's launch", () => {
  it("runs the engine entry an editor would launch, under this package's runtime", () => {
    resetRuntimeCache();
    vi.stubEnv("ZCODE_ACP_RUNTIME", "node");
    const launch = hostedRelayLaunch("pi", WORKSPACE, { HOME: "/home/me" });
    expect(launch.command).toBe(process.execPath);
    // A Bun host runs the entry as `bun --smol <entry>`; Node runs it itself.
    expect(launch.args).toEqual([
      ...(process.versions.bun ? ["--smol"] : []),
      expect.stringMatching(/\/cli\.js$/),
      "server",
      "--backend",
      "pi",
    ]);
    expect(launch.cwd).toBe(WORKSPACE);
    vi.unstubAllEnvs();
  });

  it("hands the relay the host environment minus its per-role state, plus the hosted mark", () => {
    const env = hostedRelayEnv({
      PATH: "/bin",
      ZCODE_ACP_REMOTE_TOKEN: "secret",
      ZCODE_ACP_REMOTE_PIN_CWD: "1",
      ZCODE_ACP_BOOT_CREATE_SESSION: "sess_1",
      ZCODE_ACP_SPAWN_NONCE: "n",
      ZCODE_ACP_TUI_CLI_PID: "42",
    });
    expect(env).toEqual({
      PATH: "/bin",
      ZCODE_ACP_REMOTE_TOKEN: "secret",
      ZCODE_ACP_RELAY_HOSTED: "1",
    });
  });
});
