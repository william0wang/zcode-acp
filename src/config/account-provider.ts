/**
 * Account-provider config: mirror the desktop host's
 * `provider/updateAccountConfig` push.
 *
 * 3.12+ app-servers build their provider registry from three sources: the
 * bundled `zcode-builtin.json` table, the personal `provider_config.json`, and
 * an ACCOUNT snapshot that the desktop host computes from the signed-in user's
 * plan state and pushes over `provider/updateAccountConfig`. Headless launches
 * have no host to push it, and standalone credential-derived entitlement
 * proved unreliable (2026-09: every `account:*` provider read `entitled:false`
 * while the desktop run of the same machine had
 * `account:bigmodel-individual-coding-plan` entitled — the GLM models the user's
 * config selects were missing from `settings.model.available` entirely, and
 * `session/setModel` failed with "Provider Registry 中不存在 Model").
 *
 * Pushing the snapshot ourselves restores parity: verified 2026-09, a push
 * turned `settings.model.available` from 3 third-party models into 21 including
 * `account:bigmodel-individual-coding-plan/GLM-5.3`, and the switch succeeded.
 *
 * The push needs the exact `basedOnZCodeBuiltinRevision` the runtime computed:
 * `zcode-builtin:<file.revision>:<sha256(resolve(activeConfigFilePath))>` (the
 * hash covers the PATH, not the bytes — verified against the runtime's own
 * logged revision). A mismatch is accepted by the schema but the registry
 * ignores it, so the path we hash must be the same one the CLI resolved.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { readCredentialStoreSync } from "../backend/credential-store.js";
import type { ZcodeBackend } from "../backend/client.js";
import { BUILTIN_PROVIDER_ENV, builtinProviderEnv } from "../backend/resolve.js";
import { log, warn, zcodePersonalProviderPath, ZCODE_CREDS_PATH } from "../utils.js";
import { bridgeOverlays, readCredentialConfig } from "./bridge-accounts.js";
import {
  codingPlanLoginToken,
  type CodingPlanFamily,
  hasOAuthLogin,
  isCodingPlanFamily,
} from "./project-token.js";
import { startPlanVerdict } from "./start-plan-verdict.js";
import {
  inspectSelectedTeamContext,
  isUsableTeamLoginToken,
  readSelectedTeamContexts,
  teamPlanVerdict,
  type TeamSelection,
} from "./team-plan-verdict.js";

/** The bundled provider-table file the CLI boots from. */
const PROVIDER_CONFIG_NAME = "zcode-builtin.json";

/** One provider rule in the bundled table. */
export interface BuiltinProviderRule {
  providerId: string;
  templateId?: string | null;
  providerName?: string;
  config?: {
    group?: string;
    builtinModelIds?: string[];
    access?: { type?: string; mode?: string; accountType?: string };
    api?: { type?: string; baseUrl?: string } | null;
  };
}

/** One rule of `providerConfigRules.templateRules` — what a rule's `templateId` names. */
export interface BuiltinTemplateRule {
  templateId: string;
  config?: { api?: { type?: string; baseUrl?: string } | null } | null;
}

/**
 * One rule of `modelConfigRules`. Every group carries the same `config`; the
 * matcher belongs to one group each — `modelMatch` (plus `apiTypeMatch` /
 * `baseUrlMatch` on the guarded groups), or the exact `providerId` + `modelId`
 * / `templateId` + `modelId` pair.
 */
export interface BuiltinModelRule {
  modelMatch?: string;
  apiTypeMatch?: string;
  baseUrlMatch?: string;
  providerId?: string;
  templateId?: string;
  modelId?: string;
  config?: { enabled?: boolean; properties?: { contextWindow?: number } | null } | null;
}

export interface BuiltinTable {
  revision?: number;
  config?: {
    providerConfigRules?: {
      providerRules?: BuiltinProviderRule[];
      templateRules?: BuiltinTemplateRule[];
    };
    modelConfigRules?: {
      modelRules?: BuiltinModelRule[];
      modelApiRules?: BuiltinModelRule[];
      providerSiteRules?: BuiltinModelRule[];
      templateModelRules?: BuiltinModelRule[];
      builtinProviderModelRules?: BuiltinModelRule[];
    };
  };
}

/**
 * Locate the built-in provider table — the process the backend will resolve to,
 * because `basedOnZCodeBuiltinRevision` hashes the PATH and the runtime rejects
 * a snapshot whose revision does not match its own.
 *
 * Order matters: the DERIVED injection first (that is the value `ensureBackend`
 * merges into the spawn env and therefore the path the CLI boots from), then
 * the ambient env as a fallback. Reading the ambient var first is wrong on a
 * desktop-attached host: it points at a version-keyed `runtime/provider/…`
 * copy, and hashing that path yields a revision the backend rejects
 * (verified 2026-09 — the push reported "received" but entitlement never
 * applied, switch stayed "Provider Registry 中不存在 Model").
 */
function builtinTablePath(): string | null {
  const injected = builtinProviderEnv()[BUILTIN_PROVIDER_ENV];
  if (injected) return injected;
  const fromEnv = process.env[BUILTIN_PROVIDER_ENV]?.trim();
  if (fromEnv) return fromEnv;
  const bundled =
    process.platform === "win32"
      ? path.join(
          process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"),
          "Programs",
          "ZCode",
          "resources",
          "config",
          "provider",
          PROVIDER_CONFIG_NAME,
        )
      : "/Applications/ZCode.app/Contents/Resources/config/provider/zcode-builtin.json";
  return existsSync(bundled) ? bundled : null;
}

let tableCache: { statKey: string; key: string; table: BuiltinTable; recentText?: string } | null =
  null;
let tableGeneration = 0;

/**
 * The parsed table, memoized by path, inode, size, mtime, and ctime. The
 * runtime-headers path reads it several times before every model request, and
 * the file is ~180 KB. Two immediate rewrites can share even the same ctime
 * on Windows. Compare the text during the first second and once more on
 * the first later read, then return to stat-only hits. Derived caches use
 * the parse generation so they also see changes within one timestamp tick.
 */
