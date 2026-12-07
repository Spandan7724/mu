# TypeScript SDK

The `@mu-agent/mu` package exports the agent that the `mu` command runs. Use `createAgent` to run the coding or browser agent from your own program, or `new Agent` to build an agent with your own tools and prompt.

The package needs Bun 1.3 or later.

```sh
bun add @mu-agent/mu zod
```

Zod is needed only for defining tools and structured output.

## Run the coding agent

`createAgent` with `profile: "coding"` loads the same tools, permission defaults, project instructions and checkpoints as the CLI. Pass the project directory as `root`:

```ts
import { createAgent } from "@mu-agent/mu";

const agent = await createAgent({
  profile: "coding",
  profileOptions: { root: process.cwd() },
  budget: { maxCostUsd: 2 },
});

const result = await agent.run("Find and fix the failing test");
console.log(result.text);
await agent.shutdown();
```

Without a `model`, the agent uses the default model. Credentials come from the provider's environment variable, such as `ANTHROPIC_API_KEY`; see [Providers and models](providers.md).

Call `shutdown()` when you're done. It stops background commands and subagents that are still running.

Without an `onPermission` callback, a tool call that would ask for approval is denied, as in a [headless run](headless.md). To decide yourself, see [Handle permission requests](#handle-permission-requests).

## Build an agent with your own tools

`new Agent` starts with a general-purpose prompt and no tools. Define tools with `tool` and a Zod schema. Mu validates the model's arguments against the schema before it calls `execute`, and sends the schema to the provider as JSON Schema.

```ts
import { Agent, tool } from "@mu-agent/mu";
import { z } from "zod";

const getWeather = tool({
  name: "get_weather",
  description: "Get the current temperature in a city, in degrees Celsius.",
  inputSchema: z.object({ city: z.string() }),
  execute: async ({ city }) => `${city}: 18°C`,
});

const agent = new Agent({
  model: "anthropic/claude-sonnet-5",
  systemPrompt: "You answer questions about the weather.",
  tools: [getWeather],
  budget: { maxTurns: 8, maxCostUsd: 1 },
});

const result = await agent.run("Do I need a jacket in Oslo today?");
console.log(result.text);
```

A tool's `execute` can return a string, or a result object with `content` for images and other content types.

## Read the result

`run` resolves when the run ends, with:

| Field | Value |
|---|---|
| `text` | The final reply. |
| `reason` | Why the run ended: `"done"`, `"aborted"`, `"error"`, `"maxTurns"`, `"maxCostUsd"` or `"maxTokens"`. |
| `usage` | Tokens and cost for the run. |
| `messages` | The messages the run added. |
| `sessionId` | The session's ID. |
| `error` | The provider's error message, when `reason` is `"error"`. |

`run` resolves even when the run stops early, so check `reason` before you use `text`.

## Get structured output

Pass a Zod schema as `output`. Mu gives the model a `structured_output` tool that takes the schema, and the result has an `output` field that matches it:

```ts
const { output } = await agent.run("Rate the weather in Oslo for a picnic", {
  output: z.object({
    score: z.number().int().min(1).max(5),
    reason: z.string(),
  }),
});
```

If the model ends without a valid `structured_output` call, even after Mu reminds it, `run` throws a `StructuredOutputError`. The error's `result` field holds the run's result.

## Stream events

`stream` returns the run's events as they happen. Call `result()` on it for the same result `run` returns:

```ts
const run = agent.stream("Summarize the weather in three cities");

for await (const event of run) {
  if (event.type === "message_update" && event.delta.kind === "text_delta") {
    process.stdout.write(event.delta.text);
  }
}

const result = await run.result();
```

These are the same events the app, `mu -p --json` and RPC mode receive. Common types include `message_update` for streamed text, `tool_execution_start` and `tool_execution_end` for tool calls, `permission_asked`, and `agent_end`.

## Handle permission requests

Permission rules decide which tool calls need approval. When a call needs it, Mu calls `onPermission` with the request and waits for the answer:

```ts
const agent = new Agent({
  tools: [getWeather],
  permissions: [{ permission: "get_weather", pattern: "*", action: "ask" }],
  onPermission: async (request) => {
    console.log(`${request.toolName}: ${request.description}`);
    return { outcome: "deny", message: "Use the cached forecast instead." };
  },
});
```

Return `"allow"`, `"deny"`, or an object with an `outcome` and a `message` that tells the model why. If the callback throws, the call is denied.

With `new Agent` and no `onPermission`, tools you register are allowed, and a call that a rule sets to `ask` is denied.

## Keep sessions in files

Sessions are kept in memory by default. To keep them across runs, use `FileSessionStore` with a folder of your choice. To continue a saved session, load it from the store and pass it to `resume` before the next run:

```ts
import { Agent, FileSessionStore } from "@mu-agent/mu";

const session = new FileSessionStore({ root: "./sessions" });

const first = new Agent({ session });
const { sessionId } = await first.run("Remember that my favorite city is Lisbon.");

const later = new Agent({ session });
const saved = await session.load(sessionId);
if (saved) later.resume(saved);
const { text } = await later.run("Which city is my favorite?");
```

`session.list()` returns the IDs of the saved sessions.

Passing a saved session's ID as `sessionId` to `new Agent` doesn't load it. The agent starts empty, and its first run fails with an error rather than replace the saved conversation. Use `sessionId` only to choose the ID of a new session.

## Set budgets

`budget` stops a run when it reaches a limit:

| Key | Limit |
|---|---|
| `maxTurns` | Model turns in one run |
| `maxCostUsd` | Cost in US dollars |
| `maxTokens` | Tokens |

The run ends with `reason` set to the limit it reached. Subagents count toward their parent's budget.

## Run the browser agent

```ts
import { createAgent } from "@mu-agent/mu";

const agent = await createAgent({
  profile: "browser",
  profileOptions: { browserProfile: "default", headless: false },
  onPermission: async (request) =>
    request.permission === "browser:commit" ? "deny" : "allow",
});

const result = await agent.run("Summarize my three most recent unread emails");
console.log(result.text);
await agent.shutdown();
```

`browser:commit` covers actions such as sending, buying and deleting. `profileOptions` takes the keys listed in [Browser agent settings](browser.md#settings), which override the `browser` section of `~/.mu/config.json`. The browser window stays open after `shutdown` unless you set `keepOpen: false`.
