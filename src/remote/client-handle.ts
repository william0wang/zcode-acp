/**
 * Per-connection client handle (ADR-0039).
 *
 * Both protocol faces hand the bridge's handlers the same client surface:
 * `notify` and `request`, plus the connection identity the registry filters
 * on (`connectionContext` — the property `clientConnectionRoot` reads). A V1
 * connection IS the SDK's own AgentContext, which already has that surface, so
 * V1 connections are used as-is. A V2 connection gets one of these handles:
 * its `notify` / `request` project between the V1-shaped calls the handlers
 * make and the V2 wire (src/v2/project.ts).
 */

import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";

export type ProtocolFace = "v1" | "v2";

/** Any client context the bridge talks to — a V1 SDK context or a V2 handle. */
export type AnyClientContext = {
  notify(method: string, params?: unknown): Promise<void>;
  request(method: string, params?: unknown, options?: unknown): Promise<unknown>;
  connectionContext?: unknown;
};

export interface ClientHandle extends AnyClientContext {
  readonly face: "v2";
  /** Per-connection identity (what `clientConnectionRoot` reads). */
  readonly connectionContext: object;
  /** `info.name` from the connection's initialize, null until seen. */
  name: string | null;
  /** Client capabilities advertised at initialize (raw). */
  capabilities: Record<string, unknown>;
  /** Sessions this connection opened with session/new or session/resume. */
  readonly attached: Set<string>;
  /** Sessions this connection closed: nothing more is sent for them (V2 `session/close`). */
  readonly closed: Set<string>;
}

/** The protocol face a client context speaks: only V2 handles carry the field. */
export function faceOf(cx: unknown): ProtocolFace {
  return (cx as { face?: ProtocolFace } | null)?.face === "v2" ? "v2" : "v1";
}

let connectionContextOf: symbol | undefined;

/**
 * The SDK's per-connection context behind a V2 AgentContext — one identity for
 * every per-request wrapper and the connect handle of the same connection.
 * V2 contexts expose it as a plain `connectionContext` getter (the same
 * property the V1 code reads), computed through the symbol-keyed
 * `connectionContextOf` accessor (symbol-keyed methods lose their `this` when
 * detached, so the getter is tried first).
 */
export function v2ConnectionRoot(cx: v2.AgentContext): object | undefined {
  const direct = (cx as { connectionContext?: unknown }).connectionContext;
  if (direct !== undefined && direct !== null) return direct as object;
  if (!connectionContextOf) {
    for (let proto = Object.getPrototypeOf(cx); proto; proto = Object.getPrototypeOf(proto)) {
      const sym = Object
        .getOwnPropertySymbols(proto)
        .find((s) => s.description === "connectionContextOf");
      if (sym) {
        connectionContextOf = sym;
        break;
      }
    }
  }
  if (!connectionContextOf) return undefined;
  return (cx as unknown as Record<symbol, () => object>)[connectionContextOf]();
}

/**
 * The handle a handler received, when the context is one — V2 faces pass the
 * handle itself; a V1 context or the broadcast proxy answers undefined.
 */
export function handleOf(cx: unknown): ClientHandle | undefined {
  return faceOf(cx) === "v2" ? (cx as ClientHandle) : undefined;
}
