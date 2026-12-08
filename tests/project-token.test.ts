/**
 * project-token tests — the OAuth → project access token exchange that
 * answers `interaction/requestProviderRuntimeHeaders` on 3.15+ desktop
 * layouts, where the credential store holds an OAuth sign-in but no plan key.
 *
 * All fixtures are hermetic: a temp credential store and a fake network;
 * nothing touches the real ~/.zcode or the Coding Plan API.
 */

import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resolveCredentialSecret } from "../src/backend/credential-store.js";

const { storePath } = vi.hoisted(() => ({ storePath: { value: "" } }));

vi.mock("../src/utils.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/utils.js")>();
  return { ...actual, zcodeCredentialsPath: () => storePath.value };
});

import {
  clearProjectTokens,
  hasOAuthLogin,
  ProjectTokenError,
  projectTokenFingerprint,
  resolveOAuthProjectToken,
  setProjectTokenClientVersionForTest,
  setProjectTokenNetworkForTest,
} from "../src/config/project-token.js";

const ORIGIN = "https://api.z.ai";
const KEYS_URL = `${ORIGIN}/api/biz/v1/organization/org-personal/projects/proj-default/api_keys`;

function encryptCredential(plain: string): string {
  const key = createHash("sha256").update(resolveCredentialSecret()).digest();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const cipherText = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return `enc:v1:${iv.toString("base64url")}.${cipher
    .getAuthTag()
    .toString("base64url")}.${cipherText.toString("base64url")}`;
}

function writeStore(entries: Record<string, string>): void {
  writeFileSync(
    storePath.value,
    JSON.stringify(
      Object.fromEntries(Object.entries(entries).map(([k, v]) => [k, encryptCredential(v)])),
    ),
  );
}

