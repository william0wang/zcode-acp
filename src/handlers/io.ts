/**
 * ACP client I/O helpers — thin wrappers over the AgentContext (cx) that the
 * ACP SDK passes to each handler.
 *
 * The SDK exposes `cx.notify(method, params)` and `cx.request(method, params)`;
 * these helpers name the common notifications/requests we send and centralise
 * the JSON shape so handlers stay readable.
 */

import { randomUUID } from "node:crypto";

import type * as acp from "@agentclientprotocol/sdk/unstable";
import { RequestError } from "@agentclientprotocol/sdk/unstable";

import type { ClientLike, ClientRegistry } from "../remote/broadcast.js";
import type { ZcodeAcpServer } from "../server.js";
import { turnRate } from "../turn-rate.js";
import { log, warn } from "../utils.js";
import { userMessageCursor, userRewindCursor } from "../v2/ops.js";
import { forgetPendingRewind } from "../v2/pending-rewind.js";
import { emitV2, emitV2State, type V2Usage } from "../v2/state.js";

/**
 * Send a `session/update` notification to the client, serialized through the
 * per-session replay guard (see `enqueueSessionSend`).
 */
export function sendSessionUpdate(
  cx: acp.AgentContext,
  sessionId: string,
  update: acp.SessionUpdate,
): Promise<void> {
  return enqueueSessionSend(sessionId, () => cx.notify("session/update", { sessionId, update }));
}

/**
 * Send a `session/update` whose kind depends on the receiving connection
 * (`pick` returns null to skip one). A broadcast-proxy cx fans out per client
 * on one FIFO slot; a per-connection cx gets its own pick.
 */
export function sendSessionUpdatePerClient(
  server: ZcodeAcpServer,
  cx: acp.AgentContext,
  sessionId: string,
  pick: (client: ClientLike) => acp.SessionUpdate | null,
): Promise<void> {
  if (!isBroadcastSource(cx)) {
    const update = pick(cx);
    return update ? sendSessionUpdate(cx, sessionId, update) : Promise.resolve();
  }
  return enqueueSessionSend(sessionId, () =>
    server.clients.notifyEach("session/update", (_name, client) => {
      const update = pick(client);
      return update ? { sessionId, update } : null;
    }),
  );
}

/** Per-session replay guard: a FIFO chain of notification sends. */
interface ReplayGuard {
  tail: Promise<void>;
}
const replayGuards = new Map<string, ReplayGuard>();

/** Append a job to a guard's chain; a rejected job never breaks later sends. */
function enqueue(guard: ReplayGuard, job: () => Promise<void>): Promise<void> {
  const run = guard.tail.then(job);
  guard.tail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/**
 * Run one client-notification send through the per-session replay guard:
 * while a replay batch (`withReplayBatch`) is in flight for this session, the
 * send queues behind it so a batch is never interleaved with live updates —
 * this applies to background-task emissions too, not just handler dispatch.
 * Sessions that never replay take the lock-free fast path.
 */
export function enqueueSessionSend(sessionId: string, send: () => Promise<void>): Promise<void> {
  const guard = replayGuards.get(sessionId);
  if (!guard) return send();
  return enqueue(guard, send);
}

/**
 * Run one replay batch for a session under exclusive use of its guard.
 * While the batch runs, `sendSessionUpdate` calls for the SAME session (live
 * turn dispatch) queue behind it; the batch's own sends go through
 * `replayMessages`, which notifies directly — that bypass is what makes the
 * batch atomic without a re-entrant lock. Concurrent batches serialize.
 */
export async function withReplayBatch<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
  let guard = replayGuards.get(sessionId);
  if (!guard) {
    guard = { tail: Promise.resolve() };
    replayGuards.set(sessionId, guard);
  }
  // Take ownership: later senders (including other batches) chain behind us.
  const prev = guard.tail;
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  guard.tail = held;
  await prev;
  try {
    return await fn();
  } finally {
    release();
    // Drop the entry when nobody chained behind us. enqueue and
    // withReplayBatch are synchronous up to their first await, so a concurrent
    // taker always swaps guard.tail before this check runs — no race window.
    if (replayGuards.get(sessionId) === guard && guard.tail === held) {
      replayGuards.delete(sessionId);
    }
  }
}

/**
 * Report an inserted user message on the V2 face (ADR-0039 B5). Called at the
 * turn's own `turn.started`, the only place the backend's persisted message
 * id is announced: V2 holders get the complete `user_message` under that id —
 * the sender included, matching the id `session/prompt` answered with — and
 * the V1 clients attached to the same conversation get the echo they have
 * always received (a chunk under a bridge-minted id). FIFO per alias.
 */
