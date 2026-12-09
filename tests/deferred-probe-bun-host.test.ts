/**
 * The catalog probe's interpreter rule (src/config/deferred-probe-capability.ts).
 *
 * A Node host may run the probe under its own interpreter alone. A Bun host
 * cannot run the backend under its own interpreter at all, so it may run it
 * under the Node the resolver picked as well. The bundle pin is judged after
 * the interpreter, so `parseEntryIndex` alone covers the rule and no real
 * bundle is needed: the audited entry is an overlaid path, and a fixture file
 * under the hermetic HOME stands in for the picked Node.
 */

import { mkdtempSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { DEB_ENTRY, picked } = vi.hoisted(() => ({
  DEB_ENTRY: "/opt/ZCode/resources/glm/zcode.cjs",
  /** What the resolver's probe command starts with; undefined when it answers nothing. */
  picked: { interpreter: undefined as string | undefined },
}));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    // An overlaid path is a fixture: it is its own real path.
    realpathSync: (p: unknown, ...rest: unknown[]) =>
      String(p) === DEB_ENTRY
        ? p
        : (actual.realpathSync as (...a: unknown[]) => unknown)(p, ...rest),
  };
});
vi.mock("../src/backend/resolve.js", () => ({
  resolveZcodeCommand: vi.fn(() =>
    picked.interpreter ? [picked.interpreter, DEB_ENTRY, "app-server", "--stdio"] : [],
  ),
}));

import { resolveZcodeCommand } from "../src/backend/resolve.js";
import { parseEntryIndex } from "../src/config/deferred-probe-capability.js";

/** A real file standing in for an interpreter that is not the bridge's own. */
let candidate: string;
let other: string;
const hostBun = process.versions.bun;

beforeEach(() => {
  const dir = mkdtempSync(path.join(process.env.HOME!, "bun-host-"));
  candidate = path.join(dir, "node");
  other = path.join(dir, "other-node");
  writeFileSync(candidate, "#!/bin/sh\n");
  writeFileSync(other, "#!/bin/sh\n");
  picked.interpreter = undefined;
  vi.mocked(resolveZcodeCommand).mockClear();
});

afterEach(() => {
  if (hostBun === undefined) delete process.versions.bun;
  else process.versions.bun = hostBun;
});

/** Run `body` as a Bun-hosted bridge would (`process.versions.bun` is what the gate reads). */
function onBunHost(body: () => void): void {
  process.versions.bun = "1.4.5";
  body();
}

const launch = (interpreter: string, ...tail: string[]) => [
  interpreter,
  DEB_ENTRY,
  "app-server",
  "--stdio",
  ...tail,
];

describe("catalog probe interpreter", () => {
  it("runs under the bridge's own interpreter on any host", () => {
    expect(parseEntryIndex(launch(process.execPath), DEB_ENTRY)).toBe(1);
    onBunHost(() => {
      expect(parseEntryIndex(launch(process.execPath), DEB_ENTRY)).toBe(1);
    });
  });

  it("consults nothing but its own interpreter on a Node host", () => {
    picked.interpreter = candidate;
    expect(parseEntryIndex(launch(candidate), DEB_ENTRY)).toBe(-1);
    expect(resolveZcodeCommand).not.toHaveBeenCalled();
  });

  it("runs under the Node the resolver picked on a Bun host", () => {
    picked.interpreter = candidate;
    onBunHost(() => {
      expect(parseEntryIndex(launch(candidate), DEB_ENTRY)).toBe(1);
      expect(resolveZcodeCommand).toHaveBeenCalledWith({ catalogProbe: true });
    });
  });

  it("still refuses an interpreter the resolver did not pick on a Bun host", () => {
    picked.interpreter = candidate;
    onBunHost(() => {
      expect(parseEntryIndex(launch(other), DEB_ENTRY)).toBe(-1);
      // A resolver that answers nothing names no interpreter.
      picked.interpreter = undefined;
      expect(parseEntryIndex(launch(candidate), DEB_ENTRY)).toBe(-1);
    });
  });

  it("keeps checking the flags and the entry on a Bun host", () => {
    picked.interpreter = candidate;
    onBunHost(() => {
      expect(parseEntryIndex(launch(candidate, "--require", "/tmp/hook.js"), DEB_ENTRY)).toBe(-1);
      expect(
        parseEntryIndex([candidate, "/other/zcode.cjs", "app-server", "--stdio"], DEB_ENTRY),
      ).toBe(-1);
      // The launch flags the resolver itself prepends are skipped.
      expect(
        parseEntryIndex(
          [
            candidate,
            "--no-network-family-autoselection",
            "--dns-result-order=ipv4first",
            DEB_ENTRY,
            "app-server",
            "--stdio",
          ],
          DEB_ENTRY,
        ),
      ).toBe(3);
    });
  });
});
