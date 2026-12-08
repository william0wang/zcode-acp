/**
 * OAuth-derived Coding Plan request auth — the 3.15+ desktop layout.
 *
 * Desktop 3.15+ no longer stores a plan api-key anywhere on disk. After an
 * OAuth sign-in, `~/.zcode/v2/credentials.json` holds only the account login
 * token (`oauth:<family>:access_token`, a business JWT) and a
 * `project-key-location:v1:…` record that remembers WHERE the account's
 * `zcode-api-key` lives (organization / project / key id), never the key
 * itself. Before every model request the desktop host trades the login token
 * for a short-lived project access token and answers the backend's
 * `interaction/requestProviderRuntimeHeaders` with it.
 *
 * This module performs that same exchange so the headless bridge can answer
 * the request on such machines. It mirrors the open-source ZCode host
 * (`packages/shared/src/project-access-token-client.ts` and
 * `packages/services/src/model-provider/accountProviderApiKeyResolver.ts`,
 * ZCode 3.17.x, Apache-2.0):
 *
 *   1. GET  {origin}/api/biz/customer/getCustomerInfo        → organizations/projects
 *   2. pick the personal default project (team projects, projectType 2, excluded)
 *   3. GET  {origin}/api/biz/v1/organization/{org}/projects/{project}/api_keys
 *      → the key named `zcode-api-key`
 *   4. POST …/api_keys/{keyId}/access_tokens {clientType:"zcode", clientVersion}
 *      → `{accessToken, tokenType:"Bearer", expiresIn, expiresAt}`
 *
 * Deliberate differences from the desktop host:
 *
 *   - Read-only towards the account: when no `zcode-api-key` exists the
 *     desktop creates one; the bridge never does — it fails with a hint to
 *     open the ZCode app once instead.
 *   - Memory only: neither the location nor the token is written to disk (the
 *     desktop persists the location in its encrypted store; the bridge never
 *     modifies desktop files). The location is re-resolved once per process.
 *   - Nothing here is logged: tokens, ids and response bodies stay out of every
 *     message; failures surface as fixed codes (`project_token_*`).
 */

import { createHash } from "node:crypto";

import { readCredentialStoreSync } from "../backend/credential-store.js";
import { appBundlePath, installedAppVersion } from "../settings/app-update.js";

export type CodingPlanFamily = "zai" | "bigmodel";

/** Business API origins the desktop host trades tokens with (ZCode 3.17.x). */
const FAMILY_ORIGIN: Record<CodingPlanFamily, string> = {
  zai: "https://api.z.ai",
  bigmodel: "https://bigmodel.cn",
};

/** Key the desktop provisions per account for the ZCode client (personal vs team). */
const ZCODE_KEY_NAME = "zcode-api-key";
const ZCODE_TEAM_KEY_NAME = "zcode-team-api-key";
const TEAM_API_KEY_TYPE = 2;
/** Default organization / project names the desktop prefers (server-side literals). */
const DEFAULT_ORGANIZATION_NAME = "默认机构";
const DEFAULT_PROJECT_NAME = "默认项目";
/** Team projects are never the personal plan's home. */
const TEAM_PROJECT_TYPE = "2";

const REQUEST_TIMEOUT_MS = 15_000;
/** Refresh this long before expiry so an in-flight request never carries a dead token. */
const REFRESH_LEAD_MS = 120_000;

export function isCodingPlanFamily(value: string): value is CodingPlanFamily {
  return value === "zai" || value === "bigmodel";
}

/** Refresh retry backoff after a transient failure while the cached token is still valid. */
const TRANSIENT_RETRY_BACKOFF_MS = 5_000;

/** Credential store key holding the desktop's login token for `family`. */
function oauthLoginCredentialKey(family: CodingPlanFamily): string {
  return `oauth:${family}:access_token`;
}

