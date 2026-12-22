import type { Readable } from "node:stream";

/**
 * Frame a child's stdout as NDJSON: a line ends ONLY at 0x0A.
 *
 * `node:readline` must never frame a JSON protocol stream — it also breaks on
 * U+2028/U+2029, which `JSON.stringify` leaves raw inside strings. One such
 * character in a tool output split a 2.2 MB `session/resume` line in two;
 * neither half parsed, both were dropped, and every attach of that session
 * timed out although the backend had answered within 100 ms. (PiRpcProcess
 * has framed its own stdout this way from the start.)
 *
 * Bytes are buffered and decoded once per line, so a multi-byte character cut
 * by a chunk boundary survives. The chunks of an unfinished line are joined
 * once at its LF instead of re-copied per chunk: backend lines run to many
 * megabytes. A trailing CR is stripped; empty lines are passed on as-is.
 */
export function readNdjsonLines(
  input: Readable,
  onLine: (line: string) => void,
  onEnd: () => void,
): void {
  let pending: Buffer[] = [];
  let pendingBytes = 0;
  const emit = (tail: Buffer): void => {
    const whole =
      pendingBytes === 0 ? tail : Buffer.concat([...pending, tail], pendingBytes + tail.length);
    pending = [];
    pendingBytes = 0;
    const line =
      whole.length > 0 && whole[whole.length - 1] === 0x0d ? whole.subarray(0, -1) : whole;
    onLine(line.toString("utf8"));
  };
  input.on("data", (chunk: Buffer | string) => {
    const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    let start = 0;
    for (let lf = bytes.indexOf(0x0a); lf >= 0; lf = bytes.indexOf(0x0a, start)) {
      emit(bytes.subarray(start, lf));
      start = lf + 1;
    }
    if (start < bytes.length) {
      pending.push(bytes.subarray(start));
      pendingBytes += bytes.length - start;
    }
  });
  let ended = false;
  const finish = (): void => {
    if (ended) return;
    ended = true;
    // A trailing line without LF still carries a frame.
    if (pendingBytes > 0) emit(Buffer.alloc(0));
    onEnd();
  };
  input.once("end", finish);
  input.once("close", finish);
}
