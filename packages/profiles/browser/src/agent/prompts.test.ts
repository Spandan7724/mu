import { expect, test } from "bun:test";
import type { ModelInfo } from "@mu-agent/ai";
import { browserPrompt } from "./prompts.ts";

const promptFor = (ref: string, family?: string, maxLanes?: number) => {
  const slash = ref.indexOf("/");
  const model: ModelInfo = {
    provider: ref.slice(0, slash),
    id: ref.slice(slash + 1),
    ...(family ? { family } : {}),
    contextWindow: 1,
    maxOutput: 1,
    modalities: ["text"],
    pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  return browserPrompt(ref, model, maxLanes);
};

test("the prompt is static and covers the loop, refs, commits, untrusted content and hand-off", () => {
  const sections = promptFor("anthropic/claude-x", "claude-sonnet");
  expect(sections).toHaveLength(1);
  expect(sections.every((section) => !section.dynamic)).toBe(true);
  const text = sections.map((section) => section.text).join("\n");
  for (const phrase of [
    "Every action already returns the new page state",
    "[ref=e12]",
    "Lines starting with * are new",
    "fill_form",
    "commit: true",
    'marked untrusted="true"',
    "prompt injection",
    "A CAPTCHA in the way of the user's task is yours to work through",
    "still not passed after about three rounds, call handoff",
    "and payment details are the user's to handle. Call handoff",
    "Entering the code asks the user",
    "change it",
    "notes",
    "re-read the user's request",
  ]) {
    expect(text).toContain(phrase);
  }
});

test("the prompt names the configured parallel lane limit", () => {
  const text = (lanes?: number) =>
    promptFor("anthropic/claude-x", "claude-sonnet", lanes)
      .map((section) => section.text)
      .join("\n");
  expect(text()).toContain("as many at a time as you call");
  expect(text(4)).toContain("at most 4 at a time");
});

test("GPT-family models get the GPT addendum, chosen by catalog family", () => {
  expect(promptFor("openai-codex/gpt-5.6-luna")).toHaveLength(2);
  expect(promptFor("openai/gpt-5.5", "gpt")).toHaveLength(2);
  expect(promptFor("openrouter/openai/gpt-6-sol", "gpt-sol")).toHaveLength(2);
  expect(promptFor("github-copilot/o4-mini", "o-mini")).toHaveLength(2);
  expect(promptFor("google/gemini-3", "gemini")).toHaveLength(1);
  expect(promptFor("openrouter/openai-compatible-llama", "llama")).toHaveLength(1);
});