export async function reportInsertedUserMessage(
  server: ZcodeAcpServer,
  acpSid: string,
  messageId: string,
  blocks: acp.ContentBlock[],
  text: string,
): Promise<void> {
  // Every insertion but the fused rewind edit (handlers/rewind.ts, which
  // spends the cut before its turn starts) means the conversation moved on
  // past a standard rewind: the cut it promised is void.
  const zcodeSid = server.resolveSid(acpSid);
  if (zcodeSid) forgetPendingRewind(server, zcodeSid);
  // Queued back to back (all enqueue at call time): the turn's own updates
  // must not land between a message and its cursors (ADR-0039 B9). The rewind
  // cursor reaches the connections that declared `capabilities.session.rewind`
  // alone, the previous target giving the capability up first.
  const message = emitV2(server, acpSid, {
    sessionUpdate: "user_message",
    messageId,
    content: blocks,
  });
  const cursor = emitV2(server, acpSid, userMessageCursor(messageId));
  const rewind = emitV2(server, acpSid, userRewindCursor(messageId));
  await Promise.all([message, cursor, rewind]);
  if (!text) return;
  const echoId = `uprompt_${randomUUID()}`;
  await Promise.all(
    server.sessionAliases(acpSid).map((sid) =>
      enqueueSessionSend(sid, () =>
        server.clients.notifyV1("session/update", () => ({
          sessionId: sid,
          update: {
            sessionUpdate: "user_message_chunk",
            content: { type: "text", text },
            messageId: echoId,
          },
        })),
      ),
    ),
  );
}

/**
 * Resolves once no replay batch is in flight for the session (at once when
 * none is). V2 holds a session's other traffic — requests included — from
 * the resume's arrival until `replay_complete` (ADR-0039 B4).
 */
export function waitForReplayBatch(sessionId: string): Promise<void> {
  return replayGuards.get(sessionId)?.tail ?? Promise.resolve();
}

/** Send an `agent_message_chunk` text notification. */
export function sendTextChunk(
  cx: acp.AgentContext,
  sessionId: string,
  text: string,
  messageId: string,
): Promise<void> {
  return sendSessionUpdate(cx, sessionId, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text },
    messageId,
  });
}

/**
 * Echo an incoming `session/prompt` to every OTHER client as a
 * `user_message_chunk`. ACP clients render their own outgoing prompt locally
 * and never re-broadcast it, so without this echo a turn driven from one
 * client (editor tab or remote attach) shows up on the others without the
 * user message that started it. The prompting client is excluded — it would
 * render the echo as a duplicate of what it already appended. Fire-and-forget;
 * best-effort (failures warn and never break the prompt).
 */
export function echoUserPromptToOthers(
  server: ZcodeAcpServer,
  prompter: acp.AgentContext,
  params: { sessionId: string; prompt: acp.PromptRequest["prompt"] },
): void {
  const blocks = Array.isArray(params.prompt)
    ? params.prompt
    : [{ type: "text", text: params.prompt }];
  const text = blocks
    .map((b) => (typeof b === "object" && b.type === "text" ? (b.text ?? "") : ""))
    .filter((t) => t.length > 0)
    .join("\n")
    .trim();
  if (!text) return;
  const messageId = `uprompt_${randomUUID()}`;
  void enqueueSessionSend(params.sessionId, async () => {
    // Emit once per attached alias (server.sessionAliases): clients route
    // session/update by payload sessionId, so the prompter's id alone never
    // reaches a client holding this conversation under a different id.
    const results = await Promise.allSettled(
      server.sessionAliases(params.sessionId).map((sid) =>
        server.clients.notifyOthers(prompter, "session/update", {
          sessionId: sid,
          update: {
            sessionUpdate: "user_message_chunk",
            content: { type: "text", text },
            messageId,
          },
        }),
      ),
    );
    for (const r of results) {
      if (r.status === "rejected") {
        warn(
          `user-prompt echo failed (sid=${params.sessionId}): ` +
            `${r.reason instanceof Error ? r.reason.message : String(r.reason)}`,
        );
      }
    }
  });
}

