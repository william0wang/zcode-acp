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
 *
 * ZCODE_DATA_BASE_DIR is DELETED for the same reason as ZCODE_HOME (observed
 * 2026-12-08): zcodeHomeDir now resolves it as the backend does — the PARENT
 * of `.zcode` — so a developer with it exported would point every data-root
 * read at that tree instead of the hermetic HOME.
 *
 * ZCODE_CREDENTIALS_FILE / ZCODE_CREDENTIAL_SECRET / ZCODE_CREDENTIAL_SECRET_FILE
 * are DELETED for the same reason: each redirects or re-keys the credential
 * store's decryption (an assigned store file, an explicit v2:env secret), so an
 * exported one would make the suite decrypt fixture stores with the
 * developer's real secret, or read a real store. Tests that need the explicit
 * secret pass it in the `env` argument of the reader.
 *
 * NEVER write a credential store outside this HOME. The real one holds the
 * desktop's sign-in: on 2026-12-07 the real ~/.zcode/v2/credentials.json was
 * found overwritten with a test fixture value (`fromEnv`), and with it every
 * login was gone — the reset cards answered `coding_plan_zcode_jwt_required`
 * and only a fresh sign-in restored them. No test plants data in a store
 * under a `homedir()` path again: the block of tests/credential-cipher.test.ts
 * that wrote fixture stores was removed for that reason.
 *
 * This file FAILS CLOSED when the host did not follow the redirect. Assigning
 * process.env.HOME moves `os.homedir()` on Node (read at call time) but not on
 * Bun, which resolves HOME once at launch: under `bun --bun x vitest` the
 * suite ran with the REAL home behind every `homedir()` path — the user
 * config, the push credentials, the credential store — while process.env.HOME
 * looked hermetic, and that run rewrote the real store a second time
 * (2026-12-08). Such a run now stops here, before a single test; on that host
 * start the process with HOME already pointing at a fresh temp dir.
 */
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

import { afterAll } from "vitest";

const home = mkdtempSync(path.join(tmpdir(), "zacp-test-home-"));
process.env.HOME = home;
// Windows resolves os.homedir() from USERPROFILE, not HOME.
if (process.platform === "win32") process.env.USERPROFILE = home;
delete process.env.ZCODE_HOME;
delete process.env.ZCODE_DATA_BASE_DIR;
// A developer's ZCODE_BIN must not point the bundle gates at a tree outside
// the hermetic home (or make host-dependent cases flaky).
delete process.env.ZCODE_BIN;
delete process.env.ZCODE_CREDENTIALS_FILE;
delete process.env.ZCODE_CREDENTIAL_SECRET;
delete process.env.ZCODE_CREDENTIAL_SECRET_FILE;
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

/**
 * The redirect above must be the one the HOST's own lookup answers: every
 * `homedir()` the suite resolves (the bridge's config, credential and store
 * paths) has to land inside the temp dir, or no test of this file runs.
 * Symlinks are resolved on both sides (macOS: /var → /private/var, /tmp →
 * /private/tmp) so a spelling difference cannot pass or fail the check.
 */
function assertHomeIsHermetic(): void {
  // Path comparison is case-insensitive on Windows only.
  const fold = (p: string): string => (process.platform === "win32" ? p.toLowerCase() : p);
  let hostHome: string | null;
  try {
    hostHome = realpathSync(homedir());
  } catch {
    hostHome = null;
  }
  if (hostHome !== null && fold(hostHome).startsWith(fold(realpathSync(tmpdir())) + path.sep)) {
    return;
  }
  throw new Error(
    `tests/setup/hermetic-home.ts: refusing to run — os.homedir() answers ${
      hostHome ?? "nothing readable"
    }, which is not inside the temp dir. This host did not follow the reassigned HOME ` +
      "(Bun resolves HOME at launch, Node at call time), so every homedir()-derived path " +
      "would read and write the REAL home. Start the process with HOME pointing at a fresh " +
      'temp dir: HOME="$(mktemp -d)" bun --bun x vitest run …',
  );
}

assertHomeIsHermetic();
