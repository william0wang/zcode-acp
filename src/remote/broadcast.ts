/**
 * Multi-client broadcast layer for remote access.
 *
 * The bridge historically served ONE ACP client (the editor over stdio). With
 * remote access enabled, additional clients attach over WebSocket; every
 * agent-originated message must reach all of them. This module owns the client
 * registry and a stable proxy that quacks like an `AgentContext`:
 *
 * - `notify` fans out to every client; a single dead/slow client is warned
 *   about and never fails the others.
 * - `request` (permission / elicitation) is sent to every client and the FIRST
 *   response wins. Losing attempts are aborted locally (the SDK ignores the
 *   signal — nothing reaches the wire).
 *
 * Loser promises settle late (the peer answers the cancellation eventually) —
 * every raced promise carries a no-op catch so late settlements can't surface
 * as unhandledRejection (Node ≥15 crashes on those by default).
 */

import type * as acp from "@agentclientprotocol/sdk/unstable";
import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";

import { enqueueSessionSend, waitForReplayBatch } from "../handlers/io.js";
import { clearRewindCursor, userMessageCursor } from "../v2/ops.js";
import { clientConnectionRoot, warn } from "../utils.js";
import {
  legacyTerminalFrames,
  projectRequest as projectRequestParams,
  projectUpdate,
  readsSessionRewind,
  rewindCursorOf,
  terminalKey,
  type WireUpdate,
} from "../v2/project.js";
import { faceOf, v2ConnectionRoot, type ClientHandle } from "./client-handle.js";

/** Terminals each V2 connection was told about by the legacy carriers' frames. */
const announcedTerminals = new WeakMap<ClientHandle, Set<string>>();

/** Terminals each V2 connection was told about by a `terminal_update`: the
 * background list's, which streams their bytes and ends them itself. */
const backgroundTerminals = new WeakMap<ClientHandle, Set<string>>();

/** The exit the legacy carrier of a background-owned terminal knew, for the
 * end frame the background list sends (`terminalKey` → `exitStatus`). */
const stashedExits = new WeakMap<ClientHandle, Map<string, Record<string, unknown>>>();

/** The per-connection set of a WeakMap, created on first use. */
function setOf(store: WeakMap<ClientHandle, Set<string>>, handle: ClientHandle): Set<string> {
  let set = store.get(handle);
  if (!set) store.set(handle, (set = new Set()));
  return set;
}

/** The per-connection map of a WeakMap, created on first use. */
function mapOf(
  store: WeakMap<ClientHandle, Map<string, string>>,
  handle: ClientHandle,
): Map<string, string> {
  let map = store.get(handle);
  if (!map) store.set(handle, (map = new Map()));
  return map;
}

/** The cursor that advertises `session/rewind` to a V2 connection right now,
 * by ACP session — one connection may hold several sessions. */
const rewindableCursor = new WeakMap<ClientHandle, Map<string, string>>();

/** The AgentContext surface the bridge actually calls. */
export interface ClientLike {
  notify(method: string, params?: unknown): Promise<void>;
  request(method: string, params?: unknown, options?: acp.SendRequestOptions): Promise<unknown>;
}

/**
 * Track every connection opened on the app (stdio editor + remote WebSocket)
 * in the registry, removing each on close. Wired once by the entry point
 * BEFORE `connect()` so the stdio connection is captured too.
 */
export function trackConnections(app: acp.AgentApp, clients: ClientRegistry): void {
  app.onConnect((conn) => {
    clients.add(conn.client);
    void conn.closed.then(() => clients.remove(conn.client));
  });
}

/**
 * Same for the V2 face (ADR-0039): a V2 connection enters the registry as a
 * ClientHandle. The router calls `onConnect` before the face's initialize
 * handler, the WS `AcpServer` after it — `ensureV2` is idempotent either way.
 */
export function trackV2Connections(app: v2.AgentApp, clients: ClientRegistry): void {
  app.onConnect((conn) => {
    const handle = clients.ensureV2(conn.client, true);
    void conn.closed.then(() => clients.removeV2(handle));
  });
}

/** One raced request outcome: which client won and what it answered. */
interface RaceWinner {
  value: unknown;
  index: number;
}

/**
 * A request fired with zero connected clients. The offline-interaction hold
 * (server-requests.ts §6) classifies on this type: with push ACTIVE the race
 * stays pending instead of rejecting into the auto-decline path.
 */
export class NoClientsError extends Error {}

