/**
 * Unit tests for the pi adapter's configOptions projection (models, the
 * pi mode and the single thinking control), the mode list, and the
 * availableCommands list.
 */

import { describe, expect, it } from "vitest";

import {
  PI_MODES,
  buildAvailableCommands,
  buildConfigOptions,
  isPiMode,
  modeState,
  splitModelValue,
} from "../src/engines/pi/options.js";

const MODES = ["plan", "build", "guarded", "yolo"];

const MODELS = [
  { id: "glm-5.3", name: "GLM-5.3", provider: "zai" },
  { id: "glm-5-air", provider: "zai" },
];

describe("buildConfigOptions", () => {
  it("advertises one model select, one mode select and one thinking select", () => {
    const options = buildConfigOptions(
      MODELS,
      { provider: "zai", id: "glm-5.3" },
      ["off", "high"],
      "high",
    );
    expect(options).toHaveLength(3);
    expect(options[0]).toMatchObject({
      id: "model",
      category: "model",
      type: "select",
      currentValue: "zai/glm-5.3",
      options: [
        { value: "zai/glm-5.3", name: "GLM-5.3" },
        { value: "zai/glm-5-air", name: "glm-5-air" }, // name falls back to the id
      ],
    });
    // The ZCode engine's `mode` option, id for id: the product clients' one
    // mode control reads it on every engine.
    expect(options[1]).toMatchObject({
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: "build", // the default: nothing changes for an existing pi session
      options: MODES.map((mode) => ({ value: mode, name: mode })),
    });
    expect(options[2]).toMatchObject({
      id: "thinking",
      category: "thought_level",
      type: "select",
      currentValue: "high",
      options: [
        { value: "off", name: "off" },
        { value: "high", name: "high" },
      ],
    });
  });

  it("shows the session's mode, not the default", () => {
    const options = buildConfigOptions([], undefined, ["off"], "off", "plan");
    expect(options[1]).toMatchObject({ currentValue: "plan" });
    expect(options[2]).toMatchObject({ currentValue: "off" });
  });

  it("handles an empty model list without a current selection", () => {
    const options = buildConfigOptions([], undefined, ["off"], "off");
    expect(options[0]).toMatchObject({ currentValue: "", options: [] });
  });
});

describe("pi modes", () => {
  it("are the four behaviors pi's own mechanisms carry, in the ZCode engine's order", () => {
    expect(PI_MODES).toEqual(["plan", "build", "guarded", "yolo"]);
    // `edit` is the ZCode engine's notion with no pi counterpart.
    expect(PI_MODES).not.toContain("edit");
  });

  it("the SessionModeState uses the ZCode engine's display names", () => {
    expect(modeState("guarded")).toEqual({
      currentModeId: "guarded",
      availableModes: [
        { id: "plan", name: "Plan" },
        { id: "build", name: "Build" },
        { id: "guarded", name: "Guarded" },
        { id: "yolo", name: "Yolo" },
      ],
    });
  });

  it("a thinking level is not a mode", () => {
    expect(isPiMode("plan")).toBe(true);
    expect(isPiMode("yolo")).toBe(true);
    expect(isPiMode("edit")).toBe(false);
    expect(isPiMode("high")).toBe(false);
    expect(isPiMode(undefined)).toBe(false);
  });
});

describe("splitModelValue", () => {
  it("splits provider/modelId, keeping slashes inside the model id", () => {
    expect(splitModelValue("zai/glm-5.3")).toEqual({ provider: "zai", modelId: "glm-5.3" });
    expect(splitModelValue("openai/gpt/ turbo")).toEqual({
      provider: "openai",
      modelId: "gpt/ turbo",
    });
    expect(splitModelValue("no-slash")).toBeNull();
    expect(splitModelValue("/leading")).toBeNull();
    expect(splitModelValue("trailing/")).toBeNull();
  });
});

describe("buildAvailableCommands", () => {
  it("lists /compact first plus pi's commands, deduplicated", () => {
    const commands = buildAvailableCommands([
      { name: "review", description: "Review the diff" },
      { name: "/slashed", description: "Already slashed" },
      { name: "review" }, // duplicate name: skipped
    ]);
    expect(commands[0]).toEqual({
      name: "compact",
      description: "Summarize the conversation to free context",
    });
    expect(commands[1]).toEqual({ name: "review", description: "Review the diff" });
    expect(commands[2]).toEqual({ name: "slashed", description: "Already slashed" });
    expect(commands).toHaveLength(3);
  });

  it("gives a description-less pi command an empty string (ACP requires one)", () => {
    const [compact, bare] = buildAvailableCommands([{ name: "bare" }]);
    expect(compact.description).toBe("Summarize the conversation to free context");
    expect(bare).toEqual({ name: "bare", description: "" });
  });
});
