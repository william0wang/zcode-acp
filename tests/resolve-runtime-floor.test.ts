/**
 * The backend's Node floor (#509). A Node that opens `node:sqlite` but lacks
 * `DatabaseSync#isTransaction` (22.14 / 22.15) passes an "opens sqlite"
 * probe, and the CLI then dies during boot on "Migration transaction
 * ownership mismatch" — a message that names neither the cause nor the fix.
 * The probe must refuse such a Node, a launch that would end up on it must
 * say what to do instead, and a bridge that itself runs on a capable Node
 * must not be stranded by an older one on PATH.
 *
 * The "old Node" here is the running Node with `node:sqlite`'s DatabaseSync
 * wrapped so the opened database has no `isTransaction` — the one difference
 * that matters, on a real Node process.
 *
 * An npm-style bin link is a JS entry too: it goes through the explicit Node
 * like a named `.cjs`, or is refused with the same message.
 */

import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const isWin = process.platform === "win32";

const paths = vi.hoisted(() => ({ entry: "", oldNode: "", shebangDir: "" }));

/** Interpreters a case declares too old wherever they really are installed. */
const refused = vi.hoisted(() => new Set<string>());

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const real = actual.execFileSync as (...args: unknown[]) => unknown;
  return {
    ...actual,
    execFileSync: (...args: unknown[]) => {
      if (refused.has(args[0] as string)) {
        throw Object.assign(new Error("refused by the test"), { stderr: "no-is-transaction" });
      }
      return real(...args);
    },
  };
});
vi.mock("../src/remote/login-shell-env.js", () => ({
  envWithLoginShell: async () => ({ PATH: paths.shebangDir }),
  resetLoginShellEnvForTest: () => {},
}));

import {
  backendRuntimeProblem,
  candidateNodeBinaries,
  launchesThroughNode,
  nodeSupportsBackendRuntime,
  resetResolveMemosForTests,
  resolveZcodeCommand,
} from "../src/backend/resolve.js";
import { ZcodeAcpServer } from "../src/server.js";

const SAVED = { ZCODE_BIN: process.env.ZCODE_BIN, ZCODE_NODE: process.env.ZCODE_NODE };

/** The Node locations the resolver tries ahead of the PATH one. */
const PREFERRED_NODES = ["/opt/homebrew/bin/node", "/usr/local/bin/node"];

let tmp: string;

/**
 * An executable that answers `--version` like Node 22.14 and runs the `-e`
 * script it is given like a Node whose databases carry no `isTransaction`.
 * `stderrNote` is written to stderr first, as an older Node's load warning is.
 */
function makeOldNode(dir: string, name = "node", stderrNote = ""): string {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  const script = [
    `#!${process.execPath}`,
    "const sqlite = require('node:sqlite');",
    "const Real = sqlite.DatabaseSync;",
    "if (process.argv.includes('--version')) { process.stdout.write('v22.14.0\\n'); process.exit(0); }",
    ...(stderrNote ? [`process.stderr.write(${JSON.stringify(`${stderrNote}\n`)});`] : []),
    "sqlite.DatabaseSync = function DatabaseSync() {",
    "  const db = new Real(...arguments);",
    "  return new Proxy(db, {",
    "    get(target, prop) {",
    "      return prop === 'isTransaction' ? undefined : Reflect.get(target, prop);",
    "    },",
    "  });",
    "};",
    "const at = process.argv.indexOf('-e');",
    "const script = process.argv[at + 1];",
    "process.argv.splice(at, 2);",
    "eval(script);",
    "",
  ].join("\n");
  writeFileSync(file, script);
  chmodSync(file, 0o755);
  return file;
}

/** A JS entry launched through the usual `#!/usr/bin/env node` shebang. */
function makeEntry(text = '#!/usr/bin/env node\nconsole.log("not a backend");\n'): string {
  const entry = path.join(tmp, "zcode.cjs");
  writeFileSync(entry, text);
  return entry;
}

/** Runs `body` with stderr collected instead of written. */
async function withStderrCaptured<T>(
  body: () => T | Promise<T>,
): Promise<{ out: T; said: string[] }> {
  const said: string[] = [];
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    said.push(String(chunk));
    return true;
  });
  try {
    return { out: await body(), said };
  } finally {
    stderr.mockRestore();
  }
}

function onPlatform(platform: string, body: () => void): void {
  const real = process.platform;
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  try {
    body();
  } finally {
    Object.defineProperty(process, "platform", { value: real, configurable: true });
  }
}

