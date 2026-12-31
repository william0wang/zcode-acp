/**
 * Slicing a stored conversation for the V2 replay contract (ADR-0040).
 *
 * The product clients attach with `replayFrom: {type: "_zcode_tail", limit}`
 * — the tail-replay contract the ZCode face serves from the store's message
 * rows — and page older history with `_zcode/session/load_earlier`. An
 * engine's own store answers `session/update` FRAMES, not message rows, so
 * this folds them the way a client does and slices on turn starts: a page must
 * never begin mid-turn, or the client renders half an exchange with no user
 * row above it.
 *
 * The fold mirrors the client's own (zcode-acp-app `replay.rs` `apply_one`),
 * because `totalMessages` is the number the clients' reconcile compares
 * between two attaches — a count that moves without a new message forces a
 * full tail replay on every re-entry. Two rules of that fold are load-bearing
 * here:
 *  - consecutive same-role text chunks are ONE message (a new part only when
 *    the kind changes, thought vs reply);
 *  - a tool row following text opens a NEW assistant message (it joins the
 *    trailing message only when that message's last part is itself a tool).
 *
 * Frames need not carry message ids (pi supplies them for user rows only), so
 * `lastMessageId` is null and clients reconcile on the count.
 */

type Wire = Record<string, unknown>;

type MessageRole = "user" | "assistant";
type PartKind = "text" | "thought" | "tool";

/** The part a frame appends, or null when it is not a transcript frame. */
function partOf(update: Wire): PartKind | null {
  switch (update["sessionUpdate"]) {
    case "user_message_chunk":
    case "user_message":
      return "text";
    case "agent_message_chunk":
    case "agent_message":
      return "text";
    case "agent_thought_chunk":
    case "agent_thought":
      return "thought";
    case "tool_call":
    case "tool_call_update":
      return "tool";
    default:
      // Notices, usage, plans, state: no transcript message of their own.
      return null;
  }
}

function roleOf(update: Wire): MessageRole {
  return update["sessionUpdate"] === "user_message_chunk" ||
    update["sessionUpdate"] === "user_message"
    ? "user"
    : "assistant";
}

interface FoldState {
  count: number;
  lastRole?: MessageRole;
  lastPart?: PartKind;
}

interface FoldStep {
  message: number;
  startsTurn: boolean;
}

/** Apply one frame to the same fold used by store slicing. */
function advanceFold(update: Wire, index: number, state: FoldState): FoldStep {
  const part = partOf(update);
  if (part === null) return { message: state.count - 1, startsTurn: false };

  const role = roleOf(update);
  // A user frame opens a turn only when it opens a message. Consecutive user
  // frames — `/compact` sent right before the next prompt, two prompts with no
  // reply between — are one bubble to a client.
  const startsTurn = role === "user" && index > 0 && state.lastRole !== "user";
  if (part === "tool") {
    // A tool row joins the trailing assistant message only when that
    // message's last part is a tool; after text it opens a new one.
    if (state.lastRole !== "assistant" || state.lastPart !== "tool") {
      state.count += 1;
      state.lastRole = "assistant";
    }
  } else if (state.lastRole !== role) {
    state.count += 1;
    state.lastRole = role;
  }
  state.lastPart = part;
  return { message: state.count - 1, startsTurn };
}

interface Folding {
  /** Messages a client builds from the whole store. */
  count: number;
  /** Per frame, the message index it lands in (-1 for a non-transcript frame). */
  messageOf: number[];
  /** Frame indices where a turn starts (the FIRST user frame of a run, plus 0). */
  turnStarts: number[];
  /** First stored user image (pi), or the end of history. */
  firstUserImage: number;
}

/** Fold frames into messages exactly as the client's `apply_one` does. */
function fold(updates: Wire[]): Folding {
  const state: FoldState = { count: 0 };
  const messageOf: number[] = [];
  const turnStarts: number[] = updates.length > 0 ? [0] : [];
  let firstUserImage = updates.length;
  updates.forEach((update, index) => {
    if (
      firstUserImage === updates.length &&
      update["sessionUpdate"] === "user_message_chunk" &&
      typeof update["messageId"] === "string" &&
      (update["content"] as { type?: unknown } | null)?.type === "image"
    ) {
      firstUserImage = index;
    }
    const step = advanceFold(update, index, state);
    messageOf.push(step.message);
    if (step.startsTurn) turnStarts.push(index);
  });
  return { count: state.count, messageOf, turnStarts, firstUserImage };
}

/** The message and turn totals of a complete upstream replay. */
export interface ReplayCounts {
  totalMessages: number;
  totalTurns: number;
}

/** Incrementally folds a replay without retaining its frames as a private store. */
export class ReplayCounter {
  private readonly state: FoldState = { count: 0 };
  private frameCount = 0;
  private totalTurns = 0;

  observe(update: Record<string, unknown>): void {
    const index = this.frameCount++;
    if (index === 0) this.totalTurns = 1;
    if (advanceFold(update, index, this.state).startsTurn) this.totalTurns += 1;
  }

  summary(): ReplayCounts {
    return { totalMessages: this.state.count, totalTurns: this.totalTurns };
  }
}

/** The greatest turn start at or before `pos` (0 when none — starts include 0). */
function alignToTurnStart(starts: number[], pos: number): number {
  let aligned = 0;
  for (const start of starts) {
    if (start <= pos) aligned = start;
    else break;
  }
  return aligned;
}

/** Wire metadata of one delivered slice — the ZCode face's additive shape. */
export interface StoredReplayMeta {
  cursor: string;
  hasMore: boolean;
  replayedMessages: number;
  replayedTurns: number;
  totalMessages: number;
  totalTurns: number;
  lastMessageId: string | null;
}

