/**
 * Coding-plan quota reset cards.
 *
 * The desktop app exposes "reset cards" — a limited number of quota resets the
 * user can spend to clear a 5-hour or weekly window. This module is the headless
 * equivalent: the same four endpoints, the same headers, the same credentials,
 * so a client that cannot open the app still gets the feature.
 *
 * Credentials are the hard part. They live in `~/.zcode/v2/credentials.json`,
 * AES-256-GCM encrypted — legacy `enc:v1:` under `ZCODE_CREDENTIAL_SECRET` or
 * a machine-bound fallback, current `enc:v2:os:` under the OS-keyring key.
 * Decryption is delegated to the shared v2-aware reader in
 * `backend/credential-store.ts`. Two tokens are needed and they are NOT
 * interchangeable:
 *
 *  - `zcodejwttoken` → `Authorization: Bearer …`
 *  - the OAuth access token for the CURRENT provider family → `X-Bigmodel-Authorization`
 *
 * Picking the family correctly matters: a `zai`-only account has no bigmodel
 * token, and falling back across families would send a token the backend
 * rejects. The family is read from the provider id (`account:zai-…` vs
 * `account:bigmodel-…`), which is the same spelling the registry uses.
 *
 * Known limit: a TEAM plan's requests need `Bigmodel-Organization` /
 * `Bigmodel-Project` headers, and the ids are not in the credential store a
 * headless process can read. Team-plan resets therefore answer a backend error
 * rather than working; personal plans (the common case) are unaffected.
 *
 * This is the ONLY irreversible operation in the settings API. A spent card is
 * gone. `use()` therefore takes an idempotency key so a retry (a dropped
 * response, a double tap) cannot burn two cards, and the route layer requires a
 * fresh status nonce before it will call it.
 */

import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

import { readCredentialStoreSync } from "../backend/credential-store.js";
import { codingPlanLoginToken } from "../config/project-token.js";
import { zcodeCredentialsPath } from "../utils.js";
import { SignInRequiredError, UpstreamError } from "./errors.js";

/** The only provider ids that own a coding plan. */
const CODING_PLAN_PROVIDER_PREFIX = "account:";

const ZCODE_JWT_KEY = "zcodejwttoken";

/** The API origin; overridable for testing and for a self-hosted gateway. */
function apiOrigin(env: NodeJS.ProcessEnv = process.env): string {
  return env.ZCODE_ENDPOINT_ORIGIN ?? env.ZCODE_BASE_URL ?? "https://zcode.z.ai";
}

const RESET_BASE_PATH = "/api/v1/coding-plan/reset";
const REQUEST_TIMEOUT_MS = 15_000;

export type ResetFamily = "zai" | "bigmodel";
export type ResetType = "FIVE_HOUR" | "WEEK";

export interface ResetCardStatus {
  /** Cards still available, with their expiry (epoch ms). */
  availableFiveHour: Array<{ expireAt: number }>;
  availableWeek: Array<{ expireAt: number }>;
  latestFiveHour: { usedAt: number } | null;
  latestWeek: { usedAt: number } | null;
  hasUnreadHistory: boolean;
  /**
   * Opaque token the client must send back with `use()`. Ties a spend to a
   * status read made moments earlier, so a stale screen cannot consume a card
   * the user has already seen change.
   */
  nonce: string;
}

export interface ResetAuthorization {
  zcodeAuthorization: string;
  codingPlanAuthorization: string;
  /** Present for team plans; absent for personal ones. */
  teamContext?: { organizationId: string; projectId: string };
}

/**
 * Read and decrypt the credential store. Throws `credentials_unavailable`.
 *
 * Decryption is delegated to the shared v2-aware reader: the store migrated
 * to keyring-keyed `enc:v2:os:` values with desktop 3.18.0, and the v1-only
 * path here passed those through as "plaintext" — the reset flow then sent
 * ciphertext upstream and every call answered HTTP 401.
 */
async function loadCredentials(env: NodeJS.ProcessEnv): Promise<Record<string, string>> {
  let raw: string;
  try {
    raw = await readFile(zcodeCredentialsPath(), "utf8");
  } catch {
    throw new Error("credentials_unavailable");
  }
  try {
    JSON.parse(raw);
  } catch {
    throw new Error("credentials_unavailable");
  }
  return readCredentialStoreSync(env);
}

