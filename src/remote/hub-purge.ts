import { setImmediate as yieldToLoop } from "node:timers/promises";

import { hardDeleteArmed } from "../config/user-config.js";
import {
  markTasksPurgeQueued,
  type PurgeTaskSnapshot,
  snapshotWorkspaceTasks,
  softDeleteSnapshotRows,
  verifyUniqueTaskWorkspace,
} from "../tasks-index.js";
import { warn } from "../utils.js";
import {
  isPurgeSessionId,
  ownedIds,
  PURGE_REQUEST_CAP,
  type PurgeIntent,
  type PurgeState,
  purgeQueue,
  type QueuedPurgeRequest,
} from "./purge-queue.js";

const RELAY_LIMIT = 4;
const FALLBACK_SWEEP_MS = 30_000;

interface PurgeBridge {
  id: string;
  port: number;
  pid?: number;
  startedAt?: number;
}

async function relayQueuedPurge(bridge: PurgeBridge, token: string, claim: QueuedPurgeRequest) {
  try {
    const reply = await fetch(
      "http://127.0.0.1:" +
        bridge.port +
        "/sessions/" +
        encodeURIComponent(claim.sessionId) +
        "/purge-queued",
      {
        method: "POST",
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        body: JSON.stringify({ intentId: claim.intentId, claimToken: claim.claimToken }),
        signal: AbortSignal.timeout(120_000),
      },
    );
    const result = (await reply.json()) as {
      kind?: string;
      value?: { disposition?: string; backendGeneration?: number };
    } | null;
    if (reply.ok && result?.kind === "ok") return result.value;
  } catch {
    // The sidecar is authoritative even if the bridge's HTTP reply was lost.
  }
  return undefined;
}

interface HubPurgeOptions {
  token: string;
  dbPath?: string;
  select(workspacePath: string, state: PurgeState): Promise<PurgeBridge | undefined>;
  markUnsupported(bridge: PurgeBridge, generation?: number): void;
  incubate(workspacePath: string, canSpawn: () => boolean): Promise<unknown>;
  live(sessionId: string): boolean;
}

export class HubPurge {
  private timer?: ReturnType<typeof setTimeout>;
  private scheduledFor = Infinity;
  private stopping = false;
  private scanning = false;
  private needsScan = false;
  private pending = false;
  private activeRelays = 0;
  private readonly inflight = new Set<string>();
  private readonly incubations = new Map<string, Promise<PurgeBridge | undefined>>();
  private readonly incubationRetryAt = new Map<string, number>();

  constructor(private readonly options: HubPurgeOptions) {}

  get hasWork(): boolean {
    // Future retries are durable, so they need not keep a disabled Hub alive.
    return this.scanning || this.inflight.size > 0 || this.scheduledFor <= Date.now() + 25;
  }

  kick(ms = 25): void {
    if (this.stopping || Date.now() + ms >= this.scheduledFor) return;
    clearTimeout(this.timer);
    this.scheduledFor = Date.now() + ms;
    this.timer = setTimeout(() => {
      this.scheduledFor = Infinity;
      if (this.scanning) this.needsScan = true;
      else void this.drain();
    }, ms);
    this.timer.unref();
  }

  close(): void {
    this.stopping = true;
    clearTimeout(this.timer);
  }

  private async drain(): Promise<void> {
    if (this.stopping) return;
    this.scanning = true;
    try {
      const result = await purgeQueue.schedule();
      if (result.kind !== "ok") {
        this.pending = true;
        this.kick(FALLBACK_SWEEP_MS);
        return;
      }
      const { due, next } = result.value;
      this.pending = due.length > 0 || Number.isFinite(next);
      const actionable = due.filter((row) => !this.inflight.has(row.intent_id));
      if (actionable.length && this.activeRelays < RELAY_LIMIT) {
        void this.dispatch(actionable.slice(0, PURGE_REQUEST_CAP), true).catch((error: unknown) => {
          warn("hub: purge dispatch failed: " + String(error));
        });
      }
      // Legacy Bridge admissions can write the queue even with no Hub request.
      this.kick(Math.min(FALLBACK_SWEEP_MS, Math.max(0, next - Date.now())));
    } catch (error) {
      this.pending = true;
      warn("hub: purge drain failed: " + String(error));
      this.kick(FALLBACK_SWEEP_MS);
    } finally {
      this.scanning = false;
      if (this.needsScan) {
        this.needsScan = false;
        this.kick();
      }
    }
  }

