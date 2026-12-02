/**
 * goal-loop/lazy.ts: the handlers reach the goal-loop modules through ONE
 * memoized promise. The two loads of a single-flight resume are released by
 * the same gate and used to dynamic-import the driver concurrently; under the
 * vitest module runner that race intermittently handed back a namespace whose
 * `GoalLoopDriver` binding was still undefined (0.100.1 Release job,
 * 2026-12-01). This pins the shape that removes the race: every caller gets
 * the same promise, so exactly one import() ever runs per module.
 */

import { afterEach, describe, expect, it } from "vitest";

import { goalLoopModules, resetGoalLoopModulesForTest } from "../src/goal-loop/lazy.js";

afterEach(() => {
  resetGoalLoopModulesForTest();
});

describe("goalLoopModules (single-flight loader)", () => {
  it("hands every concurrent caller the same promise", () => {
    const first = goalLoopModules();
    expect(goalLoopModules()).toBe(first);
    expect(goalLoopModules()).toBe(first);
  });

  it("resolves both modules with their bindings in place", async () => {
    const [a, b] = await Promise.all([goalLoopModules(), goalLoopModules()]);
    expect(a).toBe(b);
    expect(typeof a.GoalLoopDriver.live).toBe("function");
    expect(typeof a.readGoalState).toBe("function");
  });
});
