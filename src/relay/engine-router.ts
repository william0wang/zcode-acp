/**
 * Engine router of the Universal Entry (`zcode-acp server`, no `--backend`).
 *
 * One bridge, one ZCode engine — and a way to run a thread on another engine:
 * before a thread's first message, `/engine:<short>` binds it. From then on
 * the router hands that thread's frames to a hosted relay of the engine (a
 * child process running the same relay an Engine Entry launches) and rewrites
 * ids both ways. Unbound threads reach the ZCode engine untouched.
 *
 * It sits on the stdio connection alone, between the byte stream and the
 * protocol router, at the parsed-message level. The WS endpoint of the remote
 * layer is not wrapped: product clients speak V2 and pick an engine when they
 * create a thread.
 *
 * Invariants:
 * - A thread changes engines only while it is KNOWN to hold no message
 *   (`fresh`): a `session/new` answer proves it, and so does a load that
 *   replayed nothing; every prompt ends it, and so does any conversation
 *   content an engine sends for it. A thread never seen empty (an old one the
 *   editor resumed) keeps its engine.
 * - The outer id — the editor's handle — never changes. Which engine it runs
 *   on is durable (engine-aliases.ts): the editor re-opens threads on a fresh
 *   process, and the bind has ZCode let the thread go through its own close
 *   path. A thread ZCode holds as an untouched lazy placeholder has nothing
 *   to close there: the placeholder simply stays, inert, and is what
 *   `/engine:zcode` resumes.
 * - `/engine:zcode` goes back only while the thread is `switchable`: moved by
 *   a command in this process, or reopened empty — and ZCode is asked first,
 *   so a thread ZCode cannot reopen stays where it is.
 * - Frames the ZCode engine still sends for a bound thread are dropped, and
 *   frames of a relay reach the editor only for a thread bound in THIS
 *   process: a relay may register with the hub and carry other clients'
 *   threads, whose asks are theirs to answer (a cancel from here would win
 *   the relay's first-answer race).
 * - The router's own requests carry reserved string ids and never reach the
 *   editor; neither does an internal replay a relay sends while reopening.
 */

import { randomUUID } from "node:crypto";
import process from "node:process";

import type * as acp from "@agentclientprotocol/sdk/unstable";

import {
  loadEngineRegistry,
  ZCODE_KIND,
  type EngineProfile,
  type EngineRegistry,
} from "../engines/registry.js";
import {
  compositeEngineSessionId,
  engineAliasOf,
  parseCompositeEngineSessionId,
  readEngineAliases,
  recordEngineAlias,
  removeEngineAlias,
  type EngineAlias,
} from "./engine-aliases.js";
import { HostedRelay, type Frame, type RelayResponse, type SpawnRelayFn } from "./hosted-relay.js";
import { log, warn } from "../utils.js";

type Id = string | number;

/** A JSON-RPC request, as the editor or a relay sends one. */
interface RpcRequest extends Frame {
  id: Id;
  method: string;
}

type WireStream = ReturnType<typeof acp.ndJsonStream>;

/** An editor request on its way to a relay, by the id the relay will answer. */
interface Forwarded {
  relay: HostedRelay;
  /** The editor's own request id. */
  id: Id;
  method: string;
  upstream: string;
  outerId: string;
}

/** A load in flight: which thread, whether it was bound, and whether history was replayed. */
interface LoadWatch {
  outerId: string;
  bound: boolean;
  history: boolean;
}

/** `/engine:<name>` or `engine:<name>`, and nothing else in the prompt. */
const COMMAND = /^\/?engine:([A-Za-z0-9_.:-]+)$/;

/** `session/update` kinds that carry conversation history; the rest is UI state. */
const HISTORY_KINDS: ReadonlySet<string> = new Set([
  "user_message_chunk",
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
  "session_message",
  "session_message_chunk",
]);

/** Requests a relay serves only for a thread it holds open. */
const NEEDS_OPEN: ReadonlySet<string> = new Set([
  "session/prompt",
  "session/set_mode",
  "session/set_config_option",
  "session/fork",
]);

/**
 * How long a `session/list` waits for the other engines. A relay that is not
 * up yet takes a moment to start; its rows join the list on a later call.
 */
const LIST_BUDGET_MS = 3_000;
/** An engine that failed to start is not started again for this long: a list must not respawn a broken agent on every call. */
const START_COOLDOWN_MS = 10 * 60_000;
/** A relay reopening a thread replays its history inside this window. */
const REOPEN_TIMEOUT_MS = 60_000;
/** A held `session/list` whose answer never came is forgotten after this. */
const HELD_LIST_GRACE_MS = 30_000;
/** Frames toward the engine wait for it to read only past this many. */
const ENGINE_QUEUE_LIMIT = 64;
/** An ask the editor neither answers nor cancels is forgotten after this. */
const ASK_TTL_MS = 10 * 60_000;
/** The router's own request to the ZCode engine gives up after this. */
const ENGINE_CALL_MS = 30_000;

function isRequest(frame: Frame): frame is RpcRequest {
  return typeof frame["method"] === "string" && frame["id"] !== undefined && frame["id"] !== null;
}

function isResponse(frame: Frame): boolean {
  return typeof frame["method"] !== "string" && frame["id"] !== undefined && frame["id"] !== null;
}

function paramsOf(frame: Frame): Frame {
  const params = frame["params"];
  return params && typeof params === "object" ? (params as Frame) : {};
}

function sessionIdOf(frame: Frame): string | undefined {
  const sessionId = paramsOf(frame)["sessionId"];
  return typeof sessionId === "string" ? sessionId : undefined;
}

/** The `update` of a `session/update` frame; undefined for anything else. */
function updateOf(frame: Frame): Frame | undefined {
  if (frame["method"] !== "session/update") return undefined;
  const update = paramsOf(frame)["update"];
  return update && typeof update === "object" ? (update as Frame) : undefined;
}

function withSessionId(frame: Frame, sessionId: string): Frame {
  return { ...frame, params: { ...paramsOf(frame), sessionId } };
}

/** The text of a prompt's blocks. */
function textOf(prompt: unknown): string {
  if (!Array.isArray(prompt)) return "";
  return prompt
    .map((block) => {
      const typed = block as { type?: unknown; text?: unknown } | null;
      return typed?.type === "text" && typeof typed.text === "string" ? typed.text : "";
    })
    .join("");
}

