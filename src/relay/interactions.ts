/**
 * Upstream asks of a Relay Bridge (ADR-0040): the upstream agent's
 * `session/request_permission` and `elicitation/create` requests, forwarded
 * to the attached V2 clients through the shared ClientRegistry race — every
 * client is asked, the first answer wins, losers are dismissed by the SDK's
 * own cancellation. The registry's V2 handle projects the request onto the
 * V2 wire on the way out (a permission request gains its required `title`
 * and `subject`).
 *
 * Offline hold (the `handlers/server-requests.ts` §6 contract): when no
 * client can answer, the ask stays pending instead of declining — the turn
 * waits for a reconnect, {@link RelayInteractions.resendPending} re-asks a
 * client that just re-attached, and the unanswered-ask watchdog pushes.
 * Escapes: an answer, a cancel, the configured timeout, the upstream going
 * away.
 */

import type * as acp from "@agentclientprotocol/sdk/unstable";

import { armAskWatchdog, clearAskWatchdog } from "../push/push.js";
import type { ClientRegistry } from "../remote/broadcast.js";
import type { AnyClientContext } from "../remote/client-handle.js";
import { log, warn } from "../utils.js";
import type { UpstreamError, UpstreamRequest } from "./upstream.js";

const PERMISSION = "session/request_permission";
const ELICITATION = "elicitation/create";

type Params = Record<string, unknown> & { sessionId?: string };

/** An ask's own safe answer when nobody could answer it: the user cancelled. */
function cancelledResult(method: string): unknown {
  return method === PERMISSION ? { outcome: { outcome: "cancelled" } } : { action: "cancel" };
}

function toUpstreamError(error: unknown): UpstreamError {
  if (error && typeof error === "object" && "message" in error) {
    const code = (error as { code?: unknown }).code;
    return {
      code: typeof code === "number" ? code : -32603,
      message: String((error as { message: unknown }).message),
    };
  }
  return { code: -32603, message: String(error) };
}

interface ActiveAsk {
  readonly id: number | string;
  readonly method: string;
  readonly params: Params;
  readonly sessionId: string | undefined;
  /** Abort controller per in-flight client attempt; aborting dismisses that client's dialog. */
  readonly controllers: Set<AbortController>;
  settled: boolean;
  /** In-flight attempts; reaching zero without a winner ends — or holds — the race. */
  inFlight: number;
  firstError: unknown;
  readonly promise: Promise<unknown>;
  resolve(value: unknown): void;
  reject(error: unknown): void;
}

function createAsk(request: UpstreamRequest, sessionId: string | undefined): ActiveAsk {
  let resolve!: (value: unknown) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<unknown>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  // A rejection nobody awaits yet must not surface as unhandledRejection.
  promise.catch(() => undefined);
  return {
    id: request.id,
    method: request.method,
    params: (request.params ?? {}) as Params,
    sessionId,
    controllers: new Set(),
    settled: false,
    inFlight: 0,
    firstError: undefined,
    promise,
    resolve,
    reject,
  };
}

export type AskOutcome = { ok: true; result: unknown } | { ok: false; error: UpstreamError };

export interface InteractionHooks {
  /** An ask on the session opened / settled — drives the synthesized `requires_action`. */
  onOpen?(sessionId: string | undefined): void;
  onSettle?(sessionId: string | undefined): void;
  /** `<project> / <session-title>` label for the push payload. */
  sourceLabel?(sessionId: string | undefined): string;
}

/**
 * Delay before a re-attach re-send fires: the client's load/resume response
 * and its replay land first, so the popup renders on a settled view.
 */
const RESEND_DELAY_MS = 300;

export class RelayInteractions {
  private readonly active = new Set<ActiveAsk>();

  constructor(
    private readonly clients: ClientRegistry,
    private readonly hooks: InteractionHooks = {},
  ) {}

