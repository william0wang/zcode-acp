/**
 * Quota client credential fallback — the OAuth login JWT as last candidate.
 *
 * A 3.15+ desktop signed in via OAuth stopped maintaining config.json: the
 * static plan key it left behind goes stale while the app itself works, and
 * the quota CLI reads exactly that key first (issue: "Quota info unavailable"
 * on an entitled account, observed live 2026-12-14). The endpoint answers
 * HTTP 200 for auth rejections — `code:1000` for a stale static key,
 * `code:401` for a wrong token kind (the OAuth exchange's short-lived project
 * access token among them) — and only the desktop's login JWT passes.
 *
 * These tests pin the candidate ladder: static key first, login JWT second,
 * auth rejections fall through, any other envelope is final.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const { loadZcodeCredentials, readCredentialStoreSync, codingPlanLoginToken } = vi.hoisted(() => ({
  loadZcodeCredentials: vi.fn<() => { ANTHROPIC_API_KEY?: string; providerBaseURL?: string }>(),
  readCredentialStoreSync: vi.fn<() => Record<string, string>>(),
  codingPlanLoginToken: vi.fn<(store: Record<string, string>, family: string) => string | null>(),
}));
vi.mock("../src/backend/credentials.js", () => ({ loadZcodeCredentials }));
vi.mock("../src/backend/credential-store.js", () => ({ readCredentialStoreSync }));
vi.mock("../src/config/project-token.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/config/project-token.js")>();
  return { ...actual, codingPlanLoginToken };
});

import { fetchQuotaResponse, resolveQuotaHost } from "../src/quota/client.js";

/** The endpoint's auth-rejection envelopes, all inside HTTP 200. */
const STALE_KEY_BODY = { code: 1000, msg: "身份验证失败。", success: false };
const WRONG_TOKEN_BODY = { code: 401, msg: "token expired or incorrect", success: false };

/** Envelope for a healthy entitled account. */
const SUCCESS_BODY = {
  code: 200,
  msg: "Operation successful",
  success: true,
  data: { limits: [] },
};

type Json = typeof STALE_KEY_BODY | typeof SUCCESS_BODY;

/** A fetchImpl that answers every call with one scripted body. */
function fetchAnswering(body: Json, status = 200) {
  const impl = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValue(new Response(JSON.stringify(body), { status }));
  return impl;
}

/** A fetchImpl with per-call bodies, answering each call with the next one. */
function fetchScripted(bodies: Json[]) {
  const impl = vi.fn<typeof globalThis.fetch>();
  for (const body of bodies) {
    impl.mockImplementationOnce(() =>
      Promise.resolve(new Response(JSON.stringify(body), { status: 200 })),
    );
  }
  return impl;
}

const CONFIG_URL = "https://api.z.ai/api/anthropic";

beforeEach(() => {
  vi.clearAllMocks();
  readCredentialStoreSync.mockReturnValue({});
  codingPlanLoginToken.mockReturnValue(null);
});

