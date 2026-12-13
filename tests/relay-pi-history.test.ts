/**
 * A pi relay answers history from pi's own session files: a client attaching
 * while a turn runs gets the conversation pi has on disk, where an engine
 * without a store gets the relay's notice. That is the phone's re-entry into a
 * conversation still running — the product clients' `_zcode_tail` attach.
 */

import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { beforeEach, describe, expect, it } from "vitest";

import { AntigravityHistory } from "../src/engines/antigravity/history.js";
import { PiHistory } from "../src/engines/pi/history.js";
import { sessionLocations } from "../src/engines/pi/sessions.js";
import type { EngineProfile } from "../src/engines/registry.js";
import { relayHistory } from "../src/relay/run.js";
import { AcpRelayServer } from "../src/relay/server.js";
import type { UpstreamResult } from "../src/relay/upstream.js";
import {
  answer,
  connect,
  connectV1,
  FakeUpstream,
  PROFILE,
  until,
  V1_INITIALIZE,
  WORKSPACE,
} from "./relay-helpers.js";
import type { TestClient } from "./v2-helpers.js";

type Wire = Record<string, unknown>;

const PI_PROFILE: EngineProfile = {
  kind: "pi",
  label: "pi",
  shortName: "pi",
  builtin: true,
  spawn: { command: process.execPath, args: ["adapter"], env: {} },
};
/** The hermetic HOME alone: a developer's `PI_CODING_AGENT_DIR` export names nothing here. */
const ENV = { HOME: homedir() };
const SESSION = "0192f0af-1234-7000-8000-000000000001";
const TAIL = { type: "_zcode_tail", limit: 30 };

const text = (value: string): Array<Record<string, unknown>> => [{ type: "text", text: value }];
const line = (entry: Wire): string => `${JSON.stringify(entry)}\n`;
const DONE: UpstreamResult = { ok: true, result: { stopReason: "end_turn" } };

/** Hold every `session/prompt` upstream until the test releases it, in order. */
function holdPrompts(upstream: FakeUpstream): Array<(result: UpstreamResult) => void> {
  const releases: Array<(result: UpstreamResult) => void> = [];
  upstream.responders.set(
    "session/prompt",
    () =>
      new Promise<UpstreamResult>((resolve) => {
        releases.push((result) => resolve(result));
      }),
  );
  return releases;
}

type ReplayMeta = Wire & { cursor: string };

function replayMetaOf(response: { result: unknown }): ReplayMeta {
  return (response.result as { _meta: { zcode: { replayMeta: ReplayMeta } } })._meta.zcode
    .replayMeta;
}

/** The transcript frames a connection got for the session, without the V2 snapshots. */
function frames(client: TestClient): string[] {
  return client.updateKinds(SESSION).filter((kind) => kind !== "state_update");
}

function userTexts(client: TestClient): string[] {
  return client
    .sessionUpdates(SESSION)
    .filter((entry) => entry.update.sessionUpdate === "user_message_chunk")
    .map((entry) => (entry.update.content as { text: string }).text);
}

/** Every frame a connection was sent for the session, as one text — a notice included. */
function words(client: TestClient): string {
  return client
    .sessionUpdates(SESSION)
    .map((entry) => JSON.stringify(entry.update))
    .join("\n");
}

let file = "";

/** The session file holding `turns`, each a prompt and its reply. */
function fileConversation(turns: Array<[prompt: string, reply: string]>): void {
  const dir = sessionLocations(WORKSPACE, ENV)[0].dir;
  mkdirSync(dir, { recursive: true });
  file = path.join(dir, `2026-12-13T10-00-00-000Z_${SESSION}.jsonl`);
  const lines = [line({ type: "session", version: 3, id: SESSION, cwd: WORKSPACE })];
  let parent: string | null = null;
  const append = (role: "user" | "assistant", content: unknown, n: number) => {
    const id = `e${n}`;
    lines.push(
      line({ type: "message", id, parentId: parent, message: { role, content, timestamp: n } }),
    );
    parent = id;
  };
  turns.forEach(([prompt, reply], n) => {
    append("user", prompt, 2 * n + 1);
    append("assistant", [{ type: "text", text: reply }], 2 * n + 2);
  });
  writeFileSync(file, lines.join(""));
}

/** pi files the running turn's prompt the moment the turn starts. */
function piAppends(prompt: string): void {
  const entries = readFileSync(file, "utf8").trim().split("\n");
  const leaf = JSON.parse(entries.at(-1)!) as { id: string };
  appendFileSync(
    file,
    line({
      type: "message",
      id: `e${entries.length}`,
      parentId: leaf.id,
      message: { role: "user", content: prompt, timestamp: entries.length },
    }),
  );
}

