/**
 * AcpRelayServer — the Relay Bridge (ADR-0040): one external ACP v1 stdio
 * agent behind both protocol faces.
 *
 * The ZCode engine stays on `ZcodeAcpServer`; every other engine
 * (`antigravity`, `dsh`, `pi`, `custom:<id>`) runs on this class. It owns the
 * upstream link, the per-session Bridge Queue, the synthesized `state_update`
 * lifecycle and a light transcript cache, and reuses the shared remote layer
 * (ClientRegistry broadcast and first-answer-wins race, hub registration,
 * archive store, offline push) through the `RemoteBridgeTarget` contract.
 *
 * Two faces over the same relay (2026-12-05), the face fixed per connection
 * by its `initialize`: V2 for product clients, V1 for ACP hosts — editors
 * that speak ACP v1 only. They differ in contract, not in engine: V2 answers
 * `session/prompt` at insertion and reports through `state_update`; V1
 * answers when the turn ends and never sees a V2-only update kind.
 *
 * What it deliberately does NOT do: host tools or a sandbox (the upstream
 * runs its own), orchestrate sign-in (credentials are the user's to arrange
 * locally), or serve the ZCode-only surfaces (workflows, rewind, settings).
 */

import path from "node:path";

import { RequestError } from "@agentclientprotocol/sdk/unstable";
import * as acp from "@agentclientprotocol/sdk/unstable";
import * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { z } from "zod";

import { isArchivedSession, setSessionArchived } from "../archive-store.js";
import {
  clearClosedSessionIds,
  isClosedSessionId,
  recordClosedSessionIds,
} from "../closed-sessions.js";
import { v1SessionParams } from "../config/client-mcp-servers.js";
import { autoCompactThreshold, interactionTimeoutMs } from "../config/settings.js";
import { upstreamCapabilitiesOf, type UpstreamCapabilities } from "../engines/capabilities.js";
import type { EngineHistory, HistoryRead } from "../engines/history.js";
import { ENGINE_HANDSHAKE_TIMEOUT_MS } from "../engines/probe.js";
import type { EngineProfile } from "../engines/registry.js";
import { messages } from "../i18n.js";
import {
  noteUserActivity,
  pushInteractionIfOffline,
  pushSettled,
  pushSourceLabel,
} from "../push/push.js";
import type {
  AdvertisedSession,
  BridgeDeleteOutcome,
  BridgeHistoryPage,
  BridgeRenameOutcome,
  HandoffTranscript,
  RemoteBridgeTarget,
  RetireOutcome,
  SessionListQuery,
  SessionStatusEntry,
} from "../remote/bridge-target.js";
import { ClientRegistry, notifyClient } from "../remote/broadcast.js";
import { faceOf, type AnyClientContext, type ClientHandle } from "../remote/client-handle.js";
import { serveTerminateDecision } from "../remote/session-close-endpoint.js";
import { turnRate } from "../turn-rate.js";
import { AGENT_INFO, clientConnectionRoot, log, warn } from "../utils.js";
import { loadingStateUpdate, projectCommand, projectConfigOption } from "../v2/project.js";
import { HOST_CLIENT_NAME } from "./hosted-relay.js";
import {
  readTailLimit,
  ReplayCounter,
  sliceStoredBefore,
  sliceStoredTail,
  type StoredReplayMeta,
  type StoredSlice,
} from "./history-slice.js";
import { RelayInteractions } from "./interactions.js";
import { getOrCreateRelayPromptResponse } from "./prompt-keys.js";
import { BridgeQueue, type ItemOutcome, type PromptJob } from "./queue.js";
import { RelaySessionList } from "./session-list.js";
import { RelayState, type TurnToken } from "./state.js";
import { RelayTranscript } from "./transcript.js";
import { TurnClock } from "./turn-clock.js";
import { RelayUsageLedger } from "./usage.js";
import {
  describeUpstreamError,
  launchUpstream,
  type LaunchFn,
  type UpstreamHandle,
  type UpstreamRequest,
  type UpstreamResult,
} from "./upstream.js";

type Wire = Record<string, unknown>;
type RelayReplayMeta = Omit<StoredReplayMeta, "cursor"> & { cursor?: string };

type SessionMutationOutcome<T> =
  | { ok: true; result: T }
  | { ok: false; httpStatus: number; httpMessage: string; rpcError: RequestError };

interface PromptKeyFlight {
  sessionId: string;
  promise?: Promise<v2.PromptResponse | undefined>;
  settled: boolean;
  inserted: boolean;
  cancelled: boolean;
  cancellationReason: string;
}

function cancelledPromptError(reason: string): RequestError {
  return new RequestError(-32603, "prompt was cancelled before insertion", {
    type: "relay_prompt_failed",
    reasonCode: reason,
  });
}

interface OpeningUpdates {
  target: AnyClientContext;
  deferred: Wire[];
}

interface LoadOpening extends OpeningUpdates {
  kind: "load";
  upstream: UpstreamHandle | null;
  forwardHistory: boolean;
  upstreamComplete: boolean;
  replayCounter?: ReplayCounter;
  sessionInfo?: Wire;
  replayedTitle?: { title: string | null; walkAtReceipt: number };
  titleConfirmed?: boolean;
}

type SessionOpening = LoadOpening | { kind: "resume"; commands?: Wire; delivery?: OpeningUpdates };

/** A turn may run for hours; the bound only guards a wedged upstream. */
const PROMPT_TIMEOUT_MS = 24 * 60 * 60_000;
/** A history replay of a long session can take a while to push through. */
const RESUME_TIMEOUT_MS = 60_000;
/** How often a request waiting for a session opening checks its slot. */
const OPENING_POLL_MS = 20;
/** Grace for a cancelled turn to settle before the upstream close. */
const CLOSE_SETTLE_MS = 3_000;
const OPENING_WAIT_MS = RESUME_TIMEOUT_MS + CLOSE_SETTLE_MS;
/** Idempotency responses retained in memory per relay (durable keys are capped per session). */
const MAX_PROMPT_KEYS = 200;

function wire(value: unknown): Wire {
  return value && typeof value === "object" ? (value as Wire) : {};
}

function readString(record: Wire, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value ? value : undefined;
}

/**
 * A `compaction_update` as the notice a client that cannot take the row
 * reads. An engine that reports rows sends no notice of its own, so the relay
 * says it — without the row's summary, which is for a card, not a transcript.
 * A status the relay does not know says nothing.
 */
function compactionNotice(update: Wire): Wire | null {
  const m = messages();
  switch (update["status"]) {
    case "in_progress":
      return { sessionUpdate: "notice", severity: "info", title: m.compactionStarted };
    case "completed":
      return { sessionUpdate: "notice", severity: "info", title: m.compactionDone };
    case "cancelled":
      return { sessionUpdate: "notice", severity: "warning", title: m.compactionCancelled };
    case "failed":
      return {
        sessionUpdate: "notice",
        severity: "error",
        title: m.compactionFailed(readString(update, "error") ?? ""),
      };
    default:
      return null;
  }
}

/** A failed upstream call as the client's own error, code and data kept. */
function toRequestError(error: unknown): RequestError {
  const record = wire(error);
  const message = readString(record, "message") ?? String(error);
  return new RequestError(
    typeof record["code"] === "number" ? record["code"] : -32603,
    message,
    record["data"],
  );
}

/**
 * The upstream parameters of a v1 session request: what the protocol
 * defines, and none of the client's `_meta` — those markers are for the
 * bridge, and a foreign agent has no use for them.
 */
function sessionCall(params: Wire, withSessionId: boolean): Wire {
  const additional = params["additionalDirectories"];
  return {
    ...(withSessionId ? { sessionId: params["sessionId"] } : {}),
    cwd: params["cwd"],
    ...(Array.isArray(additional) && additional.length > 0
      ? { additionalDirectories: additional }
      : {}),
    // Required by the protocol on new and load; an empty list is the neutral value.
    mcpServers: Array.isArray(params["mcpServers"]) ? params["mcpServers"] : [],
    ...(params["systemPrompt"] ? { systemPrompt: params["systemPrompt"] } : {}),
    ...(Array.isArray(params["configOptions"]) && params["configOptions"].length > 0
      ? { configOptions: params["configOptions"] }
      : {}),
  };
}

/**
 * A load's intent, read off `_meta.zcode.intent` — the field every face of
 * this bridge already honors. "auto" marks a CLIENT-AUTOMATIC replay (a
 * reconnect ladder re-attaching its own tab); anything else, absent
 * included, is a human picking the session.
 */
function resumeIntent(params: { _meta?: unknown }): "auto" | "user" {
  const meta = params._meta as { zcode?: { intent?: unknown } } | undefined;
  return meta?.zcode?.intent === "auto" ? "auto" : "user";
}

/** V2 spells a stdio MCP server `{ type: "stdio", … }`; ACP v1 has no `type` there. */
function toUpstreamMcpServers(servers: unknown): unknown[] {
  if (!Array.isArray(servers)) return [];
  return servers.map((entry) => {
    if (!entry || typeof entry !== "object") return entry;
    const server = entry as Wire;
    if (server["type"] !== "stdio") return server;
    const { type: _type, ...rest } = server;
    return rest;
  });
}

/** The text of a prompt's blocks, for the `user_message_chunk` a V1 connection gets. */
function promptText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((block) =>
      block && typeof block === "object" && (block as Wire)["type"] === "text"
        ? (readString(block as Wire, "text") ?? "")
        : "",
    )
    .join("");
}

/**
 * An `available_commands_update`'s names without their leading slash, in
 * either face's spelling. Agents differ on the slash: the pi adapter lists
 * `compact`, others `/compact` — and a client sends the command as the prompt
 * text either way.
 */
