/**
 * Session bookkeeping of the Relay Bridge (ADR-0040): listing, resume with a
 * per-connection replay, close, archive, the capability-gated rename / delete
 * / fork, and the `RemoteBridgeTarget` hooks the remote layer reads.
 */

import { isArchivedSession, setSessionArchived } from "../src/archive-store.js";
import { clearClosedSessionIds, isClosedSessionId } from "../src/closed-sessions.js";
import type { UpstreamResult } from "../src/relay/upstream.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  answer,
  BARE_CAPS,
  connect,
  type FakeUpstream,
  hold,
  newSession,
  PROFILE,
  refuse,
  startRelay,
  until,
  WORKSPACE,
} from "./relay-helpers.js";
import type { TestClient } from "./v2-helpers.js";

/** The relay under test serves this engine: its records live under this key. */
const KIND = PROFILE.kind;

const text = (value: string): Array<Record<string, unknown>> => [{ type: "text", text: value }];
const chunk = (value: string): Record<string, unknown> => ({
  sessionUpdate: "agent_message_chunk",
  content: { type: "text", text: value },
});

/** Hold every `session/load` upstream until the test releases it, in order. */
function holdLoads(upstream: FakeUpstream): Array<(result: UpstreamResult) => void> {
  const releases: Array<(result: UpstreamResult) => void> = [];
  upstream.responders.set(
    "session/load",
    () =>
      new Promise<UpstreamResult>((resolve) => {
        releases.push((result) => resolve(result));
      }),
  );
  return releases;
}

const T1 = "2026-11-01T00:00:00.000Z";
const T2 = "2026-11-15T00:00:00.000Z";
const T3 = "2026-11-30T00:00:00.000Z";
const LIST = [
  { sessionId: "old", cwd: WORKSPACE, title: "Old", updatedAt: T1 },
  { sessionId: "new", cwd: WORKSPACE, title: "New", updatedAt: T3 },
  { sessionId: "mid", cwd: WORKSPACE, updatedAt: T2 },
];

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

const CLOSED_IDS = ["old", "new", "mid", "a1", "d1"];

afterEach(() => {
  for (const sid of ["old", "new", "mid", "a1"]) setSessionArchived(sid, false, KIND);
  clearClosedSessionIds(CLOSED_IDS, KIND);
  vi.restoreAllMocks();
});

describe("session/list (relay face)", () => {
  it("asks the upstream for the bridge's workspace only, newest first", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    answer(upstream, "session/list", { sessions: LIST });

    const response = await client.request("session/list", { cwd: "/somewhere/else" });
    expect(response.error).toBeUndefined();
    expect(upstream.paramsOf("session/list")).toEqual({ cwd: WORKSPACE });
    expect(response.result.sessions.map((s: { sessionId: string }) => s.sessionId)).toEqual([
      "new",
      "mid",
      "old",
    ]);
    expect(response.result.sessions[2]).toMatchObject({
      sessionId: "old",
      cwd: WORKSPACE,
      title: "Old",
      updatedAt: T1,
      archived: false,
    });
    expect(response.result.nextCursor).toBeUndefined();
  });

  it("applies the archive filter", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    answer(upstream, "session/list", { sessions: LIST });
    setSessionArchived("old", true, KIND);
    const ids = async (archived: string): Promise<string[]> =>
      (
        (await client.request("session/list", { archived })).result.sessions as Array<{
          sessionId: string;
        }>
      ).map((s) => s.sessionId);
    expect(await ids("exclude")).toEqual(["new", "mid"]);
    expect(await ids("only")).toEqual(["old"]);
    expect(await ids("include")).toEqual(["new", "mid", "old"]);
  });

  it("pages at 50 behind an opaque cursor", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    answer(upstream, "session/list", {
      sessions: Array.from({ length: 60 }, (_, i) => ({
        sessionId: `s${String(i).padStart(2, "0")}`,
        cwd: WORKSPACE,
        updatedAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
      })),
    });
    const response = await client.request("session/list", {});
    expect(response.result.sessions).toHaveLength(50);
    expect(response.result.sessions[0].sessionId).toBe("s59");
    expect(response.result.nextCursor).toBe("offset_50");

    // The cursor names the next page — each call answers a NEW slice.
    const second = await client.request("session/list", {
      cursor: response.result.nextCursor,
    });
    expect(second.error).toBeUndefined();
    expect(second.result.sessions.map((s: { sessionId: string }) => s.sessionId)).toEqual(
      Array.from({ length: 10 }, (_, i) => `s${String(9 - i).padStart(2, "0")}`),
    );
    expect(second.result.nextCursor).toBeUndefined();

    // Past the end is an empty page; a cursor this bridge did not mint is refused.
    const past = await client.request("session/list", { cursor: "offset_500" });
    expect(past.result).toEqual({ sessions: [] });
    const bogus = await client.request("session/list", { cursor: "page_2" });
    expect(bogus.error).toMatchObject({ code: -32602 });
    const empty = await client.request("session/list", { cursor: "" });
    expect(empty.error).toMatchObject({ code: -32602 });
  });

  it("lists nothing on an engine without session/list — and never asks it", async () => {
    const { relay, upstream } = await startRelay({ ok: true, result: BARE_CAPS });
    const client = await connect(relay);
    const response = await client.request("session/list", {});
    expect(response.result).toEqual({ sessions: [] });
    expect(upstream.methods()).toEqual(["initialize"]);
  });

  it("hides sessions closed on this bridge — from the list, not from the history", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    answer(upstream, "session/list", { sessions: LIST });
    const ids = async (): Promise<string[]> =>
      (
        (await client.request("session/list", { archived: "include" })).result.sessions as Array<{
          sessionId: string;
        }>
      ).map((s) => s.sessionId);
    expect(await ids()).toEqual(["new", "mid", "old"]);
    await relay.closeSession("old", { force: true });
    expect(await ids()).toEqual(["new", "mid"]);
    // The ZCode rule: the history keeps a closed conversation — it is where a
    // person reopens it from. The close refuses an automatic attach alone.
    expect(
      (await relay.listHistorySessions({ limit: 50 })).sessions.map((s) => s.sessionId),
    ).toEqual(["new", "mid", "old"]);
  });

  it("keeps an archived session in both listings — the archive's close retires it", async () => {
    // Archiving closes the conversation, and that retires it here like any
    // close. Hiding it anyway took the row from the history dialog's archived
    // filter until the relay exited (observed live 2026-12-04).
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    answer(upstream, "session/list", { sessions: LIST });
    const ids = async (archived: string): Promise<string[]> =>
      (
        (await client.request("session/list", { archived })).result.sessions as Array<{
          sessionId: string;
        }>
      ).map((s) => s.sessionId);
    expect(await ids("only")).toEqual([]);
    await relay.archiveSession("old", true);
    expect(await ids("only")).toEqual(["old"]);
    expect(await ids("exclude")).toEqual(["new", "mid"]);
    expect(
      (await relay.listHistorySessions({ limit: 50 })).sessions.map((s) => [
        s.sessionId,
        s.archived,
      ]),
    ).toEqual([
      ["new", false],
      ["mid", false],
      ["old", true],
    ]);
    // Unarchiving brings the conversation back and lifts the retirement.
    await relay.archiveSession("old", false);
    expect(await ids("exclude")).toEqual(["new", "mid", "old"]);
    expect(
      (await relay.listHistorySessions({ limit: 50 })).sessions.map((s) => s.archived),
    ).toEqual([false, false, false]);
  });

  it("keeps only its own workspace when the agent ignores cwd and answers with everything", async () => {
    // Measured live 2026-12-04: `agy acp` answers `session/list {cwd}` with
    // EVERY stored conversation — each row still names its own cwd — so a
    // project's history showed other projects' sessions.
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    answer(upstream, "session/list", {
      sessions: [
        { sessionId: "mine", cwd: WORKSPACE, updatedAt: T3 },
        { sessionId: "foreign", cwd: "/Users/dev/Elsewhere", updatedAt: T3 },
        { sessionId: "nested", cwd: `${WORKSPACE}/sub`, updatedAt: T3 },
        // An agent that filtered by itself need not repeat the directory.
        { sessionId: "bare", updatedAt: T1 },
      ],
    });
    const ids = async (): Promise<string[]> =>
      (
        (await client.request("session/list", { archived: "include" })).result.sessions as Array<{
          sessionId: string;
        }>
      ).map((s) => s.sessionId);
    expect(await ids()).toEqual(["mine", "bare"]);
    expect(
      (await relay.listHistorySessions({ limit: 50 })).sessions.map((s) => s.sessionId),
    ).toEqual(["mine", "bare"]);
    // Another project's conversation is not this bridge's to resume.
    const resumed = await client.request("session/resume", { sessionId: "foreign" });
    expect(resumed.error).toMatchObject({ code: -32602 });
    expect(upstream.methods()).not.toContain("session/load");
  });
});

