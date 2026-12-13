import type { IncomingMessage, ServerResponse } from "node:http";

import { afterEach, describe, expect, it, vi } from "vitest";

import { setSessionArchived } from "../src/archive-store.js";
import { AcpRelayServer } from "../src/relay/server.js";
import type { UpstreamResult } from "../src/relay/upstream.js";
import type { BridgeHistoryPage } from "../src/remote/bridge-target.js";
import { createSessionListHandler } from "../src/remote/session-list-endpoint.js";
import {
  BARE_CAPS,
  FakeUpstream,
  PROFILE,
  WORKSPACE,
  answer,
  connect,
  connectV1,
  hold,
  newSession,
  startRelay,
  until,
} from "./relay-helpers.js";
import type { TestClient } from "./v2-helpers.js";

const LIST = "session/list";
const UPDATED_AT = "2026-12-10T00:00:00.000Z";

function row(index: number) {
  return {
    sessionId: `sid-${String(index).padStart(3, "0")}`,
    cwd: WORKSPACE,
    updatedAt: UPDATED_AT,
  };
}

const rows = Array.from({ length: 500 }, (_, i) => row(i));

function answerInPages(upstream: FakeUpstream, sessions = rows) {
  upstream.responders.set(LIST, ({ cursor }) => {
    const start = Number(cursor ?? 0);
    const end = start + 50;
    return {
      ok: true,
      result: {
        sessions: sessions.slice(start, end),
        nextCursor: end < sessions.length ? String(end) : null,
      },
    };
  });
}

function listCalls(upstream: FakeUpstream) {
  return upstream.calls.filter(({ method }) => method === LIST).map(({ params }) => params);
}

async function startReplaceableRelay() {
  const upstream = new FakeUpstream();
  const replacement = new FakeUpstream();
  const launch = vi.fn().mockResolvedValueOnce(upstream).mockResolvedValueOnce(replacement);
  const relay = new AcpRelayServer(PROFILE, WORKSPACE, launch);
  await relay.start({ env: {} });
  return { relay, upstream, replacement };
}

async function acpList(client: TestClient, params: Record<string, unknown> = {}) {
  const response = await client.request(LIST, params);
  expect(response.error).toBeUndefined();
  return response.result as { sessions: BridgeHistoryPage["sessions"]; nextCursor?: string };
}

function requestHistory(relay: AcpRelayServer, query: URLSearchParams) {
  return new Promise<{ status: number; body: string }>((resolve) => {
    let status = 200;
    createSessionListHandler(relay)(
      { method: "GET", url: `/sessions?${query}`, resume() {} } as unknown as IncomingMessage,
      {
        writeHead(code: number) {
          status = code;
        },
        end(body: string) {
          resolve({ status, body });
        },
      } as unknown as ServerResponse,
    );
  });
}

async function history(relay: AcpRelayServer, cursor?: BridgeHistoryPage["nextCursor"]) {
  const query = new URLSearchParams({ limit: "50" });
  if (cursor) {
    query.set("before", String(cursor.before));
    query.set("beforeId", cursor.beforeId);
  }
  const { status, body } = await requestHistory(relay, query);
  expect(status, body).toBe(200);
  return JSON.parse(body) as BridgeHistoryPage;
}

afterEach(() => vi.restoreAllMocks());

