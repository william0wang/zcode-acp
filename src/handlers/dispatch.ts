/**
 * dispatchEvent — the single funnel that turns an InternalEvent into an ACP
 * `session/update` notification.
 *
 * Each event kind is serialised here so the translation layers stay focused
 * on producing the internal shape. The Bash terminal-output protocol (the
 * 2-notification split: terminal_output + terminal_exit) is fully implemented
 * below in dispatchTerminalUpdate.
 */

import { randomUUID } from "node:crypto";
import type * as acp from "@agentclientprotocol/sdk/unstable";

import { currentModelCached } from "../config/model-cache.js";
import {
  buildConfigOptions,
  effectiveModeFor,
  formatModelValue,
  isCurrentConfigSource,
  parseModelValue,
  publishConfigOptions,
  resolveSessionMode,
  usageWindowSize,
} from "../config/options.js";
import { showCompletionStatus } from "../config/settings.js";
import { faceOf } from "../remote/client-handle.js";
import {
  bashResultOutcome,
  extractExitCode,
  parseSubagentMetadata,
  TOOL_KIND_MAP,
  validToolName,
} from "../translators/tool-helpers.js";
import { messages } from "../i18n.js";
import type { InternalEvent } from "../translators/types.js";
import type { ZcodeAcpServer } from "../server.js";
import { clientConnectionRoot, warn } from "../utils.js";
import { sendSessionUpdate, sendSessionUpdatePerClient } from "./io.js";
import { noteUsageGauge } from "./token-usage.js";
import { emitV2 } from "../v2/state.js";

/** True once the EPERM hint fired for this process — throttled to one shot. */
let sandboxEpermHinted = false;

/**
 * Sandbox observability (#127): a syscall-level Seatbelt denial surfaces in
 * the child as a bare `Operation not permitted` — no ask path (that flow is
 * write-path only), no attribution, and tools misreport it as their own bug.
 * When the backend runs sandboxed, tag the first EPERM-class tool output so
 * diagnostics have a signal pointing at the sandbox instead.
 */
function hintSandboxEperm(server: ZcodeAcpServer, ev: InternalEvent): void {
  if (sandboxEpermHinted || !server.backendSandboxed || ev.kind !== "ToolCallUpdate") return;
  // Failed outputs only: successful tools routinely ECHO the phrase (cat-ing
  // this repo's own docs, grep hits) and would false-positive the hint.
  if (ev.status !== "failed") return;
  if (!`${ev.output ?? ""}`.includes("Operation not permitted")) return;
  sandboxEpermHinted = true;
  warn(
    "  ⚠ tool output contained 'Operation not permitted' with the Seatbelt sandbox armed — " +
      "likely a sandbox denial, not a tool bug (docs/TROUBLESHOOTING.md; path grants go in " +
      "~/.config/zcode-acp/sandbox.json)",
  );
}

/** Test hook: re-arm the one-shot EPERM hint. */
export function resetSandboxEpermHintForTest(): void {
  sandboxEpermHinted = false;
}

/** Minimum gap between two partial-argument updates of one tool call. */
const TOOL_INPUT_THROTTLE_MS = 50;
const toolInputLastSent = new Map<string, number>();

/**
 * Streaming tool arguments for V2 clients only (`_meta.zcode.partialInput`):
 * the V1 card is created once the parsed input exists, and V1 clients never
 * saw these updates (ADR-0039 B10).
 */
async function dispatchToolInputDelta(
  server: ZcodeAcpServer,
  acpSid: string,
  ev: Extract<InternalEvent, { kind: "ToolInputDelta" }>,
): Promise<void> {
  if (!server.v2?.held(server, acpSid)) return;
  const now = Date.now();
  if (!ev.done && now - (toolInputLastSent.get(ev.callId) ?? 0) < TOOL_INPUT_THROTTLE_MS) return;
  toolInputLastSent.set(ev.callId, now);
  if (ev.done) toolInputLastSent.delete(ev.callId);
  await emitV2(server, acpSid, {
    sessionUpdate: "tool_call_update",
    toolCallId: ev.callId,
    status: "pending",
    _meta: { zcode: { partialInput: ev.done ? null : ev.text } },
  });
}

