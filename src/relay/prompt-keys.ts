import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import process from "node:process";

import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";

import { withFileLock } from "../settings/file-lock.js";
import { warn, zcodeHomeDir } from "../utils.js";

const STORE_FILENAME = "acp-relay-prompt-keys.json";
const KEYS_PER_SESSION = 200;

type Table = Record<string, Record<string, v2.PromptResponse>>;

function storePath(): string {
  return path.join(zcodeHomeDir(), "v2", STORE_FILENAME);
}

function emptyTable(): Table {
  return Object.create(null) as Table;
}

function readTable(): Table {
  try {
    const file = storePath();
    if (!existsSync(file)) return emptyTable();
    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return emptyTable();
    const table = emptyTable();
    for (const [scope, values] of Object.entries(raw)) {
      if (typeof values !== "object" || values === null || Array.isArray(values)) continue;
      const keys = Object.create(null) as Record<string, v2.PromptResponse>;
      for (const [key, response] of Object.entries(values)) {
        if (
          typeof response === "object" &&
          response !== null &&
          typeof (response as Record<string, unknown>)["messageId"] === "string"
        ) {
          keys[key] = response as v2.PromptResponse;
        }
      }
      table[scope] = keys;
    }
    return table;
  } catch {
    return emptyTable();
  }
}

function syncStoreDirectory(): void {
  if (process.platform === "win32") return;
  const dir = openSync(path.dirname(storePath()), "r");
  try {
    fsyncSync(dir);
  } finally {
    closeSync(dir);
  }
}

function persist(table: Table): void {
  try {
    const file = storePath();
    mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`;
    const fd = openSync(temp, "w");
    try {
      writeFileSync(fd, JSON.stringify(table, null, 2));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, file);
    syncStoreDirectory();
  } catch (error) {
    warn(
      `relay-prompt-keys: store write failed (${error instanceof Error ? error.message : String(error)})`,
    );
  }
}

export async function getOrCreateRelayPromptResponse(
  scope: string,
  key: string,
  create: () => v2.PromptResponse | undefined,
): Promise<v2.PromptResponse | undefined> {
  let response: v2.PromptResponse | undefined;
  let createAttempted = false;
  try {
    await withFileLock(storePath(), async () => {
      // Re-read inside the lock so concurrent bridges observe and merge the latest key table.
      const table = readTable();
      const keys = table[scope] ?? (Object.create(null) as Record<string, v2.PromptResponse>);
      response = keys[key];
      if (response) return;

      createAttempted = true;
      response = create();
      if (!response) return;
      keys[key] = response;
      const names = Object.keys(keys);
      for (const stale of names.slice(0, Math.max(0, names.length - KEYS_PER_SESSION))) {
        delete keys[stale];
      }
      table[scope] = keys;
      persist(table);
    });
  } catch (error) {
    warn(
      `relay-prompt-keys: store write failed (${error instanceof Error ? error.message : String(error)})`,
    );
    if (createAttempted && response === undefined) throw error;
  }
  if (createAttempted) return response;
  if (response) return response;
  // If storage or locking failed, still honor this request; the documented
  // best-effort durability means a later retry can be treated as new.
  return create();
}