describe.each([
  ["V1", connectV1],
  ["V2", connect],
] as const)("direct Relay %s", (_, open) => {
  it("walks filtered and empty pages, handles an empty engine cursor, and orders 51 tied rows", async () => {
    const { relay, upstream } = await startRelay();
    const client = await open(relay);
    const foreign = { ...row(900), cwd: "/work/other", title: "other project" };
    const first51 = rows.slice(0, 51);
    let reversed = false;
    upstream.responders.set(LIST, ({ cursor }) => {
      const ordered = reversed ? [...first51].reverse() : first51;
      switch (cursor) {
        case undefined:
          return { ok: true, result: { sessions: Array(50).fill(foreign), nextCursor: "" } };
        case "":
          return { ok: true, result: { sessions: [], nextCursor: "opaque" } };
        case "opaque":
          return { ok: true, result: { sessions: ordered.slice(0, 50), nextCursor: "last" } };
        default:
          return { ok: true, result: { sessions: ordered.slice(50) } };
      }
    });

    const first = await acpList(client, { cwd: foreign.cwd });
    expect(first.sessions.map((s) => s.sessionId)).toEqual(
      first51.slice(0, 50).map((s) => s.sessionId),
    );
    expect(first.nextCursor).toBe("offset_50");
    reversed = true;
    // A fresh first page forces the second upstream order to be observed.
    const refreshed = await acpList(client);
    expect(refreshed).toEqual(first);
    const last = await acpList(client, { cursor: first.nextCursor });
    expect(last).toMatchObject({ sessions: [row(50)] });
    expect(last.nextCursor).toBeUndefined();
    const walk = [
      { cwd: WORKSPACE },
      { cwd: WORKSPACE, cursor: "" },
      { cwd: WORKSPACE, cursor: "opaque" },
      { cwd: WORKSPACE, cursor: "last" },
    ];
    expect(listCalls(upstream)).toEqual([...walk, ...walk]);
    expect(await relay.closeSession(foreign.sessionId, { force: false })).toEqual({
      error: "unknown",
    });
    expect(relay.sessionTitles.has(foreign.sessionId)).toBe(false);
  });

  it("validates offsets before reading the engine", async () => {
    const { relay, upstream } = await startRelay();
    const client = await open(relay);
    for (const cursor of ["", "engine-cursor", "offset_-1", "offset_9007199254740992"]) {
      expect((await client.request(LIST, { cursor })).error).toMatchObject({ code: -32602 });
    }
    expect(listCalls(upstream)).toEqual([]);
  });

  it("applies current engine-scoped archive flags before slicing each page", async () => {
    const { relay, upstream } = await startRelay();
    const client = await open(relay);
    // Unique to each face, since both cases use the same hermetic archive file.
    const prefix = open === connectV1 ? "v1-archive" : "v2-archive";
    const sessions = rows
      .slice(0, 52)
      .map((s) => ({ ...s, sessionId: `${prefix}-${s.sessionId}` }));
    answerInPages(upstream, sessions);
    const first = await acpList(client);
    const boundary = sessions[50]!;
    expect(await setSessionArchived(boundary.sessionId, true, relay.backendKind)).toBe(true);
    expect(await setSessionArchived(sessions[51]!.sessionId, true)).toBe(true);
    const next = await acpList(client, { cursor: first.nextCursor });
    expect(next.sessions).toMatchObject([sessions[51]!]);
    expect(listCalls(upstream)).toHaveLength(2);
    await relay.archiveSession(boundary.sessionId, true);
    expect((await acpList(client, { archived: "only" })).sessions).toMatchObject([
      { ...boundary, archived: true },
    ]);
    expect(
      (await acpList(client, { archived: "include", cursor: "offset_50" })).sessions,
    ).toMatchObject([
      { ...boundary, archived: true },
      { ...sessions[51]!, archived: false },
    ]);
  });
});

it("chooses repeatable duplicate metadata and sorts by parsed time", async () => {
  const { relay, upstream } = await startRelay();
  const client = await connect(relay);
  const newer = { ...row(0), title: "a", updatedAt: "2026-12-09T23:01:00-01:00" };
  const old = { ...row(0), title: "z" };
  const tied = { ...row(1), title: "chosen", updatedAt: "2026-12-10T01:00:00+01:00" };
  const lower = { ...row(1), title: "another" };
  const invalid = { ...row(2), updatedAt: "invalid" };
  const missing = { sessionId: row(3).sessionId, cwd: WORKSPACE };
  for (const reverse of [false, true]) {
    upstream.responders.set(LIST, ({ cursor }) => ({
      ok: true,
      result:
        cursor === undefined
          ? {
              sessions: reverse ? [newer, tied, missing] : [old, lower, invalid],
              nextCursor: "next",
            }
          : { sessions: reverse ? [invalid, lower, old] : [missing, tied, newer] },
    }));
    expect((await acpList(client)).sessions).toMatchObject([newer, tied, invalid, missing]);
    expect(relay.sessionTitles.get(newer.sessionId)).toBe(newer.title);
    expect(relay.sessionTitles.get(tied.sessionId)).toBe(tied.title);
  }
});

