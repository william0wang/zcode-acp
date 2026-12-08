/**
 * History from `agy`'s own conversation store (CLI 1.5.21, read 2026-12-07).
 *
 * `agy acp` replays a stored conversation itself (`session/load`), but the
 * relay asks for no replay while one of its prompts streams on the session —
 * a v1 agent marks no boundary between replayed and live frames — so a client
 * attaching mid-turn got an empty transcript. The agent keeps every
 * conversation in a SQLite file of its own —
 * `~/.gemini/antigravity-cli/conversations/<sessionId>.db`, one protobuf row
 * per step — and replays from exactly there; this reads the same rows and
 * builds the same frames for the cases where the agent is not asked.
 *
 * The store is the only copy of a conversation. What is kept here is a decoded
 * view of its rows, reused for as long as each row's (idx, status, payload
 * size, metadata size) is unchanged: a step the agent writes while a turn runs
 * invalidates its own row and nothing else, so the next attach decodes only
 * what moved.
 *
 * The format is private to a closed-source agent. The field numbers below were
 * read off the protobuf descriptors the binary embeds
 * (`.zcode/scratch/agy-audit/agy-proto-descriptors.mjs`), and the frames are
 * compared with the agent's own replay on real conversations
 * (`.zcode/scratch/agy-audit/agy-history-vs-replay.mjs`): user text, thought,
 * reply and error text are the stored strings; a tool call is titled
 * `File <path>` for `read_file` and with the command line for `run_command`,
 * its output without the agent's own two-line stamp on a file read. Every
 * other tool is mapped by rule and has NOT been compared with a replay. One
 * known difference: over bytes that are not clean UTF-8 the agent's content
 * writes a replacement character per bad byte, this what Node decodes of them.
 * Every read is guarded: a row whose decoded type disagrees with its own
 * column makes the whole conversation "unreadable", never a wrong history.
 * After an agent upgrade, run that comparison again before trusting this
 * module.
 *
 * The one case with no replay to compare against is a turn in progress (the
 * agent replays none, which is what this module is for): what it writes to
 * the store while a reply streams was not observed — that takes a model call.
 * A reply step in a live status therefore sends nothing; a reply the user
 * cancelled is history, as the agent's own replay shows it.
 */

import { existsSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { log, warn } from "../../utils.js";
import type { EngineHistory, HistoryRead } from "../history.js";

type Wire = Record<string, unknown>;
type Bytes = Uint8Array;
type DatabaseSyncCtor = (typeof import("node:sqlite"))["DatabaseSync"];
type DatabaseSync = InstanceType<DatabaseSyncCtor>;

/** An ACP session id names its store file: nothing that could leave the directory. */
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** Views kept at once; a conversation whose view is larger is read again every time. */
const MAX_VIEWS = 16;
const MAX_VIEW_CHARS = 16_000_000;
const MAX_CACHED_CHARS = 32_000_000;
const EMPTY: Bytes = new Uint8Array(0);

// gemini_coder.Step — the `steps.step_payload` blob.
const STEP = {
  type: 1,
  userInput: 19,
  plannerResponse: 20,
  errorMessage: 24,
  generic: 140,
} as const;
// exa.cortex_pb.CortexStepType
const TYPE = { USER_INPUT: 14, PLANNER_RESPONSE: 15, ERROR_MESSAGE: 17 } as const;
// exa.cortex_pb.CortexStepStatus — the `steps.status` column.
const STATUS = {
  PENDING: 1,
  RUNNING: 2,
  DONE: 3,
  INVALID: 4,
  CLEARED: 5,
  CANCELED: 6,
  ERROR: 7,
  GENERATING: 8,
  WAITING: 9,
  QUEUED: 11,
  INTERRUPTED: 12,
} as const;
/** What a step's status reads as on a `tool_call`. */
const TOOL_STATUS: Record<number, string> = {
  [STATUS.PENDING]: "pending",
  [STATUS.QUEUED]: "pending",
  [STATUS.RUNNING]: "in_progress",
  [STATUS.GENERATING]: "in_progress",
  [STATUS.WAITING]: "in_progress",
  [STATUS.DONE]: "completed",
  [STATUS.CANCELED]: "cancelled",
  [STATUS.INTERRUPTED]: "cancelled",
  [STATUS.ERROR]: "failed",
  [STATUS.INVALID]: "failed",
};
// CortexStepUserInput (items are TextOrScopeItem), CortexStepPlannerResponse.
const USER_INPUT = { query: 1, response: 2, items: 3 } as const;
const ITEM_TEXT = 1;
const PLANNER_RESPONSE = { response: 1, thinking: 3, modifiedResponse: 8 } as const;
// CortexStepErrorMessage → CortexErrorDetails.
const ERROR_MESSAGE = { details: 3 } as const;
const ERROR_DETAILS = { userMessage: 1 } as const;
// CortexStepMetadata → ChatToolCall.
const METADATA = { toolCall: 4 } as const;
const TOOL_CALL = { id: 1, name: 2, argumentsJson: 3 } as const;
// CortexStepGeneric → GenericStepResult → StepRenderInfo.
const GENERIC = { result: 2 } as const;
const RESULT = { text: 1, renderInfo: 3, payload: 6 } as const;
const RENDER_INFO = { title: 1, titleParts: 9 } as const;
const TITLE_PART = { text: 1 } as const;
// google.protobuf.Any, and the two result payloads read — named as the Any
// names them: the message's full name after the type host.
const ANY = { typeUrl: 1, value: 2 } as const;
/** The statuses of a step its turn is not done with. */
const LIVE = new Set<number>([
  STATUS.PENDING,
  STATUS.RUNNING,
  STATUS.GENERATING,
  STATUS.WAITING,
  STATUS.QUEUED,
]);
const READ_FILE = "exa.cortex.core.tools.ReadFile";
const READ_FILE_PATH = 3;
const RUN_COMMAND = "exa.cortex.core.tools.RunCommand";
const RUN_COMMAND_EXIT_CODE = 1;
const RUN_COMMAND_EXIT_CODE_UNKNOWN = 8;

const SHAPE_SQL =
  "SELECT idx, status, length(step_payload) AS payload, length(metadata) AS metadata " +
  "FROM steps ORDER BY idx";
const ROW_COLUMNS = "idx, step_type, status, step_payload, metadata";
// The agent's own stamp on a file read — two `<label> at: <local time>` lines —
// which its replay drops from the output.
const READ_STAMP =
  /^[A-Za-z]+ [A-Za-z]{2}: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})\n[A-Za-z]+ [A-Za-z]{2}: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})\n/;

/** The bytes say something else than the layout read off the agent's binary. */
class LayoutChanged extends Error {}

interface Field {
  number: number;
  /** A length-delimited or fixed field's bytes; none for a varint. */
  bytes: Bytes | null;
  /** A varint's value; a length-delimited field's length. */
  value: number;
}

/** A protobuf varint at `at`: its value and the index after it. */
function varint(bytes: Bytes, at: number): [number, number] {
  let value = 0;
  for (let shift = 0; shift < 64 && at < bytes.length; shift += 7, at += 1) {
    const byte = bytes[at];
    value += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) return [value, at + 1];
  }
  throw new TypeError("truncated varint");
}

/** The fields of one protobuf message. Throws a TypeError when the bytes are not one. */
function fields(message: Bytes): Field[] {
  const out: Field[] = [];
  let at = 0;
  while (at < message.length) {
    const [tag, afterTag] = varint(message, at);
    const number = Math.floor(tag / 8);
    const wire = tag % 8;
    if (number === 0) throw new TypeError("protobuf field 0");
    if (wire === 0) {
      const [value, next] = varint(message, afterTag);
      out.push({ number, bytes: null, value });
      at = next;
      continue;
    }
    // 2 is length-delimited; 1 and 5 the fixed 64- and 32-bit forms.
    const fixed = wire === 1 ? 8 : wire === 5 ? 4 : -1;
    let length = fixed;
    let start = afterTag;
    if (wire === 2) [length, start] = varint(message, afterTag);
    else if (fixed < 0) throw new TypeError(`protobuf wire type ${wire}`);
    if (start + length > message.length) throw new TypeError("truncated field");
    out.push({ number, bytes: message.subarray(start, start + length), value: length });
    at = start + length;
  }
  return out;
}

function one(list: Field[], number: number): Field | undefined {
  return list.find((field) => field.number === number);
}

/** The UTF-8 text of a length-delimited field. */
function text(field: Field | undefined): string | undefined {
  const bytes = field?.bytes;
  if (!bytes) return undefined;
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8");
}