describe("listHistorySessions (the hub's /sessions rows)", () => {
  it("pages newest first with a composite cursor, skipping live sessions", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    answer(upstream, "session/list", { sessions: LIST });
    await newSession(client, upstream, "new"); // live on this bridge now

    const page = await relay.listHistorySessions({ limit: 1 });
    expect(page.sessions.map((s) => s.sessionId)).toEqual(["mid"]);
    expect(page.sessions[0]).toEqual({
      sessionId: "mid",
      cwd: WORKSPACE,
      updatedAt: T2,
      archived: false,
      live: false,
      running: false,
    });
    expect(page.nextCursor).toEqual({ before: Date.parse(T2), beforeId: "mid" });

    const rest = await relay.listHistorySessions({
      limit: 1,
      before: page.nextCursor!.before,
      beforeId: page.nextCursor!.beforeId,
    });
    expect(rest.sessions.map((s) => s.sessionId)).toEqual(["old"]);
    expect(rest.nextCursor).toBeNull();

    // A page that exactly holds what is left carries no cursor.
    const whole = await relay.listHistorySessions({ limit: 2 });
    expect(whole.sessions.map((s) => s.sessionId)).toEqual(["mid", "old"]);
    expect(whole.nextCursor).toBeNull();
  });

  it("breaks a timestamp tie by session id, descending, and the cursor names both", async () => {
    const { relay, upstream } = await startRelay();
    await connect(relay);
    answer(upstream, "session/list", {
      sessions: [
        { sessionId: "bbb", cwd: WORKSPACE, updatedAt: T1 },
        { sessionId: "aaa", cwd: WORKSPACE, updatedAt: T1 },
      ],
    });
    const page = await relay.listHistorySessions({ limit: 1 });
    expect(page.sessions.map((s) => s.sessionId)).toEqual(["bbb"]);
    expect(page.nextCursor).toEqual({ before: Date.parse(T1), beforeId: "bbb" });
    const rest = await relay.listHistorySessions({
      limit: 1,
      before: Date.parse(T1),
      beforeId: "bbb",
    });
    expect(rest.sessions.map((s) => s.sessionId)).toEqual(["aaa"]);
  });

  it("answers an empty page on an engine without session/list", async () => {
    const { relay } = await startRelay({ ok: true, result: BARE_CAPS });
    expect(await relay.listHistorySessions({ limit: 50 })).toEqual({
      sessions: [],
      nextCursor: null,
    });
  });
});