/**
 * Echo drained steer inputs (`turn.steerDrained`) to the clients as
 * `user_message_chunk`s. The backend persists every drained input as a REAL
 * user message (persistUserPrompt at drain — the same bar its own transcript
 * shows), but the injection never passes through session/prompt, so no OTHER
 * client ever sees the text without this echo. Clients that STEERED through
 * `_session/steering` are excluded (server.steerEchoSuppressedRoots): they
 * render the injected text locally and would see it twice. Backend-internal guides
 * (plan-approval feedback, workflow refine) have no steering client, so
 * every connected client hears those. FIFO, one chunk per input, keyed by
 * the backend's injected message id when present (stable across event
 * re-delivery — clients that key updates by messageId render it once).
 * Best-effort: a failed send warns and never breaks the turn.
 */
export function echoSteeredInputs(
  server: ZcodeAcpServer,
  sessionId: string,
  payload: unknown,
): void {
  const drained = (
    payload as { drainedInputs?: Array<{ text?: unknown; messageId?: unknown }> } | null
  )?.drainedInputs;
  if (!Array.isArray(drained) || drained.length === 0) return;
  const inputs = drained.flatMap((d) => {
    const text = typeof d?.text === "string" ? d.text : "";
    if (text.trim().length === 0) return [];
    const messageId =
      typeof d?.messageId === "string" && d.messageId.length > 0
        ? `steer_${d.messageId}`
        : `steer_${randomUUID()}`;
    return [{ text, messageId }];
  });
  if (inputs.length === 0) return;
  const excluded = server.steerEchoExclusions(server.sessionMap.get(sessionId) ?? sessionId);
  log(
    `steer drained: echoing ${inputs.length} injected input(s) as user_message_chunk ` +
      `(${excluded.size > 0 ? `${excluded.size} steering client(s) excluded` : "all clients"})`,
  );
  for (const sid of server.sessionAliases(sessionId)) {
    for (const input of inputs) {
      void enqueueSessionSend(sid, async () => {
        await server.clients.notifyExceptRoots(excluded, "session/update", {
          sessionId: sid,
          update: {
            sessionUpdate: "user_message_chunk",
            content: { type: "text", text: input.text },
            messageId: input.messageId,
          },
        });
      }).catch((e) =>
        warn(`steer echo failed (sid=${sid}): ${e instanceof Error ? e.message : String(e)}`),
      );
    }
  }
}

/**
 * Does this cx already reach every client by itself? The broadcast proxy
 * (ClientRegistry.broadcast()) has no `connectionContext` — exactly the field
 * `notifyOthers` filters on — so for a proxy source the "others" fan-out would
 * duplicate the base send on every client. Handlers registered with the proxy
 * (extension methods, slash interception, the prompt turn loop) must pair
 * `sendSessionUpdate` with `sendSessionUpdateToOthers` ONLY for real
 * per-connection contexts.
 */
export function isBroadcastSource(cx: acp.AgentContext): boolean {
  return (cx as { connectionContext?: unknown }).connectionContext === undefined;
}

/**
 * Push a `session/update` to every OTHER attached client (the prompter's
 * connection excluded). Session settings are per-SESSION, not per-connection:
 * a model/mode switch made from the phone must reach the CLI window and vice
 * versa — a cx-addressed send alone leaves every other view stale. Same
 * alias fan-out as the prompt echo (clients may hold the conversation under
 * different ids). Fire-and-forget; failures warn, never throw.
 */
export function sendSessionUpdateToOthers(
  server: ZcodeAcpServer,
  source: acp.AgentContext,
  sessionId: string,
  update: acp.SessionUpdate,
): void {
  void enqueueSessionSend(sessionId, async () => {
    const results = await Promise.allSettled(
      server
        .sessionAliases(sessionId)
        .map((sid) =>
          server.clients.notifyOthers(source, "session/update", { sessionId: sid, update }),
        ),
    );
    for (const r of results) {
      if (r.status === "rejected") {
        warn(
          `update broadcast failed (sid=${sessionId}): ` +
            `${r.reason instanceof Error ? r.reason.message : String(r.reason)}`,
        );
      }
    }
  });
}

/** Shape of a slash command entry (matches ACP's AvailableCommand). */
interface SlashCommandEntry {
  name: string;
  description: string;
  input?: { hint: string };
}

/** Send an `available_commands_update` notification listing our slash commands. */
export function sendAvailableCommands(
  cx: acp.AgentContext,
  sessionId: string,
  commands: ReadonlyArray<SlashCommandEntry>,
): Promise<void> {
  return sendSessionUpdate(cx, sessionId, {
    sessionUpdate: "available_commands_update",
    availableCommands: commands.map((c) => {
      const out: { name: string; description: string; input?: { hint: string } } = {
        name: c.name,
        description: c.description,
      };
      if (c.input) out.input = c.input;
      return out;
    }),
  });
}