/** Dispatch one internal event to the ACP client as a session/update. */
export async function dispatchEvent(
  server: ZcodeAcpServer,
  cx: acp.AgentContext,
  acpSid: string,
  ev: InternalEvent,
  chunkMsgId: string,
): Promise<void> {
  hintSandboxEperm(server, ev);
  if (ev.kind === "ConfigChanged") return dispatchConfigChanged(server, cx, acpSid, ev);
  // One conversation can be attached under several ACP ids (see
  // server.sessionAliases): emit once per alias with that alias as the
  // payload sessionId, or every client but the prompter starves silently.
  const targets = server.sessionAliases(acpSid);
  for (const sid of targets) {
    switch (ev.kind) {
      case "ToolCallNew":
        await dispatchToolCallNew(server, cx, sid, ev);
        break;
      case "ToolCallUpdate":
        await dispatchToolCallUpdate(server, cx, sid, ev);
        break;
      case "ToolCallName":
        await sendSessionUpdate(cx, sid, {
          sessionUpdate: "tool_call_update",
          toolCallId: ev.callId,
          name: ev.name,
        });
        break;
      case "UsageDelta":
        await dispatchUsageDelta(server, cx, sid, ev);
        break;
      case "TurnInfo":
        await dispatchTurnInfo(server, cx, sid, ev, chunkMsgId);
        break;
      case "TextDelta":
        await sendSessionUpdate(cx, sid, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: ev.text },
          messageId: ev.messageId ?? chunkMsgId,
        });
        break;
      case "ReasoningDelta":
        await sendSessionUpdate(cx, sid, {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: ev.text },
          messageId: `thought_${ev.messageId ?? chunkMsgId}`,
        });
        break;
      case "PlanUpdate":
        await sendSessionUpdatePerClient(server, cx, sid, (client) => {
          if (server.clients.advertisesPlan(client)) {
            if (ev.entries.length === 0) {
              return { sessionUpdate: "plan_removed", planId: "plan" } as acp.SessionUpdate;
            }
            return {
              sessionUpdate: "plan_update",
              plan: { type: "items", planId: "plan", entries: ev.entries },
            } as acp.SessionUpdate;
          }
          return {
            sessionUpdate: "plan",
            entries: ev.entries,
          };
        });
        break;
      case "FilesChanged":
        await dispatchFilesChanged(cx, sid, ev);
        break;
      case "ToolInputDelta":
        await dispatchToolInputDelta(server, sid, ev);
        break;
    }
  }
}

/**
 * Session settings changed (model/mode/thoughtLevel switch, or a
 * SessionModeChanged transition). Push the rebuilt configOptions (+ the mode
 * indicator for a confirmed mode) so the editor UI follows immediately — even
 * mid-turn, without waiting for turn completion.
 *
 * The event values are the runtime's OWN confirmation: a patch only carries
 * the fields that actually changed, so they are overlaid onto the built
 * options (building from the null defaults instead would reset every
 * untouched field — most visibly the model dropdown jumping back to the
 * default model mid-conversation). A mode-bearing event confirms the base
 * mode; a SessionModeChanged event (mode + planEnabled) confirms the Plan
 * switch too. The mode item and current_mode_update publish whenever the base
 * mode is confirmable — an unknown Plan switch (the normal state after a cold
 * resume: no v3 read carries the Plan flag) advertises the base as-is, and a
 * later SessionModeChanged event folds Plan in.
 * Best-effort: failures are logged and swallowed, never thrown into the loop.
 */
async function dispatchConfigChanged(
  server: ZcodeAcpServer,
  cx: acp.AgentContext,
  acpSid: string,
  ev: Extract<InternalEvent, { kind: "ConfigChanged" }>,
): Promise<void> {
  try {
    const generation = server.backendGeneration;
    const zcodeSid = server.resolveSid(acpSid) ?? null;
    let resolution;
    if (ev.mode !== undefined) {
      if (zcodeSid === null) {
        resolution = { effective: effectiveModeFor(ev.mode, ev.planEnabled) };
      } else {
        server.noteModeConfirmation(zcodeSid);
        resolution = await resolveSessionMode(server, zcodeSid, {
          snapshot: {
            settings: { mode: { current: ev.mode, planEnabled: ev.planEnabled } },
            ...server.modeVersionOf(zcodeSid),
          },
        });
      }
    }
    const options = await buildConfigOptions(server, zcodeSid, clientConnectionRoot(cx), {
      resolution,
    });
    if (!isCurrentConfigSource(server, acpSid, zcodeSid ?? undefined, generation)) return;
    const mode = options.find((o) => o.id === "mode")?.currentValue;
    if (ev.mode !== undefined && mode === undefined && !ev.model && ev.thought === undefined)
      return;

    const model = options.find((o) => o.id === "model");
    if (model && ev.model)
      model.currentValue = formatModelValue(ev.model.providerId, ev.model.modelId);
    const thought = options.find((o) => o.id === "thought");
    if (thought && ev.thought !== undefined) thought.currentValue = ev.thought;

    await publishConfigOptions(
      server,
      cx,
      acpSid,
      options,
      ev.mode !== undefined && typeof mode === "string" ? mode : undefined,
    );
  } catch (e) {
    warn(`dispatch: ConfigChanged failed (${e instanceof Error ? e.message : String(e)})`);
  }
}