export function readBuiltinTable(): { table: BuiltinTable; file: string; key: string } | null {
  const file = builtinTablePath();
  if (!file) return null;
  try {
    const now = Date.now();
    const { ino, size, mtimeMs, ctimeMs } = statSync(file);
    const statKey = `${file}\0${ino}:${size}:${mtimeMs}:${ctimeMs}`;
    if (tableCache?.statKey !== statKey || tableCache.recentText !== undefined) {
      const text = readFileSync(file, "utf8");
      if (tableCache?.statKey !== statKey || tableCache.recentText !== text) {
        const table = JSON.parse(text) as BuiltinTable;
        tableCache = { statKey, key: `${statKey}:${++tableGeneration}`, table };
      }
      tableCache.recentText = Math.abs(now - ctimeMs) < 1000 ? text : undefined;
    }
    return { table: tableCache.table, file, key: tableCache.key };
  } catch (e) {
    warn(
      `account-provider: unreadable provider table (${e instanceof Error ? e.message : String(e)})`,
    );
    return null;
  }
}

/**
 * The revision the runtime derives for the bundled table:
 * `zcode-builtin:<revision>:<sha256(path)>`. The hash is over the resolved
 * PATH (verified against the runtime's logged `configRevision`), so it must be
 * computed from the exact path we hand the backend.
 */
function builtinRevision(file: string, revision: number | undefined): string {
  const hash = createHash("sha256").update(path.resolve(file)).digest("hex");
  return `zcode-builtin:${revision ?? 0}:${hash}`;
}

/**
 * Map a config.json builtin provider id to the account-provider id the
 * registry actually exposes. `builtin:<family>-coding-plan` is the
 * individual-plan spelling in config.json, while the table names it
 * `account:<family>-individual-coding-plan`; other plan spellings match
 * one-to-one. Unknown ids pass through unchanged.
 */
export function accountProviderIdFor(providerId: string): string {
  if (!providerId.startsWith("builtin:")) return providerId;
  const rules =
    readBuiltinTable()?.table.config?.providerConfigRules?.providerRules?.filter(
      (r) => r.config?.access?.type === "zhipu-account",
    ) ?? [];
  const slug = providerId.slice("builtin:".length); // e.g. "bigmodel-coding-plan"
  // "<family>-<plan>" — split on the FIRST dash so multi-hyphen families survive.
  const dash = slug.indexOf("-");
  if (dash <= 0) return providerId;
  const family = slug.slice(0, dash);
  let plan = slug.slice(dash + 1); // "coding-plan" | "start-plan"
  if (plan === "coding-plan") plan = "individual-coding-plan";
  const hit = rules.find(
    (r) => r.config?.access?.accountType === family && r.config?.access?.mode === plan,
  );
  return hit?.providerId ?? providerId;
}

/** Reverse map: account-provider id → the config.json id it corresponds to. */
export function configProviderIdFor(providerId: string): string {
  if (!providerId.startsWith("account:")) return providerId;
  const rule = readBuiltinTable()?.table.config?.providerConfigRules?.providerRules?.find(
    (r) => r.providerId === providerId,
  );
  const family = rule?.config?.access?.accountType;
  const mode = rule?.config?.access?.mode;
  if (family && mode) {
    const plan = mode === "individual-coding-plan" ? "coding-plan" : mode;
    return `builtin:${family}-${plan}`;
  }
  // Table-absent fallback (headless Linux: no desktop app bundle to read).
  // Match the table-present mapping above: `start-plan` and `team-coding-plan`
  // keep their distinct suffixes so team entitlement and provider identity
  // never collide with the individual coding plan (`builtin:<f>-coding-plan`).
  // Unknown shapes (off-peak, custom ids) pass through unchanged so
  // model-limit lookups keep working without the table.
  const m = /^account:([a-z0-9]+)-(start-plan|team-coding-plan|(?:individual-)?coding-plan)$/.exec(
    providerId,
  );
  if (m) {
    const plan = m[2] === "start-plan" || m[2] === "team-coding-plan" ? m[2] : "coding-plan";
    return `builtin:${m[1]}-${plan}`;
  }
  return providerId;
}

/**
 * The decrypted api-key for an INDIVIDUAL coding plan from the encrypted
 * credential store (`account-provider:coding-plan:account:<plan>:account:<uid>:
 * api-key` — the uid segment is the signed-in account), or null when the store
 * holds no such entry.
 *
 * Team keys are deliberately not served: the store keeps a team api-key even
 * when the desktop's own snapshot says the team plan is not entitled
 * (observed 2026-10: both keys present, desktop verdict individual=true /
 * team=false) — key presence over-claims — and a team request additionally
 * needs organization/project headers this bridge cannot source.
 */
function storeIndividualCodingPlanKey(accountProviderId: string): string | null {
  const slug = accountProviderId.slice("account:".length);
  if (!slug.endsWith("-individual-coding-plan")) return null;
  const prefix = `account-provider:coding-plan:account:${slug}:account:`;
  for (const [key, value] of Object.entries(readCredentialStoreSync())) {
    if (key.startsWith(prefix) && key.endsWith(":api-key")) {
      const apiKey = value.trim();
      return apiKey || null;
    }
  }
  return null;
}

/**
 * The decrypted `zcodejwttoken` from the encrypted credential store — the
 * Start Plan bearer JWT the 3.15+ desktop host serves for `account:*-start-plan`
 * over `interaction/requestProviderRuntimeHeaders` (`AccountProviderRequestAuthService.resolveCurrent`).
 */
const ZCODE_JWT_CREDENTIAL_KEY = "zcodejwttoken";

export function storeStartPlanJwt(): string | null {
  return readCredentialStoreSync()[ZCODE_JWT_CREDENTIAL_KEY]?.trim() || null;
}

