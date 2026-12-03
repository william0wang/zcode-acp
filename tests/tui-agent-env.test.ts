/**
 * The TUI launcher's agent environment (ADR-0040): the TUI runs the ZCode
 * engine only, so the engine choice in the environment must not reach the
 * bridge Martty spawns.
 */

import { describe, expect, it } from "vitest";

import { BACKEND_ENV } from "../src/engines/registry.js";
import { tuiAgentEnv } from "../src/tui.js";

describe("tuiAgentEnv", () => {
  it("strips ZCODE_ACP_BACKEND and keeps everything else", () => {
    const env = {
      PATH: "/usr/bin",
      [BACKEND_ENV]: "antigravity",
      ZCODE_ACP_RESUME_SESSION: "sess_1",
      DSH_TUI_STATS: "tokens",
    };
    expect(tuiAgentEnv(env)).toEqual({
      PATH: "/usr/bin",
      ZCODE_ACP_RESUME_SESSION: "sess_1",
      DSH_TUI_STATS: "tokens",
    });
    // The input is read, never mutated.
    expect(env[BACKEND_ENV]).toBe("antigravity");
  });

  it("returns a plain copy when there is nothing to strip", () => {
    const env = { PATH: "/usr/bin" };
    const result = tuiAgentEnv(env);
    expect(result).toEqual({ PATH: "/usr/bin" });
    expect(result).not.toBe(env);
  });
});