describe("session/resume (relay face)", () => {
  it("loads upstream for a replay, sends the history to the replayer alone, closes it", async () => {
    const { relay, upstream } = await startRelay();
    const a = await connect(relay);
    const b = await connect(relay);
    upstream.responders.set("session/load", (params) => {
      expect(params).toMatchObject({ sessionId: "s9", cwd: WORKSPACE, mcpServers: [] });
      upstream.push("s9", {
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text: "earlier question" },
      });
      upstream.push("s9", chunk("earlier answer"));
      return { ok: true, result: { configOptions: [] } }; // this agent sends no replay_complete
    });

    const response = await a.request("session/resume", {
      sessionId: "s9",
      cwd: WORKSPACE,
      replayFrom: { type: "start" },
    });
    expect(response.error).toBeUndefined();
    expect(upstream.methods()).toContain("session/load");
    // Replay, closed by the marker, then the current snapshot: the V2 contract
    // sends one before the answer, and the answer alone implies no state.
    await until(() =>
      expect(a.updateKinds("s9")).toEqual([
        "user_message_chunk",
        "agent_message_chunk",
        "replay_complete",
        "state_update",
      ]),
    );
    expect(a.sessionUpdates("s9").at(-1)?.update).toEqual({
      sessionUpdate: "state_update",
      state: "idle",
    });
    expect(b.updateKinds("s9")).toEqual([]); // history is never broadcast

    // The window is closed: live frames fan out again.
    upstream.push("s9", chunk("live"));
    await until(() => expect(b.updateKinds("s9")).toEqual(["agent_message_chunk"]));
    expect(relay.collectSessionStatuses().map((s) => s.sessionId)).toEqual(["s9"]);
  });

  it("does not add a replay_complete the upstream already sent", async () => {
    const { relay, upstream } = await startRelay();
    const a = await connect(relay);
    upstream.responders.set("session/load", () => {
      upstream.push("s9", chunk("earlier answer"));
      upstream.push("s9", { sessionUpdate: "replay_complete" });
      return { ok: true, result: {} };
    });
    await a.request("session/resume", {
      sessionId: "s9",
      cwd: WORKSPACE,
      replayFrom: { type: "start" },
    });
    await until(() =>
      expect(a.updateKinds("s9")).toEqual([
        "agent_message_chunk",
        "replay_complete",
        "state_update",
      ]),
    );
    await sleep(20);
    expect(a.updateKinds("s9")).toEqual(["agent_message_chunk", "replay_complete", "state_update"]);
  });

  it("prefers session/resume when no replay is asked, and attaches without a second round trip", async () => {
    const { relay, upstream } = await startRelay();
    const a = await connect(relay);
    answer(upstream, "session/resume", {});

    const first = await a.request("session/resume", { sessionId: "s9", cwd: WORKSPACE });
    expect(first.error).toBeUndefined();
    expect(upstream.methods()).toContain("session/resume");
    expect(upstream.methods()).not.toContain("session/load");
    // No history was asked; the snapshot still precedes the answer.
    expect(a.sessionUpdates("s9").map((p) => p.update)).toEqual([
      { sessionUpdate: "state_update", state: "idle" },
    ]);
    expect(relay.collectSessionStatuses().map((s) => s.sessionId)).toEqual(["s9"]);

    const b = await connect(relay);
    const second = await b.request("session/resume", { sessionId: "s9", cwd: WORKSPACE });
    expect(second.error).toBeUndefined();
    expect(upstream.methods().filter((m) => m === "session/resume")).toHaveLength(1);
    expect(b.updateKinds("s9")).toEqual(["state_update"]);
  });

  it("tells a client attaching mid-turn that the turn runs", async () => {
    const { relay, upstream } = await startRelay();
    const a = await connect(relay);
    const sid = await newSession(a, upstream, "s8");
    const release = hold(upstream, "session/prompt");
    await a.request("session/prompt", { sessionId: sid, prompt: text("long") });
    await until(() => expect(upstream.methods()).toContain("session/prompt"));

    // A plain attach opens nothing upstream, and the answer alone would say
    // nothing about the turn: V2 clients read progress from snapshots alone,
    // so the late joiner learns the phase from the one before the answer.
    const b = await connect(relay);
    const resumed = await b.request("session/resume", { sessionId: sid, cwd: WORKSPACE });
    expect(resumed.error).toBeUndefined();
    expect(upstream.methods()).not.toContain("session/resume");
    await until(() => expect(b.updateKinds(sid)).toEqual(["state_update"]));
    expect(b.sessionUpdates(sid)[0]?.update).toEqual({
      sessionUpdate: "state_update",
      state: "running",
    });

    // The turn's end then reaches the late joiner like everyone else's.
    release({ ok: true, result: { stopReason: "end_turn" } });
    await until(() => expect(b.updateKinds(sid)).toEqual(["state_update", "state_update"]));
    expect(b.sessionUpdates(sid)[1]?.update).toMatchObject({
      sessionUpdate: "state_update",
      state: "idle",
      stopReason: "end_turn",
    });
    await until(() => expect(relay.busy()).toBe(false));
  });

  it("re-opens a session this bridge closed", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const sid = await newSession(client, upstream, "c4");
    const commands = (name: string) => [{ name, description: name }];
    const announce = (name: string) =>
      upstream.push(sid, {
        sessionUpdate: "available_commands_update",
        availableCommands: commands(name),
      });
    announce("old");
    await relay.closeSession(sid, { force: true });
    announce("late");
    expect(relay.collectSessionStatuses()).toEqual([]);
    upstream.responders.set("session/resume", () => {
      announce("new");
      expect(relay.collectSessionStatuses()).toEqual([]);
      return { ok: true, result: {} };
    });

    const response = await client.request("session/resume", { sessionId: sid, cwd: WORKSPACE });
    expect(response.error).toBeUndefined();
    expect(response.result.availableCommands).toEqual([{ ...commands("new")[0], type: "command" }]);
    expect(upstream.methods()).toEqual([
      "initialize",
      "session/new",
      "session/close",
      "session/resume",
    ]);
    expect(relay.collectSessionStatuses().map((s) => s.sessionId)).toEqual([sid]);
  });

  it.each([undefined, null])("loads silently for state-only attach (%s)", async (replayFrom) => {
    const { relay, upstream } = await startRelay({
      ok: true,
      result: { protocolVersion: 1, agentCapabilities: { loadSession: {} } },
    });
    const client = await connect(relay);
    const other = await connect(relay);
    upstream.responders.set("session/load", () => {
      upstream.push("s9", {
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text: "earlier question" },
      });
      upstream.push("s9", chunk("earlier answer"));
      upstream.push("s9", { sessionUpdate: "state_update", state: "requires_action" });
      upstream.push("s9", { sessionUpdate: "session_info_update", title: "Stored title" });
      if (replayFrom === null) {
        upstream.push("s9", { sessionUpdate: "replay_complete" });
        upstream.push("s9", chunk("live after replay"));
      }
      return { ok: true, result: {} };
    });
    const response = await client.request("session/resume", {
      sessionId: "s9",
      cwd: WORKSPACE,
      replayFrom,
    });
    expect(response.error).toBeUndefined();
    expect(upstream.methods()).toEqual(["initialize", "session/load"]);
    const live = replayFrom === null ? [chunk("live after replay")] : [];
    expect(client.sessionUpdates("s9").map((entry) => entry.update)).toEqual([
      { sessionUpdate: "session_info_update", title: "Stored title" },
      ...live,
      { sessionUpdate: "state_update", state: "requires_action" },
    ]);
    expect(other.sessionUpdates("s9").map((entry) => entry.update)).toEqual(live);
    expect((await relay.exportTranscript("s9"))?.entries.slice(0, 2)).toMatchObject([
      { role: "user", text: "earlier question" },
      { role: "assistant", text: expect.stringMatching(/^earlier answer/) },
    ]);
  });

  it("does not publish captured metadata or staged live updates on a refused state-only load", async () => {
    const { relay, upstream } = await startRelay({
      ok: true,
      result: { protocolVersion: 1, agentCapabilities: { loadSession: {} } },
    });
    const client = await connect(relay);
    const other = await connect(relay);
    const releases = holdLoads(upstream);
    const pending = client.request("session/resume", { sessionId: "s9", cwd: WORKSPACE });
    await until(() => expect(releases).toHaveLength(1));
    const live = chunk("live after replay");
    upstream.push("s9", { sessionUpdate: "session_info_update", title: "Unconfirmed title" });
    upstream.push("s9", { sessionUpdate: "replay_complete" });
    upstream.push("s9", live);
    await until(() =>
      expect(other.sessionUpdates("s9").map((entry) => entry.update)).toEqual([live]),
    );
    releases[0]({ ok: false, error: { code: -32000, message: "load refused" } });
    expect((await pending).error).toMatchObject({ code: -32000 });
    expect(client.updateKinds("s9")).toEqual([]);
  });

  it.each([{ type: "after", cursorId: "earlier" }, { type: "bogus" }])(
    "rejects unsupported replay cursors (%j) before opening a session",
    async (replayFrom) => {
      const { relay, upstream } = await startRelay();
      const client = await connect(relay);
      const response = await client.request("session/resume", {
        sessionId: "s9",
        cwd: WORKSPACE,
        replayFrom,
      });
      expect(response.error).toMatchObject({ code: -32602 });
      expect(upstream.methods()).toEqual(["initialize"]);
      expect(relay.collectSessionStatuses()).toEqual([]);
    },
  );

  it("refuses explicit replay without a history source on a resume-only engine", async () => {
    const { relay, upstream } = await startRelay({
      ok: true,
      result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } },
    });
    const client = await connect(relay);
    const params = { sessionId: "s9", cwd: WORKSPACE };
    const response = await client.request("session/resume", {
      ...params,
      replayFrom: { type: "start" },
    });
    expect(response.error).toMatchObject({ code: -32601 });
    expect(upstream.methods()).toEqual(["initialize"]);
    expect(client.updateKinds("s9")).toEqual([]);
    expect((await client.request("session/resume", params)).error).toBeUndefined();
    expect(upstream.methods()).toEqual(["initialize", "session/resume"]);
  });

  it("refuses with -32601 on an engine that can neither resume nor load", async () => {
    const { relay, upstream } = await startRelay({ ok: true, result: BARE_CAPS });
    const client = await connect(relay);
    const response = await client.request("session/resume", { sessionId: "s9", cwd: WORKSPACE });
    expect(response.error).toMatchObject({ code: -32601 });
    expect(upstream.methods()).toEqual(["initialize"]);
  });

  it("surfaces a refused replay, leaves the session as it was and releases the window", async () => {
    const { relay, upstream } = await startRelay();
    const a = await connect(relay);
    const b = await connect(relay);
    upstream.responders.set("session/load", () => {
      // Half a replay before the agent gives up.
      upstream.push("s9", chunk("partial"));
      return { ok: false, error: { code: -32002, message: "Session not found" } };
    });

    const response = await a.request("session/resume", {
      sessionId: "s9",
      cwd: WORKSPACE,
      replayFrom: { type: "start" },
    });
    expect(response.error).toMatchObject({ code: -32002, message: "Session not found" });
    expect(a.updateKinds("s9")).toEqual(["agent_message_chunk"]); // the partial replay
    expect(b.updateKinds("s9")).toEqual([]);
    // The refused resume left nothing live behind, and the window is closed:
    // the next frame is an ordinary live one and fans out.
    expect(relay.collectSessionStatuses()).toEqual([]);
    upstream.push("s9", chunk("after"));
    await until(() => expect(b.updateKinds("s9")).toEqual(["agent_message_chunk"]));

    // A session this bridge had closed stays closed through a refused replay.
    const sid = await newSession(a, upstream, "c5");
    await relay.closeSession(sid, { force: true });
    const again = await a.request("session/resume", {
      sessionId: sid,
      cwd: WORKSPACE,
      replayFrom: { type: "start" },
    });
    expect(again.error).toMatchObject({ code: -32002 });
    expect(relay.collectSessionStatuses().map((s) => s.sessionId)).not.toContain(sid);
  });

  it("a load that throws leaves the asking connection no holder of an open session", async () => {
    const { relay, upstream } = await startRelay();
    const a = await connect(relay);
    const b = await connect(relay);
    const sid = await newSession(a, upstream, "t7");
    upstream.responders.set("session/load", () => {
      throw new Error("transport exploded");
    });

    // A second client asks for the history of a session the bridge holds,
    // and the agent's transport dies under the request.
    const response = await b.request("session/resume", {
      sessionId: sid,
      cwd: WORKSPACE,
      replayFrom: { type: "start" },
    });
    // A plain error's text stays off the wire: the client reads "Internal error".
    expect(response.error).toMatchObject({ code: -32603 });

    // Its request established nothing: when the real holder closes the
    // conversation, nobody else holds it — the session retires.
    const closed = await a.request("session/close", { sessionId: sid });
    expect(closed.result).toMatchObject({ _meta: { zcode: { retired: true } } });
    expect(relay.collectSessionStatuses()).toEqual([]);
  });

  it("returns a refused idle replay when no store can supply it and restores the view", async () => {
    const { relay, upstream } = await startRelay();
    const owner = await connect(relay);
    const joiner = await connect(relay);
    const sessionId = await newSession(owner, upstream, "s-refused-idle");
    const error = { code: -32000, message: "session already active" };
    refuse(upstream, "session/load", error);
    const response = await joiner.request("session/resume", {
      sessionId,
      cwd: WORKSPACE,
      replayFrom: { type: "start" },
    });
    expect(response.error).toMatchObject(error);
    expect(joiner.updateKinds(sessionId)).toEqual([]);
    const closed = await owner.request("session/close", { sessionId });
    expect(closed.result).toMatchObject({ _meta: { zcode: { retired: true } } });
  });

  it("never opens over a running prompt: the client attaches to the live view and is told why", async () => {
    const { relay, upstream } = await startRelay();
    const a = await connect(relay);
    const b = await connect(relay);
    const sid = await newSession(a, upstream, "s7");
    const releases: Array<(result: UpstreamResult) => void> = [];
    upstream.responders.set(
      "session/prompt",
      () =>
        new Promise<UpstreamResult>((resolve) => {
          releases.push((result) => resolve(result));
        }),
    );
    await a.request("session/prompt", { sessionId: sid, prompt: text("long") });
    await until(() => expect(upstream.methods()).toContain("session/prompt"));

    const resume = () =>
      b.request("session/resume", {
        sessionId: sid,
        cwd: WORKSPACE,
        replayFrom: { type: "start" },
      });
    const response = await resume();
    expect(response.error).toBeUndefined();
    // A load now would stream the history on the live turn's own stream.
    expect(upstream.methods()).not.toContain("session/load");
    await until(() => expect(b.updateKinds(sid)).toContain("notice"));
    // The turn's frames reached the other connection too (live traffic fans
    // out); the explanation is the asking connection's alone. The snapshot
    // that closes the resume says what the client missed: the turn runs.
    expect(b.updateKinds(sid)).toEqual(["user_message", "state_update", "notice", "state_update"]);
    expect(b.sessionUpdates(sid)[2]?.update).toMatchObject({
      severity: "info",
      title: "History not replayed",
    });
    expect(b.sessionUpdates(sid)[3]?.update).toEqual({
      sessionUpdate: "state_update",
      state: "running",
    });
    expect(a.sessionUpdates(sid).filter((p) => p.update.sessionUpdate === "notice")).toEqual([]);
    upstream.push(sid, chunk("live"));
    await until(() => expect(a.updateKinds(sid).at(-1)).toBe("agent_message_chunk"));
    expect(b.updateKinds(sid).at(-1)).toBe("agent_message_chunk");

    // Once the turn ended, the same request replays.
    releases[0]({ ok: true, result: { stopReason: "end_turn" } });
    await until(() => expect(relay.busy()).toBe(false));
    upstream.responders.set("session/load", () => {
      upstream.push(sid, chunk("earlier answer"));
      return { ok: true, result: {} };
    });
    expect((await resume()).error).toBeUndefined();
    await until(() =>
      expect(b.updateKinds(sid).slice(-3)).toEqual([
        "agent_message_chunk",
        "replay_complete",
        "state_update",
      ]),
    );
  });

  it("a relay-made update is never captured by a replay window", async () => {
    const { relay, upstream } = await startRelay();
    const a = await connect(relay);
    const b = await connect(relay);
    answer(upstream, "session/list", { sessions: LIST });
    await b.request("session/list", {});
    const releases = holdLoads(upstream);

    const replaying = a.request("session/resume", {
      sessionId: "new",
      cwd: WORKSPACE,
      replayFrom: { type: "start" },
    });
    await until(() => expect(releases).toHaveLength(1));
    expect(relay.busy()).toBe(true); // a replay in flight is work in flight
    upstream.push("new", chunk("history"));

    // Another connection's unarchive is the relay's own frame: everyone's.
    const unarchived = await b.request("session/unarchive", { sessionId: "new" });
    expect(unarchived.error).toBeUndefined();
    await until(() => expect(b.updateKinds("new")).toEqual(["session_info_update"]));
    // The replayer gets its history AND the live frame; the other never the history.
    await until(() =>
      expect(a.updateKinds("new")).toEqual(["agent_message_chunk", "session_info_update"]),
    );

    releases[0]({ ok: true, result: {} });
    await replaying;
    await until(() =>
      expect(a.updateKinds("new").slice(-2)).toEqual(["replay_complete", "state_update"]),
    );
    await sleep(20);
    expect(b.updateKinds("new")).toEqual(["session_info_update"]);
    expect(relay.busy()).toBe(false);
  });

  it("a prompt submitted during a replay waits for it, then runs", async () => {
    const { relay, upstream } = await startRelay();
    const a = await connect(relay);
    answer(upstream, "session/list", { sessions: LIST });
    await a.request("session/list", {});
    const releases = holdLoads(upstream);
    const replaying = a.request("session/resume", {
      sessionId: "new",
      cwd: WORKSPACE,
      replayFrom: { type: "start" },
    });
    await until(() => expect(releases).toHaveLength(1));
    upstream.push("new", chunk("history"));

    const prompted = await a.request("session/prompt", {
      sessionId: "new",
      prompt: text("now"),
    });
    expect(prompted.result).toMatchObject({ _meta: { zcode: { delivery: "started" } } });
    await sleep(40);
    // Nothing leaves for the upstream while the window is open.
    expect(upstream.methods()).not.toContain("session/prompt");
    expect(a.updateKinds("new")).toEqual(["agent_message_chunk"]);

    releases[0]({ ok: true, result: {} });
    await replaying;
    await until(() => expect(upstream.methods()).toContain("session/prompt"));
    // History first, closed by replay_complete, then the resume's own
    // snapshot; then the turn, from its first frame.
    await until(() =>
      expect(a.updateKinds("new").slice(0, 5)).toEqual([
        "agent_message_chunk",
        "replay_complete",
        "state_update",
        "user_message",
        "state_update",
      ]),
    );
  });

  it("serves two replayers one after another", async () => {
    const { relay, upstream } = await startRelay();
    const a = await connect(relay);
    const c = await connect(relay);
    answer(upstream, "session/list", { sessions: LIST });
    const releases = holdLoads(upstream);
    const resume = (client: TestClient) =>
      client.request("session/resume", {
        sessionId: "new",
        cwd: WORKSPACE,
        replayFrom: { type: "start" },
      });

    const first = resume(a);
    const second = resume(c);
    await until(() => expect(releases).toHaveLength(1));
    await sleep(40);
    expect(releases).toHaveLength(1); // the second load waits for the first window
    upstream.push("new", chunk("first history"));
    releases[0]({ ok: true, result: {} });
    await first;
    await until(() => expect(releases).toHaveLength(2));
    upstream.push("new", chunk("second history"));
    releases[1]({ ok: true, result: {} });
    await second;

    // Each got its own whole replay, closed by the relay, and its own snapshot.
    await until(() =>
      expect(a.updateKinds("new")).toEqual([
        "agent_message_chunk",
        "replay_complete",
        "state_update",
      ]),
    );
    expect(c.updateKinds("new")).toEqual([
      "agent_message_chunk",
      "replay_complete",
      "state_update",
    ]);
  });

  it("rejects a timed-out waiter without replacing the in-flight replay", async () => {
    const { relay, upstream } = await startRelay();
    const owner = await connect(relay);
    const waiter = await connect(relay);
    const releases = holdLoads(upstream);
    const params = { sessionId: "new", cwd: WORKSPACE, replayFrom: { type: "start" } };
    const ownerId = 100;
    await owner.send({ jsonrpc: "2.0", id: ownerId, method: "session/resume", params });
    await until(() => expect(releases).toHaveLength(1));
    const now = vi.spyOn(Date, "now").mockReturnValue(0);
    try {
      const pendingWaiter = waiter.request("session/resume", params);
      await until(() => expect(now).toHaveBeenCalled());
      now.mockReturnValue(64_000);
      const refused = await pendingWaiter;
      expect(refused.error).toMatchObject({
        code: -32603,
        message: expect.stringContaining("timed out"),
      });
      expect(releases).toHaveLength(1);
      upstream.push("new", chunk("history still belongs to the owner"));
    } finally {
      now.mockRestore();
      for (const release of releases) release({ ok: true, result: {} });
    }
    await until(() =>
      expect(owner.received.find((message) => message.id === ownerId)).toMatchObject({
        result: {},
      }),
    );
    expect(owner.updateKinds("new")).toEqual([
      "agent_message_chunk",
      "replay_complete",
      "state_update",
    ]);
    expect(waiter.updateKinds("new")).toEqual([]);
  });

  it("the upstream's own replay_complete ends the capture: what follows it is live", async () => {
    const { relay, upstream } = await startRelay();
    const a = await connect(relay);
    const b = await connect(relay);
    answer(upstream, "session/list", { sessions: LIST });
    await a.request("session/list", {});
    const releases = holdLoads(upstream);
    const replaying = a.request("session/resume", {
      sessionId: "new",
      cwd: WORKSPACE,
      replayFrom: { type: "start" },
    });
    await until(() => expect(releases).toHaveLength(1));
    upstream.push("new", chunk("history"));
    upstream.push("new", { sessionUpdate: "replay_complete" });
    // The load is still in flight, but the history ended: a live frame is everyone's.
    upstream.push("new", chunk("live"));
    await until(() => expect(b.updateKinds("new")).toEqual(["agent_message_chunk"]));
    expect(a.updateKinds("new")).toEqual([
      "agent_message_chunk",
      "replay_complete",
      "agent_message_chunk",
    ]);

    releases[0]({ ok: true, result: {} });
    await replaying;
    await sleep(20);
    // The upstream said it: the relay adds no second replay_complete.
    expect(a.updateKinds("new")).toEqual([
      "agent_message_chunk",
      "replay_complete",
      "agent_message_chunk",
      "state_update",
    ]);
  });

  it("a replay_complete that arrives outside a window is not remembered", async () => {
    const { relay, upstream } = await startRelay();
    const a = await connect(relay);
    // No window: an ordinary live frame, which says nothing about the next replay.
    upstream.push("new", { sessionUpdate: "replay_complete" });
    await until(() => expect(a.updateKinds("new")).toEqual(["replay_complete"]));
    answer(upstream, "session/load", {}); // this agent sends none of its own
    await a.request("session/resume", {
      sessionId: "new",
      cwd: WORKSPACE,
      replayFrom: { type: "start" },
    });
    await until(() =>
      expect(a.updateKinds("new")).toEqual(["replay_complete", "replay_complete", "state_update"]),
    );
  });
});

