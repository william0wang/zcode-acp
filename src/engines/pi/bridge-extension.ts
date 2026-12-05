/**
 * The pi extension the adapter loads into every pi child (`-e <this file>`).
 *
 * Zero dependencies on purpose: pi loads it with jiti inside its own process,
 * where nothing from this repo is importable. It compiles to a standalone
 * `dist/engines/pi/bridge-extension.js`.
 *
 * Two jobs:
 * 1. Register the MCP servers the ACP client declared at `session/new`. They
 *    reach the child through `ZCODE_ACP_PI_MCPS` (JSON) because pi has no RPC
 *    command to register a server after startup; servers registered while the
 *    extension loads connect when the session starts.
 * 2. Gate the mutating tools (`bash` / `powershell` / `edit` / `write`) behind
 *    `ctx.ui.confirm`, which in RPC mode becomes an `extension_ui_request`
 *    the adapter turns into an ACP `session/request_permission`.
 */

/** The slice of pi's ExtensionAPI the extension touches (kept structural so the file stays standalone). */
interface PiApi {
  registerMcpServer(name: string, config: Record<string, unknown>): void;
  on(event: string, handler: (event: unknown, ctx: PiEventContext) => unknown): void;
}

interface PiEventContext {
  ui: {
    confirm(title: string, message: string, opts?: Record<string, unknown>): Promise<boolean>;
  };
  /** The run's abort signal; `session/cancel` fires it. */
  signal?: AbortSignal;
}

/**
 * The tools the gate asks about; read/grep/find/ls and everything else pass.
 * `powershell` is the Windows counterpart of `bash`.
 */
const GATED_TOOLS = new Set(["bash", "powershell", "edit", "write"]);

/** Server names pi accepts: letters, digits, `_`, `-` (docs/mcp.md). */
const MCP_NAME_ALLOWED = /[^A-Za-z0-9_-]/g;

/** One MCP server entry as the adapter encodes it into ZCODE_ACP_PI_MCPS. */
interface McpEntry {
  name?: unknown;
  command?: unknown;
  args?: unknown;
  env?: unknown;
  cwd?: unknown;
  url?: unknown;
  headers?: unknown;
}

export default function zcodeAcpBridgeExtension(pi: PiApi): void {
  registerMcpServersFromEnv(pi);

  pi.on("tool_call", async (event, ctx) => {
    const call = (event ?? {}) as {
      toolName?: unknown;
      toolCallId?: unknown;
      input?: Record<string, unknown>;
    };
    if (typeof call.toolName !== "string" || !GATED_TOOLS.has(call.toolName)) return undefined;
    const input = call.input ?? {};
    // bash shows the command, the file tools the path — the one line the user judges.
    const detail =
      typeof input["command"] === "string"
        ? input["command"]
        : typeof input["path"] === "string"
          ? input["path"]
          : JSON.stringify(input);
    const ok = await ctx.ui.confirm(
      `Allow ${call.toolName}?`,
      `${detail}\n\ntool call: ${String(call.toolCallId ?? "")}`,
      {
        blockedKind: "permission",
        // An aborted run must not leave pi waiting on the dialog: a dialog
        // whose signal fires resolves on its own (pi 1.8.0 rpc-mode.js).
        signal: ctx.signal,
      },
    );
    if (!ok) return { block: true, reason: "Denied by the user" };
    return undefined;
  });
}

/**
 * Read the adapter's MCP list from the environment and register every valid
 * entry. One bad entry is reported to stderr (the RPC diagnostics channel)
 * and skipped — the rest still register.
 */
function registerMcpServersFromEnv(pi: PiApi): void {
  const raw = process.env["ZCODE_ACP_PI_MCPS"];
  if (!raw) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    report(`ZCODE_ACP_PI_MCPS is not valid JSON, no MCP servers registered (${String(e)})`);
    return;
  }
  if (!Array.isArray(parsed)) {
    report("ZCODE_ACP_PI_MCPS is not a JSON array, no MCP servers registered");
    return;
  }
  const used = new Set<string>();
  for (const entry of parsed as McpEntry[]) {
    try {
      const { name, config } = toPiMcpConfig(entry, used);
      if (config) pi.registerMcpServer(name, config);
      else report(`MCP server ${JSON.stringify(name)} skipped: entry has neither command nor url`);
    } catch (e) {
      report(
        `MCP server ${JSON.stringify((entry as McpEntry)?.name ?? "?")} skipped: ${String(e)}`,
      );
    }
  }
}

/**
 * Convert one entry to pi's `registerMcpServer` shape. Returns config null
 * for an entry that names nothing usable. Names are sanitized into pi's
 * alphabet and de-duplicated, since a rejected name would lose the server.
 */
function toPiMcpConfig(
  entry: McpEntry,
  used: Set<string>,
): { name: string; config: Record<string, unknown> | null } {
  let name = typeof entry.name === "string" ? entry.name.replace(MCP_NAME_ALLOWED, "_") : "";
  if (!name) name = "mcp";
  while (used.has(name)) name = `${name}-2`;
  used.add(name);

  if (typeof entry.command === "string" && entry.command) {
    const config: Record<string, unknown> = { command: entry.command };
    if (isStringArray(entry.args)) config["args"] = entry.args;
    if (isStringRecord(entry.env)) config["env"] = entry.env;
    if (typeof entry.cwd === "string" && entry.cwd) config["cwd"] = entry.cwd;
    return { name, config };
  }
  if (typeof entry.url === "string" && entry.url) {
    const config: Record<string, unknown> = { url: entry.url };
    if (isStringRecord(entry.headers)) config["headers"] = entry.headers;
    return { name, config };
  }
  return { name, config: null };
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}

function isStringRecord(value: unknown): value is Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.values(value as Record<string, unknown>).every((v) => typeof v === "string");
}

/** Diagnostics go to stderr: in RPC mode pi's stdout is protocol-only. */
function report(message: string): void {
  try {
    process.stderr.write(`[zcode-acp-pi-extension] ${message}\n`);
  } catch {
    // A broken stderr must never take the agent down.
  }
}
