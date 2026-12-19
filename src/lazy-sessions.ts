/**
 * Durable alias store for lazy `session/new` placeholders.
 *
 * `session/new` returns a placeholder id with no backend session behind it
 * (the real `session/create` is deferred to first use). The editor stores this
 * placeholder and may resume it later — including after a bridge restart, when
 * the in-memory `pendingSessions`/`sessionMap` are gone. Without a durable
 * record, `session/resume` then fails with "Session not found".
 *
 * This module keeps a tiny JSON file (`~/.zcode/v2/acp-lazy-sessions.json`,
 * next to tasks-index.sqlite) mapping acp_sid → { cwd, zcodeSid?, createdAt }:
 *   - `rememberLazySession` — written at session/new (no zcodeSid yet);
 *   - `recordMaterializedSession` — updated once the placeholder materializes;
 *   - `lookupLazySession` — lets resume/load/ensureRealSession recover a
 *     placeholder from a previous bridge lifetime.
 *
 * Best-effort side-channel like tasks-index: failures are logged and swallowed
 * so a store problem never breaks session/new or first use. NEVER-USED
 * placeholders older than 30 days are pruned on load — the real session stays
 * reachable via session/list after that, only the unused alias expires.
 * Materialized records never expire: their alias is the only link from the
 * editor's thread id to the backend session.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import process from "node:process";

import { warn, zcodeHomeDir } from "./utils.js";

/** Placeholder alias record persisted in the store. */
export interface LazySessionRecord {
  cwd: string;
  /** Backend session id once the placeholder materialized (absent = never used). */
  zcodeSid?: string;
  createdAt: number;
  /**
   * Last model/thought choice the user set through this bridge (config
   * spelling, e.g. "providerId\modelId"). The backend's own per-session
   * selection entry can be LOST (session_entry has a session FK; setModel
   * before the first prompt hits FOREIGN KEY — source: the row is only
   * created at first input), and a resumed session then silently reverts to
   * the workspace default. Re-applied after every resume (see
   * reassertModelChoice in handlers/session.ts). `at` arbitrates recovery:
   * several aliases can record choices for the SAME backend session
   * (editor + phone attach), so ensureRealSession re-seeds newer-wins.
   */
  modelChoice?: { model?: string; thought?: string; at?: number };
  /**
   * The model `currentValue` the pending menu advertised at session/new (the
   * projection the create-path pin makes true — see ensureRealSession). A
   * bridge restart between session/new and first use re-hydrates the pending
   * entry from this record, and without it the pin would silently skip.
   */
  advertisedModel?: string;
}

/** Store file lives next to config.json / tasks-index.sqlite under ~/.zcode/v2/. */
const STORE_FILENAME = "acp-lazy-sessions.json";

/** NEVER-USED placeholders expire after 30 days; materialized records never do. */
const TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** Resolved at call time so tests can stub HOME/ZCODE_HOME without re-importing. */
function storePath(): string {
  return path.join(zcodeHomeDir(), "v2", STORE_FILENAME);
}

/** Parse and validate the table. No side effects — never rewrites the file. */
function readTable(): { kept: Record<string, LazySessionRecord>; pruned: boolean } {
  // Alias ids are opaque keys, including "__proto__" and "constructor".
  const kept = Object.create(null) as Record<string, LazySessionRecord>;
  try {
    const p = storePath();
    if (!existsSync(p)) return { kept, pruned: false };
    const raw = JSON.parse(readFileSync(p, "utf8")) as Record<string, LazySessionRecord | null>;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { kept, pruned: false };
    const now = Date.now();
    let pruned = false;
    for (const [acpSid, rec] of Object.entries(raw)) {
      if (!rec || typeof rec !== "object" || Array.isArray(rec)) continue;
      if (typeof rec.cwd !== "string" || !rec.cwd.trim()) continue;
      // A damaged backend id must never turn a used alias into a fresh session.
      if (rec.zcodeSid !== undefined) {
        if (typeof rec.zcodeSid !== "string" || !rec.zcodeSid.trim()) continue;
      } else if (!Number.isFinite(rec.createdAt)) continue;

      // TTL applies to NEVER-USED placeholders only. A materialized record
      // (zcodeSid set) is the sole durable link between the editor's thread
      // id and the backend session — pruning it orphans a session the
      // backend still happily resumes, and the prune-on-read persist below
      // makes that loss permanent on first touch (observed: every thread
      // older than the 30-day TTL failed with "alias lost" in Zed).
      if (!rec.zcodeSid && now - rec.createdAt > TTL_MS) {
        pruned = true;
        continue;
      }
      kept[acpSid] = rec;
    }
    return { kept, pruned };
  } catch (e) {
    warn(
      `lazy-sessions: store read failed ` +
        `(${e instanceof Error ? e.message : String(e)}) — placeholder aliases unavailable`,
    );
    return { kept, pruned: false };
  }
}