function resultOf(frame: Frame): Frame {
  const result = frame["result"];
  return result && typeof result === "object" ? (result as Frame) : {};
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The command list of an `available_commands_update`, `[]` when malformed. */
function commandList(update: Frame): Frame[] {
  const list = update["availableCommands"];
  return Array.isArray(list) ? (list as Frame[]) : [];
}

/**
 * An engine's row as the editor sees it: under its bound outer id when it has
 * one, else under a composite id — and with the engine's name in front of the
 * title, so threads of several engines can be told apart in one list.
 */
function presentEngineRow(
  row: Frame,
  kind: string,
  label: string,
  aliases: ReturnType<typeof readEngineAliases>,
): Frame | null {
  const upstream = row["sessionId"];
  const cwd = row["cwd"];
  if (typeof upstream !== "string" || !upstream || typeof cwd !== "string") return null;
  let outer = compositeEngineSessionId(kind, upstream);
  for (const [outerId, alias] of Object.entries(aliases)) {
    if (alias.kind === kind && alias.sessionId === upstream) {
      outer = outerId;
      break;
    }
  }
  const title = typeof row["title"] === "string" ? row["title"].trim() : "";
  return { ...row, sessionId: outer, title: `${label} · ${title || "New thread"}` };
}

function mergeList(response: Frame, rows: Frame[]): Frame {
  const result = resultOf(response);
  const own = Array.isArray(result["sessions"]) ? (result["sessions"] as Frame[]) : [];
  return { ...response, result: { ...result, sessions: [...own, ...rows] } };
}

/** What the ZCode engine owes the router around a bound thread. */
export interface EngineRouterHooks {
  /** The project the bridge serves: a hosted relay is started there. */
  cwd(): string;
  /**
   * The ZCode engine closes the thread by its own close path, so the editor's
   * next load of it finds it gone from ZCode. A thread the engine holds as an
   * untouched lazy placeholder has nothing resident to close — that close
   * answers `unknown` and the placeholder stays, which is right: it is what
   * `/engine:zcode` resumes.
   */
  retireOnEngine(outerId: string): Promise<unknown>;
}

export interface EngineRouterOptions {
  hooks: EngineRouterHooks;
  registry?: () => EngineRegistry;
  /** Base environment of a hosted relay; defaults to this process's. */
  env?: NodeJS.ProcessEnv;
  spawnRelay?: SpawnRelayFn;
  now?: () => number;
  /** How long a `session/list` waits for the other engines (tests shorten it). */
  listBudgetMs?: number;
  /** How long the router's own request to the ZCode engine waits (tests shorten it). */
  callTimeoutMs?: number;
}

export class EngineRouter {
  private readonly namespace = `er-${randomUUID().slice(0, 8)}`;
  private counter = 0;
  private readonly registry: () => EngineRegistry;
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => number;

  private readonly relays = new Map<string, HostedRelay>();
  private readonly starting = new Map<string, Promise<HostedRelay>>();
  /** Per engine, the sessions its CURRENT relay process has open. */
  private readonly openSessions = new Map<string, Set<string>>();
  private readonly failedAt = new Map<string, number>();
  private readonly failedWhy = new Map<string, string>();

  /** Outer id → engine session, for the threads bound in this process. */
  private readonly bindings = new Map<string, EngineAlias>();
  /** Only pending or failed writes override the shared store, including a switch back. */
  private readonly unsavedBindings = new Set<string>();
  /** Threads known to hold no message yet — the only ones that may leave ZCode. */
  private readonly fresh = new Set<string>();
  /** Bound threads that may still go back to ZCode: nothing ran on the engine since the move. */
  private readonly switchable = new Set<string>();
  /** An editor cancel may arrive before the request has a relay id. */
  private readonly routing = new Map<Id, { cancel?: Frame }>();
  /** The `session/new` request each thread was created with — or, once it was loaded or resumed, that request (cwd, MCP servers). */
  private readonly threadInfo = new Map<string, Frame>();
  private readonly pendingNew = new Map<Id, Frame>();
  private readonly loads = new Map<Id, LoadWatch>();
  /** Each engine's last command list for a thread, as it sent it. */
  private readonly zcodeCommands = new Map<string, Frame[]>();
  private readonly relayCommands = new Map<string, Frame[]>();
  /** Threads whose command list last shown to the editor carries a `/engine:` addition. */
  private readonly augmented = new Set<string>();
  /** Per thread, the chain its frames run in: a bind, then what followed it. */
  private readonly busy = new Map<string, Promise<void>>();
  private readonly heldLists = new Map<Id, { rows: Promise<Frame[]> }>();
  private readonly forwarded = new Map<string, Forwarded>();
  /** The relay-bound id of a forwarded request, by the editor's own id it answers to. */
  private readonly forwardedByEditorId = new Map<Id, string>();
  private readonly relayAsks = new Map<string, { relay: HostedRelay; id: Id; at: number }>();
  private readonly ownRequests = new Map<string, (frame: Frame) => void>();
  /** Threads a relay is reopening: the replay of its internal load is swallowed. */
  private readonly swallowed = new Map<HostedRelay, Set<string>>();
  /** Per relay creating a session for `bind`: what it sent for that session before the binding existed. */
  private readonly cradle = new Map<HostedRelay, Map<string, Frame[]>>();
  /** Hold the fork's notifications until the editor learns its id. */
  private readonly forkUpdates = new Map<string, Frame[]>();

  private clientName = "";
  private clientCapabilities: Frame = {};
  private commandsAllowed = false;
  private readonly listBudgetMs: number;
  private readonly callTimeoutMs: number;
  private pushToEditor: (frame: Frame) => void = () => undefined;
  private toEngineStream: (frame: Frame) => Promise<void> = () => Promise.resolve();

  constructor(private readonly options: EngineRouterOptions) {
    this.registry = options.registry ?? loadEngineRegistry;
    this.env = options.env ?? process.env;
    this.now = options.now ?? Date.now;
    this.listBudgetMs = options.listBudgetMs ?? LIST_BUDGET_MS;
    this.callTimeoutMs = options.callTimeoutMs ?? ENGINE_CALL_MS;
  }

  /**
   * The stdio connection, wrapped. The protocol router then reads the
   * EDITOR's frames from the returned stream and writes ITS frames to it, and
   * every frame in either direction passes the router first; the editor side
   * (`stream`) is reached only through the router.
   */
  wrap(stream: WireStream): WireStream {
    const toEditor = stream.writable.getWriter();
    // Everything bound for the editor — the engine's frames and the router's
    // own — goes through one writer, so their order is the order they were sent.
    this.pushToEditor = (frame) => {
      void toEditor.write(frame as never).catch(() => undefined);
    };

    // Toward the engine: what the protocol router reads.
    const engineQueue: Frame[] = [];
    // A holder, not a bare binding: `forward` must see the controller `start`
    // hands over, and flow analysis cannot follow that into a callback.
    const engine: { controller: ReadableStreamDefaultController<Frame> | null } = {
      controller: null,
    };
    const waiting: (() => void)[] = [];
    const flushToEngine = (): void => {
      while (
        engineQueue.length > 0 &&
        engine.controller &&
        (engine.controller.desiredSize ?? 0) > 0
      ) {
        engine.controller.enqueue(engineQueue.shift()!);
      }
      if (engineQueue.length <= ENGINE_QUEUE_LIMIT && waiting.length > 0) {
        for (const ready of waiting.splice(0)) ready();
      }
    };
    this.toEngineStream = (frame) => {
      engineQueue.push(frame);
      flushToEngine();
      // Backpressure only past a generous buffer: an editor sends few frames.
      return engineQueue.length > ENGINE_QUEUE_LIMIT
        ? new Promise<void>((resolve) => {
            waiting.push(resolve);
          })
        : Promise.resolve();
    };
    const source = stream.readable.getReader();
    const readable = new ReadableStream<Frame>({
      start: (controller) => {
        engine.controller = controller;
        flushToEngine();
      },
      pull: flushToEngine,
      cancel: (reason) => source.cancel(reason),
    });
    // The editor's frames, in arrival order. A frame that needs a relay is
    // queued per thread and not awaited here: another thread's frame is never
    // held behind a slow start.
    void (async () => {
      try {
        for (;;) {
          const next = await source.read();
          if (next.done) break;
          await this.fromEditor(next.value as unknown as Frame);
        }
      } catch {
        // The editor's side failed: the engine sees its end all the same.
      }
      try {
        engine.controller?.close();
      } catch {
        // already closed by the consumer
      }
    })();

    // The engine's frames for the editor.
    const writable = new WritableStream<Frame>({
      write: (frame) => {
        let kept: Frame | null;
        try {
          kept = this.fromEngine(frame);
        } catch (e) {
          // A routing bug costs one frame, never the connection.
          warn(`engine router: engine frame dropped — ${errorMessage(e)}`);
          return Promise.resolve();
        }
        return kept ? toEditor.write(kept as never) : undefined;
      },
      close: () => toEditor.close(),
      abort: (reason) => toEditor.abort(reason),
    });
    return { readable, writable } as unknown as WireStream;
  }

  /** The hosted relays, by engine kind (tests and diagnostics). */
  hostedRelays(): HostedRelay[] {
    return [...this.relays.values()];
  }

  /** Stop every hosted relay. From the exit path: the signal runs each relay's own shutdown. */
  stop(): void {
    for (const relay of this.relays.values()) relay.killNow();
  }

  private reserve(prefix: string): string {
    return `${prefix}-${this.namespace}:${this.counter++}`;
  }

  private forward(frame: Frame): Promise<void> {
    return this.toEngineStream(frame).then(
      () => undefined,
      () => undefined,
    );
  }

  private pushUpdate(outerId: string, update: Frame): void {
    this.pushToEditor({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: outerId, update },
    });
  }

  private refuse(frame: Frame, message: string): void {
    if (!isRequest(frame)) return;
    this.pushToEditor({
      jsonrpc: "2.0",
      id: frame.id,
      error: { code: -32603, message },
    });
  }

  // ---------- editor → engine ----------

  private async fromEditor(frame: Frame): Promise<void> {
    try {
      await this.routeFromEditor(frame);
    } catch (e) {
      warn(`engine router: frame dropped — ${errorMessage(e)}`);
      this.refuse(frame, `engine router: ${errorMessage(e)}`);
    }
  }

  /**
   * Run `action` alone for its thread. Frames of one thread reach their engine
   * in the order the editor sent them — behind a bind in flight, behind a
   * reopen — while other threads are never held up.
   */
  private exclusive(outerId: string, action: () => void | Promise<void>): Promise<void> {
    const previous = this.busy.get(outerId) ?? Promise.resolve();
    const next = previous.then(action, action);
    this.busy.set(outerId, next);
    void next
      .finally(() => {
        if (this.busy.get(outerId) === next) this.busy.delete(outerId);
      })
      .catch(() => undefined);
    return next;
  }

  private async routeFromEditor(frame: Frame): Promise<void> {
    if (isRequest(frame)) {
      if (frame.method === "initialize") return this.noteInitialize(frame);
      if (frame.method === "session/new") {
        this.pendingNew.set(frame.id, paramsOf(frame));
        return this.forward(frame);
      }
      if (frame.method === "session/list") return this.listThrough(frame);
    } else if (frame["method"] === "$/cancel_request") {
      return this.cancelAsk(frame);
    }
    const outerId = sessionIdOf(frame);
    // Only a prompt with a session is a command: anything else is the engine's to refuse.
    if (outerId && isRequest(frame) && frame.method === "session/prompt") {
      const name = this.commandIn(frame);
      if (name !== undefined) {
        this.runCommand(frame, outerId, name);
        return;
      }
    }
    if (isResponse(frame)) {
      const id = frame["id"];
      if (typeof id === "string") {
        const ask = this.relayAsks.get(id);
        if (ask) {
          this.relayAsks.delete(id);
          if (ask.relay.alive) ask.relay.send({ ...frame, id: ask.id });
          return;
        }
        const own = this.ownRequests.get(id);
        if (own) {
          this.ownRequests.delete(id);
          own(frame);
          return;
        }
      }
      return this.forward(frame);
    }
    // A bind, switch back or recreation can change the destination. Resolve
    // it at the front of the thread's queue, without holding the editor reader.
    const waiting = outerId && this.busy.has(outerId);
    const initial = outerId && !waiting ? this.bindingFor(outerId) : undefined;
    if (outerId && (waiting || initial)) {
      const pending: { cancel?: Frame } = {};
      if (isRequest(frame)) this.routing.set(frame.id, pending);
      void this.exclusive(outerId, async () => {
        try {
          const binding = initial ?? this.bindingFor(outerId);
          if (binding) return await this.toRelay(frame, outerId, binding, pending);
          if (isRequest(frame)) this.routing.delete(frame.id);
          const sent = this.toZCode(frame, outerId);
          if (pending.cancel) await this.forward(pending.cancel);
          await sent;
        } catch (e) {
          this.refuse(frame, `engine router: ${errorMessage(e)}`);
        } finally {
          if (isRequest(frame) && this.routing.get(frame.id) === pending)
            this.routing.delete(frame.id);
        }
      });
      return;
    }
    return this.toZCode(frame, outerId);
  }

  private toZCode(frame: Frame, outerId?: string): Promise<void> {
    if (isRequest(frame) && outerId) {
      if (frame.method === "session/prompt") this.markStarted(outerId);
      if (frame.method === "session/load") {
        this.loads.set(frame.id, { outerId, bound: false, history: false });
      }
    }
    return this.forward(frame);
  }

  /**
   * The editor cancels a request of a relay — an ask the relay made, or the
   * editor's own on a bound thread: the cancel reaches the relay under the id
   * it knows. Anything else is the ZCode engine's own.
   */
  private cancelAsk(frame: Frame): Promise<void> {
    const target = paramsOf(frame)["requestId"];
    const ask = typeof target === "string" ? this.relayAsks.get(target) : undefined;
    if (ask && ask.relay.alive) {
      ask.relay.send({ ...frame, params: { ...paramsOf(frame), requestId: ask.id } });
      return Promise.resolve();
    }
    const relayId = this.forwardedByEditorId.get(target as Id);
    const own = relayId ? this.forwarded.get(relayId) : undefined;
    if (own && own.relay.alive) {
      own.relay.send({ ...frame, params: { ...paramsOf(frame), requestId: relayId } });
      return Promise.resolve();
    }
    const pending = this.routing.get(target as Id);
    if (pending) {
      // Attach it to this request, never look up a possibly reused editor id later.
      pending.cancel = frame;
      return Promise.resolve();
    }
    return this.forward(frame);
  }

  private noteInitialize(frame: RpcRequest): Promise<void> {
    const params = paramsOf(frame);
    const version = params["protocolVersion"];
    const info = params["clientInfo"] as Frame | undefined;
    this.clientName = typeof info?.["name"] === "string" ? info["name"] : "";
    const capabilities = params["clientCapabilities"];
    this.clientCapabilities =
      capabilities && typeof capabilities === "object" ? (capabilities as Frame) : {};
    // Offered to ACP v1 editors only: product clients speak V2 and choose an
    // engine when they create a thread.
    this.commandsAllowed = typeof version === "number" && version < 2;
    log(
      `engine router: client ${this.clientName || "unknown"}, protocol v${String(version)} — commands ${this.commandsAllowed ? "on" : "off"}`,
    );
    return this.forward(frame);
  }

  private commandIn(frame: RpcRequest): string | undefined {
    const match = COMMAND.exec(textOf(paramsOf(frame)["prompt"]).trim());
    return match ? match[1] : undefined;
  }

  /** The engine a `/engine:<name>` names: by short name, else by kind. */
  private profileByName(name: string): EngineProfile | undefined {
    const registry = this.registry();
    for (const kind of registry.kinds()) {
      const profile = registry.get(kind)!;
      if (profile.shortName === name || profile.kind === name) return profile;
    }
    return undefined;
  }

  /** The engine a thread id runs on, read from the store or off a composite id; undefined for a ZCode thread. */
  private bindingFor(outerId: string): EngineAlias | undefined {
    const known = this.bindings.get(outerId);
    if (known || this.unsavedBindings.has(outerId)) return known;
    const stored = engineAliasOf(outerId, this.env);
    if (stored) {
      this.bindings.set(outerId, stored);
      return stored;
    }
    const composite = parseCompositeEngineSessionId(outerId);
    if (!composite) return undefined;
    return { ...composite, cwd: this.options.hooks.cwd(), at: this.now() };
  }

  private async persistBinding(outerId: string): Promise<void> {
    const alias = this.bindings.get(outerId);
    this.unsavedBindings.add(outerId);
    const saved = alias
      ? await recordEngineAlias(outerId, alias, this.env)
      : await removeEngineAlias(outerId, this.env);
    if (saved) this.unsavedBindings.delete(outerId);
  }

  /** The thread began: no engine change after this, and its menu loses the `/engine:` addition. */
  private markStarted(outerId: string): void {
    this.noteHistory(outerId);
    if (!this.augmented.delete(outerId)) return;
    // The engine's own list, as it last sent it; the engine's next list replaces it anyway.
    this.pushUpdate(outerId, {
      sessionUpdate: "available_commands_update",
      availableCommands: this.bindings.has(outerId)
        ? (this.relayCommands.get(outerId) ?? [])
        : (this.zcodeCommands.get(outerId) ?? []),
    });
  }

  // ---------- engine → editor ----------

  private fromEngine(frame: Frame): Frame | null {
    const outerId = sessionIdOf(frame);
    if (isResponse(frame)) {
      const id = frame["id"] as Id;
      if (typeof id === "string") {
        const own = this.ownRequests.get(id);
        if (own) {
          this.ownRequests.delete(id);
          own(frame);
          return null;
        }
      }
      const held = this.heldLists.get(id);
      if (held) {
        this.heldLists.delete(id);
        // Rows are merged into a list alone: the engine's own refusal is the answer.
        void held.rows.then(
          (rows) => this.pushToEditor("error" in frame ? frame : mergeList(frame, rows)),
          () => this.pushToEditor(frame),
        );
        return null;
      }
      this.settleNew(id, frame);
      this.settleLoad(id, frame);
      return frame;
    }
    // Residue of a thread the engine was told to let go. Its command list is
    // kept, not shown: a switch back re-pushes it, and a resume that outlasts
    // every moment ZCode announces the list in would else leave the thread
    // without one.
    if (outerId && this.bindings.has(outerId)) {
      const update = updateOf(frame);
      if (update?.["sessionUpdate"] === "available_commands_update") {
        this.zcodeCommands.set(outerId, commandList(update));
      }
      return null;
    }
    const update = updateOf(frame);
    if (update && typeof update["sessionUpdate"] === "string") {
      if (HISTORY_KINDS.has(update["sessionUpdate"])) this.noteHistory(outerId);
      return this.withEngineCommands(outerId, frame, update);
    }
    return frame;
  }

  private settleNew(id: Id, frame: Frame): void {
    const request = this.pendingNew.get(id);
    if (!request) return;
    this.pendingNew.delete(id);
    const outerId = resultOf(frame)["sessionId"];
    if (typeof outerId !== "string" || !outerId) return;
    // A thread the editor just created holds no message.
    this.fresh.add(outerId);
    this.threadInfo.set(outerId, request);
    // The engine's command list usually precedes this answer, while the thread
    // was not known fresh yet: offer the switch on it right after the answer
    // (a microtask — the response is already queued ahead on the writer).
    if (this.commandsAllowed && this.zcodeCommands.has(outerId)) {
      queueMicrotask(() => this.showZCodeCommands(outerId));
    }
  }

  private settleLoad(id: Id, frame: Frame): void {
    const load = this.loads.get(id);
    if (!load) return;
    this.loads.delete(id);
    if ("error" in frame) return;
    // A load that replayed nothing proves an empty thread as well as a new one
    // does; one that replayed history proves the opposite.
    if (load.history) {
      this.fresh.delete(load.outerId);
      this.switchable.delete(load.outerId);
    } else if (load.bound) {
      // Back to ZCode needs a ZCode thread behind the id: a composite id was
      // born on its engine.
      if (!parseCompositeEngineSessionId(load.outerId)) this.switchable.add(load.outerId);
    } else {
      this.fresh.add(load.outerId);
    }
  }

  private noteHistory(outerId: string | undefined): void {
    if (!outerId) return;
    // Conversation content on a thread says it is not empty, whatever a load's answer says.
    this.fresh.delete(outerId);
    this.switchable.delete(outerId);
    for (const load of this.loads.values()) {
      if (load.outerId === outerId) load.history = true;
    }
  }

  private offersCommands(outerId: string | undefined): boolean {
    return (
      this.commandsAllowed &&
      outerId !== undefined &&
      this.fresh.has(outerId) &&
      !this.bindings.has(outerId)
    );
  }

  /** The ZCode engine's command list, with one `/engine:<short>` per other engine while the thread may still switch. */
  private withEngineCommands(outerId: string | undefined, frame: Frame, update: Frame): Frame {
    if (update["sessionUpdate"] !== "available_commands_update") return frame;
    const base = commandList(update);
    if (outerId !== undefined) this.zcodeCommands.set(outerId, base);
    const extra = this.offersCommands(outerId) ? this.engineCommands() : [];
    if (extra.length === 0 || outerId === undefined) {
      this.augmented.delete(outerId ?? "");
      return frame;
    }
    this.augmented.add(outerId);
    return {
      ...frame,
      params: {
        ...paramsOf(frame),
        update: { ...update, availableCommands: [...base, ...extra] },
      },
    };
  }

  /** One `/engine:<short>` per other engine that is not in its start cooldown. */
  private engineCommands(): Frame[] {
    const out: Frame[] = [];
    for (const kind of this.registry().kinds()) {
      const profile = this.registry().get(kind)!;
      if (profile.kind === ZCODE_KIND || this.inCooldown(kind)) continue;
      out.push({
        name: `engine:${profile.shortName}`,
        description: `Run this thread on ${profile.label} instead of ZCode (until its first message)`,
      });
    }
    return out;
  }

  private switchBackCommand(): Frame {
    return {
      name: `engine:${ZCODE_KIND}`,
      description: "Run this thread on ZCode again (until its first message)",
    };
  }

  /** The relay's command list, with `/engine:zcode` while the thread may still go back. */
  private withRelayCommands(outerId: string, frame: Frame, update: Frame): Frame {
    if (update["sessionUpdate"] !== "available_commands_update") return frame;
    const base = commandList(update);
    this.relayCommands.set(outerId, base);
    if (!this.commandsAllowed || !this.switchable.has(outerId)) {
      this.augmented.delete(outerId);
      return frame;
    }
    this.augmented.add(outerId);
    return {
      ...frame,
      params: {
        ...paramsOf(frame),
        update: { ...update, availableCommands: [...base, this.switchBackCommand()] },
      },
    };
  }

  /** Show the relay's last list for the thread (nothing yet → none), with `/engine:zcode` while it may go back. */
  private showRelayCommands(outerId: string): void {
    const extra =
      this.commandsAllowed && this.switchable.has(outerId) ? [this.switchBackCommand()] : [];
    this.augmented.delete(outerId);
    if (extra.length > 0) this.augmented.add(outerId);
    this.pushUpdate(outerId, {
      sessionUpdate: "available_commands_update",
      availableCommands: [...(this.relayCommands.get(outerId) ?? []), ...extra],
    });
  }

  /** Show ZCode's last list for the thread, with the other engines while it may still switch. */
  private showZCodeCommands(outerId: string): void {
    const extra = this.engineCommands();
    this.augmented.delete(outerId);
    if (extra.length > 0) this.augmented.add(outerId);
    this.pushUpdate(outerId, {
      sessionUpdate: "available_commands_update",
      availableCommands: [...(this.zcodeCommands.get(outerId) ?? []), ...extra],
    });
  }

  // ---------- session/list ----------

  private listThrough(frame: RpcRequest): Promise<void> {
    const cursor = paramsOf(frame)["cursor"];
    // Only a connection that may switch engines sees the other engines' rows,
    // and only the first page is widened: a later page would repeat them.
    if (this.commandsAllowed && (cursor === undefined || cursor === null || cursor === "")) {
      const id = frame.id;
      const held = { rows: this.listOtherEngines(paramsOf(frame)) };
      this.heldLists.set(id, held);
      // An answer that never comes (the request was dropped) must not hold the entry forever.
      void held.rows.finally(() => {
        const forget = setTimeout(() => {
          if (this.heldLists.get(id) === held) this.heldLists.delete(id);
        }, HELD_LIST_GRACE_MS);
        forget.unref?.();
      });
    }
    return this.forward(frame);
  }

  /** Rows of every other engine, each answer bounded by the list budget; a failing engine costs nothing but its own rows. */
  private async listOtherEngines(params: Frame): Promise<Frame[]> {
    const cwd =
      typeof params["cwd"] === "string" && params["cwd"] ? params["cwd"] : this.options.hooks.cwd();
    const archived = params["archived"];
    const deadline = this.now() + this.listBudgetMs;
    const groups = await Promise.all(
      this.registry()
        .kinds()
        .filter((kind) => kind !== ZCODE_KIND)
        .map((kind) =>
          withinBudget(
            this.listFromEngine(this.registry().get(kind)!, cwd, archived),
            deadline,
            this.now,
          ),
        ),
    );
    return groups.flat();
  }

  private async listFromEngine(
    profile: EngineProfile,
    cwd: string,
    archived: unknown,
  ): Promise<Frame[]> {
    if (this.inCooldown(profile.kind)) return [];
    const relay = await this.ensureRelay(profile, false);
    const session = (relay.hello["agentCapabilities"] as Frame | undefined)?.[
      "sessionCapabilities"
    ] as Frame | undefined;
    if (
      !session ||
      session["list"] === undefined ||
      session["list"] === null ||
      session["list"] === false
    ) {
      return [];
    }
    const response = await relay.request("session/list", {
      cwd,
      ...(archived !== undefined && archived !== null ? { archived } : {}),
    });
    if (!response.ok || !response.result || typeof response.result !== "object") return [];
    const sessions = (response.result as Frame)["sessions"];
    if (!Array.isArray(sessions)) return [];
    const aliases = readEngineAliases(this.env);
    // A list can arrive while our binding change is still waiting for the lock.
    for (const id of this.unsavedBindings) {
      const alias = this.bindings.get(id);
      if (alias) aliases[id] = alias;
      else delete aliases[id];
    }
    return sessions.flatMap((row) => {
      const presented =
        row && typeof row === "object"
          ? presentEngineRow(row as Frame, profile.kind, profile.label, aliases)
          : null;
      return presented ? [presented] : [];
    });
  }

  // ---------- hosted relays ----------

  private inCooldown(kind: string): boolean {
    const failedAt = this.failedAt.get(kind);
    return failedAt !== undefined && this.now() - failedAt < START_COOLDOWN_MS;
  }

  /**
   * The engine's relay, started if needed. An explicit user action (`retry`)
   * bypasses the start cooldown a list has to respect; both share one start.
   */
  private ensureRelay(profile: EngineProfile, retry: boolean): Promise<HostedRelay> {
    const kind = profile.kind;
    const running = this.relays.get(kind);
    if (running?.alive) return Promise.resolve(running);
    if (!retry && this.inCooldown(kind)) {
      return Promise.reject(
        new Error(this.failedWhy.get(kind) ?? `engine "${kind}" failed to start`),
      );
    }
    const starting = this.starting.get(kind);
    if (starting) return starting;
    const started = this.startRelay(profile).finally(() => this.starting.delete(kind));
    this.starting.set(kind, started);
    return started;
  }

  private async startRelay(profile: EngineProfile): Promise<HostedRelay> {
    const kind = profile.kind;
    const relay = new HostedRelay(profile, this.options.hooks.cwd(), {
      env: this.env,
      spawn: this.options.spawnRelay,
      clientCapabilities: this.clientCapabilities,
    });
    relay.onFrame = (frame) => this.fromRelay(relay, frame);
    relay.onDead = () => this.relayDied(relay);
    // Registered before the start: a relay that dies while starting is seen dead by every later caller.
    this.relays.set(kind, relay);
    try {
      await relay.start();
    } catch (e) {
      const message = errorMessage(e);
      this.failedAt.set(kind, this.now());
      this.failedWhy.set(kind, message);
      // The engine leaves every fresh thread's menu for as long as the cooldown lasts.
      for (const outerId of [...this.augmented]) {
        if (!this.bindings.has(outerId)) this.showZCodeCommands(outerId);
      }
      warn(`engine router: engine "${kind}" could not start — ${message}`);
      throw e;
    }
    this.failedAt.delete(kind);
    this.failedWhy.delete(kind);
    this.openSessions.set(kind, new Set());
    log(`engine router: hosted relay for "${kind}" ready`);
    return relay;
  }

  private relayDied(relay: HostedRelay): void {
    this.openSessions.delete(relay.kind);
    this.swallowed.delete(relay);
    this.cradle.delete(relay);
    // An ask of a dead relay has nobody left to answer: its id must not be
    // mistaken for the editor's own later.
    for (const [id, ask] of this.relayAsks) {
      if (ask.relay === relay) this.relayAsks.delete(id);
    }
    for (const [id, forwarded] of this.forwarded) {
      if (forwarded.relay !== relay) continue;
      this.forgetForwarded(id, forwarded);
      this.pushToEditor({
        jsonrpc: "2.0",
        id: forwarded.id,
        error: {
          code: -32603,
          message: `engine "${relay.kind}" stopped while the request was in flight`,
        },
      });
    }
    warn(
      `engine router: hosted relay for "${relay.kind}" went away — ${relay.dead ?? "unknown reason"}`,
    );
  }

  /** The editor's frame, on its way to the engine the thread is bound to. */
  private async toRelay(
    frame: Frame,
    outerId: string,
    binding: EngineAlias,
    pending: { cancel?: Frame },
  ): Promise<void> {
    // First use of a composite id. Publish before waiting so updates can be routed.
    if (!this.bindings.has(outerId)) {
      this.bindings.set(outerId, binding);
      await this.persistBinding(outerId);
    }
    const profile = this.registry().get(binding.kind);
    if (!profile) {
      this.refuse(
        frame,
        `this thread runs on engine "${binding.kind}", which is no longer configured`,
      );
      return;
    }
    let relay: HostedRelay;
    try {
      relay = await this.ensureRelay(profile, true);
    } catch (e) {
      this.refuse(frame, errorMessage(e));
      return;
    }
    const method = frame["method"];
    // What the editor declares for the thread now is what a later reopen of
    // it must give the engine again (pi registers MCP servers only at spawn).
    if (method === "session/load" || method === "session/resume") {
      const declared = paramsOf(frame)["mcpServers"];
      if (Array.isArray(declared)) this.threadInfo.set(outerId, paramsOf(frame));
    }
    if (
      typeof method === "string" &&
      NEEDS_OPEN.has(method) &&
      !this.openSessions.get(relay.kind)?.has(binding.sessionId)
    ) {
      // A relay that (re)started lost the thread: reopen it first.
      if (!(await this.reopen(relay, binding, outerId, frame))) return;
    }
    // A reopen that created the conversation again bound the thread to a new id.
    const current = this.bindings.get(outerId) ?? binding;
    const canSend = () => relay.alive && this.relays.get(relay.kind) === relay;
    if (method === "session/prompt" && !current.started) {
      const saved = await recordEngineAlias(
        outerId,
        { ...current, started: true },
        this.env,
        canSend,
      );
      if (saved && canSend()) this.unsavedBindings.delete(outerId);
    }
    // A relay that died during persistence already failed its in-flight
    // requests. This one isn't among them yet, and send() would discard it.
    if (!canSend()) {
      this.refuse(frame, `engine "${relay.kind}" stopped before the request could be sent`);
      return;
    }
    if (method === "session/prompt") {
      current.started = true;
      this.markStarted(outerId);
    }
    const upstream = current.sessionId;
    const routed = withSessionId(frame, upstream);
    if (!isRequest(frame)) {
      relay.send(routed);
      return;
    }
    const id = this.reserve("f");
    const forwardedMethod = typeof method === "string" ? method : "";
    if (forwardedMethod === "session/load") {
      this.loads.set(id, { outerId, bound: true, history: false });
    }
    this.forwarded.set(id, {
      relay,
      id: frame.id,
      method: forwardedMethod,
      upstream,
      outerId,
    });
    this.forwardedByEditorId.set(frame.id, id);
    relay.send({ ...routed, id });
    if (pending.cancel && this.forwarded.has(id)) {
      relay.send({ ...pending.cancel, params: { ...paramsOf(pending.cancel), requestId: id } });
    }
  }

  /**
   * Reopen a thread on a relay that no longer holds it; the replay of a load
   * never reaches the editor. The MCP servers go with it: a resume replaces
   * the engine's list with whatever the request carries. A thread that never
   * ran a prompt is created again when the engine cannot reopen it.
   */
  private async reopen(
    relay: HostedRelay,
    binding: EngineAlias,
    outerId: string,
    frame: Frame,
  ): Promise<boolean> {
    const caps = relay.hello["agentCapabilities"] as Frame | undefined;
    const canResume = Boolean((caps?.["sessionCapabilities"] as Frame | undefined)?.["resume"]);
    const method = canResume ? "session/resume" : caps?.["loadSession"] ? "session/load" : null;
    if (!method) {
      this.refuse(frame, `engine "${relay.kind}" cannot reopen a thread — reload it in the editor`);
      return false;
    }
    if (method === "session/load") this.noteSwallowed(relay, binding.sessionId);
    let response: RelayResponse;
    try {
      response = await relay.request(
        method,
        {
          sessionId: binding.sessionId,
          cwd: binding.cwd,
          mcpServers: this.mcpsOf(outerId),
        },
        REOPEN_TIMEOUT_MS,
      );
    } finally {
      this.swallowed.get(relay)?.delete(binding.sessionId);
    }
    if (!response.ok) {
      // A thread that never ran a prompt has nothing to reopen: pi writes no
      // file for an empty session, so an engine that restarted knows the id
      // no more. Its conversation is created again, under the editor's id.
      // A different process may have started this conversation since we bound it.
      if (!binding.started && !engineAliasOf(outerId, this.env)?.started) {
        if (await this.recreate(relay, binding, outerId)) return true;
      }
      this.refuse(
        frame,
        `engine "${relay.kind}" could not reopen the thread: ${response.error?.message ?? "no answer"}`,
      );
      return false;
    }
    this.openSessions.get(relay.kind)?.add(binding.sessionId);
    return true;
  }

  /** Create a never-prompted thread's conversation again on a relay that lost it; false when even that fails. */
  private async recreate(
    relay: HostedRelay,
    binding: EngineAlias,
    outerId: string,
  ): Promise<boolean> {
    const { response, park } = await this.createConversation(relay, outerId, binding.cwd);
    const result = resultOf({ result: response.result });
    const created = result["sessionId"];
    if (!response.ok || typeof created !== "string" || !created) return false;
    const alias: EngineAlias = {
      kind: binding.kind,
      sessionId: created,
      cwd: binding.cwd,
      at: this.now(),
    };
    this.bindings.set(outerId, alias);
    this.openSessions.get(binding.kind)?.add(created);
    for (const frame of park.get(created) ?? []) this.routeFromRelay(relay, frame);
    this.showChoices(outerId, result);
    await this.persistBinding(outerId);
    return relay.alive;
  }

  /**
   * A relay's `session/new` for a thread. What the relay sends for the new
   * session before a binding exists is kept and returned with the answer, to
   * be replayed once the thread is bound to the new id.
   */
  private async createConversation(
    relay: HostedRelay,
    outerId: string,
    cwd: string,
  ): Promise<{ response: RelayResponse; park: Map<string, Frame[]> }> {
    const park = new Map<string, Frame[]>();
    this.cradle.set(relay, park);
    let response: RelayResponse;
    try {
      response = await relay.request("session/new", this.newSessionParams(cwd, outerId));
    } finally {
      this.cradle.delete(relay);
    }
    return { response, park };
  }

  /** What a relay's `session/new` takes for a thread: its cwd and the MCP servers the editor last declared. */
  private newSessionParams(cwd: string, outerId: string): Frame {
    const request = this.threadInfo.get(outerId) ?? {};
    return {
      cwd,
      mcpServers: this.mcpsOf(outerId),
      ...(Array.isArray(request["additionalDirectories"]) &&
      request["additionalDirectories"].length > 0
        ? { additionalDirectories: request["additionalDirectories"] }
        : {}),
    };
  }

  private noteSwallowed(relay: HostedRelay, upstream: string): void {
    const set = this.swallowed.get(relay) ?? new Set<string>();
    set.add(upstream);
    this.swallowed.set(relay, set);
  }

  /** A forwarded request is settled or abandoned: its editor id is the editor's to reuse. */
  private forgetForwarded(relayId: string, forwarded: Forwarded): void {
    this.forwarded.delete(relayId);
    if (this.forwardedByEditorId.get(forwarded.id) === relayId) {
      this.forwardedByEditorId.delete(forwarded.id);
    }
  }

  /** The MCP servers the editor last declared for a thread; none before it declared any. */
  private mcpsOf(outerId: string): Frame[] {
    const declared = this.threadInfo.get(outerId)?.["mcpServers"];
    return Array.isArray(declared) ? (declared as Frame[]) : [];
  }

  // ---------- relay → editor ----------

  private fromRelay(relay: HostedRelay, frame: Frame): void {
    try {
      this.routeFromRelay(relay, frame);
    } catch (e) {
      warn(`engine router: relay frame dropped — ${errorMessage(e)}`);
    }
  }

  private routeFromRelay(relay: HostedRelay, frame: Frame): void {
    if (isRequest(frame)) {
      // A thread this editor does not own is somebody else's to answer.
      const outerId = this.outerBoundTo(relay.kind, sessionIdOf(frame));
      if (!outerId) return;
      const id = this.reserve("relay");
      const now = this.now();
      for (const [key, ask] of this.relayAsks) {
        if (now - ask.at > ASK_TTL_MS) this.relayAsks.delete(key);
      }
      this.relayAsks.set(id, { relay, id: frame.id, at: now });
      this.pushToEditor(withSessionId({ ...frame, id }, outerId));
      return;
    }
    if (isResponse(frame)) {
      const raw = frame["id"];
      if (typeof raw !== "string") return;
      const forwarded = this.forwarded.get(raw);
      if (!forwarded || forwarded.relay !== relay) return;
      this.forgetForwarded(raw, forwarded);
      const answer = this.settledOnRelay(relay, forwarded, frame);
      this.settleLoad(raw, frame);
      if (answer) this.pushToEditor({ ...answer, id: forwarded.id });
      return;
    }
    const upstream = sessionIdOf(frame);
    const outerId = upstream ? this.outerBoundTo(relay.kind, upstream) : undefined;
    if (!outerId || !upstream) {
      // A session the relay is creating for `bind` has no binding yet: keep
      // what it sends until it has one.
      const park = upstream ? this.cradle.get(relay) : undefined;
      if (park && upstream) park.set(upstream, [...(park.get(upstream) ?? []), frame]);
      return;
    }
    if (frame["method"] === "session/update") {
      if (this.swallowed.get(relay)?.has(upstream)) return;
      const update = paramsOf(frame)["update"] as Frame | undefined;
      if (update && typeof update["sessionUpdate"] === "string") {
        if (HISTORY_KINDS.has(update["sessionUpdate"])) this.noteHistory(outerId);
        frame = this.withRelayCommands(outerId, frame, update);
      }
    }
    const routed = withSessionId(frame, outerId);
    const updates = this.forkUpdates.get(outerId);
    if (updates) updates.push(routed);
    else this.pushToEditor(routed);
  }

  /** The thread bound to this engine session in THIS process; nothing for any other client's thread. */
  private outerBoundTo(kind: string, upstream: string | undefined): string | undefined {
    if (!upstream) return undefined;
    for (const [outerId, alias] of this.bindings) {
      if (alias.kind === kind && alias.sessionId === upstream) return outerId;
    }
    return undefined;
  }

  /** Book the effect a settled request had on the relay; the answer as the editor gets it. */
  private settledOnRelay(relay: HostedRelay, forwarded: Forwarded, frame: Frame): Frame | null {
    const open = this.openSessions.get(relay.kind);
    if (!open || "error" in frame) return frame;
    switch (forwarded.method) {
      case "session/load":
      case "session/resume":
        open.add(forwarded.upstream);
        break;
      case "session/close":
      case "session/delete":
        open.delete(forwarded.upstream);
        break;
      case "session/fork": {
        const created = resultOf(frame)["sessionId"];
        if (typeof created !== "string" || !created) break;
        open.add(created);
        // The fork is the engine's thread too: it goes by a composite id from birth.
        const newOuter = compositeEngineSessionId(relay.kind, created);
        const existing = this.bindings.get(newOuter);
        const alias = existing ?? {
          kind: relay.kind,
          sessionId: created,
          cwd:
            (this.threadInfo.get(forwarded.outerId)?.["cwd"] as string | undefined) ??
            this.options.hooks.cwd(),
          at: this.now(),
        };
        this.bindings.set(newOuter, alias);
        const updates: Frame[] = [];
        // The editor may already be using an id found via session/list.
        // Its updates must still precede the load or prompt answer.
        if (!existing && !this.busy.has(newOuter)) this.forkUpdates.set(newOuter, updates);
        // Already removed from forwarded: even if the relay dies during the
        // write, this is the only answer. An earlier frame for the composite
        // id may have recreated it by the time this write reaches the front.
        void this.exclusive(newOuter, async () => {
          try {
            if (this.bindings.get(newOuter) === alias) await this.persistBinding(newOuter);
          } finally {
            this.forkUpdates.delete(newOuter);
            this.pushToEditor({
              ...frame,
              id: forwarded.id,
              result: { ...resultOf(frame), sessionId: newOuter },
            });
            for (const update of updates) this.pushToEditor(update);
          }
        });
        return null;
      }
    }
    return frame;
  }

  // ---------- /engine:<name> ----------

  /**
   * Bind the thread to another engine, or back to ZCode. The prompt is
   * answered here — the engine never sees it — as a short turn: a chunk with
   * the outcome, then `end_turn`.
   */
  private runCommand(frame: RpcRequest, outerId: string, name: string): void {
    const start = async (): Promise<void> => {
      const say = (text: string): void =>
        this.pushUpdate(outerId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text },
        });
      const profile = this.profileByName(name);
      const label = profile?.label ?? name;
      try {
        if (!profile) {
          const known = this.registry()
            .kinds()
            .map((kind) => `engine:${this.registry().get(kind)!.shortName}`)
            .join(", ");
          say(`No engine named "${name}" here. Known: ${known}.`);
          return;
        }
        if (profile.kind === ZCODE_KIND) {
          await this.switchBack(outerId, say);
          return;
        }
        const bound = this.bindings.get(outerId);
        if (bound) {
          say(
            `/engine:${profile.shortName} works only before a thread's first message — this one already runs on ${this.labelOf(bound.kind)}.`,
          );
          return;
        }
        if (!this.commandsAllowed) {
          say(this.notOffered());
          return;
        }
        if (!this.fresh.has(outerId)) {
          say(
            `/engine:${profile.shortName} works only before a thread's first message. Start a new thread to run it on ${label}.`,
          );
          return;
        }
        say(await this.bind(outerId, profile));
      } catch (e) {
        say(`Could not move this thread to ${label}: ${errorMessage(e)}`);
      }
    };
    const settled = this.exclusive(outerId, start);
    void settled.then(
      () => {
        this.pushToEditor({ jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } });
      },
      (e) => {
        warn(`engine router: /engine command failed — ${errorMessage(e)}`);
        this.pushToEditor({
          jsonrpc: "2.0",
          id: frame.id,
          error: { code: -32603, message: errorMessage(e) },
        });
      },
    );
  }

  /** Why a typed command does nothing on this connection. */
  private notOffered(): string {
    return "Switching engines is available in ACP v1 editors only.";
  }

  private labelOf(kind: string): string {
    return this.registry().get(kind)?.label ?? kind;
  }

  /** Move a fresh thread onto the engine: its relay creates the conversation, then the ZCode engine lets the thread go. */
  private async bind(outerId: string, profile: EngineProfile): Promise<string> {
    const relay = await this.ensureRelay(profile, true);
    const request = this.threadInfo.get(outerId) ?? {};
    const cwd =
      typeof request["cwd"] === "string" && request["cwd"]
        ? request["cwd"]
        : this.options.hooks.cwd();
    const { response: created, park } = await this.createConversation(relay, outerId, cwd);
    if (!created.ok) throw new Error(created.error?.message ?? "session/new failed");
    const result = resultOf({ result: created.result });
    const upstream = result["sessionId"];
    if (typeof upstream !== "string" || !upstream) {
      throw new Error("the engine returned no session id");
    }

    const alias: EngineAlias = { kind: profile.kind, sessionId: upstream, cwd, at: this.now() };
    this.bindings.set(outerId, alias);
    this.openSessions.get(profile.kind)?.add(upstream);
    this.fresh.delete(outerId);
    this.switchable.add(outerId);

    // Replay before the first wait: live updates now go straight to the editor.
    this.augmented.delete(outerId);
    this.relayCommands.delete(outerId);
    for (const frame of park.get(upstream) ?? []) this.routeFromRelay(relay, frame);
    if (!this.augmented.has(outerId)) this.showRelayCommands(outerId);
    this.showChoices(outerId, result);
    await this.persistBinding(outerId);

    // The ZCode engine closes the thread its own way — the editor keeps the id.
    try {
      await this.options.hooks.retireOnEngine(outerId);
    } catch (e) {
      log(
        `engine router: ZCode close of ${outerId.slice(0, 8)} failed (ignored): ${errorMessage(e)}`,
      );
    }
    return `This thread now runs on ${profile.label}.`;
  }

  /** An engine's `configOptions` / `modes` (as a create or resume answer carries them), for a thread the editor holds already. */
  private showChoices(outerId: string, result: Frame): void {
    if (Array.isArray(result["configOptions"]) && result["configOptions"].length > 0) {
      this.pushUpdate(outerId, {
        sessionUpdate: "config_option_update",
        configOptions: result["configOptions"],
      });
    }
    const mode = result["modes"] as Frame | undefined;
    if (mode && typeof mode["currentModeId"] === "string") {
      this.pushUpdate(outerId, {
        sessionUpdate: "current_mode_update",
        currentModeId: mode["currentModeId"],
      });
    }
  }

  /** Bring a thread that ran nothing yet back to ZCode: the engine reopens it, as the editor would. */
  private async switchBack(outerId: string, say: (text: string) => void): Promise<void> {
    const alias = this.bindings.get(outerId);
    if (!alias) {
      say("This thread already runs on ZCode.");
      return;
    }
    if (!this.commandsAllowed) {
      say(this.notOffered());
      return;
    }
    if (!this.switchable.has(outerId)) {
      say(
        "/engine:zcode works only on a thread that was moved from ZCode before its first message.",
      );
      return;
    }
    // ZCode first: a thread ZCode cannot reopen stays where it is.
    const reopened = await this.engineRequest("session/resume", {
      sessionId: outerId,
      cwd: alias.cwd,
      mcpServers: this.mcpsOf(outerId),
    });
    if ("error" in reopened) {
      say(`The thread stays on ${this.labelOf(alias.kind)}: ZCode could not reopen it.`);
      return;
    }
    // ZCode's again from this answer on. The thread is unbound BEFORE the
    // engine's copy is let go: what ZCode sends meanwhile (its command list
    // above all) is the thread's now, and a slow close must not hold it back.
    const relay = this.relays.get(alias.kind);
    const copyOpen = Boolean(
      relay?.alive && this.openSessions.get(alias.kind)?.has(alias.sessionId),
    );
    this.openSessions.get(alias.kind)?.delete(alias.sessionId);
    this.bindings.delete(outerId);
    this.switchable.delete(outerId);
    this.relayCommands.delete(outerId);
    this.fresh.add(outerId);

    // ZCode's own choices and commands come back.
    this.showChoices(outerId, resultOf(reopened));
    this.showZCodeCommands(outerId);
    await this.persistBinding(outerId);
    say("This thread runs on ZCode again.");
    // Best effort: the empty conversation leaves that engine's list too.
    if (copyOpen && relay?.alive) {
      await relay.request("session/close", { sessionId: alias.sessionId });
    }
  }

  /** The router's own request to the ZCode engine; its answer never reaches the editor. */
  private engineRequest(method: string, params: unknown): Promise<Frame> {
    return new Promise<Frame>((resolve) => {
      const id = this.reserve("syn");
      const timer = setTimeout(() => {
        // A late answer still comes: swallowed here, never shown to the editor.
        this.ownRequests.set(id, () => this.ownRequests.delete(id));
        resolve({ error: { code: -32603, message: `ZCode did not answer ${method}` } });
      }, this.callTimeoutMs);
      timer.unref?.();
      this.ownRequests.set(id, (frame) => {
        clearTimeout(timer);
        resolve(frame);
      });
      void this.forward({ jsonrpc: "2.0", id, method, params });
    });
  }
}

/** The value, or `[]` once the deadline passes — a slow engine delays nothing. */
function withinBudget<T>(work: Promise<T[]>, deadline: number, now: () => number): Promise<T[]> {
  return new Promise<T[]>((resolve) => {
    const timer = setTimeout(() => resolve([]), Math.max(0, deadline - now()));
    timer.unref?.();
    void work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve([]);
      },
    );
  });
}