/** A pi relay over a fake upstream, reading the real session files. */
async function startPiRelay(profile: EngineProfile = PI_PROFILE): Promise<{
  relay: AcpRelayServer;
  upstream: FakeUpstream;
}> {
  const upstream = new FakeUpstream();
  const relay = new AcpRelayServer(profile, WORKSPACE, async () => upstream);
  await relay.start({ env: {} });
  relay.history = await relayHistory(profile, WORKSPACE, { env: ENV });
  expect(relay.history).toBeInstanceOf(PiHistory);
  return { relay, upstream };
}

interface InFlight {
  client: TestClient;
  sent: Promise<{ error: unknown; result: unknown }>;
  releases: Array<(result: UpstreamResult) => void>;
}

/**
 * A client attaches and starts a turn that stays in flight; pi files the
 * turn's prompt unless `filed` says the session has no file (pi wrote none).
 */
async function turnInFlight(
  relay: AcpRelayServer,
  upstream: FakeUpstream,
  face: "v1" | "v2",
  filed = true,
): Promise<InFlight> {
  const client = face === "v2" ? await connect(relay) : await connectV1(relay);
  answer(upstream, "session/resume", {});
  const attached = await client.request("session/resume", {
    sessionId: SESSION,
    cwd: WORKSPACE,
    mcpServers: [],
    ...(face === "v2" ? { replayFrom: TAIL } : {}),
  });
  expect(attached.error).toBeUndefined();
  const releases = holdPrompts(upstream);
  const sent = client.request("session/prompt", { sessionId: SESSION, prompt: text("go on") });
  await until(() => expect(upstream.methods()).toContain("session/prompt"));
  if (filed) piAppends("go on");
  return { client, sent, releases };
}

/** Let the held turn end, and the relay settle. */
async function endTurn(relay: AcpRelayServer, flight: InFlight): Promise<void> {
  flight.releases[0](DONE);
  await flight.sent;
  await until(() => expect(relay.busy()).toBe(false));
}

// The hermetic HOME is one temp dir for the whole file: every test starts with
// pi's store empty.
beforeEach(() => {
  rmSync(path.join(homedir(), ".pi"), { recursive: true, force: true });
});

