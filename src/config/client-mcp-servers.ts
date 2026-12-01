/**
 * Client-declared MCP servers → the backend's wire shape.
 *
 * `mcpServers` rides session/new, resume, load and fork, and each protocol
 * face validates it with its own schema before a handler runs. The backend
 * accepts ONE shape (strict zod, `zcodeProtocolMcpServerSchema`, 4.0.0): a
 * stdio entry is `{name, command, args, env}` with `env` a REQUIRED
 * `[{name, value}]` array and no `type`; an http/sse entry is `{name, type,
 * url, headers}` with `headers` the same pair array; neither takes `_meta`.
 * Forwarded verbatim (the 0.98.0 behavior), every client entry but the bare
 * V1 http one failed the session's first `session/create`: T3 Code's V2
 * `{type: "stdio", …}` with `Unrecognized key: "type"` (issue #457), a V2
 * entry carrying the `_meta` its schema allows with `Unrecognized key:
 * "_meta"`. So the bridge converts the entries once, where it remembers them
 * (`handlers/session.ts`): the stored list is wire-valid by construction and
 * every later create, resume and reload sends it as is.
 *
 * Two spellings are accepted per transport:
 * - the ACP spelling up to SDK 1.x: `env` / `headers` are string maps, `args`
 *   / `env` / `headers` may be absent, a stdio entry carries no `type`;
 * - the SDK 2.12.0 spelling (what its schemas validate on both faces):
 *   `[{name, value}]` arrays, an http entry's `type` required, a V2 stdio
 *   entry's `"stdio"`.
 * The V1 face must keep accepting the first: every V1 client written against
 * SDK 1.x sends it, and the SDK 2.12.0 schema dropped it — its routes
 * therefore parse `mcpServers` here and only the rest of the request with
 * the SDK's shape (`v1SessionParams`, index.ts). The V2 face is the product's
 * own and takes the SDK's V2 spelling alone.
 */

import { RequestError } from "@agentclientprotocol/sdk/unstable";
import { z } from "zod";

import type { ZcodeMcpServer } from "../backend/types.js";

const TRANSPORTS = new Set(["stdio", "http", "sse"]);
/** Every key either schema puts on an entry; anything else is a client bug. */
const ENTRY_KEYS = new Set(["type", "name", "command", "args", "env", "url", "headers", "_meta"]);

/**
 * The `mcpServers` array of a session request in the backend's wire shape;
 * undefined when the client sent none. A malformed entry is a -32602 naming
 * its field, in the backend's own wording.
 */
export function toWireMcpServers(entries: unknown): ZcodeMcpServer[] | undefined {
  if (entries === undefined || entries === null) return undefined;
  if (!Array.isArray(entries)) {
    throw new RequestError(-32602, "mcpServers: Invalid input");
  }
  return entries.map(toWireServer);
}

function toWireServer(entry: unknown, index: number): ZcodeMcpServer {
  const at = `mcpServers.${index}`;
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    throw new RequestError(-32602, `${at}: Invalid input`);
  }
  const raw = entry as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!ENTRY_KEYS.has(key)) throw new RequestError(-32602, `${at}: Unrecognized key: "${key}"`);
  }
  const name = requiredString(raw.name, `${at}.name`);
  // A transport the backend has no field for (V2 passes unknown `type`s
  // through as "other") would fail the WHOLE create; name it here instead.
  const type = raw.type;
  if (type !== undefined && (typeof type !== "string" || !TRANSPORTS.has(type))) {
    throw new RequestError(-32602, `${at}: Unsupported MCP transport: ${JSON.stringify(type)}`);
  }
  if (type === "http" || type === "sse") {
    return {
      name,
      type,
      url: requiredString(raw.url, `${at}.url`),
      headers: pairs(raw.headers, `${at}.headers`),
    };
  }
  return {
    name,
    command: requiredString(raw.command, `${at}.command`),
    args: stringArray(raw.args, `${at}.args`),
    env: pairs(raw.env, `${at}.env`),
  };
}

function requiredString(value: unknown, at: string): string {
  if (typeof value !== "string") throw new RequestError(-32602, `${at}: Invalid input`);
  return value;
}

/** A string array, absent meaning empty. */
function stringArray(value: unknown, at: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new RequestError(-32602, `${at}: Invalid input`);
  }
  return value;
}

/**
 * `[{name, value}]` as the wire takes it, from that array (an item's `_meta`
 * is dropped) or from the SDK 1.x string map; absent meaning empty.
 */
function pairs(value: unknown, at: string): { name: string; value: string }[] {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) {
    return value.map((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw new RequestError(-32602, `${at}: Invalid input`);
      }
      const { name, value: itemValue } = item as Record<string, unknown>;
      return {
        name: requiredString(name, `${at}.name`),
        value: requiredString(itemValue, `${at}.value`),
      };
    });
  }
  if (typeof value !== "object") throw new RequestError(-32602, `${at}: Invalid input`);
  return Object.entries(value).map(([name, item]) => ({
    name,
    value: requiredString(item, `${at}.${name}`),
  }));
}

/**
 * Params parser for the V1 session routes that take `mcpServers` (new, load,
 * resume). The SDK's 2.12.0 schema for these requests dropped the SDK 1.x
 * `mcpServers` spelling every V1 client written against it sends — since
 * 0.98.0 `session/new` answered such a client with -32602 — so the field is
 * taken raw here, for the handler to convert (`toWireMcpServers`), and the
 * rest of the request keeps the SDK's own required fields. Passthrough, so a
 * field this parser does not name still reaches the handler.
 */
export function v1SessionParams(required: Record<string, z.ZodTypeAny>) {
  return z
    .object({
      ...required,
      mcpServers: z.unknown().optional(),
      _meta: z.record(z.unknown()).optional(),
    })
    .passthrough();
}