/** A varint field's value. */
function value(field: Field | undefined): number | undefined {
  return field && field.bytes === null ? field.value : undefined;
}

/** A nested message field's fields. */
function message(field: Field | undefined): Field[] | undefined {
  const bytes = field?.bytes;
  return bytes ? fields(bytes) : undefined;
}

const blob = (cell: unknown): Bytes | undefined => (cell instanceof Uint8Array ? cell : undefined);

/** The call's arguments as the agent stored them; undefined without (parseable) JSON. */
function parseJson(source: string | undefined): unknown {
  if (!source) return undefined;
  try {
    return JSON.parse(source);
  } catch {
    return undefined;
  }
}

/** One string argument of a call, when the arguments are an object. */
function argument(input: unknown, key: string): string | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const found = (input as Record<string, unknown>)[key];
  return typeof found === "string" && found ? found : undefined;
}

function chunk(sessionUpdate: string, body: string): Wire {
  return { sessionUpdate, content: { type: "text", text: body } };
}

function contentBlock(body: string): Wire {
  return { type: "content", content: { type: "text", text: body } };
}

/** A file the way the agent titles it: relative to its working directory, when that works. */
function displayPath(cwd: string, file: string): string {
  const relative = path.relative(cwd, file);
  return relative && !path.isAbsolute(relative) ? relative : file;
}

/** A tool's kind. `read_file` and `run_command` are the agent's own; the rest is by name. */
function toolKind(name: string): string {
  if (name === "read_file") return "read";
  if (name === "run_command") return "execute";
  if (/^(view_file|list_directory|read_url_content|read_resource|read_terminal)$/.test(name))
    return "read";
  if (/search|grep|find/.test(name)) return "search";
  if (/write|edit|replace|delete|move|change|create/.test(name)) return "edit";
  return "other";
}

interface ToolStep {
  id: string;
  name: string;
  argumentsJson?: string;
  /** CortexStepGeneric. */
  body: Field[];
  status: number;
}

interface StepRow {
  idx: number;
  step_type: number;
  status: number;
  step_payload: unknown;
  metadata: unknown;
}

/** The execution a step records, when it carries a tool call and a generic body. */
function toolStep(step: Field[], row: StepRow, metadata: Bytes | undefined): ToolStep | undefined {
  const generic = one(step, STEP.generic)?.bytes;
  if (!generic) return undefined;
  const call = message(one(metadata ? fields(metadata) : [], METADATA.toolCall)) ?? [];
  const id = text(one(call, TOOL_CALL.id));
  if (!id) return undefined;
  return {
    id,
    name: text(one(call, TOOL_CALL.name)) ?? "",
    argumentsJson: text(one(call, TOOL_CALL.argumentsJson)),
    body: fields(generic),
    status: row.status,
  };
}

/** The result's typed payload (`google.protobuf.Any`): its fields and its message's full name. */
function payloadOf(result: Field[]): { fields?: Field[]; type?: string } {
  const any = message(one(result, RESULT.payload));
  const bytes = any && one(any, ANY.value)?.bytes;
  const url = any && text(one(any, ANY.typeUrl));
  if (!url) return {};
  const type = url.slice(url.indexOf("/") + 1);
  // The output text stands without the payload: one that does not parse costs its details, no more.
  try {
    return bytes ? { fields: fields(bytes), type } : { type };
  } catch {
    return { type };
  }
}

function toolTitle(
  name: string,
  input: unknown,
  file: string | undefined,
  renderInfo: Field[] | undefined,
  cwd: string,
): string {
  // The agent's own two titles: the file it read, the command it ran.
  if (name === "read_file" && file) return `File ${displayPath(cwd, file)}`;
  const command = argument(input, "CommandLine");
  if (name === "run_command" && command) return command;
  // Any other tool: the title the agent renders the step with itself.
  const parts = (renderInfo ?? []).filter((part) => part.number === RENDER_INFO.titleParts);
  const joined = parts
    .map((part) => text(one(message(part) ?? [], TITLE_PART.text)))
    .filter((part): part is string => Boolean(part))
    .join(" ");
  return text(one(renderInfo ?? [], RENDER_INFO.title)) || joined || name;
}

