/**
 * Tests for the Unified CLI dispatcher (src/cli.ts).
 *
 * The module guards its top-level `main()` behind an `invokedDirectly` check
 * (entry path matches cli.js/cli.ts or a bin symlink name), so importing it
 * here does NOT start a subcommand. resolveInvocation is pure and exported
 * for exactly this purpose.
 */

import { describe, expect, it } from "vitest";

import { parseBackendArg, resolveInvocation } from "../src/cli.js";
import { serveIdleDecision } from "../src/index.js";

describe("resolveInvocation", () => {
  it("routes the legacy zcode-acp-server bin alias straight to server", () => {
    // Editors spawn `zcode-acp-server` with no subcommand; the symlink lands
    // here with argv[1] keeping the alias name.
    expect(resolveInvocation("zcode-acp-server", [])).toEqual({ kind: "server" });
    // Even if extra args sneak in, the alias is not a subcommand parser.
    expect(resolveInvocation("zcode-acp-server", ["--anything"])).toEqual({ kind: "server" });
  });

  it("maps each subcommand, passing through trailing args", () => {
    expect(resolveInvocation("cli.js", ["setup", "--provider", "zai"])).toEqual({
      kind: "setup",
      args: ["--provider", "zai"],
    });
    expect(resolveInvocation("cli.js", ["server"])).toEqual({ kind: "server" });
    expect(resolveInvocation("cli.js", ["serve"])).toEqual({ kind: "serve" });
    expect(resolveInvocation("cli.js", ["agents"])).toEqual({ kind: "agents" });
    expect(resolveInvocation("cli.js", ["hub"])).toEqual({ kind: "hub" });
    expect(resolveInvocation("cli.js", ["quota"])).toEqual({ kind: "quota", args: [] });
    expect(resolveInvocation("cli.js", ["quota", "-w", "glm"])).toEqual({
      kind: "quota",
      args: ["-w", "glm"],
    });
  });

  it("treats bare invocation as the interactive TUI and help flags as help", () => {
    // Bare is NOT explicit: without a TTY it falls back to the stdio server
    // (Windows npm shims land there with the bin name lost from argv).
    expect(resolveInvocation("cli.js", [])).toEqual({ kind: "tui", explicit: false, check: false });
    expect(resolveInvocation("cli.js", ["tui"])).toEqual({
      kind: "tui",
      explicit: true,
      check: false,
    });
    // `repl` stays accepted as the old spelling of `tui`.
    expect(resolveInvocation("cli.js", ["repl"])).toEqual({
      kind: "tui",
      explicit: true,
      check: false,
    });
    expect(resolveInvocation("cli.js", ["tui", "--check"])).toEqual({
      kind: "tui",
      explicit: true,
      check: true,
    });
    expect(resolveInvocation("cli.js", ["-h"])).toEqual({ kind: "help" });
    expect(resolveInvocation("cli.js", ["--help"])).toEqual({ kind: "help" });
    expect(resolveInvocation("cli.js", ["help"])).toEqual({ kind: "help" });
  });

  it("reports unknown subcommands with the offending token", () => {
    // A bare prompt string is not a subcommand — it does not start a turn.
    expect(resolveInvocation("cli.js", ["hello world"])).toEqual({
      kind: "unknown",
      sub: "hello world",
    });
  });
});

describe("--backend (ADR-0040)", () => {
  it("names the engine of server and serve, in either spelling", () => {
    expect(resolveInvocation("cli.js", ["serve", "--backend", "antigravity"])).toEqual({
      kind: "serve",
      backend: "antigravity",
    });
    expect(resolveInvocation("cli.js", ["server", "--backend=custom:claude"])).toEqual({
      kind: "server",
      backend: "custom:claude",
    });
    // The bin alias takes no flags: for it the env spelling is the only one.
    expect(resolveInvocation("zcode-acp-server", ["--backend", "antigravity"])).toEqual({
      kind: "server",
    });
  });

  it("reads the first occurrence anywhere in the subcommand's tokens", () => {
    expect(parseBackendArg(["--verbose", "--backend", "antigravity", "--flag"])).toEqual({
      args: ["--verbose", "--flag"],
      backend: "antigravity",
    });
    expect(parseBackendArg(["a", "--backend=x", "--backend=y"])).toEqual({
      args: ["a", "--backend=y"],
      backend: "x",
    });
    expect(parseBackendArg(["serve"])).toEqual({ args: ["serve"] });
  });

  it("a --backend with no value is a usage error, not a silently ignored flag", () => {
    const message = "--backend needs a value: --backend <kind>";
    expect(resolveInvocation("cli.js", ["serve", "--backend"])).toEqual({ kind: "error", message });
    expect(resolveInvocation("cli.js", ["server", "--backend="])).toEqual({
      kind: "error",
      message,
    });
    expect(resolveInvocation("cli.js", ["server", "--backend", "  "])).toEqual({
      kind: "error",
      message,
    });
  });

  it("the TUI runs the ZCode engine only", () => {
    // Martty speaks ACP v1; a relay bridge's face is V2-only.
    expect(resolveInvocation("cli.js", ["tui", "--backend", "antigravity"])).toMatchObject({
      kind: "error",
      message: expect.stringContaining("TUI runs the ZCode engine only"),
    });
    expect(resolveInvocation("cli.js", ["tui", "--check"])).toEqual({
      kind: "tui",
      explicit: true,
      check: true,
    });
  });
});

describe("serveIdleDecision", () => {
  const IDLE = 10 * 60_000;

  it("never exits while a client is attached or a turn is running", () => {
    const now = 1_000_000;
    expect(serveIdleDecision(1, 0, 0, now, IDLE)).toBe(false);
    expect(serveIdleDecision(0, 1, 0, now, IDLE)).toBe(false);
    expect(serveIdleDecision(0, 0, 0, now, IDLE, true)).toBe(false);
    expect(serveIdleDecision(2, 3, now - 2 * IDLE, now, IDLE)).toBe(false);
  });

  it("exits only after the full idle window with nothing attached", () => {
    const lastBusy = 1_000_000;
    expect(serveIdleDecision(0, 0, lastBusy, lastBusy + IDLE - 1, IDLE)).toBe(false);
    expect(serveIdleDecision(0, 0, lastBusy, lastBusy + IDLE, IDLE)).toBe(true);
  });
});