/**
 * Registry of connected ACP clients (stdio editor + remote WebSocket clients).
 * Membership is managed by the entry point via the SDK's per-connection
 * lifecycle; the broadcast proxy reads membership live on every call.
 */
export class ClientRegistry {
  private readonly clients = new Set<ClientLike>();
  private proxy: acp.AgentContext | null = null;
  /** clientInfo name per connection root (see `nameConnection`). */
  private readonly names = new WeakMap<object, string>();
  /** V1 `clientCapabilities.session` per connection root (see `recordSessionCapabilities`). */
  private readonly sessionCaps = new WeakMap<object, acp.ClientSessionCapabilities>();
  private readonly formCaps = new WeakSet<object>();
  /** V1 `clientCapabilities.subagents` per connection root (Zed PR #67291+). */
  private readonly subagentCaps = new WeakSet<object>();
  /** V1 `clientCapabilities.plan` per connection root (Zed PR #67291+). */
  private readonly planCaps = new WeakSet<object>();
  /** V2 handles by connection root. */
  private readonly v2 = new Map<object, ClientHandle>();
  /** Each V2 handle's current sender — the connect handle's context once seen. */
  private readonly v2Senders = new WeakMap<ClientHandle, V2Sender>();

  add(cx: ClientLike): void {
    this.clients.add(cx);
  }

  remove(cx: ClientLike): void {
    this.clients.delete(cx);
  }

  get size(): number {
    return this.clients.size;
  }

  /**
   * Handle for a V2 connection, created on first sight. Idempotent per
   * connection: the stdio router fires the face's `onConnect` BEFORE its
   * initialize handler, the WS `AcpServer` AFTER it. `canonical` marks the
   * connect handle's context, which outlives the per-request wrappers.
   */
  ensureV2(cx: v2.AgentContext, canonical = false): ClientHandle {
    const root = v2ConnectionRoot(cx);
    if (!root) throw new Error("v2 client context carries no connection identity");
    const existing = this.v2.get(root);
    if (existing) {
      if (canonical) this.v2Senders.get(existing)!.current = cx;
      return existing;
    }
    const sender: V2Sender = { current: cx, resumes: new Map(), pages: new Map() };
    const handle = createV2Handle(root, sender);
    this.v2Senders.set(handle, sender);
    this.v2.set(root, handle);
    this.add(handle);
    return handle;
  }

