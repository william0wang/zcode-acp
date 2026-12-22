/**
 * A hosted relay read over its real stdio framing: the lines the relay writes
 * are JSON, and `JSON.stringify` leaves U+2028/U+2029 raw inside strings —
 * a reader that breaks a line at either loses the frame.
 */

import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import { expect, it, vi } from "vitest";

import { HostedRelay, type Frame, type SpawnRelayFn } from "../src/relay/hosted-relay.js";
import { PROFILE } from "./relay-helpers.js";

/** A fake relay: answers the handshake and every request through `reply`. */
function fakeRelay(reply: (request: Frame) => Frame | undefined) {
  const proc = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  proc.stdin.on("data", (line) => {
    const request = JSON.parse(String(line)) as Frame;
    const answer =
      request.method === "initialize"
        ? { id: request.id, result: { agentCapabilities: {} } }
        : reply(request);
    if (answer) proc.stdout.write(`${JSON.stringify(answer)}\n`);
  });
  const spawnRelay: SpawnRelayFn = () => proc as unknown as ReturnType<SpawnRelayFn>;
  return { proc, spawnRelay };
}

it("reads a relay frame that carries a raw U+2028/U+2029 inside a string", async () => {
  const text = "脑膜转移\u2029临床诊疗\u2028共识";
  const frames: Frame[] = [];
  const { proc, spawnRelay } = fakeRelay((request) =>
    request.method === "echo" ? { id: request.id, result: { text } } : undefined,
  );
  const relay = new HostedRelay(PROFILE, "/work", { spawn: spawnRelay, env: {} });
  relay.onFrame = (frame) => frames.push(frame);
  await relay.start();

  const response = await relay.request("echo", {}, 2_000);
  expect(response).toEqual({ ok: true, result: { text } });

  // A notification frame with the same characters is routed whole as well.
  proc.stdout.write(`${JSON.stringify({ method: "notice", params: { text } })}\n`);
  await vi.waitFor(() => expect(frames).toEqual([{ method: "notice", params: { text } }]));
  relay.killNow();
});