/**
 * Desktop 4.0's login is regional: a CN sign-in (`zai_cn`) stores no
 * `oauth:bigmodel:access_token`. The BigModel plan of the account it is
 * linked to rides `oauth:linked_bigmodel` instead — `{userId, customerId,
 * accessToken}` as JSON — and the desktop honors it for the `bigmodel`
 * family only while `userId` is the signed-in account's ZCode user id, which
 * it reads from the active provider's `user_info` (a Z.ai provider persists
 * the backend's raw profile, whose id is `user_id`;
 * `oauthCredentialRepo.ts` `tokenSetFromSnapshot` / `materialFromSnapshot`,
 * 4.0.0). It prefers that JWT over a direct `bigmodel` sign-in's own token.
 * Nothing links a CN sign-in to the `zai` family: that login alone holds no
 * plan (issue #456 — the ladder below found no key and every `account:*`
 * model answered "Select a model before continuing").
 */
const OAUTH_LINKED_BIGMODEL_KEY = "oauth:linked_bigmodel";
const OAUTH_ACTIVE_PROVIDER_KEY = "oauth:active_provider";

function parseJsonObject(value: string | undefined): Record<string, unknown> | null {
  if (!value) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** The signed-in account's ZCode user id, as the desktop binds a link to it. */
function activeAccountId(store: Record<string, string>): string | null {
  const provider = store[OAUTH_ACTIVE_PROVIDER_KEY]?.trim();
  if (!provider) return null;
  const profile = parseJsonObject(store[`oauth:${provider}:user_info`]);
  if (!profile) return null;
  if (typeof profile.id === "string") return profile.id;
  const zai = provider === "zai" || provider === "zai_cn";
  return zai && typeof profile.user_id === "string" ? profile.user_id : null;
}

/** The linked BigModel plan's JWT, only while it is bound to the signed-in account. */
function linkedBigModelToken(store: Record<string, string>): string | null {
  const linked = parseJsonObject(store[OAUTH_LINKED_BIGMODEL_KEY]);
  if (!linked || typeof linked.accessToken !== "string") return null;
  const accountId = activeAccountId(store);
  if (!accountId || linked.userId !== accountId) return null;
  return linked.accessToken.trim() || null;
}

/**
 * The desktop's Coding Plan login token for `family` (a business JWT, bare),
 * or null when the user holds no plan sign-in there. The one reader every
 * consumer goes through: entitlement, the project-token exchange, official
 * MCP auth and the reset cards.
 */
export function codingPlanLoginToken(
  store: Record<string, string>,
  family: CodingPlanFamily,
): string | null {
  const direct = store[oauthLoginCredentialKey(family)]?.trim() || null;
  const linked = family === "bigmodel" ? linkedBigModelToken(store) : null;
  return linked ?? (direct?.replace(/^Bearer\s+/iu, "") || null);
}

/** Credential store key of the ZCode JWT the host folds into the account scope. */
const ZCODE_JWT_CREDENTIAL_KEY = "zcodejwttoken";

/** The desktop's login token for `family`, or null when the user never signed in there. */
function readLoginToken(family: CodingPlanFamily): string | null {
  return codingPlanLoginToken(readCredentialStoreSync(), family);
}

/** Whether the desktop holds an OAuth sign-in for `family` (no network, no decryption beyond the store read). */
export function hasOAuthLogin(family: CodingPlanFamily): boolean {
  return readLoginToken(family) !== null;
}

export class ProjectTokenError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "ProjectTokenError";
  }
}

export interface TeamProjectTarget {
  readonly organizationId: string;
  readonly projectId: string;
  readonly productId?: string;
}

export interface ProjectTokenMaterial {
  readonly token: string;
  readonly apiKeyId: string;
  /**
   * Opaque identity of the sign-in the token was issued for. The backend only
   * runs its "PAT rejected → refresh once → retry" recovery when the previous
   * answer carried one (it echoes it back as `expectedAccountScope`).
   */
  readonly accountScope: string;
}