  /** Own a view until resume settles, gating live sends only for a replay. */
  beginV2Resume(
    handle: ClientHandle,
    sessionId: string,
    opts: {
      matchesSession: (sid: string) => boolean;
      parentOf: (sid: string) => string | undefined;
      replay: boolean;
    },
  ) {
    const { matchesSession, parentOf, replay } = opts;
    const sender = this.v2Senders.get(handle);
    if (!sender) throw new Error("V2 resume requires a registered connection");
    if (
      [...sender.resumes].some(
        ([sid, view]) => matchesSession(sid) || view.matchesSession(sessionId),
      ) ||
      [...sender.pages.keys()].some(matchesSession)
    )
      return null;

    let resolveBoundary: (() => void) | undefined;
    const ownsUpdate = (sid: string): boolean => {
      if (matchesSession(sid)) return true;
      const parent = parentOf(sid);
      return parent !== undefined && matchesSession(parent);
    };
    const canDeliverTo = (sid: string): boolean => {
      if (handle.closed.has(sid)) return false;
      if (handle.attached.has(sid)) return true;
      const parent = parentOf(sid);
      return (
        parent !== undefined && matchesSession(parent) && [...handle.attached].some(matchesSession)
      );
    };
    const view: V2ResumeView = { matchesSession, ownsUpdate, canDeliverTo, reopened: new Set() };
    if (replay) {
      view.heldUpdates = [];
      view.boundary = new Promise((resolve) => {
        resolveBoundary = resolve;
      });
    }
    sender.resumes.set(sessionId, view);
    const wasAttached = handle.attached.has(sessionId);
    const closedAliases = [...handle.closed].filter(matchesSession);
    handle.attached.add(sessionId);
    for (const sid of closedAliases) handle.closed.delete(sid);

    let pendingWrite: Promise<void> | undefined;
    let stopped = false;
    const viewClosed = () => [...handle.closed].some(matchesSession);
    const flushHeld = async (keep: (p: V2UpdateParams) => boolean): Promise<void> => {
      const held = view.heldUpdates ?? [];
      view.heldUpdates = undefined;
      // Invoke in arrival order. The SDK serializes the transport writes.
      await Promise.all(
        held.filter(keep).map((params) => notifyClient(handle, "session/update", params)),
      );
    };

    // Only the load's own history and marker bypass this connection's gate.
    const client: ClientHandle = replay
      ? {
          ...handle,
          notify: async (method, params) => {
            if (!view.heldUpdates) return handle.notify(method, params);
            const mayWrite = () => !stopped && !viewClosed();
            if (!mayWrite()) throw new Error("Session closed during resume");
            const send = projectNotify(handle, sender.current, method, params, undefined, mayWrite);
            pendingWrite = send;
            const clearWrite = () => {
              if (pendingWrite === send) pendingWrite = undefined;
            };
            void send.then(clearWrite, clearWrite);
            try {
              await notifyBeforeDeadline(send);
            } catch (e) {
              stopped = true;
              throw e;
            }
          },
        }
      : handle;

    return {
      client,
      completeReplay: async (update: WireUpdate): Promise<void> => {
        await client.notify("session/update", { sessionId, update });
        // Within the replay batch, before newer sends on the shared FIFO.
        // Live chunks have no source offsets here. Text equality is not proof
        // a delta is already in history (the model may genuinely repeat it).
        await flushHeld(() => true);
        resolveBoundary?.();
      },
      rollback: (): boolean => {
        if (!wasAttached && !view.reopened.has(sessionId)) handle.attached.delete(sessionId);
        if (view.reopened.size === 0) for (const sid of closedAliases) handle.closed.add(sid);
        return canDeliverTo(sessionId);
      },
      finish: async (): Promise<void> => {
        stopped = true;
        view.aborted = view.heldUpdates !== undefined;
        const removeView = () => {
          sender.resumes.delete(sessionId);
        };
        const release = async () => {
          await flushHeld((p) => typeof p.sessionId === "string" && canDeliverTo(p.sessionId));
          resolveBoundary?.();
          // The SDK cannot cancel a notification write. Reject retries while
          // an old timed-out write could still appear on this connection.
          if (pendingWrite) void pendingWrite.then(removeView, removeView);
          else removeView();
        };
        if (view.heldUpdates) {
          // Answer a failed replay first, then return restored views to live traffic.
          setImmediate(() => {
            void enqueueSessionSend(sessionId, release).catch(() => {
              resolveBoundary?.();
              removeView();
            });
          });
        } else {
          await release();
        }
      },
    };
  }

  /** Exclude request-owned pages from a pending resume in either order. */
  beginV2ReplayPage(handle: ClientHandle, sessionId: string): (() => void) | null {
    const sender = this.v2Senders.get(handle);
    if (!sender || findResumeView(sender.resumes, sessionId)) return null;
    sender.pages.set(sessionId, (sender.pages.get(sessionId) ?? 0) + 1);
    return () => {
      const remaining = (sender.pages.get(sessionId) ?? 1) - 1;
      if (remaining) sender.pages.set(sessionId, remaining);
      else sender.pages.delete(sessionId);
    };
  }

  /** Forget a V2 connection once its `closed` promise resolved. */
  removeV2(handle: ClientHandle): void {
    this.v2.delete(handle.connectionContext);
    this.remove(handle);
  }

  /** Every live V2 handle. */
  v2Handles(): ClientHandle[] {
    return [...this.v2.values()];
  }

  /** Sessions each V1 connection opened (new / load / resume / prompt), by connection root. */
  private readonly attachments = new WeakMap<object, Set<string>>();

  /**
   * Record that a connection opened a session (ADR-0039 B5: a V2
   * `session/close` stops the work only when nobody else holds the
   * conversation). V2 handles keep their own `attached` set.
   */
  attach(cx: ClientLike, acpSid: string): void {
    if (faceOf(cx) === "v2") {
      const handle = cx as ClientHandle;
      const view = findResumeView(this.v2Senders.get(handle)?.resumes, acpSid);
      view?.reopened.add(acpSid);
      handle.attached.add(acpSid);
      return;
    }
    const root = clientConnectionRoot(cx);
    if (typeof root !== "object" || root === null) return;
    let set = this.attachments.get(root);
    if (!set) {
      set = new Set();
      this.attachments.set(root, set);
    }
    set.add(acpSid);
  }

  /** The connection's own view of the session ended — the inverse of {@link attach}. */
  detach(cx: ClientLike, acpSid: string): void {
    if (faceOf(cx) === "v2") {
      (cx as ClientHandle).attached.delete(acpSid);
      return;
    }
    const root = clientConnectionRoot(cx);
    if (typeof root !== "object" || root === null) return;
    this.attachments.get(root)?.delete(acpSid);
  }

