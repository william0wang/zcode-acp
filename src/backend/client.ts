/**
 * ZCode subprocess client: the zcode dialect over the shared JSON-RPC transport.
 *
 * The ZCode app-server is launched as a subprocess (`zcode app-server --stdio`)
 * speaking line-delimited JSON over stdio. It deliberately omits the `jsonrpc`
 * field (its strict validator rejects it — see AGENTS.md), and pushes events
 * via the `session/event` notification plus `state.updated` settings patches.
 *
 * The generic transport (read-loop multiplexer, pending-request map, watchdog,
 * process-group lifecycle) lives in {@link JsonRpcChild}; this class only
 * supplies the zcode dialect.
 */

import { readReplyLanguage } from "../config/reply-language.js";
import { log } from "../utils.js";
import { backendCapabilities, type BackendCapabilities, type ServerRequest } from "./adapter.js";
import { JsonRpcChild } from "./jsonrpc-child.js";
import type { ZcodeEvent, ZcodeLifecycleSnapshot } from "./types.js";

// The generic wire vocabulary (ServerRequest, EventListener) lives in
// adapter.ts now; re-exported here so existing `backend/client.js` import
// paths keep working.
export type { EventListener, ServerRequest } from "./adapter.js";

export class ZcodeBackend extends JsonRpcChild {
  readonly capabilities: BackendCapabilities = backendCapabilities("zcode");

  /**
   * Arrival-time responder for `interaction/requestProviderRuntimeHeaders`.
   * The backend asks before EVERY model request on a zhipu-account provider,
   * and a request that lands while no turn loop is polling the server-request
   * queue (compact's internal turn, session/goal set, any backend-owned
   * generation) dies at the backend's 180s cap as "Captcha verification
   * request timed out" — auto-compact silently failed that way (observed
   * 2026-09-19). Wired by ZcodeAcpServer.ensureBackend to the coding-plan key
   * answer; returning false falls back to queueing (turn-loop handling).
   */
  providerRuntimeHeadersResponder?: (id: number, params: Record<string, unknown>) => boolean;
  /**
   * Arrival-time responder for `interaction/requestOfficialMcpAuthHeaders`.
   * Official cloud MCP servers (e.g. tianyancha, zcode-site) ask the host for
   * the official JWT identity headers at connect, discovery, and tool-call
   * time — the request can arrive during session init or outside any turn
   * poll window, so it must be answered the moment the frame lands.
   */
  officialMcpAuthHeadersResponder?: (
    id: number | string,
    params: Record<string, unknown>,
  ) => boolean;
  /**
   * Arrival-time responder for `interaction/requestCredentialCipher`.
   * When the credential store is v2-encrypted (`enc:v2:os:` / `enc:v2:env:`),
   * the backend delegates encrypt/decrypt to its host before model requests —
   * including background subagents, `session_title`, and internal turns that
   * run outside an active foreground turn loop or while a held prompt waits on
   * subagent work. Answering at frame arrival prevents untimeouted cipher RPCs
   * from stalling those requests.
   */
  credentialCipherResponder?: (id: number | string, params: Record<string, unknown>) => boolean;
  /**
   * Arrival-time hook for compact terminal states. `session/compact` runs its
   * internal turn in the background and NEVER reports failure on the RPC —
   * the outcome only surfaces as a `state.updated` notification whose reason
   * is one of `session_compacted` / `session_compact_cancelled` /
   * `session_compact_failed` (source: server-operations.ts
   * `runCompactTurnInBackground` → `afterStateMutation`). Wired by
   * ZcodeAcpServer.ensureBackend to record per-session outcomes so compact()
   * can report real failure instead of assuming success from the RPC ack.
   */
  onCompactOutcome?: (sessionId: string, reason: string) => void;
  /**
   * Push hook for `session/lifecycle/changed` (app-server >= 0.17.1): a
   * standalone notification carrying the full resident-runtime snapshot. Wired
   * by ZcodeAcpServer.ensureBackend into the backend-loaded stamps — a
   * resident eviction becomes visible the moment it happens instead of at the
   * next TTL boundary.
   */
  onLifecycleChanged?: (snapshot: ZcodeLifecycleSnapshot) => void;
  /**
   * Arrival-time hook for `v4/conversation/frame` — the v4 conversation
   * topic's snapshots and key-level patches (queue, routing, control, …).
   * Wired by ZcodeAcpServer.ensureBackend into the V2 queue tracker
   * (src/v2/queue.ts); nothing else consumes these frames.
   */
  onV4Frame?: (params: unknown) => void;
  /** Arrival-time hook for the backend's startup progress frames (ADR-0039 B4 loading state). */
  onStartupProgress?: (method: string, params: Record<string, unknown>) => void;

  /**
   * Value for `agentAlwaysBackgroundEnabled` in the runtime-preferences reply;
   * undefined = omit the key. 4.0 defaults an OMITTED key to true (every Agent
   * call goes background; the result arrives in a backend-owned follow-up
   * turn), but the bridge cannot yet run follow-up turns inside a prompt, so
   * 4.0 bundles pin this to false. Pre-4.0 schemas are `.strict()` with NO such
   * key — sending it there fails session create with "Unrecognized key".
   */
  agentAlwaysBackgroundEnabled?: boolean;