/**
 * Account scope, after the desktop host's
 * (`accountProviderRequestAuthService.ts` `#scope`, upstream 4.2): sha256 hex
 * over the family, the plan kind, the team identity (or null for individual)
 * and the sign-in's ZCode JWT, so switching accounts (a new login always
 * brings a new JWT) or teams changes it. The login's own access token is NOT
 * part of it: the desktop rotates that in the background (profile
 * refreshes), and a scope that moved with it read a running task as another
 * account — `project_token_scope_invalidated`, which nothing retries. A PAT
 * is issued from the current token anyway.
 */
function accountScopeFor(family: CodingPlanFamily, team?: TeamProjectTarget): string {
  const zcodeJwt = readCredentialStoreSync()[ZCODE_JWT_CREDENTIAL_KEY]?.trim() || null;
  const planKind = team ? "team-coding-plan" : "individual-coding-plan";
  const teamScope = team ? [team.organizationId, team.projectId, team.productId ?? null] : null;
  return createHash("sha256")
    .update(JSON.stringify([family, planKind, teamScope, zcodeJwt]))
    .digest("hex");
}

function sessionCacheKey(family: CodingPlanFamily, team?: TeamProjectTarget): string {
  return team ? `team:${family}:${team.organizationId}:${team.projectId}` : `individual:${family}`;
}

interface KeyLocation {
  readonly organizationId: string;
  readonly projectId: string;
  readonly apiKeyId: string;
}

interface CachedToken {
  readonly token: string;
  readonly apiKeyId: string;
  readonly fingerprint: string;
  readonly refreshAt: number;
  readonly expiresAt: number;
}

interface LoginSession {
  readonly loginFingerprint: string;
  location?: Promise<KeyLocation>;
  token?: CachedToken;
  pending?: Promise<Omit<ProjectTokenMaterial, "accountScope">>;
}

const sessions = new Map<string, LoginSession>();

type Network = typeof fetch;
let network: Network = (input, init) => globalThis.fetch(input, init);
let clientVersionOverride: string | undefined;
let clientVersionMemo: Promise<string> | undefined;

/** Test seam: replace the network implementation (mirrors setManifestNetworkForTest). */
export function setProjectTokenNetworkForTest(impl: Network): void {
  network = impl;
}

/** Test seam: pin the clientVersion sent with the exchange. */
export function setProjectTokenClientVersionForTest(version: string | undefined): void {
  clientVersionOverride = version;
  clientVersionMemo = undefined;
}

/** Test seam: drop every cached location and token (a new sign-in already does this per family). */
export function clearProjectTokens(): void {
  sessions.clear();
}

