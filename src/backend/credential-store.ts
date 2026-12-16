/**
 * The ZCode encrypted credential store (`~/.zcode/v2/credentials.json`).
 *
 * The desktop app keeps current-account secrets there — OAuth tokens and the
 * per-plan coding-plan API keys (`account-provider:coding-plan:account:<plan>:
 * account:<uid>:api-key`) — AES-256-GCM encrypted, keyed by
 * `ZCODE_CREDENTIAL_SECRET` or a machine-bound fallback string (sha256 of the
 * secret as the key; wire form `enc:v1:<iv>.<authTag>.<ciphertext>`, base64url;
 * plaintext entries pass through unchanged).
 *
 * The cipher primitives are shared with the settings reset-card flow
 * (settings/coding-plan.ts). This module adds the SYNC reader the account
 * snapshot needs — `answerProviderRuntimeHeaders` runs on the frame-arrival
 * path and cannot await — with an mtime+size cache so per-request callers
 * never re-decrypt an unchanged store.
 */

import { spawnSync } from "node:child_process";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { homedir, platform, userInfo } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { plainRuntime } from "../runtime.js";
import { isStandalone, packageFile } from "../standalone.js";
import { log, warn, zcodeCredentialsPath } from "../utils.js";
import { KEYRING_SERVICE, openKeyringEntry, type KeyringEntry } from "./keyring.js";

const ENCRYPTED_PREFIX = "enc:v1:";
const V2_OS_PREFIX = "enc:v2:os:";
const V2_ENV_PREFIX = "enc:v2:env:";
const CIPHER_ALGORITHM = "aes-256-gcm";

/** Machine-bound fallback secret, mirroring ZCode's credential cipher. */
export function resolveCredentialSecret(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.ZCODE_CREDENTIAL_SECRET?.trim();
  if (configured) return configured;
  let username = "unknown";
  try {
    username = userInfo().username;
  } catch {
    /* sandboxed runtimes may not resolve it */
  }
  return `zcode-credential-fallback:${platform()}:${homedir()}:${username}`;
}

/**
 * Decrypt one `enc:v1:` credential value.
 *
 * The wire form is `enc:v1:<iv>.<authTag>.<ciphertext>`, all base64url. A value
 * without the prefix is returned as-is (plaintext entries exist in the wild).
 */
export function decryptCredential(value: string, secret: string): string {
  if (!value.startsWith(ENCRYPTED_PREFIX)) return value;
  const payload = value.slice(ENCRYPTED_PREFIX.length);
  const parts = payload.split(".");
  if (parts.length !== 3) throw new Error("credential_decrypt_malformed");
  const [ivRaw, tagRaw, cipherRaw] = parts as [string, string, string];
  const iv = Buffer.from(ivRaw, "base64url");
  const authTag = Buffer.from(tagRaw, "base64url");
  const cipherText = Buffer.from(cipherRaw, "base64url");
  const key = createHash("sha256").update(secret).digest();
  try {
    const decipher = createDecipheriv(CIPHER_ALGORITHM, key, iv);
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(cipherText), decipher.final()]).toString("utf8");
  } catch {
    throw new Error("credentials_unavailable");
  }
}

/**
 * The OS-keyring key for `enc:v2:os:` values, mirroring the CLI's own
 * resolution (bundle-verified 2026-11-11): the key is a random 32-byte
 * base64url secret stored in the platform credential vault under service
 * "ZCode Credential Encryption" and account = hex(sha256(resolved
 * credentials.json path)). Uses @napi-rs/keyring — the same native package
 * the CLI imports — so the bridge reads exactly what the desktop wrote.
 * Returns null when the keyring is unavailable or holds no key (callers fall
 * back to the legacy cipher path).
 */
const keyringEntryCache = new Map<string, KeyringEntry | null>();
function v2OsKeyForCredentialsFile(file: string): Buffer | null {
  const account = createHash("sha256").update(path.resolve(file)).digest("hex");
  if (isStandalone()) return keyFromHelper(account);
  let entry = keyringEntryCache.get(account);
  if (entry === undefined) {
    entry = openKeyringEntry(KEYRING_SERVICE, account);
    keyringEntryCache.set(account, entry);
  }
  if (!entry) return null;
  try {
    return keyFromPassword(entry.getPassword());
  } catch {
    return null; // no key stored yet (pre-migration store)
  }
}

/** The vault password as the AES-256-GCM key, or null when it is not the 32-byte base64url secret the store uses. */
export function keyFromPassword(password: string | null): Buffer | null {
  if (!password || !/^[A-Za-z0-9_-]{43}$/.test(password)) return null;
  const key = Buffer.from(password, "base64url");
  return key.length === 32 ? key : null;
}