it("pages history through the HTTP route using tied IDs, current archives, and live state", async () => {
  const { relay, upstream } = await startRelay();
  const client = await connect(relay);
  const sessions = rows.slice(0, 53).map((s) => ({ ...s, sessionId: `history-${s.sessionId}` }));
  const [liveRow, closedRow, olderRow, boundary] = sessions;
  const closed = await newSession(client, upstream, closedRow!.sessionId);
  await relay.closeSession(closed, { force: false });
  answerInPages(upstream, sessions);
  const first = await history(relay);
  expect(first.sessions.map((s) => s.sessionId)).toEqual(
    sessions
      .slice(3)
      .reverse()
      .map((s) => s.sessionId),
  );
  expect(first.nextCursor).toEqual({
    before: Date.parse(UPDATED_AT),
    beforeId: boundary!.sessionId,
  });
  const live = await newSession(client, upstream, liveRow!.sessionId);
  expect(await setSessionArchived(closed, true, relay.backendKind)).toBe(true);
  const last = await history(relay, first.nextCursor);
  expect(last).toMatchObject({
    sessions: [
      { ...olderRow, archived: false },
      { ...closedRow, archived: true, live: false, running: false },
    ],
    nextCursor: null,
  });
  expect(last.sessions.some((s) => s.sessionId === live)).toBe(false);
  expect(listCalls(upstream)).toHaveLength(2);
});

it.each(["V1", "V2", "HTTP"])("uses ten engine RPCs for a 500-row %s walk", async (face) => {
  const { relay, upstream } = await startRelay();
  vi.spyOn(performance, "now").mockReturnValue(100);
  answerInPages(upstream);
  let seen: string[] = [];
  if (face === "HTTP") {
    let cursor: BridgeHistoryPage["nextCursor"] = null;
    for (let i = 0; i < 10; i++) {
      const page = await history(relay, cursor);
      expect(page.sessions).toHaveLength(50);
      cursor = page.nextCursor;
      seen.push(...page.sessions.map((s) => s.sessionId));
    }
    expect(cursor).toBeNull();
    seen = seen.reverse();
  } else {
    const client = await (face === "V1" ? connectV1 : connect)(relay);
    let cursor: string | undefined;
    for (let i = 0; i < 10; i++) {
      const page = await acpList(client, { cursor });
      expect(page.sessions).toHaveLength(50);
      cursor = page.nextCursor;
      seen.push(...page.sessions.map((s) => s.sessionId));
    }
    expect(cursor).toBeUndefined();
  }
  expect(seen).toEqual(rows.map((s) => s.sessionId));
  expect(listCalls(upstream)).toEqual([
    { cwd: WORKSPACE },
    ...Array.from({ length: 9 }, (_, i) => ({ cwd: WORKSPACE, cursor: String(50 * (i + 1)) })),
  ]);
});

it("refreshes first pages, rebuilds expired continuations, and refuses a dead engine", async () => {
  const { relay, upstream } = await startRelay();
  const client = await connect(relay);
  const now = vi.spyOn(performance, "now").mockReturnValue(100);
  const initial = { ...row(0), title: "initial" };
  answer(upstream, LIST, { sessions: [initial, ...rows.slice(1, 51)] });
  expect((await acpList(client)).sessions[0]).toMatchObject(initial);
  const refreshed = { ...initial, title: "refreshed" };
  answer(upstream, LIST, { sessions: [refreshed, ...rows.slice(1, 51)] });
  expect((await acpList(client)).sessions[0]).toMatchObject(refreshed);
  expect(listCalls(upstream)).toHaveLength(2);

  const latest = { ...row(50), title: "new tail" };
  answer(upstream, LIST, { sessions: [...rows.slice(0, 50), latest] });
  expect((await acpList(client, { cursor: "offset_50" })).sessions).toMatchObject([row(50)]);
  expect(relay.sessionTitles.has(latest.sessionId)).toBe(false);
  now.mockReturnValue(10 * 60_000);
  expect((await acpList(client, { cursor: "offset_50" })).sessions).toMatchObject([latest]);
  expect(listCalls(upstream)).toHaveLength(3);

  upstream.die();
  expect((await client.request(LIST, { cursor: "offset_50" })).error).toMatchObject({
    message: /not running/,
  });
  expect((await requestHistory(relay, new URLSearchParams({ before: "0" }))).status).toBe(502);
  expect(listCalls(upstream)).toHaveLength(3);
});

