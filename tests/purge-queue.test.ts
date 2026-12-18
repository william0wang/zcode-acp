import { describe, expect, it, beforeEach } from "vitest";

import { purgeQueue, type QueuedPurgeRequest } from "../src/remote/purge-queue.js";
import { markTasksPurgeQueued } from "../src/tasks-index.js";
import {
  barrier,
  enqueue,
  intentRow,
  makeDue,
  resetPurgeFixture,
  seedTask,
  sidecarPath,
  sqlite,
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
});