  /** Connections (either face) that opened the conversation under any of `aliases`. */
  holdersOf(aliases: string[]): ClientLike[] {
    const wanted = new Set(aliases);
    const out: ClientLike[] = [];
    for (const cx of this.snapshot()) {
      if (faceOf(cx) === "v2") {
        const attached = (cx as ClientHandle).attached;
        for (const sid of attached) {
          if (wanted.has(sid)) {
            out.push(cx);
            break;
          }
        }
        continue;
      }
      const root = clientConnectionRoot(cx);
      const set =
        typeof root === "object" && root !== null ? this.attachments.get(root) : undefined;
      if (set) {
        for (const sid of set) {
          if (wanted.has(sid)) {
            out.push(cx);
            break;
          }
        }
      }
    }
    return out;
  }

  /**
   * Fired when a request finds ZERO connected clients (just before the
   * NoClientsError throw): the offline-push hook (§5.1). Wired by the server
   * at construction — remote-layer code must not import the push module
   * directly (keeps the layer cycle-free). Fire-and-forget: observer throws
   * are swallowed, the throw path always proceeds.
   */
  noClientsObserver?: (method: string, params?: unknown) => void;

  /**
   * Record a connection's `initialize` clientInfo name, keyed by the SDK's
   * per-connection root (same identity `notifyOthers` filters on) so payloads
   * can be tailored per client (`notifyEach`). Unnamed clients (the remote
   * App sends no clientInfo) read as null — distinct from "" only in that an
   * initialize was never seen for the connection.
   */
  nameConnection(cx: ClientLike, name: string): void {
    const root = clientConnectionRoot(cx);
    if (typeof root === "object" && root !== null) this.names.set(root, name);
  }

  /** Name recorded at initialize for this connection, null when none. */
  nameOf(cx: ClientLike): string | null {
    const root = clientConnectionRoot(cx);
    if (typeof root !== "object" || root === null) return null;
    // "" (initialize seen, no clientInfo — the remote App) reads as null too.
    return this.names.get(root) || null;
  }

  /**
   * Record a V1 connection's `clientCapabilities.session` at initialize, keyed
   * like `nameConnection`. The process-wide merge (`mergeClientCapabilities`)
   * leaves `session` out: the capabilities that gate sending a session update
   * kind (`notices`, `compaction`) are read per connection here.
   */
  recordSessionCapabilities(cx: ClientLike, caps: acp.ClientSessionCapabilities | undefined): void {
    const root = clientConnectionRoot(cx);
    if (typeof root === "object" && root !== null) this.sessionCaps.set(root, caps ?? {});
  }

  recordFormCapability(cx: ClientLike, supported: boolean): void {
    const root = clientConnectionRoot(cx);
    if (typeof root !== "object" || root === null) return;
    if (supported) this.formCaps.add(root);
    else this.formCaps.delete(root);
  }

  advertisesForm(cx: ClientLike): boolean {
    if (faceOf(cx) === "v2") {
      const caps = (cx as ClientHandle).capabilities as { elicitation?: { form?: unknown } };
      return caps.elicitation?.form != null;
    }
    const root = clientConnectionRoot(cx);
    return typeof root === "object" && root !== null && this.formCaps.has(root);
  }

  /**
   * Did this V1 connection advertise `session.<kind>`? V2 handles answer false:
   * the V2 face needs no capability for either update — the compaction
   * lifecycle reaches its holders through `emitV2` (handlers/compaction.ts),
   * never through the V1 fan-out, and the status-line notice is picked per
   * face in `dispatchTurnInfo` (handlers/dispatch.ts). `tokenUsage` gates the
   * V1 `token_usage` update alone (handlers/token-usage.ts sends it to V2
   * holders through `emitV2`).
   */
  advertisesSession(
    cx: ClientLike,
    kind: "notices" | "compaction" | "cursors" | "tokenUsage",
  ): boolean {
    if (faceOf(cx) === "v2") return false;
    const root = clientConnectionRoot(cx);
    if (typeof root !== "object" || root === null) return false;
    return this.sessionCaps.get(root)?.[kind] != null;
  }

  recordSubagentsCapability(cx: ClientLike, supported: boolean): void {
    const root = clientConnectionRoot(cx);
    if (typeof root !== "object" || root === null) return;
    if (supported) this.subagentCaps.add(root);
    else this.subagentCaps.delete(root);
  }

