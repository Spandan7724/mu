import { describe, expect, test } from "bun:test";
import { ExtensionHost, type ModelInfo } from "@mu-agent/agent";
import {
  currentFirst,
  modelListRow,
  modelPickerItem,
  modelPickerItems,
  pickerLevel,
  sortPickerModels,
  thinkingLevelRows,
} from "./model-picker.ts";

describe("modelPickerItems", () => {
  test("shows only authenticated built-in providers with their credential route", () => {
    const items = modelPickerItems(new ExtensionHost(), {
      "openai-codex": { type: "oauth" },
    });

    expect(items.length).toBeGreaterThan(0);
    expect(new Set(items.map((item) => item.label.split("/")[0]))).toEqual(
      new Set(["openai-codex"]),
    );
    expect(items.every((item) => item.description?.endsWith("ChatGPT plan"))).toBe(true);
  });

  test("keeps extension-owned models selectable without saved credentials", async () => {
    const model: ModelInfo = {
      provider: "local-extension",
      id: "custom-model",
      name: "Custom Model",
      contextWindow: 64_000,
      maxOutput: 8_000,
      modalities: ["text"],
      pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
    const extensions = new ExtensionHost();
    await extensions.register({
      name: "custom-model",
      activate: (api) => api.registerModels([model]),
    });

    expect(modelPickerItems(extensions, {})).toEqual([
      {
        label: "local-extension/custom-model",
        description: "Custom Model · extension",
      },
    ]);
  });
});

const info = (provider: string, id: string, name: string, levels?: string[]): ModelInfo => ({
  provider,
  id,
  name,
  contextWindow: 64_000,
  maxOutput: 8_000,
  modalities: ["text"],
  ...(levels ? { thinking: true, thinkingLevels: levels, defaultThinkingLevel: levels[1] } : {}),
  pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
});

describe("sortPickerModels", () => {
  test("orders providers alphabetically, each provider's default first, then by name", () => {
    const sorted = sortPickerModels([
      info("openai-codex", "gpt-6-luna", "GPT-6-Luna"),
      info("anthropic", "claude-sonnet-5-5", "Claude Sonnet 5.5"),
      info("openai-codex", "gpt-5.6-sol", "GPT-5.6-Sol"),
      info("anthropic", "claude-opus-5", "Claude Opus 5"),
      info("anthropic", "claude-haiku-5-5", "Claude Haiku 5.5"),
      info("openai-codex", "gpt-6-astra", "GPT-6-Astra"),
    ]);
    expect(sorted.map((model) => `${model.provider}/${model.id}`)).toEqual([
      "anthropic/claude-opus-5",
      "anthropic/claude-haiku-5-5",
      "anthropic/claude-sonnet-5-5",
      "openai-codex/gpt-5.6-sol",
      "openai-codex/gpt-6-astra",
      "openai-codex/gpt-6-luna",
    ]);
  });

  test("currentFirst moves the current model to the top and keeps the rest in order", () => {
    const items = [{ label: "a/1" }, { label: "b/2" }, { label: "c/3" }];
    expect(currentFirst(items, "b/2").map((item) => item.label)).toEqual(["b/2", "a/1", "c/3"]);
    expect(currentFirst(items, "z/9").map((item) => item.label)).toEqual(["a/1", "b/2", "c/3"]);
  });
});

describe("model and reasoning rows", () => {
  test("a model carries its levels only when it has more than one", () => {
    expect(modelPickerItem(info("x", "plain", "Plain"), "API key")).toEqual({
      label: "x/plain",
      description: "API key",
    });
    expect(
      modelPickerItem(info("x", "deep", "Deep", ["low", "medium", "high"]), "API key"),
    ).toEqual({
      label: "x/deep",
      description: "API key",
      thinkingLevels: ["low", "medium", "high"],
      defaultThinking: "medium",
    });
  });

  test("the row level is the saved one if the model still offers it, else the default", () => {
    const item = modelPickerItem(info("x", "deep", "Deep", ["low", "medium", "high"]), "");
    expect(pickerLevel(item, "high")).toBe("high");
    expect(pickerLevel(item, "ultra")).toBe("medium");
    expect(pickerLevel(item, undefined)).toBe("medium");
    expect(pickerLevel(modelPickerItem(info("x", "plain", "Plain"), ""), "high")).toBeUndefined();
  });

  test("a model row shows its level dim and marks the current model", () => {
    const item = modelPickerItem(info("x", "deep", "Deep", ["low", "medium"]), "Deep · API key");
    expect(modelListRow(item, "low", true)).toEqual({
      label: "x/deep",
      value: "x/deep",
      tag: { text: "low", style: { dim: true } },
      description: "Deep · API key · current",
    });
  });

  test("the reasoning list marks the active and default levels", () => {
    expect(thinkingLevelRows(["low", "medium", "high"], "high", "saved", "medium")).toEqual([
      { label: "low", value: "low" },
      { label: "medium", value: "medium", description: "default" },
      { label: "high", value: "high", description: "saved" },
    ]);
    expect(thinkingLevelRows(["low", "medium"], "medium", "current", "medium")[1]).toEqual({
      label: "medium",
      value: "medium",
      description: "current · default",
    });
  });
});
