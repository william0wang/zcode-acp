import { describe, expect, it, beforeEach } from "vitest";

import { purgeQueue, type QueuedPurgeRequest } from "../src/remote/purge-queue.js";
import {
  markTasksPurgeQueued,
  snapshotWorkspaceTasks,
  softDeleteSnapshotRows,
} from "../src/tasks-index.js";
import {
  barrier,
  DatabaseSync,
  enqueue,
  indexPath,
  intentRow,
  makeDue,
  resetPurgeFixture,
  seedTask,
  sidecarPath,
  sqlite,
  taskRow,
  value,
  workspace,
} from "./purge-fixture.js";

beforeEach(resetPurgeFixture);

async function setup(id = "root") {
  seedTask(id);
  const {
    intents: [intent],
    requestId,
  } = await enqueue([id]);
  const rows = await markTasksPurgeQueued(
    [{ taskId: id, createdAt: 10, updatedAt: 100 }],
    workspace,
  );
  value(
    await purgeQueue.recordProjections([{ intentId: intent!.intent_id, result: rows.get(id)! }]),
  );
  return { id: intent!.intent_id, requestId };
}

async function admit(id: string, ids = ["root"], binding?: QueuedPurgeRequest) {
  const claim = binding ?? value(await purgeQueue.claim(id));
  const current = value(await purgeQueue.beginDispatch(workspace, claim));
  const admitted = value(
    await purgeQueue.admitExecute(
      claim,
      current.active_attempt_op_id,
      {
        ids,
        revision: "r1",
        identities: [],
      },
      () => true,
      () => false,
    ),
  );
  return { claim, attempt: admitted.active_attempt_op_id! };
}