describe("session/close (relay face)", () => {
  it("ends the last holder's view, tells the upstream and retires the session", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const sid = await newSession(client, upstream, "c1");

    const response = await client.request("session/close", { sessionId: sid });
    expect(response.result).toMatchObject({ _meta: { zcode: { retired: true } } });
    expect(upstream.paramsOf("session/close")).toEqual({ sessionId: sid });
    expect(relay.collectSessionStatuses()).toEqual([]);

    // A frame the upstream still sends for it reaches nobody and resurrects nothing.
    upstream.push(sid, chunk("late"));
    await sleep(20);
    expect(client.updateKinds(sid)).toEqual([]);
    expect(relay.collectSessionStatuses()).toEqual([]);
    // And it stays closed to prompts until something opens it again.
    const refused = await client.request("session/prompt", {
      sessionId: sid,
      prompt: text("x"),
    });
    expect(refused.error).toMatchObject({ code: -32002 });
  });

  it("keeps the conversation working while another connection still holds it", async () => {
    const { relay, upstream } = await startRelay();
    const a = await connect(relay);
    const b = await connect(relay);
    const sid = await newSession(a, upstream, "c2");
    await b.request("session/resume", { sessionId: sid, cwd: WORKSPACE });

    const response = await a.request("session/close", { sessionId: sid });
    expect(response.result).toEqual({});
    expect(upstream.methods()).not.toContain("session/close");
    expect(relay.collectSessionStatuses().map((s) => s.sessionId)).toEqual([sid]);

    upstream.push(sid, chunk("still running"));
    await until(() => expect(b.updateKinds(sid)).toContain("agent_message_chunk"));
    expect(a.updateKinds(sid)).toEqual([]);

    const last = await b.request("session/close", { sessionId: sid });
    expect(last.result).toMatchObject({ _meta: { zcode: { retired: true } } });
    expect(upstream.methods()).toContain("session/close");
    expect(relay.collectSessionStatuses()).toEqual([]);
  });

  it("closing an unknown session succeeds without touching the upstream", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const response = await client.request("session/close", { sessionId: "nope" });
    expect(response.result).toEqual({});
    expect(upstream.methods()).toEqual(["initialize"]);
  });

  it("skips the upstream close on an engine that lacks it", async () => {
    const { relay, upstream } = await startRelay({
      ok: true,
      result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } },
    });
    const client = await connect(relay);
    answer(upstream, "session/resume", {});
    await client.request("session/resume", { sessionId: "c3", cwd: WORKSPACE });
    expect(relay.collectSessionStatuses().map((s) => s.sessionId)).toEqual(["c3"]);

    const response = await client.request("session/close", { sessionId: "c3" });
    expect(response.result).toMatchObject({ _meta: { zcode: { retired: true } } });
    expect(upstream.methods()).not.toContain("session/close");
    expect(relay.collectSessionStatuses()).toEqual([]);
  });
});

