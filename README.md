# Mu

Mu is an extensible AI agent for the terminal and TypeScript. Its default coding profile
provides repository inspection, file editing, shell commands, background processes,
permissions, checkpoints, and managed subagents; `mu browser` starts a browser profile that
drives your installed Chrome. The underlying agent kernel is
domain-neutral: tools, prompts, permissions, commands, and TUI renderers are supplied by
profiles and extensions.

![Mu terminal interface](assets/demo.gif)

The same agent is available through three surfaces:

- `mu` — interactive terminal UI
- `mu -p` and `mu --rpc` — one-shot and NDJSON interfaces
- `@mu-agent/mu` — TypeScript SDK

## Install

The release installers and native archives include a pinned ripgrep binary. Native installs
do not require Bun.

```sh
# Linux x64 or macOS arm64
curl -fsSL https://raw.githubusercontent.com/Spandan7724/mu/main/scripts/install.sh | bash

# Windows x64 (PowerShell)
irm https://raw.githubusercontent.com/Spandan7724/mu/main/scripts/install.ps1 | iex
```

You can also install the CLI and SDK package with npm or Bun. This distribution runs on
Bun 1.3 or later.

```sh
npm install -g @mu-agent/mu
# or
bun install -g @mu-agent/mu
```

Native archives for Linux x64, macOS arm64, and Windows x64 are available on the
[releases page](https://github.com/Spandan7724/mu/releases). Bare single-file release
binaries do not include ripgrep; Mu uses `rg` from `PATH` when available.

Update or remove a recognized global installation with:

```sh
mu self update
mu self uninstall
mu self uninstall --purge  # also removes ~/.mu data
```

## Getting started

Start the interactive app, then run `/login` to configure an account or API key and
`/model` to choose among models available to those credentials.

```sh
mu
```

Common non-interactive forms:

```sh
mu -p "explain the failing tests"       # print one result
mu -p "review this change" --json       # stream JSON events
mu --resume <session-id>                # resume interactively
mu --resume <session-id> -p "continue" # resume headlessly
mu --rpc                                # NDJSON operations in, events out
```

Useful options include:

```text
--model <provider/model>       select a model
--profile <name>               load a profile (default: coding)
--max-turns <n>                set a turn budget
--max-cost <usd>               set a cost budget
--permission-mode <mode>       default | accept-edits | plan-readonly | yolo
                               (the app otherwise starts in the last mode you chose, except yolo)
--no-instructions              disable instruction loading for this run
--no-checkpoints               turn off /undo, /redo and /diff for this run
```

Run `mu --help` for the complete CLI reference.

## Authentication and models

`/login` stores provider-scoped credentials in `~/.mu/auth.json`. Account sign-in is
available for OpenAI Codex/ChatGPT, GitHub Copilot, Kimi Code, OpenRouter, and xAI. Direct
API-key routes include Anthropic, OpenAI, Google, Inception Labs, Z.AI Coding Plan,
Qwen Token Plan, and other providers supported by the built-in transport catalog.
Anthropic subscription OAuth is not supported.

Environment variables such as `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, and `GEMINI_API_KEY`
can be used instead for unattended runs. `/logout` removes only credentials saved by Mu;
it does not change environment variables.

OpenAI API-key (`openai/*`) and ChatGPT-plan (`openai-codex/*`) models use separate
credentials and can coexist. Both routes receive OpenAI's hosted web-search tool
automatically. Other providers currently run without web search.

### Inception Labs

Run `/login` → API key → Inception Labs, or set `INCEPTION_API_KEY` for unattended runs:

```sh
export INCEPTION_API_KEY="your-api-key"
mu --model inception/mercury-3
```

Mercury 3 is the default; Mercury 2.5 and Mercury 2 are also bundled. Mu refreshes
available chat/tool models and pricing from Inception's API. Reasoning levels are
`instant`, `low`, `medium`, and `high` (`/model` or `/thinking`).

### Local llama.cpp models

Mu discovers the model loaded by `llama-server` at `http://127.0.0.1:8000` and exposes it
as `llama-cpp/<alias>`:

```sh
./build/bin/llama-server \
  -hf ornith-ai/Ornith-1.5-9B-GGUF:Q4_K_M \
  --alias ornith-1.5-9b \
  --host 127.0.0.1 \
  --port 8000 \
  --jinja

mu --model llama-cpp/ornith-1.5-9b
```

Set `LLAMA_CPP_BASE_URL` for another address and `LLAMA_CPP_API_KEY` for a protected
server. Tool use depends on the loaded model and chat template; `--jinja` is normally
required.

## Coding profile

The default profile provides:

- file reads, directory listing, exact multi-edit writes, and new-file creation;
- foreground and PTY-backed background shell commands;
- repository search with `rg` and `rg --files` through the shell tool;
- per-call permission checks with proposed diffs for file changes;
- one shadow-git checkpoint per user turn, without committing to or changing the user's
  Git repository;
- `/undo`, `/redo`, `/fork`, and `/diff` over the session and its workspace changes;
- durable JSONL session trees, transcript export, and context compaction;
- managed `task` delegation when you ask for subagents, plus coding-specific `counsel` and
  `recall` subagents.

Run `/subagents` for a brief description of each subagent, the model and reasoning level it
runs on, and an example of how to invoke it. Every subagent uses your current model by
default: `task` at your reasoning level, `recall` at `low`, and `counsel` one
level above yours (at least `high`, at most `xhigh`). The editor that opens under the list
sets a different model (any provider you are logged into or have a key for) and/or level
for `task`, `counsel` or `recall`. Choices apply to the coding profile and are
saved in `~/.mu/config.json`:

```json
"subagents": {
  "coding": {
    "task": { "model": "openai-codex/gpt-5.6-terra" },
    "counsel": { "model": "openai-codex/gpt-6-astra", "thinking": "xhigh" }
  }
}
```

You can also name a model or level for a single request, for example **“launch 3 subagents
to survey the codebase and use terra at low reasoning for them”**. Mu matches the name
against the models you can use. If several match (the same model from more than one
provider you are logged into, or several versions such as “sol”), the agent asks which one
and at what reasoning level; a misspelling gets a “did you mean …?”. Nothing starts until
you answer, and it never runs on a model you did not choose.

Ask explicitly, for example **“Ask Recall why we rejected SQLite”**, to investigate
retained sessions and branches from this project. Recall reads recorded history, not the
workspace, and returns session/entry citations. Its explicit-only invocation policy is an
instruction to the parent model, not a separate classifier or authorization gate.
Other projects and separate clones/worktrees are not automatically included. SDK agents
can recall only history available in their configured session store (in-memory by default).

Read-only operations are allowed by default. File changes and commands are checked by the
coding profile's permission rules. `/permissions` changes the mode for the current process;
an “always allow” response stores an exact project rule. `--permission-mode yolo` and
`--allow-all` remove Mu's permission prompts but do not provide an OS sandbox.

Checkpoints are stored separately under `~/.mu/checkpoints`. They include tracked,
untracked, and ignored workspace files while excluding repository metadata and Mu's own
`.mu` state. To skip them entirely (lowest latency, no `/undo`, `/redo` or `/diff`), pass
`--no-checkpoints` or set `"checkpoints": { "enabled": false }` in `.mu/config.json` or
`~/.mu/config.json`.

### Sessions and compaction

CLI sessions are stored by profile scope under `~/.mu/sessions`. They are append-only JSONL
trees, so forks, undo, and compaction add entries rather than rewriting history.

- `/resume` opens a saved conversation; `/rename` gives it a stable label.
- `/new` starts a clean conversation without deleting the previous one.
- `/export [path.md]` writes the complete active branch, including turns older than a
  compaction boundary.
- `/compact [focus]` compacts immediately. Mu also compacts automatically before the active
  model's context fills, reserving response space, and retries once after a context-overflow error.
- `/fork` starts a new session from before an earlier prompt, or from here; the original
  is untouched.
- `/btw [question]` opens an ephemeral read-only side conversation using the current
  context as reference. It can read and inspect but never asks for more, and has no skills,
  MCP or subagents. It is not saved or merged back into the main session.

Compaction builds a bounded, incremental handoff from retiring conversation text, guided by
recent work. It preserves active constraints, decisions, outcomes and decisive evidence. The
latest user request and current project instructions stay verbatim; large recent tool results
can be condensed while keeping their call/result pairs. Original session messages remain in
the journal. No history-retrieval tools are required.

Cheap cleanup removes exact duplicate tool text and superseded instruction snapshots.
Transient tool images expire after three subsequent model responses by default; image
pressure can expire already-observed images sooner. User reference images are pinned by
default, and `evictable: false` pins a tool image. SDK callers can configure
`imageRetentionTurns` and `imageBudgetTokens`; custom injected snapshots can use
`retention: { key: "instructions" }` to preserve the latest version verbatim.
If protected content cannot fit, compaction fails without installing an incomplete handoff.
Summarization remains lossy; the journal preserves older evidence but automatic recall for a
new task is outside this policy.

### Interactive controls

The TUI keeps a typed transcript in the terminal's primary buffer and renders Markdown,
diffs, tool activity, approvals, and live background output. Notable controls are:

| Input | Action |
|---|---|
| `Ctrl+O` | Review the transcript and expand tool activity |
| `Alt+T` | Collapse all expanded tool activity |
| `Shift+Tab` | Cycle permission modes |
| `Enter` during a run | Queue the message for after the run |
| `Tab` during a run | Send now: the draft, or with an empty draft the newest queued message |
| `Esc` during a run | Interrupt; queued messages return to the composer |
| `Alt+Up` | Withdraw the newest queued input for editing |
| `Ctrl+J` | Insert a newline |
| `!command` | Run a user-authored shell command without a model call |
| `Ctrl+B` | Switch between main and `/btw` conversations |

Run `/keybindings` in the TUI for the current list.

## Browser profile

`mu browser` starts the same app with the browser profile, which drives a Chrome-family
browser already installed on your machine over the Chrome DevTools Protocol. It ships in
the same package but stays inert: coding sessions never load its tools, and nothing
launches or writes browser state until a browser session uses it.

```sh
mu browser login [url]    # sign in to sites once in mu's own Chrome profile
mu browser                # start a browser session
mu browser -p "find the cheapest flight to Lisbon next Friday" --permission-mode autonomous
mu browser status         # browser binary, profile, and whether it is running
mu browser close          # close the managed browser left open by earlier runs
```

The browser runs on mu's persistent profile under `~/.mu/browser/profiles/<name>`
(`--browser-profile <name>`), or on any existing browser through `--cdp <url>`;
`--headless` hides the window. A visible window stays open after mu exits so the next run
can pick it up; a headless browser closes with mu. Page content is treated as untrusted data. Permission modes
are `default` (asks before sending, buying, deleting, publishing, or changing account
settings), `supervised`, `read-only`, and `autonomous`. When a site needs you, for
example to sign in or solve a check, the agent hands the window to you and continues once
the page moves on or you reply.

On Hyprland, a window on a hidden workspace stops drawing, and pages that render on an
animation frame (Gmail's message list, for example) stall. mu restarts drawing before it
reads the page, which adds about 0.1–0.5 s each time. To keep the window drawing instead,
add a `render_unfocused` rule for the browser's window class (`google-chrome` for Chrome;
`hyprctl clients` shows the class of other browsers):

```lua
hl.window_rule({ name = "mu-browser", match = { class = "^google-chrome$" }, render_unfocused = true })
```

Other platforms need no setup.

## Instructions, extensions, skills, and MCP

The coding profile reads project instructions from `AGENTS.md` and compatible fallback
files, stopping at the nearest configured project root. It supports
`AGENTS.override.md`, `.mu/rules/`, `.claude/rules/`, conditional `paths` frontmatter, and
scoped `@file` imports. Global instructions live under `~/.mu`; project configuration lives
under `.mu/`.

Use `/instructions` to inspect loaded sources, `/instructions reload` or `/reload` to
rescan them, and `--no-instructions` to disable loading for one invocation.

Mu also loads:

- TypeScript extensions from `~/.mu/extensions` and `.mu/extensions`;
- Markdown commands from `~/.mu/commands` and `.mu/commands`;
- skills, including those installed for other agents;
- MCP servers from `.mu/config.json` and from other agents' configs.

An extension gets everything it needs from the API passed to its `activate` function. Do
not import your own copy of `@mu-agent/core` or another `@mu-agent/*` layer in it: a second
copy shares no classes or registries with Mu's, and Mu prints a warning naming both versions.

### Skills

A skill is a folder with a `SKILL.md` (YAML frontmatter with `name` and `description`).
Mu looks in `.mu/skills`, `.agents/skills`, `.claude/skills`, `.codex/skills` and
`.opencode/skills` in every directory from the working directory up to the repository root,
then in the same folders under your home (`~/.config/opencode/skills` for opencode). Skills
installed with `npx skills add <repo>` are found without extra setup.

The model sees each skill's name and description and loads the full instructions when a
task matches. Run a skill yourself with `/<skill-name> [request]`, or mention it as
`$skill-name` in a message (`mu -p "/skill-name …"` works too). Only what you typed shows
in the conversation; the skill's instructions go to the model alongside it. `/skills` lists
what was found and where, and sets each skill on, manual (only when you invoke it) or off;
choices are saved by name in `~/.mu/config.json`. `allowed-tools` in
frontmatter is shown but never pre-approves anything.

### MCP

```json
{
  "mcpServers": {
    "docs": { "command": "bunx", "args": ["-y", "your-mcp-server"], "env": { "TOKEN": "${DOCS_TOKEN}" } },
    "linear": { "url": "https://mcp.linear.app/mcp", "headers": { "Authorization": "Bearer ${LINEAR_TOKEN}" } }
  }
}
```

Entries take `command`/`args`/`env`/`cwd` (stdio) or `url`/`headers` (`"type": "sse"` for
the older transport), plus `enabled`, `description`, `includeTools`, `excludeTools`,
`startupTimeoutMs`, `toolTimeoutMs` and `exposure`. `${VAR}` expands from the environment.
Mu also reads servers configured for Claude Code, Codex, Cursor, opencode, Gemini and VS
Code; an entry in `~/.mu/config.json` with only those settings (for example
`{ "enabled": false }`) adjusts a server defined elsewhere.

The model sees one line per server. It opens a server to get its tool signatures (large
servers list their tool names, and the model asks for the signatures it needs), then calls
tools through `mcp_call`, which asks permission as `mcp_call: <server>/<tool>`. Servers start
on first use. A server defined by the project (`.mcp.json`, `.mu/config.json`, …) runs only
after you approve it with `/mcp approve <name>`. `/mcp` lists servers and their state;
`/mcp enable|disable|reconnect <name>` manage them. `"exposure": "direct"` registers a
server's tools individually as `mcp_<server>_<tool>` instead.

In the TUI, a server's calls fold into one row that marks each tool, such as
`github — opened · search_issues ✓  add_labels ✗`; select it in review (`ctrl+o`) to see
each call and its error.

## Managing several sessions

`mu agents` manages several ordinary Mu sessions for the current workspace. A local
supervisor owns one worker process per live session, so workers can continue after the
viewer closes. Attaching to a row opens the standard conversation UI; stopping or removing
a row does not delete its normal JSONL session.

```sh
mu agents
mu agents stop
```

Workers in the same workspace share its filesystem. Mu serializes its own checkpoint Git
operations, but simultaneous agents can still observe and overwrite each other's file
changes. Assign disjoint work or coordinate them explicitly.

## TypeScript SDK

Install `@mu-agent/mu` locally. The package requires Bun at runtime.

```sh
bun add @mu-agent/mu
```

`new Agent()` is the low-level, domain-neutral API. It has a general prompt, no tools, an
in-memory session store, and no extensions unless you provide them.

```ts
import { Agent } from "@mu-agent/mu";

const agent = new Agent({
  model: "anthropic/claude-sonnet-5",
  budget: { maxTurns: 8, maxCostUsd: 1 },
});

const result = await agent.run("Explain the trade-offs of this API design");
console.log(result.text);
```

`createAgent()` installs managed `task` delegation. Selecting the coding profile adds the
same tools, permissions, project context, checkpoints, runtime, and coding specialists as
the CLI.

```ts
import { createAgent } from "@mu-agent/mu";

const agent = await createAgent({
  profile: "coding",
  profileOptions: { root: process.cwd() },
});

const result = await agent.run("Find and fix the failing test");
console.log(result.text);
await agent.shutdown();
```

The SDK also exposes Zod-backed custom tools, structured output, event streaming,
permission callbacks, custom providers and models, pluggable session stores, extensions,
and transcript serialization. See the
[`@mu-agent/mu` package README](packages/cli/README.md) for a compact SDK example.

Mu's layers are published as their own packages, for agents built on them rather than as
a Mu profile. `@mu-agent/mu` depends on all four at its own version and re-exports
`@mu-agent/agent`; keep every `@mu-agent/*` package you install on one version.

- [`@mu-agent/ai`](packages/ai/README.md): provider clients, model catalog, retries, usage and cost.
- [`@mu-agent/core`](packages/core/README.md): the agent loop, events, tools, permissions, sessions and compaction.
- [`@mu-agent/agent`](packages/agent/README.md): `Agent` with session stores, budgets, structured output, MCP, skills and subagents.
- [`@mu-agent/tui`](packages/tui/README.md): the terminal UI library.

## Architecture

Mu is a Bun workspace with a one-way dependency structure:

```text
CLI → TUI app → SDK → core → AI providers
        ↓        ↑
   TUI library  profiles
```

- `packages/ai` owns thin provider clients, streaming conversion, model metadata, and
  pricing.
- `packages/core` owns the domain-neutral loop, messages, events, permissions, sessions,
  compaction, registries, and extension host.
- `packages/agent` exposes `Agent` and the reusable SDK services.
- `packages/profiles/coding` owns all repository, filesystem, shell, and checkpoint logic.
- `packages/tui` is a terminal UI library with no Mu dependencies: terminal handling,
  input decoding, text measurement and wrapping, the differential renderer, Markdown,
  and an editor, picker and spinner, with a palette applications can change and extend.
- `packages/tui-app` is Mu's conversation interface on that library. It consumes the same
  serializable event stream used by RPC and SDK streaming.
- `packages/cli` assembles the published binary and SDK package.

The core and AI packages deliberately contain no current-directory, file-path, Git, or
other coding-domain assumptions.

## Development

Development uses Bun 1.4.4, strict TypeScript, Biome, and `bun test`.

```sh
bun install
bun run ci          # typecheck, lint, tests, kernel-purity check
bun run build       # dist/mu
bun run build:npm   # package CLI and SDK outputs
bun run verify:npm  # build and exercise an external SDK consumer
bun run pack:npm    # create the npm tarball in dist/
```

Cross-platform binary targets:

```sh
bun run build:linux
bun run build:macos
bun run build:windows
```

Mu is licensed under the [Apache License 2.0](LICENSE). See [NOTICE](NOTICE) for attribution requirements.
