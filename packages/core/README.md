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

The loop sends the conversation to the model, runs the tools it calls, and repeats until
the model answers without calling a tool. Tool calls that `isConcurrencySafe` marks safe
run in parallel; the others run one at a time, in order. Pass an `AbortSignal` as the
fourth argument to stop a run: it ends with `reason: "aborted"`.

## Events

The stream yields `AgentEvent`s: `agent_start`, `turn_start`, `message_update` with each
streamed text, thinking or tool-argument fragment, `tool_execution_start` and `_end`,
`turn_end`, `agent_end`, and events for permissions, compaction and background work.
Every event is plain JSON. `toWireEvent` and `WireEventDecoder` send them between
processes without resending the whole partial message on every fragment. mu's
[event reference](https://github.com/Spandan7724/mu/blob/main/packages/cli/docs/events.md)
lists every type and field.

## Permissions

The loop runs every tool call the model makes unless `beforeToolCall` blocks it.
`evaluate` checks a call against allow, ask and deny rules, where `*` matches any
characters and the last matching rule wins. `provider` and `model` are the ones from the
first example:

```ts
import {
  evaluate,
  type PermissionRule,
  runAgent,
  textResult,
  type Tool,
  userMessage,
} from "@mu-agent/core";

const shell: Tool<{ command: string }> = {
  name: "shell",
  description: "Run a shell command.",
  inputSchema: {
    type: "object",
    properties: { command: { type: "string" } },
    required: ["command"],
  },
  permissionPattern: ({ command }) => command,
  execute: async (_id, { command }) => textResult(`ran ${command}`),
};

const rules: PermissionRule[] = [
  { permission: "shell", pattern: "git status *", action: "allow" },
  { permission: "shell", pattern: "git push *", action: "deny" },
];

const run = runAgent(
  [userMessage("Push my branch.")],
  { messages: [], tools: [shell] },
  {
    provider,
    model,
    beforeToolCall: async ({ toolCall, args }) => {
      const action = evaluate(rules, toolCall.name, String(args.command));
      if (action === "allow") return undefined;
      // "ask" would prompt the user here; this sketch treats it as a refusal.
      return { block: true, reason: `${args.command} is not allowed` };
    },
  },
);
```

A blocked call returns `reason` to the model as an error result, and the run continues.
`beforeToolCall` can also return `rewrittenArgs` to change the call, and `afterToolCall`
can replace its result.

## Steering and follow-ups

Two loop options feed messages into a run that is already going.
`getSteeringMessages` is checked after each turn's tool calls finish, and what it returns
reaches the model before its next request: use it for what a user types while the agent
works. `getFollowUpMessages` is checked when the run would end, and a message it returns
starts another turn instead.

## Sessions

`SessionTree` keeps a conversation as a tree of entries. Moving back to an earlier entry
and continuing from there starts a new branch, and the old one stays in the tree:

```ts
import { runAgent, SESSION_VERSION, SessionTree, userMessage } from "@mu-agent/core";

const tree = new SessionTree({
  type: "session",
  version: SESSION_VERSION,
  id: "demo",
  createdAt: new Date().toISOString(),
  profile: "demo",
  environment: {},
});

async function ask(text: string) {
  const run = runAgent([userMessage(text)], { messages: tree.messagesAt() }, { provider, model });
  for await (const event of run) {
    if (event.type === "message_end") tree.appendMessage(event.message);
  }
}

await ask("Say hi.");
const afterFirst = tree.head;
await ask("Say it again.");

tree.fork(afterFirst); // the next entry branches from the first exchange
console.log(tree.messagesAt().length); // 2
const saved = tree.toJsonl(); // one JSON object per line, both branches kept
```

`SessionTree.fromJsonl` reads it back, and its current position is the last entry in the
text. A `SessionStore` saves and loads trees; `MemorySessionStore` keeps them in memory.
mu's [session file format](https://github.com/Spandan7724/mu/blob/main/packages/cli/docs/session-format.md)
describes every entry type.

## Also in the package

| Export | Use |
|---|---|
| `compact`, `shouldCompact`, `microcompact` | Summarize or trim a conversation that is filling the context window. |
| `withContextRecovery` | Compact and retry when the provider rejects a request as too long. |
| `ExtensionHost` | Load extensions that add tools, commands and hooks on events. |
| `CommandRegistry` | Slash commands. |
| `ProcessManager` | Background processes whose output and exit reach the agent as events. |
| `CheckpointHistory` | Undo and redo over workspace snapshots that a `CheckpointProvider` takes. |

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
