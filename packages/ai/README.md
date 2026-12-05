# @mu-agent/ai

Provider clients for building AI agents: Anthropic, OpenAI (Responses and ChatGPT plans),
Gemini, OpenAI-compatible servers, llama.cpp and more, behind one streaming interface. It
also carries the model catalog, retries, usage and cost, thinking levels, credential
resolution, SSE parsing and fetch record/replay for tests. No dependencies.

It is the lowest of the layers the [mu](https://github.com/Spandan7724/mu) agent is built
on, published for other agents.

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

`listModels()` lists the bundled catalog, `refreshModels()` updates it from
[models.dev](https://models.dev), `registerModels()` and `registerProvider()` add your own.
A failed request rejects with an `AiError`; check it with `isAiError(error)`, which also
recognises errors from another copy of this package.

## Tests without a network

`recordFetch` saves real HTTP exchanges to a cassette and `replayFetch` serves them back;
pass the replaying `fetch` in the stream options.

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
