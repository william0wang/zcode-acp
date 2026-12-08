/**
 * pi model / thinking-level / permission-mode controls projected onto ACP
 * `configOptions` (ADR-0040): exactly ONE thinking control — the `thinking`
 * select — one `model` select with one entry per `provider/modelId` (the
 * option's values are spelled that way because `set_model` takes both), and
 * one `mode` select. The mode is the adapter's own: pi has no permission mode,
 * so each entry is a behavior the bundled extension builds from pi's
 * mechanisms (bridge-extension.ts).
 */

/** The slice of pi's Model object the option list reads. */
export interface PiModelInfo {
  id: string;
  provider: string;
  name?: string;
  /** The model's context window in tokens, when pi reports one. */
  contextWindow?: number;
}

/** ACP `SessionConfigOption` (select variant) as sent on the wire. */
export type PiConfigOption = {
  type: "select";
  id: string;
  name: string;
  category: string;
  currentValue: string;
  options: Array<{ value: string; name: string }>;
};

export const MODEL_OPTION_ID = "model";
export const THINKING_OPTION_ID = "thinking";
export const MODE_OPTION_ID = "mode";

/**
 * The pi modes, in the ZCode engine's order and with
 * its ids. `build` asks for every mutating tool (the adapter's long-standing
 * gate), `guarded` for a dangerous shell command alone, `plan` is read-only,
 * `yolo` gates nothing. `edit` has no pi counterpart and is not offered.
 */
export const PI_MODES = ["plan", "build", "guarded", "yolo"] as const;
export type PiMode = (typeof PI_MODES)[number];

/** A session starts here: nothing changes for an existing pi session. */
export const DEFAULT_PI_MODE: PiMode = "build";

export function isPiMode(value: unknown): value is PiMode {
  return typeof value === "string" && (PI_MODES as readonly string[]).includes(value);
}

/**
 * The ACP `SessionModeState` of a pi session — the same ids and display names
 * the ZCode engine advertises, so one client control serves every engine.
 */
export function modeState(mode: PiMode): {
  currentModeId: string;
  availableModes: Array<{ id: string; name: string }>;
} {
  return {
    currentModeId: mode,
    availableModes: PI_MODES.map((id) => ({ id, name: capitalize(id) })),
  };
}

/**
 * The three config options for a pi session. All are plain selects; the
 * current values come from pi's `get_state` / level list and the session's mode.
 */
export function buildConfigOptions(
  models: PiModelInfo[],
  currentModel: { provider: string; id: string } | undefined,
  levels: string[],
  currentLevel: string,
  currentMode: PiMode = DEFAULT_PI_MODE,
): PiConfigOption[] {
  return [
    {
      type: "select",
      id: MODEL_OPTION_ID,
      name: MODEL_OPTION_ID,
      category: "model",
      currentValue: currentModel ? modelValue(currentModel.provider, currentModel.id) : "",
      options: models.map((model) => ({
        value: modelValue(model.provider, model.id),
        name: model.name ?? model.id,
      })),
    },
    {
      type: "select",
      id: MODE_OPTION_ID,
      name: "Mode",
      category: "mode",
      currentValue: currentMode,
      options: PI_MODES.map((mode) => ({ value: mode, name: mode })),
    },
    {
      type: "select",
      id: THINKING_OPTION_ID,
      name: THINKING_OPTION_ID,
      category: "thought_level",
      currentValue: currentLevel,
      options: levels.map((level) => ({ value: level, name: level })),
    },
  ];
}

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

/** Split a `provider/modelId` option value (model ids may contain `/`). */
export function splitModelValue(value: string): { provider: string; modelId: string } | null {
  const idx = value.indexOf("/");
  if (idx <= 0 || idx === value.length - 1) return null;
  return { provider: value.slice(0, idx), modelId: value.slice(idx + 1) };
}

function modelValue(provider: string, id: string): string {
  return `${provider}/${id}`;
}

/** A command as pi's `get_commands` reports it (the description is optional there). */
export interface PiCommandSource {
  name: string;
  description?: string;
}

/**
 * One ACP `AvailableCommand` entry (name without the leading slash). The
 * description is always a string because ACP's schema requires it: an SDK
 * client silently skips an entry that lacks one, a stricter client drops the
 * whole notification.
 */
export interface PiCommand {
  name: string;
  description: string;
}

/**
 * The command list advertised to the client: pi's extension commands, prompt
 * templates and skills (from `get_commands`, which already excludes pi's
 * built-in TUI commands) plus our own `/compact` — the adapter turns that
 * one into pi's `compact` command rather than sending it as a prompt.
 */
export function buildAvailableCommands(commands: PiCommandSource[]): PiCommand[] {
  const seen = new Set<string>();
  const out: PiCommand[] = [
    { name: "compact", description: "Summarize the conversation to free context" },
  ];
  for (const command of commands) {
    const name = command.name.replace(/^\//, "");
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push({ name, description: command.description ?? "" });
  }
  return out;
}
