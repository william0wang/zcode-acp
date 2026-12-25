/**
 * V2 face `initialize` (ADR-0039).
 *
 * The SDK protocol router already fixed this connection's face; what remains
 * is recording the client and declaring what the V2 face serves. Only what a
 * product client calls is declared — an optional method with no caller stays
 * off the face (session/status, session/options, session/delete, auth/* and
 * providers/*). `session/rewind` needs no key: its support is advertised on
 * the cursors themselves, to a client that declared `capabilities.session.rewind`.
 */

import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";

import { PENDING_BACKGROUND_WORK_METHOD } from "../handlers/pending-background-work.js";
import type { ClientHandle } from "../remote/client-handle.js";
import type { ZcodeAcpServer } from "../server.js";
import { AGENT_INFO, log } from "../utils.js";

/**
 * What the V2 face advertises. `session: {}` alone is the V2 baseline
 * (session/new, list, resume, close, prompt, cancel, update); every optional
 * key is added here with the step that implements it.
 */
export function v2AgentCapabilities(): v2.AgentCapabilities {
  return {
    session: {
      prompt: { image: {}, embeddedContext: {} },
      // Both transports the backend serves; entries reach it in its wire
      // shape (config/client-mcp-servers.ts).
      mcp: { stdio: {}, http: {} },
      // session/fork at a cursor the bridge announced, session/archive + unarchive.
      fork: {},
      archive: {},
      // session/set_title: the shared rename behind a V2 answer.
      title: {},
    },
    // quota/status: the combined quota as pools and meters (src/v2/quota.ts).
    quota: {},
    _meta: {
      zcode: {
        // Read-only session file access: the loopback /fs endpoint, hub-proxied.
        fs: true,
        // Pending-background-work signal (t3code idle-teardown contract,
        // 2026-11-30): the value IS the read-only query method's name
        // (`_zcode/pendingBackgroundWork`, registered in the V2 private
        // table, src/v2/tools.ts privateMethods). Mirrors the V1 face's
        // declaration (server.ts initialize) so a host can probe pending
        // background subagent work — and pin an otherwise-idle session
        // instead of tearing the bridge + backend tree down under it — on
        // whichever face it negotiated.
        pendingBackgroundWork: PENDING_BACKGROUND_WORK_METHOD,
      },
    },
  };
}

/**
 * Handle `initialize` on the V2 face: record the client's name and
 * capabilities on its handle, then answer. `server.clientName` stays V1-only —
 * a V2 connection never takes part in it.
 */
export function initializeV2(
  server: ZcodeAcpServer,
  params: v2.InitializeRequest,
  handle: ClientHandle,
): v2.InitializeResponse {
  handle.name = params.info.name;
  handle.capabilities = (params.capabilities ?? {}) as unknown as Record<string, unknown>;
  server.clients.nameConnection(handle, params.info.name);
  const elicitation = params.capabilities?.elicitation;
  log(
    `initialize: client protocolVersion=${params.protocolVersion}` +
      `, client=${params.info.name}` +
      `, version=${params.info.version}` +
      `, elicitation.form=${elicitation?.form == null ? "no" : "yes"}` +
      `, elicitation.url=${elicitation?.url == null ? "no" : "yes"}` +
      `, session.promptSuggestions=${params.capabilities?.session?.promptSuggestions == null ? "no" : "yes"}` +
      `, session.rewind=${params.capabilities?.session?.rewind == null ? "no" : "yes"}` +
      ` [v2 face]`,
  );
  return {
    protocolVersion: 2,
    info: { ...AGENT_INFO },
    capabilities: v2AgentCapabilities(),
  };
}
