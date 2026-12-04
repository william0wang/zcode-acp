/**
 * Session archive endpoint (ADR-0039 B9): the bridge-side POST
 * /sessions/{id}/archive and /unarchive handlers through a real loopback HTTP
 * server. The flag is keyed by the backend session id (any bridge can flip
 * it); archiving retires a conversation THIS bridge holds — the close
 * contract — and only flags one it never loaded; unarchiving clears the
 * archive's retirement stamps so the conversation can load again.
 */

import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";

import { afterEach, describe, expect, it } from "vitest";

import { isArchivedSession } from "../src/archive-store.js";
import { isClosedSessionId } from "../src/closed-sessions.js";
import { collectSessions, zcodeBridgeTarget } from "../src/remote/endpoint.js";
import { createSessionArchiveHandler } from "../src/remote/session-archive-endpoint.js";
import { ZcodeAcpServer } from "../src/server.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

/** Boot both archive handlers on an ephemeral port; returns its base URL. */
async function boot(server: ZcodeAcpServer): Promise<string> {
  const target = zcodeBridgeTarget(server);
  const archive = createSessionArchiveHandler(target, true);
  const unarchive = createSessionArchiveHandler(target, false);
  const httpServer: Server = createServer((req, res) => {
    const parts = new URL(req.url ?? "/", "http://127.0.0.1").pathname.split("/");
    const sid = parts[2] ? decodeURIComponent(parts[2]) : "";
    if (sid && parts[3] === "archive") archive(req, res, sid);
    else if (sid && parts[3] === "unarchive") unarchive(req, res, sid);
    else {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("not found");
    }
  });
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => httpServer.close(() => resolve())));
  const addr = httpServer.address();
  return `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
}

/** Seed one live session with a second alias; the backend id is what the archive stores. */
function seedSession(server: ZcodeAcpServer): {
  acpSid: string;
  acpSid2: string;
  zcodeSid: string;
} {
  const acpSid = randomUUID();
  const acpSid2 = randomUUID();
  const zcodeSid = `zc-${randomUUID().slice(0, 8)}`;
  server.registerSession(acpSid, zcodeSid);
  server.registerSession(acpSid2, zcodeSid);
  server.markSessionActive(acpSid);
  return { acpSid, acpSid2, zcodeSid };
}

describe("session archive endpoint", () => {
  it("flags a conversation this bridge never loaded, and nothing else happens", async () => {
    const server = new ZcodeAcpServer();
    const base = await boot(server);
    const res = await fetch(`${base}/sessions/sess_cold/archive`, { method: "POST" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, archived: true, sessionIds: ["sess_cold"] });
    expect(isArchivedSession("sess_cold")).toBe(true);
    // Not a close: a cold conversation has no retirement to record here.
    expect(isClosedSessionId("sess_cold")).toBe(false);
  });

  it("archiving a conversation this bridge holds retires it like a close", async () => {
    const server = new ZcodeAcpServer();
    const { acpSid, acpSid2, zcodeSid } = seedSession(server);
    const base = await boot(server);
    expect((await collectSessions(server)).map((s) => s.sessionId)).toContain(acpSid);

    const res = await fetch(`${base}/sessions/${acpSid}/archive`, { method: "POST" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; archived: boolean; sessionIds: string[] };
    expect(body).toMatchObject({ ok: true, archived: true });
    // Every spelling, for the hub's tombstone.
    expect(body.sessionIds).toEqual([acpSid, acpSid2]);
    expect(isArchivedSession(zcodeSid)).toBe(true);
    expect(isClosedSessionId(zcodeSid)).toBe(true);
    expect((await collectSessions(server)).map((s) => s.sessionId)).not.toContain(acpSid);
  });

  it("unarchiving clears the flag and the retirement stamps the archive left", async () => {
    const server = new ZcodeAcpServer();
    const { acpSid, acpSid2, zcodeSid } = seedSession(server);
    const base = await boot(server);
    await fetch(`${base}/sessions/${acpSid}/archive`, { method: "POST" });
    expect(isClosedSessionId(acpSid2)).toBe(true);

    const res = await fetch(`${base}/sessions/${acpSid}/unarchive`, { method: "POST" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, archived: false, sessionIds: [acpSid] });
    expect(isArchivedSession(zcodeSid)).toBe(false);
    expect(isClosedSessionId(acpSid)).toBe(false);
    expect(isClosedSessionId(acpSid2)).toBe(false);
    expect(isClosedSessionId(zcodeSid)).toBe(false);
  });

  it("only POST is served", async () => {
    const server = new ZcodeAcpServer();
    const base = await boot(server);
    expect((await fetch(`${base}/sessions/sess_x/archive`)).status).toBe(405);
  });
});
