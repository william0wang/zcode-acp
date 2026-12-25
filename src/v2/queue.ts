/**
 * v4 conversation stream tracker (ADR-0039 B11).
 *
 * Upstream keeps the prompt queue, the follow-up mode, the input routing and
 * the action availability per session, and publishes them on the v4
 * conversation topic: `v4/conversation/subscribe` answers with an ACK only,
 * then `v4/conversation/frame` notifications carry a snapshot and key-level
 * `state.updated` patches (probe notes: `.zcode/scratch/acp-v2-probes-2026-11-29.md`).
 *
 * This module keeps the merged state per session — the source for the private
 * `_zcode/queue/*` surface, for the compare-and-set watermark revision-guarded
 * commands need, and for the drain nudge: upstream re-evaluates auto-drain
 * only when a v4 command handler finishes, so after a turn the bridge started
 * through the legacy path (or a backend-owned one) a queued item stays put
 * until something asks for a re-evaluation (`setAutoDrain` does).
 */

import process from "node:process";

import type { ZcodeAcpServer } from "../server.js";
import { log, warn } from "../utils.js";
import type { RevisionSource } from "./commands.js";
import { sendV4Command } from "./commands.js";
import { pendingRewindOf } from "./pending-rewind.js";

/** Per-session v4 conversation state, merged from the snapshot and the patches. */
export interface ConversationState {
  sessionId: string;
  logEpoch: string;
  revision: number;
  control: Record<string, unknown> | null;
  inputRouting: { mode: string; reasonCode?: string } | null;
  queue: {
    items: Array<Record<string, unknown>>;
    autoDrain: boolean;
    pauseReason?: string;
  } | null;
  availability: Record<string, unknown> | null;
  config: Record<string, unknown> | null;
  backgroundWorks: unknown[] | null;
  usage: Record<string, unknown> | null;
  subagents: Record<string, unknown> | null;
  meta: Record<string, unknown> | null;
  updatedAt: number;
}

/** The keys a snapshot carries that a later `state.updated` patch may replace. */
const MERGED_KEYS = [
  "control",
  "inputRouting",
  "queue",
  "availability",
  "config",
  "backgroundWorks",
  "usage",
  "subagents",
  "meta",
] as const;

/** One v2 pipeline connection id for this bridge process (the host assigns these). */
const CONNECTION_ID = `zcode-acp-server-${process.pid}`;

const NUDGE_DEBOUNCE_MS = 2_000;
const nudgeAt = new Map<string, number>();

/** Per-process tracker state (one backend serves every session). */
const states = new Map<string, ConversationState>();
const subscriptions = new Map<string, { subscriptionId: string; backend: unknown }>();
const subscribing = new Set<string>();
/** Fragments of a logical frame that did not arrive whole (large frames). */
const fragments = new Map<string, { count: number; parts: Map<number, string> }>();

/** Frames the backend pushed, by session, in arrival order — consumed by the tracker. */
export function ingestV4Frame(params: unknown): void {
  if (!params || typeof params !== "object") return;
  const p = params as Record<string, unknown>;
  if (p.kind === "fragment") {
    // Reassemble by logicalFrameId: the parts of one logical frame arrive in order.
    const id = String(p.logicalFrameId ?? "");
    if (!id) return;
    let entry = fragments.get(id);
    if (!entry) {
      entry = { count: Number(p.fragmentCount ?? 1), parts: new Map() };
      fragments.set(id, entry);
    }
    entry.parts.set(Number(p.fragmentIndex ?? 0), String(p.dataBase64 ?? ""));
    if (entry.parts.size < entry.count) return;
    fragments.delete(id);
    const joined = [...entry.parts.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, data]) => data)
      .join("");
    try {
      ingestLogicalFrame(JSON.parse(Buffer.from(joined, "base64").toString("utf8")));
    } catch {
      warn("v4 conversation frame: fragment reassembly failed");
    }
    return;
  }
  ingestLogicalFrame(p);
}

/** Per-session consumers of every logical frame of a topic (the child-session mirror). */
const frameConsumers = new Map<string, Set<(frame: unknown) => void>>();

