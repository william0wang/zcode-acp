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

/** One `session/update.update` object, V1- or V2-shaped. */
export type WireUpdate = Record<string, unknown> & { sessionUpdate: string };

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

/**
 * Minimal unified diff for a whole-file replacement: one hunk that replaces
 * every old line with every new line. V2's `Diff` carries `changes` plus an
 * optional `patch`; the exact old/new text rides in `_meta.zcode.diff` for the
 * bridge's own renderers.
 */
export function wholeFilePatch(path: string, oldText: string | undefined, newText: string): string {
  const lines = (s: string): string[] => (s === "" ? [] : s.split("\n"));
  const oldLines = lines(oldText ?? "");
  const newLines = lines(newText);
  const rel = path.replace(/^\/(?![/])/, "");
  const out = [`--- a/${rel}`, `+++ b/${rel}`];
  out.push(`@@ -1,${oldLines.length} +1,${newLines.length} @@`);
  for (const l of oldLines) out.push(`-${l}`);
  for (const l of newLines) out.push(`+${l}`);
  return `${out.join("\n")}\n`;
}

/** V1 tool-call content → V2 ToolCallContent (diffs become `changes` + `patch`). */
export function projectToolCallContent(block: unknown): unknown {
  if (!block || typeof block !== "object") return block;
  const b = block as Record<string, unknown>;
  if (b.type !== "diff") return block;
  const path = typeof b.path === "string" ? b.path : "";
  const oldText = typeof b.oldText === "string" ? b.oldText : undefined;
  const newText = typeof b.newText === "string" ? b.newText : "";
  return {
    type: "diff",
    changes: [{ operation: oldText === undefined ? "add" : "modify", path }],
    patch: { format: "git_patch", text: wholeFilePatch(path, oldText, newText) },
    _meta: { zcode: { diff: { path, oldText: oldText ?? null, newText } } },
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
      const { terminal_output, terminal_exit, ...terminalRest } = meta ?? {};
      const { terminal_info: _terminal_info, ...restMeta } = terminalRest;
      const zcode: Record<string, unknown> = {
        ...((restMeta.zcode as Record<string, unknown> | undefined) ?? {}),
      };
      if (terminal_output) {
        const t = terminal_output as { terminal_id?: string; data?: string };
        zcode.terminalOutput = { terminalId: t.terminal_id, data: t.data };
      }
      if (terminal_exit) zcode.terminalExit = terminal_exit;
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
