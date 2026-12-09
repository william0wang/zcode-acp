/**
 * Capability Contract (ADR-0040): the engine-agnostic capability table
 * derived from an upstream agent's `initialize` response. It is the single
 * gate for what the relay face exposes — code branches on these flags, never
 * on an engine's name.
 */

/** `session/*` operations the upstream agent advertises. */
export interface UpstreamSessionCapabilities {
  list: boolean;
  resume: boolean;
  close: boolean;
  fork: boolean;
  delete: boolean;
  title: boolean;
  archive: boolean;
}

export interface UpstreamCapabilities {
  /** Protocol version the upstream negotiated (ACP v1 agents answer 1). */
  protocolVersion: number;
  agentInfo: { name: string; version: string } | null;
  /** `agentCapabilities.loadSession` — `session/load` (resume plus replay). */
  loadSession: boolean;
  session: UpstreamSessionCapabilities;
  prompt: { image: boolean; audio: boolean; embeddedContext: boolean };
  mcp: { stdio: boolean; http: boolean; sse: boolean; acp: boolean };
  /** Auth methods the upstream advertises; the bridge orchestrates none of them. */
  authMethods: Array<{ id: string; name: string }>;
}

type Raw = Record<string, unknown>;

/** An optional capability advertises itself by presence (`{}` or `true`). */
function has(value: unknown): boolean {
  return value !== undefined && value !== null && value !== false;
}

function flag(owner: Raw, key: string): boolean {
  return has(owner[key]);
}

function implementationOf(value: unknown): { name: string; version: string } | null {
  if (!value || typeof value !== "object") return null;
  const info = value as Raw;
  if (typeof info["name"] !== "string") return null;
  return {
    name: info["name"],
    version: typeof info["version"] === "string" ? info["version"] : "",
  };
}

/**
 * Normalize an ACP v1 `initialize` result. Read leniently — an unknown or
 * missing key reads as "not supported", never as a crash.
 */
export function upstreamCapabilitiesOf(response: unknown): UpstreamCapabilities {
  const root = (response ?? {}) as Raw;
  const caps = (root["agentCapabilities"] ?? {}) as Raw;
  const session = (caps["sessionCapabilities"] ?? {}) as Raw;
  const prompt = (caps["promptCapabilities"] ?? {}) as Raw;
  const mcp = (caps["mcpCapabilities"] ?? {}) as Raw;
  const authMethods = Array.isArray(root["authMethods"])
    ? root["authMethods"].flatMap((entry) => {
        const method = (entry ?? {}) as Raw;
        return typeof method["id"] === "string"
          ? [
              {
                id: method["id"],
                name: typeof method["name"] === "string" ? method["name"] : method["id"],
              },
            ]
          : [];
      })
    : [];
  return {
    protocolVersion: typeof root["protocolVersion"] === "number" ? root["protocolVersion"] : 1,
    agentInfo: implementationOf(root["agentInfo"]),
    loadSession: has(caps["loadSession"]),
    session: {
      list: flag(session, "list"),
      resume: flag(session, "resume"),
      close: flag(session, "close"),
      fork: flag(session, "fork"),
      delete: flag(session, "delete"),
      title: flag(session, "title"),
      archive: flag(session, "archive"),
    },
    prompt: {
      image: flag(prompt, "image"),
      audio: flag(prompt, "audio"),
      embeddedContext: flag(prompt, "embeddedContext"),
    },
    mcp: {
      stdio: flag(mcp, "stdio"),
      http: flag(mcp, "http"),
      sse: flag(mcp, "sse"),
      acp: flag(mcp, "acp"),
    },
    authMethods,
  };
}
