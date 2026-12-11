import { mkdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { DatabaseSync as SQLite } from "node:sqlite";

import {
  type PurgeIntent,
  purgeQueue,
  type StoreMutationResult,
} from "../src/remote/purge-queue.js";
import { type PurgeTaskSnapshot, verifyUniqueTaskWorkspace } from "../src/tasks-index.js";
import { ZCODE_CREDS_PATH } from "../src/utils.js";

export const { DatabaseSync } = createRequire(import.meta.url)(
  "node:sqlite",
) as typeof import("node:sqlite");
export const indexPath = path.join(path.dirname(ZCODE_CREDS_PATH), "tasks-index.sqlite");
export const sidecarPath = path.join(path.dirname(indexPath), "acp-purge-queue.sqlite");
export const archivePath = path.join(path.dirname(indexPath), "acp-archived-sessions.json");
export const workspace = process.cwd();

export function sqlite<T>(file: string, action: (db: SQLite) => T): T {
  const db = new DatabaseSync(file);
  try {
    return action(db);
  } finally {
    db.close();
  }
}

export function resetPurgeFixture(): void {
  for (const file of [
    archivePath,
    indexPath,
    sidecarPath,
    sidecarPath + "-wal",
    sidecarPath + "-shm",
  ]) {
    rmSync(file, { force: true });
  }
  mkdirSync(path.dirname(indexPath), { recursive: true });
  sqlite(indexPath, (db) =>
    db.exec(
      "CREATE TABLE tasks (workspace_key TEXT, workspace_path TEXT, workspace_identity TEXT, task_id TEXT," +
        "title TEXT, task_status TEXT, provider TEXT, mode TEXT, model TEXT, created_at INTEGER, updated_at INTEGER," +
        "unread_at INTEGER, pinned INTEGER, archived INTEGER DEFAULT 0, deleted INTEGER DEFAULT 0," +
        "title_overridden INTEGER, meta_json TEXT, searchable_text TEXT, PRIMARY KEY (workspace_key,task_id))",
    ),
  );
}

export function seedTask(
  id: string,
  ws = workspace,
  opts: { updatedAt?: number; createdAt?: number; deleted?: number; key?: string } = {},
) {
  sqlite(indexPath, (db) =>
    db
      .prepare(
        "INSERT INTO tasks (task_id,workspace_path,workspace_key,created_at,updated_at,deleted) VALUES (?,?,?,?,?,?)",
      )
      .run(id, ws, opts.key ?? ws, opts.createdAt ?? 10, opts.updatedAt ?? 100, opts.deleted ?? 0),
  );
}

export function taskRow(id: string) {
  return sqlite(indexPath, (db) =>
    db.prepare("SELECT deleted,archived,created_at,updated_at FROM tasks WHERE task_id=?").get(id),
  );
}

export function value<T>(result: StoreMutationResult<T>): T {
  if (result.kind !== "ok") throw new Error(JSON.stringify(result));
  return result.value;
}

export async function enqueue(ids: string[], ws = workspace) {
  const rows: PurgeTaskSnapshot[] = [];
  for (const id of ids) {
    const row = await verifyUniqueTaskWorkspace(id, ws);
    if (row.status !== "ok") throw new Error(JSON.stringify(row));
    rows.push(row);
  }
  return value(await purgeQueue.enqueue(ws, rows));
}

export function intentRow(id: string): PurgeIntent {
  return sqlite(sidecarPath, (db) =>
    db.prepare("SELECT * FROM purge_intents WHERE intent_id=?").get(id),
  ) as unknown as PurgeIntent;
}

export function makeDue(id: string): void {
  sqlite(sidecarPath, (db) =>
    db
      .prepare(
        "UPDATE purge_intents SET next_eligible_at=0, claim_expires_at=0, claimed_at=0 WHERE intent_id=?",
      )
      .run(id),
  );
}

export function barrier(id: string) {
  return sqlite(sidecarPath, (db) =>
    db
      .prepare(
        "SELECT session_id,lock_phase FROM active_purge_locks WHERE intent_id=? ORDER BY session_id",
      )
      .all(id),
  );
}