/** sha256 hex of a token — the backend's `rejectedProjectTokenFingerprint` speaks this form. */
export function projectTokenFingerprint(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

async function clientVersion(): Promise<string> {
  if (clientVersionOverride) return clientVersionOverride;
  clientVersionMemo ??= (async () => {
    const app = appBundlePath();
    const version = app ? await installedAppVersion(app).catch(() => null) : null;
    return version ?? "0.0.0";
  })();
  return clientVersionMemo;
}

function isTransient(error: unknown): boolean {
  if (!(error instanceof ProjectTokenError)) return false;
  if (error.code === "project_token_timeout" || error.code === "project_token_network_error") {
    return true;
  }
  const status = /^project_token_http_(\d{3})$/u.exec(error.code)?.[1];
  return status === "429" || (status !== undefined && status.startsWith("5"));
}

const SUCCESS_CODES = new Set<unknown>([200, 0, "200", "0"]);

async function requestJson(url: string, init: RequestInit): Promise<unknown> {
  let response: Response;
  try {
    response = await network(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    throw new ProjectTokenError(
      name === "TimeoutError" || name === "AbortError"
        ? "project_token_timeout"
        : "project_token_network_error",
    );
  }
  if (response.status === 404) return { code: 404 };
  if (response.status < 200 || response.status >= 300) {
    throw new ProjectTokenError(`project_token_http_${response.status}`);
  }
  try {
    return (await response.json()) as unknown;
  } catch {
    throw new ProjectTokenError("project_token_invalid_response");
  }
}

/** The `data` of a `{code, data}` business envelope; throws on any non-success code. */
function envelopeData(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || !SUCCESS_CODES.has((raw as { code?: unknown }).code)) {
    throw new ProjectTokenError("project_token_invalid_response");
  }
  return (raw as { data?: unknown }).data;
}

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function keyListUrl(origin: string, org: string, project: string): string {
  return `${origin}/api/biz/v1/organization/${encodeURIComponent(org)}/projects/${encodeURIComponent(project)}/api_keys`;
}

async function resolveLocation(
  family: CodingPlanFamily,
  loginToken: string,
  team?: TeamProjectTarget,
): Promise<KeyLocation> {
  const origin = FAMILY_ORIGIN[family];
  const customer = envelopeData(
    await requestJson(`${origin}/api/biz/customer/getCustomerInfo`, {
      method: "GET",
      headers: { Authorization: loginToken, "Content-Type": "application/json" },
    }),
  ) as { organizations?: unknown } | undefined;
  if (!customer || !Array.isArray(customer.organizations)) {
    throw new ProjectTokenError("project_token_invalid_response");
  }

  let targetOrgId: string;
  let targetProjectId: string;

  if (team) {
    // Team mode: verify the selected (organizationId, projectId) belongs to
    // the signed-in account — never fall back to a personal project.
    const targetOrg = team.organizationId.trim();
    const targetProj = team.projectId.trim();
    let matched = false;
    for (const rawOrg of customer.organizations as unknown[]) {
      const org = rawOrg as { organizationId?: unknown; projects?: unknown };
      if (nonEmpty(org?.organizationId) !== targetOrg) continue;
      for (const rawProject of Array.isArray(org.projects) ? org.projects : []) {
        const project = rawProject as { projectId?: unknown };
        if (nonEmpty(project?.projectId) === targetProj) {
          matched = true;
          break;
        }
      }
      if (matched) break;
    }
    if (!matched) throw new ProjectTokenError("project_token_project_unavailable");
    targetOrgId = targetOrg;
    targetProjectId = targetProj;
  } else {
    type Project = { projectId: string; projectName?: string };
    type Org = { organizationId: string; organizationName?: string; projects: Project[] };
    const personal: Org[] = [];
    for (const rawOrg of customer.organizations as unknown[]) {
      const org = rawOrg as {
        organizationId?: unknown;
        organizationName?: unknown;
        projects?: unknown;
      };
      const organizationId = nonEmpty(org?.organizationId);
      if (!organizationId) continue;
      const projects: Project[] = [];
      for (const rawProject of Array.isArray(org.projects) ? org.projects : []) {
        const project = rawProject as {
          projectId?: unknown;
          projectName?: unknown;
          projectType?: unknown;
        };
        const projectId = nonEmpty(project?.projectId);
        if (!projectId) continue;
        if (String(project.projectType ?? "").trim() === TEAM_PROJECT_TYPE) continue;
        projects.push({ projectId, projectName: nonEmpty(project.projectName) ?? undefined });
      }
      if (projects.length === 0) continue;
      personal.push({
        organizationId,
        organizationName: nonEmpty(org.organizationName) ?? undefined,
        projects,
      });
    }
    const org =
      personal.find((o) => o.organizationName?.includes(DEFAULT_ORGANIZATION_NAME)) ?? personal[0];
    const project =
      org?.projects.find((p) => p.projectName?.includes(DEFAULT_PROJECT_NAME)) ?? org?.projects[0];
    if (!org || !project) throw new ProjectTokenError("project_token_project_unavailable");
    targetOrgId = org.organizationId;
    targetProjectId = project.projectId;
  }

  const keyListHeaders: Record<string, string> = team
    ? {
        // Desktop team lookup sends bare Authorization + team scope headers.
        Authorization: loginToken,
        "Content-Type": "application/json",
        "bigmodel-organization": targetOrgId,
        "bigmodel-project": targetProjectId,
      }
    : {
        // The desktop sends the zai personal key list with a Bearer prefix and bigmodel's bare.
        Authorization: family === "zai" ? `Bearer ${loginToken}` : loginToken,
        "Content-Type": "application/json",
      };

  const keys = envelopeData(
    await requestJson(keyListUrl(origin, targetOrgId, targetProjectId), {
      method: "GET",
      headers: keyListHeaders,
    }),
  );
  if (!Array.isArray(keys)) throw new ProjectTokenError("project_token_invalid_response");
  const expectedName = team ? ZCODE_TEAM_KEY_NAME : ZCODE_KEY_NAME;
  const candidate = keys.find((entry) => {
    if (!entry || typeof entry !== "object") return false;
    const rec = entry as { name?: unknown; keyType?: unknown };
    if (rec.name !== expectedName) return false;
    if (team && rec.keyType !== TEAM_API_KEY_TYPE) return false;
    return true;
  }) as { apiKey?: unknown } | undefined;
  // Never create the key (the desktop does on first use): the bridge stays read-only
  // towards the account, so a missing key is the user's cue to open the app once.
  if (!candidate) throw new ProjectTokenError("project_token_key_missing");
  const apiKeyId = nonEmpty(candidate.apiKey);
  if (!apiKeyId) throw new ProjectTokenError("project_token_invalid_response");
  return { organizationId: targetOrgId, projectId: targetProjectId, apiKeyId };
}

async function issueToken(
  family: CodingPlanFamily,
  loginToken: string,
  session: LoginSession,
  team?: TeamProjectTarget,
): Promise<Omit<ProjectTokenMaterial, "accountScope">> {
  session.location ??= resolveLocation(family, loginToken, team);
  let location: KeyLocation;
  try {
    location = await session.location;
  } catch (error) {
    session.location = undefined;
    throw error;
  }
  const startedAt = Date.now();
  const raw = await requestJson(
    `${keyListUrl(FAMILY_ORIGIN[family], location.organizationId, location.projectId)}/${encodeURIComponent(location.apiKeyId)}/access_tokens`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${loginToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ clientType: "zcode", clientVersion: await clientVersion() }),
    },
  );
  if ((raw as { code?: unknown } | null)?.code === 404) {
    // The key was deleted or moved since the location was resolved.
    session.location = undefined;
    throw new ProjectTokenError("project_token_key_missing");
  }
  const data = envelopeData(raw) as
    | {
        enable?: unknown;
        accessToken?: unknown;
        tokenType?: unknown;
        expiresIn?: unknown;
        expiresAt?: unknown;
      }
    | undefined;
  if (data?.enable === false) throw new ProjectTokenError("project_token_disabled");
  const token = nonEmpty(data?.accessToken);
  const expiresIn = typeof data?.expiresIn === "number" ? data.expiresIn : NaN;
  const expiresAtSec = typeof data?.expiresAt === "number" ? data.expiresAt : NaN;
  if (!token || data?.tokenType !== "Bearer" || !(expiresIn > 0) || !(expiresAtSec > 0)) {
    throw new ProjectTokenError("project_token_invalid_response");
  }
  // expiresIn counts from the issue request: the network time is no extra
  // life. The server's `expiresAt` is on the SERVER's clock and a format check
  // alone (upstream ZCT-2124785841883095040): a machine whose clock runs ahead
  // by more than expiresIn read every fresh PAT as expired under the old
  // `min` of the two. A PAT the server really expired comes back as a 401 and
  // is re-issued through the reject fingerprint.
  const expiresAt = startedAt + expiresIn * 1000;
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
    throw new ProjectTokenError("project_token_invalid_response");
  }
  session.token = {
    token,
    apiKeyId: location.apiKeyId,
    fingerprint: projectTokenFingerprint(token),
    expiresAt,
    refreshAt: Math.max(startedAt, expiresAt - REFRESH_LEAD_MS),
  };
  return { token, apiKeyId: location.apiKeyId };
}

