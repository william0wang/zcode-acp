/**
 * Provider runtime headers (Start Plan captcha session) — issue #123.
 *
 * Start Plan providers (zcode-plan endpoints) ask their host via
 * `interaction/requestProviderRuntimeHeaders` to solve an Aliyun captcha and
 * inject X-Aliyun-Captcha-Verify-* headers; only the desktop renderer can.
 * The bridge must answer `headersApplied:false` with a clear reason so the
 * backend fails with its -32031 error — NOT fall through to the generic
 * unsupported-request error, which made the backend fall back to client
 * signing with the provider's OAuth JWT and die with the misleading
 * "must contain one separator" invalid-config error.
 */

import type * as acp from "@agentclientprotocol/sdk/unstable";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ServerRequest, ZcodeBackend } from "../src/backend/client.js";
import type { PendingTurn, ZcodeAcpServer } from "../src/server.js";

vi.mock("../src/handlers/io.js", () => ({
  sendSessionUpdate: vi.fn().mockResolvedValue(undefined),
}));

const {
  codingPlanRequestAuthFor,
  oauthProjectTokenFamilyFor,
  resolveTeamRequestContext,
  startPlanRequestAuthFor,
} = vi.hoisted(() => ({
  codingPlanRequestAuthFor: vi.fn((providerId: string | undefined): { apiKey: string } | null =>
    providerId === "account:bigmodel-individual-coding-plan" ? { apiKey: "test-key" } : null,
  ),
  oauthProjectTokenFamilyFor: vi.fn((providerId: string | undefined) =>
    providerId === "account:zai-individual-coding-plan" ? "zai" : null,
  ),
  resolveTeamRequestContext: vi.fn((): unknown => null),
  startPlanRequestAuthFor: vi.fn((providerId: string | undefined): { apiKey: string } | null =>
    providerId === "account:zai-start-plan" ? { apiKey: "start-plan-jwt" } : null,
  ),
}));

// Coding-plan request auth resolves against the user's real HOME files
// (config.json + the builtin table); the hermetic tests mock both lookups.
vi.mock("../src/config/account-provider.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/config/account-provider.js")>();
  return {
    ...actual,
    codingPlanRequestAuthFor,
    oauthProjectTokenFamilyFor,
    resolveTeamRequestContext,
    startPlanRequestAuthFor,
  };
});

const { resolveOAuthProjectToken } = vi.hoisted(() => ({ resolveOAuthProjectToken: vi.fn() }));
vi.mock("../src/config/project-token.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/config/project-token.js")>();
  return { ...actual, resolveOAuthProjectToken };
});

import { ProjectTokenError } from "../src/config/project-token.js";
import {
  answerProviderRuntimeHeaders,
  handleServerRequests,
} from "../src/handlers/server-requests.js";

function makeServer(): ZcodeAcpServer {
  return {
    nextId: () => 1,
    resolveSid: () => undefined,
  } as unknown as ZcodeAcpServer;
}

function makeBackend(queue: ServerRequest[]) {
  return {
    pollServerRequests: () => queue.splice(0, queue.length),
    requeueServerRequests: (reqs: ServerRequest[]) => queue.unshift(...reqs),
    sendReply: vi.fn(),
    sendError: vi.fn(),
  } as unknown as ZcodeBackend;
}

function runtimeHeadersRequest(zcodeId: number): ServerRequest {
  return {
    id: zcodeId,
    method: "interaction/requestProviderRuntimeHeaders",
    params: {
      requestId: "zs1:provider-runtime-headers:1725597000000",
      sessionId: "zs1",
      turnId: "t1",
      providerId: "builtin:bigmodel-start-plan",
      reason: "model-request",
    },
  };
}