/**
 * Does this client see the `$` skill-name grouping? The prefix is a DISPLAY
 * convention for editors (Zed groups skills visually under `$`); unnamed
 * clients (the remote App sends no clientInfo) surface commands by typing `/`
 * — a `$`-prefixed name never matches there, hiding every skill. Both
 * spellings route identically (slash.ts accepts bare and `$`-prefixed skill
 * names), so per-client display is safe.
 */
export function skillPrefixForClient(name: string | null): string {
  return name === null ? "" : "$";
}

/**
 * Send `available_commands_update` with a PER-CLIENT command list: skill names
 * keep their `$` prefix for grouping-capable editors and lose it for unnamed
 * clients (see `skillPrefixForClient`).
 */
export function sendAvailableCommandsPerClient(
  registry: ClientRegistry,
  sessionId: string,
  commands: ReadonlyArray<SlashCommandEntry>,
): Promise<void> {
  return registry.notifyEach("session/update", (name) => {
    const prefix = skillPrefixForClient(name);
    return {
      sessionId,
      update: {
        sessionUpdate: "available_commands_update",
        availableCommands: commands.map((c) => {
          const out: { name: string; description: string; input?: { hint: string } } = {
            name: prefix === "" && c.name.startsWith("$") ? c.name.slice(1) : c.name,
            description: c.description,
          };
          if (c.input) out.input = c.input;
          return out;
        }),
      },
    };
  });
}

/**
 * Per-session pending deferred-notification timeouts. Tracks the timers from
 * repeated `sendAvailableCommandsDeferred` calls so a newer call can cancel
 * the older call's still-pending timers. Without this, a slow timer (e.g.
 * the 1000ms fire from an earlier session/load) could fire AFTER a newer
 * call's 50ms fire, overwriting the newer command list with the stale one.
 */
const activeDeferredTimeouts = new Map<string, Set<ReturnType<typeof setTimeout>>>();

/**
 * Send `available_commands_update` after a short delay so it lands after the
 * session response. ACP clients initialize their session state machine on the
 * response; a notification arriving earlier can be dropped, leaving the `/`
 * completion menu empty.
 *
 * The notification is fired three times (50ms / 300ms / 1000ms) to cover slow
 * client warm-up: on a fresh Zed tab the session view may still be initialising
 * at the 50ms mark, dropping the first notification. `available_commands_update`
 * is overwrite-semantics (not additive), so repeats are harmless — the client
 * keeps the latest snapshot. Fire-and-forget (returns void).
 *
 * Each call cancels any still-pending timers from a prior call for the same
 * session, so a rapid sequence (e.g. load then resume) can't have an old
 * timer overwrite the newest command list.
 */
export function sendAvailableCommandsDeferred(
  registry: ClientRegistry,
  sessionId: string,
  commands: ReadonlyArray<SlashCommandEntry>,
): void {
  // Cancel any pending timers from a previous call so the stale command list
  // can't overwrite the one we're about to schedule.
  const prev = activeDeferredTimeouts.get(sessionId);
  if (prev) {
    for (const t of prev) clearTimeout(t);
    prev.clear();
  }
  const active = new Set<ReturnType<typeof setTimeout>>();
  activeDeferredTimeouts.set(sessionId, active);

  for (const delay of [50, 300, 1000]) {
    const t = setTimeout(() => {
      sendAvailableCommandsPerClient(registry, sessionId, commands)
        .catch((e) => {
          warn(
            `available_commands_update failed (sid=${sessionId}, delay=${delay}): ` +
              `${e instanceof Error ? e.message : String(e)}`,
          );
        })
        .finally(() => {
          active.delete(t);
          // Drop the session entry once all three fires have settled, so the
          // map doesn't retain empty Sets. Only delete if still ours — a newer
          // call may have replaced the entry.
          if (active.size === 0 && activeDeferredTimeouts.get(sessionId) === active) {
            activeDeferredTimeouts.delete(sessionId);
          }
        });
    }, delay);
    // unref so shutdown is not held up by this deferred notification.
    t.unref?.();
    active.add(t);
  }
}

/** Throw a JSON-RPC error from a handler (the SDK converts it to an error response). */
export function throwError(code: number, message: string): never {
  throw new RequestError(code, message);
}

