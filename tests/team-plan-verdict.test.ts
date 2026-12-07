/**
 * team-plan-verdict tests — Team Coding Plan selection inspection and upstream
 * entitlement validation (`getCustomerInfo` + `querySubscribeDetail`).
 */

import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resolveCredentialSecret } from "../src/backend/credential-store.js";

const { credsPath, storePath } = vi.hoisted(() => ({
  credsPath: { value: "" },
  storePath: { value: "" },
}));

vi.mock("../src/utils.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/utils.js")>();
  return {
    ...actual,
    get ZCODE_CREDS_PATH() {
      return credsPath.value;
    },
    zcodeCredentialsPath: () => storePath.value,
  };
});

import {
  inspectSelectedTeamContext,
  resetTeamPlanVerdictsForTests,
  setTeamPlanNetworkForTest,
  teamPlanVerdict,
  validateTeamPlanEntitlement,
  warmTeamPlanVerdict,
} from "../src/config/team-plan-verdict.js";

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

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

let v2Dir: string;

beforeEach(() => {
  const root = mkdtempSync(path.join(tmpdir(), "team-verdict-"));
  v2Dir = path.join(root, "v2");
  mkdirSync(v2Dir, { recursive: true });
  credsPath.value = path.join(v2Dir, "config.json");
  storePath.value = path.join(v2Dir, "credentials.json");
  resetTeamPlanVerdictsForTests();
});

afterEach(() => {
  vi.useRealTimers();
  resetTeamPlanVerdictsForTests();
});

describe("inspectSelectedTeamContext", () => {
  it("reads a valid team selection with organizationId, projectId, and optional productId", () => {
    writeFileSync(
      path.join(v2Dir, "setting.json"),
      JSON.stringify({
        providerFamilyConnectionSelections: {
          bigmodel: {
            kind: "team-coding-plan",
            organizationId: "org-1",
            projectId: "proj-1",
            productId: "prod-1",
          },
        },
      }),
    );
    expect(inspectSelectedTeamContext("bigmodel", v2Dir)).toEqual({
      ok: true,
      selection: {
        family: "bigmodel",
        organizationId: "org-1",
        projectId: "proj-1",
        productId: "prod-1",
      },
    });
  });

  it("reports specific reasons for apiKey mode, missing selection, and incomplete scope", () => {
    writeFileSync(
      path.join(v2Dir, "setting.json"),
      JSON.stringify({
        modelProviderFamilyModes: { bigmodel: "apiKey" },
        providerFamilyConnectionSelections: {
          bigmodel: { kind: "team-coding-plan", organizationId: "org-1", projectId: "proj-1" },
          zai: { kind: "team-coding-plan", organizationId: "org-2" },
        },
      }),
    );
    expect(inspectSelectedTeamContext("bigmodel", v2Dir)).toEqual({
      ok: false,
      reason: "team_api_key_mode",
    });
    expect(inspectSelectedTeamContext("zai", v2Dir)).toEqual({
      ok: false,
      reason: "team_scope_missing",
    });

    writeFileSync(
      path.join(v2Dir, "setting.json"),
      JSON.stringify({
        providerFamilyConnectionSelections: {
          zai: { kind: "individual-coding-plan" },
        },
      }),
    );
    expect(inspectSelectedTeamContext("zai", v2Dir)).toEqual({
      ok: false,
      reason: "team_selection_missing",
    });
  });
});

