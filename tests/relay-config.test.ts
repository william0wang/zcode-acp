/**
 * The engine's menus on a re-attach (ADR-0040): the relay remembers, per
 * session, the `configOptions` the upstream last sent — in an answer or in a
 * `config_option_update` — and an attach that asks the upstream for nothing
 * answers with them. A phone reconnecting mid-turn above all would otherwise
 * lose its model / thinking level / mode panel until the conversation was
 * reopened.
 */

import type { UpstreamResult } from "../src/relay/upstream.js";
import { expect, it } from "vitest";

import {
  answer,
  connect,
  connectV1,
  type FakeUpstream,
  startRelay,
  until,
  WORKSPACE,
} from "./relay-helpers.js";
import type { TestClient } from "./v2-helpers.js";

/** The agent's options as it spells them (V1: `id`), at the given current values. */
function options(model: string, thought: string) {
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: model,
      options: [
        { value: "m-a", name: "A" },
        { value: "m-b", name: "B" },
      ],
    },
    {
      id: "thought_level",
      name: "Thinking Level",
      category: "thought_level",
      type: "select",
      currentValue: thought,
      options: [
        { value: "low", name: "Low" },
        { value: "high", name: "High" },
      ],
    },
  ];
}

/** The same on the V2 wire: `configId` for `id` (src/v2/project.ts). */
const projected = (list: unknown[]) =>
  (list as Array<Record<string, unknown>>).map(({ id, ...rest }) => ({ ...rest, configId: id }));

const current = (response: {
  result?: { configOptions?: Array<{ configId: string; currentValue: string }> };
}) =>
  Object.fromEntries(
    (response.result?.configOptions ?? []).map((o) => [o.configId, o.currentValue]),
  );

/** Create a session whose answer carries `configOptions`. */
async function create(
  client: TestClient,
  upstream: FakeUpstream,
  name: string,
  configOptions: unknown,
): Promise<string> {
  answer(upstream, "session/new", { sessionId: name, configOptions });
  const response = await client.request("session/new", { cwd: WORKSPACE, mcpServers: [] });
  expect(response.error).toBeUndefined();
  return name;
}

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
const END_TURN = { ok: true, result: { stopReason: "end_turn" } } satisfies UpstreamResult;

it("V2: a plain attach of a session the relay holds answers with the options the agent last sent", async () => {
  const { relay, upstream } = await startRelay();
  const owner = await connect(relay);
  const sid = await create(owner, upstream, "s-plain", options("m-a", "high"));

  const other = await connect(relay);
  const resume = await other.request("session/resume", { sessionId: sid, cwd: WORKSPACE });
  expect(resume.error).toBeUndefined();
  expect(resume.result?.configOptions).toEqual(projected(options("m-a", "high")));
  // The relay held the session: the agent was asked for nothing.
  expect(upstream.methods()).not.toContain("session/resume");
});

it("V2: what the agent answers a change with, and what it pushes, replace them", async () => {
  const { relay, upstream } = await startRelay();
  const owner = await connect(relay);
  const sid = await create(owner, upstream, "s-changed", options("m-a", "high"));

  answer(upstream, "session/set_config_option", { configOptions: options("m-b", "high") });
  const set = await owner.request("session/set_config_option", {
    sessionId: sid,
    configId: "model",
    type: "id",
    value: "m-b",
  });
  expect(current(set)).toEqual({ model: "m-b", thought_level: "high" });

  const other = await connect(relay);
  const resume = await other.request("session/resume", { sessionId: sid, cwd: WORKSPACE });
  expect(current(resume)).toEqual({ model: "m-b", thought_level: "high" });

  // A mode switched another way reaches the relay as the agent's own push.
  upstream.push(sid, {
    sessionUpdate: "config_option_update",
    configOptions: options("m-b", "low"),
  });
  const again = await other.request("session/resume", { sessionId: sid, cwd: WORKSPACE });
  expect(current(again)).toEqual({ model: "m-b", thought_level: "low" });
});

it("V2: a change the agent answers without options leaves the panel as it was", async () => {
  const { relay, upstream } = await startRelay();
  const owner = await connect(relay);
  const sid = await create(owner, upstream, "s-bare", options("m-a", "high"));

  answer(upstream, "session/set_config_option", {});
  const set = await owner.request("session/set_config_option", {
    sessionId: sid,
    configId: "thought_level",
    type: "id",
    value: "low",
  });
  // Not `[]`: a client applies the answer as the whole list and would drop its panel.
  expect(current(set)).toEqual({ model: "m-a", thought_level: "high" });
});

it("V2: attaching while a turn runs keeps the menus, with or without a replay asked", async () => {
  const { relay, upstream } = await startRelay();
  const owner = await connect(relay);
  const sid = await create(owner, upstream, "s-running", options("m-a", "high"));
  const releases = holdPrompts(upstream);
  await owner.request("session/prompt", {
    sessionId: sid,
    prompt: [{ type: "text", text: "long" }],
  });
  await until(() => expect(releases).toHaveLength(1));

  const other = await connect(relay);
  const replayed = await other.request("session/resume", {
    sessionId: sid,
    cwd: WORKSPACE,
    replayFrom: { type: "start" },
  });
  // No load over a streaming prompt; the menus are the relay's own to answer.
  expect(upstream.methods()).not.toContain("session/load");
  expect(current(replayed)).toEqual({ model: "m-a", thought_level: "high" });
  releases[0](END_TURN);
});

it("V2: a deleted session's options go with it", async () => {
  const { relay, upstream } = await startRelay();
  const owner = await connect(relay);
  const sid = await create(owner, upstream, "s-deleted", options("m-a", "high"));
  await owner.request("session/close", { sessionId: sid });
  answer(upstream, "session/delete", {});
  expect((await owner.request("session/delete", { sessionId: sid })).error).toBeUndefined();

  // The agent no longer has the conversation: whatever it answers stands alone.
  const resume = await owner.request("session/resume", { sessionId: sid, cwd: WORKSPACE });
  expect(upstream.methods()).toContain("session/resume");
  expect(resume.result).toEqual({ availableCommands: [] });
});

it("V2: an engine that sends no options is answered as before — with none", async () => {
  const { relay, upstream } = await startRelay();
  const owner = await connect(relay);
  const sid = await create(owner, upstream, "s-none", []);
  const resume = await owner.request("session/resume", { sessionId: sid, cwd: WORKSPACE });
  expect(resume.result).toEqual({ availableCommands: [] });
});

it("V1: the same options, in the agent's own spelling", async () => {
  const { relay, upstream } = await startRelay();
  const owner = await connectV1(relay);
  const sid = await create(owner, upstream, "s-v1", options("m-a", "high"));

  const joiner = await connectV1(relay);
  const resume = await joiner.request("session/resume", {
    sessionId: sid,
    cwd: WORKSPACE,
    mcpServers: [],
  });
  expect(resume.error).toBeUndefined();
  expect(resume.result).toEqual({ configOptions: options("m-a", "high") }); // `id`, not projected
  expect(upstream.methods()).not.toContain("session/resume");

  // A change over V1 is remembered too, and a load the agent answers bare
  // carries them as well.
  answer(upstream, "session/set_config_option", { configOptions: options("m-b", "low") });
  await owner.request("session/set_config_option", {
    sessionId: sid,
    configId: "model",
    value: "m-b",
  });
  const loaded = await joiner.request("session/load", {
    sessionId: sid,
    cwd: WORKSPACE,
    mcpServers: [],
  });
  expect(loaded.error).toBeUndefined();
  expect(loaded.result).toEqual({ configOptions: options("m-b", "low") });
});
