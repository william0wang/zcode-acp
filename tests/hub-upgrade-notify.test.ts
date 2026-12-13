/**
 * The post-update step (src/remote/hub-upgrade-notify.ts): the executable of
 * the dist just written is built first — with or without a hub — and the hub
 * is poked afterwards. The module runs its work the moment it is imported (it
 * is `pnpm build`'s last step and the npm postinstall's payload), so each
 * case imports it afresh with the build and the network answered by mocks:
 * nothing is compiled and no hub is contacted.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  compileInChild: vi.fn(),
  loadUserConfig: vi.fn(),
}));

vi.mock("../src/runtime.js", () => ({ compileInChild: mocks.compileInChild }));
vi.mock("../src/config/user-config.js", () => ({ loadUserConfig: mocks.loadUserConfig }));

const exit = vi.fn();
const fetchMock = vi.fn();

/** Imports the module — which runs the step — and waits until it has exited. */
async function run(): Promise<void> {
  vi.resetModules();
  await import("../src/remote/hub-upgrade-notify.js");
  await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
}

beforeEach(() => {
  mocks.compileInChild.mockReset();
  mocks.loadUserConfig.mockReset().mockReturnValue({ remote: {} });
  fetchMock.mockReset().mockResolvedValue(new Response(null, { status: 200 }));
  exit.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(process, "exit").mockImplementation(exit as never);
  vi.stubEnv("ZCODE_ACP_REMOTE_TOKEN", "");
  vi.stubEnv("ZCODE_ACP_HUB_PORT", "");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("the post-update step", () => {
  it("builds the executable of the new dist when no hub is configured — that is the whole step", async () => {
    await run();

    expect(mocks.compileInChild).toHaveBeenCalledTimes(1);
    expect(mocks.compileInChild).toHaveBeenCalledWith(60_000);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("builds BEFORE it pokes the hub, so the hub's restart lands on the executable", async () => {
    mocks.loadUserConfig.mockReturnValue({ remote: { token: "t0k", hubPort: 18399 } });
    await run();

    expect(mocks.compileInChild).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:18399/api/upgrade",
      expect.objectContaining({ method: "POST", headers: { Authorization: "Bearer t0k" } }),
    );
    expect(mocks.compileInChild.mock.invocationCallOrder[0]).toBeLessThan(
      fetchMock.mock.invocationCallOrder[0]!,
    );
  });

  it("still pokes the hub and exits 0 when the build throws — an install never depends on it", async () => {
    const said: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      said.push(String(chunk));
      return true;
    });
    mocks.compileInChild.mockImplementation(() => {
      throw new Error("bun build crashed");
    });
    mocks.loadUserConfig.mockReturnValue({ remote: { token: "t0k" } });
    await run();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(said.join("")).toContain("compile failed (bun build crashed)");
  });

  it("exits 0 when the hub is unreachable, and when it refuses", async () => {
    mocks.loadUserConfig.mockReturnValue({ remote: { token: "t0k" } });

    fetchMock.mockRejectedValue(new Error("connect ECONNREFUSED"));
    await run();
    fetchMock.mockResolvedValue(new Response(null, { status: 401 }));
    await run();

    expect(mocks.compileInChild).toHaveBeenCalledTimes(2);
  });
});