it("releases an idle listing at expiry and leaves its replacement available until its own deadline", async () => {
  const { relay, upstream } = await startRelay();
  answer(upstream, LIST, { sessions: rows.slice(0, 2) });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.spyOn(performance, "now").mockReturnValue(100);
  try {
    const first = await relay.listHistorySessions({ limit: 1 });
    vi.advanceTimersByTime(30_000);
    await relay.listHistorySessions({ limit: 1 });
    vi.advanceTimersByTime(30_000);
    const continuation = { limit: 1, ...first.nextCursor! };
    await relay.listHistorySessions(continuation);
    expect(listCalls(upstream)).toHaveLength(2);
    vi.advanceTimersByTime(30_000);
    await relay.listHistorySessions(continuation);
    expect(listCalls(upstream)).toHaveLength(3);
  } finally {
    vi.useRealTimers();
  }
});

it("joins overlapping refreshes and continuations on the same engine", async () => {
  const { relay, upstream } = await startRelay();
  const client = await connect(relay);
  answer(upstream, LIST, { sessions: rows.slice(0, 51) });
  const first = await acpList(client);

  let release!: (result: UpstreamResult) => void;
  const pending = new Promise<UpstreamResult>((resolve) => {
    release = resolve;
  });
  upstream.responders.set(LIST, () => pending);
  const refresh = acpList(client);
  await until(() => expect(listCalls(upstream)).toHaveLength(2));
  const otherRefresh = relay.listHistorySessions({ limit: 50 });
  const continuation = relay.listHistorySessions({
    limit: 50,
    before: Date.parse(UPDATED_AT),
    beforeId: row(1).sessionId,
  });
  const callsBeforeRelease = listCalls(upstream).length;
  const newest = { ...row(0), title: "from the shared refresh" };
  release({ ok: true, result: { sessions: [newest, ...rows.slice(1, 51)] } });
  expect((await refresh).sessions[0]).toMatchObject(newest);
  expect((await otherRefresh).sessions).toHaveLength(50);
  expect((await continuation).sessions).toMatchObject([newest]);
  expect(callsBeforeRelease).toBe(2);
  expect((await acpList(client, { cursor: first.nextCursor })).sessions).toMatchObject([row(50)]);
  expect(listCalls(upstream)).toHaveLength(2);
});

it.each([
  "rename",
  "V1 rename",
  "delete",
  "title update",
  "same title confirmation",
  "title clear",
  "engine death",
  "engine replacement",
])("discards an older in-flight listing after %s", async (change) => {
  const { relay, upstream, replacement } = await startReplaceableRelay();
  const client = await connect(relay);
  const victim = { ...row(50), title: "old title" };
  const oldRows = [...rows.slice(0, 50), victim];
  answer(upstream, LIST, { sessions: oldRows });
  const first = await acpList(client);
  answer(upstream, "session/set_title", { title: "new title" });
  const staleTitle = { ...victim, title: "transition title" };
  const release = hold(upstream, LIST);
  const heldPage = upstream.responders.get(LIST)!;
  upstream.responders.set(LIST, (params) =>
    params.cursor === undefined
      ? { ok: true, result: { sessions: [...rows.slice(0, 50), staleTitle], nextCursor: "held" } }
      : heldPage(params),
  );
  const oldRead = client.request(LIST, {});
  await until(() => expect(listCalls(upstream)).toHaveLength(3));

  let current = upstream;
  let currentRows = [...rows.slice(0, 50), { ...victim, title: "new title" }];
  if (change === "rename") {
    expect(await relay.renameSession!(victim.sessionId, "new title")).toEqual({
      ok: true,
      title: "new title",
    });
  } else if (change === "V1 rename") {
    const editor = await connectV1(relay);
    expect(
      (
        await editor.request("session/set_title", {
          sessionId: victim.sessionId,
          title: "new title",
        })
      ).error,
    ).toBeUndefined();
  } else if (change === "delete") {
    expect((await relay.deleteSession!(victim.sessionId, { purge: false })).code).toBe(200);
    currentRows = rows.slice(0, 50);
  } else if (
    change === "title update" ||
    change === "same title confirmation" ||
    change === "title clear"
  ) {
    const title = {
      "title update": "new title",
      "same title confirmation": victim.title,
      "title clear": null,
    }[change];
    upstream.push(victim.sessionId, { sessionUpdate: "session_info_update", title });
    currentRows = [...rows.slice(0, 50), title === null ? row(50) : { ...victim, title }];
  } else if (change === "engine replacement") {
    await relay.start({ env: {} });
    current = replacement;
  } else {
    upstream.die();
  }

  // The obsolete caller is released even while its RPC is pending and before another read.
  const discarded = await oldRead;
  answer(current, LIST, { sessions: currentRows });
  const refresh = change === "engine death" ? undefined : relay.listHistorySessions({ limit: 50 });
  const neverPublished = { ...row(999), title: "obsolete title" };
  if (change === "engine replacement") {
    upstream.push(neverPublished.sessionId, {
      sessionUpdate: "session_info_update",
      title: neverPublished.title,
    });
    upstream.die();
  }
  release({ ok: true, result: { sessions: [neverPublished] } });
  await refresh;
  expect(discarded.error).toMatchObject({ code: -32603 });
  expect(relay.sessionTitles.has(neverPublished.sessionId)).toBe(false);
  expect(await relay.closeSession(neverPublished.sessionId, { force: false })).toEqual({
    error: "unknown",
  });
  if (change !== "engine death") {
    expect((await acpList(client, { cursor: first.nextCursor })).sessions).toMatchObject(
      currentRows.slice(50),
    );
    expect(listCalls(current)).toHaveLength(current === upstream ? 4 : 1);
  }
  if (change.includes("rename") || change === "title update") {
    expect(relay.sessionTitles.get(victim.sessionId)).toBe("new title");
  } else if (change === "same title confirmation") {
    expect(relay.sessionTitles.get(victim.sessionId)).toBe(victim.title);
  } else if (change === "title clear") {
    expect(relay.sessionTitles.has(victim.sessionId)).toBe(false);
  }
});