describe("a pi relay's history (pi's session files)", () => {
  it("answers the re-entry mid-turn with the conversation on disk, not the notice", async () => {
    fileConversation([["question 1", "answer 1"]]);
    const { relay, upstream } = await startPiRelay();
    const flight = await turnInFlight(relay, upstream, "v2");

    // The phone comes back while the turn still runs.
    const other = await connect(relay);
    const response = await other.request("session/resume", {
      sessionId: SESSION,
      cwd: WORKSPACE,
      replayFrom: TAIL,
    });
    expect(response.error).toBeUndefined();
    // The earlier turn, and the running one's prompt — pi filed it as the turn
    // began — then the replay's end mark.
    expect(frames(other)).toEqual([
      "user_message_chunk",
      "cursor_update",
      "agent_message_chunk",
      "user_message_chunk",
      "cursor_update",
      "replay_complete",
    ]);
    expect(userTexts(other)).toEqual(["question 1", "go on"]);
    expect(words(other)).not.toContain("History not replayed");
    // The agent was never asked to replay over its own streaming turn.
    expect(upstream.methods()).not.toContain("session/load");
    expect(replayMetaOf(response)).toMatchObject({
      totalMessages: 3,
      hasMore: false,
      turnActive: true,
    });

    // The turn runs on behind the history.
    upstream.push(SESSION, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "streaming" },
    });
    await until(() => expect(frames(other)).toHaveLength(7));
    expect(frames(other).at(-1)).toBe("agent_message_chunk");

    await endTurn(relay, flight);
  });

  it("answers a V1 editor's load mid-turn from the file, cursors only where declared", async () => {
    fileConversation([["question 1", "answer 1"]]);
    const { relay, upstream } = await startPiRelay();
    const flight = await turnInFlight(relay, upstream, "v1");

    const withCursors = await connectV1(relay, {
      ...V1_INITIALIZE,
      clientCapabilities: { ...V1_INITIALIZE.clientCapabilities, session: { cursors: {} } },
    });
    const loaded = await withCursors.request("session/load", {
      sessionId: SESSION,
      cwd: WORKSPACE,
      mcpServers: [],
    });
    expect(loaded.error).toBeUndefined();
    expect(frames(withCursors)).toEqual([
      "user_message_chunk",
      "cursor_update",
      "agent_message_chunk",
      "user_message_chunk",
      "cursor_update",
    ]);
    expect(words(withCursors)).not.toContain("History not replayed");

    const bare = await connectV1(relay);
    await bare.request("session/load", { sessionId: SESSION, cwd: WORKSPACE, mcpServers: [] });
    expect(frames(bare)).toEqual([
      "user_message_chunk",
      "agent_message_chunk",
      "user_message_chunk",
    ]);
    expect(words(bare)).not.toContain("History not replayed");
    expect(upstream.methods()).not.toContain("session/load");

    await endTurn(relay, flight);
  });

  it("keeps the notice for a session pi has written no file for", async () => {
    const { relay, upstream } = await startPiRelay();
    // With nothing on disk the first attach is the agent's own replay.
    answer(upstream, "session/load", {});
    const flight = await turnInFlight(relay, upstream, "v2", false);

    const other = await connect(relay);
    const response = await other.request("session/resume", {
      sessionId: SESSION,
      cwd: WORKSPACE,
      replayFrom: TAIL,
    });
    expect(response.error).toBeUndefined();
    expect(words(other)).toContain("History not replayed");
    expect(frames(other)).not.toContain("replay_complete");

    await endTurn(relay, flight);
  });

  it("pages older history from the file once no turn runs", async () => {
    fileConversation([
      ["question 1", "answer 1"],
      ["question 2", "answer 2"],
    ]);
    const { relay, upstream } = await startPiRelay();
    answer(upstream, "session/resume", {});
    const client = await connect(relay);
    const response = await client.request("session/resume", {
      sessionId: SESSION,
      cwd: WORKSPACE,
      replayFrom: { type: "_zcode_tail", limit: 2 },
    });
    expect(response.error).toBeUndefined();
    // Two messages is the last turn whole: the slice opens on its prompt.
    const meta = replayMetaOf(response);
    expect(meta).toMatchObject({ totalMessages: 4, hasMore: true, turnActive: false });
    expect(userTexts(client)).toEqual(["question 2"]);

    const earlier = await client.request("_zcode/session/load_earlier", {
      sessionId: SESSION,
      before: meta.cursor,
      limit: 50,
    });
    expect(earlier.error).toBeUndefined();
    expect(userTexts(client)).toEqual(["question 2", "question 1"]);
    expect(words(client)).not.toContain("History not replayed");
    expect(upstream.methods()).not.toContain("session/load");
  });
});

describe("relayHistory", () => {
  it("gives a pi relay the reader of pi's session files", async () => {
    expect(await relayHistory(PI_PROFILE, WORKSPACE, { env: ENV })).toBeInstanceOf(PiHistory);
  });

  it("leaves every other engine on what it had", async () => {
    expect(
      await relayHistory({ ...PI_PROFILE, kind: "dsh" }, WORKSPACE, { env: ENV }),
    ).toBeUndefined();
    expect(await relayHistory(PROFILE, WORKSPACE, { env: ENV })).toBeInstanceOf(AntigravityHistory);
  });

  it("looks where the launch line's env files pi's sessions", async () => {
    // An install whose pi runs under its own agent dir: the adapter lists the
    // sessions there, so the reader must find them there too.
    const agentDir = path.join(homedir(), "pi-for-the-engine");
    const dir = sessionLocations(WORKSPACE, { ...ENV, PI_CODING_AGENT_DIR: agentDir })[0].dir;
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, `2026-12-13T10-00-00-000Z_${SESSION}.jsonl`),
      [
        line({ type: "session", version: 3, id: SESSION, cwd: WORKSPACE }),
        line({
          type: "message",
          id: "e1",
          parentId: null,
          message: { role: "user", content: "filed elsewhere", timestamp: 1 },
        }),
      ].join(""),
    );
    const profile: EngineProfile = {
      ...PI_PROFILE,
      spawn: { ...PI_PROFILE.spawn!, env: { PI_CODING_AGENT_DIR: agentDir } },
    };
    const history = await relayHistory(profile, WORKSPACE, { env: ENV });
    const read = history?.read(SESSION);
    expect(read).toMatchObject({ ok: true });
    expect(read?.ok ? read.updates[0] : undefined).toMatchObject({
      sessionUpdate: "user_message_chunk",
      content: { text: "filed elsewhere" },
    });
  });
});