/**
 * Overwrite the store file atomically. Failures are logged, never thrown.
 *
 * Several bridge processes (editor + serve + tests) share this file with
 * no lock; a torn direct write corrupts the JSON, and the next reader treats
 * corruption as an empty table — permanently wiping every alias. The
 * write-then-rename leaves readers with either the old or the new file.
 */
function persist(table: Record<string, LazySessionRecord>): void {
  try {
    const p = storePath();
    const dir = path.dirname(p);
    mkdirSync(dir, { recursive: true });
    const tmp = `${p}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(table, null, 2));
    renameSync(tmp, p);
    sweepStaleTmp(dir, p);
  } catch (e) {
    // warn, not gated log: this store is an idle thread's only recovery path,
    // so a silent write failure must be visible in stderr.
    warn(`lazy-sessions: store write failed (${e instanceof Error ? e.message : String(e)})`);
  }
}

/** Stale atomic-write leftovers older than this are swept on the next persist. */
const TMP_MAX_AGE_MS = 60 * 60 * 1000;

/**
 * Remove leftover `.tmp-*` siblings a crashed writer never renamed away. The
 * 1h age guard keeps a concurrently-writing process's microsecond-lived tmp
 * untouched; the sweep runs only from persist, so readers pay nothing.
 */
function sweepStaleTmp(dir: string, storeFile: string): void {
  try {
    const prefix = `${path.basename(storeFile)}.tmp-`;
    const cutoff = Date.now() - TMP_MAX_AGE_MS;
    for (const entry of readdirSync(dir)) {
      if (!entry.startsWith(prefix)) continue;
      const full = path.join(dir, entry);
      try {
        if (statSync(full).mtimeMs < cutoff) unlinkSync(full);
      } catch {
        // a racing removal or vanished file is fine — best-effort
      }
    }
  } catch {
    // best-effort — the sweep must never fail a persist
  }
}

/** Read the store, pruning expired records (persisting the survivors). */
function loadRecords(): Record<string, LazySessionRecord> {
  const { kept, pruned } = readTable();
  if (pruned) persist(kept);
  return kept;
}

/** Record a new placeholder at session/new (no backend session yet). */
export function rememberLazySession(acpSid: string, cwd: string): void {
  // Merge over a FRESH disk read at write time: persisting a stale snapshot
  // silently drops records a concurrent bridge process just added.
  const { kept } = readTable();
  persist({ ...kept, [acpSid]: { cwd, createdAt: Date.now() } });
}

/** Persist the pending menu's advertised model so a restart's recovery can re-pin it. */
export function recordAdvertisedModel(acpSid: string, model: string): void {
  const { kept } = readTable();
  const existing = kept[acpSid];
  if (!existing || existing.advertisedModel === model) return;
  persist({ ...kept, [acpSid]: { ...existing, advertisedModel: model } });
}

/** Attach the backend session id once the placeholder materializes. */
export function recordMaterializedSession(acpSid: string, zcodeSid: string, cwd: string): void {
  const { kept } = readTable();
  const existing = kept[acpSid];
  if (existing?.zcodeSid === zcodeSid) return;
  persist({
    ...kept,
    [acpSid]: {
      cwd: existing?.cwd ?? cwd,
      zcodeSid,
      createdAt: existing?.createdAt ?? Date.now(),
      ...(existing?.modelChoice ? { modelChoice: existing.modelChoice } : {}),
    },
  });
}

/** Merge a model/thought choice patch into an existing record (merge-write). */
export function recordModelChoice(
  acpSid: string,
  patch: { model?: string; thought?: string; at?: number },
): void {
  const { kept } = readTable();
  const existing = kept[acpSid];
  // Unknown alias (foreign session / never a placeholder) — in-memory only.
  if (!existing) return;
  const merged = { ...(existing.modelChoice ?? {}), ...patch };
  // Dedupe on the meaningful fields only — `at` always moves, it must not
  // defeat the skip. An explicit EMPTY value (thought reset) still counts
  // as a change: "" overwrites the stale level here AND in the re-assert.
  const prev = existing.modelChoice;
  if (prev && prev.model === merged.model && prev.thought === merged.thought) return;
  persist({
    ...kept,
    [acpSid]: { ...existing, modelChoice: { ...merged, at: patch.at ?? Date.now() } },
  });
}

/**
 * Freshest model/thought choice recorded for a BACKEND session across every
 * alias. One backend session can hold several acpSids (an editor tab plus a
 * phone attachment, or an adopted conversation), each recording its own
 * switches — recovering through a STALE alias must not resurrect a choice a
 * fresher alias already replaced. Max-`at` wins; ties keep the first seen.
 */
export function lookupModelChoiceByZcodeSid(zcodeSid: string): LazySessionRecord["modelChoice"] {
  let best: LazySessionRecord["modelChoice"];
  for (const rec of Object.values(loadRecords())) {
    if (rec.zcodeSid !== zcodeSid) continue;
    // Ignore damaged choices here so their aliases still resolve.
    const choice = rec.modelChoice;
    if (!choice || (choice.model === undefined && choice.thought === undefined)) continue;
    if (choice.model !== undefined && typeof choice.model !== "string") continue;
    if (choice.thought !== undefined && typeof choice.thought !== "string") continue;
    if (!Number.isFinite(choice.at ?? 0)) continue;
    if (!best || (choice.at ?? 0) > (best.at ?? 0)) best = choice;
  }
  return best;
}

/** Look up a placeholder alias (undefined = unknown to this bridge and store). */
export function lookupLazySession(acpSid: string): LazySessionRecord | undefined {
  return loadRecords()[acpSid];
}

/** Read-only lookup of raw backend IDs for a legacy bridge's advertised aliases. */
export function resolveMaterializedSessionIds(acpSids: readonly string[]): string[] | null {
  try {
    const table = JSON.parse(readFileSync(storePath(), "utf8")) as Record<
      string,
      Partial<LazySessionRecord> | null
    > | null;
    if (!table || typeof table !== "object" || Array.isArray(table)) return null;
    return acpSids.flatMap((id) => {
      const raw = Object.hasOwn(table, id) ? table[id]?.zcodeSid : undefined;
      return typeof raw === "string" && raw ? [raw] : [];
    });
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : null;
  }
}

/**
 * Every attachable ACP alias indexed by backend session id (newest record
 * wins). Run-history rows carry the BACKEND id as parentSessionId; this index
 * is what makes an editor-launched run addressable from the app (open session
 * / resume) even after a bridge restart emptied the in-memory map.
 */
export function loadAliasesByZcodeSid(): Map<string, string> {
  const newest = new Map<string, { acpSid: string; createdAt: number }>();
  for (const [acpSid, rec] of Object.entries(loadRecords())) {
    if (!rec.zcodeSid) continue;
    const created = Number.isFinite(rec.createdAt) ? rec.createdAt : 0;
    const prev = newest.get(rec.zcodeSid);
    if (!prev || created > prev.createdAt) newest.set(rec.zcodeSid, { acpSid, createdAt: created });
  }
  return new Map([...newest.entries()].map(([sid, v]) => [sid, v.acpSid]));
}
