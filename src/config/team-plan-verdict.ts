/**
 * Team Coding Plan selection reader and entitlement verdict cache.
 *
 * Mirrors the desktop host's `validateSelectedTeamPlanAvailability` /
 * `fetchTeamCodingPlanEntitlement` (ZCode 4.1.x):
 *
 *   1. Read the user's selected team from `~/.zcode/v2/setting.json`
 *      (`providerFamilyConnectionSelections[family]` with
 *      `kind === "team-coding-plan"`, non-empty `organizationId` and
 *      `projectId`, and `modelProviderFamilyModes[family] !== "apiKey"`).
 *   2. Verify the signed-in account holds a valid OAuth login token for
 *      `family` (for `bigmodel`, also guarding against a stale `zcodejwttoken`
 *      standing in for the MaaS login token).
 *   3. GET `{origin}/api/biz/customer/getCustomerInfo` → confirm the selected
 *      `(organizationId, projectId)` exists under the account as a team
 *      project (`projectType === "2"`).
 *   4. GET `{origin}/api/biz/team/subscribe/product/querySubscribeDetail` with
 *      `bigmodel-organization` / `bigmodel-project` headers → confirm
 *      `hasSubscription === true && status === "EFFECTIVE" &&
 *      memberGrantStatus === "VALID"`.
 *
 * Like `start-plan-verdict.ts`, every sync entitlement consumer
 * (`buildAccountProviderConfig`, `entitledCodingPlanModels`) reads whatever
 * the last completed validation proved; `syncProviderRegistry` and
 * `initial-model-catalog` warm it with a bounded timeout before pushing the
 * account snapshot.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

import { readCredentialStoreSync } from "../backend/credential-store.js";
import { log, ZCODE_CREDS_PATH } from "../utils.js";
import {
  codingPlanLoginToken,
  isCodingPlanFamily,
  type CodingPlanFamily,
} from "./project-token.js";

export interface TeamSelection {
  readonly family: CodingPlanFamily;
  readonly organizationId: string;
  readonly projectId: string;
  readonly productId?: string;
}

export type TeamPlanVerdict =
  { readonly status: "unknown" } | { readonly status: "entitled" } | { readonly status: "none" };

const FAMILY_ORIGIN: Record<CodingPlanFamily, string> = {
  zai: "https://api.z.ai",
  bigmodel: "https://bigmodel.cn",
};

const ZCODE_JWT_CREDENTIAL_KEY = "zcodejwttoken";
const TEAM_PROJECT_TYPE = "2";
const REQUEST_TIMEOUT_MS = 15_000;
const VERDICT_TTL_MS = 60_000;
const SUCCESS_CODES = new Set<unknown>([200, 0, "200", "0"]);

interface CachedVerdict {
  readonly at: number;
  readonly verdict: TeamPlanVerdict;
}

const verdicts = new Map<string, CachedVerdict>();
const inFlight = new Map<string, Promise<TeamPlanVerdict>>();

type Network = typeof fetch;
let network: Network = (input, init) => globalThis.fetch(input, init);

/** Test seam: replace the network implementation. */
export function setTeamPlanNetworkForTest(impl: Network): void {
  network = impl;
}

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function verdictKey(selection: TeamSelection, loginToken: string): string {
  const loginHash = createHash("sha256").update(loginToken).digest("hex");
  return `${selection.family}\0${loginHash}\0${selection.organizationId}\0${selection.projectId}`;
}

/**
 * Whether `loginToken` is usable for Team Coding Plan API calls on `family`.
 * Desktop 4.x rejects a `bigmodel` accessToken that accidentally equals
 * `zcodejwttoken` (stale ZCode JWT standing in for the MaaS login token).
 */
export function isUsableTeamLoginToken(
  store: Record<string, string>,
  family: CodingPlanFamily,
  loginToken: string | null,
): loginToken is string {
  if (!loginToken) return false;
  if (family === "bigmodel") {
    const zcodeJwt = store[ZCODE_JWT_CREDENTIAL_KEY]?.trim();
    if (zcodeJwt && loginToken === zcodeJwt) return false;
  }
  return true;
}

interface DesktopSettingShape {
  modelProviderFamilyModes?: Record<string, unknown>;
  providerFamilyConnectionSelections?: Record<
    string,
    {
      kind?: unknown;
      organizationId?: unknown;
      projectId?: unknown;
      productId?: unknown;
    } | null
  >;
}