/** Which family a provider id belongs to. */
export function resetFamilyFor(providerId: string): ResetFamily {
  return providerId.includes(":zai-") ? "zai" : "bigmodel";
}

/** True when the provider id can own a coding plan. */
export function isCodingPlanProvider(providerId: string): boolean {
  if (!providerId.startsWith(CODING_PLAN_PROVIDER_PREFIX)) return false;
  return /^account:(zai|bigmodel)-(individual|team)-coding-plan$/u.test(providerId);
}

/**
 * Resolve both tokens for a reset request.
 *
 * @throws `coding_plan_provider_required` for a non-account provider,
 *         `credentials_unavailable` when the store cannot be decrypted, and a
 *         `SignInRequiredError` (`coding_plan_<x>_jwt_required`) when a token
 *         is missing — its message says to sign in again.
 */
export async function resolveResetAuthorization(
  providerId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ResetAuthorization> {
  if (!isCodingPlanProvider(providerId)) {
    throw new Error("coding_plan_provider_required");
  }
  const credentials = await loadCredentials(env);
  const zcodeJwt = credentials[ZCODE_JWT_KEY]?.trim();
  if (!zcodeJwt) throw new SignInRequiredError("coding_plan_zcode_jwt_required");
  const family = resetFamilyFor(providerId);
  const codingPlanJwt = codingPlanLoginToken(credentials, family);
  if (!codingPlanJwt) throw new SignInRequiredError("coding_plan_maas_jwt_required", family);
  return {
    zcodeAuthorization: /^Bearer\s/iu.test(zcodeJwt) ? zcodeJwt : `Bearer ${zcodeJwt}`,
    codingPlanAuthorization: codingPlanJwt,
  };
}

function resetHeaders(auth: ResetAuthorization, includeScope: boolean): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: auth.zcodeAuthorization,
    // The contract sends the MaaS JWT verbatim — no Bearer prefix.
    "X-Bigmodel-Authorization": auth.codingPlanAuthorization,
  };
  if (!includeScope) return headers;
  headers["Bigmodel-Target-Type"] = auth.teamContext ? "TEAM" : "PERSONAL";
  if (auth.teamContext) {
    headers["Bigmodel-Organization"] = auth.teamContext.organizationId;
    headers["Bigmodel-Project"] = auth.teamContext.projectId;
  }
  return headers;
}

interface Envelope {
  code?: number;
  msg?: string;
  data?: unknown;
}

/**
 * Read one reset endpoint, honouring its envelope contract.
 *
 * The backend reports business failures as `{code}` even on HTTP 4xx, so the
 * code — never the message — decides success. Codes the caller expects are
 * passed in so a "denied" answer can be surfaced as data instead of a throw.
 */