describe("fetchQuotaResponse credential ladder", () => {
  it("serves a healthy static key with a single request — no store read", async () => {
    loadZcodeCredentials.mockReturnValue({
      ANTHROPIC_API_KEY: "static-key",
      providerBaseURL: CONFIG_URL,
    });
    const fetchImpl = fetchAnswering(SUCCESS_BODY);

    const result = await fetchQuotaResponse(fetchImpl as unknown as typeof globalThis.fetch);

    expect(result.json).toEqual(SUCCESS_BODY);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(String(fetchImpl.mock.calls[0]?.[1]?.headers?.Authorization)).toBe("Bearer static-key");
  });

  it("falls back to the login JWT when the static key is stale (code:1000)", async () => {
    loadZcodeCredentials.mockReturnValue({
      ANTHROPIC_API_KEY: "stale-key",
      providerBaseURL: CONFIG_URL,
    });
    readCredentialStoreSync.mockReturnValue({ "oauth:zai:access_token": "<ciphertext>" });
    codingPlanLoginToken.mockReturnValue("login-jwt");
    const fetchImpl = fetchScripted([STALE_KEY_BODY, SUCCESS_BODY]);

    const result = await fetchQuotaResponse(fetchImpl as unknown as typeof globalThis.fetch);

    expect(result.json).toEqual(SUCCESS_BODY);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(String(fetchImpl.mock.calls[0]?.[1]?.headers?.Authorization)).toBe("Bearer stale-key");
    expect(String(fetchImpl.mock.calls[1]?.[1]?.headers?.Authorization)).toBe("Bearer login-jwt");
    // The login JWT is read for the provider's own family.
    expect(codingPlanLoginToken).toHaveBeenCalledWith(expect.any(Object), "zai");
  });

  it("skips a duplicate login JWT already present as the static key", async () => {
    loadZcodeCredentials.mockReturnValue({
      ANTHROPIC_API_KEY: "same-token",
      providerBaseURL: CONFIG_URL,
    });
    codingPlanLoginToken.mockReturnValue("same-token");
    const fetchImpl = fetchAnswering(SUCCESS_BODY);

    await fetchQuotaResponse(fetchImpl as unknown as typeof globalThis.fetch);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("uses the login JWT alone when no static key exists", async () => {
    loadZcodeCredentials.mockReturnValue({ providerBaseURL: CONFIG_URL });
    codingPlanLoginToken.mockReturnValue("login-jwt");
    const fetchImpl = fetchAnswering(SUCCESS_BODY);

    const result = await fetchQuotaResponse(fetchImpl as unknown as typeof globalThis.fetch);

    expect(result.json).toEqual(SUCCESS_BODY);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(String(fetchImpl.mock.calls[0]?.[1]?.headers?.Authorization)).toBe("Bearer login-jwt");
  });

  it("throws when no candidate exists at all", async () => {
    loadZcodeCredentials.mockReturnValue({ providerBaseURL: CONFIG_URL });

    await expect(fetchQuotaResponse(fetchAnswering(SUCCESS_BODY))).rejects.toThrow(
      "no apiKey in ZCode config — cannot query quota",
    );
  });

  it("returns the final auth rejection when every candidate is rejected", async () => {
    loadZcodeCredentials.mockReturnValue({
      ANTHROPIC_API_KEY: "stale-key",
      providerBaseURL: CONFIG_URL,
    });
    codingPlanLoginToken.mockReturnValue("wrong-kind-jwt");
    const fetchImpl = fetchScripted([STALE_KEY_BODY, WRONG_TOKEN_BODY]);

    const result = await fetchQuotaResponse(fetchImpl as unknown as typeof globalThis.fetch);

    // The caller's parser maps this envelope to `unavailable` — the CLI keeps
    // degrading instead of surfacing a raw error.
    expect(result.json).toEqual(WRONG_TOKEN_BODY);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("does not fall through on non-auth failures (plan absent, rate limit)", async () => {
    const NO_PLAN_BODY = { code: 1200, msg: "no coding plan", success: false };
    loadZcodeCredentials.mockReturnValue({
      ANTHROPIC_API_KEY: "static-key",
      providerBaseURL: CONFIG_URL,
    });
    codingPlanLoginToken.mockReturnValue("login-jwt");
    const fetchImpl = fetchScripted([NO_PLAN_BODY, SUCCESS_BODY]);

    const result = await fetchQuotaResponse(fetchImpl as unknown as typeof globalThis.fetch);

    expect(result.json).toEqual(NO_PLAN_BODY);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("maps a non-z.ai baseURL to the CN family and CN host", async () => {
    loadZcodeCredentials.mockReturnValue({
      ANTHROPIC_API_KEY: "static-key",
      providerBaseURL: "https://open.bigmodel.cn/api/anthropic",
    });
    const fetchImpl = fetchAnswering(SUCCESS_BODY);

    await fetchQuotaResponse(fetchImpl as unknown as typeof globalThis.fetch);

    expect(codingPlanLoginToken).toHaveBeenCalledWith(expect.any(Object), "bigmodel");
    expect(String(fetchImpl.mock.calls[0]?.[0])).toBe(
      "https://open.bigmodel.cn/api/monitor/usage/quota/limit",
    );
  });
});

describe("resolveQuotaHost", () => {
  it("routes api.z.ai to intl and everything else to CN", () => {
    expect(resolveQuotaHost("https://api.z.ai/api/anthropic")).toBe("https://api.z.ai");
    expect(resolveQuotaHost("https://open.bigmodel.cn/api/anthropic")).toBe(
      "https://open.bigmodel.cn",
    );
    expect(resolveQuotaHost("")).toBe("https://open.bigmodel.cn");
  });
});
