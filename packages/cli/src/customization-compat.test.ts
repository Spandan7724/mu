import { expect, test } from "bun:test";
import { join } from "node:path";
import { Agent, ExtensionHost, loadExtensions } from "@mu-agent/agent";
import { SessionTree } from "@mu-agent/core";
import { readSubagentPins } from "./config.ts";
import { createRendererRegistry } from "./presentation.ts";

// Frozen at e093a68. New formats get their own fixtures, not edits to these inputs.
const fixtures = join(import.meta.dir, "../testing/customization-v0");

test("a malformed neighbor does not hide an unversioned renderer override", async () => {
  const host = new ExtensionHost();
  const dir = join(fixtures, "extensions");
  try {
    const report = await loadExtensions(host, { folder: ".mu", paths: [dir], userDir: false });
    expect(report.failed.map(({ file }) => file)).toEqual([join(dir, "broken.js")]);
    expect(report.loaded).toEqual([join(dir, "legacy.js")]);
    const registry = createRendererRegistry({ name: "coding" }, host.renderers);
    expect(
      registry.render(
        { toolName: "read", args: { path: "parser.ts" } },
        { width: 60, depth: "none" },
      ),
    ).toEqual(["Reading parser.ts"]);
  } finally {
    await host.shutdown();
  }
});

test("legacy role pins remain scoped to the original profile", () => {
  const config = join(fixtures, "config.json");
  expect(readSubagentPins("coding", config)).toEqual({
    task: { thinking: "low" },
    counsel: { model: "openai-codex/gpt-5.6-terra", thinking: "xhigh" },
    recall: { thinking: "medium" },
  });
  expect(readSubagentPins("browser", config)).toEqual({ task: { thinking: "high" } });
});

test("a session saved before customization reopens without extension state", async () => {
  const agent = new Agent();
  try {
    const tree = SessionTree.fromJsonl(await Bun.file(join(fixtures, "session.jsonl")).text());
    agent.resume(tree);
    expect(agent.sessionId).toBe("c0-session");
    expect(agent.session.messagesAt().map(({ role }) => role)).toEqual(["user", "assistant"]);
    expect(agent.session.messagesAt()).toEqual(tree.messagesAt());
  } finally {
    await agent.shutdown();
  }
});
