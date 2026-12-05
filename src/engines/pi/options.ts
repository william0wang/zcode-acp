/**
 * pi model / thinking-level controls projected onto ACP `configOptions`
 * (ADR-0040): exactly ONE thinking control — the `thinking` select — and one
 * `model` select with one entry per `provider/modelId`. The model option's
 * values are spelled `provider/modelId` because `set_model` takes both.
 */

/** The slice of pi's Model object the option list reads. */
export interface PiModelInfo {
  id: string;
  provider: string;
  name?: string;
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

/**
 * The two config options for a pi session. Both are plain selects; the
 * current values come from pi's `get_state` / level list.
 */
export function buildConfigOptions(
  models: PiModelInfo[],
  currentModel: { provider: string; id: string } | undefined,
  levels: string[],
  currentLevel: string,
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
      id: THINKING_OPTION_ID,
      name: THINKING_OPTION_ID,
      category: "thought_level",
      currentValue: currentLevel,
      options: levels.map((level) => ({ value: level, name: level })),
    },
  ];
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
