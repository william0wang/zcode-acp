/**
 * Interaction adapter unit tests — ported from Python test_interaction.
 * Pure function tests: classification, permission mapping, ExitPlanMode,
 * AskUserQuestion split (single + multi-select), response parsing.
 */

import type * as acp from "@agentclientprotocol/sdk/unstable";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ServerRequest, ZcodeBackend } from "../src/backend/client.js";
import {
  askSessionPick,
  handleAskUserQuestion,
  handleServerRequests,
} from "../src/handlers/server-requests.js";
import {
  acpPermissionResponseToExitPlanMode,
  acpPermissionResponseToZcode,
  buildAskUserElicitationForm,
  isPermissionRequest,
  isUserInputRequest,
  parseAskUserElicitationResponse,
  parseAskUserResponse,
  splitAskUserQuestions,
  zcodePermissionToAcp,
} from "../src/interaction/adapter.js";
import { ZcodeAcpServer } from "../src/server.js";
import { connect, connectV2, faces } from "./v2-helpers.js";

// Asserts English popup option names; pin the language regardless of host env.
beforeEach(() => {
  vi.stubEnv("ZCODE_ACP_LANG", "en");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("classification", () => {
  it("distinguishes permission vs userInput methods", () => {
    expect(isPermissionRequest("interaction/requestPermission")).toBe(true);
    expect(isPermissionRequest("interaction/requestUserInput")).toBe(false);
    expect(isUserInputRequest("interaction/requestUserInput")).toBe(true);
    expect(isUserInputRequest("interaction/requestPermission")).toBe(false);
  });
});

describe("zcode permission → ACP", () => {
  it("passes options through and wraps toolCall", () => {
    const params = {
      requestId: "r1",
      toolCallId: "tc_1",
      toolName: "Bash",
      input: { command: "ls" },
      options: [
        { optionId: "allow", kind: "allow_once", name: "Allow" },
        { optionId: "reject", kind: "reject_once", name: "Reject" },
      ],
    };
    const acp = zcodePermissionToAcp(params, "acp_1");
    expect(acp).not.toBeNull();
    expect(acp!.options).toHaveLength(2);
    expect(acp!.options[0].optionId).toBe("allow");
    expect(acp!.toolCall.toolCallId).toBe("tc_1");
    expect(acp!.sessionId).toBe("acp_1");
  });

  // Regression: zcode backend emits `kind: "deny"` (and other non-ACP values)
  // which Zed rejects at schema deserialization ("unknown variant `deny`"),
  // making every permission popup fail instantly without user action.
  // The adapter MUST normalize kinds to the 4 ACP-legal values. optionId is
  // free text and must be preserved verbatim (zcode identifies the choice by it).
  it("normalizes non-ACP kinds (deny → reject_once), preserves optionId", () => {
    // Real payload observed from zcode backend (Zed.log deserialization error).
    const params = {
      requestId: "r1",
      toolCallId: "tc_1",
      toolName: "Bash",
      input: { command: "ls" },
      options: [
        { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
        { optionId: "allow_project", kind: "allow_always", name: "Always allow in this project" },
        { optionId: "deny", kind: "deny", name: "Deny" },
      ],
    };
    const acp = zcodePermissionToAcp(params, "acp_1");
    expect(acp).not.toBeNull();
    expect(acp!.options.map((o) => o.kind)).toEqual(["allow_once", "allow_always", "reject_once"]);
    // optionId untouched so the response mapping still recognizes the choice.
    expect(acp!.options.map((o) => o.optionId)).toEqual(["allow_once", "allow_project", "deny"]);
  });

  // The approval popup must show WHAT is being approved: the title carries
  // "Tool: command/path" and content carries the full input.
});

describe("ACP response → zcode permission", () => {
  it("allow → decision allow", () => {
    expect(
      acpPermissionResponseToZcode({ outcome: { outcome: "selected", optionId: "allow" } })
        .decision,
    ).toBe("allow");
  });
  it("reject → decision deny", () => {
    expect(
      acpPermissionResponseToZcode({ outcome: { outcome: "selected", optionId: "reject" } })
        .decision,
    ).toBe("deny");
  });
  it("cancelled → decision deny", () => {
    expect(acpPermissionResponseToZcode({ outcome: { outcome: "cancelled" } }).decision).toBe(
      "deny",
    );
  });

  // Regression: zcode backend's allow-class options carry optionId "allow_once"
  // / "allow_project" (not "allow"/"allow_always"). The response mapper must
  // recognize these as allow, otherwise selecting "Allow once" in the popup
  // is reported back to zcode as a rejection.
  // The backend's options each carry the authoritative response object
  // (zcodePermissionOptionSchema, zcode-protocol/index.ts:589-597): "Always
  // allow in this project" ships permissionUpdates the runtime persists
  // (core/src/tool/executor/permission-flow.ts:359-366), and deny ships the
  // normalized STOP reason (bootstrap/src/permission-options.ts:75-99).
  // Echoing the selected option's response verbatim is what the desktop host
  // does (interaction-broker.ts:70-124) — synthesizing {decision:"allow"}
  // instead degraded "always allow" to a one-shot allow.
  it("echoes the selected option's response verbatim (permissionUpdates + reason)", () => {
    const options = [
      {
        optionId: "allow_once",
        kind: "allow_once",
        name: "Allow once",
        response: { decision: "allow" },
      },
      {
        optionId: "allow_project",
        kind: "allow_always",
        name: "Always allow in this project",
        response: {
          decision: "allow",
          reason: "Approved for this project",
          permissionUpdates: [
            { type: "addRules", behavior: "allow", rules: [{ toolName: "Bash" }] },
          ],
        },
      },
      {
        optionId: "deny",
        kind: "deny",
        name: "Deny",
        response: { decision: "deny", reason: "PERMISSION_DENIED_BY_USER" },
      },
    ];
    expect(
      acpPermissionResponseToZcode(
        { outcome: { outcome: "selected", optionId: "allow_project" } },
        options,
      ),
    ).toEqual({
      decision: "allow",
      reason: "Approved for this project",
      permissionUpdates: [{ type: "addRules", behavior: "allow", rules: [{ toolName: "Bash" }] }],
    });
    // Deny's normalized reason rides along too.
    expect(
      acpPermissionResponseToZcode({ outcome: { outcome: "selected", optionId: "deny" } }, options),
    ).toEqual({ decision: "deny", reason: "PERMISSION_DENIED_BY_USER" });
  });

  // The v3 projection crops BOTH always tiers for the session-always tools
  // (toLegacyPermissionOptionsPolicy) — the bridge re-offers the session tier
  // itself so a client can stop re-approving every workflow-design call.
  // SaveWorkflow stays OUT (upstream allowAlways:false — every save is an
  // explicit ask even on the desktop).
});

describe("ExitPlanMode", () => {
  it("approve → accept with content.answer_0", () => {
    const r = acpPermissionResponseToExitPlanMode({
      outcome: { outcome: "selected", optionId: "approve" },
    });
    expect(r.action).toBe("accept");
    expect((r as { content: { answer_0: string } }).content.answer_0).toBe("approve");
  });
  it("reject → decline", () => {
    expect(
      acpPermissionResponseToExitPlanMode({ outcome: { outcome: "selected", optionId: "reject" } })
        .action,
    ).toBe("decline");
  });
});

describe("AskUserQuestion split", () => {
  it("single-select: one option per label + Skip", () => {
    const qs = splitAskUserQuestions({
      toolCallId: "tc",
      questions: [{ question: "Which?", options: [{ label: "A" }, { label: "B" }] }],
    } as never);
    expect(qs).not.toBeNull();
    expect(qs).toHaveLength(1);
    expect(qs![0].multiSelect).toBe(false);
    expect(qs![0].options.map((o) => o.optionId)).toEqual(["A", "B", "__skip__"]);
  });

  it("multi-select: each option becomes a yes/no pair", () => {
    const qs = splitAskUserQuestions({
      toolCallId: "tc",
      questions: [
        { question: "Which?", multiSelect: true, options: [{ label: "auth" }, { label: "log" }] },
      ],
    } as never);
    expect(qs).toHaveLength(1);
    expect(qs![0].multiSelect).toBe(true);
    const ids = qs![0].options.map((o) => o.optionId);
    expect(ids).toEqual(["auth:yes", "auth:no", "log:yes", "log:no"]);
  });

  it("returns null when no valid questions", () => {
    expect(splitAskUserQuestions({ toolCallId: "tc", questions: [] } as never)).toBeNull();
  });
});

describe("parseAskUserResponse", () => {
  it("single-select returns the label", () => {
    expect(parseAskUserResponse({ outcome: { outcome: "selected", optionId: "Option A" } })).toBe(
      "Option A",
    );
  });
  it("multi-select no → 'no'", () => {
    expect(parseAskUserResponse({ outcome: { outcome: "selected", optionId: "log:no" } })).toBe(
      "no",
    );
  });
  it("cancelled → null", () => {
    expect(parseAskUserResponse({ outcome: { outcome: "cancelled" } })).toBeNull();
  });
});

describe("elicitation form: AskUserQuestion", () => {
  const baseParams = {
    requestId: "req_1",
    sessionId: "sess_1",
    toolCallId: "tc_1",
    questions: [
      {
        question: "Pick a color",
        multiSelect: false,
        options: [
          { label: "Red", value: "red" },
          { label: "Blue", value: "blue" },
        ],
      },
    ],
  };

  it("single-select: enum dropdown + companion free-text field", () => {
    const form = buildAskUserElicitationForm(baseParams, "acp_1");
    const prop = form.requestedSchema.properties.q_0 as {
      type: string;
      oneOf?: Array<{ const: string; title: string }>;
    };
    expect(prop.type).toBe("string");
    expect(prop.oneOf).toEqual([
      { const: "Red", title: "Red" },
      { const: "Blue", title: "Blue" },
      { const: "__skip__", title: "Skip this question" },
    ]);
    // Companion free-text override field — "↳" + padding marks it as a
    // continuation of the question above; self-contained title, no description.
    const other = form.requestedSchema.properties.q_0_other as {
      type: string;
      title: string;
      description?: string;
    };
    expect(other.type).toBe("string");
    expect(other.title).toMatch(/^↳\s+/);
    expect(other.title).toContain("custom value");
    expect(other.title).toContain("overrides");
    expect(other.description).toBeUndefined();
    expect(form.requestedSchema.required).toEqual([]);
  });

  it("parse: free-text override wins over dropdown (single-select)", () => {
    const answers = parseAskUserElicitationResponse(
      { action: "accept", content: { q_0: "Red", q_0_other: "magenta" } },
      baseParams,
    );
    expect(answers).toEqual({ "Pick a color": "magenta" });
  });

  it("parse: empty dropdown + empty free-text = skipped (single-select)", () => {
    const answers = parseAskUserElicitationResponse(
      { action: "accept", content: { q_0: "", q_0_other: "   " } },
      baseParams,
    );
    expect(answers).toEqual({});
  });
});

// ExitPlanMode has two client paths, both covered above: form-capable clients
// get the elicitation form (plan markdown in the field description); everyone
// else gets session/request_permission with the plan in toolCall.content.

describe("ToolCall.name across interaction builders and server-requests", () => {
  function makeHarness(opts: { elicitationForm: boolean; reply: unknown; signal?: AbortSignal }) {
    const server = new ZcodeAcpServer();
    const updates: Array<Record<string, unknown>> = [];
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const cx = {
      connectionContext: {},
      signal: opts.signal,
      notify: async (method: string, params: { update: Record<string, unknown> }) => {
        if (method === "session/update") updates.push(params.update);
      },
      request: async (method: string, params: Record<string, unknown>) => {
        requests.push({ method, params });
        return opts.reply;
      },
    } as unknown as acp.AgentContext;
    server.clients.add(cx);
    server.clients.attach(cx, "acp_1");
    server.clients.recordFormCapability(cx, opts.elicitationForm);
    return { server, cx, updates, requests };
  }

  function singleRequestBackend(req: ServerRequest): ZcodeBackend {
    let served = false;
    return {
      pollServerRequests: () => {
        if (served) return [];
        served = true;
        return [req];
      },
      requeueServerRequests: () => {},
      sendReply: () => {},
    } as unknown as ZcodeBackend;
  }

  it.each([
    { toolName: "Bash", named: true },
    { toolName: " \t ", named: false },
  ])(
    "names the permission card and request_permission.toolCall ($toolName)",
    async ({ toolName, named }) => {
      const { server, cx, updates, requests } = makeHarness({
        elicitationForm: false,
        reply: { outcome: { outcome: "selected", optionId: "allow_once" } },
      });
      const backend = singleRequestBackend({
        id: 10,
        method: "interaction/requestPermission",
        params: {
          requestId: "req_p1",
          toolCallId: "tc_p1",
          toolName,
          input: { command: "ls" },
          options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow" }],
        },
      });
      // The canonical name must be recorded before the card goes out, or a
      // queued `scheduled` alias could still rename it.
      const noteCanonical = vi.fn(() => expect(updates).toEqual([]));
      await handleServerRequests(server, backend, cx, "acp_1", undefined, noteCanonical);
      const card = updates[0]!;
      const toolCall = requests[0]?.params.toolCall as Record<string, unknown>;
      expect(card).toMatchObject({ sessionUpdate: "tool_call", toolCallId: "tc_p1" });
      expect(requests[0]?.method).toBe("session/request_permission");
      if (named) {
        expect(noteCanonical.mock.calls).toEqual([["tc_p1", "Bash"]]);
        expect(card).toMatchObject({ name: "Bash", _meta: { claudeCode: { toolName: "Bash" } } });
        expect(toolCall.name).toBe("Bash");
      } else {
        expect(noteCanonical).not.toHaveBeenCalled();
        expect("name" in card).toBe(false);
        expect("_meta" in card).toBe(false);
        expect("name" in toolCall).toBe(false);
      }
    },
  );

  it("auto-allowed permissions emit no card and leave naming to started", async () => {
    const { server, cx, updates, requests } = makeHarness({
      elicitationForm: false,
      reply: { outcome: { outcome: "selected", optionId: "allow_once" } },
    });
    const noteCanonical = vi.fn();
    server.sessionMap.set("acp_1", "zs_1");
    server.sessionAutoAllows.set("zs_1", new Set(["ToolSearch"]));
    const autoBackend = singleRequestBackend({
      id: 23,
      method: "interaction/requestPermission",
      params: {
        requestId: "req_auto",
        toolCallId: "tc_auto",
        toolName: "ToolSearch",
        input: { query: "grep" },
        options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow" }],
      },
    });
    const sendReply = vi.spyOn(autoBackend, "sendReply");
    await handleServerRequests(server, autoBackend, cx, "acp_1", undefined, noteCanonical);
    expect(sendReply).toHaveBeenCalledWith(23, expect.objectContaining({ decision: "allow" }));
    expect(updates).toEqual([]);
    expect(requests).toEqual([]);
    expect(noteCanonical).not.toHaveBeenCalled();
  });

  it("emits ExitPlanMode on prerequisite tool_call and request_permission.toolCall", async () => {
    const { server, cx, updates, requests } = makeHarness({
      elicitationForm: false,
      reply: { outcome: { outcome: "selected", optionId: "approve" } },
    });
    const backend = singleRequestBackend({
      id: 12,
      method: "interaction/requestUserInput",
      params: {
        requestId: "req_epm",
        toolCallId: "tc_epm",
        schema: { interaction: "plan_approval" },
        input: { plan: "# Steps" },
      },
    });
    const noteCanonical = vi.fn();
    await handleServerRequests(server, backend, cx, "acp_1", undefined, noteCanonical);
    expect(noteCanonical).not.toHaveBeenCalled();
    expect(updates[0]).toMatchObject({
      sessionUpdate: "tool_call",
      toolCallId: "tc_epm",
      name: "ExitPlanMode",
    });
    expect(requests[0]?.method).toBe("session/request_permission");
    expect((requests[0]?.params.toolCall as Record<string, unknown>).name).toBe("ExitPlanMode");
  });

  it("emits AskUserQuestion on prerequisite tool_call for both form and popup paths", async () => {
    const askParams = {
      requestId: "req_ask",
      sessionId: "zs_1",
      toolCallId: "tc_ask",
      questions: [{ question: "Pick?", options: [{ label: "Yes" }, { label: "No" }] }],
    };

    const form = makeHarness({
      elicitationForm: true,
      reply: { action: "accept", content: { q_0: "Yes" } },
    });
    await handleAskUserQuestion(form.server, form.cx, "acp_1", askParams);
    expect(form.updates[0]).toMatchObject({
      sessionUpdate: "tool_call",
      toolCallId: "tc_ask",
      name: "AskUserQuestion",
    });

    const popup = makeHarness({
      elicitationForm: false,
      reply: { outcome: { outcome: "selected", optionId: "Yes" } },
    });
    await handleAskUserQuestion(popup.server, popup.cx, "acp_1", askParams);
    expect(popup.updates[0]).toMatchObject({
      sessionUpdate: "tool_call",
      toolCallId: "tc_ask_0",
      name: "AskUserQuestion",
    });
    expect(popup.requests[0]?.method).toBe("session/request_permission");
    expect((popup.requests[0]?.params.toolCall as Record<string, unknown>).name).toBe(
      "AskUserQuestion",
    );
  });

  it("gives each multi-select popup card the id and name its permission request carries", async () => {
    const { server, cx, updates, requests } = makeHarness({
      elicitationForm: false,
      reply: { outcome: { outcome: "selected", optionId: "auth:yes" } },
    });
    await handleAskUserQuestion(server, cx, "acp_1", {
      requestId: "req_multi",
      sessionId: "zs_1",
      toolCallId: "tc_multi",
      questions: [
        { question: "Which?", multiSelect: true, options: [{ label: "auth" }, { label: "log" }] },
      ],
    });
    const cards = updates.filter((u) => u.sessionUpdate === "tool_call");
    expect(cards.map((u) => [u.toolCallId, u.name])).toEqual([
      ["tc_multi_0_0", "AskUserQuestion"],
      ["tc_multi_0_1", "AskUserQuestion"],
    ]);
    expect(
      requests.map((r) => {
        const toolCall = r.params.toolCall as Record<string, unknown>;
        return [toolCall.toolCallId, toolCall.name];
      }),
    ).toEqual(cards.map((u) => [u.toolCallId, u.name]));
  });

  const mcpInput = {
    requestId: "mcp-elicit-1",
    sessionId: "zs_1",
    toolCallId: "tc_mcp",
    toolName: "McpElicitation",
    schema: { interaction: "mcp_elicitation" },
    questions: [{ question: "Confirm?", options: [{ label: "Yes" }, { label: "No" }] }],
  };

  it.each([false, true])(
    "routes MCP input without referencing an unannounced card (elicitation form: %s)",
    async (elicitationForm) => {
      const { server, cx, updates, requests } = makeHarness({
        elicitationForm,
        reply: elicitationForm
          ? { action: "accept", content: { q_0: "Yes" } }
          : { outcome: { outcome: "selected", optionId: "Yes" } },
      });
      const backend = singleRequestBackend({
        id: 13,
        method: "interaction/requestUserInput",
        params: mcpInput,
      });
      await handleServerRequests(server, backend, cx, "acp_1");
      if (elicitationForm) {
        expect(updates).toEqual([]);
        expect(requests[0]).toMatchObject({
          method: "elicitation/create",
          params: { sessionId: "acp_1" },
        });
        expect(requests[0]?.params).not.toHaveProperty("toolCallId");
      } else {
        expect(updates[0]).toMatchObject({
          toolCallId: "tc_mcp_0",
          name: "McpElicitation",
          _meta: { claudeCode: { toolName: "AskUserQuestion" } },
        });
        expect(requests[0]).toMatchObject({
          method: "session/request_permission",
          params: { toolCall: { toolCallId: "tc_mcp_0", name: "McpElicitation" } },
        });
      }
    },
  );

  it("names an untraced MCP form card upstream-style but keeps the legacy question meta", async () => {
    const { server, cx, updates } = makeHarness({
      elicitationForm: true,
      reply: { action: "accept", content: { q_0: "Yes" } },
    });
    const untraced = { ...mcpInput, toolCallId: mcpInput.requestId };
    await handleAskUserQuestion(server, cx, "acp_1", untraced);
    expect(updates[0]).toMatchObject({
      sessionUpdate: "tool_call",
      toolCallId: "mcp-elicit-1",
      name: "McpElicitation",
      _meta: { claudeCode: { toolName: "AskUserQuestion" } },
    });
  });

  it.each([false, true])(
    "marks the interrupted MCP card failed only if dispatched (dispatched: %s)",
    async (dispatched) => {
      const controller = new AbortController();
      const { server, cx, updates } = makeHarness({
        elicitationForm: true,
        reply: new Promise(() => {}),
        signal: controller.signal,
      });
      if (dispatched) server.noteDispatchedToolCall("tc_mcp", "tc_mcp");
      const response = handleAskUserQuestion(server, cx, "acp_1", mcpInput);
      controller.abort();
      await expect(response).resolves.toMatchObject({ action: "decline" });
      if (dispatched) {
        expect(updates).toMatchObject([
          { sessionUpdate: "tool_call_update", toolCallId: "tc_mcp", status: "failed" },
        ]);
      } else {
        expect(updates).toEqual([]);
      }
    },
  );
});

describe("form routing over ACP", () => {
  it.each(["v1", "v2", "none"] as const)(
    "sends the resume picker form only to a capable session holder (capable: %s)",
    async (capable) => {
      const server = new ZcodeAcpServer();
      const v1 = connect(faces(server));
      await v1.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: capable === "v1" ? { elicitation: { form: {} } } : {},
      });
      const v2 = await connectV2(server, capable === "v2" ? { elicitation: { form: {} } } : {});
      // A form-capable connection holding a different session must never be asked.
      const other = await connectV2(server, { elicitation: { form: {} } });
      server.registerSession("acp_1", "zs1");
      server.registerSession("acp_alias", "zs1");
      const [v1Handle, v2Handle, otherHandle] = server.clients.snapshot();
      server.clients.attach(v1Handle!, "acp_1");
      server.clients.attach(v2Handle!, "acp_alias");
      server.clients.attach(otherHandle!, "acp_other");
      const pick = (method: string) =>
        method === "elicitation/create"
          ? { action: "accept", content: { session: "past" } }
          : { outcome: { outcome: "selected", optionId: "past" } };
      v1.autoAnswer = pick;
      v2.autoAnswer = pick;
      other.autoAnswer = pick;

      expect(
        await askSessionPick(server, server.clients.broadcast(), "acp_1", [
          { sessionId: "past", label: "Past session" },
        ]),
      ).toBe("past");
      expect(other.asked.filter((a) => a.method === "elicitation/create")).toEqual([]);
      if (capable === "none") {
        expect([...v1.asked, ...v2.asked].map((a) => a.method)).toContain(
          "session/request_permission",
        );
        expect([...v1.asked, ...v2.asked].map((a) => a.method)).not.toContain("elicitation/create");
        return;
      }
      const [holder, bystander, sid] = capable === "v1" ? [v1, v2, "acp_1"] : [v2, v1, "acp_alias"];
      expect(holder.asked).toMatchObject([
        { method: "elicitation/create", params: { sessionId: sid } },
      ]);
      expect(bystander.asked).toEqual([]);
    },
  );

  // The private `$/zcode/ask_settled` hint used to be credited with this; it
  // is the official cancellation the SDK sends on abort that does it, for
  // every client alike.
  it("dismisses the losing client's open ask with the official $/cancel_request", async () => {
    const server = new ZcodeAcpServer();
    const init = { protocolVersion: 1, clientCapabilities: {} };
    const loser = connect(faces(server));
    const winner = connect(faces(server));
    await loser.request("initialize", init);
    await winner.request("initialize", init);
    server.registerSession("acp_1", "zs1");
    const [loserHandle, winnerHandle] = server.clients.snapshot();
    server.clients.attach(loserHandle!, "acp_1");
    server.clients.attach(winnerHandle!, "acp_1");
    // One client answers at once; the other's dialog stays open until the
    // bridge cancels its copy of the ask.
    winner.autoAnswer = () => ({ outcome: { outcome: "selected", optionId: "past" } });

    expect(
      await askSessionPick(server, server.clients.broadcast(), "acp_1", [
        { sessionId: "past", label: "Past session" },
      ]),
    ).toBe("past");

    const askOf = (client: ReturnType<typeof connect>) =>
      client.asked.find((a) => a.method === "session/request_permission")!;
    expect(askOf(loser)).toBeDefined();
    expect(askOf(winner)).toBeDefined();
    await vi.waitFor(() => expect(loser.notifications("$/cancel_request")).toHaveLength(1));
    expect(loser.notifications("$/cancel_request")[0]!.params).toEqual({
      requestId: askOf(loser).id,
    });
    expect(winner.notifications("$/cancel_request")).toEqual([]);
  });
});