  private async bridgeFor(
    intent: PurgeIntent,
    allowIncubation: boolean,
  ): Promise<PurgeBridge | undefined> {
    const existing = await this.options.select(intent.workspace_path, intent.state);
    if (existing) {
      this.incubationRetryAt.delete(intent.workspace_key);
      return existing;
    }
    if (
      this.stopping ||
      !allowIncubation ||
      !hardDeleteArmed() ||
      (intent.state === "gave_up" && intent.last_disposition !== "recheck_requested") ||
      intent.state === "cleanup_pending"
    )
      return undefined;
    const key = intent.workspace_key;
    let pending = this.incubations.get(key);
    if (!pending) {
      if (
        (this.incubationRetryAt.get(key) ?? 0) > Date.now() ||
        this.incubations.size >= RELAY_LIMIT
      ) {
        return undefined;
      }
      pending = (async () => {
        try {
          await this.options.incubate(
            intent.workspace_path,
            () => !this.stopping && hardDeleteArmed(),
          );
          return await this.options.select(intent.workspace_path, intent.state);
        } catch (error) {
          warn("hub: purge incubation failed: " + String(error));
          return undefined;
        }
      })();
      this.incubations.set(key, pending);
      void pending.then((bridge) => {
        this.incubations.delete(key);
        if (!bridge)
          this.incubationRetryAt.set(
            key,
            Date.now() + Math.min(30 * 60_000, 60_000 * 2 ** Math.min(intent.defer_count, 5)),
          );
      });
    }
    return pending;
  }

  private async dispatchOne(intent: PurgeIntent, allowIncubation: boolean): Promise<boolean> {
    const id = intent.intent_id;
    if (this.stopping || this.activeRelays >= RELAY_LIMIT || this.inflight.has(id)) return false;
    this.inflight.add(id);
    let occupiedRelay = false;
    let deferred = false;
    let binding: QueuedPurgeRequest | undefined;
    const preAdmission = ["queued", "claiming", "incomplete_retry"].includes(intent.state);
    const canClaim = (ids: readonly string[]) => !ids.some((sid) => this.options.live(sid));
    try {
      await yieldToLoop();
      if (this.stopping) return false;
      if (!hardDeleteArmed() && (intent.state === "queued" || intent.state === "claiming")) {
        // No backend is needed to cancel authority that was never admitted.
        const claimed = await purgeQueue.claim(
          id,
          () => true,
          () => this.stopping,
        );
        if (claimed.kind !== "ok") return false;
        const disarmed = !hardDeleteArmed();
        const stopped = await purgeQueue.defer(
          claimed.value,
          disarmed ? "disarmed" : "arming changed",
          disarmed ? "terminal" : "defer",
          disarmed ? "terminal" : "unavailable",
        );
        deferred = stopped.kind === "ok";
        return deferred;
      }
      if (
        allowIncubation &&
        !intent.projection_applied &&
        (intent.state === "queued" || intent.state === "claiming")
      ) {
        const projected = await markTasksPurgeQueued(
          [
            {
              taskId: intent.session_id,
              createdAt: intent.snapshot_created_at,
              updatedAt: intent.snapshot_updated_at!,
            },
          ],
          intent.workspace_path,
          this.options.dbPath,
        );
        const result = projected.get(intent.session_id)!;
        const recorded = await purgeQueue.recordProjections([{ intentId: id, result }]);
        if (result.status === "attribution_conflict" && recorded.kind === "ok") {
          deferred = true;
          return true;
        }
      }
      // Avoid parking a 60-second claim on an offline workspace while the
      // bridge incubates. Other project requests may still commit their queue.
      const held = preAdmission && !canClaim(ownedIds(intent));
      const bridge = held ? undefined : await this.bridgeFor(intent, allowIncubation);
      if (this.stopping || (!bridge && !allowIncubation)) return false;
      if (!bridge) {
        const updated = await purgeQueue.deferUndispatched(
          id,
          held ? "live session" : "no capable bridge",
          () => this.stopping,
        );
        deferred = updated.kind === "ok";
        return deferred;
      }
      if (this.activeRelays >= RELAY_LIMIT) return false;
      this.activeRelays++;
      occupiedRelay = true;
      const claimed = await purgeQueue.claim(id, canClaim, () => this.stopping);
      if (claimed.kind !== "ok") return claimed.kind === "superseded";
      binding = claimed.value;
      if (this.stopping || (preAdmission && !canClaim(ownedIds(intent)))) {
        await purgeQueue.defer(binding, this.stopping ? "hub closed" : "live session");
        return true;
      }
      const result = await relayQueuedPurge(bridge, this.options.token, binding);
      if (result?.disposition === "unsupported_backend") {
        this.options.markUnsupported(bridge, result.backendGeneration);
      }
      if (!result) await purgeQueue.defer(binding, "relay unsettled", "defer", "unavailable", true);
      return true;
    } catch (error) {
      if (binding)
        await purgeQueue.defer(binding, "relay unavailable", "defer", "unavailable", true);
      warn("hub: queued purge dispatch failed: " + String(error));
      return false;
    } finally {
      if (occupiedRelay) this.activeRelays--;
      this.inflight.delete(id);
      if ((occupiedRelay || deferred) && this.pending) this.kick();
    }
  }

