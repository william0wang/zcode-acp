/**
 * The OS-keyring key inside a compiled executable (src/backend/credential-store.ts).
 *
 * An executable must not read the vault itself (keyring-read.ts says why): it
 * runs the helper under a real interpreter and takes the password from the
 * pipe. That child is answered here without a process, and the one spawn the
 * reader has is disabled — nothing in this file reaches a vault or writes a
 * credential store.
 */

import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const helper = vi.hoisted(() => vi.fn());

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    spawnSync: () => {
      throw new Error("the OS-keyring helper must not spawn a process in this test");
    },
  };
});

vi.mock("../src/runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime.js")>()),
  plainRuntime: () => ({ command: "/real/node", preArgs: [] }),
}));

import {
  credentialCipherOp,
  decryptV2Os,
  encryptV2Os,
  keyFromPassword,
  setKeyringHelperForTests,
} from "../src/backend/credential-store.js";
import { KEYRING_SERVICE } from "../src/backend/keyring.js";
import { setStandaloneForTests } from "../src/standalone.js";
import { zcodeCredentialsPath } from "../src/utils.js";

const KEY = randomBytes(32);
const PASSWORD = KEY.toString("base64url");
const HELPER = path.join("/pkgs/zcode-acp-server", "dist", "backend", "keyring-read.js");

/** What the helper child answers: its exit status (null: killed) and its stdout. */
const answers = (status: number | null, stdout = ""): void => {
  helper.mockImplementation(() => ({ status, stdout }));
};

beforeEach(() => {
  answers(0, `${PASSWORD}\n`);
  helper.mockClear();
  setKeyringHelperForTests(helper);
  setStandaloneForTests({
    sourceRoot: "/pkgs/zcode-acp-server",
    fingerprint: "0".repeat(64),
    version: "0.0.0",
    launcher: { command: "/real/node", preArgs: [] },
  });
});

afterEach(() => {
  setStandaloneForTests(null);
  setKeyringHelperForTests(null);
  vi.restoreAllMocks();
});

describe("keyFromPassword", () => {
  it("is the 32 bytes of the vault password", () => {
    expect(keyFromPassword(PASSWORD)).toEqual(KEY);
  });

  it.each([null, "", `${PASSWORD.slice(0, 42)}`, `${PASSWORD}x`, `${PASSWORD.slice(0, 42)}+/`])(
    "answers nothing for %j",
    (password) => {
      expect(keyFromPassword(password)).toBeNull();
    },
  );
});

describe("inside a compiled executable", () => {
  it("reads the key through the helper, under a real interpreter, on every ask — as the ordinary path asks the vault", () => {
    const sealed = credentialCipherOp("encrypt", "plain-secret");
    expect(sealed).toMatch(/^enc:v2:os:/u);
    expect(credentialCipherOp("decrypt", sealed as string)).toBe("plain-secret");

    // the secret never rides an argv: the child is named by service and account
    const account = createHash("sha256").update(path.resolve(zcodeCredentialsPath())).digest("hex");
    expect(helper).toHaveBeenCalledTimes(2);
    for (const [launch] of helper.mock.calls) {
      expect(launch).toEqual({
        command: "/real/node",
        args: [HELPER, KEYRING_SERVICE, account],
        timeoutMs: 10_000,
      });
    }
  });

  it("follows the vault once the key is replaced — it never encrypts under a stale one", () => {
    const old = randomBytes(32);
    const current = randomBytes(32);
    answers(0, `${old.toString("base64url")}\n`);
    const sealedOld = credentialCipherOp("encrypt", "under-the-old-key");
    expect(sealedOld).toMatch(/^enc:v2:os:/u);

    // the desktop reset the store, and a new sign-in built a new system key
    answers(0, `${current.toString("base64url")}\n`);
    // what the desktop then wrote opens
    expect(credentialCipherOp("decrypt", encryptV2Os("written-by-the-desktop", current))).toBe(
      "written-by-the-desktop",
    );
    // a value under the old key is not passed off as readable...
    expect(credentialCipherOp("decrypt", sealedOld as string)).toBeNull();
    // ...and an encrypt lands under the key of the day
    const sealed = credentialCipherOp("encrypt", "fresh");
    expect(decryptV2Os(sealed as string, current)).toBe("fresh");
    expect(() => decryptV2Os(sealed as string, old)).toThrow("credential_decrypt_key_mismatch");
  });

  it("answers nothing — and asks again — when the helper fails or finds no key, saying it once", () => {
    const said: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      said.push(String(chunk));
      return true;
    });
    answers(1);
    expect(credentialCipherOp("encrypt", "plain-secret")).toBeNull();
    answers(null); // killed
    expect(credentialCipherOp("encrypt", "plain-secret")).toBeNull();
    answers(0); // the vault holds no key yet
    expect(credentialCipherOp("encrypt", "plain-secret")).toBeNull();
    expect(helper).toHaveBeenCalledTimes(3);
    // each state is reported once, however often the store is read
    expect(said.filter((line) => line.includes("OS-keyring read failed"))).toHaveLength(1);
  });

  it("answers nothing for a password that is not the store's key", () => {
    answers(0, "not-a-key\n");
    expect(credentialCipherOp("encrypt", "plain-secret")).toBeNull();
  });
});
