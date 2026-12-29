# @mu-agent/mu

The CLI and TypeScript SDK distribution of [Mu](https://github.com/Spandan7724/mu), an
extensible AI agent with a built-in coding profile.

The package provides:

- the `mu` interactive terminal application;
- headless and NDJSON RPC modes;
- the public `Agent` and `createAgent` TypeScript APIs;
- the coding profile, TUI, extensions, MCP support, and a platform-specific ripgrep
  sidecar.

This package requires Bun 1.3 or later at runtime.

## Install the CLI

```sh
npm install -g @mu-agent/mu
# or
bun install -g @mu-agent/mu

mu
```

Run `/login` to configure a provider account or API key, then `/model` to select a model.
Environment variables such as `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, and `GEMINI_API_KEY`
also work.

```sh
mu                                  # interactive TUI
mu -p "fix the failing test"        # one-shot result
mu -p "review this patch" --json    # JSON event stream
mu --resume <session-id>            # resume a session
mu --rpc                            # NDJSON operations in, events out
mu agents                           # manage several sessions
```

Run `mu --help` for all flags. Global npm and Bun installs can update or remove themselves:

```sh
mu self update
mu self uninstall
```

Native, runtime-free installers and release archives are documented in the
[project README](https://github.com/Spandan7724/mu#install).

## Coding agent

The CLI loads the coding profile by default. It includes:

- `read`, `ls`, `edit`, and `write` file tools;
- foreground and PTY-backed background shell commands;
- repository search with `rg` and `rg --files`;
- read-before-write checks and diff previews for approvals;
- shadow-git workspace checkpoints with `/undo`, `/redo`, `/fork`, and `/diff`;
- durable sessions, automatic context compaction, and Markdown transcript export;
- managed `task` delegation when you ask for subagents, and coding-specific `counsel` and
  `recall` subagents.

Explicitly ask **“Ask Recall why we rejected SQLite”** to investigate retained project
sessions, including compacted history and alternate branches. Recall has only read-only
history tools, no workspace or network tools, and cites session/entry references. It runs on
the current model at `low` reasoning unless pinned under `/subagents`. Explicit-only
invocation is a parent-model instruction, not a classifier or runtime authorization gate.
Separate project directories, including other clones/worktrees, are not automatically joined.

The default permission mode allows inspection and asks before file changes or commands.
Use `/permissions` or `--permission-mode` to choose `default`, `accept-edits`,
`plan-readonly`, or `yolo`. These are permission rules, not an OS sandbox.

CLI sessions are scoped to the current project and stored under `~/.mu/sessions`.
Checkpoints are stored under `~/.mu/checkpoints` and do not add commits or refs to the
user's repository.

### Interactive commands

| Command | Purpose |
|---|---|
| `/login`, `/logout` | Add or remove credentials stored by Mu |
| `/model` | Select the model, then its reasoning level; during a run, only the level |
| `/thinking [level]` | Set the active model's reasoning level; bare, it lists the levels |
| `/show-thinking [on\|off]` | Show thinking live and in review, or hide it everywhere; display only, what the model is sent is unchanged |
| `/permissions` | Change the current permission mode |
| `/resume`, `/new`, `/rename` | Open, create, or name conversations |
| `/compact [focus]` | Compact the active model context |
| `/undo`, `/redo`, `/fork`, `/diff` | Navigate the session and workspace history |
| `/copy` | Copy the last answer to the clipboard as Markdown |
| `/export [path.md]` | Export the complete active branch |
| `/btw [question]` | Open an ephemeral read-only side conversation |
| `/skills` | List skills and set each on, manual or off |
| `/instructions [reload]`, `/reload` | Inspect or reload repository instructions |
| `/subagents` | List subagents, the model and reasoning level each runs on, and how to invoke them; choose a different model or level for any of them (coding profile) |
| `/cost` | Show spend by source and model, and what fills the context |
| `/keybindings` | Show Mu-specific keyboard controls |

During a run, Enter queues your message for after the run and Tab sends it into the
current run; with an empty draft, Tab sends the newest queued message. `Ctrl+O` opens
or closes all calls and thinking blocks (with `--tui-mode inline`, it opens transcript
review, where Enter opens a tool row or a `›` thinking row to its full text);
`Alt+T` collapses everything opened, `Shift+Tab` cycles permission modes, and a leading `!`
runs a command directly without a model call. Direct shell commands are still recorded as
session context.

## Providers

Account sign-in is available for OpenAI Codex/ChatGPT, GitHub Copilot, Kimi Code,
OpenRouter, and xAI. API-key routes include Anthropic, OpenAI, Google, Inception Labs,
Z.AI Coding Plan, Qwen Token Plan, and providers supported by Mu's shared OpenAI-compatible
and Gemini-compatible transports. Anthropic subscription OAuth is not supported.

OpenAI API-key models use the `openai/*` namespace. ChatGPT-plan models use
`openai-codex/*`; the credentials are separate and may coexist. Both routes receive
provider-hosted web search automatically. Other providers currently run without web
search.

For Inception Labs, use `/login` → API key → Inception Labs or set `INCEPTION_API_KEY`,
then run `mu --model inception/mercury-3`. Mercury 2.5 and Mercury 2 are also supported;
`/thinking` selects `instant`, `low`, `medium`, or `high` reasoning.

A local `llama-server` is discovered at `http://127.0.0.1:8000` and exposed as
`llama-cpp/<alias>`. Set `LLAMA_CPP_BASE_URL` or `LLAMA_CPP_API_KEY` when needed.

## Project instructions and extensions

The coding profile loads instructions from `~/.mu/AGENTS.md` and the active project,
stopping at its configured root marker (`.git` by default). It supports
`AGENTS.override.md`, `AGENTS.md`, configured fallback names such as `CLAUDE.md`,
`.mu/rules/`, `.claude/rules/`, conditional `paths` frontmatter, and scoped `@file`
imports.

Instruction settings can be placed in `~/.mu/config.json` or `.mu/config.json`. Project
values override user values.

```json
{
  "instructions": {
    "enabled": true,
    "fallbackFilenames": [".mu/AGENTS.md", "CLAUDE.md"],
    "projectRootMarkers": [".git"],
    "imports": true,
    "claudeRules": true
  }
}
```

The CLI also discovers:

- TypeScript extensions in `~/.mu/extensions` and `.mu/extensions`;
- Markdown slash commands in `~/.mu/commands` and `.mu/commands`;
- skills in `.mu/skills`, `.agents/skills`, `.claude/skills`, `.codex/skills` and
  `.opencode/skills` (project and home);
- MCP servers from user and project `.mu/config.json`, and those configured for Claude Code,
  Codex, Cursor, opencode, Gemini and VS Code.

An extension gets everything it needs from the API passed to its `activate` function. Do
not import your own copy of `@mu-agent/core` or another `@mu-agent/*` layer in it: a second
copy shares no classes or registries with Mu's, and Mu prints a warning naming both versions.

```json
{
  "mcpServers": {
    "docs": {
      "command": "bunx",
      "args": ["-y", "your-mcp-server"],
      "env": { "SERVER_TOKEN": "${DOCS_TOKEN}" }
    }
  }
}
```

The model opens a server to see its tools and calls them through `mcp_call`, which uses the
same permission, event, and abort paths as local tools. Project-defined servers need
`/mcp approve <name>`; `/mcp` and `/skills` show what was found.

## TypeScript SDK

Install the package in a Bun project:

```sh
bun add @mu-agent/mu
```

### Low-level agent

`new Agent()` is domain-neutral. It uses an in-memory session store and has no tools or
extensions unless they are supplied by the caller.

```ts
import { Agent } from "@mu-agent/mu";

const agent = new Agent({
  model: "anthropic/claude-sonnet-5",
  budget: { maxTurns: 8, maxCostUsd: 1 },
});

const result = await agent.run("Summarize the design trade-offs");
console.log(result.text);
console.log(result.reason, result.usage);
```

### Coding agent

`createAgent()` adds managed `task` delegation. With `profile: "coding"`, it also loads
the shipped coding tools, project instructions, permissions, checkpoints, background
runtime, and `counsel`/`recall` specialists. Recall can access only history in the
configured session store; SDK agents use an in-memory store by default.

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

### Browser agent

`profile: "browser"` drives a real Chrome-family browser over the Chrome DevTools Protocol:
mu's own persistent profile (`~/.mu/browser/profiles/<name>`, sign in once with
`mu browser login`) or any endpoint via `cdpUrl`. Actions that send, buy, delete, publish
or change account settings, typing into password fields, uploads and page scripts go
through `onPermission`; page content is treated as untrusted data.

```ts
import { createAgent } from "@mu-agent/mu";

const agent = await createAgent({
  profile: "browser",
  profileOptions: { browserProfile: "default", headless: false },
  onPermission: async (request) => (request.permission === "browser:commit" ? "deny" : "allow"),
});

const result = await agent.run("Summarize my three most recent unread emails");
console.log(result.text);
await agent.shutdown(); // the browser window stays open unless keepOpen: false
```

Options: `browserProfile`, `connect` (`managed` | `cdp`), `cdpUrl`, `executable`,
`channel`, `headless`, `hidden`, `vision` (`auto` | `on` | `off`), `viewport`, `keepOpen`,
`downloadsDir`, `allowedHosts`, `blockedHosts`. The same keys are read from the `browser`
section of `~/.mu/config.json`; explicit options win. `keepOpen` defaults to `true` for a
visible window and `false` for a headless browser.

### Custom tools

Tools use Zod schemas. Arguments are validated before `execute`, and the schema is
converted to JSON Schema for providers.

```ts
import { Agent, tool } from "@mu-agent/mu";
import { z } from "zod";

const add = tool({
  name: "add",
  description: "Add two numbers",
  inputSchema: z.object({ a: z.number(), b: z.number() }),
  execute: ({ a, b }) => String(a + b),
});

const agent = new Agent({ tools: [add] });
const result = await agent.run("What is 17 + 25?");
console.log(result.text);
```

`Agent` also supports:

- `stream()` for the same serializable event stream used by the TUI and RPC;
- Zod-validated structured output through `run(prompt, { output: schema })`;
- permission callbacks and layered permission rules;
- model, turn, token, and cost budgets;
- custom providers and models;
- `MemorySessionStore`, `FileSessionStore`, and caller-defined session stores;
- extensions, shell hooks, skills, MCP, child agents, and transcript serialization.

### Lower layers

For a product built on Mu rather than as a Mu profile, the layers under the SDK are their
own packages. This package depends on all four at its own version and re-exports
`@mu-agent/agent`; keep every `@mu-agent/*` package you install on one version.

- [`@mu-agent/ai`](https://www.npmjs.com/package/@mu-agent/ai): provider clients, model catalog, retries, usage and cost.
- [`@mu-agent/core`](https://www.npmjs.com/package/@mu-agent/core): the agent loop, events, tools, permissions, sessions and compaction.
- [`@mu-agent/agent`](https://www.npmjs.com/package/@mu-agent/agent): `Agent` with session stores, budgets, structured output, MCP, skills and subagents.
- [`@mu-agent/tui`](https://www.npmjs.com/package/@mu-agent/tui): the terminal UI library.

SDK helpers that read or write files require the caller's locations and never default
to `.mu`: `folder` on `loadMarkdownCommands`, `loadMcpConfig`, `skillRoots` and
`loadExtensions`, `root` on `FileSessionStore`, `authFile` on `createCredentialResolver`
and the login functions, `cacheDir` on `mcpExtension`.

See the [project README](https://github.com/Spandan7724/mu#typescript-sdk) and
[source](https://github.com/Spandan7724/mu) for the complete project overview.

## License

Apache-2.0. See NOTICE for attribution requirements.