/**
 * The plans the user actually holds, keyed by the LEGACY `builtin:<family>-<plan>`
 * id — the id every entitlement source below speaks.
 *
 * On-disk signals, ranked by authority:
 *
 *   1. `config.json` (legacy CLI config) — `builtin:*` entries with
 *      `enabled:true` AND an apiKey. Still written by the app.
 *      (`coding-plan-cache.json`, the 3.12–3.14 desktop's availability
 *      verdict, is deliberately NOT read: those were transitional releases,
 *      and a leftover cache surviving a 3.15+ upgrade would suppress the
 *      OAuth union below — #359.)
 *   2. The encrypted credential store (#320) — a fresh desktop-only install
 *      writes no config.json; its plan api-keys live only in
 *      `~/.zcode/v2/credentials.json`. Weaker evidence than enablement (the
 *      store also keeps keys for plans the account does not currently hold),
 *      so it only speaks when no verdict-bearing source said anything at all,
 *      and only for individual plans (see storeIndividualCodingPlanKey).
 *   3. `setting.json` — last resort: the Settings UI's remembered pick per
 *      family. A SELECTION record, not an entitlement. The 3.15+ spelling
 *      (`providerFamilyConnectionSelections`, an individual coding plan
 *      backed by an OAuth sign-in in the store) is stronger than a mere pick:
 *      it names the connection the desktop CURRENTLY runs, and both of its
 *      signals only exist on a 3.15+ layout — so it is also UNIONED with the
 *      sources above UNCONDITIONALLY: no older on-disk signal can speak
 *      against it, and a leftover config.json entry for another family must
 *      not hide the active OAuth plan (its request auth project-token.ts
 *      mints on demand).
 *
 * Bridge accounts (`acp-accounts.json`, written by `zcode-acp setup`) sit
 * above the whole ladder: an explicit user key entitles its family's
 * individual coding plan, because deliberate user input beats any stale
 * on-disk signal. Only families the credential overlay applied count (see
 * bridgeOverlays), so a family whose installed catalog is unusable gains
 * nothing. They never count as a verdict, so an account for one family
 * leaves source 2 open for the other.
 *
 * Manual plan keys from provider_config.json (`zhipu-coding-plan-api-key`
 * rules, #344) sit at the source-1 tier — see manualCodingPlanKeys below.
 *
 * Verified 2026-09/10 against the desktop's own pushed account snapshot and
 * a real credential store.
 */
/**
 * Manual coding-plan api keys from provider_config.json (#344).
 *
 * The desktop's Settings → Model Provider → "Use API key" flow writes the plan
 * key as a personal rule with access type `zhipu-coding-plan-api-key`, while
 * an OAuth login writes NO legacy config.json key at all — so a 3.12+
 * desktop-only machine had no entitlement source the ladder above could read:
 * every account model switch failed with "Provider Registry 中不存在 Model"
 * and the reporter had to copy the key into config.json by hand. These rules
 * are the same tier as config.json's builtin entries — an explicit user key,
 * not an enablement signal — so they ADD to the ladder without arming
 * sawVerdict, and a config.json disable on the same family does not suppress
 * them.
 *
 * The family comes from the rule's api.baseUrl (the official coding-plan
 * endpoints; the rule id itself — e.g. `zai-api` — is user-chosen and carries
 * no family promise). Upstream plans to fold this access type back into
 * plain `api-key` (todo-157, domain-gated) — matching then moves to the
 * baseUrl alone, which this already reads.
 */
function manualCodingPlanKeys(): Map<string, string> {
  const families = codingPlanFamiliesByBaseUrl();
  const out = new Map<string, string>();
  for (const rule of readPersonalProviderRules()) {
    if (rule.enabled === false) continue;
    if (rule.config?.access?.type !== "zhipu-coding-plan-api-key") continue;
    const apiKey = rule.config.access.apiKey?.trim();
    const baseUrl = rule.config.api?.baseUrl?.replace(/\/+$/, "");
    const family = baseUrl ? families.get(baseUrl) : undefined;
    if (!apiKey || !family) continue;
    out.set(`builtin:${family}-coding-plan`, apiKey);
  }
  return out;
}

/** A provider rule in the desktop's personal provider_config.json (3.12+). */
export interface PersonalProviderRule {
  providerId?: string;
  templateId?: string | null;
  enabled?: boolean;
  config?: {
    access?: { type?: string; apiKey?: string };
    api?: { type?: string; baseUrl?: string } | null;
  };
}

let personalRulesCache: {
  statKey: string;
  key: string;
  rules: PersonalProviderRule[];
  recheck: boolean;
} | null = null;

/**
 * Equal-length edits can share a ctime tick. Check the content for the first
 * second and once more on the next lookup, then use stat alone. The digest
 * identifies the exact text parsed without keeping a copy of personal config.
 */
export function readPersonalProviderSnapshot() {
  const file = zcodePersonalProviderPath();
  try {
    const now = Date.now();
    const { ino, size, mtimeMs, ctimeMs } = statSync(file);
    const statKey = `${file}\0${ino}:${size}:${mtimeMs}:${ctimeMs}`;
    if (personalRulesCache?.statKey === statKey && !personalRulesCache.recheck) {
      return personalRulesCache;
    }
    const text = readFileSync(file, "utf8");
    const key = `${file}\0${createHash("sha256").update(text).digest("hex")}`;
    const recheck = Math.abs(now - ctimeMs) < 1000;
    if (personalRulesCache?.key === key) {
      personalRulesCache.statKey = statKey;
      personalRulesCache.recheck = recheck;
    } else {
      const parsed = JSON.parse(text) as {
        config?: { providerConfigRules?: { providerRules?: unknown } };
      };
      const rules = parsed.config?.providerConfigRules?.providerRules;
      personalRulesCache = {
        statKey,
        recheck,
        key,
        // A hand-edited file can carry any shape; only a list is usable.
        rules: Array.isArray(rules) ? (rules as PersonalProviderRule[]) : [],
      };
    }
    return personalRulesCache;
  } catch {
    personalRulesCache = null;
    return null;
  }
}

export function readPersonalProviderRules(): PersonalProviderRule[] {
  return readPersonalProviderSnapshot()?.rules ?? [];
}

/**
 * baseUrl → family for the OFFICIAL individual coding-plan endpoints. Derived
 * from the installed table (a zhipu-account rule's api.baseUrl IS its family's
 * coding-plan endpoint), with the frozen official pair as the table-absent
 * fallback (headless Linux): api.z.ai → zai, open.bigmodel.cn → bigmodel —
 * the same endpoints the shipped table carries.
 */
function codingPlanFamiliesByBaseUrl(): Map<string, string> {
  const out = new Map<string, string>([
    ["https://api.z.ai/api/anthropic", "zai"],
    ["https://open.bigmodel.cn/api/anthropic", "bigmodel"],
  ]);
  for (const rule of readBuiltinTable()?.table.config?.providerConfigRules?.providerRules ?? []) {
    if (rule.config?.access?.type !== "zhipu-account") continue;
    if (rule.config?.access?.mode !== "individual-coding-plan") continue;
    const family = rule.config?.access?.accountType;
    const baseUrl = rule.config?.api?.baseUrl?.replace(/\/+$/, "");
    if (family && baseUrl) out.set(baseUrl, family);
  }
  return out;
}

