/**
 * Upstream link of a Relay Bridge (ADR-0040): one external ACP v1 stdio
 * agent, driven over the shared stdio JSON-RPC transport (`JsonRpcChild`:
 * own process group, SIGKILL watchdog, stderr tail) and exposed as a
 * schema-free JSON-RPC client.
 *
 * Deliberately NOT the SDK's V1 `ClientApp`: its built-in session-update
 * router validates every `session/update` against the V1 schema and drops
 * what it cannot parse — measured on SDK 2.12.0, `state_update`,
 * `replay_complete` and any unknown `sessionUpdate` kind never reach a
 * handler. A relay for arbitrary agents must pass those through.
 */

import type { BackendCapabilities, ServerRequest } from "../backend/adapter.js";
import { JsonRpcChild } from "../backend/jsonrpc-child.js";
import type { ZcodeResponse } from "../backend/types.js";
import type { EngineProfile, EngineSpawn } from "../engines/registry.js";
import { envWithLoginShell } from "../remote/login-shell-env.js";
import { AGENT_INFO, withoutBridgePlumbing } from "../utils.js";

/** A JSON-RPC error as the upstream reported it (or as the transport failed). */
export interface UpstreamError {
  code: number;
  message: string;
  data?: unknown;
}

export type UpstreamResult =
  { ok: true; result: unknown } | { ok: false; error: UpstreamError; transportError?: boolean };

/** A server→client request from the upstream; the relay owes it exactly one reply. */
export interface UpstreamRequest {
  id: number | string;
  method: string;
  params: Record<string, unknown>;
}

/** The surface the relay and the engine probe use. */
export interface UpstreamHandle {
  readonly isDead: boolean;
  /** Every upstream notification, unparsed. */
  onNotification?: (method: string, params: Record<string, unknown>) => void;
  /** Every upstream server→client request; the relay owes each exactly one reply. */
  onRequest?: (request: UpstreamRequest) => void;
  /** The upstream's process went away. */
  onReaderDead?: () => void;
  initialize(timeoutMs: number): Promise<UpstreamResult>;
  call(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<UpstreamResult>;
  notify(method: string, params?: Record<string, unknown>): void;
  reply(id: number | string, result: unknown): void;
  replyError(id: number | string, error: UpstreamError): void;
  close(): Promise<void>;
}

/**
 * A relay upstream runs its own tools under its own permission rules: nothing
 * in the backend-adapter capability table applies. The table is a required
 * member of the shared transport's adapter contract, hence all-false.
 */
const RELAY_UPSTREAM_CAPABILITIES: BackendCapabilities = Object.freeze({
  fork: false,
  compact: false,
  autoCompact: false,
  modes: false,
  plans: false,
  elicitation: false,
  sandbox: false,
  mcpListing: false,
  streaming: false,
  image: false,
  drain: false,
  resumeIdempotent: false,
  settings: false,
  workflowCommands: false,
  workflowRoutes: false,
  backendRestart: false,
  bootResumeHandshake: false,
  quota: false,
});

/** Default wait for one upstream call; a prompt turn gets its own, much larger, bound. */
export const UPSTREAM_CALL_TIMEOUT_MS = 30_000;

function toResult(response: ZcodeResponse): UpstreamResult {
  const error = response.error;
  if (!error) return { ok: true, result: response.result };
  const code =
    typeof error.code === "number"
      ? error.code
      : typeof error.code === "string" && /^-?\d+$/u.test(error.code)
        ? Number(error.code)
        : -32603;
  // JSON-RPC's `error.data` rides along verbatim (clients read error details
  // off it); the shared response type simply does not name the field.
  const data = (error as { data?: unknown }).data;
  return {
    ok: false,
    error: {
      code,
      message: error.message || "upstream error",
      ...(data !== undefined ? { data } : {}),
    },
    ...(response.transportError ? { transportError: true } : {}),
  };
}

/** One upstream error string for logs, notices and probe messages. */
export function describeUpstreamError(result: UpstreamResult): string {
  return result.ok ? "ok" : `[${result.error.code}] ${result.error.message}`;
}

export class AcpUpstream extends JsonRpcChild implements UpstreamHandle {
  readonly capabilities = RELAY_UPSTREAM_CAPABILITIES;
  /**
   * A strict JSON-RPC peer never echoes `method` on a response, and its own
   * request ids may equal ours: a frame with both is ITS request. One that
   * also carries `result` or `error` is our answer whatever it echoes.
   */
  protected readonly responseMayCarryMethod = false;
  /** Every upstream notification, unparsed. */
  onNotification?: (method: string, params: Record<string, unknown>) => void;
  /** Every upstream server→client request; unanswered requests get -32601. */
  onRequest?: (request: UpstreamRequest) => void;
  private requestCounter = 1;

