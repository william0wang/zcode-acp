/**
 * The runtime launcher (src/runtime.ts): which process runs an entry of this
 * package — the compiled executable, Bun, or this Node — and the startup
 * handover between them.
 *
 * Nothing is compiled and no Bun is probed for real: the cache holds a fake
 * executable installed by hand, `which bun` and its `--version` are answered
 * by the mocked execFileSync, and the handover itself is observed instead of
 * performed — a replacement of the test runner's process never happens for
 * real.
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import * as childProcess from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** The Bun and the Node of a test: null = none on the PATH. */
const fake = vi.hoisted(() => ({ bun: null as string | null, node: null as string | null }));

/** Every synchronous child the launcher started, and what the next one answers. */
const child = vi.hoisted(() => ({
  runs: [] as unknown[][],
  failsWith: null as Error | null,
  exitStatus: null as number | null,
  throws: null as Error | null,
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const real = actual.execFileSync as (...args: unknown[]) => unknown;
  return {
    ...actual,
    execFileSync: (file: string, args: readonly string[], ...rest: unknown[]) => {
      if (file === "which") {
        if (args[0] === "bun" && fake.bun) return `${fake.bun}\n`;
        if (args[0] === "node" && fake.node) return `${fake.node}\n`;
        return "";
      }
      if (/(^|[\\/])bun(\.exe)?$/u.test(file)) {
        // the well-known install locations too: none exists but the test's
        if (file !== fake.bun) throw new Error("not found");
        return "1.4.5\n";
      }
      return real(file, args, ...rest);
    },
    spawnSync: (...args: unknown[]) => {
      child.runs.push(args);
      const error = child.failsWith;
      child.failsWith = null;
      const status = child.exitStatus;
      child.exitStatus = null;
      const thrown = child.throws;
      child.throws = null;
      if (thrown) throw thrown;
      return {
        status: error ? null : (status ?? 0),
        signal: null,
        stdout: "",
        stderr: "",
        ...(error ? { error } : {}),
      };
    },
  };
});

const compileInPlace = vi.hoisted(() => vi.fn<(...args: unknown[]) => string | null>());
vi.mock("../src/compiled.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/compiled.js")>();
  return { ...actual, compileInPlace };
});

/** The launcher's warnings — collected for the tests, not printed. */
const warnings = vi.hoisted(() => [] as string[]);

vi.mock("../src/utils.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/utils.js")>();
  return { ...actual, warn: (message: string) => warnings.push(message) };
});

import { buildBlocker, compiledKey, findCompiled } from "../src/compiled.js";
import { hostedRelayLaunch } from "../src/relay/hosted-relay.js";
import {
  COMPILE_SUBCOMMAND,
  compileInChild,
  compileThisBuild,
  compiledExecutable,
  detectBun,
  diskCliLaunch,
  distFileLaunch,
  entryArgsOf,
  handOver,
  inlineScriptLaunch,
  ownInterpreterLaunch,
  packageLaunch,
  plainRuntime,
  resetRuntimeCache,
  scheduleCompile,
  setHandBackBuildForTests,
  setHandOverExecForTests,
  setReplaceSelfForTests,
  setScheduleCompileForTests,
  useDistDirForTests,
  type ChildLaunch,
} from "../src/runtime.js";
import { setStandaloneForTests, type StandaloneInfo } from "../src/standalone.js";
import { agentLaunch, buildTuiArgs } from "../src/tui.js";

const FP = "1".repeat(64);
const NEXT_FP = "2".repeat(64);
const EXE = process.platform === "win32" ? "zcode-acp.exe" : "zcode-acp";
const CLI = path.join("/pkgs", "zcode-acp-server", "dist", "cli.js");

let tmp: string;
/** This process's own package (the dist it runs from). */
let dist: string;
/** The package a compiled executable was built from. */
let source: string;
let cacheRoot: string;

beforeEach(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "zacp-runtime-"));
  dist = path.join(tmp, "own", "dist");
  source = path.join(tmp, "built-from");
  for (const dir of [dist, path.join(source, "dist")]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "cli.js"), "// entry\n");
    writeFileSync(path.join(dir, "code-fingerprint.json"), JSON.stringify({ fingerprint: FP }));
  }
  cacheRoot = path.join(tmp, "home", "v2", "acp-compiled");
  fake.bun = null;
  fake.node = null;
  child.runs.length = 0;
  child.failsWith = null;
  child.exitStatus = null;
  child.throws = null;
  warnings.length = 0;
  // The policy is under test: never the developer's.
  vi.stubEnv("ZCODE_HOME", path.join(tmp, "home"));
  for (const name of ["ZCODE_ACP_COMPILE", "ZCODE_ACP_RUNTIME"]) {
    vi.stubEnv(name, "");
    delete process.env[name];
  }
  resetRuntimeCache(); // also clears the dist override — set it afterwards
  useDistDirForTests(dist);
  // No test may replace the runner's process: the ones about the replacement install a stand-in.
  setReplaceSelfForTests(null);
});

afterEach(() => {
  setHandOverExecForTests(null);
  setScheduleCompileForTests(null);
  setHandBackBuildForTests(null);
  useDistDirForTests(undefined);
  setStandaloneForTests(null);
  compileInPlace.mockReset();
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
});

/** A Bun >= 1.4 "installed" where the test's which answers. */
function installBun(): string {
  const bun = path.join(tmp, "bin", "bun");
  mkdirSync(path.dirname(bun), { recursive: true });
  writeFileSync(bun, "");
  chmodSync(bun, 0o755);
  fake.bun = bun;
  return bun;
}

/** A Node "installed" where the test's which answers. */
function installNode(): string {
  const node = path.join(tmp, "bin", "node");
  mkdirSync(path.dirname(node), { recursive: true });
  writeFileSync(node, "");
  chmodSync(node, 0o755);
  fake.node = node;
  return node;
}

