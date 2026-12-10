/**
 * Upstream asks of a Relay Bridge (ADR-0040): permission and elicitation
 * requests forwarded to the attached V2 clients through the shared
 * first-answer-wins race, the offline hold, the cancel escapes and the
 * timeout — the `handlers/server-requests.ts` §6 contract, relay edition.
 */

import type * as acp from "@agentclientprotocol/sdk/unstable";

import { afterEach, describe, expect, it, vi } from "vitest";

import { ClientRegistry, type ClientLike } from "../src/remote/broadcast.js";
import type { ClientHandle } from "../src/remote/client-handle.js";
import { RelayInteractions } from "../src/relay/interactions.js";
import type { UpstreamRequest } from "../src/relay/upstream.js";

const PERMISSION = "session/request_permission";
const ELICITATION = "elicitation/create";

function permission(sessionId = "s1"): UpstreamRequest {
  return { id: 1, method: PERMISSION, params: { sessionId, toolCall: { title: "rm -rf" } } };
}

interface FakeClient {
  cx: ClientLike;
  signals: Array<AbortSignal | undefined>;
  asked: string[];
  params: unknown[];
}

function fakeClient(onRequest?: (method: string) => Promise<unknown>): FakeClient {
  const signals: Array<AbortSignal | undefined> = [];
  const asked: string[] = [];
  const params: unknown[] = [];
  const cx = {
    connectionContext: {},
    notify: () => Promise.resolve(),
    request(method: string, requestParams?: unknown, options?: acp.SendRequestOptions) {
      asked.push(method);
      params.push(requestParams);
      signals.push(options?.cancellationSignal);
      return onRequest ? onRequest(method) : Promise.resolve({ outcome: { outcome: "selected" } });
    },
  } as unknown as ClientLike;
  return { cx, signals, asked, params };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Let microtasks (and nothing else) run out. */
async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

function settled(flag: { done: boolean }): boolean {
  return flag.done;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("RelayInteractions.forward", () => {
  it("asks every client and answers the upstream with the first reply", async () => {
    const registry = new ClientRegistry();
    const slow = fakeClient(() => sleep(30).then(() => "slow"));
    const fast = fakeClient(() => Promise.resolve("fast"));
    registry.add(slow.cx);
    registry.add(fast.cx);
    const events: string[] = [];
    const interactions = new RelayInteractions(registry, {
      onOpen: (sid) => events.push(`open:${sid}`),
      onSettle: (sid) => events.push(`settle:${sid}`),
    });

    const outcome = await interactions.forward(permission("s1"), 1_000);
    expect(outcome).toEqual({ ok: true, result: "fast" });
    expect(slow.asked).toEqual([PERMISSION]);
    expect(fast.asked).toEqual([PERMISSION]);
    // The loser's dialog is dismissed; the winner's is not.
    expect(slow.signals[0]?.aborted).toBe(true);
    expect(fast.signals[0]?.aborted).toBe(false);
    expect(events).toEqual(["open:s1", "settle:s1"]);
    expect(interactions.openCount()).toBe(0);
  });

  it("refuses a method the relay does not forward, without asking anyone", async () => {
    const registry = new ClientRegistry();
    const client = fakeClient();
    registry.add(client.cx);
    const interactions = new RelayInteractions(registry);

    const outcome = await interactions.forward(
      { id: 9, method: "fs/read_text_file", params: { sessionId: "s1" } },
      1_000,
    );
    expect(outcome).toEqual({
      ok: false,
      error: { code: -32601, message: "bridge unsupported: fs/read_text_file" },
    });
    expect(client.asked).toEqual([]);
  });

  it("with nobody attached the ask HOLDS until a client re-attaches", async () => {
    vi.useFakeTimers();
    const registry = new ClientRegistry();
    const events: string[] = [];
    const interactions = new RelayInteractions(registry, {
      onOpen: () => events.push("open"),
      onSettle: () => events.push("settle"),
    });
    const flag = { done: false };
    const pending = interactions.forward(permission("s1"), 60_000).then((outcome) => {
      flag.done = true;
      return outcome;
    });
    await flush();
    // Not declined, not failed: the turn waits for a reconnect.
    expect(flag.done).toBe(false);
    expect(interactions.openCount()).toBe(1);
    expect(events).toEqual(["open"]);

    const reconnected = fakeClient(() => Promise.resolve({ outcome: { outcome: "cancelled" } }));
    registry.add(reconnected.cx);
    interactions.resendPending(reconnected.cx as unknown as ClientHandle, "s2");
    await vi.advanceTimersByTimeAsync(299);
    expect(reconnected.asked).toEqual([]); // another session's reconnect is not asked
    interactions.resendPending(reconnected.cx as unknown as ClientHandle, "s1");
    await vi.advanceTimersByTimeAsync(301);
    expect(reconnected.asked).toEqual([PERMISSION]);
    expect(await pending).toEqual({ ok: true, result: { outcome: { outcome: "cancelled" } } });
    expect(events).toEqual(["open", "settle"]);
    expect(interactions.openCount()).toBe(0);
  });

  it("every client dying mid-wait holds the ask (the phone-sleep case)", async () => {
    const registry = new ClientRegistry();
    let drop!: (error: Error) => void;
    const client = fakeClient(
      () =>
        new Promise((_resolve, reject) => {
          drop = reject;
        }),
    );
    registry.add(client.cx);
    const interactions = new RelayInteractions(registry);

    const flag = { done: false };
    const pending = interactions.forward(permission(), 60_000).then((outcome) => {
      flag.done = true;
      return outcome;
    });
    await flush();
    // The connection is gone BEFORE its request reports the failure.
    registry.remove(client.cx);
    drop(new Error("connection closed"));
    await flush();
    expect(settled(flag)).toBe(false);
    expect(interactions.openCount()).toBe(1);
    // The escape for a turn nobody will answer any more.
    interactions.cancelAll();
    expect(await pending).toEqual({ ok: true, result: { outcome: { outcome: "cancelled" } } });
  });

  it("fails with the first error when every remaining client cannot answer", async () => {
    const registry = new ClientRegistry();
    const a = fakeClient(() => Promise.reject(new Error("boom-a")));
    const b = fakeClient(() => Promise.reject(new Error("boom-b")));
    registry.add(a.cx);
    registry.add(b.cx);
    const interactions = new RelayInteractions(registry);

    const outcome = await interactions.forward(permission(), 1_000);
    expect(outcome).toEqual({ ok: false, error: { code: -32603, message: "boom-a" } });
  });

  it("keeps a structured error code the clients' failure carried", async () => {
    const registry = new ClientRegistry();
    registry.add(fakeClient(() => Promise.reject({ code: -32002, message: "no such session" })).cx);
    const outcome = await new RelayInteractions(registry).forward(permission(), 1_000);
    expect(outcome).toEqual({ ok: false, error: { code: -32002, message: "no such session" } });
  });

  it("the timeout answers the safe cancel — for a permission and an elicitation", async () => {
    vi.useFakeTimers();
    const interactions = new RelayInteractions(new ClientRegistry());
    const permission_ = interactions.forward(permission(), 50);
    await vi.advanceTimersByTimeAsync(50);
    expect(await permission_).toEqual({ ok: true, result: { outcome: { outcome: "cancelled" } } });
    expect(interactions.openCount()).toBe(0);

    const elicitation = interactions.forward(
      { id: 2, method: ELICITATION, params: { sessionId: "s1", message: "Which file?" } },
      50,
    );
    await vi.advanceTimersByTimeAsync(50);
    expect(await elicitation).toEqual({ ok: true, result: { action: "cancel" } });
  });

  it("a timeout racer never surfaces the ask's own rejection as unhandled", async () => {
    // Regression: the racer detached the ask's promise through `.finally`,
    // whose chained promise rejects with nobody observing it.
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const registry = new ClientRegistry();
      registry.add(fakeClient(() => Promise.reject(new Error("boom"))).cx);
      const outcome = await new RelayInteractions(registry).forward(permission(), 10_000);
      expect(outcome).toEqual({ ok: false, error: { code: -32603, message: "boom" } });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("a timeout of 0 waits forever", async () => {
    vi.useFakeTimers();
    const interactions = new RelayInteractions(new ClientRegistry());
    const flag = { done: false };
    const pending = interactions.forward(permission(), 0).then((outcome) => {
      flag.done = true;
      return outcome;
    });
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(settled(flag)).toBe(false);
    interactions.cancelAll();
    expect(await pending).toEqual({ ok: true, result: { outcome: { outcome: "cancelled" } } });
  });
});

describe("RelayInteractions permission detail", () => {
  it("folds the antigravity run_command input into title and content", async () => {
    const registry = new ClientRegistry();
    const client = fakeClient();
    registry.add(client.cx);
    const interactions = new RelayInteractions(registry);
    const request: UpstreamRequest = {
      id: 3,
      method: PERMISSION,
      params: {
        sessionId: "s1",
        toolCall: {
          toolCallId: "tc1",
          title: "run_command",
          kind: "execute",
          rawInput: {
            CommandLine: 'grep -rn "ChartPreview" src/\nsecond line',
            WaitMsBeforeAsync: 5000,
            toolSummary: "Check ChartPreview usages",
          },
        },
        options: [{ optionId: "allow", name: "Allow" }],
      },
    };

    await interactions.forward(request, 1_000);

    const sent = client.params[0] as { toolCall: Record<string, unknown> };
    // Title carries the command's head line; content carries the full command.
    expect(sent.toolCall.title).toBe('run_command: grep -rn "ChartPreview" src/');
    const content = sent.toolCall.content as Array<{ content: { text: string } }>;
    expect(content[0]?.content.text).toBe('grep -rn "ChartPreview" src/\nsecond line');
    // The upstream object stays for clients that render rawInput.
    expect(sent.toolCall.rawInput).toEqual(
      (request.params.toolCall as Record<string, unknown>).rawInput,
    );
    expect(client.asked).toEqual([PERMISSION]);
  });

  it("falls back to toolSummary when the input names no command", async () => {
    const registry = new ClientRegistry();
    const client = fakeClient();
    registry.add(client.cx);
    const interactions = new RelayInteractions(registry);

    await interactions.forward(
      {
        id: 4,
        method: PERMISSION,
        params: {
          sessionId: "s1",
          toolCall: {
            toolCallId: "tc2",
            title: "run_command",
            rawInput: { WaitMsBeforeAsync: 5000, toolSummary: "Check usages" },
          },
          options: [],
        },
      },
      1_000,
    );

    const sent = client.params[0] as { toolCall: Record<string, unknown> };
    expect(sent.toolCall.title).toBe("run_command: Check usages");
    const content = sent.toolCall.content as Array<{ content: { text: string } }>;
    expect(content[0]?.content.text).toBe("Check usages");
  });

  it("keeps an upstream content block and never double-joins the title", async () => {
    const registry = new ClientRegistry();
    const client = fakeClient();
    registry.add(client.cx);
    const interactions = new RelayInteractions(registry);
    const content = [{ type: "content", content: { type: "text", text: "own detail" } }];

    await interactions.forward(
      {
        id: 5,
        method: PERMISSION,
        params: {
          sessionId: "s1",
          toolCall: {
            toolCallId: "tc3",
            title: 'grep -rn "ChartPreview" src/',
            rawInput: { CommandLine: 'grep -rn "ChartPreview" src/' },
            content,
          },
          options: [],
        },
      },
      1_000,
    );

    const sent = client.params[0] as { toolCall: Record<string, unknown> };
    expect(sent.toolCall.title).toBe('grep -rn "ChartPreview" src/');
    expect(sent.toolCall.content).toBe(content);
  });

  it("elicitation params are forwarded untouched", async () => {
    const registry = new ClientRegistry();
    const client = fakeClient();
    registry.add(client.cx);
    // Asked because it declared the form (see "forms" below).
    registry.recordFormCapability(client.cx, true);
    const interactions = new RelayInteractions(registry);
    const params = { sessionId: "s1", message: "Which file?" };

    await interactions.forward({ id: 6, method: ELICITATION, params }, 1_000);

    expect(client.params[0]).toBe(params);
  });
});

function elicitation(sessionId = "s1"): UpstreamRequest {
  return { id: 2, method: ELICITATION, params: { sessionId, message: "Which file?" } };
}

describe("RelayInteractions forms", () => {
  it("asks the connections that declared the form alone, and answers with one of them", async () => {
    const registry = new ClientRegistry();
    const plain = fakeClient();
    const declared = fakeClient(() =>
      sleep(10).then(() => ({ action: "accept", content: { q_0: "a" } })),
    );
    registry.add(plain.cx);
    registry.add(declared.cx);
    registry.recordFormCapability(declared.cx, true);
    const events: string[] = [];
    const interactions = new RelayInteractions(registry, {
      onOpen: () => events.push("open"),
      onSettle: () => events.push("settle"),
    });

    const outcome = await interactions.forward(elicitation(), 1_000);
    expect(outcome).toEqual({ ok: true, result: { action: "accept", content: { q_0: "a" } } });
    // An editor that declared nothing is never sent what it cannot take.
    expect(plain.asked).toEqual([]);
    expect(declared.asked).toEqual([ELICITATION]);
    expect(events).toEqual(["open", "settle"]);
  });

  it("attached and none able to take a form: fails at once, nobody asked", async () => {
    const registry = new ClientRegistry();
    const client = fakeClient();
    registry.add(client.cx);
    const events: string[] = [];
    const interactions = new RelayInteractions(registry, {
      onOpen: () => events.push("open"),
    });

    // Timeout 0 is "forever": the answer must not wait for it.
    const outcome = await interactions.forward(elicitation(), 0);
    expect(outcome).toEqual({
      ok: false,
      error: { code: -32601, message: "no attached client can answer an elicitation" },
    });
    expect(client.asked).toEqual([]);
    expect(interactions.openCount()).toBe(0);
    expect(events).toEqual([]);
  });

  it("with nobody attached the form holds like a permission; a client that cannot take it ends the wait unasked", async () => {
    vi.useFakeTimers();
    const registry = new ClientRegistry();
    const interactions = new RelayInteractions(registry);
    const flag = { done: false };
    const pending = interactions.forward(elicitation(), 0).then((outcome) => {
      flag.done = true;
      return outcome;
    });
    await flush();
    expect(flag.done).toBe(false);
    expect(interactions.openCount()).toBe(1);

    const editor = fakeClient();
    registry.add(editor.cx);
    interactions.resendPending(editor.cx as unknown as ClientHandle, "s1");
    await flush();
    expect(editor.asked).toEqual([]);
    // The cancel a timeout would have given — now, since there is no timeout.
    expect(await pending).toEqual({ ok: true, result: { action: "cancel" } });
    expect(interactions.openCount()).toBe(0);
  });

  it("a client that declared the form re-attaching to the held ask is asked, and answers it", async () => {
    vi.useFakeTimers();
    const registry = new ClientRegistry();
    const interactions = new RelayInteractions(registry);
    const pending = interactions.forward(elicitation(), 0);
    await flush();
    expect(interactions.openCount()).toBe(1);

    const phone = fakeClient(() => Promise.resolve({ action: "accept", content: { q_0: "a" } }));
    registry.add(phone.cx);
    registry.recordFormCapability(phone.cx, true);
    interactions.resendPending(phone.cx as unknown as ClientHandle, "s1");
    await vi.advanceTimersByTimeAsync(301);
    expect(phone.asked).toEqual([ELICITATION]);
    expect(await pending).toEqual({
      ok: true,
      result: { action: "accept", content: { q_0: "a" } },
    });
  });
});

describe("RelayInteractions cancel escapes", () => {
  it("cancelSession answers that session's asks cancelled and leaves the rest", async () => {
    const registry = new ClientRegistry();
    const interactions = new RelayInteractions(registry);
    const first = interactions.forward(permission("s1"), 60_000);
    const second = interactions.forward(permission("s2"), 60_000);
    await flush();
    expect(interactions.openCount()).toBe(2);

    interactions.cancelSession("s1");
    expect(await first).toEqual({ ok: true, result: { outcome: { outcome: "cancelled" } } });
    expect(interactions.openCount()).toBe(1);

    interactions.cancelAll();
    expect(await second).toEqual({ ok: true, result: { outcome: { outcome: "cancelled" } } });
    expect(interactions.openCount()).toBe(0);
  });

  it("cancelSession on an idle session is a no-op", () => {
    const interactions = new RelayInteractions(new ClientRegistry());
    expect(() => interactions.cancelSession("nope")).not.toThrow();
    expect(interactions.openCount()).toBe(0);
  });
});