describe("durable purge queue", () => {
  it("installs only the three queue tables with WAL and schema version 2", async () => {
    await setup();
    sqlite(sidecarPath, (db) => {
      expect(db.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
      expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 2 });
      expect(
        db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all(),
      ).toEqual(
        ["active_purge_locks", "purge_intents", "purge_request_intents"].map((name) => ({ name })),
      );
    });
  });

  it("rolls back the entire batch, including mappings, when a later insert fails", async () => {
    value(await purgeQueue.schedule());
    sqlite(sidecarPath, (db) =>
      db.exec(
        "CREATE TRIGGER reject_second BEFORE INSERT ON purge_intents WHEN new.session_id='fail' " +
          "BEGIN SELECT raise(ABORT,'fixture failure'); END;",
      ),
    );
    const result = await purgeQueue.enqueue(workspace, [
      { taskId: "first", createdAt: 1, updatedAt: 1 },
      { taskId: "fail", createdAt: 1, updatedAt: 1 },
    ]);
    expect(result.kind).toBe("store_unavailable");
    expect(value(await purgeQueue.status(undefined, undefined, true))).toEqual([]);
    sqlite(sidecarPath, (db) => {
      expect(db.prepare("SELECT count(*) AS n FROM purge_request_intents").get()?.["n"]).toBe(0);
    });
  });

  it("soft-deletes overflow only when the captured row still exists unchanged", async () => {
    for (const id of ["keep", "modified", "replacement"]) seedTask(id);
    const snapshot = await snapshotWorkspaceTasks(workspace);
    if (snapshot.status !== "ok") throw new Error(snapshot.error);
    seedTask("new");
    sqlite(indexPath, (db) =>
      db.exec(
        "UPDATE tasks SET updated_at=101 WHERE task_id='modified';" +
          "UPDATE tasks SET created_at=11 WHERE task_id='replacement'",
      ),
    );
    expect(await softDeleteSnapshotRows(snapshot.rows, workspace)).toBe(1);
    expect(taskRow("keep")).toMatchObject({ deleted: 1, archived: 0 });
    for (const id of ["modified", "replacement", "new"])
      expect(taskRow(id)).toMatchObject({ deleted: 0 });
  });

  it("does not project a queued tombstone onto a row restored with an older update time", async () => {
    seedTask("root", workspace, { updatedAt: 99 });
    const result = await markTasksPurgeQueued(
      [{ taskId: "root", createdAt: 10, updatedAt: 100 }],
      workspace,
    );
    expect(result.get("root")).toEqual({ status: "attribution_conflict" });
    expect(taskRow("root")).toMatchObject({ deleted: 0, archived: 0, updated_at: 99 });
  });

  it("merges requests, then archives a settled row and still resolves all old request IDs", async () => {
    const { id, requestId } = await setup();
    const merged = await enqueue(["root"]);
    expect(merged.intents[0]!.intent_id).toBe(id);
    const claim = value(await purgeQueue.claim(id));
    value(await purgeQueue.defer(claim, "session updated after purge was recorded", "blocked"));
    const fresh = await enqueue(["root"]);
    expect(fresh.intents[0]!.intent_id).not.toBe(id);
    for (const key of [requestId, merged.requestId]) {
      expect(value(await purgeQueue.status(undefined, key))).toEqual([
        expect.objectContaining({
          intentId: id,
          state: "blocked",
          archivedAt: expect.any(Number),
          requestIds: expect.arrayContaining([requestId, merged.requestId]),
        }),
      ]);
    }
    expect(value(await purgeQueue.status())).toEqual([
      expect.objectContaining({ intentId: fresh.intents[0]!.intent_id, state: "queued" }),
    ]);
  });

  it("fences overlapping SIDs atomically and retains the barrier until cleanup completes", async () => {
    const left = await setup();
    const right = await setup("other");
    const leftAttempt = await admit(left.id, ["root", "alias"]);
    const rightClaim = value(await purgeQueue.claim(right.id));
    value(await purgeQueue.beginDispatch(workspace, rightClaim));
    expect(
      await purgeQueue.admitExecute(
        rightClaim,
        null,
        {
          ids: ["other", "alias"],
          revision: "rv",
          identities: [],
        },
        () => true,
        () => false,
      ),
    ).toMatchObject({ kind: "superseded", currentState: "deferred" });
    expect(barrier(right.id)).toEqual([]);
    value(
      await purgeQueue.settleExecute(leftAttempt.claim, leftAttempt.attempt, { kind: "completed" }),
    );
    expect(barrier(left.id)).toHaveLength(2);
    value(await purgeQueue.finishCleanup(leftAttempt.claim, "temporary", true));
    expect(intentRow(left.id).state).toBe("cleanup_pending");
    expect(barrier(left.id).every((row) => row["lock_phase"] === "cleanup_pending")).toBe(true);
    makeDue(left.id);
    const cleanup = value(await purgeQueue.claim(left.id));
    value(await purgeQueue.finishCleanup(cleanup, "identity_changed: alias", false));
    expect(intentRow(left.id)).toMatchObject({
      state: "completed",
      cleanup_warning: "identity_changed: alias",
    });
    expect(barrier(left.id)).toEqual([]);
  });

  it("distinguishes database contention and retries a durable settlement", async () => {
    const { id } = await setup();
    const { claim, attempt } = await admit(id);
    const held = new DatabaseSync(sidecarPath);
    held.exec("BEGIN IMMEDIATE");
    try {
      expect(await purgeQueue.settleExecute(claim, attempt, { kind: "completed" })).toMatchObject({
        kind: "lock_busy",
        retryAfterMs: expect.any(Number),
      });
      const settle = purgeQueue.settleExecute(claim, attempt, { kind: "completed" });
      const unlock = setTimeout(() => held.exec("COMMIT"), 80);
      try {
        expect(await settle).toMatchObject({ kind: "ok" });
      } finally {
        clearTimeout(unlock);
      }
    } finally {
      held.close();
    }
    expect(intentRow(id).state).toBe("cleanup_pending");
  });

  it("keeps deferred attempts free and refunds a proven revision refusal", async () => {
    const { id } = await setup();
    const claim = value(await purgeQueue.claim(id));
    value(await purgeQueue.defer(claim, "preview failed"));
    expect(intentRow(id)).toMatchObject({ execute_attempts: 0, defer_count: 1, state: "queued" });
    makeDue(id);
    const attempt = await admit(id);
    value(
      await purgeQueue.settleExecute(attempt.claim, attempt.attempt, {
        kind: "refused",
        reason: "revision-mismatch",
      }),
    );
    expect(intentRow(id)).toMatchObject({ execute_attempts: 0, state: "queued" });
    expect(barrier(id)).toEqual([]);
    makeDue(id);
    expect((await admit(id)).attempt).not.toBe(attempt.attempt);
  });

  it("charges six receipt attempts, then re-arms the held entry on an explicit request", async () => {
    const { id } = await setup();
    const attempts = new Set<string>();
    for (let i = 0; i < 6; i++) {
      makeDue(id);
      const { claim, attempt } = await admit(id);
      attempts.add(attempt);
      value(
        await purgeQueue.settleExecute(claim, attempt, {
          kind: "incomplete",
          receipt: { remaining: ["artifact"], operationId: attempt },
          reason: "incomplete",
        }),
      );
      expect(intentRow(id)).toMatchObject({
        state: i < 5 ? "incomplete_retry" : "gave_up",
        execute_attempts: i + 1,
        receipt_json: expect.stringContaining(attempt),
      });
    }
    expect(attempts.size).toBe(6);
    expect(barrier(id)).toEqual([{ session_id: "root", lock_phase: "unresolved_receipt" }]);
    const merged = await enqueue(["root"]);
    expect(merged.intents[0]!.intent_id).toBe(id);
    // Same entry, same barrier, a fresh budget: nothing was re-sent by the request.
    expect(intentRow(id)).toMatchObject({
      state: "reconciling",
      execute_attempts: 0,
      recon_attempts: 0,
      receipt_json: expect.any(String),
    });
    expect(barrier(id)).toEqual([{ session_id: "root", lock_phase: "reconciling" }]);
    expect(value(await purgeQueue.status(undefined, merged.requestId))).toMatchObject([
      { state: "reconciling", hasActiveBarrier: true, executeAttempts: 0 },
    ]);
  });

  it("fences stale executing callbacks and retains the barrier after ten inconclusive previews", async () => {
    const { id } = await setup();
    const { claim, attempt } = await admit(id, ["root", "alias"]);
    for (let i = 0; i < 10; i++) {
      makeDue(id);
      const recovery = value(await purgeQueue.claim(id));
      expect(await purgeQueue.settleExecute(claim, attempt, { kind: "completed" })).toMatchObject({
        kind: "superseded",
      });
      value(await purgeQueue.beginDispatch(workspace, recovery));
      value(await purgeQueue.settleRecovery(recovery, attempt, "inconclusive", "not-found"));
      expect(barrier(id)).toHaveLength(2);
    }
    expect(intentRow(id)).toMatchObject({
      state: "gave_up",
      recon_attempts: 10,
      execute_attempts: 1,
    });
  });

  it("schedules claim expiry and stale executing without discarding an admitted attempt", async () => {
    const { id } = await setup();
    const { id: expiring } = await setup("expired");
    sqlite(sidecarPath, (db) =>
      db.prepare("UPDATE purge_intents SET expires_at=0 WHERE intent_id=?").run(expiring),
    );
    const claim = value(await purgeQueue.claim(id));
    expect(value(await purgeQueue.schedule())).toMatchObject({
      due: [],
      next: intentRow(id).claim_expires_at,
    });
    expect(intentRow(expiring).state).toBe("gave_up");
    makeDue(id);
    const renewed = value(await purgeQueue.claim(id));
    expect(renewed.claimToken).not.toBe(claim.claimToken);
    expect(await purgeQueue.beginDispatch(workspace, claim)).toMatchObject({ kind: "superseded" });
    await admit(id, undefined, renewed);
    expect(value(await purgeQueue.schedule())).toMatchObject({
      due: [],
      next: intentRow(id).claimed_at! + 60_000,
    });
    makeDue(id);
    expect(value(await purgeQueue.schedule()).due.map((row) => row.intent_id)).toEqual([id]);
    expect(taskRow("expired")).toMatchObject({ deleted: 1, archived: 0 });
  });

  it("un-retires only the eligible incarnation changed by a never-admitted request", async () => {
    const first = await setup("restore");
    const rebuilt = await setup("rebuilt");
    const repeated = await setup("repeated");
    seedTask("archived");
    sqlite(indexPath, (db) => db.exec("UPDATE tasks SET archived=1 WHERE task_id='archived'"));
    const archived = await enqueue(["archived"]);
    const original = archived.intents[0]!;
    const rows = await markTasksPurgeQueued(
      [{ taskId: "archived", createdAt: 10, updatedAt: 100 }],
      workspace,
    );
    value(
      await purgeQueue.recordProjections([
        { intentId: original.intent_id, result: rows.get("archived")! },
      ]),
    );
    await enqueue(["repeated"]);
    sqlite(indexPath, (db) => db.exec("UPDATE tasks SET updated_at=101 WHERE task_id='rebuilt'"));
    sqlite(sidecarPath, (db) => {
      const expire = db.prepare("UPDATE purge_intents SET expires_at=0 WHERE intent_id=?");
      for (const id of [first.id, rebuilt.id, repeated.id, original.intent_id]) expire.run(id);
    });
    value(await purgeQueue.schedule());
    expect(taskRow("restore")).toMatchObject({ deleted: 1, archived: 0 });
    // Requested twice: the repeated request does not keep its tombstone.
    expect(taskRow("repeated")).toMatchObject({ deleted: 1, archived: 0 });
    for (const id of ["rebuilt", "archived"]) {
      expect(taskRow(id)).toMatchObject({ deleted: 1, archived: 1 });
    }
  });

  it("un-retires a tombstone whose only execute was refused before admission", async () => {
    const { id } = await setup("refused");
    makeDue(id);
    const attempt = await admit(id, ["refused"]);
    value(
      await purgeQueue.settleExecute(attempt.claim, attempt.attempt, {
        kind: "refused",
        reason: "running",
      }),
    );
    expect(intentRow(id)).toMatchObject({ state: "queued", execute_attempts: 0 });
    expect(barrier(id)).toEqual([]);
    expect(taskRow("refused")).toMatchObject({ deleted: 1, archived: 1 });
    makeDue(id);
    value(await purgeQueue.cancelDisarmed(value(await purgeQueue.claim(id)), () => false));
    expect(intentRow(id)).toMatchObject({ state: "terminal", restore_pending: 1 });
    value(await purgeQueue.schedule());
    expect(taskRow("refused")).toMatchObject({ deleted: 1, archived: 0 });
  });

  it("migrates existing v1 executing records without claiming their RPC returned", async () => {
    const { id } = await setup();
    const { attempt } = await admit(id);
    sqlite(sidecarPath, (db) => {
      for (const name of [
        "rpc_id",
        "rpc_finished",
        "rpc_process_json",
        "legacy_proof_json",
        "projection_retired_by_purge",
        "restore_pending",
      ]) {
        db.exec("ALTER TABLE purge_intents DROP COLUMN " + name);
      }
      db.exec("PRAGMA user_version=1");
    });
    makeDue(id);
    const claim = value(await purgeQueue.claim(id));
    const row = value(await purgeQueue.beginDispatch(workspace, claim));
    expect(row).toMatchObject({
      state: "reconciling",
      rpc_id: null,
      rpc_finished: 0,
      active_attempt_op_id: attempt,
    });
    expect(
      await purgeQueue.admitExecute(
        claim,
        attempt,
        {
          ids: ["root"],
          identities: [],
          revision: "r1",
          replay: true,
        },
        () => true,
        () => false,
      ),
    ).toMatchObject({ kind: "superseded" });
    expect(barrier(id)).toHaveLength(1);
  });

  it("stops overdue receipt retries and releases overdue index cleanup only after proven deletion", async () => {
    const incomplete = await setup("incomplete");
    const done = await setup("gone");
    const a = await admit(incomplete.id, ["incomplete"]);
    const b = await admit(done.id, ["gone"]);
    value(
      await purgeQueue.settleExecute(a.claim, a.attempt, {
        kind: "incomplete",
        reason: "files remain",
        receipt: { sessionId: "incomplete" },
      }),
    );
    value(await purgeQueue.settleExecute(b.claim, b.attempt, { kind: "completed" }));
    sqlite(sidecarPath, (db) =>
      db.exec("UPDATE purge_intents SET expires_at=0, next_eligible_at=0, claim_expires_at=0"),
    );
    value(await purgeQueue.schedule());
    expect(intentRow(incomplete.id)).toMatchObject({
      state: "gave_up",
      last_error: "expired_admission",
    });
    expect(barrier(incomplete.id)).toHaveLength(1);
    expect(intentRow(done.id)).toMatchObject({
      state: "completed",
      cleanup_warning: "cleanup time limit reached",
    });
    expect(barrier(done.id)).toEqual([]);
    expect(taskRow("gone")).toMatchObject({ archived: 1, deleted: 1 });
  });

  it("does not un-retire an expired child while a different root still holds its SID", async () => {
    const root = await setup("root");
    const child = await setup("child");
    const admitted = await admit(root.id, ["root", "child"]);
    sqlite(sidecarPath, (db) =>
      db.prepare("UPDATE purge_intents SET expires_at=0 WHERE intent_id=?").run(child.id),
    );
    value(await purgeQueue.schedule());
    expect(taskRow("child")).toMatchObject({ deleted: 1, archived: 1 });
    value(
      await purgeQueue.settleExecute(admitted.claim, admitted.attempt, {
        kind: "refused",
        reason: "busy",
      }),
    );
    value(await purgeQueue.schedule());
    expect(taskRow("child")).toMatchObject({ deleted: 1, archived: 0 });
  });
});