/** A compiled executable on record for the dist this process runs from. */
function installExecutable(fingerprint = FP): string {
  const key = compiledKey({ distDir: dist, platform: process.platform }, fingerprint);
  const dir = path.join(cacheRoot, key);
  mkdirSync(dir, { recursive: true });
  const binary = path.join(dir, EXE);
  writeFileSync(binary, "fake executable\n");
  chmodSync(binary, 0o755);
  writeFileSync(
    path.join(dir, "build.json"),
    JSON.stringify({
      key,
      fingerprint,
      sourceRoot: path.dirname(dist),
      version: "0.0.0",
      bun: "1.4.5",
      builtAt: 0,
    }),
  );
  return binary;
}

function asExecutable(info: Partial<StandaloneInfo> = {}): StandaloneInfo {
  const baked: StandaloneInfo = {
    sourceRoot: source,
    fingerprint: FP,
    version: "0.0.0",
    launcher: { command: "/real/node", preArgs: [] },
    ...info,
  };
  setStandaloneForTests(baked);
  return baked;
}

/** Observe the handover: what would have been spawned, and whether it took the launch. */
function watchHandOver(takes = true) {
  const exec = vi.fn(async (_launch: ChildLaunch) => takes);
  const build = vi.fn();
  setHandOverExecForTests(exec);
  setScheduleCompileForTests(build);
  return { exec, build };
}

describe("entryArgsOf", () => {
  it.each([
    ["/p/dist/cli.js", []],
    ["/p/dist/index.js", ["server"]],
    ["/p/dist/bin/hub.js", ["hub"]],
    ["/p/bin/zcode-acp", []],
    ["/p/bin/zcode-acp-server", ["server"]],
    ["C:\\p\\dist\\cli.js", []],
    ["/p/dist/engines/pi/adapter-main.js", null],
    ["/p/dist/backend/keyring-read.js", null],
  ])("%s → %j", (entry, args) => {
    expect(entryArgsOf(entry)).toEqual(args);
  });
});

describe("compiledExecutable", () => {
  it("is nothing until a build of this dist is installed", () => {
    expect(compiledExecutable()).toBeNull();
    expect(installExecutable()).toBe(compiledExecutable());
  });

  it("ignores an executable built from another dist", () => {
    installExecutable(NEXT_FP);
    expect(compiledExecutable()).toBeNull();
  });

  it.each([
    ["ZCODE_ACP_COMPILE", "0"],
    ["ZCODE_ACP_COMPILE", "off"],
    ["ZCODE_ACP_RUNTIME", "node"],
  ])("is switched off by %s=%s", (name, value) => {
    installExecutable();
    vi.stubEnv(name, value);
    expect(compiledExecutable()).toBeNull();
    expect(packageLaunch(CLI)).toEqual({ command: process.execPath, args: [CLI] });
  });

  it("is this very process inside an executable", () => {
    asExecutable();
    vi.stubEnv("ZCODE_ACP_COMPILE", "0");
    expect(compiledExecutable()).toBe(process.execPath);
  });

  it("answers an absolute path for a relative ZCODE_HOME", () => {
    // the hub starts serve bridges in the workspace's directory: a relative
    // path on their launch line would name nothing there
    const cwd = process.cwd();
    process.chdir(tmp);
    try {
      vi.stubEnv("ZCODE_HOME", "home");
      const binary = installExecutable();
      // process.cwd() answers the real path; the temp dir is a symlink to it
      expect(realpathSync(compiledExecutable()!)).toBe(realpathSync(binary));
      expect(path.isAbsolute(compiledExecutable()!)).toBe(true);
    } finally {
      process.chdir(cwd);
    }
  });
});

describe("the agent launch the TUI hands Martty", () => {
  it("is the dist's CLI entry — never the executable's place in the cache, which a window outlives", () => {
    installExecutable();
    const agent = agentLaunch();
    expect(agent.command).not.toBe(compiledExecutable());
    expect(agent).toEqual(diskCliLaunch("server"));
    // what Martty reads, and keeps for its window's whole life
    expect(buildTuiArgs(agent)).toEqual([
      "--agent",
      process.execPath,
      "--agent-arg",
      expect.stringMatching(/[/\\]cli\.js$/u),
      "--agent-arg",
      "server",
    ]);
  });

  it("is the source package's dist entry under a real interpreter, inside an executable", () => {
    asExecutable();
    const bun = installBun();
    expect(buildTuiArgs(agentLaunch())).toEqual([
      "--agent",
      bun,
      "--agent-arg",
      "--smol",
      "--agent-arg",
      path.join(source, "dist", "cli.js"),
      "--agent-arg",
      "server",
    ]);
  });
});

describe("packageLaunch (a dist on disk)", () => {
  it("goes to the executable for an entry, with the entry's own arguments", () => {
    const binary = installExecutable();
    expect(packageLaunch(CLI, "serve", "--backend", "pi")).toEqual({
      command: binary,
      args: ["serve", "--backend", "pi"],
    });
    expect(packageLaunch(path.join("/p", "dist", "index.js"))).toEqual({
      command: binary,
      args: ["server"],
    });
    expect(packageLaunch(path.join("/p", "dist", "bin", "hub.js"))).toEqual({
      command: binary,
      args: ["hub"],
    });
  });

  it("runs the entry under this Node when no executable is installed", () => {
    vi.stubEnv("ZCODE_ACP_RUNTIME", "node");
    expect(packageLaunch(CLI, "hub")).toEqual({ command: process.execPath, args: [CLI, "hub"] });
  });

  it("runs the entry under Bun when one is installed and no executable is", () => {
    const bun = installBun();
    expect(packageLaunch(CLI, "hub")).toEqual({ command: bun, args: ["--smol", CLI, "hub"] });
  });

  it("reads a file that is no entry from disk under the interpreter, executable or not", () => {
    const adapter = path.join("/p", "dist", "engines", "pi", "adapter-main.js");
    installExecutable();
    vi.stubEnv("ZCODE_ACP_RUNTIME", "node");
    expect(packageLaunch(adapter)).toEqual({ command: process.execPath, args: [adapter] });
  });
});