const KEYRING_HELPER_TIMEOUT_MS = 10_000;

/** What one run of the helper child answered. */
interface HelperAnswer {
  status: number | null;
  stdout: string;
  error?: Error;
}

interface HelperLaunch {
  command: string;
  args: string[];
  timeoutMs: number;
}

const spawnKeyringHelper: (launch: HelperLaunch) => HelperAnswer = (launch) => {
  try {
    const res = spawnSync(launch.command, launch.args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: launch.timeoutMs,
    });
    return {
      status: res.status,
      stdout: res.stdout ?? "",
      ...(res.error ? { error: res.error } : {}),
    };
  } catch (e) {
    return { status: null, stdout: "", error: e instanceof Error ? e : new Error(String(e)) };
  }
};

let runKeyringHelper = spawnKeyringHelper;

/** Test seam: answer the OS-keyring read without a child process (null: the real one). */
export function setKeyringHelperForTests(
  runner: ((launch: HelperLaunch) => HelperAnswer) | null,
): void {
  runKeyringHelper = runner ?? spawnKeyringHelper;
  said.clear();
}

/** The states a read of the key can fail in, each said once per process: they repeat on every read of the store. */
const said = new Set<string>();

function warnOnce(state: string, message: string): void {
  if (said.has(state)) return;
  said.add(state);
  warn(message);
}

/**
 * The key for a compiled executable: read by a child under a real
 * interpreter (keyring-read.ts says why the executable itself must not ask
 * the vault). Asked on EVERY call, as the ordinary path asks the vault on
 * every call — the key is never kept. The desktop may replace it meanwhile
 * (a store reset, a fresh sign-in builds a new system key), and a process
 * still holding the old one could neither read the store nor encrypt
 * anything the desktop can open again. null whenever no answer comes (no
 * interpreter left, the child failing, a malformed one) and the caller then
 * takes the legacy cipher path, exactly as it does when the keyring is
 * unavailable.
 */
function keyFromHelper(account: string): Buffer | null {
  const plain = plainRuntime();
  if (!plain) {
    warnOnce(
      "no-runtime",
      "credential-store: no Node or Bun runtime found to read the OS keyring — " +
        "enc:v2:os entries stay unreadable",
    );
    return null;
  }
  const helper = packageFile(
    "dist/backend/keyring-read.js",
    fileURLToPath(new URL("./keyring-read.js", import.meta.url)),
  );
  const answer = runKeyringHelper({
    command: plain.command,
    args: [...plain.preArgs, helper, KEYRING_SERVICE, account],
    timeoutMs: KEYRING_HELPER_TIMEOUT_MS,
  });
  if (answer.error || answer.status !== 0) {
    const failed = answer.error?.message ?? `exit ${answer.status ?? "signal"}`;
    warnOnce(
      "helper",
      `credential-store: the OS-keyring read failed (${failed}) — enc:v2:os entries stay unreadable`,
    );
    return null;
  }
  return keyFromPassword(answer.stdout.trim());
}

/**
 * Resolve the key for `enc:v2:env:` entries, mirroring upstream
 * `resolveManagedCredentialSecret` (ZCode 4.x `systemCredentialCipher.ts`):
 *   1. Reject if both `ZCODE_CREDENTIAL_SECRET` and `ZCODE_CREDENTIAL_SECRET_FILE` are set.
 *   2. `ZCODE_CREDENTIAL_SECRET` (hashed with SHA-256).
 *   3. `ZCODE_CREDENTIAL_SECRET_FILE` or the managed sibling `credential-secret`
 *      next to `credentials.json` (regular file, 32–4096 UTF-8 bytes; managed
 *      sibling additionally requires owner-only mode `0600` on POSIX).
 */
function v2EnvKeyForCredentialsFile(
  file: string,
  env: NodeJS.ProcessEnv = process.env,
): Buffer | null {
  if (env.ZCODE_CREDENTIAL_SECRET && env.ZCODE_CREDENTIAL_SECRET_FILE) {
    return null;
  }
  if (env.ZCODE_CREDENTIAL_SECRET) {
    return createHash("sha256").update(env.ZCODE_CREDENTIAL_SECRET).digest();
  }
  const explicitFile = env.ZCODE_CREDENTIAL_SECRET_FILE;
  const secretPath =
    explicitFile || path.join(path.dirname(path.resolve(file)), "credential-secret");
  try {
    const st = statSync(secretPath);
    if (!st.isFile()) return null;
    if (!explicitFile && process.platform !== "win32" && (st.mode & 0o077) !== 0) {
      return null;
    }
    const raw = readFileSync(secretPath, "utf8");
    const len = Buffer.byteLength(raw, "utf8");
    if (len < 32 || len > 4096) return null;
    return createHash("sha256").update(raw).digest();
  } catch {
    return null;
  }
}

