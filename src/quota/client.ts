/**
 * GLM quota API HTTP client.
 *
 * Queries `bigmodel.cn` (CN) or `api.z.ai` (intl) for the current account's
 * usage limits. Credential candidates, best first: the active ZCode provider's
 * static apiKey from `~/.zcode/v2/config.json` via {@link loadZcodeCredentials}
 * (the same key the backend prefers for model calls), then the desktop's
 * OAuth login JWT from the credential store.
 *
 * The fallback exists because a 3.15+ desktop signed in via OAuth stopped
 * maintaining config.json: its static plan key goes stale (`code:1000` inside
 * HTTP 200) while the app itself keeps working, and the short-lived project
 * access token the OAuth exchange mints for model calls is rejected here too
 * (`code:401`) — the quota endpoint answers the login JWT directly (observed
 * live 2026-12-14). The endpoint replies HTTP 200 for every auth rejection,
 * so the envelope, not the status, decides whether to try the next candidate.
 */

import { readCredentialStoreSync } from "../backend/credential-store.js";
import { loadZcodeCredentials } from "../backend/credentials.js";
import { codingPlanLoginToken, isCodingPlanFamily } from "../config/project-token.js";

/** Quota endpoint path, appended to the chosen host. */
const QUOTA_PATH = "/api/monitor/usage/quota/limit";

/** Request timeout (ms). The endpoint is fast; keep this tight. */
const TIMEOUT_MS = 8000;

/** Hosts for the CN and intl deployments. */
const HOST_CN = "https://open.bigmodel.cn";
const HOST_INTL = "https://api.z.ai";

/** Raw response from the quota endpoint, pre-parsing. */
export interface QuotaResponse {
  status: number;
  json: unknown;
  text: string;
}

/**
 * Pick the quota host from a provider `baseURL`.
 *
 * `api.z.ai` → intl; anything else (including `open.bigmodel.cn`,
 * `bigmodel.cn`, empty) → CN. This mirrors how the backend routes model
 * traffic.
 */
export function resolveQuotaHost(baseURL: string): string {
  return baseURL.includes("api.z.ai") ? HOST_INTL : HOST_CN;
}

/** The quota credential family mirrors how the backend routes model traffic. */
function resolveQuotaFamily(baseURL: string): "zai" | "bigmodel" {
  return baseURL.includes("api.z.ai") ? "zai" : "bigmodel";
}

/**
 * The endpoint answers HTTP 200 for auth failures: `code:1000` for a stale
 * static plan key, `code:401` for a wrong token kind. Both mean "try the next
 * credential"; any other envelope (success, plan absent, rate limit) is final.
 */
function isAuthRejection(json: unknown): boolean {
  const body = json as { success?: unknown; code?: unknown } | null;
  return Boolean(
    body &&
    typeof body === "object" &&
    body.success === false &&
    (body.code === 1000 || body.code === 401),
  );
}

/**
 * Fetch the quota envelope from the GLM API.
 *
 * @throws if no credential candidate exists at all, or on network/timeout
 *         errors. The caller maps these to `unavailable`.
 */
export async function fetchQuotaResponse(
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): Promise<QuotaResponse> {
  const { ANTHROPIC_API_KEY, providerBaseURL } = loadZcodeCredentials();
  const candidates: string[] = [];
  if (ANTHROPIC_API_KEY) {
    candidates.push(ANTHROPIC_API_KEY);
  }
  try {
    const family = resolveQuotaFamily(providerBaseURL ?? "");
    if (isCodingPlanFamily(family)) {
      const login = codingPlanLoginToken(readCredentialStoreSync(), family);
      if (login && !candidates.includes(login)) {
        candidates.push(login);
      }
    }
  } catch {
    // A store read must never take the quota call down — serve the static
    // candidates only.
  }
  if (candidates.length === 0) {
    throw new Error("no apiKey in ZCode config — cannot query quota");
  }

  const url = resolveQuotaHost(providerBaseURL ?? "") + QUOTA_PATH;
  let last: QuotaResponse | null = null;
  for (const token of candidates) {
    const resp = await fetchImpl(url, {
      method: "GET",
      headers: {
        Accept: "application/json, text/plain, */*",
        Authorization: `Bearer ${token}`,
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });

    const text = await resp.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      // Non-JSON body — leave json null; the parser treats it as unavailable.
    }

    const result = { status: resp.status, json, text };
    // Auth rejection (stale key): fall through to the next candidate.
    if (!isAuthRejection(json)) {
      return result;
    }
    last = result;
  }
  return last as QuotaResponse;
}
