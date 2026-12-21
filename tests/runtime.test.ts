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

import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import * as childProcess from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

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
import {
  COMPILE_SUBCOMMAND,
  compileInChild,
  compileThisBuild,
  diskCliLaunch,
  distFileLaunch,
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

const FP = "1".repeat(64);
const NEXT_FP = "2".repeat(64);
const executableName = () => (process.platform === "win32" ? "zcode-acp.exe" : "zcode-acp");
const CLI = path.join("/pkgs", "zcode-acp-server", "dist", "cli.js");

let tmp: string;
/** This process's own package (the dist it runs from). */
let dist: string;
/** The package a compiled executable was built from. */
let source: string;
let cacheRoot: string;

// Windows blocks compilation before Bun availability or failure records are checked.
// Choose the platform before seeding the cache: its key and executable name depend on it.
function useBuildPlatform(platform: NodeJS.Platform) {
  if (platform === process.platform) return;
  const original = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...original, value: platform });
  onTestFinished(() => {
    Object.defineProperty(process, "platform", original);
  });
}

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
  const binary = path.join(dir, executableName());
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

describe("inside a compiled executable", () => {
  it("takes a Node from the PATH when the launcher is gone and no Bun exists", () => {
    // built through Bun, which the user has uninstalled since
    asExecutable({ launcher: { command: "/gone/bun", preArgs: ["--smol"] } });
    const node = installNode();
    expect(plainRuntime()).toEqual({ command: node, preArgs: [] });
    // what stands on it: the pi adapter, the OS-keyring read
    expect(ownInterpreterLaunch("/p/wrapper.js")).toEqual({
      command: node,
      args: ["/p/wrapper.js"],
    });
    const adapter = path.join("/p", "dist", "engines", "pi", "adapter-main.js");
    expect(packageLaunch(adapter)).toEqual({ command: node, args: [adapter] });
  });

  it("launches through the dist once its dist moved on — its own place in the cache is the next build's to sweep", () => {
    asExecutable();
    const bun = installBun();
    writeFileSync(
      path.join(source, "dist", "code-fingerprint.json"),
      JSON.stringify({ fingerprint: NEXT_FP }),
    );
    const cliJs = path.join(source, "dist", "cli.js");
    // a hub's respawn and a serve bridge it starts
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
      value: path.join(source, "swept-away", executableName()),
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
});

describe("diskCliLaunch", () => {
  it("names the source package's dist inside an executable, never a place in the cache", () => {
    asExecutable();
    const bun = installBun();
    expect(diskCliLaunch("hub")).toEqual({
      command: bun,
      args: ["--smol", path.join(source, "dist", "cli.js"), "hub"],
    });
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

describe("distFileLaunch", () => {
  const hubJs = path.join("/p", "dist", "bin", "hub.js");

  it("reads a package file from disk — never the executable, installed and allowed or not", () => {
    installExecutable();
    expect(distFileLaunch(hubJs, "hub")).toEqual({
      command: process.execPath,
      args: [hubJs, "hub"],
    });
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

  it("keeps an executable the moment refused — a full process table says nothing about the file", async () => {
    if (process.platform === "win32") useBuildPlatform("linux");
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
    const cache = {
      distDir: dist,
      cacheRoot,
      platform: process.platform,
      exeName: executableName(),
    };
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
    if (process.platform === "win32") useBuildPlatform("linux");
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
    const cache = {
      distDir: dist,
      cacheRoot,
      platform: process.platform,
      exeName: executableName(),
    };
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
    exeName: executableName(),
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

  it("hands nothing to a replacement when the trial is refused, and drops an unusable executable", async () => {
    if (process.platform === "win32") useBuildPlatform("linux");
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

  it("hands nothing to a replacement on a trial that did not end cleanly — and drops nothing", async () => {
    const binary = installExecutable();
    const handed = watchReplacement();
    child.exitStatus = 1;
    expect(await handOver(entry, [])).toBe(false);
    expect(handed).toEqual([]);
    expect(findCompiled(cache())).toBe(binary);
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

  it("does not schedule a Windows build even when Bun is installed", () => {
    useBuildPlatform("win32");
    installBun();
    const spawn = watchSpawns();
    try {
      scheduleCompile();
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      spawn.mockRestore();
    }
  });

  it("starts the dist's __compile detached — one background build of a dist per minute", () => {
    if (process.platform === "win32") useBuildPlatform("linux");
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
});

describe("handOver (inside a compiled executable)", () => {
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
});