describe("inside a compiled executable", () => {
  it("serves an entry itself and reads any other package file from its source package", () => {
    asExecutable();
    expect(packageLaunch(CLI, "serve")).toEqual({ command: process.execPath, args: ["serve"] });
    expect(packageLaunch(path.join("/p", "dist", "index.js"))).toEqual({
      command: process.execPath,
      args: ["server"],
    });
  });

  it("reads a non-entry file under the Bun of the machine", () => {
    asExecutable();
    const bun = installBun();
    const adapter = path.join("/p", "dist", "engines", "pi", "adapter-main.js");
    expect(packageLaunch(adapter)).toEqual({ command: bun, args: ["--smol", adapter] });
  });

  it("reads a non-entry file under the interpreter it was launched by when no Bun is left", () => {
    asExecutable({
      launcher: { command: process.execPath, preArgs: ["--max-old-space-size=256"] },
    });
    expect(plainRuntime()).toEqual({
      command: process.execPath,
      preArgs: ["--max-old-space-size=256"],
    });
    const adapter = path.join("/p", "dist", "engines", "pi", "adapter-main.js");
    expect(packageLaunch(adapter)).toEqual({
      command: process.execPath,
      args: ["--max-old-space-size=256", adapter],
    });
  });

  it("prefers the machine's Bun over the launcher it was started by", () => {
    asExecutable({ launcher: { command: process.execPath, preArgs: [] } });
    const bun = installBun();
    expect(plainRuntime()).toEqual({ command: bun, preArgs: ["--smol"] });
  });

  it("has no interpreter left when the launcher is gone and neither Bun nor Node is on the PATH", () => {
    asExecutable();
    expect(plainRuntime()).toBeNull();
    expect(ownInterpreterLaunch("/p/wrapper.js")).toBeNull();
  });

  it("takes a Node from the PATH when the launcher is gone and no Bun exists", () => {
    // built through Bun, which the user has uninstalled since
    asExecutable({ launcher: { command: "/gone/bun", preArgs: ["--smol"] } });
    const node = installNode();
    expect(plainRuntime()).toEqual({ command: node, preArgs: [] });
    // what stands on it: Martty's wrapper, the pi adapter, the OS-keyring read
    expect(ownInterpreterLaunch("/p/wrapper.js")).toEqual({
      command: node,
      args: ["/p/wrapper.js"],
    });
    const adapter = path.join("/p", "dist", "engines", "pi", "adapter-main.js");
    expect(packageLaunch(adapter)).toEqual({ command: node, args: [adapter] });
  });

  it("runs on the Node ZCODE_ACP_RUNTIME=node asks for, Bun installed or not", () => {
    asExecutable();
    const bun = installBun();
    const node = installNode();
    vi.stubEnv("ZCODE_ACP_RUNTIME", "node");
    expect(plainRuntime()).toEqual({ command: node, preArgs: [] });

    // no Node to honor the switch with: the Bun serves rather than nothing
    fake.node = null;
    resetRuntimeCache();
    useDistDirForTests(dist);
    expect(plainRuntime()).toEqual({ command: bun, preArgs: ["--smol"] });
  });

  it("launches through the dist once its dist moved on — its own place in the cache is the next build's to sweep", () => {
    asExecutable();
    const bun = installBun();
    writeFileSync(
      path.join(source, "dist", "code-fingerprint.json"),
      JSON.stringify({ fingerprint: NEXT_FP }),
    );
    const cliJs = path.join(source, "dist", "cli.js");
    // a hub's respawn, a serve bridge it starts, the agent a TUI runs
    expect(packageLaunch(path.join("/p", "dist", "bin", "hub.js"))).toEqual({
      command: bun,
      args: ["--smol", cliJs, "hub"],
    });
    expect(packageLaunch(CLI, "serve", "--backend", "pi")).toEqual({
      command: bun,
      args: ["--smol", cliJs, "serve", "--backend", "pi"],
    });
    // and the backend watchdog's script under that interpreter, not told to be Bun
    expect(inlineScriptLaunch(["-e", "process.stdin.resume()"])).toEqual({
      command: bun,
      args: ["--smol", "-e", "process.stdin.resume()"],
    });
  });

  it("launches through the dist too when nothing is left at its own path, its dist unchanged", () => {
    // swept by a newer dist's build while this process kept running from it,
    // then a rollback to this very dist whose install script did not run
    asExecutable();
    const bun = installBun();
    const cliJs = path.join(source, "dist", "cli.js");
    const real = Object.getOwnPropertyDescriptor(process, "execPath")!;
    Object.defineProperty(process, "execPath", {
      value: path.join(source, "swept-away", EXE),
      configurable: true,
    });
    try {
      // a hub's respawn would name a path that starts nothing
      expect(packageLaunch(path.join("/p", "dist", "bin", "hub.js"))).toEqual({
        command: bun,
        args: ["--smol", cliJs, "hub"],
      });
      expect(inlineScriptLaunch(["-e", "process.stdin.resume()"])).toEqual({
        command: bun,
        args: ["--smol", "-e", "process.stdin.resume()"],
      });
    } finally {
      Object.defineProperty(process, "execPath", real);
    }
  });

  it("still names itself while its dist is merely gone, and as the last resort", () => {
    asExecutable({ launcher: { command: "/real/node", preArgs: [] } });
    rmSync(source, { recursive: true, force: true });
    expect(packageLaunch(CLI, "serve")).toEqual({ command: process.execPath, args: ["serve"] });

    // moved on, and no interpreter left to launch through
    asExecutable();
    mkdirSync(path.join(source, "dist"), { recursive: true });
    writeFileSync(
      path.join(source, "dist", "code-fingerprint.json"),
      JSON.stringify({ fingerprint: NEXT_FP }),
    );
    const script = ["-e", "process.stdin.resume()"];
    expect(inlineScriptLaunch(script)).toEqual({
      command: process.execPath,
      args: script,
      env: expect.objectContaining({ BUN_BE_BUN: "1" }),
    });
  });
});

