import { describe, expect, test } from "bun:test";
import type { LlmContext, PromptSection } from "@mu-agent/ai";
import { ExtensionHost, type Profile } from "@mu-agent/core";
import { FakeProvider, fakeModel, type ScriptedTurn } from "@mu-agent/core/testing";
import { z } from "zod";
import {
  Agent,
  type AgentOptions,
  type SystemPromptBuilder,
  type SystemPromptContext,
} from "./agent.ts";
import { optionsFromProfile } from "./profile.ts";
import { subagentsExtension } from "./subagents.ts";
import { tool } from "./tool.ts";

const otherModel = { ...fakeModel, id: "fake-gpt" };

const text = (turn: string): ScriptedTurn => ({ content: [{ type: "text", text: turn }] });
const call = (name: string, args: Record<string, unknown>): ScriptedTurn => ({
  content: [{ type: "toolCall", id: `${name}-1`, name, arguments: args }],
});
const promptOf = (request: LlmContext | undefined) =>
  (request?.systemPrompt ?? []).map((section) => section.text).join("\n");

const variants = (modelRef: string): PromptSection[] => [
  { text: modelRef.includes("gpt") ? "PROFILE-GPT" : "PROFILE-DEFAULT" },
];

function profile(overrides: Partial<Profile> = {}): Profile {
  return {
    name: "test",
    toolset: [
      tool({
        name: "lookup",
        description: "profile lookup",
        inputSchema: z.object({}),
        execute: () => "profile",
      }),
    ],
    promptFor: variants,
    permissionDefaults: [{ permission: "*", pattern: "*", action: "allow" }],
    ...overrides,
  };
}

async function withSubagents(options: AgentOptions): Promise<Agent> {
  const host = new ExtensionHost();
  const agent = new Agent({ ...options, extensions: host });
  await host.register(
    subagentsExtension({
      parent: () => agent,
      coding: { inspectionTools: [] },
      inspectionPermissions: [{ permission: "*", pattern: "*", action: "allow" }],
    }),
  );
  return agent;
}

describe("custom system prompts", () => {
  test("without one, the agent sends a default prompt that names no product", async () => {
    const provider = new FakeProvider([text("ok")]);
    await new Agent({ provider, model: fakeModel }).run("hi");
    expect(promptOf(provider.requests[0])).toStartWith("You are a capable and direct assistant.");
    expect(promptOf(provider.requests[0])).not.toMatch(/\bmu\b/i);
  });

  test("text replaces the default prompt", async () => {
    const provider = new FakeProvider([text("ok")]);
    await new Agent({ provider, model: fakeModel, systemPrompt: "CUSTOM ONLY" }).run("hi");
    expect(provider.requests[0]?.systemPrompt).toEqual([{ text: "CUSTOM ONLY" }]);
  });

  test("a function receives the default prompt and the model, and its result is sent", async () => {
    const provider = new FakeProvider([text("ok")]);
    const seen: SystemPromptContext[] = [];
    await new Agent({
      provider,
      model: fakeModel,
      promptFor: variants,
      systemPrompt: (defaults, context) => {
        seen.push(context);
        return [...defaults, { text: "MY RULES" }];
      },
    }).run("hi");
    expect(provider.requests[0]?.systemPrompt).toEqual([
      { text: "PROFILE-DEFAULT" },
      { text: "MY RULES" },
    ]);
    expect(seen).toEqual([{ modelRef: "fake/fake-1", agent: "main" }]);
  });

  test("the prompt follows a model switch and is built once per model", async () => {
    const provider = new FakeProvider([text("1"), text("2"), text("3")]);
    let built = 0;
    const agent = new Agent({
      provider,
      model: fakeModel,
      promptFor: variants,
      systemPrompt: (defaults) => {
        built++;
        return [...defaults, { text: "MY RULES" }];
      },
    });
    await agent.run("one");
    agent.setModel(otherModel);
    await agent.run("two");
    await agent.run("three");
    expect(promptOf(provider.requests[0])).toBe("PROFILE-DEFAULT\nMY RULES");
    expect(promptOf(provider.requests[1])).toBe("PROFILE-GPT\nMY RULES");
    expect(provider.requests[2]?.systemPrompt).toEqual(provider.requests[1]?.systemPrompt);
    expect(built).toBe(2);
  });

  test("a model chosen for one run gets that model's prompt", async () => {
    const provider = new FakeProvider([text("1")]);
    const agent = new Agent({ provider, model: fakeModel, promptFor: variants });
    await agent.run("one", { model: otherModel });
    expect(promptOf(provider.requests[0])).toBe("PROFILE-GPT");
  });

  test("a function that does not return sections fails clearly", async () => {
    const agent = new Agent({
      provider: new FakeProvider([text("ok")]),
      model: fakeModel,
      systemPrompt: (() => "oops") as unknown as SystemPromptBuilder,
    });
    expect(() => agent.systemPromptFor()).toThrow("must return PromptSection[]");
  });

  test("structured output adds its instruction without changing the stored prompt", async () => {
    const provider = new FakeProvider([
      call("structured_output", { answer: "x" }),
      text("done"),
      text("again"),
    ]);
    const agent = new Agent({ provider, model: fakeModel, systemPrompt: "BASE" });
    await agent.run("go", { output: z.object({ answer: z.string() }) });
    await agent.run("again");
    expect(provider.requests[0]?.systemPrompt?.length).toBe(2);
    expect(provider.requests.at(-1)?.systemPrompt).toEqual([{ text: "BASE" }]);
  });
});

