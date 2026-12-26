import { expect, it, vi } from "vitest";
import { mkdtempSync, statSync, utimesSync, writeFileSync } from "node:fs";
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

function writeSession(name: string, ending: string): string {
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
  return dir;
}

it.each([
  { cap: 65535, name: "", ending: "\r\n", eof: false },
  { cap: 65536, name: "Changed", ending: "", eof: false },
  { cap: 65536, name: "Changed", ending: "\n", eof: true },
  { cap: 65537, name: "Changed", ending: "\n", eof: false },
])(
  "reads the final pi title with a $cap byte cap and early EOF=$eof",
  ({ cap, name, ending, eof }) => {
    const dir = writeSession(name, ending);

    tailLimit.mockReset().mockReturnValueOnce(cap);
    // Withhold just the final LF. A second retry would read it and hide an EOF bug.
    if (eof) tailLimit.mockReturnValueOnce(0);
    const rows = listSessions({ env: { PI_CODING_AGENT_SESSION_DIR: dir } });
    expect(rows.map((row) => row.title)).toEqual([name || "First prompt"]);
    expect(tailLimit).toHaveBeenCalledTimes(cap < windowBytes + 1 ? 2 : 1);
  },
);

it.each([
  ["New name", "", "EIO", "New name"],
  ["", "", "EIO", "First prompt"],
  ["New name", "", "EOF", "New name"],
  ["New name", '{"type":"session_info","name":"cut', "EIO", "New name"],
  ["New name", '{"type":"session_info","name":"prefix"}', "EIO", "New name"],
  ["New name", "", "first read error", "Old name"],
] as const)("handles a rename to %j followed by %j and %s", (name, fragment, stop, expected) => {
  // Even a parseable prefix can belong to a malformed line when the next read fails.
  const unread = "x".repeat(4095) + "\n";
  const dir = writeSession(name, "\n" + fragment + unread);
  const file = path.join(dir, "test.jsonl");

  tailLimit.mockReset();
  if (stop !== "first read error") tailLimit.mockReturnValueOnce(windowBytes + 1 - unread.length);
  tailLimit.mockImplementationOnce(() => {
    if (stop === "EOF") return 0;
    throw Object.assign(new Error("read failed"), { code: "EIO" });
  });
  const titles = () =>
    listSessions({ env: { PI_CODING_AGENT_SESSION_DIR: dir } }).map((row) => row.title);
  expect(titles()).toEqual([expected]);
  expect(titles()).toEqual([expected]);
  expect(tailLimit).toHaveBeenCalledTimes(stop === "first read error" ? 1 : 2);

  const changed = statSync(file).mtimeMs / 1000 + 10;
  utimesSync(file, changed, changed);
  expect(titles()).toEqual([name || "First prompt"]);
});