function v2EnvSecretCacheKey(file: string, env: NodeJS.ProcessEnv): string {
  if (env.ZCODE_CREDENTIAL_SECRET && env.ZCODE_CREDENTIAL_SECRET_FILE) {
    return "conflict";
  }
  if (env.ZCODE_CREDENTIAL_SECRET) {
    return `env:${createHash("sha256").update(env.ZCODE_CREDENTIAL_SECRET).digest("hex").slice(0, 16)}`;
  }
  const explicitFile = env.ZCODE_CREDENTIAL_SECRET_FILE;
  const secretPath =
    explicitFile || path.join(path.dirname(path.resolve(file)), "credential-secret");
  try {
    const st = statSync(secretPath);
    return `${explicitFile ? "file" : "managed"}:${secretPath}:${st.ino}:${st.mtimeMs}:${st.ctimeMs}:${st.size}:${st.mode}`;
  } catch {
    return `${explicitFile ? "file" : "managed"}:${secretPath}:missing`;
  }
}

function decryptV2WithPrefix(value: string, prefix: string, key: Buffer): string {
  const rest = value.slice(prefix.length);
  const colon = rest.indexOf(":");
  if (colon === -1) throw new Error("credential_decrypt_malformed");
  const fingerprint = rest.slice(0, colon);
  const expected = createHash("sha256").update(key).digest("hex").slice(0, 24);
  if (fingerprint !== expected) throw new Error("credential_decrypt_key_mismatch");
  const parts = rest.slice(colon + 1).split(".");
  if (parts.length !== 3) throw new Error("credential_decrypt_malformed");
  const [ivRaw, tagRaw, cipherRaw] = parts as [string, string, string];
  const iv = Buffer.from(ivRaw, "base64url");
  const authTag = Buffer.from(tagRaw, "base64url");
  const cipherText = Buffer.from(cipherRaw, "base64url");
  try {
    const decipher = createDecipheriv(CIPHER_ALGORITHM, key, iv);
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(cipherText), decipher.final()]).toString("utf8");
  } catch {
    throw new Error("credentials_unavailable");
  }
}