/** Observe every logical frame of a session's topic; returns the unsubscribe. */
export function onV4Frames(zcodeSid: string, consumer: (frame: unknown) => void): () => void {
  let set = frameConsumers.get(zcodeSid);
  if (!set) {
    set = new Set();
    frameConsumers.set(zcodeSid, set);
  }
  set.add(consumer);
  return () => {
    set!.delete(consumer);
    if (set!.size === 0) frameConsumers.delete(zcodeSid);
  };
}

function ingestLogicalFrame(frame: unknown): void {
  const f = (frame as { frame?: unknown } | null)?.frame;
  if (!f || typeof f !== "object") return;
  const { topic, payload } = f as { topic?: string; payload?: Record<string, unknown> };
  const sessionId = topic?.startsWith("conversation/") ? topic.slice("conversation/".length) : "";
  if (!sessionId || !payload) return;
  if (payload.kind === "snapshot") {
    const snapshot = (payload.snapshot ?? {}) as Record<string, unknown>;
    const state: ConversationState = {
      sessionId,
      logEpoch: String(snapshot.logEpoch ?? ""),
      revision:
        typeof payload.revision === "number"
          ? payload.revision
          : typeof snapshot.revision === "number"
            ? snapshot.revision
            : 0,
      control: null,
      inputRouting: null,
      queue: null,
      availability: null,
      config: null,
      backgroundWorks: null,
      usage: null,
      subagents: null,
      meta: null,
      updatedAt: Date.now(),
    };
    for (const key of MERGED_KEYS) {
      (state as unknown as Record<string, unknown>)[key] = snapshot[key] ?? state[key];
    }
    states.set(sessionId, state);
  } else if (payload.kind === "deltas" && Array.isArray(payload.deltas)) {
    const state = states.get(sessionId);
    if (!state) return;
    for (const delta of payload.deltas) {
      if (!delta || delta.op !== "state.updated" || !delta.patch) continue;
      applyStatePatch(state, delta.patch as Record<string, unknown>);
    }
    state.updatedAt = Date.now();
  }
  // Consumers see every frame once the merged state is up to date.
  for (const consumer of frameConsumers.get(sessionId) ?? []) {
    try {
      consumer(frame);
    } catch (e) {
      warn(
        `v4 frame consumer failed for ${sessionId}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
}

/** Apply one `state.updated` patch: each key replaces the whole value of that key. */
export function applyStatePatch(state: ConversationState, patch: Record<string, unknown>): void {
  const { revision, ...rest } = patch;
  for (const [key, value] of Object.entries(rest)) {
    (state as unknown as Record<string, unknown>)[key] = value;
  }
  if (typeof revision === "number") state.revision = revision;
}

/** The merged v4 state of a session, once its topic delivered a snapshot. */
export function conversationOf(zcodeSid: string): ConversationState | undefined {
  return states.get(zcodeSid);
}

/** How the last `ensureV4Conversation` call left the session's subscription. */
export type V4SubscriptionStatus = "subscribed" | "pending" | "failed";

/**
 * Subscribe to the session's v4 conversation topic once per backend
 * generation. Idempotent; failures are logged and leave the tracker without
 * state for the session (every consumer degrades: no queue snapshot, no
 * nudge, CAS commands go out without a watermark and are rejected upstream).
 * `pending` = another caller's subscribe is still in flight for the session.
 */
export async function ensureV4Conversation(
  server: ZcodeAcpServer,
  zcodeSid: string,
): Promise<V4SubscriptionStatus> {
  const backend = await server.ensureBackend();
  const existing = subscriptions.get(zcodeSid);
  if (existing && existing.backend === backend) return "subscribed";
  if (existing && existing.backend !== backend) {
    // Previous backend generation died — drop stale control/queue snapshots
    // before re-subscribing so idle prompts never read a dead backend's phase.
    states.delete(zcodeSid);
    subscriptions.delete(zcodeSid);
    nudgeAt.delete(zcodeSid);
  }
  if (subscribing.has(zcodeSid)) return "pending";
  subscribing.add(zcodeSid);
  try {
    const resp = await backend.request(
      server.nextId(),
      "v4/conversation/subscribe",
      {
        topic: `conversation/${zcodeSid}`,
        connectionId: CONNECTION_ID,
        clientMode: "desktop-continuous",
      },
      15_000,
    );
    if (resp.error) {
      warn(`v4 conversation subscribe failed for ${zcodeSid}: ${resp.error.message ?? ""}`);
      return "failed";
    }
    const ack = ((resp.result ?? {}) as { ack?: { subscriptionId?: string } }).ack;
    subscriptions.set(zcodeSid, {
      subscriptionId: ack?.subscriptionId ?? "",
      backend,
    });
    // Without an ACK there is no subscription to deliver a snapshot.
    return ack ? "subscribed" : "failed";
  } finally {
    subscribing.delete(zcodeSid);
  }
}

/** How long a refreshed subscription's snapshot frame is awaited. */
const SNAPSHOT_WAIT_MS = 2_000;

/**
 * Read the session's topic anew after a resume flight rebuilt its runtime —
 * the state held here may still describe the previous runtime. Upstream
 * answers a subscribe that carries no base with a fresh snapshot (the same
 * connectionId replaces the subscription it held), and that frame is awaited,
 * bounded. Resolves with the merged state once the frame landed; undefined
 * when the backend has no v4 face or answered nothing in time.
 */
export async function refreshV4Conversation(
  server: ZcodeAcpServer,
  zcodeSid: string,
): Promise<ConversationState | undefined> {
  let landed: (() => void) | undefined;
  const snapshot = new Promise<void>((resolve) => {
    landed = resolve;
  });
  const stop = onV4Frames(zcodeSid, (frame) => {
    const kind = (frame as { frame?: { payload?: { kind?: unknown } } } | null)?.frame?.payload
      ?.kind;
    if (kind === "snapshot") landed?.();
  });
  try {
    // Forget the remembered subscription: the next ensure really subscribes.
    subscriptions.delete(zcodeSid);
    if ((await ensureV4Conversation(server, zcodeSid)) === "failed") return undefined;
    const timer = setTimeout(() => landed?.(), SNAPSHOT_WAIT_MS);
    await snapshot;
    clearTimeout(timer);
    return states.get(zcodeSid);
  } finally {
    stop();
  }
}

/** Forget a session's topic (its conversation is closing). */
export async function releaseV4Conversation(
  server: ZcodeAcpServer,
  zcodeSid: string,
): Promise<void> {
  const sub = subscriptions.get(zcodeSid);
  states.delete(zcodeSid);
  nudgeAt.delete(zcodeSid);
  runReleaseHooks(zcodeSid);
  if (!sub || !sub.subscriptionId) return;
  subscriptions.delete(zcodeSid);
  const backend = server.backend;
  if (!backend) return;
  await backend.request(
    server.nextId(),
    "v4/conversation/unsubscribe",
    {
      topic: `conversation/${zcodeSid}`,
      subscriptionId: sub.subscriptionId,
      connectionId: CONNECTION_ID,
    },
    10_000,
  );
}

/** The compare-and-set watermark for revision-guarded commands on the session. */
export function revisionSource(
  zcodeSid: string,
): () => { revision: number; logEpoch: string } | undefined {
  return () => {
    const state = states.get(zcodeSid);
    return state ? { revision: state.revision, logEpoch: state.logEpoch } : undefined;
  };
}

/** True while the session has queued prompts upstream (the paused-queue "held" state). */
export function hasQueuedInput(zcodeSid: string): boolean {
  const queue = states.get(zcodeSid)?.queue;
  return !!queue && Array.isArray(queue.items) && queue.items.length > 0;
}

/** True when the v4 conversation snapshot reports active foreground work. */
export function isV4ForegroundActive(zcodeSid: string): boolean {
  const phase = states.get(zcodeSid)?.control?.phase;
  return phase === "running" || phase === "prewarming";
}

/**
 * Hooks run when a session's v4 state is released or cleared — per-session
 * observers that must not outlive the session's v4 face (the `_zcode/*`
 * frame consumers and their noted state register here at import time, so
 * this module stays free of an import back-edge into them).
 */
const releaseHooks = new Set<(zcodeSid?: string) => void>();

/** Register a hook that runs whenever a session's v4 state is dropped. */
export function onV4StateReleased(hook: (zcodeSid?: string) => void): void {
  releaseHooks.add(hook);
}

function runReleaseHooks(zcodeSid?: string): void {
  for (const hook of releaseHooks) {
    try {
      hook(zcodeSid);
    } catch (e) {
      warn(`v4 state release hook failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

/**
 * Drop cached v4 conversation state when a backend respawns (omit `zcodeSid`)
 * or a session runtime is unloaded/closed (pass `zcodeSid`). Prevents stale
 * `control.phase: "running"` from surviving a respawn or HTTP close.
 */
export function clearV4ConversationState(zcodeSid?: string): void {
  if (zcodeSid === undefined) {
    states.clear();
    subscriptions.clear();
    subscribing.clear();
    fragments.clear();
    nudgeAt.clear();
    runReleaseHooks();
    return;
  }
  states.delete(zcodeSid);
  subscriptions.delete(zcodeSid);
  subscribing.delete(zcodeSid);
  nudgeAt.delete(zcodeSid);
  runReleaseHooks(zcodeSid);
}

/** Test seam: drop all tracker state. */
export function resetV4TrackerForTests(): void {
  clearV4ConversationState();
  frameConsumers.clear();
}

/**
 * Ask upstream to re-evaluate auto-drain once (the drain nudge, ADR-0039 B5
 * item 8). No-op unless the queue holds items with auto-drain on and no
 * foreground work is running — a running turn re-evaluates on its own when it
 * was started by a v4 command. Debounced per session.
 *
 * `ignoreForeground` bypasses the tracker-phase guard alone: a turn this
 * bridge just cancelled reads as running in the tracker long after the stop
 * pair killed the generation — upstream publishes no phase change for a
 * stop-terminated turn (observed live 2026-12-11, three probe runs), so
 * waiting for the drop strands the queued item forever. Upstream itself never
 * promotes a queue behind its own live generation, so arming the drain during
 * the stop's wind-down is safe.
 *
 * A pending standard rewind stands the nudge down, a cancelled turn's alike:
 * the prompt that carries the cut starts the replacement turn, and a queued
 * item waits for THAT turn's end. Drained now it would run on the branch
 * being cut, and the edit would then refuse (`rewindLost`).
 */
export async function nudgeV4QueueDrain(
  server: ZcodeAcpServer,
  zcodeSid: string,
  opts: { ignoreForeground?: boolean } = {},
): Promise<void> {
  const eligibleRevision: RevisionSource = () => {
    const state = states.get(zcodeSid);
    // See the header: the queue waits for the replacement turn.
    if (pendingRewindOf(server, zcodeSid)) return undefined;
    if (
      state?.queue?.autoDrain !== true ||
      !hasQueuedInput(zcodeSid) ||
      !Number.isFinite(state.revision) ||
      typeof state.logEpoch !== "string" ||
      !state.logEpoch.trim()
    ) {
      return undefined;
    }
    if (
      [...server.pendingTurns.values()].some(
        (t) => t.zcodeSid === zcodeSid && !(t.face === "v2" && t.holding),
      ) ||
      server.foreignActiveTurns.has(zcodeSid) ||
      server.autoCompactInFlight?.has(zcodeSid) ||
      (!opts.ignoreForeground && isV4ForegroundActive(zcodeSid))
    ) {
      return undefined;
    }
    return { revision: state.revision, logEpoch: state.logEpoch };
  };
  if (!eligibleRevision()) return;
  const now = Date.now();
  const last = nudgeAt.get(zcodeSid) ?? 0;
  if (now - last < NUDGE_DEBOUNCE_MS) return;
  nudgeAt.set(zcodeSid, now);
  try {
    const ack = await sendV4Command(
      server,
      zcodeSid,
      "setAutoDrain",
      { autoDrain: true },
      { revision: eligibleRevision, skipIfNoRevision: true },
    );
    if (ack) log(`  [v4] drain nudge sent for ${zcodeSid.slice(-8)}`);
  } catch (e) {
    warn(`  [v4] drain nudge failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}
