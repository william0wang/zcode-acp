/**
 * V1-shaped client messages → V2 wire (ADR-0039 §4.4).
 *
 * The bridge's handlers, turn loops and replay speak the V1 update vocabulary
 * — they were written for the V1 face and stay untouched. A V2 connection's
 * ClientHandle routes every outgoing message through here: `session/update`
 * updates are mapped kind by kind, turn-state notifications are dropped (V2
 * reads `state_update` snapshots from the state store instead), and the
 * private `$/zcode/*` notifications keep their payload under the `_zcode/*`
 * name (`$/` is reserved by the protocol in V2).
 */

import { Buffer } from "node:buffer";

/** One `session/update.update` object, V1- or V2-shaped. */
export type WireUpdate = Record<string, unknown> & { sessionUpdate: string };

/** Progress detail of an attach that is still loading (private: no standard field). */
export interface LoadingDetail {
  stage: string;
  [detail: string]: unknown;
}

/**
 * The snapshot every V2 attach opens with (ADR-0039 B4): a client tells the
 * idle snapshot that CLOSES an attach from a turn's end by what came first.
 * Loading a session is foreground work, so the standard state is `running`
 * and the detail rides `_meta.zcode.loading`.
 */
export function loadingStateUpdate(loading: LoadingDetail): WireUpdate {
  return { sessionUpdate: "state_update", state: "running", _meta: { zcode: { loading } } };
}

/** Did this client declare that it applies `session_rewound`? */
export function readsSessionRewind(capabilities: unknown): boolean {
  const rewind = (capabilities as { session?: { rewind?: unknown } } | null)?.session?.rewind;
  return typeof rewind === "object" && rewind !== null;
}

/**
 * The cursor an update names when it is a rewind cursor or a
 * `session_rewound`; null for every other update.
 */
export function rewindCursorOf(update: WireUpdate): string | null {
  if (update.sessionUpdate === "session_rewound") return String(update.cursorId);
  if (update.sessionUpdate !== "cursor_update") return null;
  const rewind = (update.capabilities as { rewind?: unknown } | null | undefined)?.rewind;
  return typeof rewind === "object" && rewind !== null ? String(update.cursorId) : null;
}

/** V2 method name for a private bridge notification (both V1 spellings), null to drop. */
export function v2PrivateMethod(method: string): string | null {
  if (
    isTurnStateMethod(method) ||
    method === "$/zcode/ask_settled" ||
    method === "_zcode/ask_settled"
  ) {
    return null; // V2 losers get the SDK's own $/cancel_request
  }
  const match = /^\$\/zcode\/(.+)$/.exec(method) ?? /^_zcode\/(.+)$/.exec(method);
  return match ? `_zcode/${match[1]}` : method;
}

/** Turn-state notifications carry nothing a V2 client reads. */
export function isTurnStateMethod(method: string): boolean {
  return method === "$/zcode/turnState" || method === "_zcode/turnState";
}

/** A diff block as the translators build it: a hunk's old and new line sets. */
interface DiffBlock {
  path: string;
  oldText?: string | null;
  newText: string;
  /** 1-based first line of the hunk on each side; 0 on the old side of a new file. */
  oldStart?: number;
  newStart?: number;
}

/**
 * One file's change as the `git_patch` the V2 `Diff` names: a `diff --git`
 * section whose `---` / `+++` paths are absolute with no `a/` `b/` prefix and
 * `/dev/null` marks a new file. One hunk: the block's old lines against its
 * new ones at the line the backend reported — a hunk's line sets carry their
 * context lines too, so the header is the hunk's own.
 */
export function gitPatch(
  path: string,
  oldText: string | null | undefined,
  newText: string,
  oldStart = 1,
  newStart = 1,
): string {
  // A trailing newline ends the last line; it does not open another.
  const split = (s: string): string[] => (s === "" ? [] : s.replace(/\n$/, "").split("\n"));
  const oldLines = oldText ? split(oldText) : [];
  const newLines = split(newText);
  const added = oldStart === 0;
  const out = [`diff --git ${path} ${path}`, `--- ${added ? "/dev/null" : path}`, `+++ ${path}`];
  out.push(`@@ -${oldStart},${oldLines.length} +${newStart},${newLines.length} @@`);
  for (const l of oldLines) out.push(`-${l}`);
  for (const l of newLines) out.push(`+${l}`);
  return `${out.join("\n")}\n`;
}