it.each([true, false])(
  "preserves a confirmed title across a failed replay (list published first: %s)",
  async (publishListFirst) => {
    const { relay, upstream } = await startRelay();
    const client = await connectV1(relay);
    const current = { ...row(50), title: "current title" };
    answer(upstream, LIST, { sessions: [current] });
    await acpList(client);
    const releaseList = hold(upstream, LIST);
    const list = acpList(client);
    await until(() => expect(listCalls(upstream)).toHaveLength(2));

    const releaseLoad = hold(upstream, "session/load");
    const load = client.request("session/load", {
      sessionId: current.sessionId,
      cwd: WORKSPACE,
      mcpServers: [],
    });
    await until(() => expect(upstream.methods()).toContain("session/load"));
    if (publishListFirst) {
      releaseList({ ok: true, result: { sessions: [current] } });
      await list;
    }
    upstream.push(current.sessionId, {
      sessionUpdate: "session_info_update",
      title: "historical title",
    });
    releaseLoad({ ok: false, error: { code: -32000, message: "load failed" } });
    if (!publishListFirst) releaseList({ ok: true, result: { sessions: [current] } });
    expect((await load).error).toMatchObject({ code: -32000 });
    expect((await list).sessions).toMatchObject([current]);
    expect(relay.sessionTitles.get(current.sessionId)).toBe(current.title);
  },
);

it.each([
  ["list first", true, "older title", false],
  ["load first", false, "older title", false],
  ["load confirms the same title", false, "current title", false],
  ["load clears the title it just replayed", false, "current title", true],
] as const)(
  "a successful replay supersedes an older listing (%s)",
  async (_, listFirst, previousTitle, clearTitle) => {
    const { relay, upstream } = await startRelay();
    const client = await connectV1(relay);
    const current = { ...row(50), title: "current title" };
    const old = { ...row(50), title: "older title" };
    answer(upstream, LIST, {
      sessions: [...rows.slice(0, 50), { ...current, title: previousTitle }],
    });
    const first = await acpList(client);
    const releaseList = hold(upstream, LIST);
    const list = client.request(LIST, {});
    await until(() => expect(listCalls(upstream)).toHaveLength(2));

    const releaseLoad = hold(upstream, "session/load");
    const load = client.request("session/load", {
      sessionId: current.sessionId,
      cwd: WORKSPACE,
      mcpServers: [],
    });
    await until(() => expect(upstream.methods()).toContain("session/load"));
    upstream.push(current.sessionId, {
      sessionUpdate: "session_info_update",
      title: current.title,
    });
    if (clearTitle) {
      upstream.push(current.sessionId, { sessionUpdate: "session_info_update", title: null });
    }
    const oldResult = { ok: true, result: { sessions: [...rows.slice(0, 50), old] } } as const;
    if (listFirst) {
      releaseList(oldResult);
      expect((await list).error).toBeUndefined();
    }
    releaseLoad({ ok: true, result: {} });
    expect((await load).error).toBeUndefined();
    if (!listFirst) {
      expect((await list).error).toMatchObject({ code: -32603 });
      releaseList(oldResult);
    }
    expect(relay.sessionTitles.get(current.sessionId)).toBe(clearTitle ? undefined : current.title);
    const refreshed = clearTitle ? row(50) : current;
    answer(upstream, LIST, { sessions: [...rows.slice(0, 50), refreshed] });
    const next = await acpList(client, { cursor: first.nextCursor });
    expect(next.sessions).toEqual([{ ...refreshed, archived: false }]);
  },
);

