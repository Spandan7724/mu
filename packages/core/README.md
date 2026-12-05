# @mu-agent/core

The agent loop and what it runs on: streaming turns with parallel-safe tool batching,
steering and follow-ups, abort, a typed JSON-serializable event stream, messages, tools, a
wildcard allow/ask/deny permission engine, compaction, a branching session tree, an
extension host, commands, a background process manager and checkpoint history. It has no
notion of files, folders or a working directory: what an agent can do is decided by the
tools you give it.

It is one of the layers the [mu](https://github.com/Spandan7724/mu) agent is built on,
published for other agents. It depends only on [`@mu-agent/ai`](https://www.npmjs.com/package/@mu-agent/ai).

## Install

```sh
npm install @mu-agent/ai @mu-agent/core
```

Runs on Node.js 22 or later and Bun 1.3 or later, as ES modules with TypeScript
declarations. Keep every `@mu-agent/*` package you install on the same version.

## A loop with one tool

```ts
import { findModel, getProvider } from "@mu-agent/ai";
import { runAgent, textResult, type Tool, userMessage } from "@mu-agent/core";

const clock: Tool<{ timeZone: string }> = {
  name: "clock",
  description: "The current date and time in an IANA time zone such as Asia/Tokyo.",
  inputSchema: {
    type: "object",
    properties: { timeZone: { type: "string" } },
    required: ["timeZone"],
  },
  isConcurrencySafe: () => true,
  execute: async (_id, { timeZone }) =>
    textResult(new Date().toLocaleString("en-US", { timeZone })),
};

// Reads ANTHROPIC_API_KEY.
const model = findModel("anthropic/claude-sonnet-5");
if (!model) throw new Error("unknown model");

const run = runAgent(
  [userMessage("What time is it in Tokyo and in Lima?")],
  { systemPrompt: [{ text: "Use the clock tool for times." }], messages: [], tools: [clock] },
  { provider: getProvider(model.provider), model, maxTurns: 5 },
);
for await (const event of run) {
  if (event.type === "message_update" && event.delta.kind === "text_delta") {
    process.stdout.write(event.delta.text);
  }
  if (event.type === "tool_execution_start") console.log(`\n[${event.toolName}]`);
}
const { reason, messages } = await run.result();
console.log(`\n${reason} after ${messages.length} messages`);
```

The loop runs every tool call the model makes. To ask before running one, pass
`beforeToolCall` in the loop config, or use `evaluate` from the permission engine.
`SessionTree` keeps a conversation as a branching tree that serializes to JSON lines.

## Tests without a model

`@mu-agent/core/testing` exports `FakeProvider`, which streams scripted turns through the
real event protocol, and `fakeModel`:

```ts
import { runAgent, userMessage } from "@mu-agent/core";
import { FakeProvider, fakeModel } from "@mu-agent/core/testing";

const provider = new FakeProvider([{ content: [{ type: "text", text: "hello" }] }]);
const run = runAgent([userMessage("hi")], { messages: [] }, { provider, model: fakeModel });
console.log((await run.result()).reason); // "done"
```

## Stability

0.x: a breaking change comes in a minor release and is listed in the changelog. The
package's main entry and `/testing` are its API; `@mu-agent/core/internal` is for mu's own
packages and may change in any release.

## The other layers

- [`@mu-agent/ai`](https://www.npmjs.com/package/@mu-agent/ai): provider clients, models,
  retries, usage and cost.
- [`@mu-agent/agent`](https://www.npmjs.com/package/@mu-agent/agent): a ready `Agent` with
  session stores, budgets, structured output, MCP, skills and subagents.
- [`@mu-agent/tui`](https://www.npmjs.com/package/@mu-agent/tui): a terminal UI library.

Apache-2.0.
