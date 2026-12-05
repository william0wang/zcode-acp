/**
 * Unit tests for the bundled pi extension (bridge-extension.ts): MCP
 * registration from ZCODE_ACP_PI_MCPS (bad entries skipped, names sanitized)
 * and the bash/powershell/edit/write gate built on ctx.ui.confirm.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import bridgeExtension from "../src/engines/pi/bridge-extension.js";

interface RecordedPi {
  registered: Array<{ name: string; config: Record<string, unknown> }>;
  handler: ((event: unknown, ctx: unknown) => unknown) | null;
}

function fakePi(): RecordedPi {
  const record: RecordedPi = { registered: [], handler: null };
  const pi = {
    registerMcpServer: (name: string, config: Record<string, unknown>) => {
      record.registered.push({ name, config });
    },
    on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
      if (event === "tool_call") record.handler = handler;
    },
  };
  bridgeExtension(pi as never);
  return record;
}

function toolCallEvent(
  toolName: string,
  toolCallId: string,
  input: Record<string, unknown>,
): unknown {
  return { toolName, toolCallId, input };
}

describe("bridge extension: MCP registration", () => {
  const previous = process.env["ZCODE_ACP_PI_MCPS"];

  afterEach(() => {
    if (previous === undefined) delete process.env["ZCODE_ACP_PI_MCPS"];
    else process.env["ZCODE_ACP_PI_MCPS"] = previous;
  });

  it("registers every valid entry; a bad entry does not block the others", () => {
    process.env["ZCODE_ACP_PI_MCPS"] = JSON.stringify([
      { name: "ctx", command: "ctxbin", args: ["-y"], env: { K: "V" } },
      { name: "broken" }, // neither command nor url
      { name: "docs", url: "https://example.com/mcp", headers: { A: "B" } },
    ]);
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      const record = fakePi();
      expect(record.registered).toHaveLength(2);
      expect(record.registered[0]).toMatchObject({
        name: "ctx",
        config: { command: "ctxbin", args: ["-y"], env: { K: "V" } },
      });
      expect(record.registered[1]).toMatchObject({
        name: "docs",
        config: { url: "https://example.com/mcp", headers: { A: "B" } },
      });
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining("broken"));
    } finally {
      stderr.mockRestore();
    }
  });

  it("sanitizes names into pi's alphabet and deduplicates", () => {
    process.env["ZCODE_ACP_PI_MCPS"] = JSON.stringify([
      { name: "my server!", command: "a" },
      { name: "my server!", command: "b" },
      { command: "unnamed" }, // no name at all
    ]);
    const record = fakePi();
    expect(record.registered.map((entry) => entry.name)).toEqual([
      "my_server_",
      "my_server_-2",
      "mcp",
    ]);
  });

  it("reports invalid JSON and registers nothing", () => {
    process.env["ZCODE_ACP_PI_MCPS"] = "not json";
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      const record = fakePi();
      expect(record.registered).toHaveLength(0);
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining("not valid JSON"));
    } finally {
      stderr.mockRestore();
    }
  });
});

describe("bridge extension: tool gate", () => {
  const previous = process.env["ZCODE_ACP_PI_MCPS"];

  afterEach(() => {
    if (previous === undefined) delete process.env["ZCODE_ACP_PI_MCPS"];
    else process.env["ZCODE_ACP_PI_MCPS"] = previous;
  });

  it("gates bash/edit/write through ctx.ui.confirm", async () => {
    const record = fakePi();
    expect(record.handler).toBeTruthy();
    const asks: Array<{ title: string; message: string }> = [];
    const ctx = {
      ui: {
        confirm: async (title: string, message: string) => {
          asks.push({ title, message });
          return true;
        },
      },
    };
    const allowed = await record.handler!(
      toolCallEvent("bash", "call-1", { command: "echo hi" }),
      ctx,
    );
    expect(allowed).toBeUndefined();
    expect(asks).toEqual([{ title: "Allow bash?", message: "echo hi\n\ntool call: call-1" }]);
  });

  it("blocks with a reason when the user denies", async () => {
    const record = fakePi();
    const ctx = {
      ui: {
        confirm: async () => false,
      },
    };
    const blocked = await record.handler!(toolCallEvent("edit", "call-2", { path: "/tmp/x" }), ctx);
    expect(blocked).toEqual({ block: true, reason: "Denied by the user" });
  });

  it("does not gate read or any other tool", async () => {
    const record = fakePi();
    const ctx = {
      ui: {
        confirm: async () => {
          throw new Error("must not be asked");
        },
      },
    };
    const result = await record.handler!(toolCallEvent("read", "call-3", { path: "/tmp/x" }), ctx);
    expect(result).toBeUndefined();
  });

  it("hands the run's abort signal to the dialog: a cancelled run does not leave pi waiting", async () => {
    const record = fakePi();
    const run = new AbortController();
    const options: Array<Record<string, unknown> | undefined> = [];
    const ctx = {
      signal: run.signal,
      ui: {
        confirm: async (_title: string, _message: string, opts?: Record<string, unknown>) => {
          options.push(opts);
          return true;
        },
      },
    };
    await record.handler!(toolCallEvent("write", "call-4", { path: "/tmp/x" }), ctx);
    expect(options[0]).toMatchObject({ blockedKind: "permission", signal: run.signal });
  });

  it("gates powershell, the Windows counterpart of bash", async () => {
    const record = fakePi();
    const asks: string[] = [];
    const ctx = {
      ui: {
        confirm: async (title: string) => {
          asks.push(title);
          return true;
        },
      },
    };
    await record.handler!(toolCallEvent("powershell", "call-5", { command: "dir" }), ctx);
    expect(asks).toEqual(["Allow powershell?"]);
  });
});