function entitledBuiltinProviders(): Set<string> {
  const out = desktopEntitledBuiltinProviders();
  for (const family of Object.keys(bridgeOverlays())) out.add(`builtin:${family}-coding-plan`);
  for (const legacyId of manualCodingPlanKeys().keys()) out.add(legacyId);
  return out;
}

/**
 * The official individual coding plans for a machine whose built-in table the
 * bridge cannot find (a PATH install without the desktop bundle —
 * `builtinProviderEnv` derives nothing from a bin link): the two rules the
 * shipped table carries, under the provider ids the CLI records a login.
 */
const FROZEN_CODING_PLAN_PROVIDERS: ReadonlyArray<{
  providerId: string;
  family: CodingPlanFamily;
}> = [
  { providerId: "account:zai-individual-coding-plan", family: "zai" },
  { providerId: "account:bigmodel-individual-coding-plan", family: "bigmodel" },
];

/** The table's individual coding-plan rules; the frozen official pair when no table is found. */
function standaloneCodingPlanProviders(): Array<{ providerId: string; family: CodingPlanFamily }> {
  const rules = readBuiltinTable()?.table.config?.providerConfigRules?.providerRules;
  if (!rules) return [...FROZEN_CODING_PLAN_PROVIDERS];
  const out: Array<{ providerId: string; family: CodingPlanFamily }> = [];
  for (const rule of rules) {
    const access = rule.config?.access;
    const family = access?.accountType;
    if (
      access?.type !== "zhipu-account" ||
      access.mode !== "individual-coding-plan" ||
      !family ||
      !isCodingPlanFamily(family)
    )
      continue;
    out.push({ providerId: rule.providerId, family });
  }
  return out;
}

/** ZCode CLI writes the provider identity and auth source after resolving the plan at login. */
function standaloneOAuthCodingPlanFamily(): CodingPlanFamily | undefined {
  const store = readCredentialStoreSync();
  const matches: CodingPlanFamily[] = [];
  for (const { providerId, family } of standaloneCodingPlanProviders()) {
    const key = `account-provider:${providerId}`;
    if (store[`${key}:auth-source`] !== "oauth" || !store[`${key}:identity`]?.trim()) continue;
    if (codingPlanLoginToken(store, family)) matches.push(family);
  }
  return matches.length === 1 ? matches[0] : undefined;
}

/**
 * Coding-plan families whose 3.15+ desktop connection is an active OAuth
 * individual coding plan (`setting.json` `providerFamilyConnectionSelections`
 * + an `oauth:<family>:access_token` in the credential store, not switched to
 * `apiKey` mode in `modelProviderFamilyModes`). On a CLI-only install, use
 * the standalone connection when it identifies a single plan.
 */
function oauthSelectedCodingPlanFamilies(
  credsDir = path.dirname(ZCODE_CREDS_PATH),
): Set<CodingPlanFamily> {
  const out = new Set<CodingPlanFamily>();
  try {
    const setting = JSON.parse(readFileSync(path.join(credsDir, "setting.json"), "utf8")) as {
      modelProviderFamilyModes?: Record<string, unknown>;
      providerFamilyConnectionSelections?: Record<string, { kind?: unknown } | null>;
    };
    for (const [family, selection] of Object.entries(
      setting.providerFamilyConnectionSelections ?? {},
    )) {
      if (selection?.kind !== "individual-coding-plan") continue;
      if (setting.modelProviderFamilyModes?.[family] === "apiKey") continue;
      if (!isCodingPlanFamily(family) || !hasOAuthLogin(family)) continue;
      out.add(family);
    }
  } catch (error) {
    // A malformed or unreadable Desktop preference may contain an explicit selection.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      const family = standaloneOAuthCodingPlanFamily();
      if (family) out.add(family);
    }
  }
  return out;
}

/**
 * Families entitled for Start Plan.
 *
 * Authoritative source (issue #406): the billing/balance verdict warmed by
 * `queryStartPlan` (quota/startplan.ts → config/start-plan-verdict.ts).
 * `entitled` entitles every coding-plan family with an OAuth login — the
 * 3.17+ desktop serves Start Plan as an OVERLAY whose
 * `providerFamilyConnectionSelections` entry stays `individual-coding-plan`
 * forever (observed: ~294M Start Plan tokens billed while the flag never
 * flipped; flipping it by hand breaks the desktop's own credential
 * resolution, so it is not a safe lever either way). `none` (billing
 * queried, no active plan) suppresses even a start-plan flag — billing wins
 * in both directions, mirroring upstream codingPlanProviderAvailability.ts
 * (`hasActiveStartPlan`).
 *
 * `unknown` (never queried / query failed — offline bridge, rate limit)
 * keeps the legacy on-disk gate: ONLY a `start-plan` connection selection
 * entitles (observed 2026-11-10: an OAuth sign-in for the individual Coding
 * Plan leaves `zcodejwttoken` in the store without a Start Plan holding — a
 * login alone must not light up GLM-5.2/GLM-5-Turbo from the table's
 * start-plan rule).
 *
 * In every branch the family additionally needs the store's `zcodejwttoken`,
 * the family's OAuth login, and not `apiKey` mode.
 * `providerFamilyDomain` / `oauth:active_provider` name the ACTIVE family,
 * not a plan holding — deliberately not entitlement sources.
 */
function oauthEntitledStartPlanFamilies(
  credsDir = path.dirname(ZCODE_CREDS_PATH),
): Set<CodingPlanFamily> {
  const out = new Set<CodingPlanFamily>();
  if (!storeStartPlanJwt()) return out;
  let modes: Record<string, unknown> | undefined;
  const flagFamilies = new Set<CodingPlanFamily>();
  try {
    const setting = JSON.parse(readFileSync(path.join(credsDir, "setting.json"), "utf8")) as {
      modelProviderFamilyModes?: Record<string, unknown>;
      providerFamilyConnectionSelections?: Record<string, { kind?: unknown } | null>;
    };
    modes = setting.modelProviderFamilyModes;
    for (const [family, selection] of Object.entries(
      setting.providerFamilyConnectionSelections ?? {},
    )) {
      // Legacy gate (verdict `unknown` only): an individual-coding-plan
      // selection is a different plan that merely shares the OAuth login
      // and the store's JWT.
      if (selection?.kind !== "start-plan") continue;
      if (!isCodingPlanFamily(family)) continue;
      flagFamilies.add(family);
    }
  } catch {
    // setting.json absent (headless-only) — only the billing verdict can entitle
  }
  const verdict = startPlanVerdict();
  const selected: Iterable<CodingPlanFamily> =
    verdict.status === "entitled"
      ? // One account-level JWT serves the single start-plan gateway; entitle
        // every family the store actually holds an OAuth login for.
        (["zai", "bigmodel"] as const)
      : verdict.status === "none"
        ? []
        : flagFamilies;
  for (const family of selected) {
    if (modes?.[family] === "apiKey") continue;
    if (!hasOAuthLogin(family)) continue;
    out.add(family);
  }
  return out;
}

