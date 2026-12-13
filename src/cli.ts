#!/usr/bin/env node

/**
 * Unified CLI entry (`zcode-acp`). Every operational surface is a subcommand;
 * bare invocation opens the interactive Martty TUI (ADR-0020). See docs/adr
 * 0007 for why the old `zcode-acp-hub` / `zcode-quota` bins were folded in
 * here and why `zcode-acp-server` remains as a bin alias pointing at this
 * same file.
 *
 * The legacy alias is detected via argv[0]: npm/pnpm install bin names as
 * symlinks, so both `zcode-acp` and `zcode-acp-server` resolve to dist/cli.js
 * while Node keeps the invoked path in argv — basename tells us which name the
 * user (or editor config) actually typed.
 *
 * Only the launcher is imported statically: this file is the first hop of
 * every launch, and everything else loads once the handover (src/runtime.ts)
 * has decided where the launch runs.
 */

import { basename } from "node:path";
import process from "node:process";

import type { RelayMode } from "./relay/run.js";
import { COMPILE_SUBCOMMAND, compileThisBuild, handOver } from "./runtime.js";
import { isStandalone } from "./standalone.js";
import { AGENT_INFO } from "./utils.js";

/** What the dispatcher decided to run. `args` are the tokens after the subcommand. */
export type Invocation =
  | { kind: "doctor" }
  | { kind: "agents" }
  | { kind: "help" }
  | { kind: "tui"; explicit: boolean; check: boolean }
  | { kind: "server"; backend?: string }
  | { kind: "serve"; backend?: string }
  | { kind: "hub" }
  | { kind: "quota"; args: string[] }
  | { kind: "setup"; args: string[] }
  /** A malformed invocation: print the message, then the help. */
  | { kind: "error"; message: string }
  | { kind: "unknown"; sub: string };

export interface ParsedBackend {
  /** The tokens left once the `--backend` pair is removed. */
  args: string[];
  backend?: string;
  /** A `--backend` with no value. */
  error?: string;
}

/**
 * Take `--backend <kind>` (or `--backend=<kind>`) out of a subcommand's
 * tokens (ADR-0040). Pure; only the first occurrence is read.
 */
export function parseBackendArg(argv: readonly string[]): ParsedBackend {
  const args = [...argv];
  const index = args.findIndex((token) => token === "--backend" || token.startsWith("--backend="));
  if (index < 0) return { args };
  const [token] = args.splice(index, 1);
  const backend =
    token === "--backend" ? args.splice(index, 1)[0] : token.slice("--backend=".length);
  if (backend === undefined || backend.trim() === "") {
    return { args, error: "--backend needs a value: --backend <kind>" };
  }
  return { args, backend };
}

/**
 * Map (invoked name, argv) to a subcommand. Pure — exported for unit tests.
 *
 * `invokedAs` is basename(argv[1]); `zcode-acp-server` means we were spawned
 * by an editor config that expects the bridge to speak ACP on stdio with no
 * subcommand prefix. Bare `zcode-acp` opens the interactive Martty TUI;
 * `repl` stays accepted as the old spelling of `tui`.
 */
export function resolveInvocation(invokedAs: string, argv: readonly string[]): Invocation {
  if (invokedAs === "zcode-acp-server") return { kind: "server" };
  const sub = argv[0];
  if (sub === undefined) return { kind: "tui", explicit: false, check: false };
  if (sub === "repl" || sub === "tui") {
    // The TUI runs the ZCode engine only: Martty speaks for one engine, and
    // the interactive surface is the ZCode Bridge's (ADR-0020).
    if (parseBackendArg(argv.slice(1)).backend !== undefined) {
      return {
        kind: "error",
        message: "the TUI runs the ZCode engine only — --backend applies to server and serve",
      };
    }
    return { kind: "tui", explicit: true, check: argv.slice(1).includes("--check") };
  }
  if (sub === "-h" || sub === "--help" || sub === "help") {
    return { kind: "help" };
  }
  switch (sub) {
    case "doctor":
      return { kind: "doctor" };
    case "agents":
      return { kind: "agents" };
    case "server":
    case "serve": {
      const parsed = parseBackendArg(argv.slice(1));
      if (parsed.error) return { kind: "error", message: parsed.error };
      return parsed.backend === undefined ? { kind: sub } : { kind: sub, backend: parsed.backend };
    }
    case "hub":
      return { kind: "hub" };
    case "setup":
      return { kind: "setup", args: argv.slice(1) };
    case "quota":
      return { kind: "quota", args: argv.slice(1) };
    default:
      return { kind: "unknown", sub };
  }
}