  /**
   * Did this V1 connection advertise `clientCapabilities.subagents`? V2 handles
   * answer false — V2 receives subagent updates through `server.v2`.
   */
  advertisesSubagents(cx: ClientLike): boolean {
    if (faceOf(cx) === "v2") return false;
    const root = clientConnectionRoot(cx);
    return typeof root === "object" && root !== null && this.subagentCaps.has(root);
  }

  /** Connected V1 clients that advertised `clientCapabilities.subagents`. */
  v1SubagentsClients(): ClientLike[] {
    return this.snapshot().filter((cx) => this.advertisesSubagents(cx));
  }

  recordPlanCapability(cx: ClientLike, supported: boolean): void {
    const root = clientConnectionRoot(cx);
    if (typeof root !== "object" || root === null) return;
    if (supported) this.planCaps.add(root);
    else this.planCaps.delete(root);
  }

  /**
   * Did this V1 connection advertise `clientCapabilities.plan` (`plan_update` /
   * `plan_removed`)? V2 handles answer false — `v2/project.ts` projects legacy
   * `plan` updates onto the V2 wire.
   */
  advertisesPlan(cx: ClientLike): boolean {
    if (faceOf(cx) === "v2") return false;
    const root = clientConnectionRoot(cx);
    return typeof root === "object" && root !== null && this.planCaps.has(root);
  }

  /**
   * Fan out a notification whose payload is built PER CLIENT from its recorded
   * name (null payload = skip that client). Used for `available_commands_update`:
   * editors keep the `$` skill grouping, unnamed clients get the
   * bare names so their `/` completion menu shows skills at all.
   */
  async notifyEach(
    method: string,
    build: (name: string | null, cx: ClientLike) => Record<string, unknown> | null,
  ): Promise<void> {
    // racedNotify: per-client failure/stall isolation (see notifyAll).
    await Promise.all(
      this.snapshot().map((cx) => {
        const params = build(this.nameOf(cx), cx);
        return params ? racedNotify(cx, method, cx.notify(method, params)) : Promise.resolve();
      }),
    );
  }

  /**
   * Fan out a notification to the V1 clients only (stdio editor, remote V1), with
   * the payload built per client name as in `notifyEach`. V2 handles are
   * skipped: the V2 face sends them its own complete message instead of the
   * V1 echo (ADR-0039 B5).
   */
  async notifyV1(
    method: string,
    build: (name: string | null) => Record<string, unknown> | null,
  ): Promise<void> {
    await Promise.all(
      this.snapshot()
        .filter((cx) => faceOf(cx) === "v1")
        .map((cx) => {
          const params = build(this.nameOf(cx));
          return params ? racedNotify(cx, method, cx.notify(method, params)) : Promise.resolve();
        }),
    );
  }

  /**
   * Fan out a V2-only private notification (`_zcode/*`) to the V2 connections
   * alone. The V1 face serves the official ACP surface only: these names are
   * the bridge's own vocabulary and have no V1 consumer.
   */
  async notifyV2(
    method: string,
    build: (name: string | null) => Record<string, unknown> | null,
  ): Promise<void> {
    await Promise.all(
      this.snapshot()
        .filter((cx) => faceOf(cx) === "v2")
        .map((cx) => {
          const params = build(this.nameOf(cx));
          return params ? racedNotify(cx, method, cx.notify(method, params)) : Promise.resolve();
        }),
    );
  }

  /** Stable broadcast proxy satisfying the `AgentContext` call surface. */
  broadcast(): acp.AgentContext {
    if (!this.proxy) this.proxy = createBroadcastProxy(this);
    return this.proxy;
  }

  /**
   * Notify every client EXCEPT the one whose connection issued the current
   * request (`exclude` is that connection's AgentContext — `ctx.client` from a
   * handler). Identity is by the shared per-connection context: each request
   * wraps it in a fresh AgentContext, so the wrappers never compare equal.
   * (`connectionContext` is the SDK's per-connection root — public at runtime,
   * @internal in the typings, hence the cast.) Used for the user-prompt echo:
   * the prompting client renders its own outgoing message locally and would
   * duplicate an echo.
   */
  async notifyOthers(exclude: acp.AgentContext, method: string, params?: unknown): Promise<void> {
    const root = (exclude as { connectionContext?: unknown }).connectionContext;
    const targets = this.snapshot().filter(
      (cx) => (cx as { connectionContext?: unknown }).connectionContext !== root,
    );
    // racedNotify: a stuck target client must not hold the caller's chain.
    await Promise.all(targets.map((cx) => racedNotify(cx, method, cx.notify(method, params))));
  }

