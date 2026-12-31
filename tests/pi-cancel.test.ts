import { expect, it, onTestFinished, vi } from "vitest";

import { PiAgent } from "../src/engines/pi/agent.js";
import { PiRpcProcess, type PiRecord } from "../src/engines/pi/rpc.js";
import * as sessions from "../src/engines/pi/sessions.js";
import { TestClient, duplex } from "./v2-helpers.js";

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

it("drops a prompt cancelled during its title update and titles the retry", async () => {
  const sessionId = "fresh";
  const commands: PiRecord[] = [];
  const aborted = signal();
  vi.spyOn(sessions, "findExecutable").mockReturnValue(process.execPath);
  vi.spyOn(PiRpcProcess, "launch").mockImplementation(({ cwd, onEvent }) => {
    return {
      cwd,
      alive: true,
      close: async () => {},
      write(command: PiRecord) {
        commands.push(command);
        // An idle pi has no run to settle on abort.
        if (command.type === "abort") aborted.resolve();
      },
      async request(command: PiRecord) {
        switch (command.type) {
          case "get_available_models":
            return { models: [{ provider: "test", id: "model" }] };
          case "get_state":
            return { sessionId, messageCount: 0 };
          case "prompt":
            commands.push(command);
            onEvent({ type: "agent_settled" });
        }
        return {};
      },
    } as unknown as PiRpcProcess;
  });
  const agent = new PiAgent({ launch: () => ({ command: process.execPath, args: [], env: {} }) });
  const { agentSide, clientSide } = duplex();
  // Hold the SDK's outbound title write while inbound requests keep flowing.
  const writingTitle = signal();
  const release = signal();
  const writer = agentSide.writable.getWriter();
  agentSide.writable = new WritableStream({
    async write(frame) {
      const params = frame.params as { update?: { sessionUpdate: string } } | undefined;
      if (params?.update?.sessionUpdate === "session_info_update") {
        writingTitle.resolve();
        await release.promise;
      }
      await writer.write(frame);
    },
  });
  agent.buildApp().connect(agentSide as never);
  const client = new TestClient(clientSide);
  onTestFinished(async () => {
    release.resolve();
    client.close();
    await agent.shutdown();
    vi.restoreAllMocks();
  });
  const init = await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
  expect(init.error).toBeUndefined();
  const fresh = await client.request("session/new", { cwd: process.cwd(), mcpServers: [] });
  expect(fresh.result).toMatchObject({ sessionId });
  const prompt = (text: string, ...extra: PiRecord[]) =>
    client.request("session/prompt", { sessionId, prompt: [{ type: "text", text }, ...extra] });

  const first = prompt("discard", { type: "image", data: "AQID", mimeType: "image/png" });
  await writingTitle.promise;
  const queued = prompt("queued");
  await client.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
  await aborted.promise;
  const retry = prompt("retry");
  release.resolve();

  expect((await first).result).toStrictEqual({ stopReason: "cancelled" });
  expect((await queued).result).toStrictEqual({ stopReason: "cancelled" });
  expect((await retry).result).toStrictEqual({ stopReason: "end_turn" });
  expect(commands).toEqual([
    { type: "clear_queue" },
    { type: "abort" },
    { type: "prompt", message: "retry" },
  ]);
  const titles = client
    .sessionUpdates()
    .filter(({ update }) => update.sessionUpdate === "session_info_update");
  expect(titles.map(({ update }) => update.title)).toEqual(["discard", "retry"]);
});