function dispatchToolCallNew(
  server: ZcodeAcpServer,
  cx: acp.AgentContext,
  acpSid: string,
  ev: Extract<InternalEvent, { kind: "ToolCallNew" }>,
): Promise<void> {
  const toolName = validToolName(ev.tool);
  const termSupported =
    server.supportsTerminalOutput() && (toolName === "Bash" || toolName === "bash");
  const meta: Record<string, unknown> = {};
  if (toolName) meta["claudeCode"] = { toolName };
  if (termSupported) meta["terminal_info"] = { terminal_id: ev.callId };
  // Mark sub-agent dispatch cards so editors can badge them from creation.
  if (toolName === "Agent" || toolName === "Task") meta["subagent"] = true;
  // Workflow-run visibility feed: the background-task listener suppresses a
  // workflow run's [background] card only when the CreateWorkflow card for
  // this callId actually reached clients.
  server.noteDispatchedToolCall(ev.callId, ev.callId);

  const update: acp.SessionUpdate = {
    sessionUpdate: "tool_call",
    toolCallId: ev.callId,
    ...(toolName ? { name: toolName } : {}),
    title: ev.title,
    kind: ((toolName ? TOOL_KIND_MAP[toolName] : undefined) ?? "other") as acp.ToolKind,
    status: ev.status,
    rawInput: ev.input,
    ...(Object.keys(meta).length > 0 ? { _meta: meta } : {}),
  };
  if (termSupported) {
    update.content = [{ type: "terminal", terminalId: ev.callId }];
  } else if (ev.diffContent && ev.diffContent.length > 0) {
    update.content = ev.diffContent;
  } else if (ev.content && ev.content.length > 0) {
    update.content = ev.content;
  }
  if (ev.locations && ev.locations.length > 0) update.locations = ev.locations;
  return sendSessionUpdate(cx, acpSid, update);
}

function dispatchToolCallUpdate(
  server: ZcodeAcpServer,
  cx: acp.AgentContext,
  acpSid: string,
  ev: Extract<InternalEvent, { kind: "ToolCallUpdate" }>,
): Promise<void> {
  const toolName = validToolName(ev.tool) ?? "";
  const isBash = toolName === "Bash" || toolName === "bash";
  if (isBash && ev.status === "completed" && bashResultOutcome(ev.rawResult).failed) {
    ev = { ...ev, status: "failed" };
  }
  const termSupported = server.supportsTerminalOutput() && isBash;

  if (termSupported) {
    // Background Bash: the `result` event carries the launch acknowledgement
    // ("Command running in background with ID: exec_…"), NOT the final output.
    // Closing the card now (terminal_exit + status:completed) would make it
    // indistinguishable from a normal Bash call and steal the lifecycle from
    // the BackgroundTaskListener, which owns the real completion via
    // out-of-band `session.updated` events. So stream any launch text via
    // terminal_output and leave the card in_progress.
    if (ev.background) {
      return dispatchTerminalUpdate(server, cx, acpSid, ev, toolName, {
        skipExit: true,
      });
    }
    return dispatchTerminalUpdate(server, cx, acpSid, ev, toolName);
  }

  const update: acp.SessionUpdate = {
    sessionUpdate: "tool_call_update",
    toolCallId: ev.callId,
    status: ev.status,
  };
  const meta: Record<string, unknown> = {};
  if (toolName) meta["claudeCode"] = { toolName };
  // Sub-agent (Agent/Task tool) result: surface structured metadata so editors
  // can badge the card (agentId, background flag, token/tool/time usage). The
  // raw result text is left in `content` for the user-facing view.
  if (
    (toolName === "Agent" || toolName === "Task") &&
    (ev.status === "completed" || ev.status === "failed")
  ) {
    const sub = parseSubagentMetadata(ev.rawResult);
    if (sub) meta["subagent"] = sub;
  }
  if (ev.output !== undefined) update.rawOutput = ev.output;
  if (ev.diffContent && ev.diffContent.length > 0) {
    update.content = ev.diffContent;
  } else if (ev.content && ev.content.length > 0) {
    update.content = ev.content;
  }
  if (Object.keys(meta).length > 0) update._meta = meta;
  if (ev.locations && ev.locations.length > 0) update.locations = ev.locations;
  return sendSessionUpdate(cx, acpSid, update);
}

