import { expect, it, vi } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { listSessions } from "../src/engines/pi/sessions.js";
import path from "node:path";

const windowBytes = 64 * 1024;

const tailLimit = vi.hoisted(() => vi.fn<() => number | undefined>());
vi.mock("node:fs", async (load) => {
  const fs = await load<typeof import("node:fs")>();
  return {
    ...fs,
    readSync(fd: number, buffer: Buffer, offset: number, length: number, position: number | null) {
      const limit = position ? tailLimit() : undefined;
      return fs.readSync(fd, buffer, offset, Math.min(length, limit ?? length), position);
    },
  };
});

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

it.each([
  { cap: 65535, name: "", ending: "\r\n", eof: false },
  { cap: 65536, name: "Changed", ending: "", eof: false },
  { cap: 65536, name: "Changed", ending: "\n", eof: true },
  { cap: 65537, name: "Changed", ending: "\n", eof: false },
])(
  "reads the final pi title with a $cap byte cap and early EOF=$eof",
  ({ cap, name, ending, eof }) => {
    const dir = mkdtempSync(path.join(homedir(), "pi-title-"));
    const entries = [
      { type: "session", version: 3, id: "test", cwd: dir },
      { type: "message", message: { role: "user", content: "First prompt" } },
      { type: "session_info", name: "Old name" },
      { type: "message", message: { role: "assistant", content: "x".repeat(2 * windowBytes) } },
      { type: "session_info", name },
    ];
    writeFileSync(
      path.join(dir, "test.jsonl"),
      entries.map((e) => JSON.stringify(e)).join("\n") + ending,
    );

    tailLimit.mockReset().mockReturnValueOnce(cap);
    // Withhold just the final LF. A second retry would read it and hide an EOF bug.
    if (eof) tailLimit.mockReturnValueOnce(0);
    const rows = listSessions({ env: { PI_CODING_AGENT_SESSION_DIR: dir } });
    expect(rows.map((row) => row.title)).toEqual([name || "First prompt"]);
    expect(tailLimit).toHaveBeenCalledTimes(cap < windowBytes + 1 ? 2 : 1);
  },
);