describe("ownInterpreterLaunch", () => {
  it("is this process's own interpreter in an ordinary run", () => {
    installBun();
    expect(ownInterpreterLaunch("/p/wrapper.js", "--flag")).toEqual({
      command: process.execPath,
      args: ["/p/wrapper.js", "--flag"],
    });
  });
});

describe("diskCliLaunch", () => {
  it("is the dist's CLI entry under the interpreter an ordinary launch picks", () => {
    expect(diskCliLaunch("hub")).toEqual({
      command: process.execPath,
      args: [expect.stringMatching(/[/\\]cli\.js$/u), "hub"],
    });
  });

  it("is the dist's CLI entry under Bun when one is installed", () => {
    const bun = installBun();
    expect(diskCliLaunch()).toEqual({
      command: bun,
      args: ["--smol", expect.stringMatching(/[/\\]cli\.js$/u)],
    });
  });

  it("names the source package's dist inside an executable, never a place in the cache", () => {
    asExecutable();
    const bun = installBun();
    expect(diskCliLaunch("hub")).toEqual({
      command: bun,
      args: ["--smol", path.join(source, "dist", "cli.js"), "hub"],
    });
  });

  it("is the executable acting as Bun for that one child when no interpreter is left", () => {
    asExecutable();
    const launch = diskCliLaunch(COMPILE_SUBCOMMAND);
    expect(launch.command).toBe(process.execPath);
    expect(launch.args).toEqual([
      "--smol",
      path.join(source, "dist", "cli.js"),
      COMPILE_SUBCOMMAND,
    ]);
    expect(launch.env?.BUN_BE_BUN).toBe("1");
    expect(launch.env?.PATH).toBe(process.env.PATH);
  });
});

describe("distFileLaunch", () => {
  const hubJs = path.join("/p", "dist", "bin", "hub.js");

  it("reads a package file from disk — never the executable, installed and allowed or not", () => {
    installExecutable();
    expect(distFileLaunch(hubJs, "hub")).toEqual({
      command: process.execPath,
      args: [hubJs, "hub"],
    });
  });

  it("reads it under Bun when one is installed", () => {
    const bun = installBun();
    expect(distFileLaunch(hubJs, "hub")).toEqual({ command: bun, args: ["--smol", hubJs, "hub"] });
  });

  it("reads it from the source package inside an executable", () => {
    asExecutable();
    const bun = installBun();
    expect(distFileLaunch(hubJs, "hub")).toEqual({ command: bun, args: ["--smol", hubJs, "hub"] });
  });
});

describe("inlineScriptLaunch", () => {
  it("is this process's interpreter, told to be Bun only inside an executable", () => {
    const script = ["-e", "process.stdin.resume()"];
    expect(inlineScriptLaunch(script)).toEqual({ command: process.execPath, args: script });
    asExecutable();
    expect(inlineScriptLaunch(script)).toEqual({
      command: process.execPath,
      args: script,
      env: expect.objectContaining({ BUN_BE_BUN: "1" }),
    });
  });
});

describe("detectBun", () => {
  it("answers the installed Bun's path, or nothing", () => {
    expect(detectBun()).toBeNull();
    resetRuntimeCache(); // the lookup is memoized per process
    const bun = installBun();
    expect(detectBun()).toBe(bun);
  });
});

describe("compileInChild", () => {
  it("runs the dist's __compile in a child, waiting no longer than told", () => {
    compileInChild(5_000);
    expect(child.runs).toHaveLength(1);
    const [command, args, opts] = child.runs[0] as [string, string[], Record<string, unknown>];
    expect(command).toBe(process.execPath);
    expect(args).toEqual([expect.stringMatching(/[/\\]cli\.js$/u), COMPILE_SUBCOMMAND]);
    // stderr inherited: the build says on it why it failed
    expect(opts).toMatchObject({ stdio: ["ignore", "ignore", "inherit"], timeout: 5_000 });
  });

  it("is only a log line when the child cannot be started or does not finish", () => {
    child.failsWith = new Error("spawnSync node ETIMEDOUT");
    expect(() => compileInChild()).not.toThrow();
    expect(child.runs).toHaveLength(1);
  });
});

describe("compileThisBuild", () => {
  it("builds in this process unless ZCODE_ACP_COMPILE switches the executable off", () => {
    compileThisBuild();
    expect(compileInPlace).toHaveBeenCalledTimes(1);
    compileInPlace.mockClear();

    for (const off of ["0", "off", "false", "no"]) {
      vi.stubEnv("ZCODE_ACP_COMPILE", off);
      expect(compileThisBuild()).toBeNull();
    }
    vi.stubEnv("ZCODE_ACP_COMPILE", "");
    vi.stubEnv("ZCODE_ACP_RUNTIME", "node");
    expect(compileThisBuild()).toBeNull();
    expect(compileInPlace).not.toHaveBeenCalled();
  });
});

