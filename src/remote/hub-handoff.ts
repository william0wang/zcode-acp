/**
 * Registry handoff across a hub restart (the self-upgrade respawn).
 *
 * The hub's instance registry is in-memory and rebuilt from bridge
 * heartbeats — one every 10s (HEARTBEAT_MS, endpoint.ts). A restart therefore
 * opens a window of up to one heartbeat in which the successor knows none of
 * the bridges that are alive and well, and a client reconnecting inside that
 * window (it is back within about a second) finds its instance gone, concludes
 * the bridge died and re-incubates: the conversation is resumed on a SECOND
 * bridge while the first keeps running its turn (observed live 2026-12-04 —
 * two sessions moved, both in-flight turns orphaned).
 *
 * The outgoing hub therefore writes the registry down before it lets go of the
 * port, and the successor reads it back before it serves a request. An entry
 * whose bridge did not survive is dropped at read time (pid liveness); the
 * rest live under the ordinary heartbeat TTL, so a bridge that never
 * re-registers is pruned like any other.
 *
 * Same durability rules as the other stores under ~/.zcode/v2: a tiny JSON
 * file, temp+rename, best-effort — a failed write or read only costs the
 * pre-handoff behaviour. One file per hub port, so a second hub (and the test
 * suite) never reads another's.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

import { warn, zcodeHomeDir } from "../utils.js";

/** Older than this, a leftover describes a restart whose successor never came up. */
export const HUB_HANDOFF_MAX_AGE_MS = 30_000;

/** What the successor needs to re-seed its registry: `InstanceEntry` minus the hub-private fields. */
export interface HubHandoffInstance {
  id: string;
  port: number;
  pid: number;
  startedAt: number;
  workspace: string;
  /** Validated by the hub (`validSessions`), not here. */
  sessions: unknown;
  origin: "editor" | "serve";
  backendKind: string;
  nonce?: string;
  tuiPid?: number;
  version?: string;
  codeFingerprint?: string;
  queuedPurgeVersion?: number;
  queuedPurgeBackendGeneration?: number;
  unsupportedQueuedPurgeGeneration?: number;
  purgeLiveSessionIds?: string[];
}

export function queuedPurgeCapability(
  raw: Record<string, unknown>,
  backendKind: string,
): Pick<
  HubHandoffInstance,
  "queuedPurgeVersion" | "queuedPurgeBackendGeneration" | "purgeLiveSessionIds"
> {
  const version = raw.queuedPurgeVersion;
  const generation = raw.queuedPurgeBackendGeneration;
  if (
    backendKind !== "zcode" ||
    typeof version !== "number" ||
    !Number.isSafeInteger(version) ||
    version < 1
  ) {
    return {};
  }
  return {
    queuedPurgeVersion: version,
    ...(Array.isArray(raw.purgeLiveSessionIds) && {
      purgeLiveSessionIds: raw.purgeLiveSessionIds.filter(
        (id): id is string => typeof id === "string",
      ),
    }),
    ...(typeof generation === "number" &&
      Number.isSafeInteger(generation) &&
      generation >= 0 && {
        queuedPurgeBackendGeneration: generation,
      }),
  };
}

interface HubHandoffFile {
  writtenAt: number;
  instances: unknown;
}

/** Resolved at call time so tests can stub HOME/ZCODE_HOME without re-importing. */
function handoffPath(port: number): string {
  return path.join(zcodeHomeDir(), "v2", `acp-hub-handoff-${port}.json`);
}

function isAlive(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    // Signal 0 probes liveness only. EPERM (another user's process) is not a
    // bridge this hub ever registered: its bridges are its own user's.
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Write the registry for the successor. Returns the number of instances
 * handed off — 0 when there is nothing to hand off or the write failed.
 */
export function writeHubHandoff(port: number, instances: readonly HubHandoffInstance[]): number {
  const file = handoffPath(port);
  try {
    // Nothing alive means nothing a successor must know: clear a leftover
    // rather than leave it for a later hub to misread.
    if (instances.length === 0) {
      rmSync(file, { force: true });
      return 0;
    }
    mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    writeFileSync(
      tmp,
      JSON.stringify({ writtenAt: Date.now(), instances } satisfies HubHandoffFile),
    );
    renameSync(tmp, file);
    return instances.length;
  } catch (e) {
    warn(
      `hub: registry handoff write failed (${e instanceof Error ? e.message : String(e)}) — ` +
        "the next hub starts with an empty registry; bridges re-register on their next heartbeat",
    );
    return 0;
  }
}

function asInstance(raw: unknown): HubHandoffInstance | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || !r.id) return null;
  if (typeof r.port !== "number" || !(r.port >= 1 && r.port <= 65535)) return null;
  if (typeof r.startedAt !== "number" || !Number.isFinite(r.startedAt)) return null;
  if (typeof r.workspace !== "string") return null;
  if (r.origin !== "editor" && r.origin !== "serve") return null;
  if (typeof r.backendKind !== "string" || !r.backendKind) return null;
  return {
    id: r.id,
    port: r.port,
    pid: typeof r.pid === "number" ? r.pid : 0,
    startedAt: r.startedAt,
    workspace: r.workspace,
    sessions: r.sessions,
    origin: r.origin,
    backendKind: r.backendKind,
    ...(typeof r.nonce === "string" && r.nonce ? { nonce: r.nonce } : {}),
    ...(typeof r.tuiPid === "number" && Number.isInteger(r.tuiPid) && r.tuiPid > 1
      ? { tuiPid: r.tuiPid }
      : {}),
    ...(typeof r.version === "string" ? { version: r.version } : {}),
    ...(typeof r.codeFingerprint === "string" ? { codeFingerprint: r.codeFingerprint } : {}),
    ...queuedPurgeCapability(r, r.backendKind),
    ...(typeof r.unsupportedQueuedPurgeGeneration === "number" &&
      Number.isSafeInteger(r.unsupportedQueuedPurgeGeneration) &&
      r.unsupportedQueuedPurgeGeneration >= 0 && {
        unsupportedQueuedPurgeGeneration: r.unsupportedQueuedPurgeGeneration,
      }),
  };
}

/**
 * Read AND delete the predecessor's registry — one successor consumes it.
 * Only instances whose bridge is still alive come back; anything else (no
 * file, stale, unreadable) reads as an empty registry.
 */
export function takeHubHandoff(port: number, now = Date.now()): HubHandoffInstance[] {
  const file = handoffPath(port);
  let parsed: unknown = null;
  try {
    if (existsSync(file)) parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    // unreadable or corrupt — nothing to restore
  }
  try {
    rmSync(file, { force: true });
  } catch {
    // a leftover nobody could read goes stale on its own
  }
  if (typeof parsed !== "object" || parsed === null) return [];
  const { writtenAt, instances } = parsed as { writtenAt?: unknown; instances?: unknown };
  if (typeof writtenAt !== "number" || now - writtenAt > HUB_HANDOFF_MAX_AGE_MS) return [];
  if (!Array.isArray(instances)) return [];
  return instances
    .map(asInstance)
    .filter((i): i is HubHandoffInstance => i !== null && isAlive(i.pid));
}