describe("custom system prompts with profiles", () => {
  test("the profile's per-model prompt applies until replaced", async () => {
    const provider = new FakeProvider([text("1"), text("2")]);
    const agent = new Agent({
      provider,
      ...(await optionsFromProfile(profile(), "fake/fake-1", { model: fakeModel })),
    });
    await agent.run("one");
    agent.setModel(otherModel);
    await agent.run("two");
    expect(promptOf(provider.requests[0])).toBe("PROFILE-DEFAULT");
    expect(promptOf(provider.requests[1])).toBe("PROFILE-GPT");

    const replaced = new FakeProvider([text("ok")]);
    await new Agent({
      provider: replaced,
      ...(await optionsFromProfile(profile(), "fake/fake-1", {
        model: fakeModel,
        systemPrompt: "REPLACED",
      })),
    }).run("hi");
    expect(promptOf(replaced.requests[0])).toBe("REPLACED");
  });

  test("a function edits the profile's prompt", async () => {
    const provider = new FakeProvider([text("ok")]);
    await new Agent({
      provider,
      ...(await optionsFromProfile(profile(), "fake/fake-1", {
        model: fakeModel,
        systemPrompt: (defaults) =>
          defaults.map((section) => ({
            ...section,
            text: section.text.replace("DEFAULT", "EDITED"),
          })),
      })),
    }).run("hi");
    expect(promptOf(provider.requests[0])).toBe("PROFILE-EDITED");
  });

  test("a caller's tool replaces the profile's tool of the same name", async () => {
    const options = await optionsFromProfile(profile(), "fake/fake-1", {
      tools: [
        tool({
          name: "lookup",
          description: "caller lookup",
          inputSchema: z.object({}),
          execute: () => "caller",
        }),
        tool({ name: "extra", description: "extra", inputSchema: z.object({}), execute: () => "" }),
      ],
    });
    expect(options.tools?.map((candidate) => [candidate.name, candidate.description])).toEqual([
      ["lookup", "caller lookup"],
      ["extra", "extra"],
    ]);
  });
});

describe("custom system prompts in subagents", () => {
  test("task and counsel get the function, with the parent's prompt and their role as defaults", async () => {
    const provider = new FakeProvider([
      call("task", { description: "look", prompt: "look it up" }),
      text("child done"),
      call("counsel", { question: "Is this right?" }),
      text("counsel says yes"),
      text("parent done"),
    ]);
    const seen: SystemPromptContext[] = [];
    const agent = await withSubagents({
      provider,
      model: fakeModel,
      promptFor: variants,
      systemPrompt: (defaults, context) => {
        seen.push(context);
        return [...defaults, { text: `RULES-FOR-${context.agent}` }];
      },
    });
    await agent.run("delegate");

    const task = promptOf(provider.requests[1]);
    expect(task.startsWith("PROFILE-DEFAULT\n")).toBe(true);
    expect(task).toContain("task subagent");
    expect(task.endsWith("RULES-FOR-task")).toBe(true);
    expect(task).not.toContain("RULES-FOR-main");
    const counsel = promptOf(provider.requests[3]);
    expect(counsel.startsWith("PROFILE-DEFAULT\n")).toBe(true);
    expect(counsel.endsWith("RULES-FOR-counsel")).toBe(true);
    expect(seen.map((context) => context.agent)).toEqual(["main", "task", "counsel"]);
  });

  test("a replaced prompt is inherited by task subagents, under their role", async () => {
    const provider = new FakeProvider([
      call("task", { description: "look", prompt: "look it up" }),
      text("child done"),
      text("parent done"),
    ]);
    const agent = await withSubagents({ provider, model: fakeModel, systemPrompt: "REPLACED" });
    await agent.run("delegate");
    const task = provider.requests[1]?.systemPrompt ?? [];
    expect(task[0]).toEqual({ text: "REPLACED" });
    expect(promptOf(provider.requests[1])).toContain("task subagent");
  });

  test("recall keeps its own prompt; the function sees only recall's defaults", async () => {
    const provider = new FakeProvider([
      call("recall", { query: "What did we try?" }),
      text("<answer>Nothing relevant.</answer>"),
      text("parent done"),
    ]);
    const seen: { agent: string; defaults: string }[] = [];
    const agent = await withSubagents({
      provider,
      model: fakeModel,
      promptFor: variants,
      systemPrompt: (defaults, context) => {
        seen.push({ agent: context.agent, defaults: defaults.map((s) => s.text).join("\n") });
        return context.agent === "recall" ? defaults : [...defaults, { text: "MAIN RULES" }];
      },
    });
    await agent.run("Use recall: what did we try?");
    const recall = promptOf(provider.requests[1]);
    expect(recall).not.toContain("PROFILE-DEFAULT");
    expect(recall).not.toContain("MAIN RULES");
    expect(seen.find((entry) => entry.agent === "recall")?.defaults).not.toContain(
      "PROFILE-DEFAULT",
    );

    const replaced = new FakeProvider([
      call("recall", { query: "What did we try?" }),
      text("<answer>Nothing relevant.</answer>"),
      text("parent done"),
    ]);
    const withReplacement = await withSubagents({
      provider: replaced,
      model: fakeModel,
      systemPrompt: "REPLACED",
    });
    await withReplacement.run("Use recall: what did we try?");
    expect(promptOf(replaced.requests[1])).not.toContain("REPLACED");
  });
});

