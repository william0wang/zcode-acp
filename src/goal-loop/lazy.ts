/**
 * Single-flight access to the goal-loop modules for handlers/.
 *
 * goal-loop/driver.js prompts through handlers/session.js (a static import
 * cycle), so handlers reach the driver by dynamic import. Two callers released
 * by the same promise — the two loads of a single-flight resume — then import
 * the SAME module within one tick, and under vitest's module runner that race
 * can hand back a namespace whose class binding is still undefined
 * (`GoalLoopDriver.live` on undefined: the 0.100.1 Release job, 2026-12-01,
 * and a local full run the same day). One memoized promise per process means
 * exactly one import() ever runs per module.
 */

export type GoalLoopModules = typeof import("./driver.js") & typeof import("./state.js");

let loaded: Promise<GoalLoopModules> | null = null;

/** The goal-loop driver and state modules — loaded once per process. */
export function goalLoopModules(): Promise<GoalLoopModules> {
  loaded ??= (async () => {
    // Sequential on purpose: the driver imports the state module itself, and
    // two first-time loads of one module in flight together is the race.
    const driver = await import("./driver.js");
    const state = await import("./state.js");
    return { ...driver, ...state };
  })();
  return loaded;
}

/** Test seam: forget the memoized load (a fresh module graph). */
export function resetGoalLoopModulesForTest(): void {
  loaded = null;
}
