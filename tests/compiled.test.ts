/**
 * The in-place compiled executable's cache and build (src/compiled.ts).
 *
 * No Bun and no real build here: the runner is a fake that writes what
 * `bun build --compile` would and answers the smoke test as told. What is
 * pinned is everything around the build — the key, what makes an entry
 * valid, the install order (the record lands last), the failure mark and when
 * it is honored, and the sweep.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  buildBlocker,
  compiledKey,
  compileInPlace,
  findCompiled,
  forgetCompiled,
  sweepCompiledCache,
  type BuildEnv,
  type RunFn,
  type RunOptions,
} from "../src/compiled.js";

const VERSION = "9.9.9";
const FP = "a".repeat(64);
const NEXT_FP = "b".repeat(64);
const EXE = process.platform === "win32" ? "zcode-acp.exe" : "zcode-acp";
/** What a bridge answers the initialize request with. */
const ANSWER = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } });

type Outcome = "ok" | "exit" | "error";

interface Script {
  /** Per `bun build` call, in order (the last one repeats). */
  build?: Outcome[];
  /** Per version check of a fresh executable (the last one repeats). */
  smoke?: Array<"ok" | "wrong" | "crash">;
  /** Per ACP handshake the same executable is put through (the last one repeats). */
  handshake?: Array<"ok" | "silent" | "crash">;
}

interface Call {
  command: string;
  args: readonly string[];
  opts: RunOptions;
}

/** A Bun that "builds" a shell script and answers the checks of it as scripted. */
function fakeBun(script: Script = {}): RunFn & { calls: Call[] } {
  let builds = 0;
  let smokes = 0;
  let handshakes = 0;
  const at = <T>(list: T[] | undefined, i: number, fallback: T): T =>
    list?.[Math.min(i, list.length - 1)] ?? fallback;
  const calls: Call[] = [];
  const run: RunFn = (command, args, opts) => {
    calls.push({ command, args, opts });
    if (args[0] === "build") {
      const outcome = at(script.build, builds++, "ok");
      if (outcome === "error") {
        return {
          status: null,
          stdout: "",
          stderr: "",
          error: new Error("spawnSync bun ETIMEDOUT"),
        };
      }
      if (outcome === "exit") return { status: 1, stdout: "", stderr: "error: Module not found" };
      const outfile = args[args.indexOf("--outfile") + 1];
      writeFileSync(outfile, "#!/bin/sh\nexit 0\n");
      // --sourcemap drops a copy of the map next to the output
      writeFileSync(`${outfile}.map`, "{}");
      return { status: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "server") {
      const outcome = at(script.handshake, handshakes++, "ok");
      if (outcome === "crash") return { status: null, stdout: "", stderr: "Segmentation fault" };
      return { status: 0, stdout: outcome === "ok" ? `${ANSWER}\n` : "", stderr: "" };
    }
    const smoke = at(script.smoke, smokes++, "ok");
    if (smoke === "crash") return { status: null, stdout: "", stderr: "segmentation fault" };
    return { status: 0, stdout: `${smoke === "wrong" ? "0.0.0" : VERSION}\n`, stderr: "" };
  };
  return Object.assign(run, { calls });
}

let root: string;
let dist: string;
let sourceRoot: string;
let cacheRoot: string;

function writeFingerprint(fingerprint: string): void {
  writeFileSync(path.join(dist, "code-fingerprint.json"), `${JSON.stringify({ fingerprint })}\n`);
}

function envOf(run: RunFn, overrides: Partial<BuildEnv> = {}): BuildEnv {
  return {
    distDir: dist,
    cacheRoot,
    platform: "test-platform",
    exeName: EXE,
    bun: { path: "/fake/bin/bun", version: "1.4.5" },
    version: VERSION,
    launcher: { command: "/fake/bin/node", preArgs: [] },
    env: {},
    run,
    ...overrides,
  };
}

const keyOf = (fingerprint = FP): string =>
  compiledKey({ distDir: dist, platform: "test-platform" }, fingerprint);
const failedMark = (fingerprint = FP): string =>
  path.join(cacheRoot, `${keyOf(fingerprint)}.failed.json`);
const startedRecord = (fingerprint = FP): string =>
  path.join(cacheRoot, `${keyOf(fingerprint)}.started.json`);
const readJson = (file: string): Record<string, unknown> =>
  JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
/** Make a path look older than the sweep's grace period. */
const age = (target: string): void => {
  const old = new Date(Date.now() - 11 * 60 * 1000);
  utimesSync(target, old, old);
};

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "zacp-compiled-"));
  dist = path.join(root, "package", "dist");
  sourceRoot = path.join(root, "package");
  mkdirSync(dist, { recursive: true });
  writeFileSync(path.join(dist, "cli.js"), "// entry\n");
  writeFingerprint(FP);
  cacheRoot = path.join(root, "cache");
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

