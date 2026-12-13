/**
 * History read from pi's own session files (src/engines/pi/history.ts): the
 * frames are the adapter's own replay of the same entries, the active branch
 * is the path from the file's last entry, and a store pi is still writing is
 * read in whole lines.
 */

import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PiHistory } from "../src/engines/pi/history.js";
import { sessionLocations } from "../src/engines/pi/sessions.js";
import { branchEntries, replayMessages } from "../src/engines/pi/turn.js";

type Entry = Record<string, unknown>;
type Update = Record<string, unknown>;

/** The workspace pi files the sessions under; it need not exist. */
const CWD = path.resolve("/work/repo");
/** The hermetic HOME alone: a developer's `PI_CODING_AGENT_DIR` export names nothing here. */
const ENV = { HOME: homedir() };
const SESSION = "0192f0af-1234-7000-8000-000000000001";

const line = (entry: Entry): string => `${JSON.stringify(entry)}\n`;
const updatesOf = (read: ReturnType<PiHistory["read"]>): Update[] => (read.ok ? read.updates : []);
const kinds = (updates: Update[]): string[] =>
  updates.map((update) => String(update["sessionUpdate"]));
const texts = (updates: Update[], kind: string): string[] =>
  updates
    .filter((update) => update["sessionUpdate"] === kind)
    .map((update) => (update["content"] as { text: string }).text);

const user = (text: string): Entry => ({
  type: "message",
  message: { role: "user", content: text, timestamp: 1 },
});
const reply = (text: string): Entry => ({
  type: "message",
  message: { role: "assistant", content: [{ type: "text", text }], timestamp: 2 },
});
/** An assistant message calling `read`, and the result pi files behind it. */
const TOOL_STEP: Entry[] = [
  {
    type: "message",
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "look first" },
        { type: "toolCall", id: "call_1", name: "read", arguments: { path: "a.ts" } },
      ],
      timestamp: 2,
    },
  },
  {
    type: "message",
    message: {
      role: "toolResult",
      toolCallId: "call_1",
      toolName: "read",
      content: [{ type: "text", text: "file body" }],
      isError: false,
      timestamp: 3,
    },
  },
];