it.each([
  ["keeps the list over an earlier replay frame", "old replay", undefined, true],
  ["accepts the first title frame after the list", undefined, "late replay", true],
  ["accepts another title frame after the list", "old replay", "late replay", true],
  ["accepts a title clear after the list", "old replay", null, true],
  ["discards a late title clear when the load fails", "old replay", null, false],
] as const)(
  "orders replay title frames around a newer list (%s)",
  async (_, earlyTitle, lateTitle, succeeds) => {
    const { relay, upstream } = await startRelay();
    const client = await connectV1(relay);
    const listed = { ...row(50), title: "new listing" };
    const { sessionId } = listed;
    const leading = rows.slice(0, 50);
    const releaseLoad = hold(upstream, "session/load");
    const load = client.request("session/load", { sessionId, cwd: WORKSPACE, mcpServers: [] });
    await until(() => expect(upstream.methods()).toContain("session/load"));
    if (earlyTitle !== undefined) {
      upstream.push(sessionId, { sessionUpdate: "session_info_update", title: earlyTitle });
    }

    answer(upstream, LIST, { sessions: [...leading, listed] });
    const first = await acpList(client);
    const cursor = first.nextCursor;
    expect(cursor).toBe("offset_50");
    expect((await acpList(client, { cursor })).sessions).toEqual([{ ...listed, archived: false }]);

    if (lateTitle !== undefined) {
      upstream.push(sessionId, { sessionUpdate: "session_info_update", title: lateTitle });
    }
    const refresh = succeeds && lateTitle !== undefined;
    const expectedTitle = refresh ? lateTitle : listed.title;
    const expected = expectedTitle === null ? row(50) : { ...listed, title: expectedTitle };
    answer(upstream, LIST, { sessions: refresh ? [...leading, expected] : [] });
    releaseLoad(
      succeeds
        ? { ok: true, result: {} }
        : { ok: false, error: { code: -32000, message: "load failed" } },
    );
    const response = await load;
    const advertised = (await relay.collectAdvertisedSessions()).find(
      (entry) => entry.sessionId === sessionId,
    );
    if (succeeds) {
      expect(response.error).toBeUndefined();
      expect.soft(advertised?.sessionId).toBe(sessionId);
      expect.soft(advertised?.title).toBe(expectedTitle ?? undefined);
    } else {
      expect(response.error).toMatchObject({ code: -32000 });
      expect.soft(advertised).toBeUndefined();
    }
    expect.soft(relay.sessionTitles.get(sessionId)).toBe(expectedTitle ?? undefined);
    expect
      .soft((await acpList(client, { cursor })).sessions)
      .toEqual([{ ...expected, archived: false }]);
    expect(listCalls(upstream)).toHaveLength(refresh ? 2 : 1);
  },
);