describe("buildBlocker", () => {
  it("is windows on Windows — forced or not, whatever Bun it would find", () => {
    const run = fakeBun();
    const windows = envOf(run, { platform: "win32" });
    expect(buildBlocker(windows)).toBe("windows");
    expect(buildBlocker(windows, { force: true })).toBe("windows");
    expect(compileInPlace(windows, { force: true })).toBeNull();
    expect(run.calls).toEqual([]);
    expect(existsSync(cacheRoot)).toBe(false);
  });
});

describe("compileInPlace", () => {
  it("builds with the optimized recipe, checks the result, installs it", () => {
    const run = fakeBun();
    const built = compileInPlace(envOf(run));

    expect(built).toBe(path.join(cacheRoot, keyOf(), EXE));
    const [build, version, handshake, warm] = run.calls;
    expect(run.calls).toHaveLength(4);
    expect(build.command).toBe("/fake/bin/bun");
    expect(build.args.slice(0, 6)).toEqual([
      "build",
      "--compile",
      "--minify",
      "--sourcemap",
      "--bytecode",
      "--compile-exec-argv=--smol",
    ]);
    expect(build.args.slice(-3)).toEqual([
      "--outfile",
      expect.any(String),
      path.join(dist, "cli.js"),
    ]);
    // Built beside its place, checked there, moved in only after
    const tmp = build.args[build.args.indexOf("--outfile") + 1];
    expect(tmp.startsWith(path.join(cacheRoot, keyOf(), ".building-"))).toBe(true);
    // in the package's own directory, never in the project the launch came from
    expect(build.opts.cwd).toBe(sourceRoot);

    // ...that it comes up as this build
    expect(version.command).toBe(tmp);
    expect(version.args).toEqual(["--version"]);
    expect(version.opts.timeoutMs).toBeLessThan(build.opts.timeoutMs);

    // ...and that it serves the launch an editor starts with — the whole
    // bridge, in an empty home that is gone again afterwards
    expect(handshake.command).toBe(tmp);
    expect(handshake.args).toEqual(["server"]);
    expect(handshake.opts.timeoutMs).toBeLessThan(build.opts.timeoutMs);
    expect(JSON.parse(handshake.opts.input!)).toMatchObject({ id: 1, method: "initialize" });
    const home = handshake.opts.env!.HOME!;
    expect(path.basename(home)).toMatch(/^zcode-acp-smoke-/u);
    expect(handshake.opts.env).toEqual({
      PATH: "",
      HOME: home,
      ZCODE_HOME: path.join(home, ".zcode"),
      XDG_CONFIG_HOME: path.join(home, "xdg"),
    });
    expect(existsSync(home)).toBe(false);
    expect(handshake.opts.cwd).toBe(home);

    // ...and, once in place, started there: macOS assesses a new executable per
    // path, and the first launch after the build must not be the one to pay it
    expect(warm.command).toBe(built);
    expect(warm.args).toEqual(["--version"]);

    const record = readJson(path.join(cacheRoot, keyOf(), "build.json"));
    expect(record).toMatchObject({
      key: keyOf(),
      fingerprint: FP,
      sourceRoot,
      version: VERSION,
      bun: "1.4.5",
    });
    // Nothing but the executable and its record is left behind
    expect(readdirSync(path.join(cacheRoot, keyOf())).sort()).toEqual(["build.json", EXE]);
    expect(readdirSync(cacheRoot).sort()).toEqual([keyOf()]);
  });

  it("bakes what the executable must know about itself into the build", () => {
    const run = fakeBun();
    compileInPlace(
      envOf(run, { launcher: { command: "/real/node", preArgs: ["--max-old-space-size=256"] } }),
    );
    const define = run.calls[0].args.find((a) => a.startsWith("--define="))!;
    // --define=<name>=<JS string literal> holding JSON
    const baked = JSON.parse(
      JSON.parse(define.slice("--define=__ZCODE_ACP_STANDALONE__=".length)),
    ) as Record<string, unknown>;
    expect(baked).toEqual({
      sourceRoot,
      fingerprint: FP,
      version: VERSION,
      launcher: { command: "/real/node", preArgs: ["--max-old-space-size=256"] },
    });
  });

  it("is installed even when the start at its final path fails — the next launch reports and drops it", () => {
    const run = fakeBun({ smoke: ["ok", "crash"] });
    const built = path.join(cacheRoot, keyOf(), EXE);
    expect(compileInPlace(envOf(run))).toBe(built);
    // the check at the build path passed; only the start in place failed
    expect(run.calls.map((call) => [call.args[0], call.command === built])).toEqual([
      ["build", false],
      ["--version", false],
      ["server", false],
      ["--version", true],
    ]);
    expect(readJson(path.join(cacheRoot, keyOf(), "build.json"))).toMatchObject({ key: keyOf() });
  });

  it("installs nothing while the version check fails: the record lands last", () => {
    const run = fakeBun({ smoke: ["crash", "crash"] });
    expect(compileInPlace(envOf(run))).toBeNull();
    const dir = path.join(cacheRoot, keyOf());
    // the key's directory exists, empty: no executable, no partial, no record
    expect(readdirSync(dir)).toEqual([]);
    expect(readJson(failedMark())).toMatchObject({ key: keyOf(), bun: "1.4.5" });
    expect(String(readJson(failedMark()).reason)).toContain("--version");
    // the bridge never got as far as the handshake
    expect(run.calls).toHaveLength(4);
  });

  it("installs nothing while the handshake fails — a bridge dying on start would take every launch with it", () => {
    const dying = fakeBun({ handshake: ["crash", "crash"] });
    expect(compileInPlace(envOf(dying))).toBeNull();
    expect(readdirSync(path.join(cacheRoot, keyOf()))).toEqual([]);
    const reason = String(readJson(failedMark()).reason);
    expect(reason).toContain("did not serve an ACP handshake");
    expect(reason).toContain("Segmentation fault");

    // a bridge that starts, and answers nothing (forced past the mark above)
    const mute = fakeBun({ handshake: ["silent", "silent"] });
    expect(compileInPlace(envOf(mute), { force: true })).toBeNull();
    expect(String(readJson(failedMark()).reason)).toContain("answered no ACP initialize request");
    // no empty home of the handshake outlives the build
    for (const call of [...dying.calls, ...mute.calls].filter(
      (made) => made.args[0] === "server",
    )) {
      expect(existsSync(call.opts.env!.HOME!)).toBe(false);
    }
  });

  it("builds nothing once this dist's executable is installed — forced or not", () => {
    const first = fakeBun();
    const built = compileInPlace(envOf(first));
    expect(first.calls).toHaveLength(4);

    // the __compile of a stale executable's hand-back, the build's hub poke
    const again = fakeBun();
    expect(compileInPlace(envOf(again))).toBe(built);
    expect(again.calls).toHaveLength(0);

    // ZCODE_ACP_COMPILE=1 means build it NOW
    const forced = fakeBun();
    expect(compileInPlace(envOf(forced), { force: true })).toBe(built);
    expect(forced.calls.length).toBeGreaterThan(0);

    // the dist moved on since: another executable is wanted
    writeFingerprint(NEXT_FP);
    const moved = fakeBun();
    expect(compileInPlace(envOf(moved))).toBe(path.join(cacheRoot, keyOf(NEXT_FP), EXE));
  });

  it("puts a failed build on record and does not repeat it on the next launch", () => {
    const run = fakeBun({ build: ["error", "exit"] });
    expect(compileInPlace(envOf(run))).toBeNull();
    expect(run.calls).toHaveLength(2);

    const mark = readJson(failedMark());
    expect(mark).toMatchObject({ key: keyOf(), fingerprint: FP, sourceRoot, bun: "1.4.5" });
    expect(String(mark.reason)).toContain("bun build");
    expect(String(mark.reason)).toContain("exited 1");

    const again = fakeBun();
    expect(buildBlocker(envOf(again))).toBe("failed-recently");
    expect(compileInPlace(envOf(again))).toBeNull();
    expect(again.calls).toHaveLength(0);
  });

  it("builds again for a later Bun, after a day, or when forced", () => {
    compileInPlace(envOf(fakeBun({ build: ["error", "error"] })));

    expect(
      buildBlocker(envOf(fakeBun(), { bun: { path: "/fake/bin/bun", version: "1.5.0" } })),
    ).toBeNull();
    expect(buildBlocker(envOf(fakeBun()))).toBe("failed-recently");

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 24 * 60 * 60 * 1000 + 60_000);
    expect(buildBlocker(envOf(fakeBun()))).toBeNull();

    vi.setSystemTime(0);
    expect(buildBlocker(envOf(fakeBun()), { force: true })).toBeNull();
    const forced = fakeBun();
    expect(compileInPlace(envOf(forced), { force: true })).not.toBeNull();
    expect(forced.calls.length).toBeGreaterThan(0);
  });
});