function rawOutputOf(name: string, output: string, payload: ReturnType<typeof payloadOf>): unknown {
  if (name === "read_file") return output.replace(READ_STAMP, "");
  if (name === "run_command") {
    const details = payload.type === RUN_COMMAND ? (payload.fields ?? []) : [];
    const unknown = value(one(details, RUN_COMMAND_EXIT_CODE_UNKNOWN)) === 1;
    return {
      output,
      exit_code: unknown ? null : (value(one(details, RUN_COMMAND_EXIT_CODE)) ?? 0),
    };
  }
  return output;
}

/** One tool execution as the agent's own replay sends it. */
function toolCallFrame(tool: ToolStep, cwd: string): Wire {
  const input = parseJson(tool.argumentsJson);
  const result = message(one(tool.body, GENERIC.result)) ?? [];
  const output = text(one(result, RESULT.text)) ?? "";
  const payload = payloadOf(result);
  const readFile = payload.type === READ_FILE ? payload.fields : undefined;
  const file = text(one(readFile ?? [], READ_FILE_PATH)) ?? argument(input, "Path");
  const name = tool.name;
  const status = TOOL_STATUS[tool.status] ?? "in_progress";
  const frame: Wire = {
    sessionUpdate: "tool_call",
    toolCallId: tool.id,
    name,
    ...(input === undefined ? {} : { args: input }),
    status,
    kind: toolKind(name),
    title: toolTitle(name, input, file, message(one(result, RESULT.renderInfo)), cwd),
  };
  // A call that has not finished has its output still ahead of it.
  if (status !== "completed" && output === "") return frame;
  const rawOutput = rawOutputOf(name, output, payload);
  return {
    ...frame,
    ...(name === "read_file" && file ? { locations: [{ path: file }] } : {}),
    ...(input === undefined ? {} : { rawInput: input }),
    rawOutput,
    content: [contentBlock(typeof rawOutput === "string" ? rawOutput : output)],
  };
}

/** The frames one step replays as, in the order the agent's own replay sends them. */
function stepFrames(row: StepRow, cwd: string): Wire[] {
  if (!row || row.status === STATUS.CLEARED) return [];
  const step = fields(blob(row.step_payload) ?? EMPTY);
  // The row's own column says what it holds: a payload that disagrees means the layout moved.
  const type = value(one(step, STEP.type));
  if (type !== undefined && type !== row.step_type) {
    throw new LayoutChanged(
      `step ${row.idx} decodes as type ${type} in a type-${row.step_type} row`,
    );
  }
  const tool = toolStep(step, row, blob(row.metadata));
  if (tool) return [toolCallFrame(tool, cwd)];

  switch (row.step_type) {
    case TYPE.USER_INPUT: {
      // A prompt still waiting for its turn is not history yet.
      if (row.status === STATUS.PENDING || row.status === STATUS.QUEUED) return [];
      const input = message(one(step, STEP.userInput)) ?? [];
      const items = input
        .filter((field) => field.number === USER_INPUT.items)
        .map((item) => text(one(message(item) ?? [], ITEM_TEXT)))
        .filter((item): item is string => Boolean(item))
        .join("\n\n");
      const body =
        text(one(input, USER_INPUT.response)) || items || text(one(input, USER_INPUT.query));
      return body ? [chunk("user_message_chunk", body)] : [];
    }
    case TYPE.PLANNER_RESPONSE: {
      // A reply still being generated is not history yet: the live stream
      // carries it, and a client attaching mid-turn would read the part it
      // streamed before the attach twice.
      if (LIVE.has(row.status)) return [];
      const planner = message(one(step, STEP.plannerResponse)) ?? [];
      const thinking = text(one(planner, PLANNER_RESPONSE.thinking));
      const reply =
        text(one(planner, PLANNER_RESPONSE.response)) ||
        text(one(planner, PLANNER_RESPONSE.modifiedResponse));
      return [
        ...(thinking ? [chunk("agent_thought_chunk", thinking)] : []),
        ...(reply ? [chunk("agent_message_chunk", reply)] : []),
      ];
    }
    case TYPE.ERROR_MESSAGE: {
      const error = message(one(step, STEP.errorMessage)) ?? [];
      const details = message(one(error, ERROR_MESSAGE.details)) ?? [];
      const reason = text(one(details, ERROR_DETAILS.userMessage));
      // The agent's replay shows an error as one marked line of agent text.
      return reason ? [chunk("agent_message_chunk", `\n\u26a0 ${reason}\n`)] : [];
    }
    default:
      // Checkpoints, system messages and the rest send nothing in a replay.
      return [];
  }
}

