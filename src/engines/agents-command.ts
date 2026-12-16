/**
 * `zcode-acp agents` — what an editor needs to reach every engine (ADR-0040).
 *
 * Prints the engine table with each engine's probe verdict, the Universal
 * Entry (one configuration; a thread picks its engine with `/engine:<short>`
 * before its first message) and a paste-ready launch entry per engine. It
 * never writes an editor's configuration: the user pastes what is printed.
 */

import { fileURLToPath } from "node:url";

import { ownInterpreterLaunch } from "../runtime.js";
import { packageFile } from "../standalone.js";
import { AGENT_INFO } from "../utils.js";
import { probeEngine, type EngineProbe, type ProbeOptions } from "./probe.js";
import { loadEngineRegistry, type EngineProfile, ZCODE_KIND } from "./registry.js";

/** How an editor launches one bridge: its agent-server configuration entry. */
export interface EditorAgentEntry {
  name: string;
  command: string;
  args: string[];
}

export interface AgentsReport {
  version: string;
  /** Every engine in registry order: its probe verdict and its Engine Entry. */
  engines: Array<{ profile: EngineProfile; probe: EngineProbe; entry: EditorAgentEntry }>;
  /** The Universal Entry: `zcode-acp server`, every engine through `/engine:<short>`. */
  universal: EditorAgentEntry;
  /** Config entries the registry refused, with the reason. */
  rejected: ReadonlyArray<{ id: string; reason: string }>;
}

/** This build's `dist/cli.js`, by absolute path: an editor's GUI PATH carries no `zcode-acp`. */
export function distCliEntry(): string {
  return packageFile("dist/cli.js", fileURLToPath(new URL("../cli.js", import.meta.url)));
}

/**
 * The configuration entry that runs a bridge under THIS process's interpreter
 * — an editor's GUI PATH carries no `node` either. The subcommand runs on the
 * runtime it was started with (no handover), so `command` is honest. The
 * ZCode engine is the default: its entry carries no `--backend`.
 *
 * A compiled executable has no interpreter of its own: the entry then names
 * one that is really installed (the executable's own place in the cache is
 * swept by the next build, and must not be pasted into a config), and only
 * with no interpreter left does it name itself.
 */
export function launchEntry(cliEntry: string, profile?: EngineProfile): EditorAgentEntry {
  const other = profile && profile.kind !== ZCODE_KIND;
  const serverArgs = ["server", ...(other ? ["--backend", profile.kind] : [])];
  const launch = ownInterpreterLaunch(cliEntry, ...serverArgs) ?? {
    command: process.execPath,
    args: serverArgs,
  };
  return {
    name: profile ? `${AGENT_INFO.name} (${profile.label})` : AGENT_INFO.name,
    command: launch.command,
    args: launch.args,
  };
}

export interface AgentsReportOptions {
  cliEntry?: string;
  /** Probe seam (tests pass a fake launcher). */
  probe?: ProbeOptions;
}

export async function buildAgentsReport(options: AgentsReportOptions = {}): Promise<AgentsReport> {
  const registry = loadEngineRegistry();
  const cliEntry = options.cliEntry ?? distCliEntry();
  // One handshake per engine, all at once: a cold agent takes seconds.
  const engines = await Promise.all(
    registry.kinds().map(async (kind) => {
      const profile = registry.get(kind)!;
      const probe = await probeEngine(profile, options.probe);
      return { profile, probe, entry: launchEntry(cliEntry, profile) };
    }),
  );
  return {
    version: AGENT_INFO.version,
    engines,
    universal: launchEntry(cliEntry),
    rejected: registry.rejected,
  };
}

/** An engine whose launch entry is worth pasting: installed, signed in or short of credentials only. */
const PASTABLE: ReadonlyArray<EngineProbe["probe"]["status"]> = ["ready", "warning"];

function statusLine(probe: EngineProbe): string {
  const { status, message, version } = probe.probe;
  if (status === "ready") return version ? `ready (${version})` : "ready";
  return message ? `${status} — ${message}` : status;
}

/** Aligned columns, two spaces apart; the last one is not padded. */
function table(rows: string[][]): string {
  const widths: number[] = [];
  for (const row of rows) {
    row.forEach((cell, column) => {
      widths[column] = Math.max(widths[column] ?? 0, cell.length);
    });
  }
  return rows
    .map((row) =>
      row
        .map((cell, column) =>
          column === row.length - 1 ? cell : cell.padEnd(widths[column]! + 2),
        )
        .join(""),
    )
    .join("\n");
}

const json = (entry: EditorAgentEntry): string => JSON.stringify(entry);

export function formatAgentsReport(report: AgentsReport): string {
  const out: string[] = [
    `${AGENT_INFO.name} ${report.version} — engines`,
    "",
    table([
      ["ENGINE", "SHORT", "SOURCE", "STATUS"],
      ...report.engines.map((e) => [
        e.profile.label,
        e.profile.shortName,
        e.profile.builtin ? "built-in" : "config",
        statusLine(e.probe),
      ]),
    ]),
    "",
  ];
  if (report.rejected.length > 0) {
    out.push(
      "Refused config entries (fix them under backends.custom):",
      ...report.rejected.map((r) => `  ${r.id}: ${r.reason}`),
      "",
    );
  }

  const switches = report.engines
    .filter((e) => e.profile.kind !== ZCODE_KIND)
    .map((e) => `/engine:${e.profile.shortName}`);
  out.push(
    "Universal Entry — one configuration, every engine",
    "  A thread runs on ZCode by default. Before its first message, type",
    `  ${switches.slice(0, 3).join(", ")}${switches.length > 3 ? ", …" : ""} to run it on another`,
    "  engine, or /engine:zcode to move it back. ACP v1 editors only.",
    `  ${json(report.universal)}`,
    "",
    "Engine Entry — one configuration per engine",
    ...report.engines
      .filter((e) => e.profile.kind !== ZCODE_KIND)
      .map((e) => `  ${e.profile.label}: ${json(e.entry)}`),
    "",
    'Zed — "agent_servers" in ~/.config/zed/settings.json (ready engines only)',
    "  [",
    ...report.engines
      .filter((e) => PASTABLE.includes(e.probe.probe.status))
      .map((e) => `    ${json(e.entry)}`),
    "  ]",
  );
  const notReady = report.engines.filter((e) => !PASTABLE.includes(e.probe.probe.status));
  if (notReady.length > 0) {
    out.push(
      "  Not included (not ready):",
      ...notReady.map((e) => `    ${e.profile.label} — ${statusLine(e.probe)}`),
    );
  }
  out.push("");
  return out.join("\n");
}

/** The text `zcode-acp agents` prints. */
export async function agentsCommandText(options: AgentsReportOptions = {}): Promise<string> {
  return formatAgentsReport(await buildAgentsReport(options));
}
