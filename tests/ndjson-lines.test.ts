import { once } from "node:events";
import { PassThrough } from "node:stream";

import { describe, expect, it, vi } from "vitest";

import { readNdjsonLines } from "../src/backend/ndjson-lines.js";

/** A stream fed `chunks` and then ended; what the reader made of it. */
function feed(chunks: Buffer[]) {
  const input = new PassThrough();
  const lines: string[] = [];
  const onEnd = vi.fn();
  readNdjsonLines(input, (line) => lines.push(line), onEnd);
  const done = once(input, "end");
  for (const chunk of chunks) input.write(chunk);
  input.end();
  return { lines, onEnd, done };
}

describe("readNdjsonLines", () => {
  it("keeps a raw U+2028/U+2029/U+0085 inside one line", async () => {
    // JSON.stringify leaves these unescaped, and node:readline breaks a line
    // at each of them: a backend's answer then arrives as two halves, neither
    // parseable. One such character in a tool output made every attach of a
    // session time out.
    const text = `a\u2028b\u2029c\u0085d`;
    const wire = `${JSON.stringify({ id: 7, result: { text } })}\n`;
    expect(wire).toContain("\u2029");
    const { lines, done } = feed([Buffer.from(wire, "utf8")]);
    await done;
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toEqual({ id: 7, result: { text } });
  });

  it("cuts only at LF: several lines in one chunk, CRLF, empty lines", async () => {
    const { lines, onEnd, done } = feed([Buffer.from('{"a":1}\n\n{"b":2}\r\n', "utf8")]);
    await done;
    expect(lines).toEqual(['{"a":1}', "", '{"b":2}']);
    expect(onEnd).toHaveBeenCalledOnce();
  });

  it("reassembles a line across chunk boundaries, even inside a multi-byte character", async () => {
    const wire = Buffer.from(
      `${JSON.stringify({ text: "段落一𠀋end😀" })}\n{"tail":true}\n`,
      "utf8",
    );
    const chunks: Buffer[] = [];
    for (let at = 0; at < wire.length; at += 3) chunks.push(wire.subarray(at, at + 3));
    const { lines, done } = feed(chunks);
    await done;
    expect(lines.map((line) => JSON.parse(line))).toEqual([
      { text: "段落一𠀋end😀" },
      { tail: true },
    ]);
  });

  it("delivers a trailing line without LF at the end of the stream", async () => {
    const { lines, onEnd, done } = feed([Buffer.from('{"a":1}\n{"tail"', "utf8")]);
    await done;
    expect(lines).toEqual(['{"a":1}', '{"tail"']);
    expect(onEnd).toHaveBeenCalledOnce();
  });

  it("reports the end once when the stream closes without ending", async () => {
    const input = new PassThrough();
    const lines: string[] = [];
    const onEnd = vi.fn();
    readNdjsonLines(input, (line) => lines.push(line), onEnd);
    const closed = once(input, "close");
    input.write('{"a":1}\n{"part');
    await new Promise((resolve) => setImmediate(resolve));
    input.destroy();
    await closed;
    await new Promise((resolve) => setImmediate(resolve));
    expect(lines).toEqual(['{"a":1}', '{"part']);
    expect(onEnd).toHaveBeenCalledOnce();
  });

  it("joins a multi-megabyte line from many chunks", async () => {
    const text = `${"x".repeat(3 * 1024 * 1024)}\u2029`;
    const wire = Buffer.from(`${JSON.stringify({ id: 1, result: { text } })}\n`, "utf8");
    const chunks: Buffer[] = [];
    for (let at = 0; at < wire.length; at += 64 * 1024) {
      chunks.push(wire.subarray(at, at + 64 * 1024));
    }
    const { lines, done } = feed(chunks);
    await done;
    expect(lines).toHaveLength(1);
    expect((JSON.parse(lines[0]!) as { result: { text: string } }).result.text).toBe(text);
  });
});