export interface StoredSlice {
  updates: Wire[];
  meta: StoredReplayMeta;
}

interface CursorPayload {
  v: 1 | 2;
  /** Frame index the slice starts at — the page boundary. */
  at: number;
  /** Turn starts the store had when the cursor was minted (a shrink expires it). */
  turns: number;
}

// Pi used to omit user images. Only offsets AFTER an image count the new
// frames. An old offset can still land on a turn start, but the wrong one.
function cursorVersion(at: number, firstUserImage: number): 1 | 2 {
  return at > firstUserImage ? 2 : 1;
}

function encodeCursor(at: number, folding: Folding): string {
  const payload: CursorPayload = {
    v: cursorVersion(at, folding.firstUserImage),
    at,
    turns: folding.turnStarts.length,
  };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function readCursorPayload(before: string): CursorPayload | null {
  try {
    const raw = JSON.parse(Buffer.from(before, "base64url").toString("utf8")) as CursorPayload;
    if (raw?.v !== 1 && raw?.v !== 2) return null;
    if (!Number.isInteger(raw.at) || !Number.isInteger(raw.turns)) return null;
    if (raw.at < 0 || raw.turns < 0) return null;
    return raw;
  } catch {
    return null;
  }
}

/** A cursor this module minted; `null` when it is garbage or foreign. */
export function decodeStoredCursor(before: string): { at: number; turns: number } | null {
  const cursor = readCursorPayload(before);
  return cursor && { at: cursor.at, turns: cursor.turns };
}

function turnsInRange(starts: number[], start: number, end: number): number {
  return starts.filter((s) => s >= start && s < end).length;
}

function build(updates: Wire[], folding: Folding, start: number, end: number): StoredSlice {
  const { count, messageOf, turnStarts } = folding;
  // The client counts messages, not frames: a slice that opens mid-message
  // still builds that message, so count the distinct message indices covered.
  const first = end > start ? messageOf[start] : -1;
  const last = end > start ? messageOf[end - 1] : -1;
  const replayedMessages = first >= 0 && last >= first ? last - first + 1 : 0;
  return {
    updates: updates.slice(start, end),
    meta: {
      cursor: encodeCursor(start, folding),
      hasMore: start > 0,
      replayedMessages,
      replayedTurns: turnsInRange(turnStarts, start, end),
      totalMessages: count,
      totalTurns: turnStarts.length,
      lastMessageId: null,
    },
  };
}

/**
 * The tail size a V2 `replayFrom` asks for, or `null` when the cursor is not
 * one this face serves. `start` replays everything (`Infinity`, which the
 * slicers clamp to the whole store); `_zcode_tail` carries a `limit`, where 0
 * asks for the metadata alone. The product clients reconcile with no
 * `replayFrom` at all (and the ZCode face refuses a zero limit), so that
 * spelling is accepted, not expected.
 */
export function readTailLimit(replayFrom: unknown): number | null {
  if (!replayFrom || typeof replayFrom !== "object") return null;
  const cursor = replayFrom as { type?: unknown; limit?: unknown };
  if (cursor.type === "start") return Number.POSITIVE_INFINITY;
  if (cursor.type !== "_zcode_tail") return null;
  const limit = cursor.limit;
  if (typeof limit !== "number" || !Number.isFinite(limit) || limit < 0) return null;
  return Math.floor(limit);
}

/**
 * The last `limit` messages, aligned back to the start of the turn holding the
 * oldest one. `limit` 0 is the metadata-only attach: no frames, a cursor
 * anchored at the end of history so `load_earlier` pages the whole tail.
 */
export function sliceStoredTail(updates: Wire[], limit: number): StoredSlice {
  const folding = fold(updates);
  const clamped = Math.max(0, Math.floor(limit));
  if (clamped === 0 || folding.count === 0) {
    return build(updates, folding, updates.length, updates.length);
  }
  if (clamped >= folding.count) return build(updates, folding, 0, updates.length);
  const firstWanted = folding.count - clamped;
  const frame = folding.messageOf.findIndex((message) => message >= firstWanted);
  const start = alignToTurnStart(folding.turnStarts, frame < 0 ? 0 : frame);
  return build(updates, folding, start, updates.length);
}

/**
 * Up to `limit` messages strictly older than the cursor's frame, aligned back
 * to a turn start. `null` when the store shrank or the frame layout changed — the client
 * maps that to a fresh tail attach.
 */
export function sliceStoredBefore(
  updates: Wire[],
  before: string,
  limit: number,
): StoredSlice | null {
  const cursor = readCursorPayload(before);
  if (!cursor) return null;
  const folding = fold(updates);
  if (cursor.v !== cursorVersion(cursor.at, folding.firstUserImage)) return null;
  // A conversation that lost turns (compaction, a rewritten store) invalidates
  // the frame index the cursor names.
  if (cursor.turns > folding.turnStarts.length || cursor.at > updates.length) return null;
  const end = cursor.at;
  if (end === 0) return build(updates, folding, 0, 0);
  const clamped = Math.max(0, Math.floor(limit));
  if (clamped === 0) return build(updates, folding, end, end);
  const lastMessage = folding.messageOf[end - 1];
  const firstWanted = Math.max(0, lastMessage - clamped + 1);
  const frame = folding.messageOf.findIndex((message) => message >= firstWanted);
  const start = alignToTurnStart(folding.turnStarts, frame < 0 ? 0 : frame);
  return build(updates, folding, start, end);
}
