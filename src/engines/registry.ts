/**
 * Engine registry (ADR-0040): the backend kinds a bridge can serve.
 *
 * Two built-ins — `zcode` (the ZCode Bridge, the default) and `antigravity`
 * (`agy acp`) — plus any number of user-declared `custom:<id>` engines in
 * `~/.config/zcode-acp/config.json`. Read live on every lookup: the hub is a
 * detached daemon, so adding an engine must not need a restart. Zed's
 * `external_agents` directory is deliberately NOT scanned (ADR-0040 §4).
 */

import { loadUserConfig } from "../config/user-config.js";
import { warn } from "../utils.js";

export const ZCODE_KIND = "zcode";
export const ANTIGRAVITY_KIND = "antigravity";
const CUSTOM_PREFIX = "custom:";

/** Custom engine id: a lower-case identifier, safe as a CLI token and a filename. */
export const CUSTOM_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** How to launch one upstream ACP v1 stdio agent. */
export interface EngineSpawn {
  command: string;
  args: string[];
  env: Record<string, string>;
}

/** One backend kind: how to name, locate and launch it. */
export interface EngineProfile {
  readonly kind: string;
  readonly label: string;
  readonly builtin: boolean;
  /**
   * Launch line of the upstream agent. Null for the ZCode engine — its
   * backend layer spawns the app-server itself, never from a profile.
   */
  readonly spawn: EngineSpawn | null;
}

export interface EngineRegistry {
  readonly profiles: ReadonlyMap<string, EngineProfile>;
  /** Config entries that were refused, with the reason (diagnostics; never fatal). */
  readonly rejected: ReadonlyArray<{ id: string; reason: string }>;
  get(kind: string): EngineProfile | undefined;
  kinds(): string[];
}

/** Env var spellings of `--backend <kind>` (same name as the ADR-0023 seam). */
export const BACKEND_ENV = "ZCODE_ACP_BACKEND";

/** A relay bridge serves every kind but the ZCode one. */
export function isRelayKind(kind: string): boolean {
  return kind !== ZCODE_KIND;
}

/** The id half of a `custom:<id>` kind, undefined for any other kind. */
export function customIdOf(kind: string): string | undefined {
  return kind.startsWith(CUSTOM_PREFIX) ? kind.slice(CUSTOM_PREFIX.length) : undefined;
}

/**
 * The key a session is stored and deduped under. The ZCode engine keeps the
 * bare id — every record written before a second engine existed is one, and a
 * bridge older than this function must still read what a newer one writes —
 * and every other engine prefixes its kind, so two engines' id spaces never
 * meet in one store.
 */
export function sessionKey(backendKind: string, sessionId: string): string {
  return backendKind === ZCODE_KIND ? sessionId : `${backendKind}:${sessionId}`;
}

/** True when `kind` names an engine of the live config (a request's routing target). */
export function isKnownEngineKind(kind: string): boolean {
  return loadEngineRegistry().get(kind) !== undefined;
}

/**
 * The backend kind a bridge should run: the `--backend` flag, else
 * `ZCODE_ACP_BACKEND`, else `zcode`. Blank values read as unset.
 */
export function resolveBackendKind(
  flagged: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const flaggedKind = flagged?.trim();
  if (flaggedKind) return flaggedKind;
  const fromEnv = (env[BACKEND_ENV] ?? "").trim();
  return fromEnv || ZCODE_KIND;
}

const ZCODE_PROFILE: EngineProfile = {
  kind: ZCODE_KIND,
  label: "ZCode",
  builtin: true,
  spawn: null,
};

const ANTIGRAVITY_DEFAULT: EngineSpawn = { command: "agy", args: ["acp"], env: {} };

/**
 * Load every engine from the live user config. Invalid custom entries are
 * warned about and skipped — one bad entry never disables the others.
 */
export function loadEngineRegistry(env: NodeJS.ProcessEnv = process.env): EngineRegistry {
  const backends = loadUserConfig(env).backends;
  const rejected: Array<{ id: string; reason: string }> = [];
  const profiles = new Map<string, EngineProfile>([[ZCODE_KIND, ZCODE_PROFILE]]);

  const antigravity = backends?.antigravity;
  profiles.set(ANTIGRAVITY_KIND, {
    kind: ANTIGRAVITY_KIND,
    label: "Antigravity",
    builtin: true,
    spawn: {
      command: antigravity?.command ?? ANTIGRAVITY_DEFAULT.command,
      args: antigravity?.args ?? ANTIGRAVITY_DEFAULT.args,
      env: antigravity?.env ?? ANTIGRAVITY_DEFAULT.env,
    },
  });

  for (const entry of backends?.custom ?? []) {
    const id = entry.id;
    const refuse = (reason: string): void => {
      warn(`engines: custom engine ${JSON.stringify(id)} ignored — ${reason}`);
      rejected.push({ id, reason });
    };
    if (!CUSTOM_ID_RE.test(id)) {
      refuse(`id must match ${CUSTOM_ID_RE.source}`);
      continue;
    }
    if (id === ZCODE_KIND || id === ANTIGRAVITY_KIND) {
      refuse("the id is reserved for a built-in engine");
      continue;
    }
    const kind = `${CUSTOM_PREFIX}${id}`;
    if (profiles.has(kind)) {
      refuse("duplicate id");
      continue;
    }
    profiles.set(kind, {
      kind,
      label: entry.label ?? id,
      builtin: false,
      spawn: { command: entry.command, args: entry.args ?? [], env: entry.env ?? {} },
    });
  }

  return {
    profiles,
    rejected,
    get: (kind) => profiles.get(kind),
    kinds: () => [...profiles.keys()],
  };
}
