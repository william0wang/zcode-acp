/**
 * Upstream asks of a Relay Bridge (ADR-0040): the upstream agent's
 * `session/request_permission` and `elicitation/create` requests, forwarded
 * to the attached V2 clients through the shared ClientRegistry race — every
 * client is asked, the first answer wins, losers are dismissed by the SDK's
 * own cancellation. A form is asked of the connections that declared
 * `elicitation.form` alone (either face): the relay declares it to its
 * upstream for their sake, and an editor that did not is never sent one.
 * The registry's V2 handle projects the request onto the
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
import type { ClientLike, ClientRegistry } from "../remote/broadcast.js";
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

/** First line of a command, head kept and clamped — a popup title is one line. */
function headLine(text: string): string {
  const line = text.split("\n", 1)[0]!.trim();
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
}

function firstString(rec: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = rec[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

/**
 * Full-input text block so detail-capable clients show the command itself
 * instead of a JSON dump (mirrors `inputPopupContent` in interaction/adapter.ts).
 */
function permissionContent(
  command: string | undefined,
  summary: string | undefined,
  rec: Record<string, unknown>,
): Array<{ type: "content"; content: { type: "text"; text: string } }> | undefined {
  let text = command ?? summary;
  if (text === undefined) text = JSON.stringify(rec, null, 2);
  if (!text) return undefined;
  if (text.length > 8000) text = `${text.slice(0, 7999)}…`;
  return [{ type: "content", content: { type: "text", text } }];
}

/**
 * A relay upstream's permission ask often carries no human detail: antigravity's
 * `run_command` arrives as title "run_command" with the command buried in
 * `rawInput.CommandLine`, and every client then renders the bare tool name over
 * a raw JSON dump. Mirror the ZCode face's builder (`zcodePermissionToAcp`):
 * fold the command / summary into `title` and add a `content` text block, while
 * keeping every upstream field — rawInput included — for the object-form render.
 */
function withPermissionDetail(params: Params): Params {
  const toolCall = params["toolCall"];
  if (!toolCall || typeof toolCall !== "object") return params;
  const tc = toolCall as Record<string, unknown>;
  const input = tc["rawInput"];
  if (!input || typeof input !== "object") return params;
  const rec = input as Record<string, unknown>;
  // The command IS the decision; `toolSummary` is the asker's own gloss of it.
  const command = firstString(rec, ["CommandLine", "command", "cmd"]);
  const summary = firstString(rec, ["toolSummary"]);
  const detail = command ?? summary;
  let title = typeof tc["title"] === "string" ? tc["title"] : "";
  if (detail && !title.includes(detail)) {
    title = title ? `${title}: ${headLine(detail)}` : headLine(detail);
  }
  const content =
    Array.isArray(tc["content"]) && tc["content"].length > 0
      ? undefined
      : permissionContent(command, summary, rec);
  return {
    ...params,
    toolCall: {
      ...tc,
      ...(title ? { title } : {}),
      ...(content ? { content } : {}),
    },
  };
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
    const params =
      method === PERMISSION ? withPermissionDetail(request.params as Params) : request.params;
    // An agent owes every client the capabilities THAT client declared: a form
    // reaches the connections that declared `elicitation.form` alone. The relay
    // declares it to its upstream for the sake of its V2 holders, so an upstream
    // asks even where only editors are attached.
    const audience = method === ELICITATION ? this.formAudience() : null;
    if (audience && audience.length === 0 && this.clients.size > 0) {
      // Attached, and none of them can take a form: fail now. Held, the turn
      // would wait for an answer that cannot come — the timeout is "forever"
      // unless configured — and an editor must never be sent what it declined.
      return {
        ok: false,
        error: { code: -32601, message: "no attached client can answer an elicitation" },
      };
    }
    const ask = createAsk({ ...request, params }, sid);
    this.active.add(ask);
    this.hooks.onOpen?.(sid);
    armAskWatchdog(method, params, this.hooks.sourceLabel?.(sid));

    if (audience) {
      for (const cx of audience) {
        this.fire(ask, (options) => cx.request(method, params, options));
      }
    } else {
      this.fire(ask, (options) =>
        this.clients.broadcast().request(method, params, options as acp.SendRequestOptions),
      );
    }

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

  /** The attached clients that declared `elicitation.form` (either face). */
  private formAudience(): ClientLike[] {
    return this.clients.snapshot().filter((cx) => this.clients.advertisesForm(cx));
  }

  /**
   * Re-ask a client that just (re)attached to the session; joins any open
   * race. A V2 handle or a V1 request context.
   */
  resendPending(client: AnyClientContext, sessionId: string): void {
    if (this.active.size === 0) return;
    for (const ask of [...this.active]) {
      if (ask.settled || ask.sessionId !== sessionId) continue;
      if (ask.method === ELICITATION && !this.clients.advertisesForm(client)) {
        // Never sent what it cannot take. Attaching to a wait nobody else can
        // answer ends it with the cancel a timeout would give — now, because
        // the timeout may be "forever".
        if (ask.inFlight === 0 && this.formAudience().length === 0) {
          ask.settled = true;
          ask.resolve(cancelledResult(ask.method));
        }
        continue;
      }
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