  private async dispatch(
    intents: readonly PurgeIntent[],
    allowIncubation: boolean,
  ): Promise<boolean> {
    let index = 0;
    let changed = false;
    const workers = Math.min(Math.max(0, RELAY_LIMIT - this.activeRelays), intents.length);
    await Promise.all(
      Array.from({ length: workers }, async () => {
        while (!this.stopping && index < intents.length && this.activeRelays < RELAY_LIMIT) {
          if (await this.dispatchOne(intents[index++]!, allowIncubation)) changed = true;
        }
      }),
    );
    return changed;
  }

  async request(workspacePath: string, rawIds?: readonly string[]) {
    const skipped = new Map<string, string>();
    const rows: PurgeTaskSnapshot[] = [];
    const overflowIds: string[] = [];
    let wholeWorkspaceOverflow: PurgeTaskSnapshot[] = [];
    if (rawIds) {
      const ids = [...new Set(rawIds)];
      for (const id of ids.slice(0, PURGE_REQUEST_CAP)) {
        const check = await verifyUniqueTaskWorkspace(id, workspacePath, this.options.dbPath);
        if (check.status === "unavailable") return null;
        if (check.status === "ok") rows.push(check);
        else skipped.set(id, check.status);
      }
      overflowIds.push(...ids.slice(PURGE_REQUEST_CAP));
    } else {
      const snapshot = await snapshotWorkspaceTasks(workspacePath, this.options.dbPath);
      if (snapshot.status === "unavailable") return null;
      for (const row of snapshot.rows) {
        if (!row.uniquelyOwned) skipped.set(row.taskId, "attribution_conflict");
        else if (!isPurgeSessionId(row.taskId)) skipped.set(row.taskId, "invalid sessionId");
        else rows.push(row);
      }
      wholeWorkspaceOverflow = rows.splice(PURGE_REQUEST_CAP);
      overflowIds.push(...wholeWorkspaceOverflow.map((row) => row.taskId));
    }
    for (const id of overflowIds) skipped.set(id, "purge request cap (" + PURGE_REQUEST_CAP + ")");
    const enqueued = await purgeQueue.enqueue(workspacePath, rows);
    if (enqueued.kind !== "ok") return null;
    const { requestId, intents } = enqueued.value;
    let deletedTasks = 0;
    let projectionDeferred = false;
    if (intents.length) {
      const pending = intents.filter(
        (row) => !row.projection_applied && ["queued", "claiming"].includes(row.state),
      );
      const projected = await markTasksPurgeQueued(
        pending.map((row) => ({
          taskId: row.session_id,
          createdAt: row.snapshot_created_at,
          updatedAt: row.snapshot_updated_at!,
        })),
        workspacePath,
        this.options.dbPath,
      );
      const results = pending.map((intent) => ({
        intentId: intent.intent_id,
        result: projected.get(intent.session_id)!,
      }));
      for (const [id, result] of projected) {
        if (result.status === "committed") deletedTasks++;
        else if (result.status === "unavailable") projectionDeferred = true;
        else if (result.status === "attribution_conflict") skipped.set(id, result.status);
      }
      if (results.length && (await purgeQueue.recordProjections(results)).kind !== "ok") {
        projectionDeferred = true;
      }
      for (let at = 0; at < wholeWorkspaceOverflow.length; at += PURGE_REQUEST_CAP) {
        const count = await softDeleteSnapshotRows(
          wholeWorkspaceOverflow.slice(at, at + PURGE_REQUEST_CAP),
          workspacePath,
          this.options.dbPath,
        );
        if (count === null) projectionDeferred = true;
        else deletedTasks += count;
      }
      this.pending = true;
      // Only immediate, already-online work is awaited by this response. A
      // quiet hub incubates offline projects from its durable scheduler.
      if (!projectionDeferred) await this.dispatch(intents, false);
      this.kick();
    }

    const purged: string[] = [];
    const queuedIds: string[] = [];
    const statuses = intents.length ? await purgeQueue.status(undefined, requestId) : undefined;
    const byId = new Map(statuses?.kind === "ok" ? statuses.value.map((s) => [s.intentId, s]) : []);
    for (const intent of intents) {
      const state = byId.get(intent.intent_id);
      if (state?.state === "completed" || state?.state === "cleanup_pending") {
        purged.push(intent.session_id);
      } else if (state && ["terminal", "blocked", "gave_up"].includes(state.state)) {
        skipped.set(intent.session_id, state.lastError ?? state.state);
      } else {
        queuedIds.push(intent.session_id);
        skipped.set(intent.session_id, "queued for background purge");
      }
    }
    return {
      ok: true,
      requestId,
      deletedTasks,
      purged,
      queued: queuedIds.length,
      queuedIds,
      skipped: [...skipped].map(([id, reason]) => ({ id, reason })),
      ...(overflowIds.length > 0 && { overflowIds }),
      ...(projectionDeferred && { warning: "some index projections could not be applied" }),
    };
  }
}