describe("session/archive (relay face)", () => {
  it("announces, closes and hides the session", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const sid = await newSession(client, upstream, "a1");

    const response = await client.request("session/archive", { sessionId: sid });
    expect(response.result).toEqual({});
    expect(isArchivedSession(sid, KIND)).toBe(true);
    expect(upstream.methods()).toContain("session/close");
    expect(relay.collectSessionStatuses()).toEqual([]);
    expect(client.updateKinds(sid)).toEqual(["session_info_update"]);
    expect(client.sessionUpdates(sid)[0]?.update).toMatchObject({
      _meta: { zcode: { archived: true } },
    });
  });

  it("session/unarchive lifts the flag and announces it", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const sid = await newSession(client, upstream, "a1");
    await client.request("session/archive", { sessionId: sid });

    const response = await client.request("session/unarchive", { sessionId: sid });
    expect(response.result).toEqual({});
    expect(isArchivedSession(sid, KIND)).toBe(false);
    expect(client.sessionUpdates(sid).at(-1)?.update).toMatchObject({
      _meta: { zcode: { archived: false } },
    });
  });

  it("refuses an unknown session", async () => {
    const { relay } = await startRelay();
    const client = await connect(relay);
    const response = await client.request("session/archive", { sessionId: "nope" });
    expect(response.error).toMatchObject({ code: -32002 });
  });
});

