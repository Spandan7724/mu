# How Mu works

Mu separates the agent from what the agent works on. The agent loop knows how to call a model, run tools, check permissions and keep a session, but nothing about files, Git or browsers. A profile supplies those: the coding profile adds file and shell tools, and the browser profile adds tabs, page reading and form filling.

## The agent loop

A run starts with your prompt. Mu sends the conversation to the model, and the model replies with text, tool calls or both. Mu checks each tool call against the permission rules, runs the allowed ones, and sends the results back to the model. The loop repeats until the model replies without tool calls, you stop it, or a budget runs out.

Tool calls that are safe to run together, such as several file reads, run in parallel. Calls that change state run one at a time.

## Profiles

A profile bundles what a kind of agent needs:

- tools
- system prompts, with variants for different model families
- permission modes and default rules
- how its tools appear in the app
- slash commands

`mu` loads the coding profile and `mu browser` loads the browser profile. The rest of Mu is the same for both. `--profile` loads a profile from a module path or package. A profile is built on the same API as [extensions](extensions.md), so anything a profile does, an extension can do too.

## One event stream

Everything that happens in a run is an event: streamed text, a tool call starting and ending, a permission request, a compaction. Each event can be serialized as JSON. The app, `mu -p --json`, [RPC mode](rpc.md), the [SDK's](sdk.md) `stream()` and the session files all receive the same events, so any of them can show everything that happened in a run.

## Context

What Mu sends to the model has two parts: a system prompt that stays the same for the whole session, and the conversation. Information that changes during a session, such as instruction files reloaded with `/reload` or output from background commands, goes into the conversation as new messages instead of changing the system prompt. Providers cache the unchanged beginning of a request, so keeping the system prompt fixed keeps those caches valid and lowers cost and latency.

When the conversation approaches the model's context window, Mu [compacts](sessions.md#compaction) it.

## Packages

Mu is a set of TypeScript packages, each depending only on the ones below it:

| Package | Contains |
|---|---|
| `@mu-agent/ai` | Provider clients, streaming, the model catalog, retries, and usage and cost tracking |
| `@mu-agent/core` | The agent loop, messages, events, permissions, sessions, compaction and the extension API |
| `@mu-agent/agent` | The `Agent` class with session stores, budgets, structured output, MCP, skills and subagents |
| `@mu-agent/tui` | A terminal UI library with no Mu-specific code |
| `@mu-agent/mu` | The `mu` command and the SDK, with the coding and browser profiles |

`@mu-agent/ai` and `@mu-agent/core` contain no code about files, directories or Git, and a check in Mu's CI rejects changes that add it. The coding profile holds all of that.

`@mu-agent/mu` is on npm. The four layer packages are prepared for release separately, so that other agents can be built on them, but they aren't on npm yet.