/** A whole-file replacement at line 1 — a block that names no hunk position. */
export function wholeFilePatch(path: string, oldText: string | undefined, newText: string): string {
  return gitPatch(path, oldText, newText);
}

/** V1 tool-call content → V2 ToolCallContent (diffs become `changes` + `patch`). */
export function projectToolCallContent(block: unknown): unknown {
  if (!block || typeof block !== "object") return block;
  const b = block as DiffBlock & { type?: string };
  if (b.type !== "diff") return block;
  const path = b.path;
  const oldText = b.oldText;
  const newText = b.newText ?? "";
  const oldStart = b.oldStart ?? 1;
  const newStart = b.newStart ?? 1;
  // A hunk with no old side at line 0 is a new file; anywhere else an
  // insertion into one that exists.
  const added = oldText === undefined || oldStart === 0;
  return {
    type: "diff",
    changes: [{ operation: added ? "add" : "modify", path }],
    patch: { format: "git_patch", text: gitPatch(path, oldText, newText, oldStart, newStart) },
  };
}

/** What a connection was told a terminal by: its session and the terminal id. */
export function terminalKey(sessionId: unknown, terminalId: string): string {
  return `${typeof sessionId === "string" ? sessionId : ""}\u0000${terminalId}`;
}

/** The standard frames a legacy terminal carrier names, for one terminal. */
export interface LegacyTerminalFrames {
  terminalId: string;
  /** The terminal's first sighting: the upsert that creates it. */
  announce: WireUpdate;
  /** The output bytes, base64 as the V2 `terminal_output_chunk` carries them. */
  chunk: WireUpdate | null;
  /** The exit, as the terminal's `exitStatus`. */
  exit: WireUpdate | null;
}

/**
 * The standard terminal frames a V1-shaped tool-call update implies. Zed's
 * `_meta.terminal_output` / `_meta.terminal_exit` ride a `tool_call_update`;
 * V2 reports the same terminal as a `terminal_update` upsert and its bytes as
 * `terminal_output_chunk`s. Which frames a connection still needs is the
 * caller's: a terminal the background list announced is that list's.
 */
export function legacyTerminalFrames(update: WireUpdate): LegacyTerminalFrames | null {
  const meta = (update._meta ?? {}) as Record<string, unknown>;
  const output = meta.terminal_output as { terminal_id?: unknown; data?: unknown } | undefined;
  const exit = meta.terminal_exit as
    { terminal_id?: unknown; exit_code?: unknown; signal?: unknown } | undefined;
  const terminalId = output?.terminal_id ?? exit?.terminal_id;
  if (typeof terminalId !== "string") return null;
  return {
    terminalId,
    announce: { sessionUpdate: "terminal_update", terminalId },
    chunk:
      output && typeof output.data === "string"
        ? {
            sessionUpdate: "terminal_output_chunk",
            terminalId,
            data: Buffer.from(output.data, "utf8").toString("base64"),
          }
        : null,
    exit: exit
      ? {
          sessionUpdate: "terminal_update",
          terminalId,
          exitStatus: {
            ...(typeof exit.exit_code === "number" ? { exitCode: exit.exit_code } : {}),
            ...(typeof exit.signal === "string" && exit.signal ? { signal: exit.signal } : {}),
          },
          capabilities: null,
        }
      : null,
  };
}

/** Config option category by the bridge's option id (V2 `category`). */
function categoryFor(id: string): string | undefined {
  switch (id) {
    case "mode":
      return "mode";
    case "model":
      return "model";
    case "thought":
      return "thought_level";
    default:
      return undefined;
  }
}

/** V1 `configOptions[]` entry → V2 (config and group IDs, plus `category`). */
export function projectConfigOption(option: unknown): unknown {
  if (!option || typeof option !== "object") return option;
  const o = option as Record<string, unknown>;
  const id = typeof o.configId === "string" ? o.configId : (o.id as string | undefined);
  if (!id) return option;
  const { id: _id, ...rest } = o;
  if (Array.isArray(rest.options)) {
    rest.options = rest.options.map((item: unknown) => {
      if (
        !item ||
        typeof item !== "object" ||
        !("group" in item && "options" in item) ||
        "groupId" in item
      ) {
        return item;
      }
      const { group, ...fields } = item;
      return { ...fields, groupId: group };
    });
  }
  return { ...rest, configId: id, category: (o.category as string) ?? categoryFor(id) };
}