describe("handOver (a dist on disk)", () => {
  it("hands the launch to the executable with the entry's arguments", async () => {
    const binary = installExecutable();
    const { exec, build } = watchHandOver();
    expect(await handOver(CLI, ["server", "--stdio"])).toBe(true);
    expect(exec).toHaveBeenCalledWith(
      { command: binary, args: ["server", "--stdio"] },
      expect.any(Function),
    );
    expect(build).not.toHaveBeenCalled();
  });

  it.each([[path.join("/p", "bin", "zcode-acp-server")], [path.join("/p", "dist", "index.js")]])(
    "%s reads no arguments of its own — the executable gets the entry alone",
    async (entry) => {
      const binary = installExecutable();
      const { exec } = watchHandOver();
      // interpreted, `--backend pi` after either entry changes nothing: both are
      // the ZCode server; forwarded, the executable would start a pi relay
      expect(await handOver(entry, ["--backend", "pi"])).toBe(true);
      expect(exec).toHaveBeenCalledWith(
        { command: binary, args: ["server"] },
        expect.any(Function),
      );
    },
  );

  it("starts a build for the NEXT launch and does not wait for it", async () => {
    installBun();
    const { exec, build } = watchHandOver();
    // falls through to today's Bun handover
    expect(await handOver(CLI, ["hub"])).toBe(true);
    expect(build).toHaveBeenCalledTimes(1);
    expect(exec).toHaveBeenCalledTimes(1);
    expect(exec.mock.calls[0][0].args[0]).toBe("--smol");
  });

  it("keeps the launch in-process when neither an executable nor a Bun is there", async () => {
    const { exec, build } = watchHandOver();
    expect(await handOver(path.join("/p", "dist", "bin", "hub.js"), [])).toBe(false);
    expect(exec).not.toHaveBeenCalled();
    expect(build).toHaveBeenCalledTimes(1);
  });

  it("builds and uses nothing with ZCODE_ACP_COMPILE=0", async () => {
    const bun = installBun();
    const { exec, build } = watchHandOver();
    vi.stubEnv("ZCODE_ACP_COMPILE", "0");
    expect(await handOver(path.join("/p", "dist", "index.js"), [])).toBe(true);
    expect(build).not.toHaveBeenCalled();
    expect(exec).toHaveBeenCalledTimes(1);
    expect(exec.mock.calls[0][0]).toEqual({
      command: bun,
      args: ["--smol", path.join("/p", "dist", "index.js")],
    });
  });

  it("builds now and hands the launch to the result with ZCODE_ACP_COMPILE=1", async () => {
    const binary = installExecutable();
    compileInPlace.mockReturnValue(binary);
    installBun();
    const { exec, build } = watchHandOver();
    vi.stubEnv("ZCODE_ACP_COMPILE", "1");
    expect(await handOver(CLI, ["server"])).toBe(true);
    expect(compileInPlace).toHaveBeenCalledTimes(1);
    // property by property: the env the build runs in is this process's whole
    expect(compileInPlace.mock.calls[0][0]).toMatchObject({ distDir: dist, cacheRoot });
    expect(compileInPlace.mock.calls[0][1]).toEqual({ force: true });
    expect(exec).toHaveBeenCalledWith({ command: binary, args: ["server"] }, expect.any(Function));
    expect(build).not.toHaveBeenCalled();
  });

  it("drops an executable that cannot be started and runs the dist instead", async () => {
    const binary = installExecutable();
    installBun();
    const exec = vi.fn(async (launch: ChildLaunch, onSpawnError: (e: Error) => void) => {
      if (launch.command === binary) {
        onSpawnError(Object.assign(new Error("spawn EACCES"), { code: "EACCES" }));
        return false;
      }
      return true;
    });
    setHandOverExecForTests(exec);
    setScheduleCompileForTests(() => undefined);
    expect(await handOver(path.join("/p", "dist", "index.js"), [])).toBe(true);
    expect(exec).toHaveBeenCalledTimes(2);
    expect(exec.mock.calls[1][0].args[0]).toBe("--smol");
    // gone, and on record as failed: no rebuild loop on the next launch
    expect(
      findCompiled({ distDir: dist, cacheRoot, platform: process.platform, exeName: EXE }),
    ).toBeNull();
    expect(
      buildBlocker({
        distDir: dist,
        cacheRoot,
        platform: process.platform,
        exeName: EXE,
        bun: { path: "/x/bun", version: "1.4.5" },
        version: "0",
        launcher: { command: "/x/node", preArgs: [] },
        env: {},
        run: () => ({ status: 1, stdout: "", stderr: "" }),
      }),
    ).toBe("failed-recently");
  });

  it("keeps an executable the moment refused — a full process table says nothing about the file", async () => {
    const binary = installExecutable();
    installBun();
    const exec = vi.fn(async (launch: ChildLaunch, onSpawnError: (e: Error) => void) => {
      if (launch.command === binary) {
        onSpawnError(Object.assign(new Error("spawn EAGAIN"), { code: "EAGAIN" }));
        return false;
      }
      return true;
    });
    setHandOverExecForTests(exec);
    setScheduleCompileForTests(() => undefined);
    expect(await handOver(path.join("/p", "dist", "index.js"), [])).toBe(true);
    expect(exec.mock.calls[1][0].args[0]).toBe("--smol");
    // still there, and not on record as failed: the next launch tries it again
    const cache = { distDir: dist, cacheRoot, platform: process.platform, exeName: EXE };
    expect(findCompiled(cache)).toBe(binary);
    expect(
      buildBlocker({
        ...cache,
        bun: null,
        version: "0",
        launcher: { command: "/x", preArgs: [] },
        env: {},
        run: () => ({ status: 1, stdout: "", stderr: "" }),
      }),
    ).toBe("no-bun");
  });

  it("spawns the launch and runs the dist instead when starting it THROWS — a damaged file is an exception, not an event", async () => {
    // Where this process cannot replace itself (the default in this file), the launch is spawned.
    const binary = installExecutable();
    const bun = installBun();
    const build = vi.fn();
    setScheduleCompileForTests(build);
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const spawn = vi.spyOn(childProcess, "spawn").mockImplementation(((command: string) => {
      if (command === binary) throw Object.assign(new Error("spawn ENOEXEC"), { code: "ENOEXEC" });
      // the interpreted launch that takes over: it started, and exited cleanly
      return {
        once: (event: string, handler: (code: number | null) => void) => {
          if (event === "close") handler(0, null);
        },
      };
    }) as never);
    try {
      expect(await handOver(path.join("/p", "dist", "index.js"), [])).toBe(true);
      // read before the restore: it clears the record
      expect(spawn).toHaveBeenCalledTimes(2);
      expect(spawn.mock.calls[1][0]).toBe(bun);
    } finally {
      spawn.mockRestore();
      exit.mockRestore();
    }
    expect(build).toHaveBeenCalledTimes(1);
    // gone, and on record as failed: no rebuild loop on the next launch
    const cache = { distDir: dist, cacheRoot, platform: process.platform, exeName: EXE };
    expect(findCompiled(cache)).toBeNull();
    expect(
      buildBlocker({
        ...cache,
        bun: { path: "/x/bun", version: "1.4.5" },
        version: "0",
        launcher: { command: "/x/node", preArgs: [] },
        env: {},
        run: () => ({ status: 1, stdout: "", stderr: "" }),
      }),
    ).toBe("failed-recently");
  });
});

