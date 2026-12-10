/** Backend layer barrel: ZCode subprocess client + listener + resolve + credentials. */

export {
  backendCapabilities,
  type BackendAdapter,
  type BackendCapabilities,
  type BackendKind,
  type EventListener,
  parseBackendKind,
  type ServerRequest,
} from "./adapter.js";
export { ZcodeBackend } from "./client.js";
export { JsonRpcChild, type JsonRpcChildOptions } from "./jsonrpc-child.js";
export { EventStreamListener, TurnMonitor, type NextId } from "./listener.js";
export {
  resolveZcodeCommand,
  backendRuntimeProblem,
  builtinProviderEnv,
  zcodeDataBaseDirEnv,
} from "./resolve.js";
export { loadZcodeCredentials, mergeEnvWithCreds, type ZcodeCredentials } from "./credentials.js";
export {
  SANDBOX_ENV,
  appendGlobalSandboxAllow,
  appendGlobalSandboxDeny,
  appendProjectSandboxAllow,
  appendProjectSandboxDeny,
  armSandboxArgv,
  buildSandboxProfile,
  ensureGlobalSandboxConfig,
  globalSandboxConfigDir,
  globalSandboxConfigPath,
  type GlobalSandboxConfig,
  projectSandboxConfigPath,
  projectSandboxIslandPaths,
  readGlobalSandboxConfig,
  readProjectSandboxConfig,
  resetSandboxDecisionForTest,
  sandboxActive,
  sandboxConfigPath,
  type SandboxArmInput,
} from "./sandbox.js";
export type {
  ZcodeRequest,
  ZcodeNotification,
  ZcodeResponse,
  ZcodeInbound,
  ZcodeSessionInfo,
  ZcodeCreateResult,
  ZcodeSessionListItem,
  ZcodeListResult,
  ZcodeLifecycleSnapshot,
  ZcodeEvent,
  ZcodeEventType,
  ZcodeSubscribeResult,
  ZcodeSnapshot,
  ZcodeProjection,
  ZcodeMessage,
  ZcodeMessagePart,
  ZcodeMessagesResult,
  ZcodeReadResult,
  ZcodeInteractionPermissionParams,
  ZcodeInteractionUserInputParams,
  ZcodeInteractionResponse,
} from "./types.js";