function encryptV2WithPrefix(value: string, prefix: string, key: Buffer): string {
  const fingerprint = createHash("sha256").update(key).digest("hex").slice(0, 24);
  const iv = randomBytes(12);
  const cipher = createCipheriv(CIPHER_ALGORITHM, key, iv);
  const cipherText = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${prefix}${fingerprint}:${[
    iv.toString("base64url"),
    tag.toString("base64url"),
    cipherText.toString("base64url"),
  ].join(".")}`;
}

/**
 * Decrypt one `enc:v2:os:` value.
 */
export function decryptV2Os(value: string, key: Buffer): string {
  return decryptV2WithPrefix(value, V2_OS_PREFIX, key);
}

/**
 * Decrypt one `enc:v2:env:` value (ZCode Linux/headless managed `credential-secret` or env secret).
 */
export function decryptV2Env(value: string, key: Buffer): string {
  return decryptV2WithPrefix(value, V2_ENV_PREFIX, key);
}

/**
 * Encrypt one value into the `enc:v2:os:` wire form (the CLI's own encrypt,
 * source-verified): `enc:v2:os:<fp24>:<iv>.<tag>.<data>`. Exported for the
 * cipher-op round-trip tests and parity with the desktop host.
 */
export function encryptV2Os(value: string, key: Buffer): string {
  return encryptV2WithPrefix(value, V2_OS_PREFIX, key);
}

/**
 * Encrypt one value into the `enc:v2:env:` wire form.
 */
export function encryptV2Env(value: string, key: Buffer): string {
  return encryptV2WithPrefix(value, V2_ENV_PREFIX, key);
}

/**
 * Values carrying an `enc:` prefix this build cannot open (unknown future
 * variants) must never pass through as if they were plaintext — the pre-v2
 * reader handed ciphertext to callers and every credential lookup silently
 * degraded (observed live 2026-11-12: all bridge turns failed with
 * model_request_failed after the desktop 3.18.0 migration).
 */
function hasUnhandledEncPrefix(value: string): boolean {
  return value.startsWith("enc:") && !value.startsWith(ENCRYPTED_PREFIX);
}

export interface StoreCache {
  file: string;
  secret: string;
  envSecretKey: string;
  mtimeMs: number;
  size: number;
  entries: Record<string, string>;
}

/**
 * Serve the backend's `interaction/requestCredentialCipher` ask: encrypt or
 * decrypt one credential value with the OS-keyring key. The CLI delegates
 * these ops to its host when the store is v2 (enc:v2:os is unreadable without
 * the keyring, and the keyring is exactly what the bridge CAN reach via
 * @napi-rs/keyring).
 *
 * Returns the operation result string, or null when the operation cannot be
 * served on this machine (no keyring key, an unknown operation, or a value we
 * cannot open) — the caller then declines with the upstream "storage
 * unavailable" result so the CLI keeps (never deletes) the stored login.
 */
export function credentialCipherOp(operation: string, value: string): string | null {
  const file = zcodeCredentialsPath();
  const osKey = v2OsKeyForCredentialsFile(file);
  const envKey = v2EnvKeyForCredentialsFile(file);
  if (!osKey && !envKey) return null;
  if (operation === "decrypt") {
    if (value.startsWith(V2_OS_PREFIX)) {
      if (!osKey) return null;
      try {
        return decryptV2Os(value, osKey);
      } catch {
        return null;
      }
    }
    if (value.startsWith(V2_ENV_PREFIX)) {
      if (!envKey) return null;
      try {
        return decryptV2Env(value, envKey);
      } catch {
        return null;
      }
    }
    if (hasUnhandledEncPrefix(value)) return null;
    // Legacy v1 remnants decrypt with the fallback secret when present.
    try {
      return decryptCredential(value, resolveCredentialSecret());
    } catch {
      return null;
    }
  }
  if (operation === "encrypt") {
    const explicitEnv = Boolean(
      process.env.ZCODE_CREDENTIAL_SECRET || process.env.ZCODE_CREDENTIAL_SECRET_FILE,
    );
    if (explicitEnv) return envKey ? encryptV2Env(value, envKey) : null;
    if (osKey) return encryptV2Os(value, osKey);
    if (envKey) return encryptV2Env(value, envKey);
  }
  return null;
}

let storeCache: StoreCache | null = null;

/**
 * Read and decrypt the credential store, synchronously. Returns `{}` when the
 * store is missing or unreadable (a headless-only machine has none). Entries
 * that fail to decrypt are skipped individually — the store also holds OAuth
 * discovery state and other secrets no caller here needs. Cached per
 * mtime+size+secret, so the per-request callers never re-decrypt an unchanged
 * store.
 */
export function readCredentialStoreSync(
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const file = zcodeCredentialsPath();
  let mtimeMs: number;
  let size: number;
  try {
    const st = statSync(file);
    mtimeMs = st.mtimeMs;
    size = st.size;
  } catch {
    storeCache = null;
    return {};
  }
  const secret = resolveCredentialSecret(env);
  const envSecretKey = v2EnvSecretCacheKey(file, env);
  if (
    storeCache &&
    storeCache.file === file &&
    storeCache.secret === secret &&
    storeCache.envSecretKey === envSecretKey &&
    storeCache.mtimeMs === mtimeMs &&
    storeCache.size === size
  ) {
    return storeCache.entries;
  }
  const out: Record<string, string> = {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("not an object");
    }
    // v2:os values use the OS-keyring key; v2:env values use ZCODE_CREDENTIAL_SECRET
    // or the managed sibling `credential-secret` file (Linux/headless ZCode 4.x fallback).
    let v2Key: Buffer | null | undefined;
    let v2EnvKey: Buffer | null | undefined;
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value !== "string") continue;
      try {
        if (value.startsWith(V2_OS_PREFIX)) {
          if (v2Key === undefined) v2Key = v2OsKeyForCredentialsFile(file);
          if (v2Key === null) {
            log(`credential-store: '${key}' is enc:v2:os but no OS-keyring key resolved — skipped`);
            continue;
          }
          out[key] = decryptV2Os(value, v2Key);
          continue;
        }
        if (value.startsWith(V2_ENV_PREFIX)) {
          if (v2EnvKey === undefined) v2EnvKey = v2EnvKeyForCredentialsFile(file, env);
          if (v2EnvKey === null) {
            log(
              `credential-store: '${key}' is enc:v2:env but no credential-secret resolved — skipped`,
            );
            continue;
          }
          out[key] = decryptV2Env(value, v2EnvKey);
          continue;
        }
        if (hasUnhandledEncPrefix(value)) {
          throw new Error("credential_decrypt_unsupported_prefix");
        }
        out[key] = decryptCredential(value, secret);
      } catch (error) {
        // One undecryptable entry must not sink the rest (same posture as the
        // settings reader).
        log(
          `credential-store: '${key}' could not be read (${error instanceof Error ? error.message : String(error)})`,
        );
      }
    }
  } catch (e) {
    log(
      `credential-store: unreadable store (${e instanceof Error ? e.message : String(e)}) — treating as empty`,
    );
    return {};
  }
  storeCache = { file, secret, envSecretKey, mtimeMs, size, entries: out };
  return out;
}