describe("sweepCompiledCache", () => {
  function entry(fingerprint: string, key = keyOf(fingerprint)): string {
    const dir = path.join(cacheRoot, key);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, "build.json"),
      JSON.stringify({ key, fingerprint, sourceRoot, version: VERSION, bun: "1.4.5", builtAt: 0 }),
    );
    return dir;
  }

  it("drops entries and failure marks whose source moved on", () => {
    const old = entry(NEXT_FP);
    age(old);
    // the mark of the dist the entry belongs to
    const oldMark = failedMark(NEXT_FP);
    writeFileSync(
      oldMark,
      JSON.stringify({ key: keyOf(NEXT_FP), fingerprint: NEXT_FP, sourceRoot, bun: "1.4.5" }),
    );
    expect(sweepCompiledCache(envOf(fakeBun()), keyOf())).toBe(2);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(oldMark)).toBe(false);
  });

  it("drops a started record once it is old, and nothing that is not named by a key", () => {
    mkdirSync(cacheRoot, { recursive: true });
    const old = startedRecord();
    writeFileSync(old, "{}");
    age(old);
    // a directory and a file this cache did not lay out, older than any grace period
    const foreignDir = path.join(cacheRoot, "keep-me");
    mkdirSync(foreignDir);
    writeFileSync(path.join(foreignDir, "notes.txt"), "keep");
    age(foreignDir);
    const foreignFile = path.join(cacheRoot, "0".repeat(31) + ".failed.json");
    writeFileSync(foreignFile, "{}");
    age(foreignFile);

    expect(sweepCompiledCache(envOf(fakeBun()), keyOf())).toBe(1);
    expect(existsSync(old)).toBe(false);
    expect(readFileSync(path.join(foreignDir, "notes.txt"), "utf8")).toBe("keep");
    expect(existsSync(foreignFile)).toBe(true);
  });
});

describe("forgetCompiled", () => {
  it("drops the executable on record and marks the build failed", () => {
    const run = fakeBun();
    const built = compileInPlace(envOf(run));
    expect(built).not.toBeNull();
    forgetCompiled(built!, "spawn EACCES");

    expect(existsSync(path.dirname(built!))).toBe(false);
    const mark = readJson(failedMark());
    expect(mark).toMatchObject({ key: keyOf(), fingerprint: FP, sourceRoot, bun: "1.4.5" });
    expect(String(mark.reason)).toContain("could not be started (spawn EACCES)");
    // the next launch runs the dist instead of rebuilding — and failing the same way
    expect(findCompiled(envOf(run))).toBeNull();
    expect(buildBlocker(envOf(run))).toBe("failed-recently");
  });
});
