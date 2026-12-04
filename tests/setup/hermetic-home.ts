/**
 * Default hermetic HOME for every test file: a fresh temp dir per file.
 *
 * The lazy-alias store (~/.zcode/v2/acp-lazy-sessions.json) is shared with
 * LIVE bridge processes on the dev machine — a test run writing the real
 * store once raced a live bridge and wiped a user's placeholder records
 * (observed 2026-09: an idle editor thread then failed with the backend's
 * "Session ID 不存在" because its alias was gone).
 *
 * HOME is set by DIRECT assignment, not vi.stubEnv: vi.unstubAllEnvs() only
 * restores values recorded through stubEnv, so a test file calling it
 * mid-run cannot drop the suite back onto the real HOME. A per-test
 * vi.stubEnv("HOME", …) still overrides this default for that test.
 *
 * ZCODE_HOME is DELETED for the same reason as HOME is redirected: it
 * overrides the ZCode data root outright, so a developer with it exported
 * would point the suite back at a real store.
 *
 * The serve-origin markers are DELETED the same way: a vitest run started
 * from inside an incubated TUI inherits them, and the session-close handler
 * reading them would treat the test worker as that TUI's bridge — signalling
 * the REAL window's process tree (observed live 2026-09-08: the run killed
 * its own host window). Tests that need them re-stub explicitly.
 *
 * The rest of the serve-bridge birth env is DELETED for the same reason
 * (observed 2026-10-21, three session/new tests failing only inside a
 * hub-incubated serve session): ZCODE_ACP_REMOTE_PIN_CWD flips the handlers
 * into serve mode (session/new pins the cwd to process.cwd() instead of the
 * client's), ZCODE_ACP_RESUME_SESSION arms the boot-resume (a "lazy create
 * spawns nothing" test then waits on a backend that never comes), and
 * ZCODE_ACP_REMOTE + the hub coordinates/token would register the test worker
 * with the developer's LIVE hub. ZCODE_ACP_SANDBOX_ACTIVE is the sandboxed-
 * spawn birth mark the hub keys its launchd re-exec on.
 *
 * XDG_CONFIG_HOME is DELETED for the same reason as HOME is redirected: the
 * user config loader (~/.config/zcode-acp/config.json) prefers it, so a
 * developer with it exported (Linux desktops, dotfile shells) would point the
 * suite's file-config reads at their real config — e.g. a real
 * `sandbox.enabled: true` would flip "sandbox stays off by default" tests.
 * ZCODE_ACP_SANDBOX is DELETED for the same reason: a vitest run started
 * from inside a sandboxed bridge session inherits the arm env, and the
 * global-config settle/arming would run against the hermetic HOME.
 *
 * ZCODE_DYNAMIC_WORKFLOW_MODE is DELETED for the same reason: it is the
 * workflow-gate local override, and a developer exporting it (the headless
 * power-user switch) would flip every workflow-gate test to the override
 * verdict instead of the pinned remote one.
 *
 * ZCODE_MODEL / ANTHROPIC_API_KEY are DELETED for the same reason: a vitest
 * run started from inside a bridge session (ZCODE_PROVIDER/ZCODE_MODEL pin,
 * key export) inherits them, and `mergeEnvWithCreds` deliberately lets the
 * explicit env override the config — assertions on the merged child env then
 * see the developer's pin instead of the fixture value (observed: the PR #215
 * regression tests failing only inside bridge-run sessions).
 *
 * The martty boot handshake vars are DELETED for the same reason (observed
 * 2026-11-05, four Desktop Presence tests failing only inside a boot-resumed
 * TUI window): the terminal script exports DSH_TUI_AUTOPROMPT (the trigger
 * martty auto-submits) and the boot-create/resume session vars into the
 * window's shell, so a vitest run started there inherits them — and
 * envWithLoginShell's union carries them straight into every hub-incubation
 * env the tests assert on (a headless spawn must carry NONE of the
 * handshake).
 *
 * ZCODE_ACP_BACKEND is DELETED for the same reason (ADR-0040): a developer
 * who exported it would flip every "which engine does this entry serve" test
 * onto a relay instead of the default ZCode engine.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll } from "vitest";

const home = mkdtempSync(path.join(tmpdir(), "zacp-test-home-"));
process.env.HOME = home;
delete process.env.ZCODE_HOME;
delete process.env.XDG_CONFIG_HOME;
delete process.env.ZCODE_ACP_SANDBOX;
delete process.env.ZCODE_DYNAMIC_WORKFLOW_MODE;
delete process.env.ZCODE_MODEL;
delete process.env.ANTHROPIC_API_KEY;
delete process.env.ZCODE_ACP_REMOTE_ORIGIN;
delete process.env.ZCODE_ACP_TUI_CLI_PID;
delete process.env.ZCODE_ACP_REMOTE_PIN_CWD;
delete process.env.ZCODE_ACP_RESUME_SESSION;
delete process.env.ZCODE_ACP_REMOTE;
delete process.env.ZCODE_ACP_REMOTE_TOKEN;
delete process.env.ZCODE_ACP_HUB_HOST;
delete process.env.ZCODE_ACP_HUB_PORT;
delete process.env.ZCODE_ACP_SANDBOX_ACTIVE;
delete process.env.ZCODE_ACP_BOOT_CREATE_SESSION;
delete process.env.DSH_TUI_AUTOPROMPT;
delete process.env.ZCODE_ACP_BACKEND;

afterAll(() => {
  // The dir is only used synchronously by store/config reads; by afterAll the
  // file's tests are done. Crashed workers leak a dir — the OS tmp cleaner
  // handles those.
  rmSync(home, { recursive: true, force: true });
});