it("refreshes a retired session's cached title without reopening it", async () => {
  const { relay, upstream } = await startRelay();
  const client = await connect(relay);
  const retired = {
    ...row(50),
    sessionId: "retired-title",
    title: "old title",
    updatedAt: "2026-12-09T23:59:59.000Z",
  };
  answer(upstream, LIST, { sessions: [...rows.slice(0, 50), retired] });
  const first = await acpList(client);
  expect(await relay.closeSession(retired.sessionId, { force: false })).toMatchObject({
    aliases: [retired.sessionId],
  });
  const cursor = first.nextCursor;
  expect((await acpList(client, { cursor, archived: "include" })).sessions).toEqual([]);
  expect(await setSessionArchived(retired.sessionId, true, relay.backendKind)).toBe(true);
  const historyFirst = await history(relay);
  expect((await acpList(client, { cursor, archived: "include" })).sessions).toMatchObject([
    { ...retired, archived: true },
  ]);

  const updated = { ...retired, title: "current title" };
  upstream.push(updated.sessionId, { sessionUpdate: "session_info_update", title: updated.title });
  answer(upstream, LIST, { sessions: [...rows.slice(0, 50), updated] });
  expect((await history(relay, historyFirst.nextCursor)).sessions).toMatchObject([
    { ...updated, archived: true, live: false },
  ]);
  expect((await acpList(client, { cursor, archived: "include" })).sessions).toMatchObject([
    { ...updated, archived: true },
  ]);
  expect(await relay.collectAdvertisedSessions()).toEqual([]);
  expect(client.sessionUpdates(updated.sessionId)).toEqual([]);
  expect(listCalls(upstream)).toHaveLength(3);
});

it.each(["HTTP rename", "V1 rename", "delete"])(
  "ignores a displaced upstream's successful %s",
  async (change) => {
    const { relay, upstream, replacement } = await startReplaceableRelay();
    const client = await connectV1(relay);
    const current = { ...row(50), title: "replacement title" };
    const sessionId = current.sessionId;
    answer(upstream, LIST, { sessions: [current] });
    await acpList(client);

    const method = change === "delete" ? "session/delete" : "session/set_title";
    const title = "obsolete title";
    const releaseMutation = hold(upstream, method);
    let mutation: Promise<unknown>;
    if (change === "V1 rename") mutation = client.request(method, { sessionId, title });
    else if (change === "delete") mutation = relay.deleteSession!(sessionId, { purge: false });
    else mutation = relay.renameSession!(sessionId, title);
    await until(() => expect(upstream.methods()).toContain(method));

    await relay.start({ env: {} });
    const releaseList = hold(replacement, LIST);
    const list = client.request(LIST, {});
    await until(() => expect(listCalls(replacement)).toHaveLength(1));
    releaseMutation({ ok: true, result: { title } });
    const response = await mutation;
    releaseList({ ok: true, result: { sessions: [current] } });
    expect(response).toMatchObject(
      change === "V1 rename" ? { error: { code: -32603 } } : { code: 502 },
    );
    expect((await list).result).toMatchObject({ sessions: [current] });
    expect(relay.sessionTitles.get(sessionId)).toBe(current.title);
  },
);
it.each([
  ["repeated cursor", { ok: true, result: { sessions: [], nextCursor: "later" } }, -32603],
  ["malformed envelope", { ok: true, result: { sessions: {} } }, -32603],
  ["invalid continuation", { ok: true, result: { sessions: [], nextCursor: 2 } }, -32603],
  [
    "later RPC failure",
    { ok: false, error: { code: -32003, message: "unavailable", data: { retry: true } } },
    -32003,
  ],
] as const)("fails on %s without publishing partial results", async (_, later, code) => {
  const { relay, upstream } = await startRelay();
  const client = await connect(relay);
  const partial = { ...row(0), title: "partial title" };
  upstream.responders.set(LIST, ({ cursor }) =>
    cursor === undefined
      ? { ok: true, result: { sessions: [partial], nextCursor: "later" } }
      : later,
  );
  expect((await client.request(LIST, {})).error).toMatchObject(later.ok ? { code } : later.error);
  expect(relay.sessionTitles.has(partial.sessionId)).toBe(false);
  expect(await relay.renameSession!(partial.sessionId, "must not write")).toMatchObject({
    ok: false,
    code: 404,
  });
  answer(upstream, LIST, { sessions: [] });
  expect((await acpList(client, { cursor: "offset_50" })).sessions).toEqual([]);
  expect(listCalls(upstream)).toHaveLength(3);
});

it("does not call session/list without an advertised capability", async () => {
  const { relay, upstream } = await startRelay({ ok: true, result: BARE_CAPS });
  expect((await acpList(await connect(relay))).sessions).toEqual([]);
  expect(await history(relay)).toEqual({ sessions: [], nextCursor: null });
  expect(listCalls(upstream)).toEqual([]);
});