interface Call {
  url: string;
  method: string;
  authorization: string | null;
  body: unknown;
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const CUSTOMER = {
  code: 200,
  data: {
    organizations: [
      {
        organizationId: "org-team",
        organizationName: "Team org",
        projects: [{ projectId: "proj-team", projectName: "Team", projectType: 2 }],
      },
      {
        organizationId: "org-personal",
        organizationName: "默认机构",
        projects: [
          { projectId: "proj-other", projectName: "Other", projectType: 1 },
          { projectId: "proj-default", projectName: "默认项目(42)", projectType: 1 },
        ],
      },
    ],
  },
};

let calls: Call[];
let keyList: unknown[];
let tokenResponses: Array<() => Response>;

function installNetwork(): void {
  setProjectTokenNetworkForTest(async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    calls.push({
      url,
      method: init?.method ?? "GET",
      authorization: headers.get("Authorization"),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    if (url === `${ORIGIN}/api/biz/customer/getCustomerInfo`) return json(200, CUSTOMER);
    if (url === KEYS_URL && (init?.method ?? "GET") === "GET") {
      return json(200, { code: 200, data: keyList });
    }
    if (url === `${KEYS_URL}/key-id-1/access_tokens`) {
      const next = tokenResponses.shift();
      if (!next) throw new Error("unexpected token request");
      return next();
    }
    throw new Error(`unexpected request ${init?.method ?? "GET"} ${url}`);
  });
}

function tokenOk(token: string, expiresInSec = 1800): () => Response {
  return () =>
    json(200, {
      code: 200,
      data: {
        accessToken: token,
        tokenType: "Bearer",
        expiresIn: expiresInSec,
        expiresAt: Math.floor(Date.now() / 1000) + expiresInSec,
      },
    });
}

beforeEach(() => {
  const root = mkdtempSync(path.join(tmpdir(), "project-token-"));
  mkdirSync(path.join(root, "v2"), { recursive: true });
  storePath.value = path.join(root, "v2", "credentials.json");
  writeStore({ "oauth:zai:access_token": "login-jwt" });
  calls = [];
  keyList = [
    { name: "litellm", apiKey: "key-id-0" },
    { name: "zcode-api-key", apiKey: "key-id-1" },
  ];
  tokenResponses = [];
  clearProjectTokens();
  setProjectTokenClientVersionForTest("3.17.1");
  installNetwork();
});

afterEach(() => {
  vi.useRealTimers();
  setProjectTokenClientVersionForTest(undefined);
});

describe("resolveOAuthProjectToken", () => {
  it("trades the OAuth sign-in for a project token on the personal default project", async () => {
    tokenResponses.push(tokenOk("project-token-1"));
    const material = await resolveOAuthProjectToken("zai");
    expect(material).toMatchObject({ token: "project-token-1", apiKeyId: "key-id-1" });
    expect(material.accountScope).toMatch(/^[a-f0-9]{64}$/u);
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `GET ${ORIGIN}/api/biz/customer/getCustomerInfo`,
      `GET ${KEYS_URL}`,
      `POST ${KEYS_URL}/key-id-1/access_tokens`,
    ]);
    // Same header shapes as the desktop host: bare JWT for the customer lookup,
    // Bearer for the zai key list and the token issue.
    expect(calls.map((c) => c.authorization)).toEqual([
      "login-jwt",
      "Bearer login-jwt",
      "Bearer login-jwt",
    ]);
    expect(calls[2]!.body).toEqual({ clientType: "zcode", clientVersion: "3.17.1" });
  });

  it("drops the cached token when the backend rejects it under the same account scope", async () => {
    tokenResponses.push(tokenOk("project-token-1"), tokenOk("project-token-2"));
    const first = await resolveOAuthProjectToken("zai");
    const next = await resolveOAuthProjectToken("zai", {
      rejectedFingerprint: projectTokenFingerprint("project-token-1"),
      expectedAccountScope: first.accountScope,
    });
    expect(next.token).toBe("project-token-2");
    expect(next.accountScope).toBe(first.accountScope);
  });

  it("keeps the account scope across a login-token rotation, and voids it on a new sign-in", async () => {
    writeStore({ "oauth:zai:access_token": "login-jwt-1", zcodejwttoken: "zcode-jwt-1" });
    tokenResponses.push(tokenOk("project-token-1"), tokenOk("project-token-2"));
    const first = await resolveOAuthProjectToken("zai");

    // The desktop rotates the login's access token in the background (a
    // profile refresh): upstream 4.2 keeps the scope off it, or a running
    // task's retry read as another account.
    writeStore({ "oauth:zai:access_token": "login-jwt-2", zcodejwttoken: "zcode-jwt-1" });
    const rotated = await resolveOAuthProjectToken("zai", {
      rejectedFingerprint: projectTokenFingerprint("project-token-1"),
      expectedAccountScope: first.accountScope,
    });
    expect(rotated.token).toBe("project-token-2");
    expect(rotated.accountScope).toBe(first.accountScope);

    // A new sign-in brings a new ZCode JWT: the earlier answer's scope is void.
    writeStore({ "oauth:zai:access_token": "login-jwt-3", zcodejwttoken: "zcode-jwt-2" });
    await expect(
      resolveOAuthProjectToken("zai", {
        rejectedFingerprint: projectTokenFingerprint("project-token-2"),
        expectedAccountScope: first.accountScope,
      }),
    ).rejects.toMatchObject({ code: "project_token_scope_invalidated" });
  });

  it("expires a token by its relative lifetime alone — the server's absolute expiry is a format check", async () => {
    // The server's clock behind this machine's by more than the lifetime
    // (upstream ZCT-2124785841883095040): under the old `min` of the two,
    // every fresh token read as expired.
    tokenResponses.push(() =>
      json(200, {
        code: 200,
        data: {
          accessToken: "project-token-1",
          tokenType: "Bearer",
          expiresIn: 1800,
          expiresAt: Math.floor(Date.now() / 1000) - 3600,
        },
      }),
    );
    const material = await resolveOAuthProjectToken("zai");
    expect(material.token).toBe("project-token-1");
  });

  it("still refuses a response whose expiresAt is not a positive number", async () => {
    tokenResponses.push(() =>
      json(200, {
        code: 200,
        data: {
          accessToken: "project-token-1",
          tokenType: "Bearer",
          expiresIn: 1800,
          expiresAt: 0,
        },
      }),
    );
    await expect(resolveOAuthProjectToken("zai")).rejects.toMatchObject({
      code: "project_token_invalid_response",
    });
  });

  it("single-flights concurrent callers into one exchange", async () => {
    tokenResponses.push(tokenOk("project-token-1"));
    const [a, b] = await Promise.all([
      resolveOAuthProjectToken("zai"),
      resolveOAuthProjectToken("zai"),
    ]);
    expect(a.token).toBe("project-token-1");
    expect(b.token).toBe("project-token-1");
    expect(calls).toHaveLength(3);
  });

  it("keeps serving a still-valid token when a refresh fails transiently, with a backoff", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    tokenResponses.push(tokenOk("project-token-1", 600), () => json(503, {}));
    await resolveOAuthProjectToken("zai");
    vi.setSystemTime(Date.now() + 9 * 60_000);
    const next = await resolveOAuthProjectToken("zai");
    expect(next.token).toBe("project-token-1");
    // The next request inside the backoff window does not hit the API again.
    const again = await resolveOAuthProjectToken("zai");
    expect(again.token).toBe("project-token-1");
    expect(calls.filter((c) => c.url.endsWith("/access_tokens"))).toHaveLength(2);
  });