  /**
   * Notify every client whose connection root is NOT in `excludeRoots` — the
   * root-identity half of notifyOthers, for echo paths that learned the
   * originating root EARLIER instead of holding the whole AgentContext
   * (request wrappers are fresh per call, so contexts cannot be compared
   * later; roots are stable per connection). The steer-drain echo uses this:
   * the steering client renders the injected text locally and would
   * duplicate the echo.
   */
  async notifyExceptRoots(
    excludeRoots: Set<unknown>,
    method: string,
    params?: unknown,
  ): Promise<void> {
    if (excludeRoots.size === 0) {
      await notifyAll(this, method, params);
      return;
    }
    const targets = this.snapshot().filter(
      (cx) => !excludeRoots.has((cx as { connectionContext?: unknown }).connectionContext),
    );
    await Promise.all(targets.map((cx) => racedNotify(cx, method, cx.notify(method, params))));
  }

  snapshot(): ClientLike[] {
    return Array.from(this.clients);
  }
}

/**
 * A V2 handle's `notify` / `request` are the projection seam (ADR-0039): the
 * handlers call them with V1-shaped messages, and the projection turns those
 * into V2 wire messages through the connection's current sender.
 */
interface V2ResumeView {
  matchesSession(sid: string): boolean;
  ownsUpdate(sid: string): boolean;
  canDeliverTo(sid: string): boolean;
  reopened: Set<string>;
  heldUpdates?: V2UpdateParams[];
  boundary?: Promise<void>;
  aborted?: boolean;
}

interface V2UpdateParams {
  sessionId?: string;
  update?: WireUpdate;
}

interface V2Sender {
  current: v2.AgentContext;
  resumes: Map<string, V2ResumeView>;
  pages: Map<string, number>;
}

function findResumeView(
  resumes: V2Sender["resumes"] | undefined,
  sessionId: string,
  includeChildren = false,
): V2ResumeView | undefined {
  if (resumes)
    for (const view of resumes.values()) {
      if (includeChildren ? view.ownsUpdate(sessionId) : view.matchesSession(sessionId))
        return view;
    }
  return undefined;
}

function createV2Handle(root: object, sender: V2Sender): ClientHandle {
  const handle: ClientHandle = {
    face: "v2",
    connectionContext: root,
    name: null,
    capabilities: {},
    attached: new Set(),
    closed: new Set(),
    notify: (method, params) =>
      projectNotify(handle, sender.current, method, params, sender.resumes),
    request: (method, params, options) => projectRequest(sender, method, params, options),
  };
  return handle;
}

type RawNotify = (method: string, params?: unknown) => Promise<void>;
type RawRequest = (method: string, params?: unknown, options?: unknown) => Promise<unknown>;