const HELP_TEXT = `Usage: zcode-acp [command] [options]

The single entry point for every zcode-acp-server surface. Bare invocation
opens the interactive Martty TUI (agent chat in this terminal).

Commands:
  (none) | tui       Interactive agent chat (Martty TUI): stream output,
                      tool rows, model picker, session resume. /exit quits.
                      'tui --check' runs a headless wiring check and exits.
                      Deprecated: kept as is, no new features (ZCode engine
                      only).
  doctor            Show read-only model catalog pin diagnostics.
  agents            Show every engine with its readiness, and the editor
                    configuration that reaches each one (paste it yourself).
  setup --provider zai|bigmodel
                    Save an individual Coding Plan API key (hidden terminal input).
  quota [args...]   Plan usage cards (was the zcode-quota bin): -w watch,
                    -i <sec>, -d detail, provider glm|go.
  hub               Run the remote-access hub daemon (was zcode-acp-hub;
                    usually auto-spawned by bridges, rarely run by hand).
  serve             Headless bridge for remote session-create (ADR-0014):
                    no stdio editor, lives for remote WS clients until idle.
                    Normally spawned by the hub, not run by hand (needs
                    ZCODE_ACP_REMOTE=1 + ZCODE_ACP_REMOTE_TOKEN).
  server            The editor-facing ACP bridge over stdio (was
                    zcode-acp-server; editors normally launch it via the bin
                    alias without this subcommand).
  -h, --help        Show this help.
  --version         Show the package version.

Options for server | serve:
  --backend <kind>  Serve another ACP agent instead of ZCode (ADR-0040):
                    'antigravity' runs \`agy acp\`, 'dsh' runs \`dsh --profile
                    acp\`, 'pi' runs the in-house adapter over the pi coding
                    agent, 'custom:<id>' is one you declare under
                    backends.custom in ~/.config/zcode-acp/config.json. Speaks
                    ACP v1 and v2. Env spelling: ZCODE_ACP_BACKEND. Sign in to
                    the agent first — the bridge orchestrates no auth.

Examples:
  zcode-acp                                # chat interactively in this repo
  zcode-acp quota -w                       # live usage monitor
  zcode-acp agents                         # engine table + editor configs
  zcode-acp server                         # stdio bridge (for testing)
  zcode-acp serve --backend antigravity    # headless relay for agy acp`;

/**
 * Run a bridge subcommand on the engine it names (ADR-0040): the ZCode
 * engine's own entry, or a relay for any other kind. `flagged` is the
 * `--backend` value; without one `ZCODE_ACP_BACKEND` decides, else ZCode.
 */
async function runBridge(mode: RelayMode, flagged?: string): Promise<void> {
  const { isRelayKind, resolveBackendKind } = await import("./engines/registry.js");
  const backendKind = resolveBackendKind(flagged);
  if (isRelayKind(backendKind)) {
    const { runRelay } = await import("./relay/run.js");
    await runRelay(backendKind, mode);
    return;
  }
  const { main: runServer, runHeadless } = await import("./index.js");
  if (mode === "serve") await runHeadless();
  else await runServer();
}

