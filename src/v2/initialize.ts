/**
 * V2 face `initialize` (ADR-0039).
 *
 * The SDK protocol router already fixed this connection's face; what remains
 * is recording the client and declaring what the V2 face serves. Only what a
 * product client calls is declared — an optional method with no caller stays
 * off the face (session/status, session/options, session/set_title,
 * session/delete, auth/* and providers/*).
 */

import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";

import { rewindBundleSupported } from "../config/deferred-probe-capability.js";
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
    },
    _meta: {
      zcode: {
        // Read-only session file access: the loopback /fs endpoint, hub-proxied.
        fs: true,
        ...(rewindBundleSupported() ? { rewind: true } : {}),
      },
    },
  };
}

/**
 * Handle `initialize` on the V2 face: record the client's name and
 * capabilities on its handle, then answer. `server.clientName` and the martty
 * gates stay V1-only — a V2 connection never takes part in them.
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
      ` [v2 face]`,
  );
  return {
    protocolVersion: 2,
    info: { ...AGENT_INFO },
    capabilities: v2AgentCapabilities(),
  };
}
