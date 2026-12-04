/**
 * The `backends.custom` section of the user config (ADR-0040): the
 * user-declared engines behind the settings API's
 * `/api/settings/backends/custom`.
 *
 * Every write is a read-modify-write under the config lock over the SAME
 * file the other settings writers own (`writeJsonAtomic`), so their sections
 * survive untouched. A request is validated to exactly the shape the config
 * loader accepts — an engine that is saved yet silently dropped from the
 * registry is worse than a refused write.
 */

import {
  ENV_NAME_RE,
  loadUserConfig,
  userConfigPath,
  type CustomBackendUserConfig,
} from "../config/user-config.js";
import { writeJsonAtomic } from "../settings/atomic-write.js";
import { ANTIGRAVITY_KIND, CUSTOM_ID_RE, ZCODE_KIND } from "./registry.js";

/**
 * Syntax only a shell would make sense of. The command is an executable
 * handed straight to spawn — never expanded — so a value carrying any of it
 * is a mistake about to happen, not a launch line.
 */
const SHELL_SYNTAX = /[|&;<>()$`\\]/u;

const FIELDS = new Set(["id", "label", "command", "args", "env"]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** C0 controls and DEL: never part of an executable path. */
function hasControlChar(value: string): boolean {
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Validate one create request. Throws (a 400 at the route) for anything the
 * loader would refuse or quietly drop: a malformed id, a reserved id, a
 * command that is not an executable, or an `env` the platform cannot name.
 */
export function parseCustomEngine(body: Record<string, unknown>): CustomBackendUserConfig {
  for (const key of Object.keys(body)) {
    if (!FIELDS.has(key)) {
      throw new Error(
        `unknown field ${JSON.stringify(key)} — expected id, label, command, args, env`,
      );
    }
  }
  const id = body["id"];
  if (typeof id !== "string" || !CUSTOM_ID_RE.test(id)) {
    throw new Error(`id must match ${CUSTOM_ID_RE.source}`);
  }
  if (id === ZCODE_KIND || id === ANTIGRAVITY_KIND) {
    throw new Error(`id "${id}" is reserved for a built-in engine`);
  }
  const rawCommand = body["command"];
  if (typeof rawCommand !== "string" || !rawCommand.trim()) {
    throw new Error("command (the agent's executable) is required");
  }
  const command = rawCommand.trim();
  if (SHELL_SYNTAX.test(command) || hasControlChar(command)) {
    throw new Error("command is an executable, not a shell command — nothing in it is expanded");
  }
  const args = body["args"] ?? [];
  if (!Array.isArray(args) || !args.every((a) => typeof a === "string")) {
    throw new Error("args must be an array of strings");
  }
  const label = body["label"];
  if (label !== undefined && (typeof label !== "string" || !label.trim())) {
    throw new Error("label must be a non-empty string");
  }
  const env = body["env"] ?? {};
  if (!isPlainObject(env)) throw new Error("env must be an object of string values");
  for (const [name, value] of Object.entries(env)) {
    if (!ENV_NAME_RE.test(name) || typeof value !== "string") {
      throw new Error(`env.${name} must be a string under a valid variable name`);
    }
  }
  return {
    id,
    ...(typeof label === "string" ? { label: label.trim() } : {}),
    command,
    args: args as string[],
    ...(Object.keys(env).length > 0 ? { env: env as Record<string, string> } : {}),
  };
}

/** The custom engines of the live config, as written. */
export function listCustomEngines(): CustomBackendUserConfig[] {
  return loadUserConfig().backends?.custom ?? [];
}

/** The `backends` object of a config document — absent reads as empty. */
function backendsOf(doc: Record<string, unknown>): Record<string, unknown> {
  const backends = doc["backends"];
  return isPlainObject(backends) ? backends : {};
}

function customOf(doc: Record<string, unknown>): unknown[] {
  const custom = backendsOf(doc)["custom"];
  return Array.isArray(custom) ? custom : [];
}

/**
 * Append a custom engine. A duplicate id is refused: the request is a
 * create, and replacing the launch line a running relay was spawned from is
 * not what "add" means. Resolves with the stored entry.
 */
export async function createCustomEngine(
  body: Record<string, unknown>,
): Promise<CustomBackendUserConfig> {
  const entry = parseCustomEngine(body);
  await writeJsonAtomic(
    userConfigPath(),
    (current) => {
      const custom = customOf(current);
      if (custom.some((e) => isPlainObject(e) && e["id"] === entry.id)) {
        throw new Error(`a custom engine "${entry.id}" already exists`);
      }
      return { ...current, backends: { ...backendsOf(current), custom: [...custom, entry] } };
    },
    {
      validate: (doc) =>
        customOf(doc).some((e) => isPlainObject(e) && e["id"] === entry.id) ||
        "the custom engine did not survive the write",
    },
  );
  return entry;
}

/**
 * Remove a custom engine by id. False when no such engine is stored — the
 * route answers 404 and the file is not touched.
 */
export async function deleteCustomEngine(id: string): Promise<boolean> {
  if (!listCustomEngines().some((e) => e.id === id)) return false;
  await writeJsonAtomic(userConfigPath(), (current) => {
    const custom = customOf(current);
    const next = custom.filter((e) => !(isPlainObject(e) && e["id"] === id));
    if (next.length === custom.length) return current;
    return { ...current, backends: { ...backendsOf(current), custom: next } };
  });
  return true;
}
