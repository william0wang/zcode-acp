/**
 * Test harness for the pi Engine Adapter (ADR-0040): builds the real agent
 * app, connects it to the SDK's client app in-memory, and points the default
 * launcher at a `pi` shim on a fake PATH that execs the fake-pi fixture —
 * so every test runs a REAL child process through the adapter's default
 * spawn path (binary resolution, argv, env included).
 */

import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";
import process from "node:process";

import * as acp from "@agentclientprotocol/sdk/unstable";
import { expect } from "vitest";

import { PiAgent } from "../src/engines/pi/agent.js";

export const FAKE_PI = fileURLToPath(new URL("./fixtures/fake-pi/fake-pi.mjs", import.meta.url));

export interface PermissionAsk {
  params: acp.RequestPermissionRequest;
  /** What the fake client answered (null = a cancelled outcome, or still unanswered). */
  answered: string | null;
  /** The agent cancelled the ask (`$/cancel_request` reached the client). */
  cancelled: boolean;
}

export interface ElicitationAsk {
  params: Record<string, unknown>;
  /** The form's content the fake client accepted (null = declined; undefined = still open). */
  answered: Record<string, unknown> | null | undefined;
  /** The agent cancelled the ask (`$/cancel_request` reached the client). */
  cancelled: boolean;
}

export interface AdapterHarness {
  agent: PiAgent;
  /** The client context for agent-side requests. */
  call: acp.ClientContext;
  /** Every `session/update` payload, in arrival order. */
  updates: Array<{ sessionId: string; update: Record<string, unknown> }>;
  permissionAsks: PermissionAsk[];
  /** Every `elicitation/create` the agent sent, in arrival order. */
  elicitations: ElicitationAsk[];
  /** The cwd sessions are created in. */
  workDir: string;
  /** pi's session dir (PI_CODING_AGENT_SESSION_DIR). */
  sessionDir: string;
  /** Where the fake pi logs its spawn env (options.envLog); "" otherwise. */
  envLog: string;
  updateKinds(sessionId?: string): string[];
  /** The conversation's updates alone — the command list is announced apart. */
  conversation(sessionId?: string): Array<{ sessionId: string; update: Record<string, unknown> }>;
  /** Every `available_commands_update` so far, in arrival order. */
  commandsAnnounced(
    sessionId?: string,
  ): Array<{ sessionId: string; update: Record<string, unknown> }>;
  notifications(severity?: string): Array<Record<string, unknown>>;
  close(): Promise<void>;
}

export interface HarnessOptions {
  /** FAKE_PI_SCRIPT for the child (pi session events + `$`-directives). */
  script?: Array<Record<string, unknown>>;
  /** Extra env for the adapter and its children (FAKE_PI_* etc.). */
  env?: Record<string, string>;
  /**
   * Answer `session/request_permission` asks; default: allow once. A promise
   * that never resolves is a user still thinking.
   */
  permission?: (params: acp.RequestPermissionRequest) => string | null | Promise<string | null>;
  /**
   * Answer `elicitation/create` forms with the content to accept; default: an
   * empty accept. null declines; a promise that never resolves is a user
   * still reading.
   */
  elicitation?: (
    params: Record<string, unknown>,
  ) => Record<string, unknown> | null | Promise<Record<string, unknown> | null>;
  /** Extra `clientCapabilities` for the handshake (`elicitation.form`, `session.compaction`, …). */
  clientCapabilities?: Record<string, unknown>;
  /** Also install a fake `trash` on PATH (delete tests). Returns the trash bin dir. */
  fakeTrashInto?: string;
  /**
   * Have every child log the env it was spawned with to `harness.envLog`
   * (FAKE_PI_ENV_LOG; each child overwrites it at its start).
   */
  envLog?: boolean;
  /** Omit the `pi` shim entirely (not-installed test). */
  withoutPi?: boolean;
  /** PATH = the test bin dir alone (no system binaries; the rm-fallback test). */
  isolatedPath?: boolean;
  /** Skip startAdapter's own initialize (the failing-initialize tests send them themselves). */
  skipHandshake?: boolean;
  /** Shorten the adapter's prompt acceptance window. */
  promptAcceptTimeoutMs?: number;
  /**
   * Run in another harness's workspace and session dir — a successor adapter
   * opening the sessions its predecessor wrote. Shut that agent down first.
   */
  shareWith?: AdapterHarness;
}

