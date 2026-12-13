/**
 * The LaunchAgent plist a sandboxed hub relaunches itself with
 * (src/remote/hub-sandbox.ts): the hub's whole command line is the caller's
 * to give — interpreter, flags and entry — and the plist carries it as is.
 */

import { describe, expect, it } from "vitest";

import {
  buildHubRelaunchPlist,
  HUB_LAUNCH_LABEL,
  SANDBOX_ACTIVE_ENV,
} from "../src/remote/hub-sandbox.js";

function programArguments(plist: string): string[] {
  const block = plist.match(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/u)?.[1];
  return [...(block ?? "").matchAll(/<string>([\s\S]*?)<\/string>/gu)].map((m) => m[1]);
}

function environment(plist: string): Record<string, string> {
  const block = plist.match(/<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/u)?.[1];
  const out: Record<string, string> = {};
  for (const [, key, value] of (block ?? "").matchAll(
    /<key>([\s\S]*?)<\/key>\s*<string>([\s\S]*?)<\/string>/gu,
  )) {
    out[key] = value;
  }
  return out;
}

describe("buildHubRelaunchPlist", () => {
  it("runs the whole command line it is given, in order", () => {
    const argv = ["/real/bun", "--smol", "/pkgs/zcode-acp-server/dist/bin/hub.js", "hub"];
    const plist = buildHubRelaunchPlist({ argv, env: {}, logPath: "/tmp/hub.log" });
    expect(programArguments(plist)).toEqual(argv);
    expect(plist).toContain(`<string>${HUB_LAUNCH_LABEL}</string>`);
    expect(plist).toContain("<string>/tmp/hub.log</string>");
  });

  it("escapes an argument and a path the XML way", () => {
    const plist = buildHubRelaunchPlist({
      argv: ["/real/node", '/p/a&b<c>"d".js'],
      env: {},
      logPath: "/tmp/x&y.log",
    });
    expect(plist).toContain("<string>/p/a&amp;b&lt;c&gt;&quot;d&quot;.js</string>");
    expect(plist).toContain("<string>/tmp/x&amp;y.log</string>");
  });

  it("carries the allowlisted env plus every ZCODE_ setting, never the birth marker", () => {
    const plist = buildHubRelaunchPlist({
      argv: ["/real/node", "/p/dist/bin/hub.js", "hub"],
      env: {
        HOME: "/Users/someone",
        PATH: "/usr/bin",
        SHELL_SECRET: "must-not-land",
        ZCODE_ACP_REMOTE_TOKEN: "t0k&en",
        ZCODE_ACP_HUB_PORT: "18399",
        [SANDBOX_ACTIVE_ENV]: "1",
      },
      logPath: "/tmp/hub.log",
    });
    expect(environment(plist)).toEqual({
      HOME: "/Users/someone",
      PATH: "/usr/bin",
      ZCODE_ACP_REMOTE_TOKEN: "t0k&amp;en",
      ZCODE_ACP_HUB_PORT: "18399",
    });
  });
});
