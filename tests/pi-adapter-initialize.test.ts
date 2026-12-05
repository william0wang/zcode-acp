/**
 * The initialize outcomes of the pi adapter (found, not installed, no
 * models, no credentials at all), the advertised Capability Contract, the
 * `authenticate` answer, and the PATH resolution the binary lookup uses.
 */

import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { findExecutable } from "../src/engines/pi/sessions.js";
import { startAdapter, type AdapterHarness } from "./pi-adapter-helpers.js";

/** pi signs in from a terminal: the one entry a client is shown, wherever credentials are missing. */
const AUTH_METHODS = [{ id: "pi", name: "Sign in to pi (run: pi auth login in a terminal)" }];

interface RpcError {
  code?: number;
  message?: string;
  data?: unknown;
}

async function initializeError(harness: AdapterHarness): Promise<RpcError> {
  return harness.call
    .request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "t", version: "0" },
    })
    .then(
      () => ({ code: undefined }),
      (err: RpcError) => err,
    );
}

describe("pi adapter initialize", () => {
  it("answers the handshake with pi's capability contract", async () => {
    const harness = await startAdapter({});
    try {
      const response = await harness.call.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "t", version: "0" },
      });
      expect(response).toMatchObject({
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true },
          sessionCapabilities: { list: {}, resume: {}, fork: {}, delete: {}, title: {} },
        },
        authMethods: AUTH_METHODS,
      });
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("answers authenticate with the terminal command: nothing ACP can do would sign in", async () => {
    const harness = await startAdapter({});
    try {
      const error = await harness.call.request("authenticate", { methodId: "pi" }).then(
        () => ({ code: undefined }),
        (err: RpcError) => err,
      );
      // Not a success: a client that retried would only hit the same refusal.
      expect(error.code).toBe(-32603);
      expect(error.message).toContain("pi auth login");
      expect(error.data).toMatchObject({ authMethods: AUTH_METHODS });
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("rejects with -32603 and the install command when pi is not on PATH", async () => {
    const harness = await startAdapter({
      withoutPi: true,
      isolatedPath: true,
      skipHandshake: true,
    });
    try {
      const error = await initializeError(harness);
      expect(error.code).toBe(-32603);
      expect(error.message).toContain("pi is not installed");
      expect(error.message).toContain("npm i -g @earendil-works/pi-coding-agent");
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("rejects with -32000 (auth required) and authMethods when pi has no model", async () => {
    const harness = await startAdapter({ env: { FAKE_PI_MODELS: "[]" }, skipHandshake: true });
    try {
      const error = await initializeError(harness);
      expect(error.code).toBe(-32000);
      expect(error.message).toContain("pi has no model available");
      expect(error.data).toMatchObject({ authMethods: AUTH_METHODS });
      // session/new carries the same verdict at the handler level, but on an
      // SDK connection it is unreachable here BY DESIGN: the SDK answers
      // -32600 to every request until an initialize SUCCEEDS, and this
      // initialize intentionally failed. session/new re-runs ensureAvailable
      // for the reachable case (models present at initialize, gone at
      // session/new) — same RequestError, same data.
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("reads a pi that exits on its no-models text as missing credentials, keeping pi's own guidance", async () => {
    // pi 1.8.0 with no configured provider never answers the probe: it prints
    // its sign-in help to stderr and exits 1 (dist/main.js).
    const harness = await startAdapter({ env: { FAKE_PI_NO_MODELS: "1" }, skipHandshake: true });
    try {
      const error = await initializeError(harness);
      expect(error.code).toBe(-32000);
      expect(error.message).toContain("pi has no model available — ");
      expect(error.message).toContain("No models available");
      expect(error.message).toContain("Run /login");
      expect(error.data).toMatchObject({ authMethods: AUTH_METHODS });
    } finally {
      await harness.close();
    }
  }, 30_000);
});

describe("findExecutable", () => {
  it("finds an executable by name across PATH", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "pi-path-test-"));
    try {
      const file = path.join(dir, "pi");
      writeFileSync(file, "#!/bin/sh\nexit 0\n", "utf8");
      chmodSync(file, 0o755);
      expect(findExecutable("pi", { PATH: `/nonexistent:${dir}` })).toBe(file);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns undefined (never throws) for a missing binary or non-executable file", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "pi-path-test-"));
    try {
      writeFileSync(path.join(dir, "pi"), "not executable", "utf8");
      expect(findExecutable("pi", { PATH: dir })).toBeUndefined();
      expect(findExecutable("pi", { PATH: "" })).toBeUndefined();
      expect(findExecutable("pi", {})).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