/**
 * Bash terminal update — the 2-notification split (matches acp-agent.ts:5061-5094
 * and the Python bridge's _dispatch_event). Zed correlates by terminal_id, so
 * the two notifications MUST be separate:
 *   ① terminal_output — pure data, no status/content. Streams live output.
 *   ② terminal_exit — terminal state only: status + content[type:terminal] +
 *      _meta.terminal_exit (with exitCode). Sent ONLY on completed/failed.
 *
 * Merging them into one notification causes Zed to clear the content once the
 * turn completes (the original bug); splitting keeps the output visible.
 *
 * OUTPUT DEDUP (two distinct hazards, both fixed here):
 *  - Progress replay: zcode's `stdoutTail` is a CUMULATIVE snapshot of the tail,
 *    but terminal_output.data is APPEND semantics. Without diffing, each progress
 *    event replays the whole tail → N× duplication. We track the last-sent
 *    snapshot per callId and emit only the suffix beyond it.
 *  - Result replay: zcode's result payload re-sends the COMPLETE output. Once
 *    progress has streamed it, emitting it again would duplicate every line.
 *    So on completed/failed we SKIP terminal_output IF any progress already
 *    streamed data for this callId; for short commands (scheduled → result, no
 *    progress) nothing was sent yet, so we emit the full output once.
 */
async function dispatchTerminalUpdate(
  server: ZcodeAcpServer,
  cx: acp.AgentContext,
  acpSid: string,
  ev: Extract<InternalEvent, { kind: "ToolCallUpdate" }>,
  toolName: string,
  opts: { skipExit?: boolean } = {},
): Promise<void> {
  // Extract the textual output from whichever payload field carries it.
  let termData: unknown = ev.rawOutput ?? ev.rawResult;
  if (termData && typeof termData === "object" && !Array.isArray(termData)) {
    termData = (termData as Record<string, unknown>)["content"] ?? "";
  }
  const full = termData ? String(termData) : "";
  const lastSent = server.terminalSentData.get(ev.callId) ?? "";

  // ① terminal_output (pure data, append semantics).
  //    - progress (in_progress): zcode's stdoutTail is a CUMULATIVE snapshot of
  //      the tail, but terminal_output.data is APPEND semantics, so we diff and
  //      emit only the suffix beyond the last-sent snapshot.
  //    - result (completed/failed): the full output was already streamed during
  //      progress, and zcode's result re-sends the complete tail → skip, UNLESS
  //      no progress ever fired (short command: scheduled → result). In that
  //      case nothing was streamed yet, so emit the full output once.
  const isResult = ev.status === "completed" || ev.status === "failed";
  const alreadyStreamed = server.terminalSentData.has(ev.callId);
  if (full && !(isResult && alreadyStreamed)) {
    const delta = lastSent && full.startsWith(lastSent) ? full.slice(lastSent.length) : full;
    if (delta) {
      server.terminalSentData.set(ev.callId, full);
      await sendSessionUpdate(cx, acpSid, {
        sessionUpdate: "tool_call_update",
        toolCallId: ev.callId,
        _meta: { terminal_output: { terminal_id: ev.callId, data: delta } },
      });
    }
  }

  // Background Bash launch: leave the card in_progress — BackgroundTaskListener
  // owns the final status + terminal_exit via out-of-band session.updated. We
  // MUST still seed terminalSentData with an empty entry (even when no launch
  // text was streamed) so the listener can recognise this callId as a tracked
  // launch card and route its updates back to the same card.
  if (opts.skipExit) {
    if (!server.terminalSentData.has(ev.callId)) {
      server.terminalSentData.set(ev.callId, "");
    }
    return;
  }

  // ② terminal_exit (terminal state) — only on completed/failed.
  //    Deliberately omits rawOutput: the output was already streamed via
  //    terminal_output.data above, and Zed renders BOTH the terminal buffer and
  //    the rawOutput fallback — including rawOutput here duplicates every line.
  if (isResult) {
    const exitCode = extractExitCode(ev.rawResult, ev.status === "failed");
    const exitUpdate: acp.SessionUpdate = {
      sessionUpdate: "tool_call_update",
      toolCallId: ev.callId,
      status: ev.status,
      content: [{ type: "terminal", terminalId: ev.callId }],
      _meta: {
        claudeCode: { toolName },
        terminal_exit: { terminal_id: ev.callId, exit_code: exitCode, signal: null },
      },
    };
    await sendSessionUpdate(cx, acpSid, exitUpdate);
    // Terminal session ended — clear the snapshot so a future tool reusing this
    // callId (shouldn't happen, but defensively) starts fresh.
    server.terminalSentData.delete(ev.callId);
  }
}