/**
 * Start the adapter against the fake pi: a temp workspace with a bin dir
 * whose `pi` shim execs the fixture through the DEFAULT launcher, exercising
 * binary resolution, argv and env propagation.
 */
export async function startAdapter(options: HarnessOptions = {}): Promise<AdapterHarness> {
  const shared = options.shareWith;
  // realpath: the child's getcwd() resolves /tmp → /private/tmp on macOS,
  // and the session-dir encoding keys on the cwd — all sides must agree.
  const workDir =
    shared?.workDir ?? realpathSync(mkdtempSync(path.join(tmpdir(), "pi-adapter-test-")));
  const binDir = path.join(workDir, "bin");
  const sessionDir = path.join(workDir, "pi-sessions");
  const trashDir = path.join(workDir, "trash");
  if (!shared) {
    mkdirSync(binDir, { recursive: true });
    mkdirSync(sessionDir, { recursive: true });
    mkdirSync(trashDir, { recursive: true });
  }
  // Directories now exist, so the realpath matches what children resolve.
  const realSessionDir = realpathSync(sessionDir);

  const shim = (name: string, body: string): void => {
    const file = path.join(binDir, name);
    writeFileSync(file, body, "utf8");
    chmodSync(file, 0o755);
  };
  if (!options.withoutPi && !shared) {
    shim("pi", `#!/bin/sh\nexec "${process.execPath}" "${FAKE_PI}" "$@"\n`);
  }
  if (options.fakeTrashInto && !shared) {
    const target = options.fakeTrashInto;
    shim(
      "trash",
      `#!/bin/sh\nfor f in "$@"; do mv "$f" "${target}/" 2>/dev/null; done\nprintf 'trashed\\n' >> "${target}/.trash-log"\n`,
    );
  }

  const envLog = options.envLog ? path.join(workDir, "pi-env.log") : "";
  const env: Record<string, string> = {
    ...process.env,
    PATH: options.isolatedPath ? binDir : `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
    PI_CODING_AGENT_SESSION_DIR: realSessionDir,
    FAKE_PI_SCRIPT: JSON.stringify(options.script ?? []),
    ...(envLog ? { FAKE_PI_ENV_LOG: envLog } : {}),
    ...options.env,
  } as Record<string, string>;

  const agent = new PiAgent({ env, promptAcceptTimeoutMs: options.promptAcceptTimeoutMs });
  const app = agent.buildApp();

  const updates: Array<{ sessionId: string; update: Record<string, unknown> }> = [];
  const permissionAsks: PermissionAsk[] = [];
  const elicitations: ElicitationAsk[] = [];
  const client = acp.client({ name: "pi-adapter-test" });
  client.onNotification("session/update", (ctx) => {
    updates.push(ctx.params as unknown as { sessionId: string; update: Record<string, unknown> });
  });
  client.onRequest("elicitation/create", async (ctx) => {
    const ask: ElicitationAsk = {
      params: ctx.params as unknown as Record<string, unknown>,
      answered: undefined,
      cancelled: false,
    };
    elicitations.push(ask);
    ctx.signal.addEventListener("abort", () => {
      ask.cancelled = true;
    });
    const content = await (options.elicitation ? options.elicitation(ask.params) : {});
    ask.answered = content;
    return content ? { action: "accept", content } : { action: "decline" };
  });
  client.onRequest("session/request_permission", async (ctx) => {
    const ask: PermissionAsk = { params: ctx.params, answered: null, cancelled: false };
    permissionAsks.push(ask);
    // The SDK aborts the handler's signal when the agent sends `$/cancel_request`.
    ctx.signal.addEventListener("abort", () => {
      ask.cancelled = true;
    });
    const answer = options.permission ? await options.permission(ctx.params) : "allow";
    ask.answered = answer;
    return {
      outcome:
        answer === null
          ? { outcome: "cancelled" }
          : { outcome: "selected", optionId: answer ?? "allow" },
    };
  });
  const connection = client.connect(app);
  const call = connection.agent;

  if (!options.skipHandshake) {
    const handshake = await call.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        ...options.clientCapabilities,
      },
      clientInfo: { name: "pi-adapter-test", version: "0.0.0" },
    });
    expect(handshake.protocolVersion).toBe(1);
  }

  return {
    agent,
    call,
    updates,
    permissionAsks,
    elicitations,
    workDir,
    sessionDir: realSessionDir,
    envLog,
    updateKinds(sessionId?: string): string[] {
      return updates
        .filter((entry) => !sessionId || entry.sessionId === sessionId)
        .map((entry) => String(entry.update.sessionUpdate));
    },
    conversation(sessionId?: string) {
      return updates.filter(
        (entry) =>
          (!sessionId || entry.sessionId === sessionId) &&
          entry.update.sessionUpdate !== "available_commands_update",
      );
    },
    commandsAnnounced(sessionId?: string) {
      return updates.filter(
        (entry) =>
          (!sessionId || entry.sessionId === sessionId) &&
          entry.update.sessionUpdate === "available_commands_update",
      );
    },
    notifications(severity?: string): Array<Record<string, unknown>> {
      return updates
        .filter((entry) => entry.update.sessionUpdate === "notice")
        .filter((entry) => !severity || entry.update.severity === severity)
        .map((entry) => entry.update);
    },
    async close(): Promise<void> {
      await agent.shutdown().catch(() => undefined);
      connection.close();
      await new Promise((resolve) => setTimeout(resolve, 50));
      // A shared workspace is its first harness's to remove.
      if (!shared) rmSync(workDir, { recursive: true, force: true });
    },
  };
}

/** Create a session and return its id (the fake pi names it after the env). */
export async function newSession(harness: AdapterHarness, cwd = harness.workDir): Promise<string> {
  const response = await harness.call.request("session/new", { cwd, mcpServers: [] });
  expect(response).toMatchObject({ sessionId: expect.any(String) });
  return (response as { sessionId: string }).sessionId;
}

/** Run one prompt turn and resolve with its response; `meta` rides as the request's `_meta`. */
export async function prompt(
  harness: AdapterHarness,
  sessionId: string,
  text: string,
  meta?: Record<string, unknown>,
): Promise<{ stopReason?: string }> {
  return (await harness.call.request("session/prompt", {
    sessionId,
    prompt: [{ type: "text", text }],
    ...(meta ? { _meta: meta } : {}),
  })) as { stopReason?: string };
}

/** Wait for the nth update of a kind; returns it. */
export async function waitForUpdate(
  harness: AdapterHarness,
  sessionId: string,
  kind: string,
  index = 0,
  timeoutMs = 10_000,
): Promise<Record<string, unknown>> {
  const started = Date.now();
  for (;;) {
    const found = harness.updates.filter(
      (entry) =>
        (!sessionId || entry.sessionId === sessionId) && entry.update.sessionUpdate === kind,
    );
    if (found.length > index) return found[index]!.update;
    if (Date.now() - started > timeoutMs) {
      throw new Error(
        `no ${kind}#${index} for ${sessionId}; kinds so far: ${harness.updateKinds(sessionId).join(",")}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Read a text file in the workspace (or null). */
export function readWorkFile(harness: AdapterHarness, name: string): string | null {
  try {
    return readFileSync(path.join(harness.workDir, name), "utf8");
  } catch {
    return null;
  }
}