  /**
   * Value for `memoryEnabled` in the runtime-preferences reply; undefined =
   * false (the long-standing default — the desktop host gates this feature
   * itself, so a bridge must opt in uninvited). true hands the session the
   * auto-memory (MEMORY.md recall/save) desktop sessions get (#423). The key
   * itself predates 4.0 — every schema the bridge serves accepts it.
   */
  memoryEnabled?: boolean;

  constructor(argv: string[], env: NodeJS.ProcessEnv, sanitizeWatchdog = false) {
    super({
      argv,
      env,
      sanitizeWatchdog,
      name: "zcode",
      logLabel: "zcode app-server",
      cliLabel: "zcode CLI",
      binEnvVar: "ZCODE_BIN",
    });
  }

  protected handleNotification(method: string, params: Record<string, unknown>): void {
    if (method === "session/event") {
      this.dispatchEvent(params as unknown as ZcodeEvent);
      return;
    }
    if (method === "state.updated") {
      // Session settings changed (model/mode/thoughtLevel switch, incl.
      // mid-turn). The params carry the authoritative full settings patch:
      //   { patch: {mode, model, thoughtLevel, …}, reason, revision, sessionId }
      // Wrap as a ZcodeEvent so it flows through the same listener pipeline.
      const reason = typeof params["reason"] === "string" ? params["reason"] : "";
      if (
        (reason === "session_compacted" ||
          reason === "session_compact_failed" ||
          reason === "session_compact_cancelled") &&
        params["sessionId"] !== undefined
      ) {
        this.onCompactOutcome?.(String(params["sessionId"]), reason);
      }
      const ev: ZcodeEvent = {
        sessionId: String(params.sessionId ?? ""),
        seq: 0,
        type: "state.updated",
        payload: params,
      };
      this.dispatchEvent(ev);
      return;
    }
    if (method === "session/lifecycle/changed") {
      // Params ARE the snapshot; validate the identity fields before
      // forwarding so a malformed push cannot poison the stamp bookkeeping.
      const snap = params as unknown as ZcodeLifecycleSnapshot;
      if (typeof snap.sessionId === "string" && typeof snap.state === "string") {
        this.onLifecycleChanged?.(snap);
      }
      return;
    }
    if (method === "interaction/providerRuntimeHeadersCancelled") {
      // The backend aborted a pending runtime-headers refresh (turn cancel,
      // 180s cap). Our responder answers at frame arrival, so the reply is
      // already out and there is nothing to un-answer — acknowledge only.
      log(`provider runtime headers ask cancelled by backend: ${JSON.stringify(params)}`);
      return;
    }
    if (method === "v4/conversation/frame") {
      this.onV4Frame?.(params);
      return;
    }
    if (
      method === "startup/storageState" ||
      method === "plugins/operationProgress" ||
      method === "startup/pluginsDegraded"
    ) {
      this.onStartupProgress?.(method, params);
      return;
    }
    // Other notifications are currently ignored (process/resourceSample, …).
  }

  protected handleServerRequest(req: ServerRequest): boolean {
    if (req.method === "session/requestRuntimePreferences") {
      // Newer app-servers block `session/create` until this handshake is
      // answered. Reply with defaults — no editor interaction needed.
      // Keep askUserQuestionAutoResolutionEnabled false so AskUserQuestion
      // still flows through the bridge's interaction path instead of being
      // auto-resolved server-side. Without this reply, create hangs.
      log(`backend: auto-replying ${req.method} (id=${String(req.id)}) with default preferences`);
      this.sendReply(req.id, {
        nativeSearchEnhancementsEnabled: false,
        memoryEnabled: this.memoryEnabled === true,
        askUserQuestionAutoResolutionEnabled: false,
        ...(this.agentAlwaysBackgroundEnabled !== undefined
          ? { agentAlwaysBackgroundEnabled: this.agentAlwaysBackgroundEnabled }
          : {}),
      });
      return true;
    }
    if (req.method === "session/readReplyLanguage") {
      // The CLI asks before EVERY input-attachment collection on main turns;
      // the desktop host answers from memory. Read + reply off the shared
      // reader loop so disk IO never blocks it (same reasoning as the
      // providerRuntimeHeadersResponder wiring in server.ts). A failed read
      // only skips one announcement upstream — never affects the turn.
      log(`backend: auto-replying ${req.method} (id=${String(req.id)})`);
      setImmediate(() => {
        const language = readReplyLanguage();
        try {
          this.sendReply(req.id, { language });
        } catch {
          /* backend gone — nothing to answer */
        }
      });
      return true;
    }
    if (
      req.method === "interaction/requestProviderRuntimeHeaders" &&
      this.providerRuntimeHeadersResponder?.(
        req.id as number,
        req.params as Record<string, unknown>,
      )
    ) {
      // Answered at arrival — see providerRuntimeHeadersResponder. This is
      // what keeps compact's internal model turn alive outside any turn loop.
      return true;
    }
    if (
      req.method === "interaction/requestOfficialMcpAuthHeaders" &&
      this.officialMcpAuthHeadersResponder?.(req.id, req.params as Record<string, unknown>)
    ) {
      // Answer official MCP identity-header requests at frame arrival so
      // plugin connect and tool discovery never stall.
      return true;
    }
    if (
      req.method === "interaction/requestCredentialCipher" &&
      this.credentialCipherResponder?.(req.id, req.params as Record<string, unknown>)
    ) {
      // Answer credential-cipher requests at frame arrival so background
      // subagents, session_title, and internal turns never stall waiting on a
      // turn loop to drain serverRequests.
      return true;
    }
    return false;
  }
}