/** V1 command entry → V2 (`type: "command"`; V2 skills carry a path). */
export function projectCommand(command: unknown): unknown {
  if (!command || typeof command !== "object") return command;
  const c = command as Record<string, unknown>;
  const result = { ...c, type: c.type === "skill" ? "skill" : "command" };
  const input = c.input;
  if (input && typeof input === "object" && !("type" in input) && "hint" in input) {
    return { ...result, input: { ...input, type: "text" } };
  }
  return result;
}

/**
 * Map one V1 `session/update` update to its V2 form. Updates that are already
 * V2-only kinds pass through unchanged; `current_mode_update` has no V2
 * counterpart (the mode rides `config_option_update`) and is dropped (null).
 */
export function projectUpdate(update: WireUpdate): WireUpdate | null {
  switch (update.sessionUpdate) {
    case "current_mode_update":
      return null;
    case "tool_call":
    case "tool_call_update": {
      const meta = (update._meta as Record<string, unknown> | undefined) ?? undefined;
      // A replayed compaction row (the replay collapses it into a tool card)
      // is a completed compaction on V2, with the summary as its content.
      const zcodeMeta = meta?.zcode as { collapsed?: boolean; kind?: string } | undefined;
      if (
        zcodeMeta?.collapsed &&
        (zcodeMeta.kind === "compact" || zcodeMeta.kind === "context-handoff")
      ) {
        const content = update.content as unknown[] | undefined;
        const text = content?.[0] as { type?: string; content?: unknown } | undefined;
        return {
          sessionUpdate: "compaction_update",
          compactionId: String(update.toolCallId ?? "compact"),
          status: "completed",
          summary: text?.type === "content" ? [text.content] : [],
          _meta: { zcode: { title: update.title ?? null, collapsed: zcodeMeta.kind } },
        };
      }
      const content = Array.isArray(update.content)
        ? update.content.map(projectToolCallContent)
        : undefined;
      const {
        terminal_output: _terminal_output,
        terminal_exit: _terminal_exit,
        terminal_info: _terminal_info,
        ...restMeta
      } = meta ?? {};
      const zcode = (restMeta.zcode as Record<string, unknown> | undefined) ?? {};
      return {
        ...update,
        sessionUpdate: "tool_call_update",
        ...(content ? { content } : {}),
        _meta: { ...restMeta, zcode },
      };
    }
    case "plan": {
      const entries = Array.isArray(update.entries) ? update.entries : [];
      if (entries.length === 0) return { sessionUpdate: "plan_removed", planId: "plan" };
      return {
        sessionUpdate: "plan_update",
        plan: { type: "items", planId: "plan", entries },
        ...(update._meta ? { _meta: update._meta } : {}),
      };
    }
    case "config_option_update": {
      const options = Array.isArray(update.configOptions)
        ? update.configOptions.map(projectConfigOption)
        : [];
      return { ...update, configOptions: options };
    }
    case "available_commands_update": {
      const commands = Array.isArray(update.availableCommands)
        ? update.availableCommands.map(projectCommand)
        : [];
      return { ...update, availableCommands: commands };
    }
    default:
      return update;
  }
}

/** Default `kind` for a permission option that carries none. */
function permissionKind(optionId: string): string {
  const id = optionId.toLowerCase();
  if (id.startsWith("allow")) return id.includes("always") ? "allow_always" : "allow_once";
  if (id.startsWith("reject")) return id.includes("always") ? "reject_always" : "reject_once";
  return "allow_once";
}

/**
 * Map an outgoing client REQUEST to its V2 form. `session/request_permission`
 * gains the required `title` and `subject`; the elicitation request the bridge
 * sends is already the V2 shape (`mode`, scope, `requestedSchema`).
 */
export function projectRequest(method: string, params: unknown): unknown {
  if (method !== "session/request_permission" || !params || typeof params !== "object") {
    return params;
  }
  const p = params as Record<string, unknown>;
  const toolCall = (p.toolCall as Record<string, unknown> | undefined) ?? undefined;
  const options = Array.isArray(p.options) ? p.options : [];
  return {
    ...p,
    title:
      typeof p.title === "string" && p.title
        ? p.title
        : (toolCall?.title as string) || "Permission required",
    ...(toolCall ? { subject: { type: "tool_call", toolCall } } : {}),
    options: options.map((o) => {
      const option = (o ?? {}) as Record<string, unknown>;
      return typeof option.kind === "string"
        ? option
        : { ...option, kind: permissionKind(String(option.optionId ?? "")) };
    }),
  };
}