describe("validateTeamPlanEntitlement", () => {
  const selection = {
    family: "bigmodel" as const,
    organizationId: "org-team",
    projectId: "proj-team",
    productId: "prod-team",
  };

  it("entitles when the selected projectType=2 project has an EFFECTIVE + VALID subscription", async () => {
    const calls: Array<{ url: string; headers: Record<string, string | null> }> = [];
    setTeamPlanNetworkForTest(async (input, init) => {
      const url = String(input);
      const h = new Headers(init?.headers);
      calls.push({
        url,
        headers: {
          authorization: h.get("Authorization"),
          org: h.get("bigmodel-organization"),
          project: h.get("bigmodel-project"),
        },
      });
      if (url === "https://bigmodel.cn/api/biz/customer/getCustomerInfo") {
        return json(200, {
          code: 200,
          data: {
            organizations: [
              {
                organizationId: "org-team",
                projects: [{ projectId: "proj-team", projectType: 2 }],
              },
            ],
          },
        });
      }
      if (url === "https://bigmodel.cn/api/biz/team/subscribe/product/querySubscribeDetail") {
        return json(200, {
          code: 200,
          data: {
            hasSubscription: true,
            status: "EFFECTIVE",
            memberGrantStatus: "VALID",
          },
        });
      }
      throw new Error(`unexpected ${url}`);
    });

    const verdict = await validateTeamPlanEntitlement(selection, "bm-jwt");
    expect(verdict).toEqual({ status: "entitled" });
    expect(teamPlanVerdict(selection, "bm-jwt")).toEqual({ status: "entitled" });
    expect(calls).toEqual([
      {
        url: "https://bigmodel.cn/api/biz/customer/getCustomerInfo",
        headers: { authorization: "bm-jwt", org: null, project: null },
      },
      {
        url: "https://bigmodel.cn/api/biz/team/subscribe/product/querySubscribeDetail",
        headers: { authorization: "bm-jwt", org: "org-team", project: "proj-team" },
      },
    ]);
  });

  it("uses Bearer Authorization for zai team validation", async () => {
    const authHeaders: Array<string | null> = [];
    setTeamPlanNetworkForTest(async (input, init) => {
      const url = String(input);
      authHeaders.push(new Headers(init?.headers).get("Authorization"));
      if (url === "https://api.z.ai/api/biz/customer/getCustomerInfo") {
        return json(200, {
          code: 200,
          data: {
            organizations: [
              {
                organizationId: "org-zai",
                projects: [{ projectId: "proj-zai", projectType: "2" }],
              },
            ],
          },
        });
      }
      return json(200, {
        code: 200,
        data: { hasSubscription: true, status: "EFFECTIVE", memberGrantStatus: "VALID" },
      });
    });

    const verdict = await validateTeamPlanEntitlement(
      { family: "zai", organizationId: "org-zai", projectId: "proj-zai" },
      "zai-jwt",
    );
    expect(verdict).toEqual({ status: "entitled" });
    expect(authHeaders).toEqual(["Bearer zai-jwt", "Bearer zai-jwt"]);
  });

  it("returns none without querying subscribe detail when the project is personal (projectType=1)", async () => {
    let subscribeCalls = 0;
    setTeamPlanNetworkForTest(async (input) => {
      const url = String(input);
      if (url.includes("getCustomerInfo")) {
        return json(200, {
          code: 200,
          data: {
            organizations: [
              {
                organizationId: "org-team",
                projects: [{ projectId: "proj-team", projectType: 1 }],
              },
            ],
          },
        });
      }
      subscribeCalls += 1;
      return json(200, { code: 200, data: {} });
    });

    const verdict = await validateTeamPlanEntitlement(selection, "bm-jwt");
    expect(verdict).toEqual({ status: "none" });
    expect(subscribeCalls).toBe(0);
  });

  it("returns none when the team subscription is missing, EXPIRED, or UNASSIGNED", async () => {
    const cases = [
      { hasSubscription: false },
      { hasSubscription: true, status: "EXPIRED", memberGrantStatus: "VALID" },
      { hasSubscription: true, status: "EFFECTIVE", memberGrantStatus: "UNASSIGNED" },
    ];
    for (const data of cases) {
      resetTeamPlanVerdictsForTests();
      setTeamPlanNetworkForTest(async (input) => {
        if (String(input).includes("getCustomerInfo")) {
          return json(200, {
            code: 200,
            data: {
              organizations: [
                {
                  organizationId: "org-team",
                  projects: [{ projectId: "proj-team", projectType: 2 }],
                },
              ],
            },
          });
        }
        return json(200, { code: 200, data });
      });
      expect(await validateTeamPlanEntitlement(selection, "bm-jwt")).toEqual({ status: "none" });
    }
  });

  it("returns unknown on transient HTTP errors without overwriting an earlier verdict", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    let fail = false;
    setTeamPlanNetworkForTest(async (input) => {
      if (fail) return json(503, {});
      if (String(input).includes("getCustomerInfo")) {
        return json(200, {
          code: 200,
          data: {
            organizations: [
              {
                organizationId: "org-team",
                projects: [{ projectId: "proj-team", projectType: 2 }],
              },
            ],
          },
        });
      }
      return json(200, {
        code: 200,
        data: { hasSubscription: true, status: "EFFECTIVE", memberGrantStatus: "VALID" },
      });
    });

    expect(await validateTeamPlanEntitlement(selection, "bm-jwt")).toEqual({ status: "entitled" });
    vi.setSystemTime(Date.now() + 120_000);
    fail = true;
    expect(await validateTeamPlanEntitlement(selection, "bm-jwt")).toEqual({ status: "unknown" });
    expect(teamPlanVerdict(selection, "bm-jwt")).toEqual({ status: "entitled" });
  });

  it("warmTeamPlanVerdict skips bigmodel when access_token equals zcodejwttoken", async () => {
    writeFileSync(
      path.join(v2Dir, "setting.json"),
      JSON.stringify({
        providerFamilyConnectionSelections: {
          bigmodel: {
            kind: "team-coding-plan",
            organizationId: "org-team",
            projectId: "proj-team",
          },
        },
      }),
    );
    writeStore({
      "oauth:bigmodel:access_token": "same-jwt",
      zcodejwttoken: "same-jwt",
    });
    let called = 0;
    setTeamPlanNetworkForTest(async () => {
      called += 1;
      return json(200, {});
    });

    await warmTeamPlanVerdict(2_000, v2Dir);
    expect(called).toBe(0);
  });
});
