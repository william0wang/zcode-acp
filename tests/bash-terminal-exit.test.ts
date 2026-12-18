import { describe, expect, it, vi } from "vitest";

import { dispatchEvent } from "../src/handlers/dispatch.js";
import { ZcodeAcpServer } from "../src/server.js";
import { EventTranslator } from "../src/translators/event-translator.js";
import { bashResultOutcome } from "../src/translators/tool-helpers.js";

const structuredFailure = {
  success: true,
  content: "Exit code 7\nerror marker",
  perf: {
    detail: {
      kind: "command",
      command: { exitCode: 7, timedOut: false, status: "failed" },
    },
  },
};

describe("Bash command outcome", () => {
  it.each([
    [structuredFailure, 7, true],
    [{ success: true, perf: { exitCode: 3 } }, 3, true],
    [{ success: true, perf: { exitCode: 0 } }, 0, false],
    [{ success: true, content: "Exit code 7" }, 0, false],
    [{ success: false }, 1, true],
    [{ perf: { detail: { kind: "command", command: { timedOut: true } } } }, 1, true],
    [
      { perf: { detail: { kind: "command", command: { exitCode: 0, status: "failed" } } } },
      0,
      true,
    ],
  ])("derives exit and failure from the structured result %#", (result, exitCode, failed) => {
    expect(bashResultOutcome(result)).toEqual({ exitCode, failed });
    const translator = new EventTranslator();
    translator.translate({
      type: "tool.updated",
      payload: { kind: "scheduled", toolCallId: "bash", toolName: "Bash" },
    });
    const updates = translator.translate({
      type: "tool.updated",
      payload: { kind: "result", toolCallId: "bash", result },
    });
    expect(updates).toContainEqual(
      expect.objectContaining({ kind: "ToolCallUpdate", status: failed ? "failed" : "completed" }),
    );
  });

  it.each([true, false])(
    "dispatches the failed command for terminal capability %s",
    async (terminal) => {
      const server = new ZcodeAcpServer();
      server.registerSession("sess_exit", "zs_exit");
      server.clientCapabilities = { _meta: { terminal_output: terminal } };
      const notify = vi.fn(async () => {});
      const cx = { notify, connectionContext: {} };

      await dispatchEvent(
        server,
        cx as never,
        "sess_exit",
        {
          kind: "ToolCallUpdate",
          callId: "bash",
          tool: "Bash",
          status: "completed",
          output: structuredFailure.content,
          rawResult: structuredFailure,
        },
        "message",
      );

      expect(notify).toHaveBeenCalledWith(
        "session/update",
        expect.objectContaining({
          update: expect.objectContaining({
            sessionUpdate: "tool_call_update",
            status: "failed",
            ...(terminal
              ? {
                  _meta: expect.objectContaining({
                    terminal_exit: expect.objectContaining({ exit_code: 7 }),
                  }),
                }
              : {}),
          }),
        }),
      );
    },
  );
});