it("waits for each replacement's own list capability", async () => {
  const { relay, replacement } = await startReplaceableRelay();
  const client = await connect(relay);
  let releaseHandshake!: (result: UpstreamResult) => void;
  const handshake = new Promise<UpstreamResult>((resolve) => {
    releaseHandshake = resolve;
  });
  const initialize = vi.spyOn(replacement, "initialize").mockReturnValue(handshake);
  const starting = relay.start({ env: {} });
  await until(() => expect(initialize).toHaveBeenCalledOnce());
  expect((await acpList(client)).sessions).toEqual([]);
  expect(await history(relay)).toEqual({ sessions: [], nextCursor: null });
  releaseHandshake({ ok: true, result: BARE_CAPS });
  await starting;
  expect((await acpList(client)).sessions).toEqual([]);
  expect(listCalls(replacement)).toEqual([]);
});

it("bounds retained listing metadata without charging filtered rows", async () => {
  const { relay, upstream } = await startRelay();
  const client = await connect(relay);
  const title = "x".repeat(17 * 1024 * 1024);
  upstream.responders.set(LIST, ({ cursor }) => ({
    ok: true,
    result:
      cursor === undefined
        ? {
            sessions: [
              { ...row(0), title },
              { ...row(1), cwd: "/work/other", title },
            ],
            nextCursor: "later",
          }
        : { sessions: [{ ...row(2), title }] },
  }));
  expect((await client.request(LIST, {})).error).toMatchObject({
    code: -32603,
    message: /metadata size limit/,
  });
  expect(listCalls(upstream)).toHaveLength(2);
  expect(relay.sessionTitles.has(row(0).sessionId)).toBe(false);
});

it.each([
  ["cursors", true, false],
  ["excluded workspace paths", false, true],
  ["cursors and excluded workspace paths", true, true],
] as const)("bounds the in-flight character budget for %s", async (_, longCursor, longCwd) => {
  const { relay, upstream } = await startRelay();
  const client = await connect(relay);
  const shared = "x".repeat(8 * 1024 * 1024);
  let page = 0;
  upstream.responders.set(LIST, () => {
    page++;
    const cwd = `/elsewhere-${page}/${shared}/..`;
    return {
      ok: true,
      result: {
        sessions: longCwd ? [{ ...row(page), cwd }] : [],
        nextCursor: page < 5 ? `${page}${longCursor ? shared : ""}` : null,
      },
    };
  });
  expect((await client.request(LIST, {})).error).toMatchObject({
    code: -32603,
    message: /in-flight metadata size limit/,
  });
  expect(listCalls(upstream)).toHaveLength(longCursor && longCwd ? 2 : 4);
});

it("counts a repeated excluded workspace path only once in a walk", async () => {
  const { relay, upstream } = await startRelay();
  const client = await connect(relay);
  const cwd = `/elsewhere/${"x".repeat(8 * 1024 * 1024)}/..`;
  let page = 0;
  upstream.responders.set(LIST, () => {
    page++;
    return {
      ok: true,
      result: { sessions: [{ ...row(page), cwd }], nextCursor: page < 5 ? String(page) : null },
    };
  });
  expect((await acpList(client)).sessions).toEqual([]);
  expect(listCalls(upstream)).toHaveLength(5);
});

it.each([
  ["page limit", 1000, 0, 0],
  ["row limit", 2, 25_001, 0],
  ["oversized page", 1, 50_001, 0],
  ["deadline", 2, 0, 16_000],
] as const)("bounds the walk on %s", async (_, calls, pageSize, elapsedPerCall) => {
  const { relay, upstream } = await startRelay();
  const client = await connect(relay);
  const call = vi.spyOn(upstream, "call");
  let elapsed = 0;
  vi.spyOn(performance, "now").mockImplementation(() => elapsed);
  // Repeated, foreign entries still count toward the cumulative row budget.
  const sessions = Array(pageSize).fill({ ...row(0), cwd: "/work/elsewhere" });
  let nextCursor = 0;
  upstream.responders.set(LIST, () => {
    elapsed += elapsedPerCall;
    return { ok: true, result: { sessions, nextCursor: String(++nextCursor) } };
  });
  expect((await client.request(LIST, {})).error).toMatchObject({ code: -32603 });
  expect(listCalls(upstream)).toHaveLength(calls);
  if (elapsedPerCall) {
    expect(call).toHaveBeenNthCalledWith(1, LIST, { cwd: WORKSPACE }, 30_000);
    expect(call).toHaveBeenNthCalledWith(2, LIST, { cwd: WORKSPACE, cursor: "1" }, 14_000);
  }
});
