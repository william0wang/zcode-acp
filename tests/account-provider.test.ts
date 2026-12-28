/**
 * account-provider tests — the `provider/updateAccountConfig` push that
 * restores desktop parity for coding-plan (GLM) models on 3.12+ backends.
 *
 * Background: 3.12+ app-servers build their provider registry from the bundled
 * `zcode-builtin.json` table, the personal `provider_config.json`, and an
 * ACCOUNT snapshot the desktop host pushes. Headless launches have no host, so
 * every `account:*` provider stays entitled:false and the GLM models the
 * user's config selects never appear in `settings.model.available`
 * (verified 2026-09: switch failed with "Provider Registry 中不存在 Model").
 *
 * The revision the runtime verifies against hashes the provider-table PATH, not
 * its bytes (`zcode-builtin:<revision>:<sha256(path)>`) — a mismatch makes the
 * backend accept the push but silently ignore it, so that invariant is locked
 * here too.
 *
 * All fixtures are hermetic temp files; nothing touches the real ~/.zcode.
 */

import { createCipheriv, createHash, randomBytes } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resolveCredentialSecret } from "../src/backend/credential-store.js";
import type * as startPlan from "../src/quota/startplan.js";

const { zcodeCfgPath, zcodeStorePath, dataRoot } = vi.hoisted(() => {
  // utils.js computes ZCODE_CREDS_PATH at import time, so the fixture dir is
  // created in the hoisted block and the env-less path is patched via the
  // module mock below.
  return {
    zcodeCfgPath: { value: "" },
    zcodeStorePath: { value: "" },
    dataRoot: { value: "" },
  };
});

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, statSync: vi.fn(fs.statSync), readFileSync: vi.fn(fs.readFileSync) };
});

vi.mock("../src/utils.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/utils.js")>();
  return {
    ...actual,
    get ZCODE_CREDS_PATH() {
      return zcodeCfgPath.value;
    },
    zcodeCredentialsPath: () => zcodeStorePath.value,
    zcodePersonalProviderPath: () => path.join(dataRoot.value, "provider_config.json"),
  };
});

const { builtinProviderEnv } = vi.hoisted(() => ({ builtinProviderEnv: vi.fn() }));
vi.mock("../src/backend/resolve.js", () => ({
  builtinProviderEnv,
  BUILTIN_PROVIDER_ENV: "ZCODE_BUILTIN_PROVIDER_CONFIG_FILE",
}));
vi.mock("../src/config/initial-model-catalog.js", () => ({
  probeInitialModelCatalog: vi.fn(async () => null),
}));
vi.mock("../src/quota/startplan.js", async (importOriginal) => {
  const actual = await importOriginal<typeof startPlan>();
  return { ...actual, warmStartPlanVerdict: vi.fn(async () => {}) };
});

import {
  accountProviderIdFor,
  buildAccountProviderConfig,
  codingPlanRequestAuthFor,
  configProviderIdFor,
  entitledCodingPlanModels,
  oauthProjectTokenFamilyFor,
  readBuiltinTable,
  resolveTeamRequestContext,
  startPlanRequestAuthFor,
  zcodeCredentialsPresent,
} from "../src/config/account-provider.js";
import { readCredentialConfig, saveBridgeAccount } from "../src/config/bridge-accounts.js";
import { buildInitialConfigOptions, loadAllModels } from "../src/config/options.js";
import {
  resetStartPlanVerdictForTests,
  setStartPlanVerdict,
} from "../src/config/start-plan-verdict.js";
import {
  resetTeamPlanVerdictsForTests,
  setTeamPlanVerdict,
} from "../src/config/team-plan-verdict.js";
import { authenticate } from "../src/handlers/authenticate.js";
import { newSession } from "../src/handlers/session.js";
import { warmStartPlanVerdict } from "../src/quota/startplan.js";
import { ZcodeAcpServer } from "../src/server.js";
/** Minimal bundled table with two coding-plan providers (one zai, one bigmodel). */
const TABLE = {
  schemaVersion: 1,
  revision: 28,
  config: {
    providerConfigRules: {
      providerRules: [
        {
          providerId: "account:zai-individual-coding-plan",
          config: {
            access: { type: "zhipu-account", mode: "individual-coding-plan", accountType: "zai" },
            builtinModelIds: ["GLM-5.3", "GLM-5.3-Flash"],
          },
        },
        {
          providerId: "account:bigmodel-individual-coding-plan",
          config: {
            access: {
              type: "zhipu-account",
              mode: "individual-coding-plan",
              accountType: "bigmodel",
            },
            builtinModelIds: ["GLM-5.3", "GLM-5.3-Flash"],
          },
        },
        {
          providerId: "account:bigmodel-team-coding-plan",
          config: {
            access: { type: "zhipu-account", mode: "team-coding-plan", accountType: "bigmodel" },
            builtinModelIds: ["GLM-5.3"],
          },
        },
      ],
    },
  },
};

let root: string;
let tablePath: string;

/** Write provider_config.json's provider rules into the fixture v2 dir. */
function writePersonalRules(rules: unknown[]): void {
  writeFileSync(
    path.join(dataRoot.value, "provider_config.json"),
    JSON.stringify({ config: { providerConfigRules: { providerRules: rules } } }),
  );
}

beforeEach(() => {
  resetStartPlanVerdictForTests();
  resetTeamPlanVerdictsForTests();
  root = mkdtempSync(path.join(tmpdir(), "acct-provider-"));
  const v2 = path.join(root, ".zcode", "v2");
  mkdirSync(v2, { recursive: true });
  zcodeCfgPath.value = path.join(v2, "config.json");
  zcodeStorePath.value = path.join(v2, "credentials.json");
  dataRoot.value = v2;
  tablePath = path.join(root, "config", "provider", "zcode-builtin.json");
  mkdirSync(path.dirname(tablePath), { recursive: true });
  writeFileSync(tablePath, JSON.stringify(TABLE));
  builtinProviderEnv.mockReturnValue({
    ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: tablePath,
  });
  process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = tablePath;
});