/**
 * The billing grant's capability models (lowercased) when the verdict is
 * `entitled` and carries any, else null — the filter that keeps unbilled
 * bundled-table models (GLM-5.2 / GLM-5-Turbo under a glm-5.3-flash-only
 * grant) out of the dropdown and the pushed snapshot (#406: "selecting those
 * two likely fails billing"). Null (verdict unknown, or a grant with no
 * capability list) keeps the table's full list.
 */
function startPlanBillingModelFilter(): Set<string> | null {
  const verdict = startPlanVerdict();
  if (verdict.status !== "entitled" || verdict.modelIds.length === 0) return null;
  return new Set(verdict.modelIds.map((id) => id.toLowerCase()));
}

/**
 * Coding-plan families whose 4.x desktop connection selects an active Team
 * Coding Plan (`setting.json` `providerFamilyConnectionSelections` with
 * `kind: "team-coding-plan"` + non-empty `organizationId`/`projectId`, not in
 * `apiKey` mode, valid OAuth login, and a verified `entitled` verdict from
 * `team-plan-verdict.ts`).
 */
function oauthEntitledTeamPlanFamilies(
  credsDir = path.dirname(ZCODE_CREDS_PATH),
): Set<CodingPlanFamily> {
  const out = new Set<CodingPlanFamily>();
  const selections = readSelectedTeamContexts(credsDir);
  if (selections.length === 0) return out;
  const store = readCredentialStoreSync();
  for (const selection of selections) {
    const loginToken = codingPlanLoginToken(store, selection.family);
    if (!isUsableTeamLoginToken(store, selection.family, loginToken)) continue;
    if (teamPlanVerdict(selection, loginToken).status !== "entitled") continue;
    out.add(selection.family);
  }
  return out;
}

/** Sources 1-3 above, read from the raw desktop files only. */
function desktopEntitledBuiltinProviders(): Set<string> {
  const out = new Set<string>();
  const credsDir = path.dirname(ZCODE_CREDS_PATH);
  let sawVerdict = false;
  // 1) Legacy config.json (still the app's own provider enablement).
  try {
    const cfg = JSON.parse(readFileSync(ZCODE_CREDS_PATH, "utf8")) as {
      provider?: Record<string, { enabled?: boolean; options?: { apiKey?: string } }>;
    };
    let builtinEntries = 0;
    for (const [pid, p] of Object.entries(cfg.provider ?? {})) {
      if (!pid.startsWith("builtin:")) continue;
      builtinEntries += 1;
      if (p?.enabled === true && p.options?.apiKey) out.add(pid);
    }
    if (builtinEntries > 0) sawVerdict = true;
  } catch {
    // unreadable config — the other sources decide
  }
  // The 3.15+ OAuth selection (`providerFamilyConnectionSelections` + an
  // OAuth login in the store) is UNIONED unconditionally: both signals only
  // exist on a 3.15+ layout, so no older on-disk signal can speak against
  // it — and a leftover config.json entry for another family must not hide
  // the active OAuth family (#357). The 3.12–3.14 availability cache is
  // deliberately not consulted (transitional releases; a leftover cache
  // surviving a 3.15+ upgrade would suppress this union — #359).
  for (const family of oauthSelectedCodingPlanFamilies(credsDir)) {
    out.add(`builtin:${family}-coding-plan`);
  }
  for (const family of oauthEntitledStartPlanFamilies(credsDir)) {
    out.add(`builtin:${family}-start-plan`);
  }
  // A Team plan is independent of the individual sources below (upstream loads
  // the individual provider's stored plan key regardless of the selected
  // kind), so its verdict joins at every exit instead of feeding `out` here:
  // counted among them it satisfied the early return, source 2) never ran, and
  // an individual plan evidenced only by its stored key vanished as soon as
  // the desktop selected a team.
  const teamFamilies = oauthEntitledTeamPlanFamilies(credsDir);
  const withTeams = (): Set<string> => {
    for (const family of teamFamilies) out.add(`builtin:${family}-team-coding-plan`);
    return out;
  };
  if (out.size > 0) return withTeams();
  // 2) Fresh desktop-only layout (#320): no verdict-bearing source spoke, but
  //    the encrypted store holds the account's individual plan key.
  if (!sawVerdict) {
    const rules =
      readBuiltinTable()?.table.config?.providerConfigRules?.providerRules?.filter(
        (r) => r.config?.access?.type === "zhipu-account",
      ) ?? [];
    for (const rule of rules) {
      if (rule.config?.access?.mode !== "individual-coding-plan") continue;
      if (storeIndividualCodingPlanKey(rule.providerId)) {
        out.add(configProviderIdFor(rule.providerId));
      }
    }
  }
  // A team verdict is an authoritative source too: it keeps the pick record
  // (3) out exactly like the sources above.
  if (out.size > 0 || teamFamilies.size > 0) return withTeams();
  // 3) Last resort only (everything above empty — a machine that has never
  //    written them): the Settings UI's remembered pick per family. This is a
  //    SELECTION record, not an entitlement — `zai` sitting there means the
  //    user opened that family's picker, not that the plan is held (observed
  //    2026-09: it named an unentitled zai plan). Never union it with the
  //    authoritative sources above.
  try {
    const setting = JSON.parse(readFileSync(path.join(credsDir, "setting.json"), "utf8")) as {
      modelProviderFamilySelectedKeys?: Record<string, string>;
    };
    for (const selected of Object.values(setting.modelProviderFamilySelectedKeys ?? {})) {
      const m = /(builtin:[a-z0-9-]+)/.exec(selected);
      if (m) out.add(m[1]!);
    }
  } catch {
    // setting.json absent (headless-only) — nothing to infer
  }
  return withTeams();
}

