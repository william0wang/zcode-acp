/**
 * The build step behind dist/code-fingerprint.json
 * (scripts/write-code-fingerprint.mjs): the fingerprint is the identity of
 * everything an executable bakes — the dist AND the package facts beside it.
 * The real script is run against a temp package layout; nothing is compiled.
 */

import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

const roots: string[] = [];

/** A package layout holding the real script, one dist file and the given package.json. */
function layout(manifest: Record<string, unknown>): string {
  const root = mkdtempSync(path.join(tmpdir(), "zcode-acp-fingerprint-"));
  roots.push(root);
  for (const dir of ["scripts", "dist/remote"]) {
    mkdirSync(path.join(root, dir), { recursive: true });
  }
  copyFileSync(
    path.resolve("scripts/write-code-fingerprint.mjs"),
    path.join(root, "scripts", "write-code-fingerprint.mjs"),
  );
  writeFileSync(path.join(root, "dist", "remote", "hub-server.js"), "// hub\n");
  writeFileSync(path.join(root, "package.json"), JSON.stringify(manifest));
  return root;
}

function fingerprint(root: string): string {
  const res = spawnSync(
    process.execPath,
    [path.join(root, "scripts", "write-code-fingerprint.mjs")],
    {
      encoding: "utf8",
      timeout: 10_000,
      env: { PATH: process.env.PATH ?? "" },
    },
  );
  expect(res.status, res.stderr).toBe(0);
  const written = JSON.parse(
    readFileSync(path.join(root, "dist", "code-fingerprint.json"), "utf8"),
  ) as { fingerprint?: unknown; fileCount?: unknown };
  expect(typeof written.fingerprint).toBe("string");
  expect(written.fileCount).toBe(1);
  return written.fingerprint as string;
}

const BASE = { name: "zcode-acp-server", version: "0.116.2", dependencies: { ws: "^8.21.3" } };

describe("write-code-fingerprint", () => {
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it("is the same for the same dist and the same package", () => {
    expect(fingerprint(layout(BASE))).toBe(fingerprint(layout(BASE)));
  });

  it("moves with a release that changes only the version — the executable bakes it", () => {
    const release = { ...BASE, version: "0.116.3" };
    expect(fingerprint(layout(release))).not.toBe(fingerprint(layout(BASE)));
  });

  it("moves with a dependency declaration — the executable follows it into the bundle", () => {
    const bumped = { ...BASE, dependencies: { ws: "^8.22.0" } };
    expect(fingerprint(layout(bumped))).not.toBe(fingerprint(layout(BASE)));
    const withPeer = { ...BASE, peerDependencies: { zod: "^3.25.0 || ^4.0.0" } };
    expect(fingerprint(layout(withPeer))).not.toBe(fingerprint(layout(BASE)));
  });

  it("ignores how the package file is written — key order and unrelated fields", () => {
    const reordered = {
      dependencies: { ws: "^8.21.3" },
      version: "0.116.2",
      name: "zcode-acp-server",
    };
    const withScripts = { ...BASE, scripts: { test: "vitest run" }, description: "reworded" };
    expect(fingerprint(layout(reordered))).toBe(fingerprint(layout(BASE)));
    expect(fingerprint(layout(withScripts))).toBe(fingerprint(layout(BASE)));
  });

  it("still fails when the dist holds no .js file", () => {
    const root = layout(BASE);
    rmSync(path.join(root, "dist", "remote"), { recursive: true, force: true });
    const res = spawnSync(
      process.execPath,
      [path.join(root, "scripts", "write-code-fingerprint.mjs")],
      { encoding: "utf8", timeout: 10_000, env: { PATH: process.env.PATH ?? "" } },
    );
    expect(res.status).toBe(1);
  });
});