beforeEach(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "node-floor-"));
  paths.shebangDir = path.join(tmp, "on-shebang-path");
  paths.oldNode = makeOldNode(paths.shebangDir);
  paths.entry = makeEntry();
  resetResolveMemosForTests();
  delete process.env.ZCODE_NODE;
});

afterEach(() => {
  for (const [k, v] of Object.entries(SAVED)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  refused.clear();
  resetResolveMemosForTests();
  rmSync(tmp, { recursive: true, force: true });
});

describe.skipIf(isWin)("the backend runtime probe's Node floor", () => {
  it("accepts the running Node", () => {
    expect(nodeSupportsBackendRuntime(process.execPath)).toBe(true);
  });

  it("refuses a Node whose database has no isTransaction, although node:sqlite opens", () => {
    expect(nodeSupportsBackendRuntime(paths.oldNode)).toBe(false);
  });

  it("still reads the verdict under a warning an older Node prints on load", async () => {
    const warnedDir = path.join(tmp, "warns-first");
    const warned = makeOldNode(
      warnedDir,
      "node",
      "(node:1) ExperimentalWarning: SQLite is an experimental feature",
    );

    expect(nodeSupportsBackendRuntime(warned)).toBe(false);

    const { out: problem } = await withStderrCaptured(() =>
      backendRuntimeProblem(makeEntry(), { PATH: warnedDir }),
    );

    expect(problem).toContain(
      `v22.14.0  ${warned} — too old (no DatabaseSync#isTransaction, added in Node 22.16)`,
    );
  });
});

describe("candidateNodeBinaries", () => {
  it("counts the Node running this bridge among the candidates", () => {
    expect(candidateNodeBinaries()).toContain(process.execPath);
  });
});

describe.skipIf(isWin)("backendRuntimeProblem", () => {
  it("is silent when the node the shebang runs can run the backend", async () => {
    const entry = makeEntry();
    const env = { PATH: path.dirname(process.execPath) } as NodeJS.ProcessEnv;

    const { said } = await withStderrCaptured(async () =>
      expect(backendRuntimeProblem(entry, env)).toBeNull(),
    );

    expect(said).toEqual([]);
  });

  it("names the old Node, why it is refused and the fix when the shebang would run it", async () => {
    // The same file also set as ZCODE_NODE: listed once.
    process.env.ZCODE_NODE = paths.oldNode;
    const env = { PATH: paths.shebangDir } as NodeJS.ProcessEnv;

    const { out: problem, said } = await withStderrCaptured(() => {
      const first = backendRuntimeProblem(paths.entry, env)!;
      // Said once per situation: a retry gets the same answer and adds nothing.
      expect(backendRuntimeProblem(paths.entry, env)).toBe(first);
      return first;
    });

    expect(problem.split("\n")[0]).toBe(
      `ZCode's CLI needs Node 22.16 or later, and no Node on this machine can run it (its shebang would run ${paths.oldNode})`,
    );
    expect(problem).toContain(
      `v22.14.0  ${paths.oldNode} — too old (no DatabaseSync#isTransaction, added in Node 22.16)`,
    );
    expect(problem).toContain("Upgrade Node");
    expect(problem.match(/v22\.14\.0/g)).toHaveLength(1);
    expect(said.filter((line) => line.includes("needs Node 22.16"))).toHaveLength(1);
  });

  it("says so when the backend's PATH holds no node at all", async () => {
    const empty = path.join(tmp, "empty");
    mkdirSync(empty);

    const { out: problem } = await withStderrCaptured(() =>
      backendRuntimeProblem(paths.entry, { PATH: empty }),
    );

    expect(problem).toContain("no node on the backend's PATH");
    expect(problem).toContain("Upgrade Node");
  });

  it("judges nothing it cannot see the launch of: a native entry, or a JS file without a shebang", () => {
    const env = { PATH: "" } as NodeJS.ProcessEnv;

    expect(backendRuntimeProblem("/usr/bin/zcode", env)).toBeNull();
    expect(backendRuntimeProblem(makeEntry('console.log("no shebang");\n'), env)).toBeNull();
  });
});

describe.skipIf(isWin)("backendRuntimeProblem where a JS entry has no shebang to run on", () => {
  it("names the same fix on Windows, with every refused Node listed", async () => {
    process.env.ZCODE_NODE = paths.oldNode;
    refused.add(process.execPath);

    const { out: problem } = await withStderrCaptured(() => {
      let answer: string | null = null;
      onPlatform("win32", () => {
        answer = backendRuntimeProblem(paths.entry, { PATH: paths.shebangDir });
      });
      return answer!;
    });

    expect(problem.split("\n")[0]).toBe(
      "ZCode's CLI needs Node 22.16 or later, and no Node on this machine can run it",
    );
    expect(problem).toContain(`v22.14.0  ${paths.oldNode} — too old`);
    expect(problem).toContain(process.execPath);
    expect(problem).toContain("Upgrade Node");
  });
});

describe.skipIf(isWin)("resolveZcodeCommand", () => {
  it("runs a JS entry on the Node this bridge runs on when the ones it prefers are too old", () => {
    for (const nodeBin of PREFERRED_NODES) {
      if (nodeBin !== process.execPath) refused.add(nodeBin);
    }
    process.env.ZCODE_BIN = paths.entry;
    // The old Node is what `which node` and the shebang would both answer.
    vi.stubEnv("PATH", `${paths.shebangDir}${path.delimiter}${process.env.PATH}`);
    try {
      const argv = resolveZcodeCommand();

      expect(argv[0]).toBe(process.execPath);
      expect(argv).toContain(paths.entry);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe.skipIf(isWin)("a linked JS entry (npm's bin link)", () => {
  /** `<tmp>/bin/zcode` → `target`, the way npm links a package's bin. */
  function linkTo(target: string): string {
    const link = path.join(tmp, "bin", "zcode");
    mkdirSync(path.dirname(link), { recursive: true });
    symlinkSync(target, link);
    return link;
  }

  it("runs on a Node the probe accepts, not the old one its shebang would run", () => {
    for (const nodeBin of PREFERRED_NODES) {
      if (nodeBin !== process.execPath) refused.add(nodeBin);
    }
    const link = linkTo(paths.entry);
    process.env.ZCODE_BIN = link;
    vi.stubEnv("PATH", `${paths.shebangDir}${path.delimiter}${process.env.PATH}`);
    try {
      const argv = resolveZcodeCommand();

      expect(argv[0]).toBe(process.execPath);
      // The link is the entry; its target never takes its place.
      expect(argv).toContain(link);
      expect(argv).not.toContain(paths.entry);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("is refused with the fix when no Node on the machine can run it", async () => {
    refused.add(process.execPath);
    for (const nodeBin of PREFERRED_NODES) refused.add(nodeBin);

    const { out: problem } = await withStderrCaptured(() =>
      backendRuntimeProblem(linkTo(paths.entry), { PATH: paths.shebangDir }),
    );

    expect(problem!.split("\n")[0]).toBe(
      `ZCode's CLI needs Node 22.16 or later, and no Node on this machine can run it (its shebang would run ${paths.oldNode})`,
    );
    expect(problem).toContain("Upgrade Node");
  });

  it("leaves a link to a native launcher on its own shebang", () => {
    const launcher = path.join(tmp, "ZCode", "zcode");
    mkdirSync(path.dirname(launcher), { recursive: true });
    writeFileSync(launcher, "#!/bin/sh\nexit 0\n");
    const link = linkTo(launcher);
    process.env.ZCODE_BIN = link;

    expect(resolveZcodeCommand().slice(0, 2)).toEqual([link, "app-server"]);
  });

  it("follows no link for a name the working directory could supply", () => {
    // `zcode` in this directory links to the JS entry. A bare name is looked
    // up on PATH at spawn, so it stays a bare launch whatever the directory holds.
    symlinkSync(paths.entry, path.join(tmp, "zcode"));
    process.env.ZCODE_BIN = "zcode";
    const cwd = process.cwd();
    try {
      process.chdir(tmp);

      expect(launchesThroughNode("zcode")).toBe(false);
      expect(resolveZcodeCommand().slice(0, 2)).toEqual(["zcode", "app-server"]);
    } finally {
      process.chdir(cwd);
    }
  });
});

describe.skipIf(isWin)("ensureBackend", () => {
  it("refuses to spawn a backend no Node can run, and names the fix", async () => {
    refused.add(process.execPath);
    for (const nodeBin of PREFERRED_NODES) refused.add(nodeBin);
    process.env.ZCODE_BIN = paths.entry;
    vi.stubEnv("PATH", `${paths.shebangDir}${path.delimiter}${process.env.PATH}`);
    const server = new ZcodeAcpServer();

    try {
      await withStderrCaptured(() =>
        expect(server.ensureBackend()).rejects.toThrow(
          /needs Node 22\.16 or later[\s\S]*Upgrade Node/,
        ),
      );
      // Nothing was spawned: the CLI's own boot error never got the chance to
      // stand in for the reason.
      expect(server.backend).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