async function main(): Promise<void> {
  // A compiled executable that started this file acted as Bun for that one
  // spawn (`BUN_BE_BUN=1`, src/runtime.ts diskCliLaunch). From here on the
  // variable would only reach children that are not this package's dist.
  delete process.env.BUN_BE_BUN;
  if (process.argv[2] === "--version") {
    process.stdout.write(`${AGENT_INFO.version}\n`);
    return;
  }
  // The detached build src/runtime.ts starts: build, report on stderr, done.
  // Handled before the handover — this process is neither handed over nor
  // does it start another build.
  if (process.argv[2] === COMPILE_SUBCOMMAND) {
    compileThisBuild();
    return;
  }
  const invocation = resolveInvocation(basename(process.argv[1] ?? ""), process.argv.slice(2));
  // Long-running surfaces hand over to the runtime that should hold them —
  // the compiled executable, else `bun --smol` (idle RSS ~47 MB vs ~81 MB on
  // Node); the instant paths (help/version/unknown) skip the re-exec hop
  // entirely — and so does `agents`: a one-shot print, and the interpreter it
  // prints as the editor's `command` must be the one the user started, not a
  // runtime picked on the way.
  if (
    invocation.kind !== "help" &&
    invocation.kind !== "error" &&
    invocation.kind !== "unknown" &&
    invocation.kind !== "setup" &&
    invocation.kind !== "doctor" &&
    invocation.kind !== "agents"
  ) {
    if (await handOver(process.argv[1] ?? "", process.argv.slice(2))) return;
  }
  switch (invocation.kind) {
    case "doctor": {
      const { catalogProbeDiagnostic } = await import("./config/deferred-probe-capability.js");
      process.stdout.write(catalogProbeDiagnostic() + "\n");
      return;
    }
    case "agents": {
      const { agentsCommandText } = await import("./engines/agents-command.js");
      process.stdout.write(await agentsCommandText());
      return;
    }
    case "help":
      process.stdout.write(HELP_TEXT + "\n");
      return;
    case "tui": {
      const { checkTuiRuntime, runTui } = await import("./tui.js");
      if (invocation.check) {
        process.exitCode = (await checkTuiRuntime()) ? 0 : 1;
        return;
      }
      if (process.stdin.isTTY && process.stdout.isTTY) {
        await runTui();
        return;
      }
      if (invocation.explicit) {
        process.stderr.write("zcode-acp: interactive TUI needs a TTY — run it from a terminal.\n");
        process.exit(2);
      }
      // Bare invocation without a TTY falls back to the stdio server: on
      // Windows npm shims spawn `node ...\dist\cli.js`, so argv[0] loses the
      // bin name and editors configured with either bin land here. Unix
      // pipes get the same fallback (JSON-RPC on stdin, exit on EOF).
      await runBridge("server");
      return;
    }
    case "server":
    case "serve":
      await runBridge(invocation.kind, invocation.backend);
      return;
    case "hub": {
      const { main: runHub } = await import("./bin/hub.js");
      await runHub();
      return;
    }
    case "setup": {
      const { runAccountSetup } = await import("./account-setup.js");
      await runAccountSetup(invocation.args);
      return;
    }
    case "quota": {
      const { main: runQuota } = await import("./bin/quota.js");
      await runQuota(invocation.args);
      return;
    }
    case "error":
    case "unknown": {
      const what =
        invocation.kind === "error" ? invocation.message : `unknown command '${invocation.sub}'`;
      process.stderr.write(`zcode-acp: ${what}\n\n`);
      process.stdout.write(HELP_TEXT + "\n");
      process.exit(1);
    }
  }
}

// Only auto-run when this file is the executed entry — directly
// (`node dist/cli.js`) or through either bin symlink (`zcode-acp`,
// `zcode-acp-server`), where argv[1] keeps the symlink path. Imports (the
// test suite) fall through to a no-op. A compiled executable has no file to
// go by — argv[1] is the bundle's virtual entry — and is always this CLI.
const invokedDirectly = (() => {
  const entry = process.argv[1] ?? "";
  const name = basename(entry);
  return (
    isStandalone() ||
    entry.endsWith("cli.js") ||
    entry.endsWith("cli.ts") ||
    name === "zcode-acp" ||
    name === "zcode-acp-server"
  );
})();

if (invokedDirectly) {
  main().catch((err) => {
    process.stderr.write(
      `zcode-acp: fatal: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
    );
    process.exit(1);
  });
}