describe("giving the launch away", () => {
  const entry = path.join("/p", "dist", "index.js");
  const cache = () => ({
    distDir: dist,
    cacheRoot,
    platform: process.platform,
    exeName: EXE,
  });

  /**
   * Stands in for replacing the test runner's process with the launch —
   * never done for real. A replacement never returns, so the stand-in records
   * and throws, and the launcher then reads the launch as refused (that is
   * what a throw says to it). What the tests read is what it was handed.
   */
  function watchReplacement(): ChildLaunch[] {
    const handed: ChildLaunch[] = [];
    setReplaceSelfForTests((launch) => {
      handed.push(launch);
      throw new Error("replaced — a stand-in for a process that is gone");
    });
    setScheduleCompileForTests(() => undefined);
    return handed;
  }

  it("replaces THIS process with the executable once a child of its own started the file", async () => {
    const binary = installExecutable();
    const handed = watchReplacement();
    expect(await handOver(CLI, ["server", "--stdio"])).toBe(false);
    expect(handed).toEqual([{ command: binary, args: ["server", "--stdio"] }]);
    // the proof: the launch's own program, --version for its arguments, nothing on any stdio
    expect(child.runs).toEqual([
      [
        binary,
        ["--version"],
        {
          stdio: "ignore",
          env: expect.objectContaining({ BUN_BE_BUN: "1", PATH: process.env.PATH }),
          timeout: 5_000,
          killSignal: "SIGKILL",
        },
      ],
    ]);
  });

  it("needs no second proof for the Bun its own probe just started", async () => {
    const bun = installBun();
    const handed = watchReplacement();
    expect(await handOver(CLI, ["hub"])).toBe(false);
    expect(handed).toEqual([{ command: bun, args: ["--smol", CLI, "hub"] }]);
    expect(child.runs).toHaveLength(0);
  });

  /** The real replacement with `process.execve` stood in for at its lowest level: what it is given. */
  function watchExecve(): ReturnType<typeof vi.fn<(...args: unknown[]) => never>> {
    const execve = vi.fn((..._args: unknown[]): never => {
      throw new Error("replaced — a stand-in for a process that is gone");
    });
    Object.defineProperty(process, "execve", {
      value: execve,
      configurable: true,
      writable: true,
    });
    return execve;
  }

  function restoreExecve(): void {
    // the next test's reset picks the real one again (or its absence)
    resetRuntimeCache();
    useDistDirForTests(dist);
  }

  it("gives the replacement the program's path first, and this process's environment", async () => {
    const binary = installExecutable();
    const descriptor = Object.getOwnPropertyDescriptor(process, "execve");
    const execve = watchExecve();
    try {
      resetRuntimeCache(); // picks the real replacement, built on the stand-in
      useDistDirForTests(dist);
      setScheduleCompileForTests(() => undefined);
      await handOver(CLI, ["server", "--stdio"]);
      expect(execve).toHaveBeenCalledWith(binary, [binary, "server", "--stdio"], {
        ...process.env,
      });
    } finally {
      if (descriptor) Object.defineProperty(process, "execve", descriptor);
      else delete process.execve;
      restoreExecve();
    }
  });

  it("gives the replacement the environment a launch of its own names", async () => {
    // a stale executable with no interpreter left: it acts as Bun for that one child
    asExecutable();
    setHandBackBuildForTests(() => undefined);
    writeFileSync(
      path.join(source, "dist", "code-fingerprint.json"),
      JSON.stringify({ fingerprint: NEXT_FP }),
    );
    const descriptor = Object.getOwnPropertyDescriptor(process, "execve");
    const execve = watchExecve();
    try {
      resetRuntimeCache();
      useDistDirForTests(dist);
      await handOver("", ["serve"]);
      const [file, args, env] = execve.mock.calls[0] as [string, string[], NodeJS.ProcessEnv];
      expect(file).toBe(process.execPath);
      expect(args).toEqual([
        process.execPath,
        "--smol",
        path.join(source, "dist", "cli.js"),
        "serve",
      ]);
      // the whole environment, with the one variable that launch adds
      expect(env).toEqual({ ...process.env, BUN_BE_BUN: "1" });
    } finally {
      if (descriptor) Object.defineProperty(process, "execve", descriptor);
      else delete process.execve;
      restoreExecve();
    }
  });

  it("hands nothing to a replacement when the trial is refused, and drops an unusable executable", async () => {
    const binary = installExecutable();
    const bun = installBun();
    const handed = watchReplacement();
    child.failsWith = Object.assign(new Error(`spawnSync ${binary} ENOEXEC`), { code: "ENOEXEC" });
    expect(await handOver(entry, [])).toBe(false);
    // this process becomes the interpreted launch instead
    expect(handed).toEqual([{ command: bun, args: ["--smol", entry] }]);
    // said on stderr, with what the file was refused for
    expect(warnings[0]).toBe(
      `runtime: could not start ${binary} (spawnSync ${binary} ENOEXEC) — falling back`,
    );
    expect(findCompiled(cache())).toBeNull();
    expect(
      buildBlocker({
        ...cache(),
        bun: { path: "/x/bun", version: "1.4.5" },
        version: "0",
        launcher: { command: "/x/node", preArgs: [] },
        env: {},
        run: () => ({ status: 1, stdout: "", stderr: "" }),
      }),
    ).toBe("failed-recently");
  });

  it("keeps an executable the trial's refusal says nothing about", async () => {
    const binary = installExecutable();
    installBun();
    watchReplacement();
    child.failsWith = Object.assign(new Error(`spawnSync ${binary} EAGAIN`), { code: "EAGAIN" });
    expect(await handOver(entry, [])).toBe(false);
    expect(findCompiled(cache())).toBe(binary);
  });

  it("is refused too when the trial itself throws", async () => {
    const binary = installExecutable();
    const handed = watchReplacement();
    child.throws = Object.assign(new Error(`spawnSync ${binary} EPERM`), { code: "EPERM" });
    expect(await handOver(entry, [])).toBe(false);
    expect(handed).toEqual([]);
    expect(findCompiled(cache())).toBeNull();
  });

  it("hands nothing to a replacement on a trial that did not end cleanly — and drops nothing", async () => {
    const binary = installExecutable();
    const handed = watchReplacement();
    child.exitStatus = 1;
    expect(await handOver(entry, [])).toBe(false);
    expect(handed).toEqual([]);
    expect(findCompiled(cache())).toBe(binary);
  });

  it("counts a trial killed at its timeout as started", async () => {
    const binary = installExecutable();
    const handed = watchReplacement();
    child.failsWith = Object.assign(new Error(`spawnSync ${binary} ETIMEDOUT`), {
      code: "ETIMEDOUT",
    });
    expect(await handOver(entry, [])).toBe(false);
    expect(handed).toEqual([{ command: binary, args: ["server"] }]);
  });

  it("hands nothing to a replacement whose file was removed while the launch was proving it", async () => {
    const binary = installExecutable();
    const bun = installBun();
    const handed = watchReplacement();
    // the proof started the file; a newer build's sweep landed right behind it
    const trial = childProcess.spawnSync;
    const swept = vi.spyOn(childProcess, "spawnSync").mockImplementation((...args: unknown[]) => {
      const res = (trial as (...a: unknown[]) => unknown)(...args);
      rmSync(binary);
      return res;
    });
    try {
      expect(await handOver(entry, [])).toBe(false);
      expect(handed).toEqual([{ command: bun, args: ["--smol", entry] }]);
      expect(warnings[0]).toBe(
        `runtime: could not start ${binary} ` +
          "(its file was removed while this launch was starting) — falling back",
      );
    } finally {
      swept.mockRestore();
    }
  });

  it("never hands on the switch that makes an executable the Bun CLI — it would read the bridge's arguments as Bun's", async () => {
    vi.stubEnv("BUN_BE_BUN", "1");
    const binary = installExecutable();
    const handed = watchReplacement();
    expect(await handOver(CLI, ["server", "--stdio"])).toBe(false);
    expect(handed).toHaveLength(1);
    // this process's environment, minus that one variable
    const inherited = { ...process.env };
    delete inherited.BUN_BE_BUN;
    expect(handed[0]).toEqual({ command: binary, args: ["server", "--stdio"], env: inherited });
  });

  it("spawns the launch and exits with it where this process cannot replace itself", async () => {
    installExecutable();
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const spawn = vi.spyOn(childProcess, "spawn").mockImplementation((() => ({
      once: (event: string, handler: (code: number | null) => void) => {
        // it took the launch, and exited with 7
        if (event === "close") handler(7, null);
      },
    })) as never);
    try {
      expect(await handOver(entry, [])).toBe(true);
      expect(spawn).toHaveBeenCalledTimes(1);
      // no trial: nothing is to be replaced
      expect(child.runs).toHaveLength(0);
      expect(exit).toHaveBeenCalledWith(7);
    } finally {
      spawn.mockRestore();
      exit.mockRestore();
    }
  });

  it("and the child spawned where this process cannot replace itself inherits that switch from nobody", async () => {
    vi.stubEnv("BUN_BE_BUN", "1");
    installExecutable();
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const spawn = vi.spyOn(childProcess, "spawn").mockImplementation((() => ({
      once: (event: string, handler: (code: number | null) => void) => {
        if (event === "close") handler(7, null);
      },
    })) as never);
    try {
      expect(await handOver(entry, [])).toBe(true);
      const options = spawn.mock.calls[0]![2] as { env: NodeJS.ProcessEnv };
      expect(options.env!.BUN_BE_BUN).toBeUndefined();
      // this process's own environment is not what was changed
      expect(process.env.BUN_BE_BUN).toBe("1");
    } finally {
      spawn.mockRestore();
      exit.mockRestore();
    }
  });
});