  it("never creates the zcode-api-key — a missing key is a fixed error", async () => {
    keyList = [{ name: "litellm", apiKey: "key-id-0" }];
    await expect(resolveOAuthProjectToken("zai")).rejects.toMatchObject({
      code: "project_token_key_missing",
    });
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("refuses without an OAuth sign-in and never touches the network", async () => {
    writeStore({ zcodejwttoken: "unrelated" });
    expect(hasOAuthLogin("zai")).toBe(false);
    await expect(resolveOAuthProjectToken("zai")).rejects.toBeInstanceOf(ProjectTokenError);
    expect(calls).toHaveLength(0);
  });
});

/**
 * Desktop 4.0's regional login (issue #456): a CN sign-in is `zai_cn`, stores
 * no `oauth:bigmodel:access_token`, and carries the BigModel plan it is
 * linked to under `oauth:linked_bigmodel`.
 */
const BIGMODEL = "https://bigmodel.cn";
const BIGMODEL_KEYS_URL = `${BIGMODEL}/api/biz/v1/organization/org-personal/projects/proj-default/api_keys`;

/** A `zai_cn` sign-in linked to a BigModel account, as desktop 4.0 stores it. */
const CN_LINKED_STORE = {
  "oauth:active_provider": "zai_cn",
  zcodejwttoken: "zcode-jwt",
  "oauth:zai_cn:access_token": "cn-oauth-token",
  "oauth:zai_cn:user_info": JSON.stringify({
    user_id: "user-1",
    name: "Ada",
    email: "ada@example.com",
  }),
  "oauth:linked_bigmodel": JSON.stringify({
    userId: "user-1",
    customerId: "cust-1",
    accessToken: "linked-bigmodel-jwt",
  }),
};

describe("a desktop 4.0 CN sign-in's linked BigModel plan", () => {
  beforeEach(() => {
    writeStore(CN_LINKED_STORE);
    setProjectTokenNetworkForTest(async (input, init) => {
      const url = String(input);
      calls.push({
        url,
        method: init?.method ?? "GET",
        authorization: new Headers(init?.headers).get("Authorization"),
        body: undefined,
      });
      if (url === `${BIGMODEL}/api/biz/customer/getCustomerInfo`) return json(200, CUSTOMER);
      if (url === BIGMODEL_KEYS_URL && (init?.method ?? "GET") === "GET") {
        return json(200, { code: 200, data: keyList });
      }
      if (url === `${BIGMODEL_KEYS_URL}/key-id-1/access_tokens`) return tokenOk("pat-linked")();
      throw new Error(`unexpected request ${init?.method ?? "GET"} ${url}`);
    });
  });

  it("counts as a BigModel plan sign-in, and never as a Z.ai one", () => {
    expect(hasOAuthLogin("bigmodel")).toBe(true);
    expect(hasOAuthLogin("zai")).toBe(false);
  });

  it("trades the LINKED JWT for the project token on bigmodel's origin", async () => {
    const material = await resolveOAuthProjectToken("bigmodel");
    expect(material.token).toBe("pat-linked");
    expect(material.apiKeyId).toBe("key-id-1");
    // bigmodel's wire takes the customer and key-list calls bare, the exchange as Bearer.
    expect(calls.map((c) => [c.method, c.authorization])).toEqual([
      ["GET", "linked-bigmodel-jwt"],
      ["GET", "linked-bigmodel-jwt"],
      ["POST", "Bearer linked-bigmodel-jwt"],
    ]);
  });

  it("is honored only while it is bound to the signed-in account", () => {
    const cases: Array<[string, Record<string, string>]> = [
      [
        "a link to another account",
        {
          "oauth:linked_bigmodel": JSON.stringify({
            userId: "user-2",
            customerId: "cust-1",
            accessToken: "jwt",
          }),
        },
      ],
      ["no active provider", { "oauth:active_provider": "" }],
      ["no profile", { "oauth:zai_cn:user_info": "" }],
      ["a malformed link", { "oauth:linked_bigmodel": "{nope" }],
      [
        "a link without a token",
        { "oauth:linked_bigmodel": JSON.stringify({ userId: "user-1", customerId: "cust-1" }) },
      ],
    ];
    for (const [label, patch] of cases) {
      writeStore({ ...CN_LINKED_STORE, ...patch });
      expect(hasOAuthLogin("bigmodel"), label).toBe(false);
    }
    expect(calls).toHaveLength(0);
  });

  it("reads a `bigmodel` sign-in's normalized profile too, and prefers the linked JWT", async () => {
    writeStore({
      ...CN_LINKED_STORE,
      "oauth:active_provider": "bigmodel",
      "oauth:bigmodel:access_token": "direct-bigmodel-jwt",
      "oauth:bigmodel:user_info": JSON.stringify({
        id: "user-1",
        username: "ada",
        displayName: "Ada",
      }),
    });
    expect(hasOAuthLogin("bigmodel")).toBe(true);
    await resolveOAuthProjectToken("bigmodel");
    expect(calls[0]!.authorization).toBe("linked-bigmodel-jwt");
  });

  it("leaves a direct bigmodel sign-in on its own token when nothing is linked", async () => {
    writeStore({
      "oauth:active_provider": "bigmodel",
      "oauth:bigmodel:access_token": "Bearer direct-bigmodel-jwt",
      "oauth:bigmodel:user_info": JSON.stringify({
        id: "user-1",
        username: "ada",
        displayName: "Ada",
      }),
    });
    expect(hasOAuthLogin("bigmodel")).toBe(true);
    await resolveOAuthProjectToken("bigmodel");
    expect(calls[0]!.authorization).toBe("direct-bigmodel-jwt");
  });
});

describe("resolveOAuthProjectToken — Team Coding Plan", () => {
  const TEAM_KEYS_URL = `${ORIGIN}/api/biz/v1/organization/org-team/projects/proj-team/api_keys`;
  const TEAM_TARGET = {
    organizationId: "org-team",
    projectId: "proj-team",
    productId: "prod-team",
  };

  interface TeamCall {
    url: string;
    method: string;
    authorization: string | null;
    orgHeader: string | null;
    projectHeader: string | null;
  }

  let teamCalls: TeamCall[];
  let teamKeys: unknown[];

  function installTeamNetwork(): void {
    teamCalls = [];
    setProjectTokenNetworkForTest(async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      teamCalls.push({
        url,
        method: init?.method ?? "GET",
        authorization: headers.get("Authorization"),
        orgHeader: headers.get("bigmodel-organization"),
        projectHeader: headers.get("bigmodel-project"),
      });
      if (url === `${ORIGIN}/api/biz/customer/getCustomerInfo`) return json(200, CUSTOMER);
      if (url === KEYS_URL && (init?.method ?? "GET") === "GET") {
        return json(200, { code: 200, data: keyList });
      }
      if (url === `${KEYS_URL}/key-id-1/access_tokens`) {
        return tokenOk("personal-token-1")();
      }
      if (url === TEAM_KEYS_URL && (init?.method ?? "GET") === "GET") {
        return json(200, { code: 200, data: teamKeys });
      }
      if (url === `${TEAM_KEYS_URL}/team-key-1/access_tokens`) {
        const next = tokenResponses.shift();
        if (!next) throw new Error("unexpected team token request");
        return next();
      }
      throw new Error(`unexpected request ${init?.method ?? "GET"} ${url}`);
    });
  }

  beforeEach(() => {
    teamKeys = [
      { name: "zcode-api-key", apiKey: "wrong-personal-key", keyType: 1 },
      { name: "zcode-team-api-key", apiKey: "wrong-type-key", keyType: 1 },
      { name: "zcode-team-api-key", apiKey: "team-key-1", keyType: 2 },
    ];
    installTeamNetwork();
  });

  it("issues a short-lived PAT for the selected team org/project using zcode-team-api-key (keyType=2)", async () => {
    tokenResponses.push(tokenOk("team-token-1"));
    const material = await resolveOAuthProjectToken("zai", { team: TEAM_TARGET });
    expect(material).toMatchObject({ token: "team-token-1", apiKeyId: "team-key-1" });
    expect(material.accountScope).toMatch(/^[a-f0-9]{64}$/u);
    expect(teamCalls).toEqual([
      {
        url: `${ORIGIN}/api/biz/customer/getCustomerInfo`,
        method: "GET",
        authorization: "login-jwt",
        orgHeader: null,
        projectHeader: null,
      },
      {
        url: TEAM_KEYS_URL,
        method: "GET",
        authorization: "login-jwt",
        orgHeader: "org-team",
        projectHeader: "proj-team",
      },
      {
        url: `${TEAM_KEYS_URL}/team-key-1/access_tokens`,
        method: "POST",
        authorization: "Bearer login-jwt",
        orgHeader: null,
        projectHeader: null,
      },
    ]);
  });

  it("isolates cached tokens and accountScope between personal and team plans", async () => {
    tokenResponses.push(tokenOk("team-token-1"));
    const personal = await resolveOAuthProjectToken("zai");
    const team = await resolveOAuthProjectToken("zai", { team: TEAM_TARGET });
    expect(personal.token).toBe("personal-token-1");
    expect(team.token).toBe("team-token-1");
    expect(team.accountScope).not.toBe(personal.accountScope);
  });

  it("fails closed when the team org/project is absent — never falls back to personal project", async () => {
    await expect(
      resolveOAuthProjectToken("zai", {
        team: { organizationId: "org-missing", projectId: "proj-missing" },
      }),
    ).rejects.toMatchObject({ code: "project_token_project_unavailable" });
    expect(teamCalls).toHaveLength(1);
  });

  it("requires zcode-team-api-key with keyType=2 and never creates a missing key", async () => {
    teamKeys = [{ name: "zcode-api-key", apiKey: "personal-key", keyType: 2 }];
    await expect(resolveOAuthProjectToken("zai", { team: TEAM_TARGET })).rejects.toMatchObject({
      code: "project_token_key_missing",
    });
    expect(teamCalls.some((c) => c.method === "POST")).toBe(false);
  });

  it("rejects with project_token_scope_invalidated when selected team changes in flight", async () => {
    tokenResponses.push(tokenOk("team-token-1"));
    await expect(
      resolveOAuthProjectToken("zai", {
        team: TEAM_TARGET,
        verifyCurrentTeam: () => ({ organizationId: "org-other", projectId: "proj-other" }),
      }),
    ).rejects.toMatchObject({ code: "project_token_scope_invalidated" });
  });

  it("rejects bigmodel team token exchange when access_token equals zcodejwttoken", async () => {
    writeStore({
      "oauth:bigmodel:access_token": "same-jwt",
      zcodejwttoken: "same-jwt",
    });
    await expect(resolveOAuthProjectToken("bigmodel", { team: TEAM_TARGET })).rejects.toMatchObject(
      { code: "project_token_login_required" },
    );
    expect(teamCalls).toHaveLength(0);
  });
});