/** Rough size of a frame: the text it carries. */
function charsOf(value: unknown, depth = 0): number {
  if (typeof value === "string") return value.length;
  if (!value || typeof value !== "object" || depth > 3) return 0;
  return Object.values(value).reduce((sum, item) => sum + charsOf(item, depth + 1), 0);
}

interface Shape {
  idx: number;
  status: number;
  payload: number | null;
  metadata: number | null;
}

interface View {
  /** Per row, the fingerprint its frames were decoded from. */
  keys: string[];
  /** Per row, the frames it replays as — in store order. */
  frames: Wire[][];
  chars: number;
}

/**
 * Cached constructor; null when node:sqlite is unavailable (Node < 22).
 * Loaded through `createRequire`: under vite a dynamic `import("node:sqlite")`
 * fails to resolve (src/settings/usage-stats.ts).
 */
let sqliteCtor: DatabaseSyncCtor | null | undefined;

function loadSqlite(): DatabaseSyncCtor | null {
  if (sqliteCtor !== undefined) return sqliteCtor;
  try {
    const require = createRequire(import.meta.url);
    sqliteCtor = (require("node:sqlite") as { DatabaseSync: DatabaseSyncCtor }).DatabaseSync;
  } catch {
    sqliteCtor = null;
  }
  return sqliteCtor;
}

/**
 * Open a store read-only, the way its state calls for.
 *
 * A `-wal` beside it means a WAL-mode writer holds it (a turn running): a
 * plain connection reads through the WAL under SQLite's own locks and sees
 * every step committed so far. Without one the file is complete as it is, and
 * the immutable open reads exactly that: it takes no lock and puts nothing
 * beside the store, where a plain connection would create the `-wal`/`-shm`
 * that WAL mode opens with. Over a live `-wal` the immutable view is the store
 * as it was before the turn, so it is never used there.
 */
function openReadOnly(Ctor: DatabaseSyncCtor, file: string, live: boolean): DatabaseSync {
  return live
    ? new Ctor(file, { readOnly: true })
    : new Ctor(`${pathToFileURL(file).href}?immutable=1`, { readOnly: true });
}

/** What a rewrite of the store file changes: its size and its modification time. */
function storeStamp(file: string): string {
  try {
    const stat = statSync(file);
    return `${stat.size}:${stat.mtimeMs}`;
  } catch {
    return "?";
  }
}

export class AntigravityHistory implements EngineHistory {
  /** Insertion order is age: the least recently read view comes first. */
  private readonly views = new Map<string, View>();
  private viewedChars = 0;
  private readonly noted = new Set<string>();

  constructor(
    private readonly options: {
      conversationsDir: string;
      /** The upstream agent's working directory: its replay titles a file read relative to it. */
      cwd: string;
    } = {
      conversationsDir: path.join(homedir(), ".gemini", "antigravity-cli", "conversations"),
      cwd: process.cwd(),
    },
  ) {}

  read(sessionId: string): HistoryRead {
    if (!SESSION_ID.test(sessionId)) return { ok: false, reason: "missing" };
    const file = path.join(this.options.conversationsDir, `${sessionId}.db`);
    if (!existsSync(file)) return { ok: false, reason: "missing" };
    const Ctor = loadSqlite();
    if (!Ctor) return this.fail(sessionId, "node:sqlite is unavailable");
    // An immutable read takes no lock, so nothing would stop the agent from
    // checkpointing under it: a store whose file moved while it was read — or
    // that gained a `-wal` — is read again, once.
    for (let attempt = 0; ; attempt += 1) {
      const live = existsSync(`${file}-wal`);
      const before = live ? undefined : storeStamp(file);
      let read: HistoryRead;
      let db: DatabaseSync | undefined;
      try {
        db = openReadOnly(Ctor, file, live);
        read = this.readStore(db, sessionId);
      } catch (error) {
        // Nothing of the conversation is trusted after a read that failed midway.
        this.drop(sessionId);
        return this.fail(sessionId, describe(error));
      } finally {
        db?.close();
      }
      const moved = !live && (existsSync(`${file}-wal`) || before !== storeStamp(file));
      if (!moved || attempt > 0) return read;
    }
  }

