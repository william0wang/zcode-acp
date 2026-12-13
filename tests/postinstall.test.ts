/**
 * The npm postinstall wrapper (scripts/postinstall.mjs): it must stay alive
 * until the module it imports has finished — that module builds the
 * executable and pokes the hub, and exits the process itself. The wrapper is
 * run for real from a temp copy of the package layout, against a stand-in
 * module: nothing is compiled here.
 */

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

const roots: string[] = [];

/** A package layout holding the real wrapper and the given notify module. */
function layout(notify?: string): string {
  const root = mkdtempSync(path.join(tmpdir(), "zcode-acp-postinstall-"));
  roots.push(root);
  mkdirSync(path.join(root, "scripts"), { recursive: true });
  mkdirSync(path.join(root, "dist", "remote"), { recursive: true });
  copyFileSync(
    path.resolve("scripts/postinstall.mjs"),
    path.join(root, "scripts", "postinstall.mjs"),
  );
  if (notify) {
    writeFileSync(path.join(root, "dist", "remote", "hub-upgrade-notify.js"), notify);
  }
  return root;
}

/** Runs the wrapper; `settled` says whether the module got as far as its last line. */
function postinstall(root: string): { status: number | null; settled: boolean } {
  const marker = path.join(root, "settled");
  const res = spawnSync(process.execPath, [path.join(root, "scripts", "postinstall.mjs")], {
    encoding: "utf8",
    timeout: 10_000,
    env: { PATH: process.env.PATH ?? "", MARKER: marker },
  });
  return { status: res.status, settled: existsSync(marker) };
}

// Like the real module: no top-level await, so the import resolves at once
// while its work is still pending — and it exits the process itself once that
// is done.
const SETTLES_LATER = [
  "async function main() {",
  "  await new Promise((resolve) => setTimeout(resolve, 300));",
  '  const { writeFileSync } = await import("node:fs");',
  '  writeFileSync(process.env.MARKER, "settled");',
  "}",
  "void main().finally(() => process.exit(0));",
  "",
].join("\n");

describe("postinstall wrapper", () => {
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it("stays until the module it runs has settled — exiting at the import cut the hub poke off", () => {
    expect(postinstall(layout(SETTLES_LATER))).toEqual({ status: 0, settled: true });
  });

  it("is a silent no-op, exit 0, for a package without a dist (a development checkout)", () => {
    expect(postinstall(layout())).toEqual({ status: 0, settled: false });
  });

  it("swallows a module that throws and exits 0", () => {
    expect(postinstall(layout('throw new Error("broken dist");\n'))).toEqual({
      status: 0,
      settled: false,
    });
  });
});
