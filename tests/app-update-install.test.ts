import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  appUpdateState,
  releasePlatform,
  resetAppUpdateStateForTest,
  resetExtractForTest,
  setAppUpdatePlatformForTest,
  setExtractForTest,
  setInstallRenameForTest,
  setManifestNetworkForTest,
  startAppUpdate,
  type ReleaseFile,
} from "../src/settings/app-update.js";

const BODY = "fake-zip-bytes";
const SHA512 = createHash("sha512").update(BODY).digest("base64");
const ARTIFACT_URL = "https://cdn-zcode.z.ai/ZCode-2.0.0-mac-arm64.zip";

function plist(version: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleShortVersionString</key><string>${version}</string>
</dict></plist>`;
}

const MANIFEST_YAML = `version: 2.0.0
files:
  - url: ${ARTIFACT_URL}
    sha512: ${SHA512}
`;

const fakeFetch = (async (input: RequestInfo | URL): Promise<Response> => {
  const url = String(input);
  if (url === ARTIFACT_URL) {
    return new Response(BODY, {
      status: 200,
      headers: { "content-length": String(BODY.length) },
    });
  }
  return new Response(MANIFEST_YAML, { status: 200 });
}) as typeof fetch;

/** Fake `ditto`: extraction yields a bundle whose build is the new version. */
const fakeExtract = async (_zipPath: string, destDir: string): Promise<void> => {
  const contents = path.join(destDir, "ZCode.app", "Contents");
  await mkdir(contents, { recursive: true });
  await writeFile(path.join(contents, "Info.plist"), plist("2.0.0"));
};

describe("app update install", () => {
  let root: string;
  let appPath: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "app-update-install-"));
    appPath = path.join(root, "Applications", "ZCode.app");
    await mkdir(path.join(appPath, "Contents"), { recursive: true });
    await writeFile(path.join(appPath, "Contents", "Info.plist"), plist("1.0.0"));
    setManifestNetworkForTest(fakeFetch);
    setExtractForTest(fakeExtract);
    setAppUpdatePlatformForTest("darwin");
  });

  afterEach(async () => {
    resetAppUpdateStateForTest();
    await rm(root, { recursive: true, force: true });
  });

  afterAll(() => {
    setManifestNetworkForTest(fetch);
    resetExtractForTest();
    setInstallRenameForTest(rename);
    setAppUpdatePlatformForTest(process.platform);
  });

  function env(): NodeJS.ProcessEnv {
    return { ...process.env, ZCODE_APP_PATH: appPath };
  }

  function artifact(): ReleaseFile {
    return { url: ARTIFACT_URL, sha512: SHA512 };
  }

  it("a successful install lands back at idle and the flow can run again", async () => {
    const final = await startAppUpdate(artifact(), "2.0.0", { env: env() });
    // The swap is on disk and nothing is left to poll: no terminal success
    // stage, no restartRequired — a verdict card standing here is what wedged
    // the next update behind it (2026-12-30).
    expect(final.stage).toBe("idle");
    expect(final.restartRequired).toBeUndefined();
    expect(appUpdateState().stage).toBe("idle");
    const swapped = await readFile(path.join(appPath, "Contents", "Info.plist"), "utf8");
    expect(swapped).toContain("<string>2.0.0</string>");

    // The single-flight slot is free and the state does not block a second
    // install — the exact report this pins (2026-12-30: two releases in one
    // day, the second refused until the hub restarted).
    const second = await startAppUpdate(artifact(), "2.0.0", { env: env() });
    expect(second.stage).toBe("idle");
    expect(appUpdateState().stage).toBe("idle");
  });

  it("reports releasePlatform for the manifest request", () => {
    expect(releasePlatform("darwin", "arm64")).toBe("darwin-aarch64");
    expect(releasePlatform("win32", "x64")).toBe("windows-x86_64");
  });
});