describe("scheduleCompile", () => {
  /** The detached children the launcher would have started. */
  function watchSpawns() {
    return vi
      .spyOn(childProcess, "spawn")
      .mockReturnValue({ once: () => undefined, unref: () => undefined } as never);
  }
  const startedRecord = (): string =>
    path.join(
      cacheRoot,
      `${compiledKey({ distDir: dist, platform: process.platform }, FP)}.started.json`,
    );

  it("starts the dist's __compile detached — one background build of a dist per minute", () => {
    installBun();
    const spawn = watchSpawns();
    try {
      // the bridges an editor opened at once
      scheduleCompile();
      scheduleCompile();
      scheduleCompile();
      expect(spawn).toHaveBeenCalledTimes(1);
      const [command, args, opts] = spawn.mock.calls[0] as [
        string,
        string[],
        Record<string, unknown>,
      ];
      expect(command).toBe(process.execPath);
      expect(args.slice(-2)).toEqual([path.join(dist, "cli.js"), COMPILE_SUBCOMMAND]);
      expect(opts).toMatchObject({ detached: true, stdio: "ignore" });

      // a build that was killed: the record ages, and the next launch builds
      const old = new Date(Date.now() - 61_000);
      utimesSync(startedRecord(), old, old);
      scheduleCompile();
      expect(spawn).toHaveBeenCalledTimes(2);
    } finally {
      spawn.mockRestore();
    }
  });

  it("starts nothing a build could not serve", () => {
    // neither without a Bun nor without a fingerprint: no child, and no
    // record to hold a later launch back
    const spawn = watchSpawns();
    try {
      scheduleCompile();
      installBun();
      rmSync(path.join(dist, "code-fingerprint.json"));
      scheduleCompile();
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      spawn.mockRestore();
    }
    expect(existsSync(cacheRoot)).toBe(false);
  });
});

