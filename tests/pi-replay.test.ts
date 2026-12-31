import { mkdtempSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import * as v1 from "@agentclientprotocol/sdk/unstable";
import { expect, it, onTestFinished, vi } from "vitest";

import { PiAgent } from "../src/engines/pi/agent.js";
import { PiHistory } from "../src/engines/pi/history.js";
import { PiRpcProcess } from "../src/engines/pi/rpc.js";
import * as sessions from "../src/engines/pi/sessions.js";
import { replayMessages } from "../src/engines/pi/turn.js";
import { sliceStoredBefore, sliceStoredTail } from "../src/relay/history-slice.js";
import { AcpRelayServer } from "../src/relay/server.js";
import { FakeUpstream, PROFILE, connect } from "./relay-helpers.js";

const sessionId = "pictures";
const text = (text: string) => ({ type: "text", text });
const png = { type: "image", mimeType: "image/png", data: "AAEC" };
const gif = { type: "image", mimeType: "image/gif", data: "R0lG" };
const jpeg = { type: "image", mimeType: "image/jpeg", data: "/9j/" };

function entry(id: string, parentId: string | null, role: string, content: unknown) {
  return { type: "message", id, parentId, message: { role, content } };
}

// The adapter gets this tree from get_entries. The relay reads it from disk.
const entries = [
  entry("u1", null, "user", "first"),
  entry("a1", "u1", "assistant", [text("one")]),
  entry("abandoned", "a1", "user", [{ ...png, data: "b2Zm" }]),
  entry("u2", "a1", "user", [{ ...png, uri: "file:///private", _meta: { private: true } }]),
  entry("a2", "u2", "assistant", [text("two")]),
  entry("u3", "a2", "user", [
    text("a"),
    text(""),
    text("b"),
    gif,
    { ...text("c"), private: true },
    text("d"),
    jpeg,
  ]),
  entry("a3", "u3", "assistant", [text("three")]),
];

function store() {
  const cwd = mkdtempSync(path.join(homedir(), "pi-replay-"));
  const env = { PI_CODING_AGENT_SESSION_DIR: cwd };
  const rows = [{ type: "session", version: 3, id: sessionId, cwd }, ...entries];
  writeFileSync(
    path.join(cwd, "pictures.jsonl"),
    rows.map((row) => JSON.stringify(row)).join("\n") + "\n",
  );
  return { cwd, env, history: new PiHistory({ cwd, env }) };
}

function userRow(messageId: string, content: unknown[]) {
  return [
    ...content.map((content) => ({ sessionUpdate: "user_message_chunk", messageId, content })),
    {
      sessionUpdate: "cursor_update",
      cursorId: `after:${messageId}`,
      anchor: { type: "user_message", messageId, position: "after" },
      capabilities: { fork: {} },
    },
  ];
}

function turn(messageId: string, content: unknown[], reply: string) {
  return [
    ...userRow(messageId, content),
    { sessionUpdate: "agent_message_chunk", content: text(reply) },
  ];
}

const first = turn("u1", [text("first")], "one");
const middle = turn("u2", [png], "two");
const last = turn("u3", [text("a\n\nb"), gif, text("c\nd"), jpeg], "three");

function legacyCursor(at: number, turns: number) {
  return Buffer.from(JSON.stringify({ v: 1, at, turns })).toString("base64url");
}

it.each([true, false])("loads the active pi branch over ACP v1 (cursors: %s)", async (cursors) => {
  const { cwd, env, history } = store();
  const forks: unknown[] = [];
  vi.spyOn(sessions, "findExecutable").mockReturnValue(process.execPath);
  vi.spyOn(PiRpcProcess, "launch").mockImplementation(() => {
    let id = sessionId;
    return {
      cwd,
      alive: true,
      close: async () => {},
      async request(command: Record<string, unknown>) {
        switch (command.type) {
          case "get_available_models":
            return { models: [{ provider: "test", id: "model" }] };
          case "get_entries":
            return { entries, leafId: "a3" };
          case "get_state":
            return { sessionId: id };
          case "fork":
            forks.push(command);
            id = "copy";
        }
        return {};
      },
    } as unknown as PiRpcProcess;
  });
  const pi = new PiAgent({ env, launch: () => ({ command: process.execPath, args: [], env: {} }) });
  onTestFinished(async () => {
    await pi.shutdown();
    vi.restoreAllMocks();
  });
  const updates: v1.SessionUpdate[] = [];
  const client = v1.client().onNotification("session/update", ({ params }) => {
    if (params.sessionId === sessionId) updates.push(params.update);
  });
  await client.connectWith(pi.buildApp(), async (agent) => {
    await agent.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: cursors ? { session: { cursors: {} } } : {},
    });
    const params = { sessionId, cwd, mcpServers: [] };
    await agent.request("session/load", params);
    const expected = [...first, ...middle, ...last];
    expect(updates).toEqual(expected.filter((u) => cursors || u.sessionUpdate !== "cursor_update"));
    if (cursors) {
      expect(history.read(sessionId)).toEqual({ ok: true, updates, read: entries.length });
      const cursor = updates.filter((u) => u.sessionUpdate === "cursor_update")[1];
      await agent.request("session/fork", { ...params, cursorId: cursor.cursorId });
      expect(forks).toEqual([{ type: "fork", entryId: "u3" }]);
    }
  });
});