  /**
   * Forward one upstream ask and settle with the value to reply. Never
   * throws: an unsupported method and a failed race come back as errors.
   */
  async forward(request: UpstreamRequest, timeoutMs: number): Promise<AskOutcome> {
    const method = request.method;
    if (method !== PERMISSION && method !== ELICITATION) {
      return { ok: false, error: { code: -32601, message: `bridge unsupported: ${method}` } };
    }
    const sessionId = (request.params as Params | undefined)?.sessionId;
    const sid = typeof sessionId === "string" ? sessionId : undefined;
    const ask = createAsk(request, sid);
    this.active.add(ask);
    this.hooks.onOpen?.(sid);
    armAskWatchdog(method, request.params, this.hooks.sourceLabel?.(sid));

    this.fire(ask, (options) =>
      this.clients.broadcast().request(method, request.params, options as acp.SendRequestOptions),
    );

    const racers: Promise<"cancelled">[] = [];
    if (timeoutMs > 0) {
      racers.push(
        new Promise<"cancelled">((resolve) => {
          const timer = setTimeout(() => {
            if (ask.settled) return;
            warn(`  ⏱ upstream ${method} timed out after ${timeoutMs}ms — cancelling`);
            resolve("cancelled");
          }, timeoutMs);
          timer.unref?.();
          // `.finally` would chain the ask's own rejection as a new, unobserved one.
          void ask.promise.then(
            () => clearTimeout(timer),
            () => clearTimeout(timer),
          );
        }),
      );
    }

    try {
      const winner = await Promise.race([ask.promise, ...racers]);
      return {
        ok: true,
        result: winner === "cancelled" ? cancelledResult(method) : winner,
      };
    } catch (e) {
      return { ok: false, error: toUpstreamError(e) };
    } finally {
      ask.settled = true;
      for (const controller of ask.controllers) controller.abort();
      ask.controllers.clear();
      this.active.delete(ask);
      clearAskWatchdog();
      this.hooks.onSettle?.(sid);
    }
  }

  /**
   * Fire one attempt of the race. The first answer resolves it; when every
   * attempt failed instead and nobody is left to answer, it HOLDS — the
   * reconnect re-send joins it later.
   */
  private fire(ask: ActiveAsk, send: (options: acp.SendRequestOptions) => Promise<unknown>): void {
    const controller = new AbortController();
    ask.controllers.add(controller);
    ask.inFlight++;
    let attempt: Promise<unknown>;
    try {
      attempt = send({ cancellationSignal: controller.signal });
    } catch (err) {
      attempt = Promise.reject(err);
    }
    attempt.then(
      (value) => {
        ask.inFlight--;
        ask.controllers.delete(controller);
        if (ask.settled) return;
        ask.settled = true;
        for (const other of ask.controllers) other.abort();
        ask.controllers.clear();
        ask.resolve(value);
      },
      (err) => {
        ask.inFlight--;
        ask.controllers.delete(controller);
        if (ask.firstError === undefined) ask.firstError = err;
        if (ask.settled || ask.inFlight > 0) return;
        if (this.clients.size === 0) {
          log("  ⏸ upstream ask unanswered with no connected clients — holding for reconnect");
          return;
        }
        ask.settled = true;
        ask.reject(ask.firstError);
      },
    );
  }

  /**
   * Re-ask a client that just (re)attached to the session; joins any open
   * race. A V2 handle or a V1 request context.
   */
  resendPending(client: AnyClientContext, sessionId: string): void {
    if (this.active.size === 0) return;
    for (const ask of [...this.active]) {
      if (ask.settled || ask.sessionId !== sessionId) continue;
      const timer = setTimeout(() => {
        if (ask.settled) return;
        log(
          `  ⟳ re-sending pending ${ask.method} to reconnected client (sid=${sessionId.slice(0, 8)})`,
        );
        this.fire(ask, (options) => client.request(ask.method, ask.params, options));
      }, RESEND_DELAY_MS);
      timer.unref?.();
    }
  }

  /** Answer the session's open asks as cancelled (a cancel or a close). */
  cancelSession(sessionId: string): void {
    for (const ask of this.active) {
      if (ask.settled || ask.sessionId !== sessionId) continue;
      ask.settled = true;
      for (const controller of ask.controllers) controller.abort();
      ask.resolve(cancelledResult(ask.method));
    }
  }

  /** Answer every open ask as cancelled (the upstream went away). */
  cancelAll(): void {
    for (const ask of this.active) {
      if (ask.settled) continue;
      ask.settled = true;
      for (const controller of ask.controllers) controller.abort();
      ask.resolve(cancelledResult(ask.method));
    }
  }

  openCount(): number {
    let count = 0;
    for (const ask of this.active) if (!ask.settled) count++;
    return count;
  }
}