describe("handOver (inside a compiled executable)", () => {
  it("keeps the launch while its dist has not moved on", async () => {
    asExecutable();
    const { exec, build } = watchHandOver();
    expect(await handOver("", ["server"])).toBe(false);
    expect(exec).not.toHaveBeenCalled();
    expect(build).not.toHaveBeenCalled();
  });

  it("has the dist built first, then hands the launch to the dist's entry", async () => {
    asExecutable();
    const bun = installBun();
    const distBuild = vi.fn();
    setHandBackBuildForTests(distBuild);
    const { exec, build } = watchHandOver();
    writeFileSync(
      path.join(source, "dist", "code-fingerprint.json"),
      JSON.stringify({ fingerprint: NEXT_FP }),
    );
    expect(await handOver("", ["hub"])).toBe(true);
    expect(distBuild).toHaveBeenCalledTimes(1);
    expect(exec).toHaveBeenCalledWith(
      { command: bun, args: ["--smol", path.join(source, "dist", "cli.js"), "hub"] },
      expect.any(Function),
    );
    expect(build).not.toHaveBeenCalled();
  });

  it("hands back WITHOUT building when ZCODE_ACP_COMPILE=0", async () => {
    asExecutable();
    installBun();
    const distBuild = vi.fn();
    setHandBackBuildForTests(distBuild);
    const { exec } = watchHandOver();
    vi.stubEnv("ZCODE_ACP_COMPILE", "0");
    writeFileSync(
      path.join(source, "dist", "code-fingerprint.json"),
      JSON.stringify({ fingerprint: NEXT_FP }),
    );
    expect(await handOver("", ["hub"])).toBe(true);
    expect(distBuild).not.toHaveBeenCalled();
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it("hands the launch to the dist entry, without a build, when the executable is switched off", async () => {
    asExecutable();
    const bun = installBun();
    const distBuild = vi.fn();
    setHandBackBuildForTests(distBuild);
    const { exec } = watchHandOver();
    vi.stubEnv("ZCODE_ACP_COMPILE", "0");
    // a hub inside the executable names it for the bridges it starts: no dist
    // entry read the switch before this one did
    expect(await handOver("", ["serve"])).toBe(true);
    expect(distBuild).not.toHaveBeenCalled();
    expect(exec).toHaveBeenCalledWith(
      { command: bun, args: ["--smol", path.join(source, "dist", "cli.js"), "serve"] },
      expect.any(Function),
    );
  });

  it("hands back to the Node that ZCODE_ACP_RUNTIME=node asks for", async () => {
    asExecutable();
    installBun();
    const node = installNode();
    const distBuild = vi.fn();
    setHandBackBuildForTests(distBuild);
    const { exec } = watchHandOver();
    vi.stubEnv("ZCODE_ACP_RUNTIME", "node");
    expect(await handOver("", ["serve"])).toBe(true);
    expect(distBuild).not.toHaveBeenCalled();
    expect(exec).toHaveBeenCalledWith(
      { command: node, args: [path.join(source, "dist", "cli.js"), "serve"] },
      expect.any(Function),
    );
  });

  it("still serves itself when it is switched off and its dist is gone", async () => {
    asExecutable();
    rmSync(source, { recursive: true, force: true });
    const { exec } = watchHandOver();
    vi.stubEnv("ZCODE_ACP_COMPILE", "0");
    expect(await handOver("", ["serve"])).toBe(false);
    expect(exec).not.toHaveBeenCalled();
  });

  it("keeps serving itself when the dist entry cannot be started", async () => {
    asExecutable();
    installBun();
    setHandBackBuildForTests(() => undefined);
    watchHandOver(false);
    writeFileSync(
      path.join(source, "dist", "code-fingerprint.json"),
      JSON.stringify({ fingerprint: NEXT_FP }),
    );
    expect(await handOver("", ["hub"])).toBe(false);
  });
});

describe("hostedRelayLaunch", () => {
  const env = { PATH: "/usr/bin", ZCODE_ACP_RELAY_HOSTED: "1" };

  it("is the relay's entry under the runtime an ordinary launch picks", () => {
    const spawn = hostedRelayLaunch("antigravity", "/w", env);
    expect(spawn).toEqual({
      command: process.execPath,
      args: [expect.stringMatching(/[/\\]cli\.js$/u), "server", "--backend", "antigravity"],
      cwd: "/w",
      env,
    });
  });

  it("is the executable itself while it is current", () => {
    asExecutable();
    const spawn = hostedRelayLaunch("pi", "/w", env);
    expect(spawn).toEqual({
      command: process.execPath,
      args: ["server", "--backend", "pi"],
      cwd: "/w",
      env,
    });
  });

  it("carries what the launch adds to the environment", () => {
    // the executable moved on, and no interpreter is left to launch through:
    // it acts as Bun for that one child
    asExecutable();
    writeFileSync(
      path.join(source, "dist", "code-fingerprint.json"),
      JSON.stringify({ fingerprint: NEXT_FP }),
    );
    const spawn = hostedRelayLaunch("pi", "/w", env);
    expect(spawn.command).toBe(process.execPath);
    expect(spawn.args).toEqual([
      "--smol",
      path.join(source, "dist", "cli.js"),
      "server",
      "--backend",
      "pi",
    ]);
    // without the variable that launch reads the entry as its own command line
    expect(spawn.env.BUN_BE_BUN).toBe("1");
    expect(spawn.env.ZCODE_ACP_RELAY_HOSTED).toBe("1");
  });
});