  forget(sessionId: string): void {
    this.drop(sessionId);
  }

  private readStore(db: DatabaseSync, sessionId: string): HistoryRead {
    // One snapshot for the whole read: the agent may commit a step between two statements.
    db.exec("BEGIN");
    const shapes = db.prepare(SHAPE_SQL).all() as unknown as Shape[];
    const kept = this.views.get(sessionId);
    const keys: string[] = [];
    const frames: Wire[][] = [];
    const stale: number[] = [];
    shapes.forEach((shape, i) => {
      keys.push(`${shape.idx}:${shape.status}:${shape.payload}:${shape.metadata}`);
      if (kept && kept.keys[i] === keys[i]) frames.push(kept.frames[i]);
      else stale.push(i);
    });
    if (stale.length > 0) {
      const leftOut = this.decode(db, shapes, stale, frames);
      // Once per conversation: a row that will not decode is a gap in its
      // history, and nothing else says so.
      if (leftOut > 0 && !this.noted.has(`${sessionId}:undecodable`)) {
        this.noted.add(`${sessionId}:undecodable`);
        warn(
          `relay: antigravity history of ${sessionId.slice(0, 8)}: ${leftOut} step(s) could not be ` +
            `decoded and are left out`,
        );
      }
    }
    this.keep(sessionId, keys, frames);
    log(
      `relay: antigravity history of ${sessionId.slice(0, 8)} — ${frames.length} steps, ` +
        `${stale.length} decoded`,
    );
    return { ok: true, updates: frames.flat(), read: stale.length };
  }

  /** Decode the rows whose fingerprint moved into their slots; answers how many it left out. */
  private decode(db: DatabaseSync, shapes: Shape[], stale: number[], frames: Wire[][]): number {
    // Every row (a first read, or a store that moved under its view) in one
    // pass; a few changed ones by primary key, so the rest is never fetched.
    const all = db.prepare(`SELECT ${ROW_COLUMNS} FROM steps ORDER BY idx`);
    const byIdx = db.prepare(`SELECT ${ROW_COLUMNS} FROM steps WHERE idx = ?`);
    const rows =
      stale.length === shapes.length
        ? (all.all() as unknown as StepRow[])
        : stale.map((slot) => {
            // A row the snapshot no longer has — the file changed under an immutable read.
            return (byIdx.get(shapes[slot].idx) as unknown as StepRow | undefined) ?? emptyRow();
          });
    let failed = 0;
    stale.forEach((slot, n) => {
      try {
        frames[slot] = stepFrames(rows[n], this.options.cwd);
      } catch (error) {
        if (error instanceof LayoutChanged) throw error;
        failed += 1;
        frames[slot] = [];
      }
    });
    if (failed > 0 && failed === stale.length) {
      throw new Error(`none of ${failed} steps could be decoded`);
    }
    return failed;
  }

  private keep(sessionId: string, keys: string[], frames: Wire[][]): void {
    this.drop(sessionId);
    const chars = frames.reduce(
      (sum, row) => sum + row.reduce((n, frame) => n + charsOf(frame), 0),
      0,
    );
    if (chars > MAX_VIEW_CHARS) return;
    this.views.set(sessionId, { keys, frames, chars });
    this.viewedChars += chars;
    for (const [id, view] of this.views) {
      if (this.views.size <= MAX_VIEWS && this.viewedChars <= MAX_CACHED_CHARS) break;
      if (id === sessionId) continue;
      this.viewedChars -= view.chars;
      this.views.delete(id);
    }
  }

  private drop(sessionId: string): void {
    const view = this.views.get(sessionId);
    if (!view) return;
    this.viewedChars -= view.chars;
    this.views.delete(sessionId);
  }

  private fail(sessionId: string, detail: string): HistoryRead {
    const key = `${sessionId}:${detail}`;
    if (!this.noted.has(key)) {
      this.noted.add(key);
      warn(`relay: antigravity history of ${sessionId.slice(0, 8)} is unreadable: ${detail}`);
    }
    return { ok: false, reason: "unreadable", detail };
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A row the snapshot no longer has holds nothing. */
function emptyRow(): StepRow {
  return { idx: 0, step_type: 0, status: 0, step_payload: null, metadata: null };
}
