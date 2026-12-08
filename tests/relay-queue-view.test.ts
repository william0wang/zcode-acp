/**
 * The relay's queue on the V2 wire (ADR-0040): the private `_zcode/queue/*`
 * surface and the `_zcode/queue_changed` pushes, in the shape the product
 * clients read the ZCode face's queue in (`queueViewOf`).
 *
 * A prompt that waits behind a running turn is shown from here. It used to
 * be answered `queued` — which makes a client drop its own bubble for what
 * the queue view shows — and then visible nowhere until its turn began.
 */

import type { UpstreamResult } from "../src/relay/upstream.js";
import { expect, it } from "vitest";

import {
  connect,
  connectV1,
  type FakeUpstream,
  newSession,
  newSessionV1,
  startRelay,
  until,
  WORKSPACE,
} from "./relay-helpers.js";
import type { TestClient } from "./v2-helpers.js";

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
const DONE: UpstreamResult = { ok: true, result: { stopReason: "end_turn" } };
const text = (body: string) => [{ type: "text", text: body }];

type View = Record<string, unknown>;
interface Msg {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code?: number; message?: string; data?: Record<string, unknown> };
}

/** The pushes a client got for the session's queue, oldest first. */
const pushes = (client: TestClient, sessionId: string): View[] =>
  (
    client
      .notifications("_zcode/queue_changed")
      .filter((m) => m.params?.sessionId === sessionId) as Msg[]
  ).map((m) => m.params as View);

/** The newest queue view a client was pushed for the session. */
const lastView = (client: TestClient, sessionId: string): View | undefined =>
  pushes(client, sessionId).at(-1);

/** Wait until the newest pushed view matches. */
async function pushed(client: TestClient, sessionId: string, view: Record<string, unknown>) {
  await until(() => expect(lastView(client, sessionId)).toMatchObject(view));
}

const promptTexts = (upstream: FakeUpstream): unknown[] =>
  upstream.calls.filter((c) => c.method === "session/prompt").map((c) => c.params.prompt);

const NOT_ALLOWED = { allowed: false, reasonCode: "queue.actionUnsupported" };

it("an idle session answers an empty queue, which starts a turn at once", async () => {
  const { relay, upstream } = await startRelay();
  const client = await connect(relay);
  const sid = await newSession(client, upstream, "s-idle");

  const read = await client.request("_zcode/queue/get", { sessionId: sid });
  expect(read.result).toEqual({
    view: {
      queue: { items: [], autoDrain: true },
      inputRouting: { mode: "startNow" },
      availability: {
        queueEdit: NOT_ALLOWED,
        sendQueuedNow: { allowed: true },
        setFollowupMode: NOT_ALLOWED,
      },
      followupMode: "queue",
    },
  });
});

it("a prompt behind a running turn is pushed to every holder, and leaves the queue when its turn begins", async () => {
  const { relay, upstream } = await startRelay();
  const a = await connect(relay);
  const b = await connect(relay);
  const sid = await newSession(a, upstream, "s-queued");
  await b.request("session/resume", { sessionId: sid, cwd: WORKSPACE });
  const releases = holdPrompts(upstream);
  await a.request("session/prompt", { sessionId: sid, prompt: text("one") });
  await until(() => expect(releases).toHaveLength(1));

  const queued = await a.request("session/prompt", { sessionId: sid, prompt: text("two") });
  const itemId = (queued.result as { messageId: string }).messageId;
  expect(queued.result).toMatchObject({
    _meta: { zcode: { delivery: "queued", position: 1, queueItemId: itemId } },
  });

  const waiting = {
    queue: {
      items: [
        {
          queueItemId: itemId,
          kind: "sendText",
          text: "two",
          dispatch: { state: "queued" },
          order: { queuePosition: 1 },
          admittedAt: expect.any(Number),
        },
      ],
      autoDrain: true,
    },
    inputRouting: { mode: "enqueue" },
    availability: { sendQueuedNow: { allowed: false, reasonCode: "guard.queuePromotionBusy" } },
  };
  await pushed(a, sid, waiting);
  await pushed(b, sid, waiting);
  expect((await b.request("_zcode/queue/get", { sessionId: sid })).result).toMatchObject({
    view: waiting,
  });

  // The first turn ends: the waiting one's turn begins, and it is no longer an item.
  releases[0](DONE);
  await until(() => expect(releases).toHaveLength(2));
  await pushed(b, sid, { queue: { items: [] }, inputRouting: { mode: "enqueue" } });
  releases[1](DONE);
  await pushed(b, sid, { queue: { items: [] }, inputRouting: { mode: "startNow" } });
});

