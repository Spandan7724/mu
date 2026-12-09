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
(`@mu-agent/ai` and `@mu-agent/core` come with this one). Zod is a peer dependency: the
agent uses your project's copy, any 4.x from 4.4.3 on.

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

`run` resolves when the agent is done, with the final `text`, every message, the `usage`
and cost, why it stopped, and the `sessionId`. A run that breaks the budget stops with
`reason` set to the limit it hit.

## Stream events

`agent.stream(prompt)` runs the same way and yields typed events as they happen: text as
it arrives, tool calls starting and finishing, permission requests and usage. mu's
[event reference](https://github.com/Spandan7724/mu/blob/main/packages/cli/docs/events.md)
lists every type.

```ts
for await (const event of agent.stream("Delete the wifi note.")) {
  if (event.type === "message_update" && event.delta.kind === "text_delta") {
    process.stdout.write(event.delta.text);
  }
  if (event.type === "permission_asked") console.log(`\n[asked: ${event.request.description}]`);
}
```

`agent.subscribe(listener)` receives the same events for every run, and `agent.abort()`
stops the current one.

## Ask before a tool runs

`permissions` holds allow, ask and deny rules for tool calls, where `*` matches any
characters and the last matching rule wins. A call that a rule sets to ask goes to
`onPermission`, which answers allow or deny, with an optional message to the model:

```ts
const agent = new Agent({
  model: "anthropic/claude-sonnet-5",
  tools: [deleteNote],
  permissions: [{ permission: "delete_note", pattern: "*", action: "ask" }],
  onPermission: async (request) =>
    request.toolName === "delete_note"
      ? { outcome: "deny", message: "Notes are never deleted." }
      : "allow",
});
```

Without `onPermission`, every tool you register is allowed and a rule that asks is denied.

## Structured output

Pass a Zod schema as `output`, and `run` returns a validated `output` along with the text:

```ts
const Summary = z.object({ title: z.string(), tags: z.array(z.string()) });
const { output } = await agent.run("Summarize the note we discussed.", { output: Summary });
console.log(output.title, output.tags);
```

The model answers by calling a `structured_output` tool. If it never returns a valid value,
`run` throws a `StructuredOutputError`, whose `result` holds the run's result.

## Resume a session

With a session store, every run is saved under the agent's `sessionId`. Load the saved
tree and pass it to `resume` to continue the conversation in a new `Agent`:

```ts
const store = new FileSessionStore({ root: join(homedir(), ".notes-agent", "sessions") });
const saved = await store.load(sessionId);
const agent = new Agent({ model: "anthropic/claude-sonnet-5", session: store, sessionId });
if (saved) agent.resume(saved);
await agent.run("What did I ask about earlier?");
```

`store.list()` returns the saved session IDs. The files use mu's
[session file format](https://github.com/Spandan7724/mu/blob/main/packages/cli/docs/session-format.md).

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

Subagents, MCP servers, skills and the rest come as extensions. Register them on an
`ExtensionHost` and pass the host to the agent:

```ts
import { Agent, ExtensionHost, skillRoots, skillsExtension } from "@mu-agent/agent";

const extensions = new ExtensionHost();
await extensions.register(skillsExtension({ roots: skillRoots({ folder: ".notes-agent" }) }));
const agent = new Agent({ model: "anthropic/claude-sonnet-5", extensions });
```

| Export | Adds |
|---|---|
| `subagentsExtension` | Tools that hand a task to a child agent, in the foreground or the background. |
| `mcpExtension`, `loadMcpConfig` | Tools from MCP servers, configured in JSON files. |
| `skillsExtension`, `discoverSkills`, `skillRoots` | Skills: folders with a `SKILL.md` that the model loads when a task needs them. |
| `loadMarkdownCommands` | Slash commands written as Markdown prompt files. |
| `shellHooksExtension` | Shell commands that run before or after tool calls, when a prompt is sent, and when a run stops. |
| `loadExtensions` | Your own extensions, loaded from TypeScript or JavaScript files. |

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
