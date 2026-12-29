# Mu

Mu is an open-source AI agent for your terminal. It comes with a coding agent, a browser agent, and a TypeScript SDK for building your own.

![Mu terminal interface](assets/demo.gif)

Run `mu` in a project to start a coding session, or `mu browser` to work in a browser. You can also run Mu from scripts, embed it in another application, or use its individual packages without the CLI.

[Documentation](packages/cli/docs/README.md) · [Quickstart](packages/cli/docs/quickstart.md) · [SDK](packages/cli/docs/sdk.md) · [Changelog](CHANGELOG.md)

## Install

```sh
# Linux x64 or macOS arm64
curl -fsSL https://raw.githubusercontent.com/Spandan7724/mu/main/scripts/install.sh | bash
```

```powershell
# Windows x64, in PowerShell
irm https://raw.githubusercontent.com/Spandan7724/mu/main/scripts/install.ps1 | iex
```

The standalone installer doesn't require Bun or Node.js. With Bun 1.3 or later, you can install Mu with:

```sh
bun install -g @mu-agent/mu
```

## Running Mu

```sh
mu                         # Interactive coding agent
mu --tui-mode inline       # Keep your terminal's normal scrollback
mu browser                 # Interactive browser agent
mu agents                  # Run several coding sessions side by side
mu -p "Explain this repo"  # Run a single prompt and print the result
mu --rpc                   # Control Mu over stdio
```

For your first session, run `mu` in your project directory. Use `/login` to connect a provider and `/model` to choose a model. Then describe a task.

By default, the coding agent can read and search your project. It asks before editing files or running shell commands, except for read-only inspection. With `-p`, Mu denies actions that would require approval.

[Permission rules](packages/cli/docs/permissions.md) apply inside Mu. They don't limit what a command can do once it runs. For operating system isolation, run Mu in a container or virtual machine.

## Working with Mu

### Terminal interface