it("delete and reorder answer with the view, and a deleted prompt never runs", async () => {
  const { relay, upstream } = await startRelay();
  const a = await connect(relay);
  const sid = await newSession(a, upstream, "s-edit");
  const releases = holdPrompts(upstream);
  const id = async (body: string): Promise<string> =>
    (
      (await a.request("session/prompt", { sessionId: sid, prompt: text(body) })).result as {
        messageId: string;
      }
    ).messageId;
  await id("one");
  const b = await id("two");
  const c = await id("three");
  const d = await id("four");

  const gone = await a.request("_zcode/queue/delete", { sessionId: sid, queueItemId: c });
  expect(gone.result).toMatchObject({
    ack: { status: "accepted" },
    view: { queue: { items: [{ queueItemId: b }, { queueItemId: d }] } },
  });
  // One already gone is the state the command asked for.
  expect(await a.request("_zcode/queue/delete", { sessionId: sid, queueItemId: c })).toMatchObject({
    result: { ack: { status: "noop" } },
  });

  const moved = await a.request("_zcode/queue/reorder", {
    sessionId: sid,
    queueItemId: d,
    beforeQueueItemId: b,
  });
  expect(moved.result).toMatchObject({
    ack: { status: "accepted" },
    view: {
      queue: {
        items: [{ queueItemId: d }, { queueItemId: b }],
      },
    },
  });
  const stale = await a.request("_zcode/queue/reorder", {
    sessionId: sid,
    queueItemId: c,
    beforeQueueItemId: null,
  });
  expect(stale.error).toMatchObject({ data: { reasonCode: "queue.itemMissing" } });

  // Let the three turns that remain run, each as it starts.
  for (let turn = 0; turn < 3; turn += 1) {
    await until(() => expect(releases.length).toBeGreaterThan(turn));
    releases[turn](DONE);
  }
  await pushed(a, sid, { queue: { items: [] }, inputRouting: { mode: "startNow" } });
  expect(promptTexts(upstream)).toEqual([text("one"), text("four"), text("two")]);
});

it("send now is refused under a running turn, and starts a waiting prompt once the drain is off", async () => {
  const { relay, upstream } = await startRelay();
  const a = await connect(relay);
  const sid = await newSession(a, upstream, "s-now");
  const releases = holdPrompts(upstream);
  await a.request("session/prompt", { sessionId: sid, prompt: text("one") });
  const waiting = await a.request("session/prompt", { sessionId: sid, prompt: text("two") });
  const itemId = (waiting.result as { messageId: string }).messageId;

  const busy = await a.request("_zcode/queue/sendNow", { sessionId: sid, queueItemId: itemId });
  expect(busy.error).toMatchObject({ data: { reasonCode: "guard.queuePromotionBusy" } });

  const paused = await a.request("_zcode/queue/setAutoDrain", {
    sessionId: sid,
    autoDrain: false,
  });
  expect(paused.result).toMatchObject({
    ack: { status: "accepted" },
    view: { queue: { autoDrain: false, pauseReason: "manual" } },
  });
  releases[0](DONE);
  // The turn ended and nothing took its place.
  await pushed(a, sid, {
    queue: { autoDrain: false, items: [{ queueItemId: itemId }] },
    inputRouting: { mode: "startNow" },
  });
  expect(promptTexts(upstream)).toEqual([text("one")]);

  const now = await a.request("_zcode/queue/sendNow", { sessionId: sid, queueItemId: itemId });
  expect(now.result).toMatchObject({
    ack: { status: "accepted" },
    view: { queue: { items: [] } },
  });
  await until(() => expect(releases).toHaveLength(2));
  expect(promptTexts(upstream)).toEqual([text("one"), text("two")]);
  releases[1](DONE);
});

it("the drain back on starts the head; what this queue lacks is refused by name", async () => {
  const { relay, upstream } = await startRelay();
  const a = await connect(relay);
  const sid = await newSession(a, upstream, "s-drain");
  const releases = holdPrompts(upstream);
  await a.request("session/prompt", { sessionId: sid, prompt: text("one") });
  await a.request("session/prompt", { sessionId: sid, prompt: text("two") });
  await a.request("_zcode/queue/setAutoDrain", { sessionId: sid, autoDrain: false });
  releases[0](DONE);
  await pushed(a, sid, { inputRouting: { mode: "startNow" }, queue: { autoDrain: false } });
  expect(releases).toHaveLength(1);

  const resumed = await a.request("_zcode/queue/setAutoDrain", { sessionId: sid, autoDrain: true });
  expect(resumed.result).toMatchObject({ ack: { status: "accepted" } });
  await until(() => expect(releases).toHaveLength(2));
  // Already as asked: nothing to do, and the view says so.
  expect(
    await a.request("_zcode/queue/setAutoDrain", { sessionId: sid, autoDrain: true }),
  ).toMatchObject({ result: { ack: { status: "noop" }, view: { queue: { autoDrain: true } } } });

  for (const method of ["_zcode/queue/edit", "_zcode/queue/setMode", "_zcode/queue/lockEdit"]) {
    const refused = await a.request(method, {
      sessionId: sid,
      queueItemId: "whatever",
      newText: "x",
      editorId: "e",
      mode: "guide",
    });
    expect(refused.error, method).toMatchObject({
      data: { reasonCode: "queue.actionUnsupported" },
    });
  }
  releases[1](DONE);
});

it("a V1 connection is told none of it", async () => {
  const { relay, upstream } = await startRelay();
  const editor = await connectV1(relay);
  const sid = await newSessionV1(editor, upstream, "s-v1");
  const app = await connect(relay);
  await app.request("session/resume", { sessionId: sid, cwd: WORKSPACE });
  const releases = holdPrompts(upstream);
  await app.request("session/prompt", { sessionId: sid, prompt: text("one") });
  await app.request("session/prompt", { sessionId: sid, prompt: text("two") });
  await until(() =>
    expect(lastView(app, sid)).toMatchObject({ queue: { items: [{ text: "two" }] } }),
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(editor.notifications("_zcode/queue_changed")).toEqual([]);
  releases[0](DONE);
  await until(() => expect(releases).toHaveLength(2));
  releases[1](DONE);
});