describe("interaction/requestProviderRuntimeHeaders", () => {
  it("declines with headersApplied:false and a clear reason, without touching the editor", async () => {
    const server = makeServer();
    const backend = makeBackend([runtimeHeadersRequest(301)]);
    const cx = { request: vi.fn() } as unknown as acp.AgentContext;

    const handled = await handleServerRequests(server, backend, cx, "s1");
    expect(handled).toBe(true);
    expect(backend.sendReply).toHaveBeenCalledTimes(1);
    const [id, result] = vi.mocked(backend.sendReply).mock.calls[0]!;
    expect(id).toBe(301);
    expect(result).toMatchObject({ headersApplied: false });
    expect((result as { errorMessage?: string }).errorMessage).toContain("Start Plan");
    // No ACP request forwarded, no unsupported-request protocol error.
    expect(cx.request).not.toHaveBeenCalled();
    expect(backend.sendError).not.toHaveBeenCalled();
  });

  it("keeps the headersApplied result shape when the turn is cancelled", async () => {
    const server = makeServer();
    const backend = makeBackend([runtimeHeadersRequest(302)]);
    const cx = { request: vi.fn() } as unknown as acp.AgentContext;
    const turn = { cancelled: true, zcodeSid: "zs1" } as unknown as PendingTurn;

    const handled = await handleServerRequests(server, backend, cx, "s1", turn);
    expect(handled).toBe(true);
    expect(backend.sendReply).toHaveBeenCalledWith(302, {
      headersApplied: false,
      errorMessage: "turn cancelled",
    });
  });

  it("serves the coding-plan API key for an individual-plan account provider", async () => {
    const server = makeServer();
    const backend = makeBackend([
      {
        id: 303,
        method: "interaction/requestProviderRuntimeHeaders",
        params: {
          requestId: "zs1:provider-runtime-headers:2",
          sessionId: "zs1",
          providerId: "account:bigmodel-individual-coding-plan",
          modelSelection: {
            providerId: "account:bigmodel-individual-coding-plan",
            modelId: "GLM-5.3",
          },
          reason: "model-request",
        },
      },
    ]);
    const cx = { request: vi.fn() } as unknown as acp.AgentContext;

    const handled = await handleServerRequests(server, backend, cx, "s1");
    expect(handled).toBe(true);
    expect(backend.sendReply).toHaveBeenCalledWith(303, {
      headersApplied: true,
      requestAuth: { apiKey: "test-key" },
    });
    expect(cx.request).not.toHaveBeenCalled();
  });
});

describe("answerProviderRuntimeHeaders (arrival-time responder)", () => {
  // The backend asks for runtime headers before EVERY model request on a
  // zhipu-account provider; outside a turn loop (compact's internal turn,
  // session/goal set) the queued request went unanswered and the generation
  // died at the backend's 180s cap ("Captcha verification request timed
  // out" — auto-compact silently failed that way). The responder answers at
  // frame ARRIVAL; these tests pin its contract with the client hook.
  it("returns false for non-headers methods — the caller keeps its own handling", () => {
    const backend = makeBackend([]);
    expect(answerProviderRuntimeHeaders(backend, 1, "interaction/requestPermission", {})).toBe(
      false,
    );
    expect(backend.sendReply).not.toHaveBeenCalled();
  });

  it("answers the coding-plan key inline with the same result shape as the queue path", () => {
    const backend = makeBackend([]);
    expect(
      answerProviderRuntimeHeaders(backend, 88, "interaction/requestProviderRuntimeHeaders", {
        providerId: "account:bigmodel-individual-coding-plan",
      }),
    ).toBe(true);
    expect(backend.sendReply).toHaveBeenCalledWith(88, {
      headersApplied: true,
      requestAuth: { apiKey: "test-key" },
    });
  });

  it("declines a keyless provider inline instead of leaving the ask to time out", () => {
    const backend = makeBackend([]);
    expect(
      answerProviderRuntimeHeaders(backend, "zid-1", "interaction/requestProviderRuntimeHeaders", {
        providerId: "builtin:bigmodel-start-plan",
      }),
    ).toBe(true);
    const [id, result] = vi.mocked(backend.sendReply).mock.calls[0]!;
    expect(id).toBe("zid-1");
    expect((result as { headersApplied?: boolean }).headersApplied).toBe(false);
  });
});

