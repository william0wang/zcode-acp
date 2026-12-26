import { expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { listSessions } from "../src/engines/pi/sessions.js";
import path from "node:path";

const windowBytes = 64 * 1024;

it.each([
  ["New name", 0, "New name"],
  ["", 0, "First prompt"],
  ["Outside", 1, "Old name"],
] as const)(
  "lists the correct pi title when %j starts %i bytes before the tail window",
  (name, before, expected) => {
    const dir = mkdtempSync(path.join(homedir(), "pi-title-"));
    const line = (entry: unknown) => JSON.stringify(entry) + "\n";
    const reply = (content: string) =>
      line({ type: "message", message: { role: "assistant", content } });
    const head =
      line({ type: "session", version: 3, id: "test", cwd: dir }) +
      line({ type: "message", message: { role: "user", content: "First prompt" } }) +
      line({ type: "session_info", name: "Old name" }) +
      reply("x".repeat(windowBytes));

    // Size the final reply so the new name starts at the boundary or straddles it.
    const rename = line({ type: "session_info", name });
    const padding = windowBytes + before - Buffer.byteLength(rename + reply(""));
    writeFileSync(path.join(dir, "test.jsonl"), head + rename + reply("x".repeat(padding)));

    const rows = listSessions({ env: { PI_CODING_AGENT_SESSION_DIR: dir } });
    expect(rows.map((row) => row.title)).toEqual([expected]);
  },
);
