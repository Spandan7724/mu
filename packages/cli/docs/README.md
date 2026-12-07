# Mu documentation

Mu is an AI agent for the terminal and for TypeScript programs. The `mu` command starts a coding agent that works in the current directory. `mu browser` starts a browser agent that drives a Chrome-family browser installed on your machine. Both run on the same agent, which you can also drive from your own code.

New to Mu? Start with the [quickstart](quickstart.md). It installs Mu, connects a model provider and runs a first task.

## Use the coding agent

- [Use the app](using-mu.md): write prompts, steer a running task, review tool output, mention files and attach images.
- [Permissions](permissions.md): choose what Mu does without asking, and write rules for commands and files.
- [Checkpoints](checkpoints.md): undo a prompt's file changes and conversation together, and see what a session changed.
- [Sessions](sessions.md): resume, fork and export conversations, and how Mu compacts long ones.
- [Subagents](subagents.md): delegate work to `task`, get a second opinion from `counsel`, and search project history with `recall`.
- [Several sessions](several-sessions.md): run and watch several agents in one workspace with `mu agents`.

## Use the browser agent

- [Browser agent](browser.md): sign in to sites once, choose a permission mode, and hand the window back and forth.

## Configure Mu

- [Providers and models](providers.md): sign in with an account, use API keys, and run local models.
- [Project instructions](instructions.md): `AGENTS.md`, rules folders, imports and the files Mu reads for each project.
- [Markdown commands](commands.md): turn a Markdown file into a slash command.
- [Skills](skills.md): install skills, including those made for other agents, and control when they load.
- [MCP servers](mcp.md): connect MCP servers and approve the ones a project defines.
- [Extensions](extensions.md): add tools, commands and hooks in TypeScript.

## Automate or embed Mu

- [Headless runs](headless.md): run one prompt from a script or CI job, with budgets, JSON output and exit codes.
- [TypeScript SDK](sdk.md): run the coding agent from code, or build an agent with your own tools.
- [RPC mode](rpc.md): drive Mu from another program over JSON lines on stdin and stdout.

## Reference

- [CLI](cli.md): commands, flags, permission modes and exit codes.
- [Slash commands](slash-commands.md): every command you can type in the app.
- [Keybindings](keybindings.md): every key in the app.
- [Configuration files](configuration.md): every key in Mu's config files.
- [Environment variables](environment.md): the variables Mu reads.
- [Event types](events.md): the events in `--json` output, RPC mode and the SDK.
- [Session file format](session-format.md): how sessions are saved on disk.

## Background

- [How Mu works](how-mu-works.md): the packages, the event stream, and profiles.

Mu's permission checks are rules inside Mu, not an operating system sandbox. Read [Permissions](permissions.md) before you run Mu unattended or in a repository you don't trust.
