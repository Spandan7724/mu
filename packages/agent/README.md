# @mu-agent/agent

A ready-to-use agent on [`@mu-agent/core`](https://www.npmjs.com/package/@mu-agent/core):
the `Agent` class with tools defined in a few lines of [Zod](https://zod.dev), memory and
JSONL file session stores, budgets, structured output, permission callbacks, subagents,
MCP servers, skills, Markdown commands, extension loading, shell hooks, account logins and
image input.

It is one of the layers the [mu](https://github.com/Spandan7724/mu) agent is built on,
published for other agents. Nothing in it is named after mu: you choose the prompt, and
every file it reads or writes is in a folder you pass.

## Install

```sh
npm install @mu-agent/agent zod
```

Runs on Node.js 22 or later and Bun 1.3 or later, as ES modules with TypeScript
declarations. Keep every `@mu-agent/*` package you install on the same version
(`@mu-agent/ai` and `@mu-agent/core` come with this one).

## An agent with a file session store

```ts
import { homedir } from "node:os";
import { join } from "node:path";
import { Agent, FileSessionStore, tool } from "@mu-agent/agent";
import { z } from "zod";

const notes = new Map<string, string>();

const saveNote = tool({
  name: "save_note",
  description: "Save a note under a short title, replacing any note with that title.",
  inputSchema: z.object({ title: z.string(), body: z.string() }),
  execute: async ({ title, body }) => {
    notes.set(title, body);
    return `saved ${title}`;
  },
});

export function notesAgent(options: ConstructorParameters<typeof Agent>[0] = {}) {
  return new Agent({
    model: "anthropic/claude-sonnet-5", // reads ANTHROPIC_API_KEY
    systemPrompt: "You keep the user's notes. Save what they ask you to remember.",
    tools: [saveNote],
    // Sessions are JSON lines under your own folder.
    session: new FileSessionStore({ root: join(homedir(), ".notes-agent", "sessions") }),
    budget: { maxCostUsd: 0.5 },
    ...options,
  });
}

const result = await notesAgent().run("Remember that the wifi password is hunter2.");
console.log(result.text, result.sessionId);
```

`agent.stream(prompt)` yields the same typed events as it runs. `run(prompt, { output })`
returns a Zod-validated `output`. Without `onPermission`, every tool you register is
allowed and a rule that asks is denied.

## An offline test

`FakeProvider` from `@mu-agent/core/testing` streams scripted turns, so the agent runs
without a model or a network:

```ts
import { MemorySessionStore } from "@mu-agent/agent";
import { FakeProvider, fakeModel } from "@mu-agent/core/testing";

const provider = new FakeProvider([
  { content: [{ type: "toolCall", id: "1", name: "save_note", arguments: { title: "wifi", body: "hunter2" } }] },
  { content: [{ type: "text", text: "Saved." }] },
]);
const agent = notesAgent({ provider, model: fakeModel, session: new MemorySessionStore() });
const result = await agent.run("Remember the wifi password: hunter2");
console.assert(result.text === "Saved." && notes.get("wifi") === "hunter2");
```

## Files and identity come from you

Helpers that read or write files take your locations and have no defaults:
`FileSessionStore({ root })`, `createCredentialResolver({ authFile })`, `folder` (your
application's folder name, such as `.notes-agent`) on `skillRoots`, `loadMarkdownCommands`,
`loadMcpConfig` and `loadExtensions`, and `cacheDir` on `mcpExtension`. Logins
(`loginOpenAI` and the others) take an `app` whose name is shown on the sign-in page and
sent to the provider; `mcpExtension` takes the `client` name it gives MCP servers.

## Extensions

An extension receives everything it needs in the API passed to its `activate` function:
register tools, commands and providers there. Do not import your own copy of
`@mu-agent/core` or `@mu-agent/ai` inside an extension that another program loads: a second
copy shares no classes or registries with the host's, and prints a warning naming both
versions.

## Stability

0.x: a breaking change comes in a minor release and is listed in the changelog. The
package's main entry is its API; `@mu-agent/agent/internal` is for mu's own packages and
may change in any release.

## The other layers

- [`@mu-agent/ai`](https://www.npmjs.com/package/@mu-agent/ai): provider clients, models,
  retries, usage and cost.
- [`@mu-agent/core`](https://www.npmjs.com/package/@mu-agent/core): the agent loop, events,
  tools, permissions, sessions and compaction.
- [`@mu-agent/tui`](https://www.npmjs.com/package/@mu-agent/tui): a terminal UI library.

Apache-2.0.