/**
 * Turn-end status line from `turn.completed` (resultType + cacheStats):
 * success renders the prompt-cache stats (or a bare "completed" when the
 * backend sent no cacheStats); any non-success resultType is surfaced
 * verbatim as a warning-flavored line. Distinct messageId (chunkMsgId
 * prefix) so editors keep it a separate message from the reply text.
 *
 * The success line ships only on an explicit config/env opt-in. Editor clients
 * that render only the last assistant message of a turn — or fold everything
 * but it — would bury the real reply behind this line (observed in T3 Code,
 * pingdotgg/t3code#18080), so the default is off.
 */
async function dispatchTurnInfo(
  server: ZcodeAcpServer,
  cx: acp.AgentContext,
  acpSid: string,
  ev: Extract<InternalEvent, { kind: "TurnInfo" }>,
  chunkMsgId: string,
): Promise<void> {
  const statusLineOn = showCompletionStatus() ?? false;
  if (ev.resultType === "success" && !statusLineOn) return;
  const m = messages();
  let line: string;
  if (ev.resultType === "success") {
    line = ev.cacheStats
      ? m.turnCompletedCache(
          ev.cacheStats.cachedMessages,
          ev.cacheStats.totalMessages,
          ev.cacheStats.cacheReadTokens !== undefined
            ? formatTokenCount(ev.cacheStats.cacheReadTokens)
            : undefined,
        )
      : m.turnCompleted;
  } else {
    line = m.turnStoppedEarly(ev.resultType);
  }
  const chunk: acp.SessionUpdate = {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: line },
    messageId: `turninfo_${chunkMsgId}`,
  };
  // The line goes as a notice (live only, never part of the reply or the
  // history) to V2 connections — V2 needs no capability for it — and to V1
  // connections that advertised `session.notices`.
  const notice: acp.SessionUpdate = {
    sessionUpdate: "notice",
    severity: ev.resultType === "success" ? "info" : "warning",
    title: line,
  };
  await sendSessionUpdatePerClient(server, cx, acpSid, (client) =>
    faceOf(client) === "v2" || server.clients.advertisesSession(client, "notices") ? notice : chunk,
  );
}

/** Compact token-count rendering for status lines: 12300 → "12.3k", 999 → "999". */
function formatTokenCount(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : `${n}`;
}

async function dispatchUsageDelta(
  server: ZcodeAcpServer,
  cx: acp.AgentContext,
  acpSid: string,
  ev: Extract<InternalEvent, { kind: "UsageDelta" }>,
): Promise<void> {
  // `size` precedence: the context-window ladder (`usageWindowSize`) FIRST —
  // config.json `limit.context`, the personal rule, then the registry's own
  // rule walk — and the backend event's contextWindow only for a model no
  // local source knows. The CLI's projection seeds contextWindow with a
  // hardcoded 200K default, so the event value can be a placeholder; the
  // ladder is also what the boot/switch-time emissions use, and one ladder
  // everywhere keeps the gauge from flip-flopping between the two.
  // Resolve to the real backend session id — `acpSid` may be a lazy
  // session/new placeholder that the backend rejects with "Session is not
  // active", wasting a 5s request timeout on every usage_update.
  const zcodeSid = server.resolveSid(acpSid) ?? acpSid;
  const { providerId, modelId } = parseModelValue(await currentModelCached(server, zcodeSid));
  const size = usageWindowSize(providerId, modelId, ev.size);
  // The cumulative usage update repeats the gauge where V1 still requires it.
  noteUsageGauge(server, zcodeSid, ev.used, size);
  await sendSessionUpdate(cx, acpSid, {
    sessionUpdate: "usage_update",
    used: ev.used,
    size,
  });
}

function dispatchFilesChanged(
  cx: acp.AgentContext,
  acpSid: string,
  ev: Extract<InternalEvent, { kind: "FilesChanged" }>,
): Promise<void> {
  const files = ev.files;
  const preview = files.slice(0, 3).join(", ");
  const ellipsis = files.length > 3 ? "..." : "";
  const m = messages();
  return sendSessionUpdate(cx, acpSid, {
    sessionUpdate: "tool_call",
    toolCallId: `files_${randomUUID().slice(0, 8)}`,
    title: m.changedFilesTitle(files.length, preview) + ellipsis,
    kind: "edit",
    status: "completed",
    content: [{ type: "content", content: { type: "text", text: m.affectedFilesList(files) } }],
  });
}