/**
 * Turn-state notification method names, old and new.
 *
 * The original `$/zcode/turnState` spelling follows the LSP convention, but
 * ACP reserves `_`-prefixed names for extension notifications (#311) —
 * `_zcode/turnState` is the spec-compliant spelling (strict routers like the
 * Python `agent-client-protocol` library error on `$/`). Both are emitted per
 * transition during the migration window; `$/` is deprecated and will be
 * dropped once consumers (zcode-acp-remote) move over. Clients must
 * subscribe to exactly ONE name or they see every transition twice.
 */
export const TURN_STATE_METHODS = ["$/zcode/turnState", "_zcode/turnState"] as const;

/**
 * Broadcast the turn-state notification pair for every ACP alias of the
 * session ({@link TURN_STATE_METHODS} — see its doc for the naming story).
 *
 * The single emit path for ALL turn-state reporting — the turn loop, the
 * cancel/early-return paths, the auto-compact busy window (which reports
 * running:true at start and settles it only if this run raised it) and the
 * foreign-turn tracking in BackgroundTaskListener (turns the backend started
 * on its own: background-subagent wakes, subagent_message, control-only) —
 * so a client that tracks only turns reads every busy window, not just model
 * turns the bridge itself prompted.
 * `cx` targets one connection; without it the notification fans out to every
 * attached client. The turn LIFECYCLE transitions (runOneTurn's start/end)
 * must broadcast — attach-only clients clear their running state and flush
 * queued follow-ups off the END transition, which a cx-targeted emit never
 * delivered (force-send from an attached client dead-ended, 2026-10-21);
 * early-return paths keep `cx` so one client's rejected prompt cannot clear
 * another client's genuinely running turn. Failures are per-alias and logged,
 * never thrown.
 *
 * The END transition (running:false) may carry the turn's ACP usage block
 * (`usage`, plus `turnMs` wall time and `llmMs` — the LLM-only clock, wall
 * time minus the union of tool-execution windows, ADR-0037 — and `tps`, the
 * turn rate the bridge computes off them, its 2026-12-11 amendment):
 * PromptResponse.usage reaches only the client that SENT the prompt, so an
 * attach-only client (zcode-acp-remote watching a turn driven from the editor
 * or another remote connection) would never see cache / speed readouts without this.
 * Additive fields — clients that read only `running` are unaffected.
 */
export async function emitSessionTurnState(
  server: ZcodeAcpServer,
  acpSid: string,
  running: boolean,
  cx?: acp.AgentContext,
  extras?: { usage?: acp.Usage; turnMs?: number; llmMs?: number },
): Promise<void> {
  const targetCx = cx ?? server.clients.broadcast();
  const params: Record<string, unknown> = { sessionId: acpSid, running };
  if (!running && extras?.usage) {
    params.usage = extras.usage;
    const tps = turnRate(extras.usage.outputTokens ?? 0, extras.llmMs, extras.turnMs);
    if (tps !== undefined) params.tps = tps;
  }
  if (!running && typeof extras?.turnMs === "number") params.turnMs = extras.turnMs;
  if (!running && typeof extras?.llmMs === "number") params.llmMs = extras.llmMs;
  const results = await Promise.allSettled(
    server
      .sessionAliases(acpSid)
      .flatMap((sid) =>
        TURN_STATE_METHODS.map((method) => targetCx.notify(method, { ...params, sessionId: sid })),
      ),
  );
  for (const r of results) {
    if (r.status === "rejected") {
      log(
        `turnState notify failed: ${r.reason instanceof Error ? r.reason.message : String(r.reason)}`,
      );
    }
  }
  // V2 clients read state snapshots instead (ADR-0039). The END transition's
  // extras become the idle snapshot's `_meta.zcode` clocks; the phase itself
  // is derived from the engine, never from this call's flag alone.
  if (server.v2) {
    // The turn that ended takes its live rate with it, holders or not: a
    // later busy window (a foreign turn, the next prompt) must not open on it.
    if (!running) server.v2.dropLiveTps(server, acpSid);
    if (server.v2.held(server, acpSid)) {
      if (!running) {
        const state = server.v2.get(server, acpSid);
        if (typeof extras?.turnMs === "number") state.turnMs = extras.turnMs;
        if (typeof extras?.llmMs === "number") state.llmMs = extras.llmMs;
        if (extras?.usage) state.usage = extras.usage as V2Usage;
      }
      await emitV2State(server, acpSid).catch(() => undefined);
    }
  }
}

/** Server instance attached to the running agent (set by index.ts on connect). */
export interface ServerHolder {
  server: ZcodeAcpServer;
}