afterEach(() => {
  delete process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE;
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

describe("provider id mapping", () => {
  it("maps config.json's <family>-coding-plan to the registry's individual-plan id", () => {
    expect(accountProviderIdFor("builtin:bigmodel-coding-plan")).toBe(
      "account:bigmodel-individual-coding-plan",
    );
    expect(accountProviderIdFor("builtin:zai-coding-plan")).toBe(
      "account:zai-individual-coding-plan",
    );
  });

  it("falls back to the id convention when the bundled table is absent (headless Linux)", () => {
    // Point the resolver at a path that does not exist — a Linux runner (or
    // any machine without the desktop app bundle) has no table to read.
    const missing = path.join(root, "config", "provider", "missing.json");
    process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = missing;
    builtinProviderEnv.mockReturnValue({ ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: missing });
    expect(configProviderIdFor("account:bigmodel-individual-coding-plan")).toBe(
      "builtin:bigmodel-coding-plan",
    );
    expect(configProviderIdFor("account:zai-team-coding-plan")).toBe(
      "builtin:zai-team-coding-plan",
    );
    // start-plan keeps its own legacy spelling (frozen upstream, migration
    // 0020: builtin:<f>-start-plan ↔ account:<f>-start-plan).
    expect(configProviderIdFor("account:zai-start-plan")).toBe("builtin:zai-start-plan");
    // Unknown account shapes still pass through unchanged.
    expect(configProviderIdFor("account:mystery-plan")).toBe("account:mystery-plan");
    // off-peak has no legacy builtin spelling — pass through, never invent one.
    expect(configProviderIdFor("account:zai-offpeak-idle-plan")).toBe(
      "account:zai-offpeak-idle-plan",
    );
  });
});

describe("readBuiltinTable memo", () => {
  it("rechecks identical fresh stats through the first stable read and invalidates derived keys", () => {
    const now = Date.now();
    writeFileSync(tablePath, '{"revision":10}');
    const stat = statSync(tablePath);
    stat.ctimeMs = now;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const read = () => {
      vi.mocked(statSync).mockReturnValueOnce(stat);
      return readBuiltinTable()!;
    };
    try {
      const first = read();
      expect(first.table.revision).toBe(10);
      const unchanged = read();
      expect(unchanged.table).toBe(first.table);
      expect(unchanged.key).toBe(first.key);
      writeFileSync(tablePath, '{"revision":11}');
      const second = read();
      expect(second.table.revision).toBe(11);
      expect(second.key).not.toBe(first.key);
      writeFileSync(tablePath, '{"revision":12}');
      clock.mockReturnValue(now + 2000);
      const stable = read();
      expect(stable.table.revision).toBe(12);
      expect(stable.key).not.toBe(second.key);
      const calls = vi.mocked(readFileSync).mock.calls.length;
      expect(read().table).toBe(stable.table);
      expect(vi.mocked(readFileSync).mock.calls.length).toBe(calls);
    } finally {
      clock.mockRestore();
    }
  });

  it("re-parses a same-size rewrite or replacement that keeps the mtime", () => {
    const at = 1_700_000_000;
    const write = (file: string, revision: number) => {
      writeFileSync(file, JSON.stringify({ ...TABLE, revision }));
      utimesSync(file, at, at);
    };
    write(tablePath, 10);
    expect(readBuiltinTable()?.table.revision).toBe(10);
    write(tablePath, 11);
    expect(readBuiltinTable()?.table.revision).toBe(11);
    write(tablePath + ".new", 12);
    renameSync(tablePath + ".new", tablePath);
    expect(readBuiltinTable()?.table.revision).toBe(12);
  });
});

describe("buildAccountProviderConfig", () => {
  it("ignores a coding-plan-cache.json left over from 3.12–3.14 (#359)", () => {
    // The cache was the 3.12–3.14 desktop's availability verdict; 3.15+
    // stopped writing it and transitional-release machines are gone. A stale
    // cache must contribute NOTHING — neither entitlement nor suppression.
    writeFileSync(
      path.join(root, ".zcode", "v2", "coding-plan-cache.json"),
      JSON.stringify({
        entryStatus: {
          items: {
            "builtin:bigmodel-coding-plan": { status: "available" },
            "builtin:zai-coding-plan": {
              status: "unavailable",
              reason: "coding_plan_not_entitled",
            },
          },
        },
      }),
    );
    const payload = buildAccountProviderConfig();
    // No other entitlement source speaks: the cache's "available" must not
    // entitle, and its "unavailable" must not suppress anything either.
    expect(payload!.providers["account:bigmodel-individual-coding-plan"]).toMatchObject({
      access: { entitled: false },
    });
  });

  it("bases the revision on the provider-table PATH (sha256 of the path, not the bytes)", () => {
    const payload = buildAccountProviderConfig();
    const expected = `zcode-builtin:28:${createHash("sha256")
      .update(path.resolve(tablePath))
      .digest("hex")}`;
    expect(payload!.basedOnZCodeBuiltinRevision).toBe(expected);
  });

  it("prefers the derived injection path over an inherited ambient value", () => {
    // The ambient var points at a version-keyed runtime copy; hashing THAT path
    // would produce a revision the backend rejects (verified 2026-09).
    process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = path.join(
      root,
      "runtime",
      "provider",
      "3.12.3",
      "endpoint-x",
      "zcode-builtin.json",
    );
    // builtinProviderEnv() (the derived value) still wins.
    const payload = buildAccountProviderConfig();
    const expected = `zcode-builtin:28:${createHash("sha256")
      .update(path.resolve(tablePath))
      .digest("hex")}`;
    expect(payload!.basedOnZCodeBuiltinRevision).toBe(expected);
  });

  it("follows the derived value onto the host's refreshed runtime copy", () => {
    // The bundled baseline (revision 28 above) lacks GLM-5.4; the host's
    // refreshed runtime copy (revision 47) carries it. `builtinProviderEnv`
    // selects the newer file, and BOTH the pushed snapshot and the dropdown
    // must read that same file — hashing the stale bundle's path here is
    // exactly what makes the backend accept the push and then ignore it.
    const active = path.join(
      dataRoot.value,
      "runtime",
      "provider",
      "3.18.2",
      "endpoint-x",
      "zcode-builtin.json",
    );
    mkdirSync(path.dirname(active), { recursive: true });
    writeFileSync(
      active,
      JSON.stringify({
        ...TABLE,
        revision: 47,
        config: {
          providerConfigRules: {
            providerRules: TABLE.config.providerConfigRules.providerRules.map((rule) => ({
              ...rule,
              config: {
                ...rule.config,
                builtinModelIds: [...rule.config.builtinModelIds, "GLM-5.4"],
              },
            })),
          },
        },
      }),
    );
    writeFileSync(
      zcodeCfgPath.value,
      JSON.stringify({
        provider: { "builtin:bigmodel-coding-plan": { enabled: true, options: { apiKey: "k" } } },
      }),
    );
    builtinProviderEnv.mockReturnValue({ ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: active });

    const payload = buildAccountProviderConfig();
    expect(payload!.basedOnZCodeBuiltinRevision).toBe(
      `zcode-builtin:47:${createHash("sha256").update(path.resolve(active)).digest("hex")}`,
    );
    expect(
      payload!.providers["account:bigmodel-individual-coding-plan"]!.builtinModelIds,
    ).toContain("GLM-5.4");
    expect(entitledCodingPlanModels().map((m) => m.modelId)).toContain("GLM-5.4");
  });

  it("falls back to config.json enablement when the availability cache is absent", () => {
    writeFileSync(
      zcodeCfgPath.value,
      JSON.stringify({
        provider: {
          "builtin:bigmodel-coding-plan": {
            enabled: true,
            options: { apiKey: "k" },
            models: { "GLM-5.3": {} },
          },
        },
      }),
    );
    const payload = buildAccountProviderConfig();
    expect(payload!.providers["account:bigmodel-individual-coding-plan"]!.access.entitled).toBe(
      true,
    );
    expect(payload!.providers["account:zai-individual-coding-plan"]!.access.entitled).toBe(false);
  });

  it("returns null when the table declares no account (zhipu) providers", () => {
    writeFileSync(
      tablePath,
      JSON.stringify({
        schemaVersion: 1,
        revision: 28,
        config: {
          providerConfigRules: {
            providerRules: [
              { providerId: "builtin:zapi", config: { access: { type: "api-key" } } },
            ],
          },
        },
      }),
    );
    expect(buildAccountProviderConfig()).toBeNull();
  });
});

/** Encrypt a value the way ZCode's credential store does (enc:v1: wire form). */
function encryptCredential(plain: string): string {
  const key = createHash("sha256").update(resolveCredentialSecret()).digest();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const cipherText = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return `enc:v1:${iv.toString("base64url")}.${cipher
    .getAuthTag()
    .toString("base64url")}.${cipherText.toString("base64url")}`;
}

/** Seed the encrypted credential store (issue #320's fresh desktop-only layout). */
function writeCredentialStore(entries: Record<string, string>): void {
  const encrypted = Object.fromEntries(
    Object.entries(entries).map(([key, value]) => [key, encryptCredential(value)]),
  );
  writeFileSync(zcodeStorePath.value, JSON.stringify(encrypted));
}

describe("fresh desktop-only layout — encrypted store entitlement (#320)", () => {
  const INDIVIDUAL_KEY =
    "account-provider:coding-plan:account:bigmodel-individual-coding-plan:account:108:api-key";
  const TEAM_KEY =
    "account-provider:coding-plan:account:bigmodel-team-coding-plan:account:108:api-key";

  it("entitles the individual plan from the stored api-key when cache and config.json are absent", () => {
    writeCredentialStore({
      [INDIVIDUAL_KEY]: "stored-individual-key",
      [TEAM_KEY]: "stored-team-key",
    });
    const payload = buildAccountProviderConfig();
    expect(payload!.providers["account:bigmodel-individual-coding-plan"]!.access.entitled).toBe(
      true,
    );
    // Key presence is not entitlement: the desktop keeps a team key even when
    // the plan is not held (observed 2026-10 against a real store).
    expect(payload!.providers["account:bigmodel-team-coding-plan"]!.access.entitled).toBe(false);
    expect(payload!.providers["account:zai-individual-coding-plan"]!.access.entitled).toBe(false);
  });

  it("never lets the store override config.json's builtin enablement signal", () => {
    writeCredentialStore({ [INDIVIDUAL_KEY]: "stored-individual-key" });
    // A builtin entry that is present but disabled is still a verdict-bearing
    // signal — the store must not resurrect it.
    writeFileSync(
      zcodeCfgPath.value,
      JSON.stringify({
        provider: { "builtin:bigmodel-coding-plan": { enabled: false } },
      }),
    );
    expect(
      buildAccountProviderConfig()!.providers["account:bigmodel-individual-coding-plan"]!.access
        .entitled,
    ).toBe(false);
  });

  it("lets a bridge account entitle only its own family", async () => {
    vi.stubEnv("ZCODE_HOME", path.join(root, ".zcode"));
    await saveBridgeAccount("zai", "bridge-zai-key");
    const { providers } = buildAccountProviderConfig()!;
    expect(providers["account:zai-individual-coding-plan"]!.access.entitled).toBe(true);
    expect(providers["account:bigmodel-individual-coding-plan"]!.access.entitled).toBe(false);
  });

  it("never serves a team plan key from the store", () => {
    writeCredentialStore({ [TEAM_KEY]: "stored-team-key" });
    expect(codingPlanRequestAuthFor("account:bigmodel-team-coding-plan")).toBeNull();
  });
});

describe("a desktop layout without legacy config.json (#530)", () => {
  it("reads as no providers instead of throwing when the file is absent", () => {
    // A 3.12+ desktop never writes config.json, and no bridge account is saved.
    expect(readCredentialConfig(zcodeCfgPath.value)).toEqual({ provider: {} });
  });

  it("keeps a saved bridge account standing on its own while the file is absent", async () => {
    vi.stubEnv("ZCODE_HOME", path.join(root, ".zcode"));
    await saveBridgeAccount("zai", "bridge-zai-key");
    expect(Object.keys(readCredentialConfig(zcodeCfgPath.value).provider ?? {})).toEqual([
      "builtin:zai-coding-plan",
    ]);
  });

  it("reads a present but unparseable file as no providers too", () => {
    writeFileSync(zcodeCfgPath.value, "{ not json");
    expect(readCredentialConfig(zcodeCfgPath.value)).toEqual({ provider: {} });
  });
});

describe("client-signing shape gate (#450)", () => {
  // Desktop 4.0.0 / CLI 0.18 sign every individual coding-plan model request
  // and parse the served key as the signing credential; a key the parser
  // rejects kills the request CLOSED before any network IO.
  const b64url = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const patJwt = (header: object, payload: object) =>
    [b64url(header), b64url(payload), "sig"].join(".");
  const VALID_PAT = patJwt(
    { alg: "HS256", typ: "JWT", sign_type: "SIGN" },
    { token_use: "project_access", api_key: "key-108" },
  );

  it("serves id.secret console keys and project-access JWTs unchanged", () => {
    writePersonalRules([
      {
        providerId: "bigmodel-api",
        config: {
          access: { type: "zhipu-coding-plan-api-key", apiKey: "108cdc0e.abcdef0123456789" },
          api: { baseUrl: "https://open.bigmodel.cn/api/anthropic" },
        },
      },
    ]);
    expect(codingPlanRequestAuthFor("account:bigmodel-individual-coding-plan")).toEqual({
      apiKey: "108cdc0e.abcdef0123456789",
    });
    writePersonalRules([
      {
        providerId: "bigmodel-api",
        config: {
          access: { type: "zhipu-coding-plan-api-key", apiKey: VALID_PAT },
          api: { baseUrl: "https://open.bigmodel.cn/api/anthropic" },
        },
      },
    ]);
    expect(codingPlanRequestAuthFor("account:bigmodel-individual-coding-plan")).toEqual({
      apiKey: VALID_PAT,
    });
  });

  it("skips a rung the signer cannot parse and falls through to the next source", async () => {
    // A bridge account whose key has no signing shape (e.g. a pasted token
    // from the wrong source): serving it would fail-close every model request
    // (#450's reporter), so the ladder must reach the manual rule below it.
    vi.stubEnv("ZCODE_HOME", path.join(root, ".zcode"));
    await saveBridgeAccount("bigmodel", "not-a-signing-credential");
    writePersonalRules([
      {
        providerId: "bigmodel-api",
        config: {
          access: { type: "zhipu-coding-plan-api-key", apiKey: "108cdc0e.abcdef0123456789" },
          api: { baseUrl: "https://open.bigmodel.cn/api/anthropic" },
        },
      },
    ]);
    expect(codingPlanRequestAuthFor("account:bigmodel-individual-coding-plan")).toEqual({
      apiKey: "108cdc0e.abcdef0123456789",
    });
    // A 3-part string that is not a project-access JWT does not fall through
    // to the id.secret path either — the signer rejects it outright.
    await saveBridgeAccount("bigmodel", "x.y.z");
    expect(codingPlanRequestAuthFor("account:bigmodel-individual-coding-plan")).toEqual({
      apiKey: "108cdc0e.abcdef0123456789",
    });
  });

  it("answers null when every rung holds a key the signer cannot parse", () => {
    writeCredentialStore({
      "account-provider:coding-plan:account:bigmodel-individual-coding-plan:account:108:api-key":
        "stored-individual-key",
    });
    expect(codingPlanRequestAuthFor("account:bigmodel-individual-coding-plan")).toBeNull();
  });
});

describe("manual coding-plan keys from provider_config.json (#344)", () => {
  // The desktop's Settings → "Use API key" flow writes the plan key as a
  // personal rule with access type zhipu-coding-plan-api-key while OAuth
  // login writes no config.json key at all — without this rung, a 3.12+
  // desktop-only machine had no entitlement source and every account switch
  // failed with "Provider Registry 中不存在 Model".
  const zaiRule = (overrides: Record<string, unknown> = {}) => ({
    providerId: "zai-api",
    providerName: "Z.AI",
    config: {
      access: { type: "zhipu-coding-plan-api-key", apiKey: "zai-manual-key.secret" },
      api: { type: "anthropic-messages", baseUrl: "https://api.z.ai/api/anthropic" },
    },
    ...overrides,
  });

  it("entitles the family and serves the manual key without any config.json", () => {
    writePersonalRules([zaiRule()]);
    const { providers } = buildAccountProviderConfig()!;
    expect(providers["account:zai-individual-coding-plan"]!.access.entitled).toBe(true);
    expect(providers["account:bigmodel-individual-coding-plan"]!.access.entitled).toBe(false);
    expect(codingPlanRequestAuthFor("account:zai-individual-coding-plan")).toEqual({
      apiKey: "zai-manual-key.secret",
    });
  });

  it("ranks the manual key above the frozen config.json and the encrypted store", () => {
    writeCredentialStore({
      "account-provider:coding-plan:account:bigmodel-individual-coding-plan:account:108:api-key":
        "stored-individual-key.secret",
    });
    // Trailing slash on purpose: the endpoint match normalizes it away.
    writePersonalRules([
      {
        providerId: "bigmodel-api",
        config: {
          access: { type: "zhipu-coding-plan-api-key", apiKey: "manual-bigmodel-key.secret" },
          api: { baseUrl: "https://open.bigmodel.cn/api/anthropic/" },
        },
      },
    ]);
    expect(codingPlanRequestAuthFor("account:bigmodel-individual-coding-plan")).toEqual({
      apiKey: "manual-bigmodel-key.secret",
    });
    // A manual rule implies a 3.12+ layout, where config.json is frozen at its
    // pre-3.12 state — the leftover key there must not outrank the fresh rule.
    writeFileSync(
      zcodeCfgPath.value,
      JSON.stringify({
        provider: {
          "builtin:bigmodel-coding-plan": { enabled: true, options: { apiKey: "legacy-key" } },
        },
      }),
    );
    expect(codingPlanRequestAuthFor("account:bigmodel-individual-coding-plan")).toEqual({
      apiKey: "manual-bigmodel-key.secret",
    });
  });

  it("ignores disabled rules, plain api-key rules, and unrecognized baseUrls", () => {
    writePersonalRules([
      zaiRule({ enabled: false }),
      {
        providerId: "plain",
        config: {
          access: { type: "api-key", apiKey: "k" },
          api: { baseUrl: "https://api.z.ai/api/anthropic" },
        },
      },
      {
        providerId: "proxy",
        config: {
          access: { type: "zhipu-coding-plan-api-key", apiKey: "k" },
          api: { baseUrl: "https://proxy.example/api/anthropic" },
        },
      },
    ]);
    expect(
      buildAccountProviderConfig()!.providers["account:zai-individual-coding-plan"]!.access
        .entitled,
    ).toBe(false);
    expect(codingPlanRequestAuthFor("account:zai-individual-coding-plan")).toBeNull();
  });
});

describe("authenticate (#344)", () => {
  it("answers {} when any credential source exists", () => {
    writePersonalRules([
      {
        providerId: "zai-api",
        config: {
          access: { type: "zhipu-coding-plan-api-key", apiKey: "manual-zai-key" },
          api: { baseUrl: "https://api.z.ai/api/anthropic" },
        },
      },
    ]);
    expect(zcodeCredentialsPresent()).toBe(true);
    expect(authenticate({ methodId: "zcode-credentials" })).toEqual({});
  });
});

describe("standalone CLI Coding Plan OAuth", () => {
  const zai = "account:zai-individual-coding-plan";
  const standalone = {
    "oauth:zai:access_token": "login-jwt",
    [`account-provider:${zai}:identity`]: "standalone-account",
    [`account-provider:${zai}:auth-source`]: "oauth",
  };

  it("uses the CLI's individual plan for discovery and request auth without Desktop settings", () => {
    writeCredentialStore(standalone);
    expect(authenticate({ methodId: "zcode-credentials" })).toEqual({});
    expect(buildAccountProviderConfig()!.providers[zai]!.access.entitled).toBe(true);
    expect(
      entitledCodingPlanModels().map(({ providerId, modelId }) => [providerId, modelId]),
    ).toContainEqual(["builtin:zai-coding-plan", "GLM-5.3"]);
    expect(codingPlanRequestAuthFor(zai)).toBeNull();
    expect(oauthProjectTokenFamilyFor(zai)).toBe("zai");
  });

  it("finds the plan with no built-in table to read (a PATH install, no desktop bundle)", () => {
    // Nothing is derived for a bin link, so a machine without the desktop
    // app has no table: the official pair the shipped table carries stands in.
    const missing = path.join(root, "config", "provider", "missing.json");
    builtinProviderEnv.mockReturnValue({ ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: missing });
    process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = missing;
    writeCredentialStore(standalone);
    expect(readBuiltinTable()).toBeNull();
    expect(zcodeCredentialsPresent()).toBe(true);
    expect(authenticate({ methodId: "zcode-credentials" })).toEqual({});
    expect(oauthProjectTokenFamilyFor(zai)).toBe("zai");
  });

  it.each([
    ["a bare login", { "oauth:zai:access_token": "login-jwt" }],
    ["a missing access token", { ...standalone, "oauth:zai:access_token": "" }],
    ["a manual auth source", { ...standalone, [`account-provider:${zai}:auth-source`]: "manual" }],
    [
      "two standalone plans",
      {
        ...standalone,
        "oauth:bigmodel:access_token": "bigmodel-jwt",
        "account-provider:account:bigmodel-individual-coding-plan:identity": "other-account",
        "account-provider:account:bigmodel-individual-coding-plan:auth-source": "oauth",
      },
    ],
  ])("keeps the readiness failure with %s", (_name, entries) => {
    writeCredentialStore(entries);
    expect(zcodeCredentialsPresent()).toBe(false);
    expect(oauthProjectTokenFamilyFor(zai)).toBeNull();
  });

  it("preserves an explicit Desktop connection", () => {
    writeCredentialStore({ ...standalone, "oauth:bigmodel:access_token": "bigmodel-jwt" });
    writeFileSync(
      path.join(dataRoot.value, "setting.json"),
      JSON.stringify({
        providerFamilyConnectionSelections: { bigmodel: { kind: "individual-coding-plan" } },
      }),
    );
    const providers = buildAccountProviderConfig()!.providers;
    expect(providers[zai]!.access.entitled).toBe(false);
    expect(providers["account:bigmodel-individual-coding-plan"]!.access.entitled).toBe(true);
  });
});

describe("3.15+ desktop layout — OAuth sign-in + providerFamilyConnectionSelections", () => {
  function writeSetting(selections: Record<string, unknown>): void {
    writeFileSync(
      path.join(dataRoot.value, "setting.json"),
      JSON.stringify({ providerFamilyConnectionSelections: selections }),
    );
  }

  it("entitles the selected family's individual plan when the store holds its OAuth sign-in", () => {
    writeCredentialStore({ "oauth:zai:access_token": "login-jwt" });
    writeSetting({ zai: { kind: "individual-coding-plan" } });
    const payload = buildAccountProviderConfig();
    expect(payload!.providers["account:zai-individual-coding-plan"]!.access.entitled).toBe(true);
    // The table's default (bigmodel) must not win over the user's selection.
    expect(payload!.providers["account:bigmodel-individual-coding-plan"]!.access.entitled).toBe(
      false,
    );
    expect(oauthProjectTokenFamilyFor("account:zai-individual-coding-plan")).toBe("zai");
    expect(zcodeCredentialsPresent()).toBe(true);
    // The dropdown offers the entitled plan's models, not the BigModel default.
    expect(entitledCodingPlanModels()).toEqual([
      {
        providerId: "builtin:zai-coding-plan",
        providerName: "builtin:zai-coding-plan",
        modelId: "GLM-5.3",
      },
      {
        providerId: "builtin:zai-coding-plan",
        providerName: "builtin:zai-coding-plan",
        modelId: "GLM-5.3-Flash",
      },
    ]);
  });

  it("entitles the BigModel plan of a desktop 4.0 CN sign-in from its linked record (#456)", () => {
    // No config.json and no `oauth:bigmodel:access_token`: the login is `zai_cn`
    // and the BigModel plan it is linked to rides `oauth:linked_bigmodel`.
    writeCredentialStore({
      "oauth:active_provider": "zai_cn",
      zcodejwttoken: "zcode-jwt",
      "oauth:zai_cn:access_token": "cn-oauth-token",
      "oauth:zai_cn:user_info": JSON.stringify({ user_id: "user-1", name: "Ada" }),
      "oauth:linked_bigmodel": JSON.stringify({
        userId: "user-1",
        customerId: "cust-1",
        accessToken: "linked-bigmodel-jwt",
      }),
    });
    writeSetting({ bigmodel: { kind: "individual-coding-plan" } });
    const payload = buildAccountProviderConfig();
    const bigmodel = payload!.providers["account:bigmodel-individual-coding-plan"]!;
    expect(bigmodel.access.entitled).toBe(true);
    // A CN sign-in alone holds no Z.ai plan.
    expect(payload!.providers["account:zai-individual-coding-plan"]!.access.entitled).toBe(false);
    expect(oauthProjectTokenFamilyFor("account:bigmodel-individual-coding-plan")).toBe("bigmodel");
  });

  it("unions the OAuth selection even under a stale 3.12–3.14 coding-plan-cache (#359)", () => {
    writeCredentialStore({ "oauth:zai:access_token": "login-jwt" });
    writeSetting({ zai: { kind: "individual-coding-plan" } });
    // A leftover cache from before the 3.15+ upgrade — its verdict must not
    // suppress the active OAuth connection (the cache is no longer read).
    writeFileSync(
      path.join(dataRoot.value, "coding-plan-cache.json"),
      JSON.stringify({
        entryStatus: { items: { "builtin:zai-coding-plan": { status: "unavailable" } } },
      }),
    );
    const payload = buildAccountProviderConfig();
    expect(payload!.providers["account:zai-individual-coding-plan"]!.access.entitled).toBe(true);
    expect(oauthProjectTokenFamilyFor("account:zai-individual-coding-plan")).toBe("zai");
  });

  it("does not entitle Start Plan from a Coding Plan OAuth login alone (#363 follow-up)", () => {
    // Observed 2026-11-10: an OAuth sign-in for the individual Coding Plan
    // leaves zcodejwttoken in the store — a login is NOT a Start Plan
    // holding. Upstream decides entitlement from the billing/balance plans;
    // the only on-disk mirror is the connection selection's kind.
    writeFileSync(
      tablePath,
      JSON.stringify({
        ...TABLE,
        config: {
          providerConfigRules: {
            providerRules: [
              ...TABLE.config.providerConfigRules.providerRules,
              {
                providerId: "account:zai-start-plan",
                providerName: "Start Plan",
                config: {
                  access: { type: "zhipu-account", mode: "start-plan", accountType: "zai" },
                  builtinModelIds: ["GLM-5.3-Flash", "GLM-5.2", "GLM-5-Turbo"],
                },
              },
            ],
          },
        },
      }),
    );
    writeCredentialStore({
      "oauth:zai:access_token": "login-jwt",
      zcodejwttoken: "start-plan-jwt-token",
    });
    writeSetting({ zai: { kind: "individual-coding-plan" } });

    const payload = buildAccountProviderConfig()!;
    expect(payload.providers["account:zai-individual-coding-plan"]!.access.entitled).toBe(true);
    expect(payload.providers["account:zai-start-plan"]!.access.entitled).toBe(false);
    expect(startPlanRequestAuthFor("account:zai-start-plan")).toBeNull();
    // No start-plan models leak into the dropdown (GLM-5.2 / GLM-5-Turbo are
    // the bundled table's start-plan list).
    expect(entitledCodingPlanModels()).toEqual([
      {
        providerId: "builtin:zai-coding-plan",
        providerName: "builtin:zai-coding-plan",
        modelId: "GLM-5.3",
      },
      {
        providerId: "builtin:zai-coding-plan",
        providerName: "builtin:zai-coding-plan",
        modelId: "GLM-5.3-Flash",
      },
    ]);
  });

  it("entitles Start Plan when the desktop connection selection is start-plan (#363)", () => {
    writeFileSync(
      tablePath,
      JSON.stringify({
        ...TABLE,
        config: {
          providerConfigRules: {
            providerRules: [
              ...TABLE.config.providerConfigRules.providerRules,
              {
                providerId: "account:zai-start-plan",
                providerName: "Start Plan",
                config: {
                  access: { type: "zhipu-account", mode: "start-plan", accountType: "zai" },
                  builtinModelIds: ["GLM-5.3-Flash", "GLM-5.2", "GLM-5-Turbo"],
                },
              },
              {
                providerId: "account:bigmodel-start-plan",
                providerName: "Start Plan",
                config: {
                  access: { type: "zhipu-account", mode: "start-plan", accountType: "bigmodel" },
                  builtinModelIds: ["GLM-5.3-Flash", "GLM-5.2", "GLM-5-Turbo"],
                },
              },
            ],
          },
        },
      }),
    );
    writeCredentialStore({
      "oauth:zai:access_token": "login-jwt",
      zcodejwttoken: "start-plan-jwt-token",
    });
    writeSetting({ zai: { kind: "start-plan" } });

    const payload = buildAccountProviderConfig()!;
    expect(payload.providers["account:zai-start-plan"]!.access.entitled).toBe(true);
    // No selection (and no login) for bigmodel — its Start Plan stays off.
    expect(payload.providers["account:bigmodel-start-plan"]!.access.entitled).toBe(false);
    expect(startPlanRequestAuthFor("account:zai-start-plan")).toEqual({
      apiKey: "start-plan-jwt-token",
    });
    expect(startPlanRequestAuthFor("account:bigmodel-start-plan")).toBeNull();
    expect(entitledCodingPlanModels()).toEqual([
      {
        providerId: "builtin:zai-start-plan",
        providerName: "Start Plan",
        modelId: "GLM-5.3-Flash",
      },
      {
        providerId: "builtin:zai-start-plan",
        providerName: "Start Plan",
        modelId: "GLM-5.2",
      },
      {
        providerId: "builtin:zai-start-plan",
        providerName: "Start Plan",
        modelId: "GLM-5-Turbo",
      },
    ]);
  });

  /** Table fixture with a zai start-plan rule (the #406 overlay layout). */
  function writeStartPlanTable(): void {
    writeFileSync(
      tablePath,
      JSON.stringify({
        ...TABLE,
        config: {
          providerConfigRules: {
            providerRules: [
              ...TABLE.config.providerConfigRules.providerRules,
              {
                providerId: "account:zai-start-plan",
                providerName: "Start Plan",
                config: {
                  access: { type: "zhipu-account", mode: "start-plan", accountType: "zai" },
                  builtinModelIds: ["GLM-5.3-Flash", "GLM-5.2", "GLM-5-Turbo"],
                },
              },
            ],
          },
        },
      }),
    );
  }

  it("entitles Start Plan from the billing verdict without a start-plan selection (#406)", () => {
    // Observed on 3.17.2+/3.18 macOS: Start Plan rides as an OVERLAY on the
    // zai OAuth family — providerFamilyConnectionSelections stays
    // `individual-coding-plan` forever while billing reports the plan active
    // (~294M tokens billed, flag never flipped). Flipping the flag by hand
    // breaks the desktop's own credential resolution, so the billing verdict
    // is the only safe gate.
    writeStartPlanTable();
    writeCredentialStore({
      "oauth:zai:access_token": "login-jwt",
      zcodejwttoken: "start-plan-jwt-token",
    });
    writeSetting({ zai: { kind: "individual-coding-plan" } });
    setStartPlanVerdict({ status: "entitled", modelIds: ["glm-5.3-flash"] });

    const payload = buildAccountProviderConfig()!;
    expect(payload.providers["account:zai-start-plan"]!.access.entitled).toBe(true);
    // The push carries ONLY the grant's capability model — the table's
    // GLM-5.2 / GLM-5-Turbo would fail billing (#406 minor).
    expect(payload.providers["account:zai-start-plan"]!.builtinModelIds).toEqual(["GLM-5.3-Flash"]);
    expect(startPlanRequestAuthFor("account:zai-start-plan")).toEqual({
      apiKey: "start-plan-jwt-token",
    });
    expect(entitledCodingPlanModels()).toEqual([
      {
        providerId: "builtin:zai-coding-plan",
        providerName: "builtin:zai-coding-plan",
        modelId: "GLM-5.3",
      },
      {
        providerId: "builtin:zai-coding-plan",
        providerName: "builtin:zai-coding-plan",
        modelId: "GLM-5.3-Flash",
      },
      {
        providerId: "builtin:zai-start-plan",
        providerName: "Start Plan",
        modelId: "GLM-5.3-Flash",
      },
    ]);
  });

  it("cold session/new warms the Start Plan verdict before projecting the local menu", async () => {
    writeStartPlanTable();
    writeCredentialStore({
      "oauth:zai:access_token": "login-jwt",
      zcodejwttoken: "start-plan-jwt-token",
    });
    writeSetting({ zai: { kind: "individual-coding-plan" } });
    vi.mocked(warmStartPlanVerdict).mockImplementationOnce(async () => {
      setStartPlanVerdict({ status: "entitled", modelIds: ["glm-5.3-flash"] });
    });

    const server = new ZcodeAcpServer();
    try {
      const resp = await newSession(server, {
        cwd: "/tmp/ws",
      } as Parameters<typeof newSession>[1]);
      const modelOption = resp.configOptions.find((option) => option.id === "model");
      if (modelOption?.type !== "select") throw new Error("expected a select model option");
      expect(modelOption.options).toContainEqual({
        value: "account:zai-start-plan\\GLM-5.3-Flash",
        name: "Start Plan › GLM-5.3-Flash",
      });
    } finally {
      server.dispose();
    }
  });

  it("billing `none` suppresses even a start-plan connection selection", () => {
    // Billing wins in both directions: a query that succeeded and found no
    // active start plan is authoritative over the on-disk flag.
    writeStartPlanTable();
    writeCredentialStore({
      "oauth:zai:access_token": "login-jwt",
      zcodejwttoken: "start-plan-jwt-token",
    });
    writeSetting({ zai: { kind: "start-plan" } });
    setStartPlanVerdict({ status: "none" });

    const payload = buildAccountProviderConfig()!;
    expect(payload.providers["account:zai-start-plan"]!.access.entitled).toBe(false);
    expect(startPlanRequestAuthFor("account:zai-start-plan")).toBeNull();
    // The individual plan is off too — its gate is the (different)
    // `individual-coding-plan` selection, which this fixture's setting does
    // not carry. Billing `none` speaks only for Start Plan.
    expect(payload.providers["account:zai-individual-coding-plan"]!.access.entitled).toBe(false);
  });
});

describe("Team Coding Plan entitlement and ACP model exposure", () => {
  const TEAM_SELECTION = {
    family: "bigmodel" as const,
    organizationId: "org-team-1",
    projectId: "proj-team-1",
    productId: "prod-team-1",
  };

  function writeTeamTable(): void {
    writeFileSync(
      tablePath,
      JSON.stringify({
        revision: 36,
        config: {
          providerConfigRules: {
            providerRules: [
              {
                providerId: "account:bigmodel-individual-coding-plan",
                providerName: "BigModel Individual Coding Plan",
                config: {
                  builtinModelIds: ["GLM-5.3"],
                  access: {
                    type: "zhipu-account",
                    mode: "individual-coding-plan",
                    accountType: "bigmodel",
                  },
                },
              },
              {
                providerId: "account:bigmodel-team-coding-plan",
                providerName: "BigModel Team Coding Plan",
                config: {
                  builtinModelIds: ["GLM-5.3", "GLM-5.3-Flash"],
                  access: {
                    type: "zhipu-account",
                    mode: "team-coding-plan",
                    accountType: "bigmodel",
                  },
                },
              },
            ],
          },
        },
      }),
    );
  }

  function writeTeamSetting(
    selections: Record<string, unknown>,
    modes?: Record<string, unknown>,
  ): void {
    writeFileSync(
      path.join(dataRoot.value, "setting.json"),
      JSON.stringify({
        providerFamilyConnectionSelections: selections,
        ...(modes ? { modelProviderFamilyModes: modes } : {}),
      }),
    );
  }

  it("exposes Team provider in the account snapshot and ACP model list only after entitlement is verified", () => {
    writeTeamTable();
    writeCredentialStore({ "oauth:bigmodel:access_token": "team-login-jwt" });
    writeTeamSetting({
      bigmodel: {
        kind: "team-coding-plan",
        organizationId: "org-team-1",
        projectId: "proj-team-1",
        productId: "prod-team-1",
      },
    });

    // Unverified (`unknown`) verdict keeps the team provider unentitled.
    expect(
      buildAccountProviderConfig()!.providers["account:bigmodel-team-coding-plan"]!.access.entitled,
    ).toBe(false);
    expect(entitledCodingPlanModels()).toEqual([]);

    // Verified `entitled` verdict adds Team to both snapshot and ACP model list
    // without entitling the individual plan.
    setTeamPlanVerdict(TEAM_SELECTION, "team-login-jwt", { status: "entitled" });
    const payload = buildAccountProviderConfig()!;
    expect(payload.providers["account:bigmodel-team-coding-plan"]!.access.entitled).toBe(true);
    expect(payload.states["account:bigmodel-team-coding-plan"]).toEqual({
      availability: "available",
      entitled: true,
      current: true,
    });
    expect(payload.providers["account:bigmodel-individual-coding-plan"]!.access.entitled).toBe(
      false,
    );
    expect(entitledCodingPlanModels()).toEqual([
      {
        providerId: "builtin:bigmodel-team-coding-plan",
        providerName: "BigModel Team Coding Plan",
        modelId: "GLM-5.3",
      },
      {
        providerId: "builtin:bigmodel-team-coding-plan",
        providerName: "BigModel Team Coding Plan",
        modelId: "GLM-5.3-Flash",
      },
    ]);
    expect(accountProviderIdFor("builtin:bigmodel-team-coding-plan")).toBe(
      "account:bigmodel-team-coding-plan",
    );
    expect(zcodeCredentialsPresent()).toBe(true);
  });

  it("keeps the individual plan entitled beside a verified team selection when only the store key evidences it", () => {
    writeTeamTable();
    writeCredentialStore({
      "oauth:bigmodel:access_token": "team-login-jwt",
      "account-provider:coding-plan:account:bigmodel-individual-coding-plan:account:108:api-key":
        "stored-individual-key.secret",
    });
    // One selection per family: choosing the team replaced the individual
    // OAuth selection, so the stored key (#320) is the individual plan's only
    // evidence. The team verdict must not silence that source.
    writeTeamSetting({
      bigmodel: {
        kind: "team-coding-plan",
        organizationId: "org-team-1",
        projectId: "proj-team-1",
        productId: "prod-team-1",
      },
    });
    setTeamPlanVerdict(TEAM_SELECTION, "team-login-jwt", { status: "entitled" });

    const payload = buildAccountProviderConfig()!;
    expect(payload.providers["account:bigmodel-team-coding-plan"]!.access.entitled).toBe(true);
    expect(payload.providers["account:bigmodel-individual-coding-plan"]!.access.entitled).toBe(
      true,
    );
    expect(codingPlanRequestAuthFor("account:bigmodel-individual-coding-plan")).toEqual({
      apiKey: "stored-individual-key.secret",
    });
  });

  it("keeps the last-resort selection record out once a team verdict spoke", () => {
    writeTeamTable();
    writeCredentialStore({ "oauth:bigmodel:access_token": "team-login-jwt" });
    // The remembered pick names an individual plan the account does not hold
    // (no stored key, no OAuth selection): a SELECTION record, never an
    // entitlement — and never unioned with an authoritative source.
    writeFileSync(
      path.join(dataRoot.value, "setting.json"),
      JSON.stringify({
        providerFamilyConnectionSelections: {
          bigmodel: {
            kind: "team-coding-plan",
            organizationId: "org-team-1",
            projectId: "proj-team-1",
            productId: "prod-team-1",
          },
        },
        modelProviderFamilySelectedKeys: { bigmodel: "builtin:bigmodel-coding-plan" },
      }),
    );
    setTeamPlanVerdict(TEAM_SELECTION, "team-login-jwt", { status: "entitled" });

    const payload = buildAccountProviderConfig()!;
    expect(payload.providers["account:bigmodel-team-coding-plan"]!.access.entitled).toBe(true);
    expect(payload.providers["account:bigmodel-individual-coding-plan"]!.access.entitled).toBe(
      false,
    );
  });

  it("blocks team entitlement in apiKey mode or when bigmodel token equals zcodejwttoken", () => {
    writeTeamTable();
    writeCredentialStore({
      "oauth:bigmodel:access_token": "stale-jwt",
      zcodejwttoken: "stale-jwt",
    });
    writeTeamSetting({
      bigmodel: {
        kind: "team-coding-plan",
        organizationId: "org-team-1",
        projectId: "proj-team-1",
      },
    });
    setTeamPlanVerdict(
      { family: "bigmodel", organizationId: "org-team-1", projectId: "proj-team-1" },
      "stale-jwt",
      { status: "entitled" },
    );

    expect(
      buildAccountProviderConfig()!.providers["account:bigmodel-team-coding-plan"]!.access.entitled,
    ).toBe(false);
    expect(resolveTeamRequestContext("account:bigmodel-team-coding-plan")).toEqual({
      ok: false,
      family: "bigmodel",
      reason: "team_login_required",
    });

    writeCredentialStore({ "oauth:bigmodel:access_token": "team-login-jwt" });
    writeTeamSetting(
      {
        bigmodel: {
          kind: "team-coding-plan",
          organizationId: "org-team-1",
          projectId: "proj-team-1",
        },
      },
      { bigmodel: "apiKey" },
    );
    expect(resolveTeamRequestContext("account:bigmodel-team-coding-plan")).toEqual({
      ok: false,
      family: "bigmodel",
      reason: "team_api_key_mode",
    });
  });

  it("resolves team request context for team providers and returns null for non-team providers", () => {
    writeTeamTable();
    writeCredentialStore({ "oauth:bigmodel:access_token": "team-login-jwt" });
    writeTeamSetting({
      bigmodel: {
        kind: "team-coding-plan",
        organizationId: "org-team-1",
        projectId: "proj-team-1",
        productId: "prod-team-1",
      },
    });

    expect(resolveTeamRequestContext("account:bigmodel-individual-coding-plan")).toBeNull();
    expect(resolveTeamRequestContext("account:bigmodel-team-coding-plan")).toEqual({
      ok: true,
      family: "bigmodel",
      team: TEAM_SELECTION,
    });
  });
});

describe("ACP model display names from provider_config.json", () => {
  it("names a registry-snapshot provider that has no personal model rules", async () => {
    writeFileSync(zcodeCfgPath.value, JSON.stringify({ provider: {} }));
    writeFileSync(
      path.join(dataRoot.value, "provider_config.json"),
      JSON.stringify({
        config: {
          providerConfigRules: {
            providerRules: [
              {
                providerId: "bigmodel-api",
                providerName: "Work Plan",
                enabled: true,
                config: { access: { type: "zhipu-coding-plan-api-key", apiKey: "key-work" } },
              },
              {
                providerId: "bigmodel-api-2",
                providerName: "Personal Plan",
                enabled: true,
                config: { access: { type: "zhipu-coding-plan-api-key", apiKey: "key-personal" } },
              },
              {
                providerId: "account:bigmodel-individual-coding-plan",
                providerName: "Renamed Builtin Plan",
                enabled: true,
              },
            ],
          },
          modelConfigRules: {
            // ZCode 4.x writes model rules only for the first manual key; the
            // second key's models come from the coding-plan catalog alone.
            providerModelRules: [
              { providerId: "bigmodel-api", modelId: "GLM-5.3", config: { enabled: true } },
            ],
          },
        },
      }),
    );

    expect(loadAllModels().map((m) => m.providerId)).toEqual(["bigmodel-api"]);

    const server = new ZcodeAcpServer();
    try {
      const options = await buildInitialConfigOptions(server, undefined, {
        session: { sessionId: "sess-1" },
        settings: {
          model: {
            current: { providerId: "bigmodel-api-2", modelId: "GLM-5.4" },
            available: [
              { ref: { providerId: "bigmodel-api", modelId: "GLM-5.4" } },
              { ref: { providerId: "bigmodel-api-2", modelId: "GLM-5.4" } },
              {
                ref: { providerId: "account:bigmodel-individual-coding-plan", modelId: "GLM-5.4" },
              },
            ],
          },
        },
      });
      const modelOption = options.find((option) => option.id === "model");
      expect(modelOption?.type).toBe("select");
      if (modelOption?.type !== "select") throw new Error("expected a select model option");
      expect(modelOption.options).toEqual(
        expect.arrayContaining([
          { value: "bigmodel-api\\GLM-5.4", name: "Work Plan › GLM-5.4" },
          { value: "bigmodel-api-2\\GLM-5.4", name: "Personal Plan › GLM-5.4" },
          {
            value: "account:bigmodel-individual-coding-plan\\GLM-5.4",
            name: "Renamed Builtin Plan › GLM-5.4",
          },
        ]),
      );
    } finally {
      server.dispose();
    }
  });
});