Mu opens [fullscreen](packages/cli/docs/using-mu.md#fullscreen) by default. You can search the conversation, expand tool calls, and review changes side by side in a floating window.

Inline mode keeps the conversation in your terminal's normal scrollback. You can resume the same session in either view. To work on several tasks in the same project, open the [session dashboard](packages/cli/docs/several-sessions.md) with `mu agents`.

### Changes and checkpoints

Mu records the state of your workspace before each prompt. Open `/diff` in fullscreen to review the changes. Select a few lines and start typing to send feedback to the agent along with the relevant code.

| Command | Action |
|---|---|
| `/diff` | Review changes from the whole session or the last prompt |
| `/undo` | Restore checkpointed files and the conversation to before the last prompt |
| `/redo` | Reapply the most recent undo |
| `/fork` | Start a new session from an earlier prompt without losing the original |
| `/resume` | Continue a previous session |

Mu stores [checkpoints](packages/cli/docs/checkpoints.md) in a separate Git repository under `~/.mu/checkpoints`. It doesn't touch your project's commits, branches, or staging area.

### Subagents

Mu can delegate work to background agents while you continue the conversation. Each has its own context and history. You can open a worker's conversation, message it directly, or resume it after it finishes.

The coding profile includes three [subagents](packages/cli/docs/subagents.md):

| Subagent | Purpose |
|---|---|
| `task` | Delegate work or split independent tasks across agents |
| `counsel` | Get a second opinion on a plan, implementation, or difficult bug |
| `recall` | Search earlier project sessions when you explicitly ask for Recall |

### Browser agent

`mu browser` uses a Chrome-family browser installed on your machine. It can navigate pages, fill out forms, upload and download files, and work across multiple tabs in parallel.

Mu keeps a separate browser profile for logins and cookies. For sites that require an account, sign in first:

```sh
mu browser login
```

Close the window when you're done, then run `mu browser`. Later sessions reuse the same profile.

The [browser agent](packages/cli/docs/browser.md) is under active development.

## Customization

Mu reads project instructions from `AGENTS.md`. You can add a reusable prompt as a Markdown command or write a TypeScript extension to change how the agent works.

| Configuration | What you can do |
|---|---|
| [Providers](packages/cli/docs/providers.md) | Connect providers and configure models |
| [Instructions](packages/cli/docs/instructions.md) | Give Mu project-specific context and conventions |
| [Commands](packages/cli/docs/commands.md) | Define slash commands in Markdown |
| [Skills](packages/cli/docs/skills.md) | Load instructions for specific tasks |
| [MCP](packages/cli/docs/mcp.md) | Connect external tools and services |
| [Extensions](packages/cli/docs/extensions.md) | Register tools, providers, commands, UI renderers, and lifecycle hooks |

## Architecture

Mu separates the agent loop from the work an agent does. The core handles model calls, tool execution, permissions, sessions, and context management. It knows nothing about files, Git, or browsers. Those belong to profiles.

```mermaid
flowchart TD
    TUI[Terminal app] --> CLI[CLI runtime]
    Headless[Headless CLI] --> CLI
    RPC[RPC] --> CLI

    CLI --> Agent[Agent]
    SDK[TypeScript SDK] --> Agent

    Coding[Coding] --> Profiles
    Browser[Browser] --> Profiles
    Custom[Custom profiles] --> Profiles

    Profiles -.->|Configuration| Agent
    Extensions -.->|Tools and hooks| Agent

    Agent --> Core[Agent core]
    Core --> AI[Model providers]
```

A profile defines the tools, system prompts, permission defaults, commands, and UI renderers for a particular kind of agent. The coding and browser profiles use the same extension API available to custom profiles.

The terminal app, SDK, and RPC interface share a typed, serializable [event stream](packages/cli/docs/events.md). A tool call, for example, produces the same events whether you're watching it in the terminal or handling it in your own application.

[How Mu works](packages/cli/docs/how-mu-works.md)

## TypeScript SDK

The CLI uses the same SDK you can import in your own programs. With Bun 1.3 or later, install the package and set your [provider's API key](packages/cli/docs/providers.md) in the environment.

```sh
bun add @mu-agent/mu
```

```ts
import { createAgent } from "@mu-agent/mu";

const agent = await createAgent({
  profile: "coding",
  profileOptions: { root: process.cwd() },
  budget: { maxCostUsd: 2 },
});

try {
  const result = await agent.run("Explain how authentication works in this project");
  console.log(result.text);
} finally {
  await agent.shutdown();
}
```

Use `createAgent` to load an existing profile, or `new Agent()` to start with your own tools and instructions. The SDK supports streaming, structured output, persistent sessions, and token, cost, and turn budgets.

Without an `onPermission` callback, Mu denies tool calls that require approval. For scripts and CI, you can also use `mu -p` without writing TypeScript. Other languages can communicate with Mu over its JSON-lines RPC protocol.

[SDK](packages/cli/docs/sdk.md) · [Headless mode](packages/cli/docs/headless.md) · [RPC](packages/cli/docs/rpc.md)

## Packages

Mu's underlying libraries are published separately. You can use them to build an agent without installing the full application.

| Package | Description |
|---|---|
| [`@mu-agent/mu`](packages/cli/README.md) | CLI, SDK, and built-in profiles |
| [`@mu-agent/agent`](packages/agent/README.md) | Agent runtime, session stores, budgets, structured output, MCP, and subagents |
| [`@mu-agent/core`](packages/core/README.md) | Agent loop, events, tools, permissions, sessions, and context compaction |
| [`@mu-agent/ai`](packages/ai/README.md) | Provider clients, model catalog, streaming, retries, and usage tracking |
| [`@mu-agent/tui`](packages/tui/README.md) | Terminal UI library |

## Documentation

- [Getting started](packages/cli/docs/quickstart.md)
- [Using Mu](packages/cli/docs/using-mu.md)
- [Sessions](packages/cli/docs/sessions.md)
- [Configuration](packages/cli/docs/configuration.md)
- [Permissions](packages/cli/docs/permissions.md)
- [CLI reference](packages/cli/docs/cli.md)
- [Slash commands](packages/cli/docs/slash-commands.md)
- [Keyboard shortcuts](packages/cli/docs/keybindings.md)
- [All documentation](packages/cli/docs/README.md)

## Development

Development uses Bun 1.4.4, strict TypeScript, Biome and `bun test`.

```sh
bun install
bun run test:fast   # run tests excluding browser suites
bun run ci          # typecheck, lint, tests, kernel purity, layer identity, and docs links
bun run build       # dist/mu
bun run build:npm   # package CLI and SDK outputs
bun run verify:npm  # build and exercise an external SDK consumer
bun run pack:npm    # create the npm tarball in dist/
```

Cross-platform binaries:

```sh
bun run build:linux
bun run build:macos
bun run build:windows
```

## License

Mu is licensed under the [Apache License 2.0](LICENSE). See [NOTICE](NOTICE) for attribution requirements.
