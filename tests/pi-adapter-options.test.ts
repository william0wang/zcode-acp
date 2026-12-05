/**
 * Unit tests for the pi adapter's configOptions projection (models + the
 * single thinking control) and the availableCommands list.
 */

import { describe, expect, it } from "vitest";

import {
  buildAvailableCommands,
  buildConfigOptions,
  splitModelValue,
} from "../src/engines/pi/options.js";

const MODELS = [
  { id: "glm-5.3", name: "GLM-5.3", provider: "zai" },
  { id: "glm-5-air", provider: "zai" },
];

describe("buildConfigOptions", () => {
  it("advertises one model select and one thinking select", () => {
    const options = buildConfigOptions(
      MODELS,
      { provider: "zai", id: "glm-5.3" },
      ["off", "high"],
      "high",
    );
    expect(options).toHaveLength(2);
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
    expect(options[1]).toMatchObject({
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

  it("handles an empty model list without a current selection", () => {
    const options = buildConfigOptions([], undefined, ["off"], "off");
    expect(options[0]).toMatchObject({ currentValue: "", options: [] });
    expect(options[1]).toMatchObject({ currentValue: "off" });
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