function readDesktopSetting(credsDir: string): DesktopSettingShape | null {
  try {
    return JSON.parse(
      readFileSync(path.join(credsDir, "setting.json"), "utf8"),
    ) as DesktopSettingShape;
  } catch {
    return null;
  }
}

export type TeamSelectionLookup =
  | { readonly ok: true; readonly selection: TeamSelection }
  | {
      readonly ok: false;
      readonly reason: "team_selection_missing" | "team_api_key_mode" | "team_scope_missing";
    };

/**
 * Inspect `setting.json` for `family`'s Team Coding Plan selection, returning
 * either the normalized `TeamSelection` or a specific failure reason.
 */
export function inspectSelectedTeamContext(
  family: CodingPlanFamily,
  credsDir = path.dirname(ZCODE_CREDS_PATH),
): TeamSelectionLookup {
  const setting = readDesktopSetting(credsDir);
  if (setting?.modelProviderFamilyModes?.[family] === "apiKey") {
    return { ok: false, reason: "team_api_key_mode" };
  }
  const selection = setting?.providerFamilyConnectionSelections?.[family];
  if (selection?.kind !== "team-coding-plan") {
    return { ok: false, reason: "team_selection_missing" };
  }
  const organizationId = nonEmpty(selection.organizationId);
  const projectId = nonEmpty(selection.projectId);
  if (!organizationId || !projectId) {
    return { ok: false, reason: "team_scope_missing" };
  }
  const productId = nonEmpty(selection.productId) ?? undefined;
  return {
    ok: true,
    selection: {
      family,
      organizationId,
      projectId,
      ...(productId ? { productId } : {}),
    },
  };
}

/** The active Team Coding Plan selection for `family` in `setting.json`, or null. */
export function readSelectedTeamContext(
  family: CodingPlanFamily,
  credsDir = path.dirname(ZCODE_CREDS_PATH),
): TeamSelection | null {
  const res = inspectSelectedTeamContext(family, credsDir);
  return res.ok ? res.selection : null;
}

/** All valid Team Coding Plan selections currently configured in `setting.json`. */
export function readSelectedTeamContexts(
  credsDir = path.dirname(ZCODE_CREDS_PATH),
): TeamSelection[] {
  const setting = readDesktopSetting(credsDir);
  if (!setting?.providerFamilyConnectionSelections) return [];
  const out: TeamSelection[] = [];
  for (const family of Object.keys(setting.providerFamilyConnectionSelections)) {
    if (!isCodingPlanFamily(family)) continue;
    const res = inspectSelectedTeamContext(family, credsDir);
    if (res.ok) out.push(res.selection);
  }
  return out;
}

/** Latest cached entitlement verdict for `(selection, loginToken)`. */
export function teamPlanVerdict(selection: TeamSelection, loginToken: string): TeamPlanVerdict {
  return verdicts.get(verdictKey(selection, loginToken))?.verdict ?? { status: "unknown" };
}

/** Write a verdict into the cache (used by the validator and unit tests). */
export function setTeamPlanVerdict(
  selection: TeamSelection,
  loginToken: string,
  verdict: TeamPlanVerdict,
): void {
  verdicts.set(verdictKey(selection, loginToken), { at: Date.now(), verdict });
}

/** Test-only: clear all cached team verdicts and in-flight requests. */
export function resetTeamPlanVerdictsForTests(): void {
  verdicts.clear();
  inFlight.clear();
}

function authHeaderFor(family: CodingPlanFamily, loginToken: string): string {
  return family === "zai" ? `Bearer ${loginToken}` : loginToken;
}

