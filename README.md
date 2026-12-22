# Mu

Mu is an AI agent for the terminal and for TypeScript programs. `mu` starts a coding agent that reads, searches and edits the project you run it in, runs shell commands and background processes, and checkpoints each prompt so `/undo` can restore your files. `mu browser` starts a browser agent that drives a Chrome-family browser installed on your machine.

![Mu terminal interface](assets/demo.gif)

You can use the same agent three ways:

- `mu` opens the interactive app [fullscreen](packages/cli/docs/using-mu.md#fullscreen), with mouse controls, floating windows and search in the conversation. Run `mu --tui-mode inline` to use your terminal's normal screen and scrollback.
- `mu -p` and `mu --rpc`: one-shot runs for scripts and CI, and a JSON-lines protocol for other programs.
- `@mu-agent/mu`: a TypeScript SDK.

## Install

```sh
# Linux x64 or macOS arm64
curl -fsSL https://raw.githubusercontent.com/Spandan7724/mu/main/scripts/install.sh | bash
```

```powershell
# Windows x64, in PowerShell
irm https://raw.githubusercontent.com/Spandan7724/mu/main/scripts/install.ps1 | iex
```

The installer doesn't need Bun or Node.js. With Bun 1.3 or later, you can run `bun install -g @mu-agent/mu` instead.

## Get started

```sh
cd path/to/your-project
mu
```

Type `/login` to connect a provider account or API key, `/model` to choose a model, and then describe a task. Mu reads files freely and asks before it edits a file or runs a command.

The [quickstart](packages/cli/docs/quickstart.md) walks through the first session.

## Documentation

The [documentation](packages/cli/docs/README.md) covers:

- Using the coding agent: [the app](packages/cli/docs/using-mu.md), [permissions](packages/cli/docs/permissions.md), [checkpoints](packages/cli/docs/checkpoints.md), [sessions](packages/cli/docs/sessions.md) and [subagents](packages/cli/docs/subagents.md).
- The [browser agent](packages/cli/docs/browser.md).
- Configuration: [providers and models](packages/cli/docs/providers.md), [project instructions](packages/cli/docs/instructions.md), [Markdown commands](packages/cli/docs/commands.md), [skills](packages/cli/docs/skills.md), [MCP servers](packages/cli/docs/mcp.md) and [extensions](packages/cli/docs/extensions.md).
- Automation: [headless runs](packages/cli/docs/headless.md), the [TypeScript SDK](packages/cli/docs/sdk.md) and [RPC mode](packages/cli/docs/rpc.md).
- Reference: the [CLI](packages/cli/docs/cli.md), [slash commands](packages/cli/docs/slash-commands.md), [keybindings](packages/cli/docs/keybindings.md), [configuration files](packages/cli/docs/configuration.md), [environment variables](packages/cli/docs/environment.md), [event types](packages/cli/docs/events.md) and the [session file format](packages/cli/docs/session-format.md).

Mu's permission checks are rules inside Mu, not an operating system sandbox. Read [Permissions](packages/cli/docs/permissions.md) before you run Mu unattended.

## Packages

Mu is built from layers that are being prepared for release as separate packages, for agents built on Mu rather than as a Mu profile.

- [`@mu-agent/ai`](packages/ai/README.md): provider clients, the model catalog, retries, and usage and cost.
- [`@mu-agent/core`](packages/core/README.md): the agent loop, events, tools, permissions, sessions and compaction.
- [`@mu-agent/agent`](packages/agent/README.md): `Agent` with session stores, budgets, structured output, MCP, skills and subagents.
- [`@mu-agent/tui`](packages/tui/README.md): a terminal UI library.

[How Mu works](packages/cli/docs/how-mu-works.md) explains how the layers and profiles fit together.

## Development

Development uses Bun 1.5.0, strict TypeScript, Biome and `bun test`.

```sh
bun install
bun run ci          # typecheck, lint, tests, kernel-purity and layer-identity checks
bun run build       # dist/mu
bun run build:npm   # package CLI and SDK outputs
bun run verify:npm  # build and exercise an external SDK consumer
bun run pack:npm    # create the npm tarball in dist/
```

Standalone builds use Bun’s ahead-of-time compiler. The build bundles the documentation first and keeps runtime imports enabled for extensions. Build each release binary on its matching platform.

```sh
bun run build:linux
bun run build:macos
bun run build:windows
```

For the previous JIT build or to cross-compile, append `--jit` to the build command, for example `bun run build:windows --jit`. The npm packages still ship JavaScript.

Mu is licensed under the [Apache License 2.0](LICENSE). See [NOTICE](NOTICE) for attribution requirements.