/**
 * Dropdown entries for the entitled individual coding plans, straight from the
 * bundled table: the models a desktop-only layout with no config.json (3.15+
 * after an OAuth sign-in) can actually run. Without them the dropdown fell
 * back to the fresh-install BigModel default, which an account entitled to
 * another family cannot use ("Select a model before continuing").
 */
export function entitledCodingPlanModels(): Array<{
  providerId: string;
  providerName: string;
  modelId: string;
}> {
  const rules =
    readBuiltinTable()?.table.config?.providerConfigRules?.providerRules?.filter(
      (r) =>
        r.config?.access?.type === "zhipu-account" &&
        (r.config.access.mode === "individual-coding-plan" ||
          r.config.access.mode === "team-coding-plan" ||
          r.config.access.mode === "start-plan"),
    ) ?? [];
  if (rules.length === 0) return [];
  const entitled = entitledBuiltinProviders();
  const billingModels = startPlanBillingModelFilter();
  const out: Array<{ providerId: string; providerName: string; modelId: string }> = [];
  for (const rule of rules) {
    const providerId = configProviderIdFor(rule.providerId);
    if (!entitled.has(providerId)) continue;
    const startPlanFilter = rule.config?.access?.mode === "start-plan" ? billingModels : null;
    for (const modelId of rule.config?.builtinModelIds ?? []) {
      if (startPlanFilter && !startPlanFilter.has(modelId.toLowerCase())) continue;
      out.push({ providerId, providerName: rule.providerName ?? providerId, modelId });
    }
  }
  return out;
}

/**
 * The family of `accountProviderId` when it names a Team Coding Plan provider
 * (`account:<family>-team-coding-plan` or a bundled rule with
 * `mode === "team-coding-plan"`), else null.
 */
export function teamCodingPlanFamilyFor(
  accountProviderId: string | undefined,
): CodingPlanFamily | null {
  if (!accountProviderId?.startsWith("account:")) return null;
  const rule = readBuiltinTable()?.table.config?.providerConfigRules?.providerRules?.find(
    (r) => r.providerId === accountProviderId,
  );
  if (rule) {
    if (rule.config?.access?.mode !== "team-coding-plan") return null;
    const family = rule.config.access.accountType;
    return family && isCodingPlanFamily(family) ? family : null;
  }
  const m = /^account:([a-z0-9]+)-team-coding-plan$/u.exec(accountProviderId);
  return m?.[1] && isCodingPlanFamily(m[1]) ? m[1] : null;
}

export type TeamRequestContextResult =
  | { readonly ok: true; readonly family: CodingPlanFamily; readonly team: TeamSelection }
  | {
      readonly ok: false;
      readonly family: CodingPlanFamily;
      readonly reason:
        | "team_selection_missing"
        | "team_api_key_mode"
        | "team_scope_missing"
        | "team_login_required";
    };

/**
 * Resolve the selected Team Coding Plan context and verify that an OAuth login
 * token is present for `accountProviderId`, or return a specific failure reason.
 * Returns null only when `accountProviderId` is NOT a Team Coding Plan provider.
 */
export function resolveTeamRequestContext(
  accountProviderId: string | undefined,
  credsDir = path.dirname(ZCODE_CREDS_PATH),
): TeamRequestContextResult | null {
  const family = teamCodingPlanFamilyFor(accountProviderId);
  if (!family) return null;
  const selection = inspectSelectedTeamContext(family, credsDir);
  if (!selection.ok) {
    return { ok: false, family, reason: selection.reason };
  }
  const store = readCredentialStoreSync();
  const loginToken = codingPlanLoginToken(store, family);
  if (!isUsableTeamLoginToken(store, family, loginToken)) {
    return { ok: false, family, reason: "team_login_required" };
  }
  return { ok: true, family, team: selection.selection };
}

/**
 * The family whose OAuth sign-in can mint request auth for `accountProviderId`
 * (an entitled individual coding plan with no static key anywhere), or null.
 * Checked only after `codingPlanRequestAuthFor` found no key, so a bridge
 * account, config.json, a manual key or a stored plan key always wins.
 */
export function oauthProjectTokenFamilyFor(
  accountProviderId: string | undefined,
): CodingPlanFamily | null {
  const legacyId = entitledIndividualPlanLegacyId(accountProviderId);
  const family = legacyId ? /^builtin:([a-z0-9]+)-coding-plan$/u.exec(legacyId)?.[1] : undefined;
  if (!family || !isCodingPlanFamily(family) || !hasOAuthLogin(family)) return null;
  return family;
}

/**
 * The legacy `builtin:<family>-coding-plan` id of `accountProviderId` when it
 * is an INDIVIDUAL coding plan the account ladder entitles, else null — the
 * shared gate of every request-auth source (static keys and the OAuth
 * project-token exchange alike).
 */
function entitledIndividualPlanLegacyId(accountProviderId: string | undefined): string | null {
  if (!accountProviderId?.startsWith("account:")) return null;
  const rule = readBuiltinTable()?.table.config?.providerConfigRules?.providerRules?.find(
    (r) => r.providerId === accountProviderId,
  );
  const individual =
    rule?.config?.access?.mode === "individual-coding-plan" ||
    (!rule && accountProviderId.endsWith("-individual-coding-plan"));
  if (!individual) return null;
  const legacyId = configProviderIdFor(accountProviderId);
  if (legacyId === accountProviderId) return null;
  return entitledBuiltinProviders().has(legacyId) ? legacyId : null;
}

/**
 * Whether the CLI's client request signing can parse `apiKey` as its
 * credential (#450 — parity with the desktop 4.0.0 bundle's credential
 * parser): either a bigmodel project-access-token JWT — three base64url JSON
 * parts whose header says `{alg:"HS256", typ:"JWT", sign_type:"SIGN"}` and
 * whose payload carries `{token_use:"project_access", api_key}` — or a plain
 * console key in `id.secret` shape (exactly one dot, both halves non-empty).
 * A malformed 3-part string does NOT fall through to the `id.secret` path:
 * the signer rejects it outright, and everything it rejects kills the model
 * request CLOSED before any network IO ("Client signing failed closed").
 */