describe("answerProviderRuntimeHeaders — OAuth-derived project token (3.15+ layout)", () => {
  beforeEach(() => resolveOAuthProjectToken.mockReset());

  const params = {
    providerId: "account:zai-individual-coding-plan",
    rejectedProjectTokenFingerprint: "a".repeat(64),
    expectedAccountScope: "b".repeat(64),
  };

  it("answers with the traded project token once the exchange settles", async () => {
    resolveOAuthProjectToken.mockResolvedValueOnce({
      token: "project-token",
      apiKeyId: "key-id",
      accountScope: "b".repeat(64),
    });
    const backend = makeBackend([]);
    expect(
      answerProviderRuntimeHeaders(
        backend,
        91,
        "interaction/requestProviderRuntimeHeaders",
        params,
      ),
    ).toBe(true);
    await vi.waitFor(() => expect(backend.sendReply).toHaveBeenCalledTimes(1));
    expect(resolveOAuthProjectToken).toHaveBeenCalledWith("zai", {
      rejectedFingerprint: "a".repeat(64),
      expectedAccountScope: "b".repeat(64),
    });
    // accountScope is what enables the backend's 401 → refresh → retry recovery.
    expect(backend.sendReply).toHaveBeenCalledWith(91, {
      headersApplied: true,
      requestAuth: { apiKey: "project-token", apiKeyId: "key-id", accountScope: "b".repeat(64) },
    });
  });

  it("declines with the fixed failure code when the exchange fails", async () => {
    resolveOAuthProjectToken.mockRejectedValueOnce(
      new ProjectTokenError("project_token_key_missing"),
    );
    const backend = makeBackend([]);
    answerProviderRuntimeHeaders(backend, 92, "interaction/requestProviderRuntimeHeaders", params);
    await vi.waitFor(() => expect(backend.sendReply).toHaveBeenCalledTimes(1));
    const [id, result] = vi.mocked(backend.sendReply).mock.calls[0]!;
    expect(id).toBe(92);
    expect((result as { headersApplied?: boolean }).headersApplied).toBe(false);
    expect((result as { errorMessage?: string }).errorMessage).toContain(
      "project_token_key_missing",
    );
  });

  it("keeps a static key ahead of the OAuth exchange", () => {
    const backend = makeBackend([]);
    answerProviderRuntimeHeaders(backend, 93, "interaction/requestProviderRuntimeHeaders", {
      providerId: "account:bigmodel-individual-coding-plan",
    });
    expect(resolveOAuthProjectToken).not.toHaveBeenCalled();
  });

  it("serves the Start Plan JWT when startPlanRequestAuthFor resolves it (#363)", () => {
    const backend = makeBackend([]);
    expect(
      answerProviderRuntimeHeaders(backend, 94, "interaction/requestProviderRuntimeHeaders", {
        providerId: "account:zai-start-plan",
        modelSelection: { providerId: "account:zai-start-plan", modelId: "GLM-5.3-Flash" },
      }),
    ).toBe(true);
    expect(backend.sendReply).toHaveBeenCalledWith(94, {
      headersApplied: true,
      requestAuth: { apiKey: "start-plan-jwt" },
    });
  });
});

