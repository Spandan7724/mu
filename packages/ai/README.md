# @mu-agent/ai

Provider clients for building AI agents: Anthropic, OpenAI (Responses and ChatGPT plans),
Gemini, OpenAI-compatible servers, llama.cpp and more, behind one streaming interface. It
also carries the model catalog, retries, usage and cost, thinking levels, credential
resolution, SSE parsing and fetch record/replay for tests. No dependencies.

It is the lowest of the layers the [mu](https://github.com/Spandan7724/mu) agent is built
on, published for other agents. It sends requests and streams replies; running tools and
looping until the model is done is [`@mu-agent/core`](https://www.npmjs.com/package/@mu-agent/core)'s job.

## Install

```sh
npm install @mu-agent/ai
```

Runs on Node.js 22 or later and Bun 1.3 or later, as ES modules with TypeScript
declarations. Keep every `@mu-agent/*` package you install on the same version.

## Stream a reply

```ts
import { findModel, getProvider } from "@mu-agent/ai";

// Reads ANTHROPIC_API_KEY; pass `apiKey` or `getCredentials` in the options to supply it.
const model = findModel("anthropic/claude-sonnet-5");
if (!model) throw new Error("unknown model");

const stream = getProvider(model.provider).stream(model, {
  systemPrompt: [{ text: "Answer in one sentence." }],
  messages: [{ role: "user", content: [{ type: "text", text: "Why is the sky blue?" }], timestamp: Date.now() }],
});
for await (const event of stream) {
  if (event.type === "text_delta") process.stdout.write(event.delta);
}
const message = await stream.result();
console.log(`\n${message.usage.inputTokens} tokens in, ${message.usage.outputTokens} out`);
```

`stream()` returns at once. Iterate it for events as they arrive, or await `result()` for
the finished `AssistantMessage`: its `content` blocks (`text`, `thinking`, `toolCall`),
`usage` with `costUsd` computed from the catalog's pricing, and `stopReason`.

## Models and providers

A model reference is `provider/model-id`, such as `openai/gpt-5.5` or
`google/gemini-3-pro`. `findModel` also accepts a bare model ID and returns the first
match.

| Function | Use |
|---|---|
| `listModels()` | Every model in the catalog, with context window, output limit, modalities, thinking levels and pricing. |
| `refreshModels()` | Updates the catalog from [models.dev](https://models.dev). |
| `providerHasCredentials(provider)` | Whether the provider's API key variable is set. |
| `defaultModelRef()` | A sensible model for the first provider that has credentials. |
| `providerEnvVars(provider)` | The environment variables a provider reads its key from. |

Each provider reads its key from its usual variable, such as `OPENAI_API_KEY` or
`GEMINI_API_KEY`. To supply it yourself, pass `apiKey`, or `getCredentials` for a key or
OAuth token that can change between requests.

## Tool calls

Pass tool definitions with JSON Schema inputs. When the model calls a tool, the reply
ends with `stopReason: "toolUse"` and has `toolCall` blocks. Run them, add the results as
`toolResult` messages, and ask again:

```ts
import { type AiMessage, findModel, getProvider, type ToolSpec } from "@mu-agent/ai";

const clock: ToolSpec = {
  name: "clock",
  description: "The current time in an IANA time zone such as Asia/Tokyo.",
  inputSchema: {
    type: "object",
    properties: { timeZone: { type: "string" } },
    required: ["timeZone"],
  },
};

const model = findModel("anthropic/claude-sonnet-5");
if (!model) throw new Error("unknown model");
const provider = getProvider(model.provider);
const messages: AiMessage[] = [
  { role: "user", content: [{ type: "text", text: "What time is it in Tokyo?" }], timestamp: Date.now() },
];

while (true) {
  const reply = await provider.stream(model, { messages, tools: [clock] }).result();
  if (reply.stopReason === "error") throw new Error(reply.errorMessage);
  messages.push(reply);
  const calls = reply.content.filter((block) => block.type === "toolCall");
  if (calls.length === 0) break;
  for (const call of calls) {
    const timeZone = String(call.arguments.timeZone);
    messages.push({
      role: "toolResult",
      toolCallId: call.id,
      toolName: call.name,
      content: [{ type: "text", text: new Date().toLocaleTimeString("en-US", { timeZone }) }],
      isError: false,
      timestamp: Date.now(),
    });
  }
}
```

`runAgent` in `@mu-agent/core` runs this loop for you, with parallel tool calls,
permissions and abort.

## Errors

A failed request doesn't throw. The stream ends with an `error` event, and `result()`
resolves to a message with `stopReason: "error"`, an `errorMessage`, and an `errorKind`:
`auth`, `rate_limit`, `overloaded`, `context_too_long`, `bad_request`, `not_found`,
`network` or `api`. Missing credentials end the same way, with `errorKind: "auth"`.

Requests that fail with `rate_limit`, `overloaded` or `network` are retried with backoff
before the stream reports an error, twice by default. Set `maxRetries` in the options to change how many
times, and `onRetry` to hear about each retry.

## Request options

The third argument to `stream()` takes:

| Option | Use |
|---|---|
| `apiKey`, `getCredentials` | Credentials, instead of the environment variable. |
| `baseUrl`, `headers` | Send requests to another address, with extra headers. |
| `thinkingLevel` | How much the model reasons. `supportedThinkingLevels(model)` lists the levels the model accepts. |
| `maxTokens`, `temperature` | Output limit and sampling. |
| `signal` | An `AbortSignal`. Aborting ends the reply with `stopReason: "aborted"`. |
| `maxRetries`, `onRetry` | Retries for temporary failures. |
| `idleTimeoutMs` | How long the provider can stay silent, before or during a reply, before the request counts as dropped: five minutes by default. `0` waits without end, though on Node `fetch` still gives up after five minutes. |
| `replyTimeoutMs` | How long a reply can keep coming before it counts as runaway and fails with `network`. No limit unless set. |
| `fetch` | The `fetch` to use, for tests. |

## Your own server

Add a model that any OpenAI-compatible server serves, such as vLLM, LM Studio or
Ollama, and stream from it with the `openaiCompletions` client:

```ts
import { findModel, openaiCompletions, registerModels } from "@mu-agent/ai";

registerModels([
  {
    provider: "my-server",
    id: "qwen3-32b",
    api: "openai-completions",
    baseUrl: "http://localhost:8000/v1",
    contextWindow: 32_768,
    maxOutput: 8_192,
    modalities: ["text"],
    pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  },
]);

const model = findModel("my-server/qwen3-32b");
if (!model) throw new Error("unknown model");
const stream = openaiCompletions.stream(
  model,
  { messages: [{ role: "user", content: [{ type: "text", text: "Why is the sky blue?" }], timestamp: Date.now() }] },
  { apiKey: "unused" },
);
console.log((await stream.result()).content);
```

To make `getProvider("my-server")` work too, pass an object with an `id` and a `stream`
method to `registerProvider`. That is also how you add a provider with its own protocol.

## Tests without a network

`recordFetch()` wraps `fetch` and saves each request and response to a cassette. It keeps
no request headers, so API keys don't end up in the file. `replayFetch(cassette)` serves
the responses back in order; pass its `fetch` in the stream options and call
`assertExhausted()` at the end to check every recorded response was used.

## Stability

0.x: a breaking change comes in a minor release and is listed in the changelog. The
package's main entry is its API; `@mu-agent/ai/internal` is for mu's own packages and may
change in any release.

## The other layers

- [`@mu-agent/core`](https://www.npmjs.com/package/@mu-agent/core): the agent loop, events,
  tools, permissions, sessions and compaction.
- [`@mu-agent/agent`](https://www.npmjs.com/package/@mu-agent/agent): a ready `Agent` with
  session stores, budgets, structured output, MCP, skills and subagents.
- [`@mu-agent/tui`](https://www.npmjs.com/package/@mu-agent/tui): a terminal UI library.

Apache-2.0.