describe("tool guidelines", () => {
  const ruled = (name: string, ...promptGuidelines: string[]) =>
    tool({
      name,
      description: name,
      inputSchema: z.object({}),
      promptGuidelines,
      execute: () => name,
    });

  test("only offered tools add their rules, once each, after the default prompt", async () => {
    const provider = new FakeProvider([text("1"), text("2")]);
    const agent = new Agent({
      provider,
      model: fakeModel,
      promptFor: variants,
      tools: [ruled("a", "RULE-A", "SHARED"), ruled("b", "RULE-B", "SHARED"), ruled("c")],
    });
    await agent.run("all");
    await agent.run("only a", { allowedTools: ["a"] });
    expect(promptOf(provider.requests[0])).toBe(
      "PROFILE-DEFAULT\nTool guidelines:\n- RULE-A\n- SHARED\n- RULE-B",
    );
    expect(promptOf(provider.requests[1])).toBe(
      "PROFILE-DEFAULT\nTool guidelines:\n- RULE-A\n- SHARED",
    );
  });

  test("a tool left out by toolNames brings no rules", async () => {
    const provider = new FakeProvider([text("ok")]);
    await new Agent({
      provider,
      model: fakeModel,
      promptFor: variants,
      tools: [ruled("a", "RULE-A"), ruled("b", "RULE-B")],
      toolNames: ["b"],
    }).run("hi");
    expect(promptOf(provider.requests[0])).toBe("PROFILE-DEFAULT\nTool guidelines:\n- RULE-B");
  });

  test("a replacement prompt is sent as given; a function sees the rules in its defaults", async () => {
    const replaced = new FakeProvider([text("ok")]);
    await new Agent({
      provider: replaced,
      model: fakeModel,
      systemPrompt: "CUSTOM ONLY",
      tools: [ruled("a", "RULE-A")],
    }).run("hi");
    expect(replaced.requests[0]?.systemPrompt).toEqual([{ text: "CUSTOM ONLY" }]);

    const built = new FakeProvider([text("ok")]);
    await new Agent({
      provider: built,
      model: fakeModel,
      promptFor: variants,
      tools: [ruled("a", "RULE-A")],
      systemPrompt: (defaults) => [...defaults, { text: "MINE" }],
    }).run("hi");
    expect(promptOf(built.requests[0])).toBe("PROFILE-DEFAULT\nTool guidelines:\n- RULE-A\nMINE");
  });

  test("promptFor receives the catalog model", async () => {
    const seen: string[] = [];
    await new Agent({
      provider: new FakeProvider([text("ok")]),
      model: { ...fakeModel, family: "fake-line" },
      promptFor: (ref, model) => {
        seen.push(`${ref} ${model.family}`);
        return [{ text: "P" }];
      },
    }).run("hi");
    expect(seen).toEqual(["fake/fake-1 fake-line"]);
  });

  test("subagents get their own tools' rules, not the parent's delegation rules", async () => {
    const provider = new FakeProvider([
      call("task", { description: "look", prompt: "look it up" }),
      text("child done"),
      text("parent done"),
    ]);
    const agent = await withSubagents({
      provider,
      model: fakeModel,
      promptFor: variants,
      tools: [ruled("lookup", "RULE-LOOKUP")],
    });
    await agent.run("delegate");
    const parent = promptOf(provider.requests[0]);
    expect(parent).toContain("- RULE-LOOKUP");
    expect(parent).toContain("Use task only when");
    expect(parent).toContain("Call recall only when");
    expect(parent).toContain("Use counsel selectively");
    const child = promptOf(provider.requests[1]);
    expect(child).toContain("- RULE-LOOKUP");
    expect(child).not.toContain("Use task only when");
    expect(child).not.toContain("Call recall only when");
  });
});
