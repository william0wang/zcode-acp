/**
 * The ACP V2 face (ADR-0039): one app per protocol version over the same
 * session engine, routed per connection by the SDK's protocol router.
 *
 * Handlers are written against the V1-shaped client context (`notify` /
 * `request` + `connectionContext`). On this face that context is the
 * connection's ClientHandle, whose notify / request project to the V2 wire —
 * so a handler registered here receives `asClientContext(handle)`.
 *
 * Only what a product client calls is registered; an unregistered method
 * answers -32601 by the SDK (session/status, session/options, session/delete
 * and auth/* stay off the face).
 */

import type * as acp from "@agentclientprotocol/sdk/unstable";
import * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { z } from "zod";
import { loadEarlier } from "../handlers/replay.js";
import { rewindSessionV2 } from "../handlers/rewind.js";

import type { ClientHandle } from "../remote/client-handle.js";
import type { ZcodeAcpServer } from "../server.js";
import { AGENT_INFO } from "../utils.js";
import { initializeV2 } from "./initialize.js";
import { setSessionTitleV2 } from "./ops.js";
import { quotaStatusV2 } from "./quota.js";
import { resumeSessionV2 } from "./resume.js";
import { cancelV2Background } from "./background.js";
import { archiveSessionV2, forkV2, listSessionsV2 } from "./ops.js";
import {
  fileChangesV2,
  inputPredictionV2,
  privateMethods,
  rewindApplyV2,
  rewindPreviewV2,
  sideChatCreateV2,
} from "./tools.js";
import { cancelV2, closeSessionV2, newSessionV2, promptV2, setConfigOptionV2 } from "./session.js";

/** The slash-command list type built by the entry point (static + plugins + skills). */
export type CommandList = Array<{ name: string; description: string; input?: { hint: string } }>;

/** The connection's handle in the shape the shared handlers take. */
export function asClientContext(handle: ClientHandle): acp.AgentContext {
  return handle as unknown as acp.AgentContext;
}

async function advertiseSessionCommands(
  handle: ClientHandle,
  sessionId: string,
  availableCommands: v2.NewSessionResponse["availableCommands"],
): Promise<void> {
  // Some V2 clients still populate their command menu from notifications.
  // Send the same snapshot before the reply, without a deferred resend.
  await handle
    .notify("session/update", {
      sessionId,
      update: { sessionUpdate: "available_commands_update", availableCommands },
    })
    .catch(() => undefined);
}

/**
 * Build the V2 method surface. The V2-only pieces live under src/v2/; methods
 * the two faces share (new, prompt, cancel, …) call the same handlers the V1
 * app registers, behind a V2-shaped answer.
 */
export function buildV2App(server: ZcodeAcpServer, allCommands: CommandList): v2.AgentApp {
  // The router calls onConnect before a request handler, the WS AcpServer
  // after it — ensureV2 is idempotent either way.
  const handleFor = (ctx: { client: v2.AgentContext }): ClientHandle =>
    server.clients.ensureV2(ctx.client);
  const base = v2
    .agent({ name: AGENT_INFO.name })
    .onRequest("initialize", (ctx) => initializeV2(server, ctx.params, handleFor(ctx)))
    .onRequest("session/new", async (ctx) => {
      const handle = handleFor(ctx);
      const result = await newSessionV2(server, ctx.params, handle, allCommands);
      await advertiseSessionCommands(handle, result.sessionId, result.availableCommands);
      return result;
    })
    .onRequest("session/resume", async (ctx) => {
      const handle = handleFor(ctx);
      const result = await resumeSessionV2(server, ctx.params, handle, allCommands);
      await advertiseSessionCommands(handle, ctx.params.sessionId, result.availableCommands);
      return result;
    })
    .onRequest("session/set_config_option", (ctx) => setConfigOptionV2(server, ctx.params))
    .onRequest("session/prompt", (ctx) => promptV2(server, ctx.params, handleFor(ctx)))
    .onRequest("session/close", (ctx) => closeSessionV2(server, ctx.params, handleFor(ctx)))
    .onRequest("session/list", (ctx) => listSessionsV2(server, ctx.params))
    .onRequest("session/archive", (ctx) =>
      archiveSessionV2(server, ctx.params, handleFor(ctx), true),
    )
    .onRequest("session/unarchive", (ctx) =>
      archiveSessionV2(server, ctx.params, handleFor(ctx), false),
    )
    .onRequest("session/fork", async (ctx) => {
      const handle = handleFor(ctx);
      const result = await forkV2(server, ctx.params, handle, allCommands);
      await advertiseSessionCommands(handle, result.sessionId, result.availableCommands);
      return result;
    })
    .onRequest("session/rewind", (ctx) => rewindSessionV2(server, ctx.params))
    .onRequest("session/set_title", (ctx) => setSessionTitleV2(server, ctx.params))
    // Account-level: names no session, so it is callable after initialize alone.
    .onRequest("quota/status", () => quotaStatusV2())
    .onNotification("session/cancel", (ctx) => cancelV2(server, ctx.params, handleFor(ctx)))
    .onRequest("terminal/cancel", (ctx) =>
      cancelV2Background(server, { terminalId: ctx.params.terminalId }, ctx.params.sessionId),
    )
    .onRequest("tool_call/cancel", (ctx) =>
      cancelV2Background(server, { toolCallId: ctx.params.toolCallId }, ctx.params.sessionId),
    );
  const extParams = z.object({ sessionId: z.string().min(1) }).passthrough();
  const app = base
    // Liveness, for the clients' wake probes: any answer proves the link.
    .onRequest("_zcode/ping", z.object({}).passthrough(), async () => ({}))
    // The private surface (ADR-0039 §4.5): what V2 has no carrier for.
    .onRequest(
      "_zcode/session/load_earlier",
      z
        .object({
          sessionId: z.string().min(1),
          before: z.string().min(1),
          limit: z.number().optional(),
        })
        .passthrough(),
      (ctx) => loadEarlier(server, ctx.params as never, asClientContext(handleFor(ctx))),
    )
    .onRequest("_zcode/input_prediction", extParams, (ctx) =>
      inputPredictionV2(server, ctx.params as Record<string, unknown>),
    )
    .onRequest("_zcode/rewind/file_changes", extParams, (ctx) => fileChangesV2(server, ctx.params))
    .onRequest("_zcode/rewind/preview", extParams, (ctx) => rewindPreviewV2(server, ctx.params))
    .onRequest("_zcode/rewind/apply", extParams, (ctx) => rewindApplyV2(server, ctx.params))
    .onRequest("_zcode/side_chat/create", extParams, (ctx) =>
      sideChatCreateV2(server, ctx.params, handleFor(ctx), allCommands),
    ) as unknown as v2.AgentApp;
  for (const [method, entry] of Object.entries(privateMethods(server))) {
    app.onRequest(method as `_${string}`, entry.parser, (ctx) =>
      (entry.run as (p: Record<string, unknown>) => Promise<unknown>)(
        ctx.params as Record<string, unknown>,
      ),
    );
  }
  return app;
}