/**
 * A project access token for `family`'s individual Coding Plan, traded from
 * the desktop's OAuth sign-in. Cached until shortly before expiry and
 * single-flighted.
 *
 * Recovery contract (same as the desktop host): a `rejectedFingerprint`
 * (the backend's `rejectedProjectTokenFingerprint`, sent after a model 401)
 * must come with the `expectedAccountScope` of the answer that served the
 * rejected token; a mismatch means the sign-in changed in between and fails
 * with `project_token_scope_invalidated` instead of re-serving a stale token.
 */
export async function resolveOAuthProjectToken(
  family: CodingPlanFamily,
  options: {
    rejectedFingerprint?: string;
    expectedAccountScope?: string;
    team?: TeamProjectTarget;
    verifyCurrentTeam?: () => TeamProjectTarget | null;
  } = {},
): Promise<ProjectTokenMaterial> {
  const store = readCredentialStoreSync();
  const loginToken = codingPlanLoginToken(store, family);
  if (!loginToken) throw new ProjectTokenError("project_token_login_required");
  if (options.team && family === "bigmodel") {
    const zcodeJwt = store[ZCODE_JWT_CREDENTIAL_KEY]?.trim();
    if (zcodeJwt && loginToken === zcodeJwt) {
      throw new ProjectTokenError("project_token_login_required");
    }
  }
  const accountScope = accountScopeFor(family, options.team);
  if (options.rejectedFingerprint && !options.expectedAccountScope) {
    throw new ProjectTokenError("project_token_scope_invalidated");
  }
  if (options.expectedAccountScope !== undefined && options.expectedAccountScope !== accountScope) {
    throw new ProjectTokenError("project_token_scope_invalidated");
  }
  const loginFingerprint = projectTokenFingerprint(loginToken);
  const cacheKey = sessionCacheKey(family, options.team);
  let session = sessions.get(cacheKey);
  if (!session || session.loginFingerprint !== loginFingerprint) {
    // A new sign-in (or a different account) invalidates every cached location and token.
    session = { loginFingerprint };
    sessions.set(cacheKey, session);
  }
  if (session.token && options.rejectedFingerprint === session.token.fingerprint) {
    session.token = undefined;
  }
  const cached = session.token;
  if (!session.pending && cached && Date.now() < cached.refreshAt) {
    return { token: cached.token, apiKeyId: cached.apiKeyId, accountScope };
  }
  const current = session;
  if (!current.pending) {
    const pending: NonNullable<LoginSession["pending"]> = issueToken(
      family,
      loginToken,
      current,
      options.team,
    )
      .catch((error: unknown) => {
        const still = current.token;
        if (isTransient(error) && still && Date.now() < still.expiresAt) {
          // Desktop parity: keep serving the still-valid token, retry the refresh
          // in a few seconds rather than on every model request.
          current.token = {
            ...still,
            refreshAt: Math.min(Date.now() + TRANSIENT_RETRY_BACKOFF_MS, still.expiresAt),
          };
          return { token: still.token, apiKeyId: still.apiKeyId };
        }
        current.token = undefined;
        throw error;
      })
      .finally(() => {
        if (current.pending === pending) current.pending = undefined;
      });
    current.pending = pending;
  }
  const material = await current.pending;
  // The sign-in (or selected team) may have changed while the exchange was in
  // flight: never hand out a token under a scope it was not issued for.
  if (readLoginToken(family) !== loginToken) {
    throw new ProjectTokenError("project_token_scope_invalidated");
  }
  if (options.team && options.verifyCurrentTeam) {
    const latest = options.verifyCurrentTeam();
    if (
      !latest ||
      latest.organizationId !== options.team.organizationId ||
      latest.projectId !== options.team.projectId ||
      (latest.productId ?? null) !== (options.team.productId ?? null)
    ) {
      throw new ProjectTokenError("project_token_scope_invalidated");
    }
  }
  return { ...material, accountScope };
}