export function signingCredentialShapeOk(apiKey: string): boolean {
  const parts = apiKey.split(".");
  if (parts.length === 3 && parts[2]) {
    const decode = (part: string): Record<string, unknown> | undefined => {
      try {
        const b64 = part.replace(/-/g, "+").replace(/_/g, "/");
        return JSON.parse(Buffer.from(b64, "base64").toString("utf8")) as Record<string, unknown>;
      } catch {
        return undefined;
      }
    };
    const header = parts[0] ? decode(parts[0]) : undefined;
    const payload = parts[1] ? decode(parts[1]) : undefined;
    return (
      header?.["alg"] === "HS256" &&
      header?.["typ"] === "JWT" &&
      header?.["sign_type"] === "SIGN" &&
      payload?.["token_use"] === "project_access" &&
      typeof payload?.["api_key"] === "string" &&
      payload["api_key"].length > 0
    );
  }
  const dot = apiKey.indexOf(".");
  return (
    dot > 0 &&
    dot === apiKey.lastIndexOf(".") &&
    apiKey.slice(0, dot).trim().length > 0 &&
    apiKey.slice(dot + 1).trim().length > 0
  );
}

/** Once-per-process skip notices for signing-incompatible keys, keyed `<id>:<source>`. */
const SIGNING_SHAPE_SKIPS = new Set<string>();

/**
 * The request auth the bridge can serve for an `account:*` coding-plan model,
 * or null when it cannot answer.
 *
 * The 3.12+ backend asks its host for provider runtime headers before EVERY
 * model request on a `zhipu-account` provider (bundle-verified: the only other
 * suppliers are the desktop host and the CLI's own "standalone" credential
 * pair, whose identity half this machine never wrote). The desktop answers
 * with the plan's API key; the bridge serves the same plan's key from
 * whichever source is CURRENT: a manual key in provider_config.json (3.12+,
 * #344) outranks the frozen legacy config.json, and a fresh desktop-only
 * install writes no config.json at all — its plan key lives only in the
 * encrypted credential store (#320). Only the individual coding plan is
 * served: start-plan needs an Aliyun captcha (stays refused, issue #123), and
 * team keys are not entitlement evidence (see storeIndividualCodingPlanKey).
 *
 * `opts.signingShapeGate` (#450, passed by the caller from
 * `desktopBundleAtLeast(CLIENT_SIGNING_BUNDLE_FLOOR)`): on a signing bundle a
 * key the signer cannot parse is WORSE than no key — it fails every model
 * request closed with no unsigned fallback. Such a rung is skipped (warned
 * once per process) so the ladder falls through to the next source and
 * finally to the OAuth project-token exchange, whose PATs parse by
 * construction. Callers pass the gate explicitly so tests stay
 * machine-independent.
 */
export function codingPlanRequestAuthFor(
  accountProviderId: string | undefined,
  opts: { signingShapeGate?: boolean } = {},
): { apiKey: string } | null {
  const legacyId = entitledIndividualPlanLegacyId(accountProviderId);
  if (!legacyId || !accountProviderId) return null;
  const family = /^builtin:([a-z0-9]+)-coding-plan$/u.exec(legacyId)?.[1];
  const gate = opts.signingShapeGate === true;
  const serve = (apiKey: string | undefined, source: string): { apiKey: string } | null => {
    if (!apiKey) return null;
    if (!gate || signingCredentialShapeOk(apiKey)) return { apiKey };
    const mark = `${legacyId}:${source}`;
    if (!SIGNING_SHAPE_SKIPS.has(mark)) {
      SIGNING_SHAPE_SKIPS.add(mark);
      warn(
        `  ⚠ ${source} key for ${legacyId} cannot be parsed for client request signing ` +
          "(an id.secret console key or a project-access JWT is required) — skipped; " +
          "re-run `zcode-acp setup` with a console key",
      );
    }
    return null;
  };
  // 1) Explicit bridge account (`zcode-acp setup`) always wins, even over a
  //    3.15+ OAuth sign-in.
  if (family && isCodingPlanFamily(family)) {
    const bridge = serve(bridgeOverlays()[family]?.apiKey?.trim(), "bridge account");
    if (bridge) return bridge;
  }
  // 2) The desktop's own manual plan key (#344): 3.12+ writes it to
  //    provider_config.json, never config.json — a `zhipu-coding-plan-api-key`
  //    rule can only exist on a 3.12+ layout, where config.json is frozen at
  //    its pre-3.12 state. Rank it ABOVE that frozen file (and above the
  //    3.15+ OAuth exchange: an explicit key the user typed beats the login),
  //    but below the bridge's own setups.
  const manual = serve(manualCodingPlanKeys().get(legacyId), "provider_config.json");
  if (manual) return manual;
  // When 3.15+ `setting.json` selects this family's individual coding plan in
  // OAuth mode (backed by an `oauth:<family>:access_token` in the store), any
  // static key left in pre-3.12 `config.json` or pre-3.15 `credentials.json`
  // is a stale pre-upgrade artifact (3.12+ stopped writing `config.json`, and
  // 3.15+ switched OAuth plans to short-lived project tokens). Skip those so
  // `answerProviderRuntimeHeaders` falls through to `resolveOAuthProjectToken`.
  const oauthActive =
    Boolean(family && isCodingPlanFamily(family)) &&
    oauthSelectedCodingPlanFamilies().has(family as CodingPlanFamily);
  if (!oauthActive) {
    try {
      const cfg = readCredentialConfig(ZCODE_CREDS_PATH) as {
        provider?: Record<string, { enabled?: boolean; options?: { apiKey?: string } }>;
      };
      const legacy = serve(cfg.provider?.[legacyId]?.options?.apiKey?.trim(), "config.json");
      if (legacy) return legacy;
    } catch {
      // unreadable/absent config — the store decides
    }
  }
  if (oauthActive) return null;
  return serve(storeIndividualCodingPlanKey(accountProviderId) ?? undefined, "credential store");
}

/**
 * The legacy `builtin:<family>-start-plan` id of `accountProviderId` when it is
 * a Start Plan provider the account ladder entitles, else null.
 */
function entitledStartPlanLegacyId(accountProviderId: string | undefined): string | null {
  if (!accountProviderId?.startsWith("account:")) return null;
  const rule = readBuiltinTable()?.table.config?.providerConfigRules?.providerRules?.find(
    (r) => r.providerId === accountProviderId,
  );
  const isStartPlan =
    rule?.config?.access?.mode === "start-plan" ||
    (!rule && accountProviderId.endsWith("-start-plan"));
  if (!isStartPlan) return null;
  const legacyId = configProviderIdFor(accountProviderId);
  if (legacyId === accountProviderId) return null;
  return entitledBuiltinProviders().has(legacyId) ? legacyId : null;
}