async function callReset(
  path: string,
  init: { method: "GET" | "POST"; body?: unknown; includeScope: boolean },
  auth: ResetAuthorization,
  acceptedCodes: readonly number[] = [],
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
  env: NodeJS.ProcessEnv = process.env,
): Promise<unknown> {
  const response = await fetchImpl(`${apiOrigin(env)}${path}`, {
    method: init.method,
    headers: {
      ...resetHeaders(auth, init.includeScope),
      ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  let payload: unknown;
  try {
    payload = JSON.parse(await response.text()) as unknown;
  } catch {
    payload = null;
  }
  const envelope = (payload ?? {}) as Envelope;
  if (typeof envelope.code === "number" && envelope.code !== 0) {
    if (acceptedCodes.includes(envelope.code)) return envelope;
    throw new UpstreamError(`coding_plan_reset_api_error:${envelope.code}`);
  }
  if (!response.ok) {
    throw new UpstreamError(`coding_plan_reset_http_error:${response.status}`);
  }
  return envelope;
}

/** 3301 is the backend's "not now" answer for an opportunity request. */
const OPPORTUNITY_DENIED_CODE = 3301;

/** Fetch the current card inventory. */
export async function readResetStatus(
  providerId: string,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ResetCardStatus> {
  const auth = await resolveResetAuthorization(providerId, env);
  const envelope = (await callReset(
    `${RESET_BASE_PATH}/status`,
    { method: "GET", includeScope: true },
    auth,
    [],
    fetchImpl,
    env,
  )) as { data?: Record<string, unknown> };
  const data = envelope.data ?? {};
  const readList = (key: string): Array<{ expireAt: number }> => {
    const value = data[key];
    if (!Array.isArray(value)) return [];
    return value
      .filter(
        (item): item is { expire_at: number } =>
          typeof item === "object" &&
          item !== null &&
          typeof (item as { expire_at?: unknown }).expire_at === "number",
      )
      .map((item) => ({ expireAt: item.expire_at }));
  };
  const readHistory = (key: string): { usedAt: number } | null => {
    const value = data[key];
    if (typeof value !== "object" || value === null) return null;
    const usedAt = (value as { used_at?: unknown }).used_at;
    return typeof usedAt === "number" ? { usedAt } : null;
  };
  return {
    availableFiveHour: readList("available_five_hour_resets"),
    availableWeek: readList("available_week_resets"),
    latestFiveHour: readHistory("latest_five_hour_reset_history"),
    latestWeek: readHistory("latest_week_reset_history"),
    hasUnreadHistory: data["has_unread_history"] === true,
    nonce: randomUUID(),
  };
}

export interface ResetUseResult {
  used: boolean;
  /** Set when the backend declined the opportunity (code 3301). */
  nextTryAt?: number;
}

/**
 * Spend one card.
 *
 * The idempotency key is what makes a retry safe: the same key always answers
 * the same outcome instead of consuming a second card. The caller supplies it
 * (the route layer derives one per request), so a client that retries can
 * reuse the value it already sent.
 */
export async function useResetCard(
  providerId: string,
  resetType: ResetType,
  idempotencyKey: string,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ResetUseResult> {
  const key = idempotencyKey.trim();
  if (!key || key.length > 64) throw new Error("coding_plan_reset_invalid_idempotency_key");
  const auth = await resolveResetAuthorization(providerId, env);
  const envelope = (await callReset(
    `${RESET_BASE_PATH}/use`,
    {
      method: "POST",
      includeScope: true,
      body: { idempotency_key: key, reset_type: resetType },
    },
    auth,
    [],
    fetchImpl,
    env,
  )) as { data?: { used?: boolean } };
  return { used: envelope.data?.used === true };
}

/**
 * Ask whether a reset would be granted right now.
 *
 * A denial (code 3301) is a normal answer carrying `next_try_at`, not a
 * failure — the UI shows a countdown rather than an error.
 */
export async function requestResetOpportunity(
  providerId: string,
  idempotencyKey: string,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ granted: boolean; nextTryAt: number | null }> {
  const key = idempotencyKey.trim();
  if (!key || key.length > 64) throw new Error("coding_plan_reset_invalid_idempotency_key");
  const auth = await resolveResetAuthorization(providerId, env);
  const envelope = (await callReset(
    `${RESET_BASE_PATH}/opportunity`,
    { method: "POST", includeScope: true, body: { idempotency_key: key } },
    auth,
    [OPPORTUNITY_DENIED_CODE],
    fetchImpl,
    env,
  )) as { code?: number; data?: { granted?: boolean; next_try_at?: number } };
  if (envelope.code === OPPORTUNITY_DENIED_CODE) {
    const nextTryAt = envelope.data?.next_try_at;
    return { granted: false, nextTryAt: typeof nextTryAt === "number" ? nextTryAt : null };
  }
  return { granted: envelope.data?.granted === true, nextTryAt: null };
}

/** Mark the reset history read (clears the unread badge). */
export async function markResetHistoryRead(
  providerId: string,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const auth = await resolveResetAuthorization(providerId, env);
  // No target scope on this one: it validates identity but shares a read
  // cursor across the account.
  await callReset(
    `${RESET_BASE_PATH}/history/read`,
    { method: "POST", includeScope: false },
    auth,
    [],
    fetchImpl,
    env,
  );
}

/** Exposed for the eligibility check the route layer runs before any spend. */
export function codingPlanProviderIds(): string[] {
  // The registry spelling is the source of truth; these are the ids a coding
  // plan can be attached to, and only they may spend a card.
  return [
    "account:bigmodel-individual-coding-plan",
    "account:bigmodel-team-coding-plan",
    "account:zai-individual-coding-plan",
    "account:zai-team-coding-plan",
  ];
}