  constructor(opts: { spawn: EngineSpawn; env: NodeJS.ProcessEnv; kind: string; label: string }) {
    super({
      argv: [opts.spawn.command, ...opts.spawn.args],
      env: opts.env,
      name: opts.kind,
      logLabel: `relay upstream ${opts.label} (${opts.spawn.command})`,
      cliLabel: `${opts.label} agent`,
      binEnvVar: "`backends.<kind>.command` in ~/.config/zcode-acp/config.json",
    });
  }

  /**
   * ACP v1 handshake. The relay declares no client-hosted `fs` / `terminal`:
   * the upstream runs its own tools (ADR-0040 §5). What it does declare is
   * what it forwards to its V2 clients, who need no capability for it on that
   * face: form elicitation, the compaction lifecycle and fork cursors — the
   * spec lets an upstream send each only to a client that said so. A V1
   * connection on the relay's other side gets a form or a cursor only when
   * it said so itself, and a compaction as the row when it said so, as text
   * otherwise (`shapedFor`, `RelayInteractions.forward`).
   */
  initialize(timeoutMs: number): Promise<UpstreamResult> {
    return this.call(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          elicitation: { form: {} },
          session: { compaction: {}, cursors: {} },
        },
        clientInfo: { name: AGENT_INFO.name, version: AGENT_INFO.version },
      },
      timeoutMs,
    );
  }

  async call(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = UPSTREAM_CALL_TIMEOUT_MS,
  ): Promise<UpstreamResult> {
    // Low id range; the shared transport reserves the high range for its own
    // fire-and-forget sends.
    const response = await this.request(this.requestCounter++, method, params, timeoutMs);
    if (response.error && !response.transportError && this.isDead) {
      // The transport's generic "reader exited" hides the useful part — for a
      // missing binary that is the install hint.
      return {
        ok: false,
        error: {
          code: -32603,
          message: `upstream agent is gone (${this.deathReason ?? "reader exited"})`,
        },
      };
    }
    return toResult(response);
  }

  reply(id: number | string, result: unknown): void {
    this.sendReply(id, result);
  }

  replyError(id: number | string, error: UpstreamError): void {
    this.sendError(id, error.code, error.message);
  }

  protected handleNotification(method: string, params: Record<string, unknown>): void {
    this.onNotification?.(method, params);
  }

  protected handleServerRequest(request: ServerRequest): boolean {
    if (this.onRequest) {
      this.onRequest({
        id: request.id,
        method: request.method,
        params: (request.params ?? {}) as Record<string, unknown>,
      });
    } else {
      // Nobody will ever answer: refuse at once rather than leave the upstream waiting.
      this.sendError(request.id, -32601, `method not found: ${request.method}`);
    }
    return true; // consumed — the relay replies itself, nothing queues
  }

  /** Standard JSON-RPC 2.0 framing (the zcode backend's bare frames are the exception). */
  protected decorateOutbound(msg: Record<string, unknown>): Record<string, unknown> {
    return { jsonrpc: "2.0", ...msg };
  }
}

export interface LaunchOptions {
  /** Base environment; defaults to this process's completed through the login shell. */
  env?: NodeJS.ProcessEnv;
}

/**
 * Spawn an engine's upstream agent. The environment is the bridge's own,
 * completed the way the ZCode backend's is (login-shell PATH union), with the
 * profile's `env` on top — and without the bridge's `ZCODE_ACP_*` plumbing:
 * a third-party agent runs its own tools under this env, and a hub-incubated
 * bridge's remote token must not be readable there. `options.env` bypasses
 * the shell probe (tests); the strip applies to both.
 */
export async function launchUpstream(
  profile: EngineProfile,
  options: LaunchOptions = {},
): Promise<AcpUpstream> {
  if (!profile.spawn) throw new Error(`engine "${profile.kind}" has no upstream agent to launch`);
  const spawn = profile.spawn;
  const base = { ...(options.env ?? process.env), ...spawn.env };
  const env = withoutBridgePlumbing(options.env ? base : await envWithLoginShell(base));
  return new AcpUpstream({ spawn, env, kind: profile.kind, label: profile.label });
}

/** The launcher's signature; the relay's test seam accepts anything shaped like it. */
export type LaunchFn = (profile: EngineProfile, options?: LaunchOptions) => Promise<UpstreamHandle>;