/**
 * The request auth the bridge can serve for an `account:<family>-start-plan`
 * model, or null when it cannot answer.
 *
 * Since 0.17.x (the request-security edition stubs `requiresRequestVerification()`
 * to `false`, so the host answers Start Plan without interaction — the remote
 * client-config captcha flag is never read), the desktop host
 * (`AccountProviderRequestAuthService.resolveCurrent` +
 * `respondAccountRequestAuthWithoutInteraction`) answers Start Plan model
 * requests directly with `{ apiKey: zcodeJwtToken }` from `credentials.json`.
 * When the desktop's connection selection is Start Plan (3.15+), any stale
 * pre-3.12 `config.json` key is skipped so the fresh store JWT wins.
 */
export function startPlanRequestAuthFor(
  accountProviderId: string | undefined,
): { apiKey: string } | null {
  const legacyId = entitledStartPlanLegacyId(accountProviderId);
  if (!legacyId) return null;
  const family = /^builtin:([a-z0-9]+)-start-plan$/u.exec(legacyId)?.[1];
  const oauthActive =
    Boolean(family && isCodingPlanFamily(family)) &&
    oauthEntitledStartPlanFamilies().has(family as CodingPlanFamily);
  if (!oauthActive) {
    try {
      const cfg = readCredentialConfig(ZCODE_CREDS_PATH) as {
        provider?: Record<string, { enabled?: boolean; options?: { apiKey?: string } }>;
      };
      const apiKey = cfg.provider?.[legacyId]?.options?.apiKey?.trim();
      if (apiKey) return { apiKey };
    } catch {
      // unreadable/absent config — the store decides
    }
  }
  const jwt = storeStartPlanJwt();
  return jwt ? { apiKey: jwt } : null;
}

/**
 * Whether any usable ZCode credential exists — the `authenticate` method's
 * readiness check (#344). True when a manual coding-plan key sits in
 * provider_config.json, a bridge account is saved, the merged config.json
 * view holds any provider key, or the desktop ladder found an entitlement.
 * False means the editor user gets the actionable sign-in error instead of a
 * silent success that dies on the first turn.
 */
export function zcodeCredentialsPresent(): boolean {
  if (manualCodingPlanKeys().size > 0) return true;
  if (Object.keys(bridgeOverlays()).length > 0) return true;
  try {
    const cfg = readCredentialConfig(ZCODE_CREDS_PATH) as {
      provider?: Record<string, { options?: { apiKey?: string } }>;
    };
    for (const entry of Object.values(cfg.provider ?? {})) {
      if (entry?.options?.apiKey?.trim()) return true;
    }
  } catch {
    // unreadable desktop config — the ladder below still speaks
  }
  return desktopEntitledBuiltinProviders().size > 0;
}

/** The `provider/updateAccountConfig` payload (schema-verified shape). */ export interface AccountProviderPayload {
  revision: string;
  basedOnZCodeBuiltinRevision: string;
  providers: Record<
    string,
    { builtinModelIds?: string[]; access: { type: string; entitled: boolean } }
  >;
  states: Record<
    string,
    {
      availability: "available" | "pending" | "unavailable" | "unknown";
      entitled: boolean;
      current: boolean;
    }
  >;
}

/**
 * Build the account snapshot: every coding-plan provider the bundled table
 * declares, with entitlement taken from config.json's enabled builtin plans.
 * Returns null when there is nothing to push (no table, no zhipu providers).
 */
export function buildAccountProviderConfig(): AccountProviderPayload | null {
  const found = readBuiltinTable();
  if (!found) return null;
  const rules =
    found.table.config?.providerConfigRules?.providerRules?.filter(
      (r) => r.config?.access?.type === "zhipu-account",
    ) ?? [];
  if (rules.length === 0) return null;
  const enabled = entitledBuiltinProviders();
  const billingModels = startPlanBillingModelFilter();
  const providers: AccountProviderPayload["providers"] = {};
  const states: AccountProviderPayload["states"] = {};
  for (const rule of rules) {
    const entitled = enabled.has(configProviderIdFor(rule.providerId));
    let builtinModelIds = rule.config?.builtinModelIds;
    // Same billing filter as the dropdown (#406): a start-plan grant's
    // capability list decides which of the table's models the backend should
    // even register — an unfiltered push would leave dead options reachable
    // through a manual setModel.
    if (rule.config?.access?.mode === "start-plan" && billingModels && builtinModelIds) {
      builtinModelIds = builtinModelIds.filter((id) => billingModels.has(id.toLowerCase()));
    }
    providers[rule.providerId] = {
      builtinModelIds,
      access: { type: "zhipu-account", entitled },
    };
    states[rule.providerId] = {
      availability: entitled ? "available" : "unavailable",
      entitled,
      current: entitled,
    };
  }
  return {
    revision: `account:bridge:${Date.now()}`,
    basedOnZCodeBuiltinRevision: builtinRevision(found.file, found.table.revision),
    providers,
    states,
  };
}

/**
 * Push the account snapshot to the backend. Best-effort: a failure logs and
 * returns false — session creation must proceed regardless (the account
 * providers simply stay absent from the model dropdown). A backend that does
 * not know the method (older CLI) is a quiet no-op, not a warning.
 */
export async function pushAccountProviderConfig(
  backend: ZcodeBackend,
  nextId: () => number,
): Promise<boolean> {
  const payload = buildAccountProviderConfig();
  if (!payload) return false;
  try {
    const resp = await backend.request(
      nextId(),
      "provider/updateAccountConfig",
      payload as unknown as Record<string, unknown>,
      10000,
    );
    if (resp.error) {
      if (resp.error.code === -32601) {
        log("account-provider: backend has no provider/updateAccountConfig (old CLI) — skipped");
      } else {
        warn(`account-provider: push failed: ${resp.error.message}`);
      }
      return false;
    }
    const result = (resp.result ?? {}) as { providerCount?: number; status?: string };
    log(
      `account-provider: pushed ${result.providerCount ?? Object.keys(payload.providers).length} provider(s) (${result.status ?? "ok"})`,
    );
    return true;
  } catch (e) {
    warn(`account-provider: push threw: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}