it("pages complete pi turns through the relay's ACP v2 tail and older history", async () => {
  const { cwd, history } = store();
  const upstream = new FakeUpstream();
  const relay = new AcpRelayServer({ ...PROFILE, kind: "pi" }, cwd, async () => upstream);
  relay.history = history;
  await relay.start({ env: {} });
  const client = await connect(relay);
  onTestFinished(async () => {
    client.close();
    await relay.shutdown();
  });
  const updates = () =>
    client
      .sessionUpdates(sessionId)
      .map(({ update }) => update)
      .filter((u) => u.sessionUpdate !== "state_update");
  const tail = await client.request("session/resume", {
    sessionId,
    cwd,
    replayFrom: { type: "_zcode_tail", limit: 1 },
  });
  type Page = { replayMeta: { cursor: string } };
  const counts = { totalTurns: 3, totalMessages: 6, replayedTurns: 1, replayedMessages: 2 };
  expect(tail.result).toMatchObject({
    _meta: { zcode: { replayMeta: { ...counts, hasMore: true } } },
  });
  // Before image replay, only u1's three frames and u2's reply preceded u3.
  const stale = await client.request("_zcode/session/load_earlier", {
    sessionId,
    before: legacyCursor(4, 2),
    limit: 1,
  });
  expect(stale.error).toMatchObject({ code: -32602, message: "cursor expired" });
  expect(updates()).toEqual([...last, { sessionUpdate: "replay_complete" }]);
  let before = (tail.result as { _meta: { zcode: Page } })._meta.zcode.replayMeta.cursor;
  for (const page of [middle, first]) {
    const start = updates().length;
    const earlier = await client.request("_zcode/session/load_earlier", {
      sessionId,
      before,
      limit: 1,
    });
    expect(earlier.result).toMatchObject({ replayMeta: { ...counts, hasMore: page === middle } });
    expect(updates().slice(start)).toEqual(
      page.map((update) => ({ ...update, _meta: { zcode: { earlierPage: true } } })),
    );
    before = (earlier.result as Page).replayMeta.cursor;
  }
});

it("expires a text-only offset even when it now lands on a different turn start", () => {
  const second = turn("u2", [text("plain")], "two");
  const third = turn("u3", [text("plain")], "three");
  const captioned = turn("u1", [text("first"), png, gif], "one");
  // The old cut at 3 now loses both the cursor and the reply of the first turn.
  expect(sliceStoredBefore([...captioned, ...second], legacyCursor(3, 2), 1)).toBeNull();
  // With three images the old start of u3 (6) coincides with the new start of u2.
  const longer = turn("u1", [text("first"), png, gif, jpeg], "one");
  expect(sliceStoredBefore([...longer, ...second, ...third], legacyCursor(6, 3), 1)).toBeNull();
});

it("keeps page boundaries valid when images are appended after them, including limit zero", () => {
  expect(sliceStoredTail(first, 0).meta.cursor).toBe(legacyCursor(3, 1));
  const all = [...first, ...middle, ...last];
  expect(sliceStoredBefore(all, legacyCursor(3, 1), 1)?.updates).toEqual(first);
  const end = sliceStoredTail([...first, ...middle], 0).meta.cursor;
  const empty = sliceStoredBefore(all, end, 0)!;
  expect(empty.updates).toEqual([]);
  expect(sliceStoredBefore(all, empty.meta.cursor, 1)?.updates).toEqual(middle);
});

it("keeps the legacy page before a captioned image when empty text blocks formed a newline", () => {
  const updates = replayMessages(
    [
      entry("zero", null, "user", [text(""), text("")]),
      entry("u1", "zero", "user", "first"),
      entry("a1", "u1", "assistant", [text("one")]),
      entry("u2", "a1", "user", [text("second"), png]),
      entry("a2", "u2", "assistant", [text("two")]),
    ],
    { cursors: true },
  );
  // The old page includes the newline and its cursor, then the rest of the first turn.
  const before = legacyCursor(5, 2);
  expect(sliceStoredBefore(updates, before, 1)?.updates).toEqual([
    ...userRow("zero", [text("\n")]),
    ...first,
  ]);
  expect(sliceStoredTail(updates, 1).meta.cursor).toBe(before);
});

it("skips malformed blocks without splitting text or emitting empty rows and orphan cursors", () => {
  const invalid = [
    null,
    { type: "text", text: 1 },
    { ...png, data: "" },
    { ...gif, data: {} },
    { ...png, data: "  " },
    { ...gif, mimeType: "image/" },
    { type: "image", data: "AAEC" },
    { type: "image", uri: "https://example.invalid/image", mimeType: "image/png" },
    { ...png, mimeType: 1 },
    { ...png, mimeType: "" },
    { ...png, mimeType: "text/plain" },
  ];
  expect(
    replayMessages(
      [
        entry("bad", null, "user", invalid),
        entry("empty", "bad", "user", [text("")]),
        entry("string", "empty", "user", ""),
        { role: "user", content: [text(""), ...invalid, text("")] },
        { role: "user", content: [text("x"), ...invalid, text("y")] },
        { role: "user", content: [text(""), text(""), png, text(""), gif, text(""), text("")] },
        { role: "user", content: "legacy" },
      ],
      { cursors: true },
    ),
  ).toStrictEqual(
    [text("\n"), text("x\ny"), png, gif, text("legacy")].map((content) => ({
      sessionUpdate: "user_message_chunk",
      content,
    })),
  );
});