/** Where pi files a session of `CWD`; created. */
function sessionDir(): string {
  const dir = sessionLocations(CWD, ENV)[0].dir;
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Write a session file from its lines verbatim. */
function writeLines(lines: string[]): string {
  const file = path.join(sessionDir(), `2026-12-13T10-00-00-000Z_${SESSION}.jsonl`);
  writeFileSync(file, lines.join(""));
  return file;
}

/** File `entries` as one conversation — a version-3 header, then every entry linked to the one before it. */
function fileConversation(entries: Entry[]): { file: string; entries: Entry[] } {
  let parent: string | null = null;
  const linked = entries.map((entry, n) => {
    const full: Entry = { ...entry, id: `e${n + 1}`, parentId: parent };
    parent = full["id"] as string;
    return full;
  });
  const file = writeLines([
    line({
      type: "session",
      version: 3,
      id: SESSION,
      timestamp: "2026-12-13T10:00:00.000Z",
      cwd: CWD,
    }),
    ...linked.map(line),
  ]);
  return { file, entries: linked };
}

const history = (options: { readFile?: (file: string) => string } = {}): PiHistory =>
  new PiHistory({ cwd: CWD, env: ENV, ...options });

// The hermetic HOME is one temp dir for the whole file: every test starts with
// pi's store empty.
beforeEach(() => {
  rmSync(path.join(homedir(), ".pi"), { recursive: true, force: true });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("PiHistory", () => {
  it("answers the frames the adapter's own replay builds from the same entries", () => {
    const { entries } = fileConversation([user("list the files"), ...TOOL_STEP, reply("done")]);
    const read = history().read(SESSION);
    expect(read).toEqual({
      ok: true,
      updates: replayMessages(branchEntries({ entries, leafId: "e4" }), { cursors: true }),
      read: 4,
    });
    const updates = updatesOf(read);
    // User text, one thought chunk, a tool call WITH its arguments then its
    // result, the reply; a user row under its entry id, a fork cursor behind it.
    expect(kinds(updates)).toEqual([
      "user_message_chunk",
      "cursor_update",
      "agent_thought_chunk",
      "tool_call",
      "tool_call_update",
      "agent_message_chunk",
    ]);
    expect(updates[0]).toMatchObject({ messageId: "e1", content: { text: "list the files" } });
    expect(updates[1]).toMatchObject({
      cursorId: "after:e1",
      anchor: { type: "user_message", messageId: "e1", position: "after" },
    });
    expect(updates[3]).toMatchObject({
      toolCallId: "call_1",
      name: "read",
      rawInput: { path: "a.ts" },
    });
    expect(updates[4]).toMatchObject({
      toolCallId: "call_1",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: "file body" } }],
    });
  });

  it("reads the active branch: entries off the path from the file's last entry are left out", () => {
    // Two turns, then a branch away from the second turn's reply: the leaf is
    // the last entry written, so that abandoned reply is on no path.
    writeLines([
      line({ type: "session", version: 3, id: SESSION, cwd: CWD }),
      line({ ...user("one"), id: "u1", parentId: null }),
      line({ ...reply("first"), id: "a1", parentId: "u1" }),
      line({ ...user("two"), id: "u2", parentId: "a1" }),
      line({ ...reply("abandoned"), id: "a2", parentId: "u2" }),
      line({ type: "branch_summary", id: "b1", parentId: "u2", fromId: "a2" }),
      line({ ...reply("the other way"), id: "a3", parentId: "b1" }),
    ]);
    const updates = updatesOf(history().read(SESSION));
    expect(texts(updates, "user_message_chunk")).toEqual(["one", "two"]);
    expect(texts(updates, "agent_message_chunk")).toEqual(["first", "the other way"]);
  });

  it("answers missing while pi has written no file for the session", () => {
    sessionDir();
    expect(history().read(SESSION)).toEqual({ ok: false, reason: "missing" });
    fileConversation([user("hello")]);
    expect(history().read(SESSION).ok).toBe(true);
  });

  it("does not read a version-1 file: pi assigns its entry ids when it loads it", () => {
    // pi's linear layout — no ids, so no branch to walk. pi itself rewrites
    // the file on load; until then the conversation is the upstream's to replay.
    writeLines([
      line({ type: "session", version: 1, id: SESSION, cwd: CWD }),
      line(user("hello")),
      line(reply("hi")),
    ]);
    const said: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      said.push(String(chunk));
      return true;
    });
    const store = history();
    expect(store.read(SESSION)).toMatchObject({ ok: false, reason: "unreadable" });
    expect(store.read(SESSION)).toMatchObject({ ok: false, reason: "unreadable" });
    // Said once, not on every attach.
    expect(
      said.filter((text) => text.includes("pi history of 0192f0af is unreadable")),
    ).toHaveLength(1);
  });

  it("leaves out a line pi is still writing", () => {
    const { file } = fileConversation([user("one"), reply("first")]);
    appendFileSync(
      file,
      '{"type":"message","id":"e3","parentId":"e2","message":{"role":"user","content":"still co',
    );
    const read = history().read(SESSION);
    expect(read).toMatchObject({ ok: true, read: 2 });
    expect(texts(updatesOf(read), "agent_message_chunk")).toEqual(["first"]);
  });

  it("reuses the last read while the file is unchanged, and reads again once pi appended", () => {
    const { file } = fileConversation([user("one"), reply("first")]);
    const store = history();
    expect(store.read(SESSION)).toMatchObject({ ok: true, read: 2 });
    expect(store.read(SESSION)).toMatchObject({ ok: true, read: 0 });

    appendFileSync(file, line({ ...user("two"), id: "e3", parentId: "e2" }));
    const grown = store.read(SESSION);
    expect(grown).toMatchObject({ ok: true, read: 3 });
    expect(texts(updatesOf(grown), "user_message_chunk")).toEqual(["one", "two"]);

    // A conversation the relay forgot is read from its file again.
    store.forget(SESSION);
    expect(store.read(SESSION)).toMatchObject({ ok: true, read: 3 });
  });

  it("keeps a bounded number of views, the one loaded longest ago the first to go", () => {
    // Nine conversations, one message each: one more view than the reader keeps.
    const ids = Array.from(
      { length: 9 },
      (_, n) => `0192f0af-1234-7000-8000-${String(n).padStart(12, "0")}`,
    );
    for (const [n, id] of ids.entries()) {
      writeFileSync(
        path.join(sessionDir(), `2026-12-13T10-00-00-000Z_${id}.jsonl`),
        [
          line({ type: "session", version: 3, id, cwd: CWD }),
          line({
            type: "message",
            id: "e1",
            parentId: null,
            message: { role: "user", content: `question ${n}`, timestamp: 1 },
          }),
        ].join(""),
      );
    }
    const store = history();
    for (const id of ids) expect(store.read(id)).toMatchObject({ ok: true, read: 1 });
    // Eight views stand: the ninth's read turned out the first conversation's.
    expect(store.read(ids[0])).toMatchObject({ ok: true, read: 1 });
    // That read turned out the second's in its turn, while the third's —
    // loaded later — still stands.
    expect(store.read(ids[2])).toMatchObject({ ok: true, read: 0 });
    expect(store.read(ids[1])).toMatchObject({ ok: true, read: 1 });
    for (const id of ids.slice(3)) expect(store.read(id)).toMatchObject({ ok: true, read: 0 });
  });

  it("reads a file again, once, when pi appended under the read", () => {
    fileConversation([user("one"), reply("first")]);
    // The first read hands back what the file held; pi appends a message
    // before the store's stamp is taken again.
    const readFile = vi.fn((target: string) => {
      const text = readFileSync(target, "utf8");
      if (readFile.mock.calls.length === 1) {
        appendFileSync(target, line({ ...reply("second"), id: "e3", parentId: "e2" }));
      }
      return text;
    });
    const store = history({ readFile });
    const read = store.read(SESSION);
    expect(readFile).toHaveBeenCalledTimes(2);
    expect(read).toMatchObject({ ok: true, read: 3 });
    expect(texts(updatesOf(read), "agent_message_chunk")).toEqual(["first", "second"]);
    // The second read found the file at rest, so its view is the one kept.
    expect(store.read(SESSION)).toMatchObject({ ok: true, read: 0 });
  });
});
