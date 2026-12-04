/**
 * Engine probe (ADR-0040): one throwaway `initialize` against an engine's
 * upstream agent, so a settings surface can show whether an engine is
 * installed, signed in and reachable. No auth is orchestrated — a `-32000`
 * surfaces verbatim as a warning, any other failure as an error.
 *
 * Probes are cached per launch line (a config edit changes the key) until
 * `force` or {@link clearEngineProbeCache}.
 */

import type { UpstreamCapabilities } from "./capabilities.js";
import { upstreamCapabilitiesOf } from "./capabilities.js";
import type { EngineProfile } from "./registry.js";
import {
  describeUpstreamError,
  type LaunchFn,
  launchUpstream,
  type UpstreamHandle,
  type UpstreamResult,
} from "../relay/upstream.js";

/**
 * `ready` answers the handshake; `warning` is the agent asking for something
 * the user must arrange (credentials); `error` is everything else.
 */
export type EngineProbeStatus = "ready" | "warning" | "error";

export interface EngineProbe {
  kind: string;
  label: string;
  builtin: boolean;
  probe: {
    status: EngineProbeStatus;
    /** Upstream agent version, when the handshake answered. */
    version?: string;
    /** Verbatim diagnostic for a warning or an error. */
    message?: string;
    checkedAt: number;
  };
  /** The Capability Contract once the handshake answered, else null. */
  capabilities: UpstreamCapabilities | null;
}

/** External binaries may cold-start slowly (first-run setup, language servers). */
export const ENGINE_HANDSHAKE_TIMEOUT_MS = 45_000;

export interface ProbeOptions {
  /** Skip and replace the cached verdict. */
  force?: boolean;
  /** Base environment for the spawn (tests bypass the login-shell probe). */
  env?: NodeJS.ProcessEnv;
  /** Launcher override for tests. */
  launch?: LaunchFn;
}

const cache = new Map<string, EngineProbe>();
/** One running probe per launch line: two settings reads must not spawn the agent twice. */
const inflight = new Map<string, Promise<EngineProbe>>();
/**
 * The probe whose verdict owns each launch line's cache slot — the newest
 * started. A probe that began before a "look again" may finish, but it
 * describes the launch line as it was, so it never lands its verdict over a
 * newer one. Ownership is per launch line: refreshing one engine says nothing
 * about another engine's probe still in flight.
 */
const owners = new Map<string, object>();

/** Forget every cached verdict (the settings refresh endpoint). */
export function clearEngineProbeCache(): void {
  cache.clear();
  // Every probe still running began before this look: none of it writes.
  owners.clear();
}

function cacheKey(profile: EngineProfile): string {
  const spawn = profile.spawn;
  return spawn ? `${profile.kind}|${spawn.command}|${spawn.args.join(" ")}` : profile.kind;
}

/**
 * Probe one engine. Never throws: every failure is the probe's verdict.
 */
export function probeEngine(
  profile: EngineProfile,
  options: ProbeOptions = {},
): Promise<EngineProbe> {
  const key = cacheKey(profile);
  // A forced probe is the user's "look again, now": it never joins a probe
  // that started before the ask, and it takes over the launch line's cache slot.
  if (!options.force) {
    const cached = cache.get(key);
    if (cached) return Promise.resolve(cached);
    const running = inflight.get(key);
    if (running) return running;
  }
  const owner = {};
  owners.set(key, owner);
  const probe = runProbe(profile, key, options, owner).finally(() => {
    if (inflight.get(key) === probe) inflight.delete(key);
  });
  inflight.set(key, probe);
  return probe;
}

async function runProbe(
  profile: EngineProfile,
  key: string,
  options: ProbeOptions,
  owner: object,
): Promise<EngineProbe> {
  const settle = (
    status: EngineProbeStatus,
    extra: { version?: string; message?: string; capabilities?: UpstreamCapabilities } = {},
  ): EngineProbe => {
    const probe: EngineProbe = {
      kind: profile.kind,
      label: profile.label,
      builtin: profile.builtin,
      probe: { status, checkedAt: Date.now(), ...extra },
      capabilities: extra.capabilities ?? null,
    };
    if (owners.get(key) === owner) cache.set(key, probe);
    return probe;
  };

  if (!profile.spawn) {
    return settle("ready", { message: "built-in ZCode engine — no upstream agent to probe" });
  }

  let upstream: UpstreamHandle;
  try {
    upstream = await (options.launch ?? launchUpstream)(profile, { env: options.env });
  } catch (e) {
    return settle("error", { message: e instanceof Error ? e.message : String(e) });
  }
  // The real transport never rejects a request — it answers with an error —
  // but a probe must not be able to throw whatever the handle does.
  let result: UpstreamResult;
  try {
    result = await upstream.initialize(ENGINE_HANDSHAKE_TIMEOUT_MS);
  } catch (e) {
    result = {
      ok: false,
      error: { code: -32603, message: e instanceof Error ? e.message : String(e) },
    };
  } finally {
    await upstream.close().catch(() => undefined);
  }
  if (!result.ok) {
    if (result.transportError) {
      return settle("error", {
        message: `handshake timed out after ${ENGINE_HANDSHAKE_TIMEOUT_MS}ms`,
      });
    }
    // Credentials are the user's to arrange locally; the agent's own wording
    // says what it wants.
    return settle(result.error.code === -32000 ? "warning" : "error", {
      message: describeUpstreamError(result),
    });
  }
  const capabilities = upstreamCapabilitiesOf(result.result);
  return settle("ready", { version: capabilities.agentInfo?.version, capabilities });
}