describe("answerProviderRuntimeHeaders — Team Coding Plan branch", () => {
  beforeEach(() => {
    resolveOAuthProjectToken.mockReset();
    resolveTeamRequestContext.mockReset();
    resolveTeamRequestContext.mockReturnValue(null);
    codingPlanRequestAuthFor.mockClear();
    oauthProjectTokenFamilyFor.mockClear();
    startPlanRequestAuthFor.mockClear();
  });

  const teamParams = {
    providerId: "account:bigmodel-team-coding-plan",
    modelSelection: { providerId: "account:bigmodel-team-coding-plan", modelId: "GLM-5.3" },
    rejectedProjectTokenFingerprint: "c".repeat(64),
    expectedAccountScope: "d".repeat(64),
  };

  it("issues a team-scoped project token for the selected organization and project", async () => {
    const team = {
      family: "bigmodel" as const,
      organizationId: "org-team-1",
      projectId: "proj-team-1",
      productId: "prod-team-1",
    };
    resolveTeamRequestContext.mockReturnValueOnce({
      ok: true,
      family: "bigmodel",
      team,
    });
    resolveOAuthProjectToken.mockResolvedValueOnce({
      token: "team-pat-token",
      apiKeyId: "team-key-1",
      accountScope: "d".repeat(64),
    });

    const backend = makeBackend([]);
    expect(
      answerProviderRuntimeHeaders(
        backend,
        101,
        "interaction/requestProviderRuntimeHeaders",
        teamParams,
      ),
    ).toBe(true);
    await vi.waitFor(() => expect(backend.sendReply).toHaveBeenCalledTimes(1));

    expect(resolveOAuthProjectToken).toHaveBeenCalledWith(
      "bigmodel",
      expect.objectContaining({
        rejectedFingerprint: "c".repeat(64),
        expectedAccountScope: "d".repeat(64),
        team,
        verifyCurrentTeam: expect.any(Function),
      }),
    );
    expect(backend.sendReply).toHaveBeenCalledWith(101, {
      headersApplied: true,
      requestAuth: {
        apiKey: "team-pat-token",
        apiKeyId: "team-key-1",
        accountScope: "d".repeat(64),
      },
    });
    // Must not touch personal auth paths.
    expect(codingPlanRequestAuthFor).not.toHaveBeenCalled();
    expect(oauthProjectTokenFamilyFor).not.toHaveBeenCalled();
    expect(startPlanRequestAuthFor).not.toHaveBeenCalled();
  });

  it("fails closed with an explicit error when team credentials are missing — never falls back to personal", () => {
    const reasons = [
      "team_selection_missing",
      "team_api_key_mode",
      "team_scope_missing",
      "team_login_required",
    ] as const;

    for (const [idx, reason] of reasons.entries()) {
      resolveTeamRequestContext.mockReturnValueOnce({
        ok: false,
        family: "bigmodel",
        reason,
      });
      const backend = makeBackend([]);
      expect(
        answerProviderRuntimeHeaders(
          backend,
          200 + idx,
          "interaction/requestProviderRuntimeHeaders",
          teamParams,
        ),
      ).toBe(true);
      expect(backend.sendReply).toHaveBeenCalledTimes(1);
      const [id, result] = vi.mocked(backend.sendReply).mock.calls[0]!;
      expect(id).toBe(200 + idx);
      expect(result).toMatchObject({ headersApplied: false });
      expect((result as { errorMessage?: string }).errorMessage).toContain(reason);
    }

    expect(codingPlanRequestAuthFor).not.toHaveBeenCalled();
    expect(oauthProjectTokenFamilyFor).not.toHaveBeenCalled();
    expect(startPlanRequestAuthFor).not.toHaveBeenCalled();
    expect(resolveOAuthProjectToken).not.toHaveBeenCalled();
  });

  it("fails closed with a team-specific error when the team PAT exchange fails", async () => {
    resolveTeamRequestContext.mockReturnValueOnce({
      ok: true,
      family: "bigmodel",
      team: { family: "bigmodel", organizationId: "org-team-1", projectId: "proj-team-1" },
    });
    resolveOAuthProjectToken.mockRejectedValueOnce(
      new ProjectTokenError("project_token_key_missing"),
    );

    const backend = makeBackend([]);
    answerProviderRuntimeHeaders(
      backend,
      102,
      "interaction/requestProviderRuntimeHeaders",
      teamParams,
    );
    await vi.waitFor(() => expect(backend.sendReply).toHaveBeenCalledTimes(1));

    const [id, result] = vi.mocked(backend.sendReply).mock.calls[0]!;
    expect(id).toBe(102);
    expect(result).toMatchObject({ headersApplied: false });
    expect((result as { errorMessage?: string }).errorMessage).toContain("zcode-team-api-key");
    expect((result as { errorMessage?: string }).errorMessage).not.toContain("zcode-acp setup");
    expect(codingPlanRequestAuthFor).not.toHaveBeenCalled();
  });
});