describe("the durable close record (ADR-0006)", () => {
  /** A reconnect ladder's attach: a replay the CLIENT chose, not a human. */
  const autoResume = (client: TestClient, sessionId: string) =>
    client.request("session/resume", {
      sessionId,
      cwd: WORKSPACE,
      replayFrom: { type: "start" },
      _meta: { zcode: { intent: "auto" } },
    });

  /** An upstream whose `session/load` streams one line of history. */
  function replayHistory(upstream: FakeUpstream): void {
    upstream.responders.set("session/load", (params) => {
      const sessionId = String(params.sessionId);
      upstream.push(sessionId, chunk("earlier answer"));
      return { ok: true, result: {} }; // this agent sends no replay_complete
    });
  }

  it("a close is remembered under the engine's own key", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const sid = await newSession(client, upstream, "d1");
    await client.request("session/close", { sessionId: sid });
    expect(isClosedSessionId(sid, KIND)).toBe(true);
    // Not a ZCode session: the default key space never hears of it.
    expect(isClosedSessionId(sid)).toBe(false);
  });

  it("an automatic attach replays the history and leaves the conversation closed", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const sid = await newSession(client, upstream, "d1");
    await client.request("session/close", { sessionId: sid });
    replayHistory(upstream);

    const response = await autoResume(client, sid);
    expect(response.error).toBeUndefined();
    expect(response.result).toMatchObject({ _meta: { zcode: { sessionClosed: true } } });
    // The client asked for the history and got it…
    await until(() =>
      expect(client.updateKinds(sid)).toEqual(["agent_message_chunk", "replay_complete"]),
    );
    // …and nothing came back to life: not the listing, not the record.
    expect(relay.collectSessionStatuses()).toEqual([]);
    expect(isClosedSessionId(sid, KIND)).toBe(true);
  });

  it("a second automatic attach is still refused — the first one cleared nothing", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const sid = await newSession(client, upstream, "d1");
    await client.request("session/close", { sessionId: sid });
    replayHistory(upstream);
    await autoResume(client, sid);

    const again = await autoResume(client, sid);
    expect(again.result).toMatchObject({ _meta: { zcode: { sessionClosed: true } } });
    expect(relay.collectSessionStatuses()).toEqual([]);
  });

  it("a human's resume reopens the conversation and clears the record", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const sid = await newSession(client, upstream, "d1");
    await client.request("session/close", { sessionId: sid });
    replayHistory(upstream);

    const response = await client.request("session/resume", {
      sessionId: sid,
      cwd: WORKSPACE,
      replayFrom: { type: "start" },
    });
    expect(response.error).toBeUndefined();
    expect(response.result._meta).toBeUndefined();
    // The connection closed this conversation itself: the view still reopens
    // for the replay it asked for.
    await until(() =>
      expect(client.updateKinds(sid)).toEqual([
        "agent_message_chunk",
        "replay_complete",
        "state_update",
      ]),
    );
    expect(relay.collectSessionStatuses().map((s) => s.sessionId)).toEqual([sid]);
    expect(isClosedSessionId(sid, KIND)).toBe(false);
  });

  it("a successor bridge reads the close from the record alone", async () => {
    // The bridge that closed the conversation exits once idle; the next one
    // holds nothing in memory about it.
    const first = await startRelay();
    const c1 = await connect(first.relay);
    const sid = await newSession(c1, first.upstream, "d1");
    await c1.request("session/close", { sessionId: sid });

    const second = await startRelay();
    const c2 = await connect(second.relay);
    replayHistory(second.upstream);
    const response = await autoResume(c2, sid);
    expect(response.error).toBeUndefined();
    expect(response.result).toMatchObject({ _meta: { zcode: { sessionClosed: true } } });
    expect(second.upstream.methods()).toContain("session/load");
    await until(() => expect(c2.updateKinds(sid)).toContain("replay_complete"));
    expect(second.relay.collectSessionStatuses()).toEqual([]);
    expect(isClosedSessionId(sid, KIND)).toBe(true);
  });

  it("an automatic attach of a live conversation is no close", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const sid = await newSession(client, upstream, "d1");
    replayHistory(upstream);

    const response = await autoResume(client, sid);
    expect(response.result._meta).toBeUndefined();
    expect(relay.collectSessionStatuses().map((s) => s.sessionId)).toEqual([sid]);
  });

  it("unarchiving clears the record the archive's close wrote", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const sid = await newSession(client, upstream, "d1");
    await client.request("session/archive", { sessionId: sid });
    expect(isClosedSessionId(sid, KIND)).toBe(true);

    await client.request("session/unarchive", { sessionId: sid });
    expect(isClosedSessionId(sid, KIND)).toBe(false);
  });
});