async function projectNotify(
  handle: ClientHandle,
  sender: v2.AgentContext,
  target: string,
  params?: unknown,
  resumes?: Map<string, V2ResumeView>,
  mayWrite: () => boolean = () => true,
): Promise<void> {
  // Called through the instance: the SDK's context reads its own state.
  const notify = (m: string, p?: unknown) =>
    (sender as unknown as { notify: RawNotify }).notify(m, p);
  if (target === "session/update") {
    const p = (params ?? {}) as V2UpdateParams;
    // A session this connection closed hears nothing more (V2 `session/close`).
    if (typeof p.sessionId === "string" && handle.closed.has(p.sessionId)) return;
    const held =
      typeof p.sessionId === "string"
        ? findResumeView(resumes, p.sessionId, true)?.heldUpdates
        : undefined;
    if (held) {
      held.push(p);
      return;
    }
    const update = p.update ? projectUpdate(p.update) : null;
    if (!update) return; // dropped kinds (current_mode_update)
    // A `terminal_update` names its terminal: the background list owns it on
    // this connection from here. Its end frame reports the exit code the
    // legacy carrier knew when the list itself names none.
    let framed = update;
    if (update.sessionUpdate === "terminal_update" && typeof update.terminalId === "string") {
      const key = terminalKey(p.sessionId, update.terminalId);
      setOf(backgroundTerminals, handle).add(key);
      const stash = stashedExits.get(handle)?.get(key);
      const exitStatus = update.exitStatus as Record<string, unknown> | null | undefined;
      if (
        stash &&
        exitStatus &&
        typeof exitStatus === "object" &&
        exitStatus.exitCode === undefined
      ) {
        framed = { ...update, exitStatus: stash };
      }
      stashedExits.get(handle)?.delete(key);
    }
    // Sent at once, like the V1 path: the turn loop already queues its updates
    // on the session FIFO (sendSessionUpdate) and a replay batch bypasses it
    // on purpose — queuing here would make the batch wait on its own sends.
    const gone = (): boolean =>
      !mayWrite() || (typeof p.sessionId === "string" && handle.closed.has(p.sessionId));
    const send = async (extra: WireUpdate): Promise<void> => {
      const cursor = rewindCursorOf(extra);
      if (cursor !== null) {
        // Rewind is for a connection that declared it applies
        // `session_rewound`; and within a session a cursor gaining the
        // capability takes it from the one that had it — the latest user
        // message alone is rewindable. Another session's cursor stands: one
        // connection may hold several sessions, each with its own latest
        // message, and the withdrawal goes out under the session it names. A
        // rewound cursor is the client's to discard.
        if (!readsSessionRewind(handle.capabilities)) return;
        const sid = typeof p.sessionId === "string" ? p.sessionId : "";
        const held = sid ? mapOf(rewindableCursor, handle) : undefined;
        const previous = held?.get(sid);
        if (held) {
          if (extra.sessionUpdate === "session_rewound") held.delete(sid);
          else held.set(sid, cursor);
        }
        if (previous !== undefined && previous !== cursor && !gone()) {
          await notify(target, { ...p, update: clearRewindCursor(previous) });
        }
      }
      if (gone()) return;
      await notify(target, { ...p, update: extra });
    };
    await send(framed);
    // The standard frames a legacy terminal carrier implies, on the same
    // immediate path.
    const legacy = p.update ? legacyTerminalFrames(p.update) : null;
    if (legacy) {
      const key = terminalKey(p.sessionId, legacy.terminalId);
      if (setOf(backgroundTerminals, handle).has(key)) {
        // The background list streams this terminal's bytes itself and ends
        // it with its own frame: translating the legacy carriers again would
        // repeat both. Only the exit code they knew is kept, for that frame.
        if (legacy.exit) {
          let stashes = stashedExits.get(handle);
          if (!stashes) stashedExits.set(handle, (stashes = new Map()));
          stashes.set(key, legacy.exit.exitStatus as Record<string, unknown>);
        }
      } else {
        if (!setOf(announcedTerminals, handle).has(key)) {
          setOf(announcedTerminals, handle).add(key);
          await send(legacy.announce);
        }
        if (legacy.chunk) await send(legacy.chunk);
        if (legacy.exit) await send(legacy.exit);
      }
    }
    // A replayed user row is a fork target too (ADR-0039 B9): its cursor
    // follows the row, on the same immediate path so the batch stays atomic.
    const rowMeta = (p.update?._meta ?? {}) as { zcode?: { mid?: unknown; earlierPage?: unknown } };
    if (
      update.sessionUpdate === "user_message_chunk" &&
      typeof rowMeta.zcode?.mid === "string" &&
      rowMeta.zcode.mid &&
      rowMeta.zcode.earlierPage !== true
    ) {
      const mid = rowMeta.zcode.mid as string;
      await send(userMessageCursor(mid));
    }
    return;
  }
  return notify(target, params);
}

async function projectRequest(
  sender: V2Sender,
  method: string,
  params?: unknown,
  options?: unknown,
): Promise<unknown> {
  const mapped = projectRequestParams(method, params) as { sessionId?: string } | null;
  // A replay in progress owns the session until replay_complete.
  if (typeof mapped?.sessionId === "string") {
    const view = findResumeView(sender.resumes, mapped.sessionId, true);
    if (view?.boundary) {
      await view.boundary;
      if (view.aborted && !view.canDeliverTo(mapped.sessionId))
        throw new Error("Session replay did not complete");
    }
    await waitForReplayBatch(mapped.sessionId);
  }
  return (sender.current as unknown as { request: RawRequest }).request(method, mapped, options);
}

/** Build the stable proxy once per registry (module factory: no `this` alias). */
function createBroadcastProxy(registry: ClientRegistry): acp.AgentContext {
  const proxy: Record<string, unknown> = Object.create(null);
  proxy.notify = (method: string, params?: unknown): Promise<void> =>
    notifyAll(registry, method, params);
  proxy.request = (
    method: string,
    params?: unknown,
    options?: acp.SendRequestOptions,
  ): Promise<unknown> => requestAny(registry, method, params, options);
  return proxy as unknown as acp.AgentContext;
}