async function fetchJsonEnvelope(url: string, headers: Record<string, string>): Promise<unknown> {
  const response = await network(url, {
    method: "GET",
    headers,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (response.status < 200 || response.status >= 300) return null;
  let parsed: unknown;
  try {
    parsed = (await response.json()) as unknown;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const envelope = parsed as { code?: unknown; data?: unknown };
  if (!SUCCESS_CODES.has(envelope.code)) return null;
  return envelope.data;
}

function hasSelectedTeamProject(customerData: unknown, selection: TeamSelection): boolean {
  if (!customerData || typeof customerData !== "object") return false;
  const orgs = (customerData as { organizations?: unknown }).organizations;
  if (!Array.isArray(orgs)) return false;
  for (const rawOrg of orgs) {
    const org = rawOrg as { organizationId?: unknown; projects?: unknown };
    const orgId = nonEmpty(org?.organizationId);
    if (!orgId || orgId !== selection.organizationId) continue;
    for (const rawProject of Array.isArray(org.projects) ? org.projects : []) {
      const project = rawProject as { projectId?: unknown; projectType?: unknown };
      const projectId = nonEmpty(project?.projectId);
      if (
        projectId === selection.projectId &&
        String(project?.projectType ?? "").trim() === TEAM_PROJECT_TYPE
      ) {
        return true;
      }
    }
  }
  return false;
}

function parseSubscribeDetailVerdict(data: unknown): TeamPlanVerdict {
  if (!data || typeof data !== "object") return { status: "unknown" };
  const detail = data as {
    hasSubscription?: unknown;
    status?: unknown;
    memberGrantStatus?: unknown;
  };
  if (typeof detail.hasSubscription !== "boolean") return { status: "unknown" };
  if (!detail.hasSubscription) return { status: "none" };
  if (detail.status === "EXPIRED") return { status: "none" };
  if (detail.status === "EFFECTIVE" && detail.memberGrantStatus === "UNASSIGNED") {
    return { status: "none" };
  }
  if (detail.status === "EFFECTIVE" && detail.memberGrantStatus === "VALID") {
    return { status: "entitled" };
  }
  return { status: "unknown" };
}

/**
 * Validate Team Coding Plan entitlement for `selection` against the upstream
 * Coding Plan API, caching decisive results (`entitled` / `none`). Transient
 * failures return `unknown` without overwriting a previously cached verdict.
 */
export async function validateTeamPlanEntitlement(
  selection: TeamSelection,
  loginToken: string,
): Promise<TeamPlanVerdict> {
  const key = verdictKey(selection, loginToken);
  const cached = verdicts.get(key);
  if (cached && Date.now() - cached.at < VERDICT_TTL_MS) {
    return cached.verdict;
  }
  const existing = inFlight.get(key);
  if (existing) return existing;

  const work: Promise<TeamPlanVerdict> = (async (): Promise<TeamPlanVerdict> => {
    const origin = FAMILY_ORIGIN[selection.family];
    const authHeader = authHeaderFor(selection.family, loginToken);
    try {
      const customerData = await fetchJsonEnvelope(`${origin}/api/biz/customer/getCustomerInfo`, {
        Authorization: authHeader,
        "Content-Type": "application/json",
      });
      if (
        !customerData ||
        !Array.isArray((customerData as { organizations?: unknown }).organizations)
      ) {
        return { status: "unknown" };
      }
      if (!hasSelectedTeamProject(customerData, selection)) {
        const next: TeamPlanVerdict = { status: "none" };
        verdicts.set(key, { at: Date.now(), verdict: next });
        return next;
      }

      const subData = await fetchJsonEnvelope(
        `${origin}/api/biz/team/subscribe/product/querySubscribeDetail`,
        {
          Authorization: authHeader,
          "bigmodel-organization": selection.organizationId,
          "bigmodel-project": selection.projectId,
        },
      );
      const next = parseSubscribeDetailVerdict(subData);
      if (next.status !== "unknown") {
        verdicts.set(key, { at: Date.now(), verdict: next });
      }
      return next;
    } catch (error) {
      log(
        `team-plan: entitlement query failed for ${selection.family}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return { status: "unknown" };
    }
  })().finally(() => {
    if (inFlight.get(key) === work) inFlight.delete(key);
  });

  inFlight.set(key, work);
  return work;
}

/**
 * Bounded warm of Team Coding Plan entitlement verdicts before the account
 * snapshot / dropdown read them (`syncProviderRegistry` / catalog probe).
 * Never throws and never blocks past `budgetMs`.
 */
export async function warmTeamPlanVerdict(
  budgetMs = 2_000,
  credsDir = path.dirname(ZCODE_CREDS_PATH),
): Promise<void> {
  const selections = readSelectedTeamContexts(credsDir);
  if (selections.length === 0) return;
  const store = readCredentialStoreSync();
  const tasks: Array<Promise<TeamPlanVerdict>> = [];
  for (const selection of selections) {
    const loginToken = codingPlanLoginToken(store, selection.family);
    if (!isUsableTeamLoginToken(store, selection.family, loginToken)) continue;
    tasks.push(validateTeamPlanEntitlement(selection, loginToken));
  }
  if (tasks.length === 0) return;
  const timer = new Promise<void>((resolve) => {
    const t = setTimeout(() => resolve(), budgetMs);
    t.unref?.();
  });
  try {
    await Promise.race([Promise.all(tasks).then(() => undefined), timer]);
  } catch {
    // validateTeamPlanEntitlement never throws — belt for future edits only.
  }
}