describe("capability-gated operations", () => {
  it("set_title, delete and fork ride the upstream", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const sid = await newSession(client, upstream, "g1");

    answer(upstream, "session/set_title", {});
    const title = await client.request("session/set_title", {
      sessionId: sid,
      title: "New title",
    });
    expect(title.result).toEqual({ title: "New title" });
    expect(upstream.paramsOf("session/set_title")).toEqual({
      sessionId: sid,
      title: "New title",
    });
    expect(relay.sessionTitles.get(sid)).toBe("New title");
    answer(upstream, "session/set_title", { title: "Canonical title" });
    expect(
      (await client.request("session/set_title", { sessionId: sid, title: "Other title" })).result,
    ).toEqual({ title: "Canonical title" });
    expect(relay.sessionTitles.get(sid)).toBe("Canonical title");

    answer(upstream, "session/delete", {});
    const gone = await client.request("session/delete", { sessionId: "g-gone" });
    expect(gone.error).toBeUndefined();
    expect(upstream.paramsOf("session/delete")).toEqual({ sessionId: "g-gone" });
    // A live session is never deleted out from under a running conversation.
    const live = await client.request("session/delete", { sessionId: sid });
    expect(live.error).toMatchObject({ code: -32602 });

    answer(upstream, "session/fork", { sessionId: "g2", configOptions: [] });
    const forked = await client.request("session/fork", {
      sessionId: sid,
      cwd: WORKSPACE,
      mcpServers: [],
    });
    expect(forked.result).toMatchObject({ sessionId: "g2" });
    expect(upstream.paramsOf("session/fork")).toEqual({
      sessionId: sid,
      cwd: WORKSPACE,
      mcpServers: [],
    });
    expect(
      relay
        .collectSessionStatuses()
        .map((s) => s.sessionId)
        .sort(),
    ).toEqual(["g1", "g2"]);

    // v2's cursor rides along for an engine that announced fork cursors; the
    // upstream — not the relay — says what it names (ADR-0042).
    answer(upstream, "session/fork", { sessionId: "g3", configOptions: [] });
    const atCursor = await client.request("session/fork", {
      sessionId: sid,
      cwd: WORKSPACE,
      mcpServers: [],
      cursorId: "after:pi-entry-1",
    });
    expect(atCursor.result).toMatchObject({ sessionId: "g3" });
    expect(upstream.paramsOf("session/fork", 1)).toEqual({
      sessionId: sid,
      cwd: WORKSPACE,
      mcpServers: [],
      cursorId: "after:pi-entry-1",
    });
  });

  // An empty cursor names nothing: the fork happens at the tip, and the
  // upstream is not asked what it means (a real one rides along, above).
  it("reads an empty fork cursor as none and forks at the tip", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const sid = await newSession(client, upstream, "g1");
    answer(upstream, "session/fork", { sessionId: "g2", configOptions: [] });
    const forked = await client.request("session/fork", {
      sessionId: sid,
      cwd: WORKSPACE,
      cursorId: "",
    });
    expect(forked.result).toMatchObject({ sessionId: "g2" });
    expect(upstream.paramsOf("session/fork")).not.toHaveProperty("cursorId");
  });

  it("keeps title and delete RPC failures separate from their HTTP statuses", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const sid = await newSession(client, upstream, "g1");
    const rename = (sessionId: string) =>
      client.request("session/set_title", { sessionId, title: "T" });
    const remove = () => client.request("session/delete", { sessionId: "g-gone" });

    expect((await rename("unknown")).error).toMatchObject({
      code: -32002,
      data: { sessionId: "unknown" },
    });
    expect(upstream.methods()).not.toContain("session/set_title");
    const denied = { code: -32000, message: "Title is locked", data: { locked: true } };
    refuse(upstream, "session/set_title", denied);
    expect((await rename(sid)).error).toEqual(denied);

    const missing = { code: -32002, message: "Session not found", data: { sessionId: "g-gone" } };
    refuse(upstream, "session/delete", missing);
    expect((await remove()).error).toEqual(missing);

    for (const method of ["session/set_title", "session/delete"]) {
      upstream.responders.set(method, () => {
        throw new Error("transport closed");
      });
    }
    expect((await rename(sid)).error).toEqual({ code: -32603, message: "transport closed" });
    expect((await remove()).error).toEqual({ code: -32603, message: "transport closed" });
  });

  it("answer -32601 on an engine that does not advertise them", async () => {
    const { relay, upstream } = await startRelay({ ok: true, result: BARE_CAPS });
    const client = await connect(relay);
    for (const [method, params] of [
      ["session/set_title", { sessionId: "x", title: "t" }],
      ["session/delete", { sessionId: "x" }],
      ["session/fork", { sessionId: "x", cwd: WORKSPACE }],
    ] as const) {
      const response = await client.request(method, params);
      expect(response.error?.code, method).toBe(-32601);
    }
    expect(upstream.methods()).toEqual(["initialize"]);
  });
});