function commandNames(update: Wire): string[] {
  const list = update["availableCommands"] ?? update["commands"];
  if (!Array.isArray(list)) return [];
  return list.flatMap((entry) => {
    const raw = typeof entry === "string" ? entry : wire(entry)["name"];
    return typeof raw === "string" ? [raw.replace(/^\//, "")] : [];
  });
}

/** The relay's own prompt that compacts an agent which lists this command. */
const COMPACT_PROMPT: unknown[] = [{ type: "text", text: "/compact" }];

/** The upstream's `usage` block of a prompt answer, when it reported one. */
function usageOf(response: Wire): Wire | undefined {
  const usage = response["usage"];
  return usage && typeof usage === "object" ? wire(usage) : undefined;
}

/**
 * The upstream's prompt answer with the relay's turn figures in
 * `_meta.zcode.usage` — `llmMs`, the LLM-only clock (ADR-0037), and `tps`, the
 * turn rate the relay computes off it (its 2026-12-11 amendment): the
 * sender's copy; the idle snapshot carries both to everyone else.
 */
function withLlmClock(response: Wire, llmMs: number, tps?: number): Wire {
  const meta = wire(response["_meta"]);
  const zcode = wire(meta["zcode"]);
  return {
    ...response,
    _meta: {
      ...meta,
      zcode: {
        ...zcode,
        usage: { ...wire(zcode["usage"]), llmMs, ...(tps !== undefined ? { tps } : {}) },
      },
    },
  };
}

export class AcpRelayServer implements RemoteBridgeTarget {
  readonly backendKind: string;
  readonly clients = new ClientRegistry();
  readonly sessionCwds = new Map<string, string>();
  readonly sessionTitles = new Map<string, string>();
  lastUserActivityAt = 0;

  upstream: UpstreamHandle | null = null;
  /** The Capability Contract, once the handshake answered. */
  capabilities: UpstreamCapabilities | null = null;
  /** The upstream's `initialize` result as it came: the V1 face passes its capabilities through. */
  private upstreamHello: Wire = {};
  /** Fired when the upstream agent's process goes away (the entry point shuts down). */
  onUpstreamDead?: () => void;

  /** Mounted only for an engine that advertises the operation. */
  renameSession?: (sessionId: string, title: string) => Promise<BridgeRenameOutcome>;
  deleteSession?: (sessionId: string, opts: { purge: boolean }) => Promise<BridgeDeleteOutcome>;
  /**
   * The engine's own conversation store, for a history the upstream cannot
   * replay. Mounted by the entry point for an engine that has one; without it
   * the client is told why there is no history.
   */
  history?: EngineHistory;

  private readonly queue: BridgeQueue;
  private readonly state: RelayState;
  private readonly sessionList: RelaySessionList;
  private listingUpstream: UpstreamHandle | null = null;
  private readonly transcript = new RelayTranscript();
  private readonly interactions: RelayInteractions;
  private readonly interactionTimeout: number;
  /** Sessions opened or listed on this bridge. */
  private readonly known = new Set<string>();
  /** Sessions with activity — what the hub heartbeat advertises. */
  private readonly live = new Set<string>();
  /** Sessions closed on this bridge: hidden from every listing while it lives. */
  private readonly retired = new Set<string>();
  private readonly updatedAt = new Map<string, number>();
  /**
   * Per session, the `configOptions` the upstream last sent — in an answer
   * (create, load, resume, set) or in a `config_option_update`. A plain attach
   * asks the upstream for nothing (`resumeSession`), so its answer carries
   * these and a re-attaching client keeps the engine's menus. They stand for
   * the upstream's whole life: the agent keeps a session's changed options
   * even across its own close (agy 1.5.21, probed), and loses them when its
   * process ends — as it does with no relay in front of it.
   */
  private readonly configOptions = new Map<string, Wire[]>();
  /** The latest projected upstream command menu of each session. */
  private readonly availableCommands = new Map<string, v2.AvailableCommand[]>();
  /**
   * The relay's monotonic command-frame clock, and the last frame each session
   * was remembered from — the `available_commands_update` an open/resume/fork
   * answer must not overwrite with its own, older copy (rememberAnswerCommands).
   */
  private commandClock = 0;
  private readonly commandSeenAt = new Map<string, number>();
  /** The running turn's clock per session: set when its prompt leaves, read at its answer. */
  private readonly clocks = new Map<string, TurnClock>();
  /** The session's token ledger: `token_usage` and the running `usage_update` total. */
  private readonly tokenUsage = new RelayUsageLedger();
  /** The upstream's last context gauge per session (`usage_update.used`). */
  private readonly usage = new Map<string, number>();
  /** Sessions whose agent lists `/compact` — the only ones an auto-compaction can run on. */
  private readonly compactable = new Set<string>();
  /** The last auto-compaction's reading per session, for the re-arm band (see `autoCompactDue`). */
  private readonly compacted = new Map<string, { threshold: number; postUsed: number }>();
  /** One upstream open owns the session until its load or store replay is complete. */
  private readonly sessionOpenings = new Map<string, SessionOpening>();
  /** `session/prompt` idempotency flights, scoped to this engine/workspace/session. */
  private readonly promptKeys = new Map<string, PromptKeyFlight>();
  /** Connections that introduced themselves as the hosting process (`HOST_CLIENT_NAME`). */
  private readonly hostRoots = new WeakSet<object>();
  /**
   * Per V1 connection root, the sessions it closed while another connection
   * still held them: nothing more is sent to it for those. A V2 handle keeps
   * the same view in its own `closed` set.
   */
  private readonly closedViews = new WeakMap<object, Set<string>>();
  /** Tail of the chain of client sends: a V1 turn's response must follow its last update. */
  private sends: Promise<unknown> = Promise.resolve();

  constructor(
    readonly profile: EngineProfile,
    /** Project directory the upstream agent works in (the serve bridge's cwd). */
    readonly workspace: string,
    /** Test seam: spawn the upstream from here instead of the real launcher. */
    private readonly launch?: LaunchFn,
  ) {
    this.backendKind = profile.kind;
    this.sessionList = new RelaySessionList(
      workspace,
      () => this.getListingUpstream(),
      toRequestError,
      (sessions, walkSequence) => {
        for (const { sessionId, title } of sessions) {
          this.known.add(sessionId);
          if (!title) continue;
          const opening = this.sessionOpenings.get(sessionId);
          // A newer walk supersedes the staged frame, and later frames can still arrive.
          if (
            opening?.kind === "load" &&
            opening.upstream === this.upstream &&
            opening.replayedTitle !== undefined &&
            walkSequence > opening.replayedTitle.walkAtReceipt
          ) {
            opening.replayedTitle = undefined;
          }
          this.sessionTitles.set(sessionId, title);
        }
      },
    );
    this.interactionTimeout = interactionTimeoutMs();
    this.state = new RelayState((sessionId, update) => this.emitUpdate(sessionId, update));
    this.interactions = new RelayInteractions(this.clients, {
      onOpen: (sessionId) => {
        if (!sessionId) return;
        this.state.askOpened(sessionId);
        this.clocks.get(sessionId)?.askOpened();
      },
      onSettle: (sessionId) => {
        if (!sessionId) return;
        this.state.askSettled(sessionId);
        this.clocks.get(sessionId)?.askSettled();
      },
      sourceLabel: (sessionId) => pushSourceLabel(this, sessionId),
    });
    this.clients.noClientsObserver = (method, params) =>
      pushInteractionIfOffline(this, method, params);
    this.queue = new BridgeQueue(
      {
        run: (sessionId, job) => this.runPrompt(sessionId, job),
        onRunError: (sessionId, job, error) =>
          warn(
            `relay: prompt runner threw (sid=${sessionId.slice(0, 8)}, mid=${job.messageId.slice(0, 8)}): ` +
              `${error instanceof Error ? error.message : String(error)}`,
          ),
      },
      // The clients that show the queue read it after every change.
      (sessionId) => this.queueChanged(sessionId),
    );
  }

  // ---------- lifecycle ----------

  /**
   * Spawn the upstream agent and run the ACP v1 handshake. Throws when the
   * agent cannot be started or does not answer — the caller decides whether
   * that ends the bridge.
   */
  async start(options: { env?: NodeJS.ProcessEnv } = {}): Promise<void> {
    const upstream: UpstreamHandle = await (this.launch ?? launchUpstream)(this.profile, {
      env: options.env,
    });
    this.upstream = upstream;
    this.listingUpstream = null;
    this.sessionList.invalidate();
    // No option of an earlier upstream is this one's.
    this.configOptions.clear();
    upstream.onNotification = (method, params) => {
      if (this.upstream === upstream) this.handleUpstreamNotification(method, params);
    };
    upstream.onRequest = (request) => void this.handleUpstreamRequest(request);
    upstream.onReaderDead = () => {
      if (this.upstream !== upstream) return;
      this.sessionList.invalidate(this.engineNotRunning());
      this.interactions.cancelAll();
      this.onUpstreamDead?.();
    };

    let handshake: UpstreamResult;
    try {
      handshake = await upstream.initialize(ENGINE_HANDSHAKE_TIMEOUT_MS);
    } catch (e) {
      handshake = {
        ok: false,
        error: { code: -32603, message: e instanceof Error ? e.message : String(e) },
      };
    }
    if (!handshake.ok) {
      const detail = describeUpstreamError(handshake);
      await upstream.close().catch(() => undefined);
      this.upstream = null;
      throw new Error(`engine "${this.profile.kind}" handshake failed: ${detail}`);
    }
    this.upstreamHello = wire(handshake.result);
    this.capabilities = upstreamCapabilitiesOf(handshake.result);
    const caps = this.capabilities;
    if (this.upstream === upstream && caps.session.list) this.listingUpstream = upstream;
    if (caps.session.title)
      this.renameSession = async (sessionId, title) => {
        const outcome = await this.renameUpstreamSession(sessionId, title);
        return outcome.ok
          ? { ok: true, title: outcome.result.title }
          : { ok: false, code: outcome.httpStatus, message: outcome.httpMessage };
      };
    if (caps.session.delete) {
      this.deleteSession = async (sessionId, _opts) => {
        const outcome = await this.deleteUpstreamSession(sessionId);
        if (outcome.ok) return { code: 200, body: { ok: true, deleted: true } };
        return {
          code: outcome.httpStatus,
          body:
            outcome.httpStatus === 409
              ? outcome.httpMessage
              : { ok: false, error: outcome.httpMessage },
        };
      };
    }
    log(
      `relay: engine "${this.profile.kind}" (${this.profile.label}) ready — upstream ` +
        `${caps.agentInfo ? `${caps.agentInfo.name} ${caps.agentInfo.version}` : "unknown"}, ` +
        `protocol v${caps.protocolVersion}`,
    );
  }

  /** Answer nothing more and reap the upstream process group. */
  async shutdown(): Promise<void> {
    this.cancelPendingPromptFlights(undefined, "relayShutdown");
    this.interactions.cancelAll();
    this.configOptions.clear();
    this.availableCommands.clear();
    this.commandSeenAt.clear();
    this.tokenUsage.clear();
    const upstream = this.upstream;
    this.upstream = null;
    this.listingUpstream = null;
    this.sessionList.invalidate(this.engineNotRunning());
    if (upstream) await upstream.close().catch(() => undefined);
  }

  /** True while a prompt or a history replay runs on the upstream (the serve bridge's busy signal). */
  busy(): boolean {
    return (
      this.queue.runningCount() > 0 || this.queue.queuedCount() > 0 || this.sessionOpenings.size > 0
    );
  }

  // ---------- upstream inbound ----------

  private handleUpstreamNotification(method: string, params: Wire): void {
    if (method !== "session/update") return;
    const sessionId = readString(params, "sessionId");
    const update = params["update"];
    if (!sessionId || !update || typeof update !== "object") return;
    const record = update as Wire;
    if (typeof record["sessionUpdate"] !== "string") return;

    const opening = this.sessionOpenings.get(sessionId);
    const load = opening?.kind === "load" ? opening : undefined;
    const resumeDelivery = opening?.kind === "resume" ? opening.delivery : undefined;
    if (resumeDelivery && record["sessionUpdate"] === "replay_complete") return;
    const replaying = load !== undefined && !load.upstreamComplete;
    const title = record["title"];
    if (
      record["sessionUpdate"] === "session_info_update" &&
      (typeof title === "string" || title === null)
    ) {
      if (replaying && load.upstream === this.upstream) {
        // A failed replay never establishes a title. The last update may be a clear.
        if (!load.titleConfirmed) {
          load.replayedTitle = {
            title: title || null,
            walkAtReceipt: this.sessionList.lastStartedWalk,
          };
        }
      } else {
        // Closed conversations still have list metadata even when their frames are suppressed.
        this.sessionList.invalidate();
        this.confirmSessionTitle(sessionId, title || null);
      }
    }
    // A closed session stays closed until the open succeeds. Its load can
    // still carry replay, and a plain resume can announce a replacement menu.
    if (this.retired.has(sessionId) && !load) {
      if (opening?.kind === "resume" && record["sessionUpdate"] === "available_commands_update") {
        opening.commands = record;
      }
      return;
    }

    // A live turn's user row is the upstream echoing a prompt the relay
    // already reported at insertion; replayed rows carry history and stay.
    if (record["sessionUpdate"] === "user_message_chunk" && !replaying) {
      return;
    }
    // Replayed history is not activity: the resume that asked for it marks
    // the session active itself when a human did. Nor is anything that
    // arrives while a load runs over a CLOSED conversation — not even past
    // the upstream's own replay_complete — or an automatic attach would
    // re-open it from inside its own window.
    if (!replaying && !this.retired.has(sessionId)) this.markActive(sessionId);
    // The agent changed the session's options itself: a later attach answers with these.
    if (record["sessionUpdate"] === "config_option_update") {
      this.rememberConfigOptions(sessionId, record);
    }
    // What the relay measures and remembers itself: the running turn's tool
    // windows, the session's context gauge, and whether its agent can compact.
    this.clocks.get(sessionId)?.observe(record);
    if (record["sessionUpdate"] === "usage_update" && typeof record["used"] === "number") {
      this.usage.set(sessionId, record["used"]);
    }
    if (record["sessionUpdate"] === "available_commands_update") {
      this.rememberCommands(sessionId, record);
    }
    // The store replay replaces the transcript. Append these live rows only
    // once that history has been published, or the replacement loses them.
    if (!resumeDelivery) this.transcript.observe(sessionId, record);
    this.state.observe(sessionId, record);
    if (load && record["sessionUpdate"] === "replay_complete") {
      // The frame itself is still the replayer's; what follows it is live.
      if (load.upstreamComplete) return;
      load.upstreamComplete = true;
      if (!load.forwardHistory) return;
    }
    if (replaying) {
      if (load.forwardHistory) {
        if (record["sessionUpdate"] !== "replay_complete") load.replayCounter?.observe(record);
        this.push(load.target, sessionId, record);
      } else if (record["sessionUpdate"] === "session_info_update") {
        // Keep the current metadata, not the historical transcript frames.
        load.sessionInfo = { ...load.sessionInfo, ...record };
      }
      return;
    }
    // An upstream marker ends history, not the opening itself. Keep live
    // delivery for everyone else, but the requester needs the successful
    // open's metadata or store replay first.
    const delivery = load && !load.forwardHistory ? load : resumeDelivery;
    if (delivery) {
      delivery.deferred.push(record);
      this.send(sessionId, record, clientConnectionRoot(delivery.target));
    } else {
      this.send(sessionId, record);
    }
  }

  private async handleUpstreamRequest(request: UpstreamRequest): Promise<void> {
    const upstream = this.upstream;
    if (!upstream) return;
    try {
      const outcome = await this.interactions.forward(request, this.interactionTimeout);
      if (outcome.ok) upstream.reply(request.id, outcome.result);
      else upstream.replyError(request.id, outcome.error);
    } catch (e) {
      upstream.replyError(request.id, {
        code: -32603,
        message: e instanceof Error ? e.message : String(e),
      });
    }
  }

  // ---------- outbound to clients ----------

  /**
   * One update as a single connection reads it. A V2 handle projects the
   * V1-shaped call onto its own wire; a V1 connection gets V1's own kinds —
   * the two V2-only kinds are dropped (V1 has no state snapshot and no
   * replay marker), a full `user_message` row becomes a chunk, and a
   * `notice` reaches only a connection that advertised `session.notices`
   * (every other one gets its text as an agent chunk, or it would never
   * learn why a turn failed). A compaction row goes the same way.
   */
  private shapedFor(cx: AnyClientContext, update: Wire): Wire | null {
    if (faceOf(cx) === "v2") return update;
    const kind = update["sessionUpdate"];
    switch (kind) {
      case "state_update":
      case "replay_complete":
        return null;
      case "user_message":
        return {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: promptText(update["content"]) },
        };
      case "notice":
        return this.noticeFor(cx, update);
      case "compaction_update": {
        // The spec lets an agent send the row only to a client that declared
        // `session.compaction`. The relay declared it to its upstream for the
        // sake of its V2 holders, who need none (answered above); a V1
        // connection that said so gets the row, any other one its text —
        // dropped, a compaction would go by silently where it used to show.
        if (this.clients.advertisesSession(cx, "compaction")) return update;
        return this.noticeFor(cx, compactionNotice(update));
      }
      case "cursor_update":
        // The same rule, and nothing to say as text: only on its own word.
        return this.clients.advertisesSession(cx, "cursors") ? update : null;
      default:
        return update;
    }
  }

  /**
   * A notice as one V1 connection reads it: itself to a `session.notices`
   * advertiser, its text as an agent chunk to anyone else.
   */
  private noticeFor(cx: AnyClientContext, notice: Wire | null): Wire | null {
    if (!notice) return null;
    if (this.clients.advertisesSession(cx, "notices")) return notice;
    const title = readString(notice, "title") ?? "";
    const description = readString(notice, "description");
    return {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: description ? `${title}\n${description}` : title },
    };
  }

  /** Keep a send on the chain; the sender already logged its own failure. */
  private queueSend(send: Promise<unknown>): void {
    this.sends = this.sends
      .then(() => send)
      .then(
        () => undefined,
        () => undefined,
      );
  }

  /** Has this V1 connection closed the session's view (see `closedViews`)? */
  private viewClosed(cx: AnyClientContext, sessionId: string): boolean {
    if (faceOf(cx) === "v2") return false;
    const root = clientConnectionRoot(cx);
    return typeof root === "object" && root !== null
      ? (this.closedViews.get(root)?.has(sessionId) ?? false)
      : false;
  }

  private setViewClosed(cx: AnyClientContext, sessionId: string, closed: boolean): void {
    if (faceOf(cx) === "v2") return;
    const root = clientConnectionRoot(cx);
    if (typeof root !== "object" || root === null) return;
    let set = this.closedViews.get(root);
    if (!set) {
      set = new Set();
      this.closedViews.set(root, set);
    }
    if (closed) set.add(sessionId);
    else set.delete(sessionId);
  }

  /**
   * A relay-made update or a live upstream frame, to every connection.
   * `suppress` is the one connection that must not have it: the sender of a
   * prompt, for its own echoed row. Every send is isolated and bounded by
   * the registry (one half-open link never holds the others).
   */
  private send(sessionId: string, update: Wire, suppress?: unknown): void {
    this.queueSend(
      this.clients.notifyEach("session/update", (_, cx) => {
        if (suppress !== undefined && clientConnectionRoot(cx) === suppress) return null;
        if (this.viewClosed(cx, sessionId)) return null;
        const shaped = this.shapedFor(cx, update);
        return shaped ? { sessionId, update: shaped } : null;
      }),
    );
  }

  /**
   * A V2-only update (the standard usage updates) to every V2 holder of the
   * session: a V1 client reads the upstream's own answer and frames instead.
   * Goes out on the same send chain as the idle snapshot so the order is
   * preserved.
   */
  private emitV2Update(sessionId: string, update: Wire): void {
    const holders = this.clients.holdersOf([sessionId]).filter((cx) => faceOf(cx) === "v2");
    if (holders.length === 0) return;
    this.queueSend(
      Promise.all(
        holders.map((cx) =>
          notifyClient(cx, "session/update", { sessionId, update }).catch(() => undefined),
        ),
      ),
    );
  }

  /** One update to one connection — a replay window's owner, or a notice's target. */
  private push(cx: AnyClientContext, sessionId: string, update: Wire): void {
    if (this.viewClosed(cx, sessionId)) return;
    const shaped = this.shapedFor(cx, update);
    if (shaped) this.queueSend(notifyClient(cx, "session/update", { sessionId, update: shaped }));
  }

  /**
   * A relay-made update (the user's row, a state snapshot, a notice) to every
   * client. A replay window never captures it: it describes the live
   * conversation, and every holder is watching that — only the upstream's
   * history is one client's alone.
   */
  private emitUpdate(sessionId: string, update: Wire, suppress?: unknown): void {
    this.send(sessionId, update, suppress);
  }

  private emitNotice(
    sessionId: string,
    severity: "info" | "warning" | "error",
    title: string,
    description?: string,
    /** One connection instead of everyone. */
    target?: AnyClientContext,
  ): void {
    const update: Wire = {
      sessionUpdate: "notice",
      severity,
      title,
      ...(description ? { description } : {}),
    };
    if (target) {
      this.push(target, sessionId, update);
      return;
    }
    this.send(sessionId, update);
  }

  /** Resolves once every update sent so far is on the wire (bounded per send). */
  private flushSends(): Promise<void> {
    return this.sends.then(
      () => undefined,
      () => undefined,
    );
  }

  /**
   * Wait a tick for the current opening. Callers recheck in their own
   * continuation so another waiter cannot take the slot before they use it.
   */
  private async waitForOpening(sessionId: string, deadline: number): Promise<void> {
    if (Date.now() >= deadline) {
      throw new RequestError(-32603, "timed out waiting for session setup", { sessionId });
    }
    await new Promise((resolve) => setTimeout(resolve, OPENING_POLL_MS));
  }

  private markActive(sessionId: string): void {
    this.live.add(sessionId);
    this.retired.delete(sessionId);
    this.updatedAt.set(sessionId, Date.now());
  }

  private track(sessionId: string, cwd: string | undefined): void {
    this.known.add(sessionId);
    if (cwd) this.sessionCwds.set(sessionId, cwd);
    this.markActive(sessionId);
    // A session opened by a human's request is genuine use: it reopens a
    // remotely closed conversation (ADR-0006's self-heal), so the next
    // automatic attach must not read it as closed.
    clearClosedSessionIds([sessionId], this.backendKind);
  }

  // ---------- the Bridge Queue runner ----------

  private async runPrompt(sessionId: string, job: PromptJob): Promise<void> {
    // The turn's first frame is the user's message, under the id the prompt
    // was answered with and to every holder (the ZCode face's order) — one
    // tick later, so that answer is already on the wire. For a prompt that
    // waited in the queue this is also when its row first appears.
    await new Promise<void>((resolve) => setImmediate(resolve));
    // A history replay in flight owns the session's stream: a turn starting
    // inside it could not be told from the replayed history.
    const openingDeadline = Date.now() + OPENING_WAIT_MS;
    try {
      while (this.sessionOpenings.has(sessionId)) {
        await this.waitForOpening(sessionId, openingDeadline);
      }
    } catch (thrown) {
      const error = toRequestError(thrown);
      this.emitNotice(sessionId, "error", "Prompt not sent", error.message);
      job.settle({ ok: false, error });
      return;
    }
    // Closed while it waited: nothing runs and nothing is shown.
    if (this.retired.has(sessionId)) {
      job.settle({ ok: true, result: { stopReason: "cancelled" } });
      return;
    }
    // The row goes to everyone but the connection that sent the prompt: a V1
    // client rendered its own message and would show it twice. The relay's
    // own prompt is no user's message and is never shown as one.
    if (!job.system) {
      this.emitUpdate(
        sessionId,
        {
          sessionUpdate: "user_message",
          messageId: job.messageId,
          content: job.prompt,
        },
        job.origin,
      );
      // The transcript's row is the one every holder was just shown: a prompt
      // that waited in the queue enters here, in its turn's place — never ahead
      // of the reply still streaming when it was submitted.
      this.transcript.noteUserPrompt(sessionId, job.prompt);
    }

    const upstream = this.upstream;
    const turn = this.state.turnStarted(sessionId);
    // Stopped while it waited — before anything left for the upstream. The
    // client was told the turn started, so it is told how it ended.
    if (job.cancelled) {
      this.state.turnEnded(turn, "cancelled");
      job.settle({ ok: true, result: { stopReason: "cancelled" } });
      return;
    }
    if (!upstream) {
      this.state.turnFailed(turn, { message: "upstream agent is gone" });
      job.settle({ ok: false, error: { code: -32603, message: "upstream agent is gone" } });
      return;
    }
    // From here on the prompt is the agent's to stop: a cancel that lands
    // later reaches it after the prompt, never before.
    job.sent = true;
    if (job.system) this.announceAutoCompact(sessionId);
    const clock = new TurnClock();
    this.clocks.set(sessionId, clock);
    let result: UpstreamResult;
    try {
      result = await upstream.call(
        "session/prompt",
        {
          sessionId,
          prompt: job.prompt,
          // The id the clients hold the prompt's row under: an upstream that
          // announces fork cursors anchors them on it (ADR-0042).
          ...(job.system ? {} : { _meta: { zcode: { messageId: job.messageId } } }),
        },
        PROMPT_TIMEOUT_MS,
      );
    } finally {
      this.clocks.delete(sessionId);
    }
    if (!result.ok) {
      const detail = describeUpstreamError(result);
      if (job.system) {
        this.settleCompaction(sessionId, turn, detail);
        job.settle({ ok: false, error: result.error });
        return;
      }
      // A failure the client can see in the transcript, not only in a state field.
      this.emitNotice(sessionId, "error", "Prompt failed", detail);
      this.state.turnFailed(turn, result.error);
      this.pushTurnSettled(sessionId, "turn failed", detail);
      job.settle({ ok: false, error: result.error });
      return;
    }
    const response = wire(result.result);
    const stopReason = readString(response, "stopReason") ?? "end_turn";
    if (job.system) {
      this.settleCompaction(
        sessionId,
        turn,
        stopReason === "end_turn" ? undefined : `the agent ended it as "${stopReason}"`,
        usageOf(response),
      );
      job.settle({ ok: true, result: response });
      return;
    }
    const usage = usageOf(response);
    // A rate needs output tokens: a turn without usage publishes no clocks.
    const clocks = usage ? clock.finish(usage) : undefined;
    const outputTokens = usage?.["outputTokens"];
    const tps =
      clocks && typeof outputTokens === "number"
        ? turnRate(outputTokens, clocks.llmMs, clocks.turnMs)
        : undefined;
    this.reportTurnUsage(sessionId, usage);
    this.state.turnEnded(turn, stopReason, clocks, tps);
    this.pushTurnSettled(
      sessionId,
      stopReason === "end_turn" ? "turn completed" : `turn ended (${stopReason})`,
    );
    // The V1 face's answer: the upstream's own, once every update of the
    // turn has been queued ahead of it.
    job.settle({
      ok: true,
      result: clocks ? withLlmClock(response, clocks.llmMs, tps) : response,
    });
    if (stopReason === "end_turn" && this.autoCompactDue(sessionId)) {
      // Behind THIS turn, the queue's running prompt until the runner
      // returns: the queue starts the compaction as the turn settles, ahead
      // of anything a client submits from here on.
      this.queue.submit(sessionId, COMPACT_PROMPT, undefined, { system: true });
    }
  }

  /**
   * The standard usage updates of one completed backend turn, ahead of its
   * idle snapshot: `token_usage`, then the session's running total. A turn
   * without a usage block reports nothing.
   */
  private reportTurnUsage(sessionId: string, usage: Wire | undefined): void {
    const reported = this.tokenUsage.note(sessionId, usage, this.currentModelOf(sessionId));
    if (!reported) return;
    this.emitV2Update(sessionId, { sessionUpdate: "token_usage", ...reported.tokenUsage });
    this.emitV2Update(sessionId, {
      sessionUpdate: "usage_update",
      cumulativeUsage: reported.cumulativeUsage,
    });
  }

  /**
   * Whether the turn that just ended leaves the session's context at or above
   * the user's `autoCompact.threshold` — the ZCode engine's rule
   * (config/auto-compact.ts) with the agent's own `/compact` in place of the
   * backend's `session/compact`: the bridge decides WHEN, the engine HOW. An
   * agent that lists no `/compact` is never asked, and a session with a
   * prompt already waiting compacts after that one — its own end asks again.
   * The band after a compaction keeps one that left the context as large (a
   * floor above the threshold, a failure) from repeating at every turn end.
   */
  private autoCompactDue(sessionId: string): boolean {
    const threshold = autoCompactThreshold();
    const used = this.usage.get(sessionId);
    if (threshold <= 0 || used === undefined || used < threshold) {
      // Under the threshold the last compaction's reading constrains nothing.
      this.compacted.delete(sessionId);
      return false;
    }
    if (!this.compactable.has(sessionId) || this.queue.pendingCount(sessionId) > 0) return false;
    const last = this.compacted.get(sessionId);
    return (
      last === undefined || last.threshold !== threshold || used >= last.postUsed + threshold / 2
    );
  }

  /**
   * The relay's compaction prompt ended. It is no user's turn: its failure is
   * a notice, never a "turn failed" state over a turn that succeeded, and the
   * agent's own notices and gauge reported its success — nothing of it
   * replaces the last turn's readouts, so the idle snapshot carries none.
   */
  private settleCompaction(
    sessionId: string,
    turn: TurnToken,
    failure?: string,
    usage?: Wire,
  ): void {
    // Closed while it ran: the close is what stopped it, and nobody is left to be told.
    if (this.retired.has(sessionId)) return;
    this.noteCompacted(sessionId);
    // The compaction's own model call counts in the session total too.
    this.reportTurnUsage(sessionId, usage);
    if (failure) {
      this.emitNotice(sessionId, "error", messages().autoCompactFailed(failure));
      this.pushCompactionSettled(sessionId, "auto-compaction failed", failure);
    } else {
      this.pushCompactionSettled(sessionId, "auto-compaction completed");
    }
    this.state.turnEnded(turn, "end_turn");
  }

  /** The compaction ended (either way): its reading is where the re-arm band starts. */
  private noteCompacted(sessionId: string): void {
    const threshold = autoCompactThreshold();
    const used = this.usage.get(sessionId);
    if (threshold > 0 && used !== undefined) {
      this.compacted.set(sessionId, { threshold, postUsed: used });
    }
  }

  private announceAutoCompact(sessionId: string): void {
    const m = messages();
    const used = this.usage.get(sessionId) ?? 0;
    this.emitNotice(
      sessionId,
      "info",
      m.autoCompactStart(used.toLocaleString(), autoCompactThreshold().toLocaleString()),
    );
  }

  private pushCompactionSettled(sessionId: string, title: string, body?: string): void {
    pushSettled(this, {
      kind: "compact",
      label: pushSourceLabel(this, sessionId),
      title,
      ...(body ? { body } : {}),
    });
  }

  private pushTurnSettled(sessionId: string, title: string, body?: string): void {
    pushSettled(this, {
      kind: "turn",
      label: pushSourceLabel(this, sessionId),
      title,
      ...(body ? { body } : {}),
    });
  }

  // ---------- session bookkeeping ----------

  private requireUpstream(): UpstreamHandle {
    if (!this.upstream || this.upstream.isDead) {
      throw this.engineNotRunning();
    }
    return this.upstream;
  }

  private engineNotRunning(): RequestError {
    return new RequestError(-32603, `engine "${this.profile.kind}" is not running`);
  }

  private getListingUpstream(): UpstreamHandle | null {
    if (this.upstream)
      return this.upstream === this.listingUpstream ? this.requireUpstream() : null;
    return this.capabilities?.session.list ? this.requireUpstream() : null;
  }

  private requireMutationUpstream(upstream: UpstreamHandle): void {
    if (this.requireUpstream() !== upstream) {
      throw new RequestError(-32603, "upstream changed while the session mutation was pending");
    }
  }

  /** What the upstream just said a session's options are, when it said anything. */
  private rememberConfigOptions(sessionId: string, from: Wire): void {
    const options = from["configOptions"];
    // An answer without them — or with an empty list — leaves the last ones standing.
    if (Array.isArray(options) && options.length > 0) {
      this.configOptions.set(sessionId, [...(options as Wire[])]);
    }
  }

  private rememberCommands(sessionId: string, update: Wire): void {
    const commands = update["availableCommands"];
    if (Array.isArray(commands)) {
      this.availableCommands.set(sessionId, commands.map(projectCommand) as v2.AvailableCommand[]);
    }
    if (commandNames(update).includes("compact")) this.compactable.add(sessionId);
    else this.compactable.delete(sessionId);
    this.commandSeenAt.set(sessionId, ++this.commandClock);
  }

  /**
   * An open/resume/fork answer can carry the session's command menu itself —
   * some custom engines return it only there and never announce an
   * `available_commands_update`. Remember it through the same projection the
   * notifications take, but never over a command frame the upstream already
   * sent: one remembered since `since` (a snapshot taken when the call was
   * issued, or nothing for an id the answer minted) is newer on the wire than
   * the answer's own copy, and any later notification overwrites this anyway.
   */
  private rememberAnswerCommands(
    sessionId: string,
    response: Wire,
    since: number | undefined,
  ): void {
    if (!Array.isArray(response["availableCommands"])) return;
    if (this.commandSeenAt.get(sessionId) !== since) return;
    this.rememberCommands(sessionId, response);
  }

  /** An answer's own options, else the ones the upstream last sent for the session. */
  private configOptionsOf(sessionId: string, response: Wire): unknown {
    const own = response["configOptions"];
    if (Array.isArray(own) && own.length > 0) return own;
    return this.configOptions.get(sessionId) ?? own;
  }

  /**
   * The identifier of the model the session's current config points at, when
   * the upstream named one: the `model` select's value (the spelling the
   * engine itself uses for its calls).
   */
  private currentModelOf(sessionId: string): string | undefined {
    const options = this.configOptions.get(sessionId);
    if (!options) return undefined;
    for (const option of options) {
      const record = wire(option);
      const id = readString(record, "configId") ?? readString(record, "id");
      if (id !== "model" && record["category"] !== "model") continue;
      return readString(record, "currentValue");
    }
    return undefined;
  }

  /**
   * The ADR-0006 close, shared by the HTTP route and the V2 `session/close`:
   * stop a running turn (force only), tell the upstream, hide the session.
   * The conversation stays in the upstream's store — close is not delete.
   */
  private async closeSessionInternal(
    sessionId: string,
    opts: { force: boolean },
  ): Promise<RetireOutcome | { error: "unknown" | "running" }> {
    if (!this.known.has(sessionId) && !this.live.has(sessionId)) return { error: "unknown" };
    const running = this.queue.isRunning(sessionId);
    if (running && !opts.force) return { error: "running" };
    this.retired.add(sessionId);
    this.cancelPendingPromptFlights(sessionId, "sessionClosed");
    if (running) {
      // Retired from here on: the unwinding turn's frames reach nobody, and a
      // prompt caught before it left for the upstream is never sent.
      this.retired.add(sessionId);
      // Stop the turn before the upstream close: drop what never ran, answer
      // open asks as cancelled, tell the upstream, and give it a moment.
      const stopped = this.queue.cancel(sessionId);
      this.interactions.cancelSession(sessionId);
      if (stopped.running) this.upstream?.notify("session/cancel", { sessionId });
      const deadline = Date.now() + CLOSE_SETTLE_MS;
      while (Date.now() < deadline && this.queue.isRunning(sessionId)) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    this.queue.forget(sessionId);
    const supportsClose = this.capabilities?.session.close === true;
    if (supportsClose && this.upstream && !this.upstream.isDead) {
      const closed = await this.upstream.call("session/close", { sessionId }, 10_000);
      if (!closed.ok) {
        log(
          `relay: upstream session/close for ${sessionId.slice(0, 8)}: ${describeUpstreamError(closed)}`,
        );
      }
    }
    // Hidden from this bridge's listings until something opens it again.
    this.live.delete(sessionId);
    this.retired.add(sessionId);
    // Durable half of the retirement (ADR-0006): the in-memory set dies with
    // this bridge — a serve relay exits once idle — and its successor must
    // still refuse to resurrect the conversation on a reconnect ladder's
    // automatic attach. A human's resume or a prompt clears it again.
    recordClosedSessionIds([sessionId], this.backendKind);
    this.sessionCwds.delete(sessionId);
    this.state.forget(sessionId);
    this.tokenUsage.forget(sessionId);
    this.usage.delete(sessionId);
    this.compactable.delete(sessionId);
    this.compacted.delete(sessionId);
    log(
      `relay: session ${sessionId.slice(0, 8)} closed ` +
        `(upstream session/close${supportsClose ? " sent" : " unsupported — forgotten locally"})`,
    );
    return { aliases: [sessionId], terminate: serveTerminateDecision(this.live.size) };
  }

  // ---------- RemoteBridgeTarget ----------

  workspaceLabel(): string {
    return this.workspace;
  }

  projectCwd(): string {
    return this.workspace;
  }

  private advertised(): SessionStatusEntry[] {
    const rows: SessionStatusEntry[] = [];
    for (const sessionId of this.live) {
      if (this.retired.has(sessionId) || isArchivedSession(sessionId, this.backendKind)) continue;
      const title = this.sessionTitles.get(sessionId);
      rows.push({
        sessionId,
        ...(title ? { title } : {}),
        status: this.queue.isRunning(sessionId) ? "running" : "idle",
        updatedAt: this.updatedAt.get(sessionId) ?? Date.now(),
      });
    }
    return rows.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async collectAdvertisedSessions(): Promise<AdvertisedSession[]> {
    return this.advertised();
  }

  collectSessionStatuses(): SessionStatusEntry[] {
    return this.advertised();
  }

  closeSession(
    sessionId: string,
    opts: { force: boolean },
  ): Promise<RetireOutcome | { error: "unknown" | "running" }> {
    return this.closeSessionInternal(sessionId, opts);
  }

  async archiveSession(sessionId: string, archive: boolean): Promise<{ sessionIds: string[] }> {
    if (!(await setSessionArchived(sessionId, archive, this.backendKind))) {
      throw new Error("archive store unavailable");
    }
    let spellings = [sessionId];
    if (archive) {
      if (this.live.has(sessionId)) {
        // Announced before the close: the close ends this connection's view
        // of the session, and the client needs to learn why it ended.
        this.emitUpdate(sessionId, {
          sessionUpdate: "session_info_update",
          _meta: { zcode: { archived: true } },
        });
      }
      const outcome = await this.closeSessionInternal(sessionId, { force: true });
      if (!("error" in outcome)) spellings = outcome.aliases;
    } else {
      this.retired.delete(sessionId);
      // Unarchiving re-opens the conversation: the archive's close record
      // would otherwise make its next automatic attach read as closed.
      clearClosedSessionIds([sessionId], this.backendKind);
    }
    return { sessionIds: spellings };
  }

  listHistorySessions(query: SessionListQuery): Promise<BridgeHistoryPage> {
    return this.sessionList.listHistory(query, this.backendKind, this.live);
  }

  async exportTranscript(sessionId: string): Promise<HandoffTranscript | null> {
    return this.transcript.export(sessionId, {
      backendKind: this.backendKind,
      workspacePath: this.workspace,
    });
  }

  /** Keep upstream RPC errors intact while retaining the HTTP bridge's status and body. */
  private async callSessionMutation<T>(
    method: "session/set_title" | "session/delete",
    params: Wire,
    accept: (response: Wire) => T,
  ): Promise<SessionMutationOutcome<T>> {
    let result: UpstreamResult;
    try {
      const upstream = this.requireUpstream();
      result = await upstream.call(method, params);
      if (result.ok) this.requireMutationUpstream(upstream);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      return {
        ok: false,
        httpStatus: 502,
        httpMessage: message,
        rpcError: new RequestError(-32603, message),
      };
    }
    if (result.ok) return { ok: true, result: accept(wire(result.result)) };
    return {
      ok: false,
      httpStatus: 502,
      httpMessage: describeUpstreamError(result),
      rpcError: result.transportError
        ? new RequestError(-32603, result.error.message)
        : toRequestError(result.error),
    };
  }

  private async renameUpstreamSession(
    sessionId: string,
    title: string,
  ): Promise<SessionMutationOutcome<{ title: string }>> {
    if (!this.known.has(sessionId)) {
      return {
        ok: false,
        httpStatus: 404,
        httpMessage: "unknown session",
        rpcError: new RequestError(-32002, "unknown session", { sessionId }),
      };
    }
    return this.callSessionMutation("session/set_title", { sessionId, title }, (response) => {
      const upstreamTitle = response["title"];
      const acceptedTitle = typeof upstreamTitle === "string" ? upstreamTitle : title;
      this.rememberRenamedSession(sessionId, acceptedTitle);
      return { title: acceptedTitle };
    });
  }

  private rememberRenamedSession(sessionId: string, title: string): void {
    this.sessionList.invalidate();
    this.confirmSessionTitle(sessionId, title);
    this.transcript.noteTitle(sessionId, title);
  }

  private confirmSessionTitle(sessionId: string, title: string | null): void {
    const opening = this.sessionOpenings.get(sessionId);
    if (opening?.kind === "load") opening.titleConfirmed = true;
    if (title === null) this.sessionTitles.delete(sessionId);
    else this.sessionTitles.set(sessionId, title);
  }

  private async deleteUpstreamSession(sessionId: string): Promise<SessionMutationOutcome<Wire>> {
    if (this.live.has(sessionId)) {
      const message = "session is live — stop or close it first";
      return {
        ok: false,
        httpStatus: 409,
        httpMessage: message,
        rpcError: new RequestError(-32602, message),
      };
    }
    return this.callSessionMutation("session/delete", { sessionId }, (response) => {
      this.sessionList.invalidate();
      this.retired.add(sessionId);
      this.history?.forget(sessionId);
      this.tokenUsage.forget(sessionId);
      this.configOptions.delete(sessionId);
      this.availableCommands.delete(sessionId);
      this.commandSeenAt.delete(sessionId);
      return response;
    });
  }

  // ---------- the V2 face ----------

  /**
   * ACP V2 only (ADR-0040 §2): both product clients already require
   * `protocolVersion === 2`, and the relay needs nothing from V1. A method
   * the engine lacks is simply not registered, so it answers -32601.
   */
  buildApp(): v2.AgentApp {
    const handleFor = (ctx: { client: v2.AgentContext }): ClientHandle =>
      this.clients.ensureV2(ctx.client);
    const app = v2
      .agent({ name: AGENT_INFO.name })
      .onRequest("initialize", (ctx) => this.initialize(ctx.client, ctx.params))
      .onRequest("session/new", (ctx) => this.newSession(ctx.params, handleFor(ctx)))
      .onRequest("session/resume", (ctx) => this.resumeSession(ctx.params, handleFor(ctx)))
      .onRequest("session/list", (ctx) => this.listSessions(ctx.params))
      .onRequest("session/prompt", (ctx) => this.prompt(ctx.params))
      .onNotification("session/cancel", (ctx) => this.cancel(ctx.params.sessionId))
      .onRequest("session/close", (ctx) => this.closeV2(ctx.params.sessionId, handleFor(ctx)))
      .onRequest("session/set_config_option", (ctx) => this.setConfigOption(ctx.params))
      .onRequest("session/archive", (ctx) =>
        this.archiveFromClient(ctx.params.sessionId, handleFor(ctx), true),
      )
      .onRequest("session/unarchive", (ctx) =>
        this.archiveFromClient(ctx.params.sessionId, handleFor(ctx), false),
      )
      // Liveness, for the clients' wake probes: any answer proves the link.
      .onRequest(
        "_zcode/ping",
        z.object({}).passthrough(),
        async () => ({}),
      ) as unknown as v2.AgentApp;
    // The private queue surface: what V2 has no carrier for (as on the ZCode face).
    const queueParams = z.object({ sessionId: z.string().min(1) }).passthrough();
    for (const [method, run] of Object.entries(this.queueMethods())) {
      app.onRequest(method as `_${string}`, queueParams, async (ctx) => run(ctx.params as Wire));
    }
    // Older history: the tail attach ships a slice, and this pages the rest.
    // Registered on every engine — an engine whose store is not what serves
    // history answers -32601 from the handler (the engine's own capability
    // gate, not a method that silently vanishes).
    app.onRequest(
      "_zcode/session/load_earlier",
      z
        .object({
          sessionId: z.string().min(1),
          before: z.string().min(1),
          limit: z.number().optional(),
        })
        .passthrough(),
      async (ctx) => this.loadEarlier(ctx.params, handleFor(ctx)),
    );
    const caps = this.capabilities;
    if (caps?.session.fork) {
      app.onRequest("session/fork", (ctx) => this.fork(ctx.params, handleFor(ctx)));
    }
    if (caps?.session.title) {
      app.onRequest("session/set_title", async (ctx) => {
        const outcome = await this.renameUpstreamSession(ctx.params.sessionId, ctx.params.title);
        if (!outcome.ok) throw outcome.rpcError;
        return outcome.result;
      });
    }
    if (caps?.session.delete) {
      app.onRequest("session/delete", async (ctx) => {
        const outcome = await this.deleteUpstreamSession(ctx.params.sessionId);
        if (!outcome.ok) throw outcome.rpcError;
        return {};
      });
    }
    return app;
  }

  private initialize(client: v2.AgentContext, params: v2.InitializeRequest): v2.InitializeResponse {
    const handle = this.clients.ensureV2(client, true);
    handle.name = params.info.name;
    handle.capabilities = (params.capabilities ?? {}) as unknown as Record<string, unknown>;
    this.clients.nameConnection(handle, params.info.name);
    log(
      `initialize: client protocolVersion=${params.protocolVersion}, client=${params.info.name}, ` +
        `version=${params.info.version} [relay face: ${this.profile.kind}]`,
    );
    return {
      protocolVersion: 2,
      // The engine rides `info._meta.engine` (V2's spelling of agentInfo).
      info: {
        ...AGENT_INFO,
        _meta: { engine: { kind: this.profile.kind, label: this.profile.label } },
      },
      capabilities: this.v2AgentCapabilities(),
    };
  }

  /** What the V2 face serves, derived from the upstream's real capabilities. */
  private v2AgentCapabilities(): v2.AgentCapabilities {
    const caps = this.capabilities;
    const session: Record<string, unknown> = {};
    if (caps) {
      const prompt: Record<string, unknown> = {};
      if (caps.prompt.image) prompt.image = {};
      if (caps.prompt.embeddedContext) prompt.embeddedContext = {};
      if (Object.keys(prompt).length > 0) session.prompt = prompt;
      const mcp: Record<string, unknown> = {};
      if (caps.mcp.stdio) mcp.stdio = {};
      if (caps.mcp.http) mcp.http = {};
      if (caps.mcp.sse) mcp.sse = {};
      if (Object.keys(mcp).length > 0) session.mcp = mcp;
      if (caps.session.fork) session.fork = {};
      if (caps.session.delete) session.delete = {};
      if (caps.session.title) session.title = {};
    }
    // The archive bit is the bridge's own state (it closes the session and
    // hides it from the listings); no upstream operation stands behind it.
    session.archive = {};
    return {
      session,
      _meta: {
        zcode: {
          // The relay's own loopback /fs endpoint serves a session's files
          // under its root on every engine (hub-proxied) — the contract the
          // ZCode face declares, and what a product client gates its file
          // browsing on. Nothing of it is the engine's: a relay that did not
          // declare it hid the feature on engines that could serve it.
          fs: true,
        },
      },
    } as v2.AgentCapabilities;
  }

  private async newSession(
    params: v2.NewSessionRequest,
    handle: ClientHandle,
  ): Promise<v2.NewSessionResponse> {
    const result = await this.requireUpstream().call("session/new", {
      cwd: params.cwd,
      ...(params.additionalDirectories
        ? { additionalDirectories: params.additionalDirectories }
        : {}),
      mcpServers: toUpstreamMcpServers(params.mcpServers),
      ...(params.systemPrompt ? { systemPrompt: params.systemPrompt } : {}),
      ...(params.configOptions ? { configOptions: params.configOptions } : {}),
    });
    if (!result.ok) throw toRequestError(result.error);
    const response = wire(result.result);
    const sessionId = readString(response, "sessionId");
    if (!sessionId) throw new RequestError(-32603, "upstream session/new returned no sessionId");
    this.rememberConfigOptions(sessionId, response);
    // The answer minted the id: any command frame it already carries raced
    // the answer and wins over the answer's own list (`since` = none seen).
    this.rememberAnswerCommands(sessionId, response, undefined);
    this.track(sessionId, params.cwd);
    handle.attached.add(sessionId);
    handle.closed.delete(sessionId);
    const configOptions = response["configOptions"];
    return {
      sessionId,
      ...(Array.isArray(configOptions)
        ? { configOptions: configOptions.map(projectConfigOption) as never }
        : {}),
      availableCommands: this.availableCommands.get(sessionId) ?? [],
    };
  }

  /**
   * `session/resume`: `session/load` upstream when the client asks a replay
   * (or when the engine can only load), `session/resume` otherwise. The
   * replay's frames go to the requesting client alone — history is never
   * broadcast (the ZCode face's rule) — and end in a `replay_complete` the
   * relay supplies when the upstream sent none.
   */
  private async resumeSession(
    params: v2.ResumeSessionRequest,
    handle: ClientHandle,
  ): Promise<v2.ResumeSessionResponse> {
    const sessionId = params.sessionId;
    const caps = this.capabilities;
    const replayFrom = params.replayFrom;
    const wantsReplay = replayFrom !== null && replayFrom !== undefined;
    // The product clients' attach is `_zcode_tail` (their tail-replay
    // contract); `start` is a whole history. Anything else is a cursor this
    // face never minted. No `replayFrom` is their reconcile attach: it
    // replays nothing and answers the metadata their next attach compares.
    const tailLimit = readTailLimit(replayFrom);
    if (wantsReplay && tailLimit === null) {
      throw new RequestError(-32602, `unsupported replay cursor: ${String(replayFrom.type)}`);
    }
    const canLoad = caps?.loadSession === true;
    const canResume = caps?.session.resume === true;
    // The engine's own store: the ONLY source a tail slice can come from (an
    // upstream `session/load` replays its whole history and a v1 agent marks
    // no boundary to cut it at), and the source of the metadata a reconcile
    // attach answers. Serving from it also needs an upstream open that does
    // NOT replay (`session/resume`) — an engine that can only load would
    // replay everything, so its own replay is the source. It is read for an
    // attach that asks for history, and for a reconcile attach on an engine
    // that can serve one; no other attach pays for the decode.
    const stored =
      this.history && (wantsReplay || canResume) ? this.readHistory(sessionId) : undefined;
    const source: "store" | "upstream" | "none" = !wantsReplay
      ? "none"
      : stored !== undefined && canResume
        ? "store"
        : canLoad
          ? "upstream"
          : "none";
    if (wantsReplay && source === "none") {
      throw new RequestError(
        this.history ? -32602 : -32601,
        this.history
          ? "session history could not be read"
          : "this engine cannot replay session history",
        { sessionId },
      );
    }
    // The upstream call that opens the session: a replay needs a load, a plain
    // attach resumes — or loads, on an engine that can only load.
    const wanted: "session/load" | "session/resume" | null =
      source === "upstream"
        ? "session/load"
        : canResume
          ? "session/resume"
          : canLoad
            ? "session/load"
            : null;
    // One replay at a time: a second asks the upstream for its own once the
    // first window closed (two loads of one session interleave on its
    // stream). The wait sits BEFORE the claim, never between the check for
    // an open window and setting our own: two requests decided across an
    // await both found no window and both loaded.
    const openingDeadline = Date.now() + OPENING_WAIT_MS;
    while (this.sessionOpenings.has(sessionId)) {
      await this.waitForOpening(sessionId, openingDeadline);
    }
    const turnSent = this.queue.isSent(sessionId);
    // A session this bridge already holds needs no second upstream resume —
    // agents differ on whether resuming an active session is an error.
    const alreadyOpen = this.live.has(sessionId) && !this.retired.has(sessionId);
    const wasRetired = this.retired.has(sessionId);
    // Load intent (ADR-0006, the rule the ZCode face keeps): "auto" is a
    // CLIENT-AUTOMATIC replay — a reconnect ladder re-attaching its own tab
    // after it missed the close. A closed conversation replays its history as
    // asked but must not come back to life: nothing is re-armed, and the
    // answer says so (`_meta.zcode.sessionClosed`) so the client retires the
    // tab. Read in memory AND in the durable record — a serve relay exits
    // once idle, so a successor process holds the record alone.
    const closedForAuto =
      resumeIntent(params) === "auto" &&
      !alreadyOpen &&
      (wasRetired || isClosedSessionId(sessionId, this.backendKind));
    // A store slice replays from disk, so an already-open session needs no
    // upstream call for it; an upstream replay does.
    const needsCall = !alreadyOpen || (wantsReplay && source === "upstream");
    if ((needsCall || wantsReplay) && !wanted) {
      throw new RequestError(
        -32601,
        `engine "${this.profile.kind}" supports neither session/resume nor session/load`,
      );
    }

    // A load makes the upstream stream the session's history again, and those
    // frames cannot be told from a live turn's while one of this bridge's
    // prompts is streaming on the same session (a v1 agent marks no
    // boundary): the replay window would capture the turn and blind every
    // other holder. So no load runs over a streaming prompt — the session is
    // open here already; a client that asked for the history attaches to the
    // live view instead. A STORE slice has no such constraint: it is read, not
    // streamed by the agent.
    const replaySkipped = source === "upstream" && turnSent;
    const method =
      wanted === "session/load" && turnSent
        ? alreadyOpen || !canResume
          ? null
          : "session/resume"
        : wanted;
    // The slice this attach replays, decided before the open so a store that
    // cannot serve one fails the attach instead of opening it empty.
    let slice: StoredSlice | undefined;
    let replayMeta: RelayReplayMeta | undefined;
    if (source === "store") {
      const sliced =
        tailLimit === Number.POSITIVE_INFINITY
          ? sliceStoredTail(stored!, Number.POSITIVE_INFINITY)
          : sliceStoredTail(stored!, tailLimit ?? 0);
      slice = sliced;
      replayMeta = sliced.meta;
    } else if (!wantsReplay && canResume && stored) {
      // The reconcile attach compares this count with the one its tail attach
      // answered — the same fold, so an unchanged conversation reads equal and
      // the client keeps its painted view. Without it every re-entry read
      // "history moved" and replayed the tail wholesale. No frames leave: the
      // empty slice a limit of 0 builds carries the metadata alone.
      replayMeta = sliceStoredTail(stored, 0).meta;
    }

    // The connection's view follows its request: the replay's frames go out
    // DURING the upstream load, and a connection that closed the conversation
    // itself hears nothing more for it (V2 `session/close`) — so its view
    // reopens before the load, never after, or the history replays into that
    // filter. A resume refused or failed puts the view back as it was.
    const viewWasAttached = handle.attached.has(sessionId);
    const viewWasClosed = handle.closed.has(sessionId);
    handle.attached.add(sessionId);
    handle.closed.delete(sessionId);
    const restoreView = (): void => {
      if (!viewWasAttached) handle.attached.delete(sessionId);
      if (viewWasClosed) handle.closed.add(sessionId);
    };
    const notifySnapshot = (update: Wire): Promise<void> =>
      handle.notify("session/update", { sessionId, update }).catch(() => undefined);

    await notifySnapshot(loadingStateUpdate({ stage: "resume" }));

    let response: Wire = {};
    if (method && needsCall) {
      // A durably-closed conversation on a fresh bridge joins the retired set
      // now, so its own replay cannot mark it active (handleUpstreamNotification).
      if (closedForAuto) this.retired.add(sessionId);
      const opening = this.startOpening(sessionId, method, handle, wantsReplay);
      // The store's frames are deferred behind the open: they describe a
      // history the open has not confirmed yet, and a resume that fails must
      // deliver nothing.
      if (opening.kind === "resume" && slice) {
        opening.delivery = { target: handle, deferred: [] };
      }
      // A command frame remembered between here and the answer outranks the
      // answer's own `availableCommands` (also the replayed ones — the last
      // historical frame is the newest list a load's replay carries).
      const commandsSince = this.commandSeenAt.get(sessionId);
      let result: UpstreamResult | undefined;
      try {
        result = await this.requireUpstream().call(
          method,
          {
            sessionId,
            cwd: params.cwd,
            ...(params.additionalDirectories
              ? { additionalDirectories: params.additionalDirectories }
              : {}),
            mcpServers: toUpstreamMcpServers(params.mcpServers),
            ...(params.systemPrompt ? { systemPrompt: params.systemPrompt } : {}),
            ...(params.configOptions ? { configOptions: params.configOptions } : {}),
          },
          RESUME_TIMEOUT_MS,
        );
        if (result.ok && slice) {
          this.replayStoredHistory(sessionId, handle, slice.updates, turnSent);
        }
      } catch (thrown) {
        // A call that threw established nothing — for a session this bridge
        // already holds too: the connection must not count as a holder of a
        // conversation its request failed on (closeFromClient would read it
        // as one and keep the session alive with nobody on it).
        // The snapshot goes first: restoreView() re-closes a view this
        // connection had closed, and a closed view drops session/update — the
        // requester would be left in the loading state the open announced.
        await notifySnapshot(this.state.snapshot(sessionId));
        restoreView();
        throw thrown;
      } finally {
        this.finishOpening(sessionId, opening, result?.ok ?? false, closedForAuto);
      }
      if (result.ok) {
        response = wire(result.result);
        this.rememberConfigOptions(sessionId, response);
        this.rememberAnswerCommands(sessionId, response, commandsSince);
        if (source === "upstream" && opening.kind === "load" && opening.replayCounter) {
          const counts = opening.replayCounter.summary();
          replayMeta = {
            hasMore: false,
            replayedMessages: counts.totalMessages,
            replayedTurns: counts.totalTurns,
            totalMessages: counts.totalMessages,
            totalTurns: counts.totalTurns,
            lastMessageId: null,
          };
        }
      } else if (!(alreadyOpen && wantsReplay && this.replayFromStore(sessionId, handle, false))) {
        // A frame of the refused replay may have marked the session live: a
        // resume the engine refused changed nothing on this bridge.
        if (!alreadyOpen) {
          this.live.delete(sessionId);
          if (wasRetired || closedForAuto) this.retired.add(sessionId);
        }
        await notifySnapshot(this.state.snapshot(sessionId)); // before restoreView(), as above
        restoreView();
        throw toRequestError(result.error);
      }
    } else if (slice) {
      this.replayStoredHistory(sessionId, handle, slice.updates, turnSent);
    }

    if (closedForAuto) {
      // The conversation stays retired though — out of the listings and the
      // heartbeat, silent to whatever the upstream still sends. Nothing
      // marked it active (its own replay could not); the delete is the belt
      // to that brace.
      this.live.delete(sessionId);
      this.retired.add(sessionId);
    } else {
      this.track(sessionId, params.cwd);
      // An ask that fired while nobody was attached becomes answerable here.
      this.interactions.resendPending(handle, sessionId);
    }
    if (replaySkipped && !this.replayFromStore(sessionId, handle, true)) {
      // The history is not lost: it loads on the next replay, once no turn runs.
      this.emitNotice(
        sessionId,
        "info",
        "History not replayed",
        "A turn is running on this conversation. Its earlier history loads when it is reopened after the turn ends.",
        handle,
      );
    }
    // The V2 contract: a current snapshot after the replay and before the
    // response, even without one. V2 clients read turn progress from snapshots
    // alone — a client attaching mid-turn would otherwise see the chunks of a
    // turn it never learned was running, and no Cancel for it. The requester's
    // alone: every other holder saw the phase change live.
    await notifySnapshot(this.state.snapshot(sessionId));
    const configOptions = this.configOptionsOf(sessionId, response);
    // The replay metadata gives clients their reconcile count and — for an
    // engine that sends no snapshot of its own — whether a turn is running. A
    // store slice also carries a pagination cursor; an upstream replay already
    // sent the full history, so it reports no cursor and hasMore=false.
    const zcodeMeta = replayMeta
      ? {
          replayMeta: {
            ...replayMeta,
            turnActive: this.queue.isSent(sessionId),
          },
        }
      : undefined;
    return {
      ...(Array.isArray(configOptions)
        ? { configOptions: configOptions.map(projectConfigOption) as never }
        : {}),
      availableCommands: this.availableCommands.get(sessionId) ?? [],
      ...(closedForAuto
        ? { _meta: { zcode: { sessionClosed: true } } }
        : zcodeMeta
          ? { _meta: { zcode: zcodeMeta } }
          : {}),
    };
  }

  /**
   * `_zcode/session/load_earlier`: one page of history older than the cursor a
   * tail attach answered with. The frames go to the requesting connection
   * alone (history is never broadcast) and are marked `_meta.zcode.earlierPage`
   * so a live turn's updates arriving mid-flight can be told apart. An engine
   * without a history store answers -32601; a cursor the store no longer
   * supports (it shrank) answers `cursor expired` (-32602), so clients redo a
   * full tail attach.
   */
  private async loadEarlier(
    params: { sessionId: string; before: string; limit?: number },
    handle: ClientHandle,
  ): Promise<{ replayMeta: StoredReplayMeta & { turnActive: boolean } }> {
    const sessionId = params.sessionId;
    if (!this.known.has(sessionId) && !this.live.has(sessionId)) {
      throw new RequestError(-32002, `session not found: ${sessionId}`, { sessionId });
    }
    if (!this.history) {
      throw new RequestError(-32601, "this engine does not provide paged session history", {
        sessionId,
      });
    }
    const updates = this.readHistory(sessionId);
    if (!updates) {
      throw new RequestError(-32602, "session history could not be read", { sessionId });
    }
    const slice = sliceStoredBefore(updates, params.before, params.limit ?? 50);
    if (!slice) throw new RequestError(-32602, "cursor expired", { sessionId });
    const marked = slice.updates.map((update) => ({
      ...update,
      _meta: {
        ...((update["_meta"] as Record<string, unknown> | undefined) ?? {}),
        zcode: {
          ...(((update["_meta"] as Record<string, unknown> | undefined)?.["zcode"] as
            Record<string, unknown> | undefined) ?? {}),
          earlierPage: true,
        },
      },
    }));
    // The page is OLDER than what the view holds. The transcript cache is
    // newest-last and appends what it observes, so a paged frame would land
    // after the newest turns (and, past its cap, push them out) — a page is
    // never observed; the tail attach left the recent turns in it.
    for (const update of marked) this.push(handle, sessionId, update);
    return {
      replayMeta: { ...slice.meta, turnActive: this.queue.isSent(sessionId) },
    };
  }

  private startOpening(
    sessionId: string,
    method: "session/load" | "session/resume",
    target: AnyClientContext,
    forwardHistory: boolean,
  ): SessionOpening {
    const opening: SessionOpening =
      method === "session/load"
        ? {
            kind: "load",
            upstream: this.upstream,
            target,
            forwardHistory,
            upstreamComplete: false,
            ...(forwardHistory ? { replayCounter: new ReplayCounter() } : {}),
            deferred: [],
          }
        : { kind: "resume" };
    if (opening.kind === "load") this.transcript.replayStarted(sessionId);
    this.sessionOpenings.set(sessionId, opening);
    return opening;
  }

  /**
   * Release only our own opening. V1 uses the response as its history marker,
   * and a state-only V2 attach receives metadata but no replay marker.
   */
  private finishOpening(
    sessionId: string,
    opening: SessionOpening,
    success: boolean,
    closedForAuto: boolean,
  ): void {
    if (this.sessionOpenings.get(sessionId) !== opening) return;
    this.sessionOpenings.delete(sessionId);
    if (opening.kind === "resume") {
      if (!success) return;
      if (!closedForAuto && opening.commands) {
        this.rememberCommands(sessionId, opening.commands);
      }
      if (opening.delivery) {
        for (const update of opening.delivery.deferred) {
          this.transcript.observe(sessionId, update);
          this.push(opening.delivery.target, sessionId, update);
        }
      }
      return;
    }
    this.transcript.replayEnded(sessionId);
    if (!success) return;
    if (
      opening.replayedTitle !== undefined &&
      !opening.titleConfirmed &&
      opening.upstream === this.upstream &&
      !opening.upstream?.isDead
    ) {
      this.sessionList.invalidate();
      this.confirmSessionTitle(sessionId, opening.replayedTitle.title);
    }
    if (!opening.forwardHistory) {
      if (opening.sessionInfo) this.push(opening.target, sessionId, opening.sessionInfo);
      for (const update of opening.deferred) this.push(opening.target, sessionId, update);
    } else if (!opening.upstreamComplete && faceOf(opening.target) === "v2") {
      this.push(opening.target, sessionId, { sessionUpdate: "replay_complete" });
    }
  }

  /**
   * The history the upstream cannot replay, read from the engine's own store
   * (`history`): the frames go to the requesting client alone, in conversation
   * order and ahead of every live frame of the running turn — the read is
   * synchronous, so none can land between them — and V2 gets the
   * `replay_complete` a replay ends with. False when the engine has no store
   * to read or it could not be read: the caller's notice stands.
   *
   * The store's record replaces the cached transcript as an upstream replay
   * does — save for what only this bridge knows while `turnStreaming`: the
   * reply the turn is still generating, which the store holds none of yet. A
   * tail slice leaves the tail alone in the cache (the recent turns a handoff
   * needs); the pages `loadEarlier` sends are never observed.
   */
  private replayFromStore(
    sessionId: string,
    target: AnyClientContext,
    turnStreaming: boolean,
  ): boolean {
    const updates = this.readHistory(sessionId);
    if (!updates) return false;
    this.replayStoredHistory(sessionId, target, updates, turnStreaming);
    return true;
  }

  private readHistory(sessionId: string): Wire[] | undefined {
    const history = this.history;
    if (!history) return undefined;
    let read: HistoryRead;
    try {
      read = history.read(sessionId);
    } catch (error) {
      warn(
        `relay: history of ${sessionId.slice(0, 8)} could not be read: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
      return undefined;
    }
    return read.ok ? read.updates : undefined;
  }

  private replayStoredHistory(
    sessionId: string,
    target: AnyClientContext,
    updates: Wire[],
    turnStreaming: boolean,
  ): void {
    // The slice replaces the cached transcript, as an upstream replay does.
    this.transcript.replayStarted(sessionId, turnStreaming);
    for (const update of updates) {
      this.transcript.observe(sessionId, update);
      this.push(target, sessionId, update);
    }
    this.transcript.replayEnded(sessionId);
    if (faceOf(target) === "v2") {
      this.push(target, sessionId, { sessionUpdate: "replay_complete" });
    }
  }

  private async listSessions(params: v2.ListSessionsRequest): Promise<v2.ListSessionsResponse> {
    // The bridge serves one workspace: a client-supplied cwd never widens the
    // listing to other projects (the ZCode serve rule, ADR-0014).
    void params.cwd;
    const { sessions, nextCursor } = await this.sessionList.listAcp(
      params.cursor,
      params.archived,
      this.backendKind,
      this.retired,
    );
    return { sessions: sessions as never, ...(nextCursor ? { nextCursor } : {}) };
  }

  /** A prompt the bridge can take: non-empty, on a session it holds and has not closed. */
  private admitPrompt(sessionId: string, prompt: unknown[]): void {
    if (!Array.isArray(prompt) || prompt.length === 0) {
      throw new RequestError(-32602, "prompt must not be empty");
    }
    if (!this.known.has(sessionId) || this.retired.has(sessionId)) {
      throw new RequestError(-32002, `session not found: ${sessionId}`, { sessionId });
    }
  }

  /**
   * `session/prompt`: answered at insertion (the V2 contract) — the prompt
   * runs when the Bridge Queue reaches it, and its progress arrives as
   * `state_update` snapshots.
   */
  private async prompt(params: v2.PromptRequest): Promise<v2.PromptResponse> {
    const sessionId = params.sessionId;
    this.admitPrompt(sessionId, params.prompt);
    noteUserActivity(this);
    const key =
      typeof params.idempotencyKey === "string" && params.idempotencyKey
        ? JSON.stringify([
            this.backendKind,
            path.resolve(this.workspace),
            sessionId,
            params.idempotencyKey,
          ])
        : undefined;
    if (!key) return this.insertPrompt(sessionId, params.prompt);

    const pending = this.promptKeys.get(key);
    if (pending) {
      const response = await pending.promise;
      if (!response) throw cancelledPromptError(pending.cancellationReason);
      return response;
    }

    const idempotencyKey = params.idempotencyKey as string;
    const scope = JSON.stringify([this.backendKind, path.resolve(this.workspace), sessionId]);
    const flight: PromptKeyFlight = {
      sessionId,
      settled: false,
      inserted: false,
      cancelled: false,
      cancellationReason: "cancelledBeforeInsertion",
    };
    this.promptKeys.set(key, flight);
    flight.promise = getOrCreateRelayPromptResponse(scope, idempotencyKey, () => {
      if (flight.cancelled) return undefined;
      flight.inserted = true;
      return this.insertPrompt(sessionId, params.prompt);
    });
    try {
      const response = await flight.promise;
      flight.settled = true;
      if (!response) throw cancelledPromptError(flight.cancellationReason);
      while (this.promptKeys.size > MAX_PROMPT_KEYS) {
        const oldestSettled = [...this.promptKeys].find(([, value]) => value.settled)?.[0];
        if (oldestSettled === undefined) break;
        this.promptKeys.delete(oldestSettled);
      }
      return response;
    } catch (error) {
      if (this.promptKeys.get(key) === flight) this.promptKeys.delete(key);
      if (flight.cancelled) throw cancelledPromptError(flight.cancellationReason);
      throw error;
    }
  }

  private cancelPendingPromptFlights(sessionId: string | undefined, reason: string): void {
    for (const flight of this.promptKeys.values()) {
      if (sessionId !== undefined && flight.sessionId !== sessionId) continue;
      if (flight.inserted || flight.settled) continue;
      flight.cancelled = true;
      flight.cancellationReason = reason;
    }
  }

  private insertPrompt(sessionId: string, prompt: unknown[]): v2.PromptResponse {
    this.markActive(sessionId);
    const accepted = this.queue.submit(sessionId, prompt);
    return {
      messageId: accepted.messageId,
      _meta: {
        zcode: {
          delivery: accepted.delivery,
          ...(accepted.position ? { position: accepted.position } : {}),
          ...(accepted.delivery === "queued" ? { queueItemId: accepted.messageId } : {}),
        },
      },
    };
  }

  /** `session/cancel`: drop what never ran, stop what runs, unblock its asks. */
  private cancel(sessionId: string): void {
    noteUserActivity(this);
    if (!this.known.has(sessionId)) return;
    this.cancelPendingPromptFlights(sessionId, "cancelledBeforeInsertion");
    // Only a prompt that left for the agent can be stopped there; one caught
    // earlier is flagged and never sent. The relay's own compaction is not
    // stopped at all: a cancelled summary is worth nothing and the next turn
    // would only start it over — a stop inside the window is ignored, as on
    // the ZCode face.
    const outcome = this.queue.cancel(sessionId);
    this.interactions.cancelSession(sessionId);
    if (outcome.cleared > 0) {
      // Never a silent loss: the client was told these were queued.
      this.emitNotice(
        sessionId,
        "warning",
        "Queued prompts discarded",
        `${outcome.cleared} queued prompt(s) were dropped by the cancel.`,
      );
    }
    if (outcome.running && !this.queue.isSystemRunning(sessionId)) {
      this.upstream?.notify("session/cancel", { sessionId });
    }
  }

  /**
   * The relay's own queue of a session as the product clients read it — the
   * shape of the ZCode face's (`queueViewOf`), for the queue this relay keeps
   * instead: what waits behind the running turn, whether a finished turn
   * starts the next prompt, and what a client may do about it. Only waiting
   * prompts are items; the running one is the turn itself.
   */
  private queueView(sessionId: string): Wire {
    const running = this.queue.isRunning(sessionId);
    const autoDrain = this.queue.autoDrain(sessionId);
    // The relay's own prompt is no item a client can act on.
    const items = this.queue
      .pending(sessionId)
      .filter((job) => !job.system)
      .map((job, index) => {
        const blocks = Array.isArray(job.prompt) ? job.prompt : [];
        const attachments = blocks.filter(
          (block) => !block || typeof block !== "object" || (block as Wire)["type"] !== "text",
        );
        return {
          queueItemId: job.messageId,
          kind: "sendText",
          text: promptText(job.prompt),
          ...(attachments.length > 0 ? { attachments } : {}),
          dispatch: { state: "queued" },
          order: { admissionSeq: job.admissionSeq, queuePosition: index + 1 },
          admittedAt: job.admittedAt,
        };
      });
    return {
      queue: {
        items,
        autoDrain,
        ...(autoDrain ? {} : { pauseReason: "manual" }),
      },
      inputRouting: { mode: running ? "enqueue" : "startNow" },
      availability: {
        // A waiting prompt is rewritten in place nowhere but in the engine's own queue.
        queueEdit: { allowed: false, reasonCode: "queue.actionUnsupported" },
        // A running turn is the agent's to finish: nothing can go before its end.
        sendQueuedNow: running
          ? { allowed: false, reasonCode: "guard.queuePromotionBusy" }
          : { allowed: true },
        // A prompt sent during a turn joins the queue; the engine takes no steer.
        setFollowupMode: { allowed: false, reasonCode: "queue.actionUnsupported" },
      },
      followupMode: "queue",
    };
  }

  /** The queue moved: every V2 holder gets the whole view, as it stands now. */
  private queueChanged(sessionId: string): void {
    // A conversation being closed tells nobody anything.
    if (this.retired.has(sessionId)) return;
    const view = this.queueView(sessionId);
    for (const cx of this.clients.holdersOf([sessionId])) {
      if (faceOf(cx) !== "v2") continue;
      this.queueSend(
        notifyClient(cx, "_zcode/queue_changed", { sessionId, ...view }).catch(() => undefined),
      );
    }
  }

  /**
   * `_zcode/queue/*`, the V2 face's private queue surface: the relay's own
   * queue, read and edited. An answer carries the ack and the view as it
   * stands; a rejection the reason the clients name — an item another client
   * removed first (`queue.itemMissing`), a send the running turn blocks
   * (`guard.queuePromotionBusy`), an operation this queue does not have.
   */
  private queueMethods(): Record<string, (p: Wire) => unknown> {
    const sid = (p: Wire): string => String(p["sessionId"] ?? "");
    const itemId = (p: Wire): string => String(p["queueItemId"] ?? "");
    const answer = (sessionId: string, status: "accepted" | "noop"): Wire => ({
      ack: { status },
      view: this.queueView(sessionId),
    });
    const refuse = (reasonCode: string, message: string): never => {
      throw new RequestError(-32603, message, { type: "zcode_command_rejected", reasonCode });
    };
    const unsupported = (operation: string) => (): never =>
      refuse("queue.actionUnsupported", `this engine's queue cannot ${operation}`);
    return {
      "_zcode/queue/get": (p) => ({ view: this.queueView(sid(p)) }),
      // One already gone is the state the command asked for.
      "_zcode/queue/delete": (p) => {
        const sessionId = sid(p);
        return answer(sessionId, this.queue.remove(sessionId, itemId(p)) ? "accepted" : "noop");
      },
      "_zcode/queue/reorder": (p) => {
        const sessionId = sid(p);
        const before = p["beforeQueueItemId"];
        if (!this.queue.move(sessionId, itemId(p), typeof before === "string" ? before : null)) {
          refuse("queue.itemMissing", "the queued prompt is not there");
        }
        return answer(sessionId, "accepted");
      },
      "_zcode/queue/sendNow": (p) => {
        const sessionId = sid(p);
        const outcome: ItemOutcome = this.queue.sendNow(sessionId, itemId(p));
        if (outcome === "busy") {
          refuse("guard.queuePromotionBusy", "a prompt is running: this one goes after it");
        }
        if (outcome === "missing") refuse("queue.itemMissing", "the queued prompt is not there");
        return answer(sessionId, "accepted");
      },
      "_zcode/queue/setAutoDrain": (p) => {
        const sessionId = sid(p);
        const autoDrain = p["autoDrain"] !== false;
        const unchanged = this.queue.autoDrain(sessionId) === autoDrain;
        this.queue.setAutoDrain(sessionId, autoDrain);
        return answer(sessionId, unchanged ? "noop" : "accepted");
      },
      "_zcode/queue/edit": unsupported("rewrite a waiting prompt in place"),
      "_zcode/queue/lockEdit": unsupported("freeze a waiting prompt for editing"),
      "_zcode/queue/releaseEdit": unsupported("hold an edit lock to release"),
      "_zcode/queue/setMode": unsupported("guide a prompt into the running turn"),
      "_zcode/queue/applyConfig": unsupported("give a waiting prompt its own model"),
    };
  }

  /**
   * `session/close`: this connection's view of the session ends. The work
   * stops only when no other connection still holds the conversation.
   * Closing an unknown session succeeds. Resolves false when the session was
   * not retired (someone else still holds it, or it is unknown).
   */
  private async closeFromClient(sessionId: string, requester: AnyClientContext): Promise<boolean> {
    if (faceOf(requester) === "v2") {
      const handle = requester as ClientHandle;
      handle.attached.delete(sessionId);
      handle.closed.add(sessionId);
    } else {
      this.clients.detach(requester, sessionId);
      this.setViewClosed(requester, sessionId, true);
    }
    const others = this.clients.holdersOf([sessionId]).filter((cx) => cx !== requester);
    if (others.length > 0) {
      log(
        `session/close [relay]: ${sessionId.slice(0, 8)} still held by ${others.length} connection(s)`,
      );
      return false;
    }
    const outcome = await this.closeSessionInternal(sessionId, { force: true });
    return !("error" in outcome);
  }

  private async closeV1(
    sessionId: string,
    client: acp.AgentContext,
  ): Promise<acp.CloseSessionResponse> {
    const retired = await this.closeFromClient(sessionId, client);
    return retired ? { _meta: { zcode: { retired: true } } } : {};
  }

  private async closeV2(sessionId: string, handle: ClientHandle): Promise<v2.CloseSessionResponse> {
    const retired = await this.closeFromClient(sessionId, handle);
    return retired ? { _meta: { zcode: { retired: true } } } : {};
  }

  private async archiveFromClient(
    sessionId: string,
    handle: ClientHandle,
    archive: boolean,
  ): Promise<v2.ArchiveSessionResponse> {
    if (!this.known.has(sessionId)) {
      throw new RequestError(-32002, `session not found: ${sessionId}`, { sessionId });
    }
    await this.archiveSession(sessionId, archive);
    if (archive) {
      handle.attached.delete(sessionId);
      handle.closed.add(sessionId);
    } else {
      handle.closed.delete(sessionId);
      this.emitUpdate(sessionId, {
        sessionUpdate: "session_info_update",
        _meta: { zcode: { archived: false } },
      });
    }
    log(`session/${archive ? "archive" : "unarchive"} [relay]: ${sessionId.slice(0, 8)}`);
    return {};
  }

  private async setConfigOption(
    params: v2.SetSessionConfigOptionRequest,
  ): Promise<v2.SetSessionConfigOptionResponse> {
    // V2 and ACP v1 tag the value the same way; only the placement differs —
    // v1 has no `value` wrapper. An id is the bare `value` string, a boolean
    // keeps `type` beside it. Nested, `agy acp` refuses an id ("cannot
    // unmarshal object into Go struct field .value of type string", live
    // 2026-12-04).
    const { sessionId: _sessionId, configId: _configId, _meta: _meta, ...option } = params;
    const result = await this.requireUpstream().call("session/set_config_option", {
      sessionId: params.sessionId,
      configId: params.configId,
      ...(params.type === "id" ? { value: params.value } : option),
    });
    if (!result.ok) throw toRequestError(result.error);
    const answered = wire(result.result);
    this.rememberConfigOptions(params.sessionId, answered);
    const configOptions = this.configOptionsOf(params.sessionId, answered);
    return {
      configOptions: (Array.isArray(configOptions) ? configOptions : []).map(
        projectConfigOption,
      ) as never,
    };
  }

  private async fork(
    params: v2.ForkSessionRequest,
    handle: ClientHandle,
  ): Promise<v2.ForkSessionResponse> {
    const source = params.sessionId;
    // Without a cursor ACP v1's fork takes the target `cwd` and nothing of
    // v2's position: the engine forges from where the conversation stands. A
    // `cursorId` is v1 unstable's own field too and rides along — the client
    // sends one only of the cursors the upstream announced, and the upstream
    // refuses any other (-32602).
    const cursorId = typeof params.cursorId === "string" ? params.cursorId : undefined;
    const result = await this.requireUpstream().call("session/fork", {
      sessionId: source,
      ...(params.cwd ? { cwd: params.cwd } : {}),
      mcpServers: toUpstreamMcpServers(params.mcpServers),
      ...(cursorId ? { cursorId } : {}),
    });
    if (!result.ok) throw toRequestError(result.error);
    const response = wire(result.result);
    const forkedId = readString(response, "sessionId");
    if (!forkedId) throw new RequestError(-32603, "upstream session/fork returned no sessionId");
    this.rememberConfigOptions(forkedId, response);
    // The answer minted the id: any command frame it already carries raced
    // the answer and wins over the answer's own list (`since` = none seen).
    this.rememberAnswerCommands(forkedId, response, undefined);
    this.track(forkedId, params.cwd ?? this.sessionCwds.get(source) ?? this.workspace);
    handle.attached.add(forkedId);
    handle.closed.delete(forkedId);
    const configOptions = response["configOptions"];
    return {
      sessionId: forkedId,
      ...(Array.isArray(configOptions)
        ? { configOptions: configOptions.map(projectConfigOption) as never }
        : {}),
      availableCommands: this.availableCommands.get(forkedId) ?? [],
    };
  }

  // ---------- the V1 face ----------

  /**
   * ACP v1 for ACP hosts — editors that speak v1 only. The same relay: the
   * upstream is a v1 agent already, so most methods pass through verbatim;
   * what differs is the contract. A prompt is answered when its turn ends, no
   * V2-only update kind is sent, and an operation the engine lacks is not
   * registered (it answers -32601).
   */
  buildV1App(): acp.AgentApp {
    // Both spellings of `mcpServers` a v1 client sends reach the handler
    // (config/client-mcp-servers.ts); the upstream is a v1 agent too, so the
    // list is forwarded as it came.
    const newParams = v1SessionParams({ cwd: z.string() });
    const openParams = v1SessionParams({ sessionId: z.string(), cwd: z.string() });
    const app = acp
      .agent({ name: AGENT_INFO.name })
      .onRequest("initialize", (ctx) => this.initializeV1(ctx.params, ctx.client))
      .onRequest("session/new", newParams, (ctx) =>
        this.newSessionV1(ctx.params as acp.NewSessionRequest, ctx.client),
      )
      .onRequest("session/prompt", (ctx) => this.promptV1(ctx.params, ctx.client, ctx.signal))
      .onNotification("session/cancel", (ctx) => this.cancel(ctx.params.sessionId))
      .onRequest("session/close", (ctx) => this.closeV1(ctx.params.sessionId, ctx.client))
      .onRequest("session/set_mode", async (ctx) => {
        const result = await this.requireUpstream().call("session/set_mode", ctx.params);
        if (!result.ok) throw toRequestError(result.error);
        return {};
      })
      .onRequest("session/set_config_option", async (ctx) => {
        const result = await this.requireUpstream().call("session/set_config_option", ctx.params);
        if (!result.ok) throw toRequestError(result.error);
        this.rememberConfigOptions(ctx.params.sessionId, wire(result.result));
        return result.result as acp.SetSessionConfigOptionResponse;
      });
    const caps = this.capabilities;
    if (caps?.session.list) {
      app.onRequest("session/list", async (ctx) => this.listSessionsV1(ctx.params));
    }
    // The close is the relay's own (it retires here and tells the upstream
    // when the upstream can), so it is served whatever the engine declares.
    if (caps?.loadSession) {
      app.onRequest("session/load", openParams, (ctx) =>
        this.openSessionV1("session/load", ctx.params as acp.LoadSessionRequest, ctx.client),
      );
    }
    if (caps?.session.resume) {
      app.onRequest("session/resume", openParams, (ctx) =>
        this.openSessionV1("session/resume", ctx.params as acp.ResumeSessionRequest, ctx.client),
      );
    }
    if (caps?.session.fork) {
      app.onRequest("session/fork", openParams, (ctx) =>
        this.forkV1(ctx.params as acp.ForkSessionRequest, ctx.client),
      );
    }
    if (caps?.session.title) {
      app.onRequest("session/set_title", async (ctx) => {
        const outcome = await this.renameUpstreamSession(ctx.params.sessionId, ctx.params.title);
        if (!outcome.ok) throw outcome.rpcError;
        return outcome.result as acp.SetSessionTitleResponse;
      });
    }
    if (caps?.session.delete) {
      app.onRequest("session/delete", async (ctx) => {
        const outcome = await this.deleteUpstreamSession(ctx.params.sessionId);
        if (!outcome.ok) throw outcome.rpcError;
        return {};
      });
    }
    if (this.upstreamAuthMethods().length > 0) {
      // The agent's own sign-in, passed through: the bridge reads no credential.
      app.onRequest("authenticate", async (ctx) => {
        const result = await this.requireUpstream().call("authenticate", ctx.params);
        if (!result.ok) throw toRequestError(result.error);
        return {};
      });
    }
    return app;
  }

  /** The sign-in methods the upstream offered, as it offered them. */
  private upstreamAuthMethods(): unknown[] {
    const methods = this.upstreamHello["authMethods"];
    return Array.isArray(methods) ? methods : [];
  }

  private initializeV1(
    params: acp.InitializeRequest,
    client: acp.AgentContext,
  ): acp.InitializeResponse {
    this.clients.nameConnection(client, params.clientInfo?.name ?? "");
    this.clients.recordSessionCapabilities(client, params.clientCapabilities?.session ?? undefined);
    // Read per connection when an upstream's form is forwarded (RelayInteractions).
    this.clients.recordFormCapability(
      client,
      (params.clientCapabilities?.elicitation as { form?: unknown } | null | undefined)?.form !=
        null,
    );
    const root = clientConnectionRoot(client);
    if (params.clientInfo?.name === HOST_CLIENT_NAME && typeof root === "object" && root) {
      this.hostRoots.add(root);
    }
    log(
      `initialize: client protocolVersion=${params.protocolVersion}, ` +
        `client=${params.clientInfo?.name ?? "unknown"}, ` +
        `version=${params.clientInfo?.version ?? "?"} [relay face: ${this.profile.kind}]`,
    );
    const authMethods = this.upstreamAuthMethods();
    return {
      protocolVersion: 1,
      agentCapabilities: this.v1AgentCapabilities(),
      ...(authMethods.length > 0 ? { authMethods: authMethods as acp.AuthMethod[] } : {}),
      agentInfo: {
        ...AGENT_INFO,
        _meta: { engine: { kind: this.profile.kind, label: this.profile.label } },
      },
    };
  }

  /**
   * What the V1 face advertises: the upstream's declaration with every
   * operation the relay serves itself rewritten to what its routes really
   * do — an operation is offered exactly when it can be called here, so a
   * malformed upstream value cannot offer a route that is missing.
   */
  private v1AgentCapabilities(): acp.AgentCapabilities {
    const declared = wire(this.upstreamHello["agentCapabilities"]);
    const upstreamSession = wire(declared["sessionCapabilities"]);
    const caps = this.capabilities;
    const session: Wire = {};
    for (const key of ["additionalDirectories", "systemPrompt"] as const) {
      if (upstreamSession[key] !== undefined) session[key] = upstreamSession[key];
    }
    if (caps?.session.list) session.list = {};
    if (caps?.session.resume) session.resume = {};
    if (caps?.session.fork) session.fork = {};
    if (caps?.session.delete) session.delete = {};
    if (caps?.session.title) session.title = {};
    session.close = {};
    const { sessionCapabilities: _session, ...rest } = declared;
    return {
      ...rest,
      ...(caps?.loadSession ? { loadSession: true } : {}),
      sessionCapabilities: session,
    } as unknown as acp.AgentCapabilities;
  }

  private async newSessionV1(
    params: acp.NewSessionRequest,
    client: acp.AgentContext,
  ): Promise<acp.NewSessionResponse> {
    const result = await this.requireUpstream().call(
      "session/new",
      sessionCall(params as unknown as Wire, false),
    );
    if (!result.ok) throw toRequestError(result.error);
    const sessionId = readString(wire(result.result), "sessionId");
    if (!sessionId) throw new RequestError(-32603, "upstream session/new returned no sessionId");
    this.rememberConfigOptions(sessionId, wire(result.result));
    this.track(sessionId, params.cwd);
    this.clients.attach(client, sessionId);
    this.setViewClosed(client, sessionId, false);
    return result.result as acp.NewSessionResponse;
  }

  /**
   * `session/load` (a replay) and `session/resume` (a plain attach), both
   * verbatim upstream. A replay's frames go to the requesting connection
   * alone — history is never broadcast (the ZCode face's rule) — until the
   * upstream ends it; v1 has no replay marker for the relay to add.
   */
  private async openSessionV1(
    method: "session/load" | "session/resume",
    params: acp.LoadSessionRequest | acp.ResumeSessionRequest,
    client: acp.AgentContext,
  ): Promise<acp.LoadSessionResponse> {
    const sessionId = params.sessionId;
    const wantsReplay = method === "session/load";
    // One replay at a time on a session (resumeSession's rule): a second asks
    // the upstream for its own once the first window has closed. The wait
    // sits before the claim — two requests deciding across an await would
    // both find no window and both load.
    const openingDeadline = Date.now() + OPENING_WAIT_MS;
    while (this.sessionOpenings.has(sessionId)) {
      await this.waitForOpening(sessionId, openingDeadline);
    }
    // The V2 rule: no load over a streaming prompt — its history could not be
    // told from the turn's frames. The session is open here already; the
    // client attaches to the live view and is told why there is no history.
    const replaySkipped = wantsReplay && this.queue.isSent(sessionId);
    const alreadyOpen = this.live.has(sessionId) && !this.retired.has(sessionId);
    // A session this bridge already holds needs no second upstream resume:
    // agents differ on whether resuming an active session is an error.
    const call = replaySkipped || (!wantsReplay && alreadyOpen) ? null : method;
    const wasRetired = this.retired.has(sessionId);
    // Load intent (ADR-0006): an AUTOMATIC attach of a closed conversation
    // replays as asked but must not bring the conversation back to life.
    const closedForAuto =
      resumeIntent(params) === "auto" &&
      !alreadyOpen &&
      (wasRetired || isClosedSessionId(sessionId, this.backendKind));
    if (call && closedForAuto) this.retired.add(sessionId);
    const opening = call ? this.startOpening(sessionId, call, client, wantsReplay) : undefined;
    let result: UpstreamResult | undefined;
    try {
      if (call) {
        result = await this.requireUpstream().call(
          call,
          sessionCall(params as unknown as Wire, true),
          RESUME_TIMEOUT_MS,
        );
      }
    } finally {
      if (opening) this.finishOpening(sessionId, opening, result?.ok ?? false, closedForAuto);
    }
    let response: Wire = {};
    if (result && !result.ok) {
      if (alreadyOpen && wantsReplay) {
        // A replay the agent will not reload on a session it holds open: the
        // client still gets a working view — with the history from the
        // engine's own store when it has one, without any otherwise.
        if (!this.replayFromStore(sessionId, client, false)) {
          warn(
            `relay: replay of open session ${sessionId.slice(0, 8)} refused upstream — attaching without it`,
          );
        }
      } else {
        // A frame of the refused load may have marked the session live: the
        // agent refused, so this bridge holds nothing new.
        if (!alreadyOpen) {
          this.live.delete(sessionId);
          if (wasRetired || closedForAuto) this.retired.add(sessionId);
        }
        throw toRequestError(result.error);
      }
    } else if (result) {
      response = wire(result.result);
      this.rememberConfigOptions(sessionId, response);
    }
    if (closedForAuto) {
      // The conversation stays retired: out of the listings, silent to what
      // the upstream still sends for it. The delete is the belt to the brace.
      this.live.delete(sessionId);
      this.retired.add(sessionId);
    } else {
      this.track(sessionId, params.cwd);
      this.clients.attach(client, sessionId);
      this.setViewClosed(client, sessionId, false);
      // An ask that fired while nobody was attached becomes answerable here.
      this.interactions.resendPending(client, sessionId);
    }
    if (replaySkipped && !this.replayFromStore(sessionId, client, true)) {
      // The history is not lost: it loads once no turn runs.
      this.emitNotice(
        sessionId,
        "info",
        "History not replayed",
        "A turn is running on this conversation. Its earlier history loads when it is reopened after the turn ends.",
        client,
      );
    }
    // A plain attach of a session this bridge holds asked the upstream for nothing.
    const remembered =
      response["configOptions"] === undefined ? this.configOptions.get(sessionId) : undefined;
    return {
      ...response,
      ...(remembered ? { configOptions: remembered } : {}),
      ...(closedForAuto ? { _meta: { zcode: { sessionClosed: true } } } : {}),
    } as acp.LoadSessionResponse;
  }

  private async forkV1(
    params: acp.ForkSessionRequest,
    client: acp.AgentContext,
  ): Promise<acp.ForkSessionResponse> {
    // Everything but the client's `_meta`: v1's fork is the upstream's own.
    const { _meta: _meta, ...request } = params;
    const result = await this.requireUpstream().call("session/fork", request);
    if (!result.ok) throw toRequestError(result.error);
    const response = wire(result.result);
    const forkedId = readString(response, "sessionId");
    if (!forkedId) throw new RequestError(-32603, "upstream session/fork returned no sessionId");
    this.rememberConfigOptions(forkedId, response);
    this.track(forkedId, params.cwd ?? this.sessionCwds.get(params.sessionId) ?? this.workspace);
    this.clients.attach(client, forkedId);
    this.setViewClosed(client, forkedId, false);
    return result.result as acp.ForkSessionResponse;
  }

  private async listSessionsV1(params: acp.ListSessionsRequest): Promise<acp.ListSessionsResponse> {
    // One workspace per bridge: a client-supplied cwd widens nothing.
    void params.cwd;
    const { sessions, nextCursor } = await this.sessionList.listAcp(
      params.cursor,
      params.archived,
      this.backendKind,
      this.retired,
    );
    return { sessions: sessions as never, ...(nextCursor ? { nextCursor } : {}) };
  }

  /**
   * `session/prompt` on v1: the same Bridge Queue, answered when the turn
   * ends — with the upstream's own answer, once every update of the turn is
   * on the wire ahead of it.
   */
  private async promptV1(
    params: acp.PromptRequest,
    client: acp.AgentContext,
    signal: AbortSignal,
  ): Promise<acp.PromptResponse> {
    const sessionId = params.sessionId;
    this.admitPrompt(sessionId, params.prompt);
    noteUserActivity(this);
    this.markActive(sessionId);
    const accepted = this.queue.submit(sessionId, params.prompt, clientConnectionRoot(client));
    // A host may cancel its own request (`$/cancel_request`) instead of
    // sending `session/cancel`: for the turn it means the same.
    const onCancel = (): void => this.cancel(sessionId);
    signal.addEventListener("abort", onCancel);
    try {
      const outcome = await accepted.completion;
      await this.flushSends();
      if (!outcome.ok) throw toRequestError(outcome.error);
      return outcome.result as acp.PromptResponse;
    } finally {
      signal.removeEventListener("abort", onCancel);
    }
  }

  /**
   * Connections other than the process that hosts this relay
   * (`HOST_CLIENT_NAME`). A hosted relay is started for the host alone and
   * exits once no guest is left and nothing runs (src/relay/run.ts).
   */
  hasGuestClients(): boolean {
    return this.clients.snapshot().some((cx) => {
      const root = clientConnectionRoot(cx);
      return !(typeof root === "object" && root !== null && this.hostRoots.has(root));
    });
  }
}