/**
 * Per-client notify send timeout. The SDK's `sendWireMessage` awaits the
 * transport write, so a half-open WebSocket (phone slept, TCP not yet dead)
 * pends for minutes — and `notifyAll`'s allSettled, chained through the
 * per-session FIFO guard in io.ts, would freeze EVERY client's session/update
 * stream until the socket errors out. A send that exceeds the timeout is
 * abandoned to the background (the client may still drain it later); the
 * broadcast resolves and the guard moves on. Losing mid-stream updates on the
 * stuck client is accepted — clients that re-attach replay history; what must
 * never happen is one dead link silencing the others.
 */
const NOTIFY_SEND_TIMEOUT_MS = 5_000;

/** Replay frames are required; a stalled or rejected write fails the replay. */
async function notifyBeforeDeadline(send: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      send,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Session replay write timed out")),
          NOTIFY_SEND_TIMEOUT_MS,
        );
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Clients whose send already timed out once — the stall warning fires once per client (cleared on a recovered send). */
const stalledClients = new WeakSet<ClientLike>();

/** Race one client send against the timeout; always resolves, never rejects. */
function racedNotify(cx: ClientLike, method: string, send: Promise<void>): Promise<void> {
  if (stalledClients.has(cx)) {
    // Already stalled once: fire-and-forget. Awaiting again would tax EVERY
    // fan-out with another full timeout (throttling all clients to ~1 update
    // per NOTIFY_SEND_TIMEOUT_MS while the dead link sits in the registry).
    // The send still goes out — if it completes, the client un-stalls.
    send.then(
      () => stalledClients.delete(cx),
      () => undefined,
    );
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      if (!stalledClients.has(cx)) {
        stalledClients.add(cx);
        warn(
          `broadcast: ${method} send stalled >${NOTIFY_SEND_TIMEOUT_MS}ms on one client ` +
            "(half-open connection?) — not waiting for it; other clients continue",
        );
      }
      done();
    }, NOTIFY_SEND_TIMEOUT_MS);
    timer.unref?.();
    send.then(
      () => {
        stalledClients.delete(cx);
        done();
      },
      (e) => {
        warn(
          `broadcast: ${method} failed on one client: ` +
            `${e instanceof Error ? e.message : String(e)}`,
        );
        done();
      },
    );
  });
}

async function notifyAll(
  registry: ClientRegistry,
  method: string,
  params?: unknown,
): Promise<void> {
  await Promise.all(
    registry.snapshot().map((cx) => racedNotify(cx, method, cx.notify(method, params))),
  );
}

/**
 * One notification to one connection, with the fan-out's own guard: a send
 * that stalls past NOTIFY_SEND_TIMEOUT_MS is abandoned (and warned about
 * once) instead of holding the caller — a caller that awaits it to order
 * its own next message must not wait out a half-open socket.
 */
export async function notifyClient(
  cx: ClientLike,
  method: string,
  params?: unknown,
): Promise<void> {
  await racedNotify(cx, method, cx.notify(method, params));
}

async function requestAny(
  registry: ClientRegistry,
  method: string,
  params?: unknown,
  options?: acp.SendRequestOptions,
): Promise<unknown> {
  const clients = registry.snapshot();
  if (clients.length === 0) {
    try {
      registry.noClientsObserver?.(method, params);
    } catch {
      // fire-and-forget hook; never block the throw
    }
    throw new NoClientsError(`broadcast: no connected clients (${method})`);
  }
  const controllers = clients.map(() => new AbortController());
  // Link a caller-provided signal: aborting it cancels EVERY inner request.
  const outerSignal = options?.cancellationSignal;
  const onOuterAbort = () => {
    for (const c of controllers) c.abort();
  };
  if (outerSignal) {
    if (outerSignal.aborted) onOuterAbort();
    else outerSignal.addEventListener("abort", onOuterAbort, { once: true });
  }
  const attempts = clients.map((cx, i) => {
    const promise = cx.request(method, params, {
      ...options,
      cancellationSignal: controllers[i]!.signal,
    });
    // Mark handled: losing promises settle AFTER Promise.any is done.
    promise.catch(() => undefined);
    return promise.then((value): RaceWinner => ({ value, index: i }));
  });
  try {
    const winner = await Promise.any(attempts);
    for (let i = 0; i < controllers.length; i++) {
      if (i !== winner.index) controllers[i]!.abort();
    }
    return winner.value;
  } catch (e) {
    // All clients failed — surface the first error like a single client would.
    if (e instanceof AggregateError) throw e.errors[0] ?? e;
    throw e;
  } finally {
    if (outerSignal) outerSignal.removeEventListener("abort", onOuterAbort);
  }
}