describe("RemoteBridgeTarget hooks", () => {
  it("closeSession refuses a running turn without force, and stops it with force", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const sid = await newSession(client, upstream, "h1");
    const releases: Array<(result: UpstreamResult) => void> = [];
    upstream.responders.set(
      "session/prompt",
      () =>
        new Promise<UpstreamResult>((resolve) => {
          releases.push((result) => resolve(result));
        }),
    );
    await client.request("session/prompt", { sessionId: sid, prompt: text("long") });
    await until(() => expect(releases).toHaveLength(1));
    // The agent stops the turn when told to.
    const notify = upstream.notify.bind(upstream);
    vi.spyOn(upstream, "notify").mockImplementation((method, params) => {
      notify(method, params);
      if (method === "session/cancel")
        releases[0]({ ok: true, result: { stopReason: "cancelled" } });
    });

    expect(await relay.closeSession(sid, { force: false })).toEqual({ error: "running" });
    expect(upstream.sent.filter((f) => f.method === "session/cancel")).toHaveLength(0);

    const outcome = await relay.closeSession(sid, { force: true });
    expect(outcome).toEqual({ aliases: [sid], terminate: expect.any(Object) });
    expect(upstream.sent.filter((f) => f.method === "session/cancel")).toHaveLength(1);
    expect(upstream.methods()).toContain("session/close");
    expect(relay.busy()).toBe(false);
    expect(relay.collectSessionStatuses()).toEqual([]);
  });

  it("closeSession answers unknown for a session it never saw", async () => {
    const { relay, upstream } = await startRelay();
    expect(await relay.closeSession("nope", { force: true })).toEqual({ error: "unknown" });
    expect(upstream.methods()).toEqual(["initialize"]);
  });

  it("archiveSession flips the flag, closes and reports the spelling", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const sid = await newSession(client, upstream, "a1");
    expect(await relay.archiveSession(sid, true)).toEqual({ sessionIds: [sid] });
    expect(isArchivedSession(sid, KIND)).toBe(true);
    expect(upstream.methods()).toContain("session/close");
    expect(relay.collectSessionStatuses()).toEqual([]);
    expect(await relay.archiveSession(sid, false)).toEqual({ sessionIds: [sid] });
    expect(isArchivedSession(sid, KIND)).toBe(false);
  });

  it("renameSession and deleteSession mirror the engine's answer", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const sid = await newSession(client, upstream, "h2");
    expect(await relay.renameSession!("nope", "T")).toEqual({
      ok: false,
      code: 404,
      message: "unknown session",
    });
    answer(upstream, "session/set_title", {});
    expect(await relay.renameSession!(sid, "T")).toEqual({ ok: true, title: "T" });
    refuse(upstream, "session/set_title", { code: -32603, message: "nope" });
    expect(await relay.renameSession!(sid, "T")).toEqual({
      ok: false,
      code: 502,
      message: "[-32603] nope",
    });

    answer(upstream, "session/delete", {});
    expect(await relay.deleteSession!(sid, { purge: false })).toEqual({
      code: 409,
      body: "session is live — stop or close it first",
    });
    expect(await relay.deleteSession!("h-gone", { purge: false })).toEqual({
      code: 200,
      body: { ok: true, deleted: true },
    });
    refuse(upstream, "session/delete", { code: -32002, message: "Session not found" });
    expect(await relay.deleteSession!("h-gone", { purge: false })).toEqual({
      code: 502,
      body: { ok: false, error: "[-32002] Session not found" },
    });
  });

  it("exportTranscript returns what passed through, nothing more", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const sid = await newSession(client, upstream, "h3");
    expect(await relay.exportTranscript("unseen")).toBeNull();
    upstream.push(sid, { sessionUpdate: "session_info_update", title: "Titled" });
    upstream.push(sid, chunk("a reply"));
    expect(await relay.exportTranscript(sid)).toEqual({
      backendKind: "antigravity",
      sessionId: sid,
      workspacePath: WORKSPACE,
      title: "Titled",
      entries: [{ role: "assistant", text: "a reply", timestamp: expect.any(Number) }],
      touchedFiles: [],
    });
  });

  it("busy() is true while a prompt runs or waits", async () => {
    const { relay, upstream } = await startRelay();
    const client = await connect(relay);
    const sid = await newSession(client, upstream, "h4");
    const releases: Array<(result: UpstreamResult) => void> = [];
    upstream.responders.set(
      "session/prompt",
      () =>
        new Promise<UpstreamResult>((resolve) => {
          releases.push((result) => resolve(result));
        }),
    );
    await client.request("session/prompt", { sessionId: sid, prompt: text("one") });
    await client.request("session/prompt", { sessionId: sid, prompt: text("two") });
    expect(relay.busy()).toBe(true);
    releases[0]({ ok: true, result: { stopReason: "end_turn" } });
    await until(() => expect(releases).toHaveLength(2));
    expect(relay.busy()).toBe(true); // the second one runs
    releases[1]({ ok: true, result: { stopReason: "end_turn" } });
    await until(() => expect(relay.busy()).toBe(false));
  });
});
