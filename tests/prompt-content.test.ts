import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ContentBlock } from "@agentclientprotocol/sdk/unstable";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { convertPromptContent, PROMPT_LIMITS } from "../src/handlers/prompt-content.js";

const data = Buffer.from("x").toString("base64");
const text = (value: string): ContentBlock => ({ type: "text", text: value });
const image = (): ContentBlock => ({ type: "image", mimeType: "image/png", data });
const blob = (): ContentBlock => ({
  type: "resource",
  resource: { uri: "file:///a.bin", mimeType: "application/octet-stream", blob: data },
});
const textResource = (): ContentBlock => ({
  type: "resource",
  resource: { uri: "file:///a.txt", mimeType: "text/plain", text: "a" },
});
const link = (): ContentBlock => ({
  type: "resource_link",
  name: "a",
  uri: "https://example.com/a",
});
const times = (count: number, make: () => ContentBlock): ContentBlock[] =>
  Array.from({ length: count }, make);

describe("convertPromptContent limits", () => {
  let root: string;
  let staging: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "prompt-content-"));
    staging = join(root, "staging");
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  it("accepts a replayed history of 115 text blocks (#618)", async () => {
    // 2 user messages, 1 assistant message, 56 tool calls and 56 tool results, ~190 KB joined.
    const blocks = [
      text("first user message"),
      text("assistant message"),
      ...Array.from({ length: 56 }, (_, i) => [
        text(`tool call ${i}`),
        text(`tool result ${i} ${"r".repeat(3400)}`),
      ]).flat(),
      text("second user message"),
    ];
    expect(blocks).toHaveLength(115);

    const result = await convertPromptContent(blocks, staging);

    expect(result.attachments).toEqual([]);
    expect(result.text).toBe(blocks.map((b) => (b.type === "text" ? b.text : "")).join("\n"));
    expect(Buffer.byteLength(result.text)).toBeGreaterThan(185_000);
  });

  it("counts images and blob resources together against the attachment limit", async () => {
    const atLimit = [...times(PROMPT_LIMITS.attachments - 1, image), blob()];
    const result = await convertPromptContent(
      [...times(200, () => text("a")), ...atLimit],
      staging,
    );
    expect(result.attachments).toHaveLength(100);
    expect(await readdir(staging)).toHaveLength(1);

    await expect(convertPromptContent([...atLimit, image()], staging)).rejects.toMatchObject({
      code: -32602,
      message: expect.stringContaining("Too many prompt attachments"),
    });
  });

  it("rejects too many blob resources before staging any file", async () => {
    await expect(
      convertPromptContent(times(PROMPT_LIMITS.attachments + 1, blob), staging),
    ).rejects.toMatchObject({ code: -32602 });
    await expect(readdir(staging)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not count text resources and resource links as attachments", async () => {
    const result = await convertPromptContent(
      [...times(101, textResource), ...times(101, link)],
      staging,
    );
    expect(result.attachments).toEqual([]);
  });

  it("applies the text ceiling to every block that joins the text", async () => {
    const atLimit = [
      ...times(PROMPT_LIMITS.textBlocks - 2, () => text("a")),
      textResource(),
      link(),
    ];
    await expect(convertPromptContent(atLimit, staging)).resolves.toMatchObject({
      attachments: [],
    });
    await expect(convertPromptContent([...atLimit, text("a")], staging)).rejects.toMatchObject({
      code: -32602,
      message: expect.stringContaining("Too many prompt text blocks"),
    });
  });

  it("still rejects text over 50 MiB in total", async () => {
    const half = text("a".repeat(PROMPT_LIMITS.total / 2));
    await expect(convertPromptContent([half, half], staging)).resolves.toBeDefined();
    await expect(convertPromptContent([half, half, text("a")], staging)).rejects.toMatchObject({
      code: -32602,
      message: expect.stringContaining("exceeds 50 MiB"),
    });
  });
});
