import assert from "node:assert/strict";
import { MemorySessionStore } from "@mu-agent/agent";
import { FakeProvider } from "@mu-agent/core/testing";
import { createCliSessionRuntime } from "../src/session-runtime.ts";

const widget = "mu.status/context";
const provider = new FakeProvider([
  {
    content: [
      {
        type: "toolCall",
        id: "move",
        name: "mu_layout",
        arguments: { action: "move", widget, slot: "editor.above" },
      },
    ],
  },
  { content: [{ type: "text", text: "Moved." }] },
  {
    content: [
      {
        type: "toolCall",
        id: "delegate",
        name: "task",
        arguments: { description: "check", prompt: "Check the task tools." },
      },
    ],
  },
  { content: [{ type: "text", text: "checked" }] },
  { content: [{ type: "text", text: "done" }] },
  {
    content: [{ type: "toolCall", id: "reset", name: "mu_layout", arguments: { action: "reset" } }],
  },
  { content: [{ type: "text", text: "Denied." }] },
]);
const start = (interactive = true, safeMode = false) =>
  createCliSessionRuntime({
    cwd: process.cwd(),
    interactive,
    safeMode,
    model: "anthropic/claude-haiku-4-5",
    permissions: "deny",
    permissionMode: "default",
    noInstructions: true,
    noCheckpoints: true,
    agentOptions: {
      provider,
      getCredentials: async () => ({ type: "apiKey", apiKey: "test" }),
      session: new MemorySessionStore(),
    },
  });
const frame = { columns: 100, rows: 30, model: "test", tokens: 38, limit: 100, fullscreen: true };
const runtime = await start();
try {
  const { agent, views } = runtime;
  assert(views);
  assert.match(await views.command("list"), /mu.status\/context/);
  let paints = 0;
  views.paint = () => {
    paints++;
  };
  await agent.run("Add a context progress bar above my input. Make it persistent.");
  assert.equal(paints, 1);
  assert.equal(provider.requests.length, 2);
  assert.match(JSON.stringify(provider.requests[0]?.systemPrompt), /mu.status\/context/);
  assert.match(JSON.stringify(provider.requests[1]?.messages), /Applied and saved/);
  for (const fullscreen of [true, false]) {
    const rows = views.render({ ...frame, fullscreen });
    assert.equal(rows.hideContext, true);
    assert.match(rows["editor.above"]?.[0] ?? "", /ctx \[#+\.+\] 38%/);
  }
  await agent.run("Delegate a task to check the available tools.");
  assert.equal(provider.requests.length, 5);
  assert(!provider.requests[3]?.tools?.some((t) => t.name === "mu_layout"));
  runtime.setPermissionMode("plan-readonly");
  await agent.run("Reset the layout.");
  assert.equal(paints, 1);
  assert.match(JSON.stringify(provider.requests[6]?.messages.at(-1)), /denied/i);
} finally {
  await runtime.agent.shutdown();
}
const next = await start();
try {
  assert(next.views?.render(frame)["editor.above"]);
  await next.views.command("undo");
  assert.deepEqual(next.views.render(frame), {});
} finally {
  await next.agent.shutdown();
}
for (const runtime of [await start(false), await start(true, true)]) {
  assert(!runtime.agent.tools.some((t) => t.name === "mu_layout"));
  await runtime.agent.shutdown();
}
