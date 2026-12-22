# CLI

`mu --help` prints this reference in the terminal.

## Commands

| Command | Runs |
|---|---|
| `mu` | The coding agent in the app |
| `mu -p "<prompt>"` | The coding agent for one prompt, then prints the result. See [Headless runs](headless.md). |
| `mu --rpc` | The coding agent over JSON lines on stdin and stdout. See [RPC mode](rpc.md). |
| `mu browser` | The browser agent in the app. Also takes `-p` and `--rpc`. See [Browser agent](browser.md). |
| `mu browser login [url]` | Opens the managed browser so you can sign in to sites |
| `mu browser status` | Shows the browser binary, the profile folder and whether the browser is running |
| `mu browser close` | Closes the managed browser left open by earlier runs |
| `mu agents` | Runs and shows several sessions. See [Several sessions](several-sessions.md). |
| `mu agents stop` | Stops the background process behind `mu agents` |
| `mu self update` | Updates an install made with the installer, npm or Bun |
| `mu self uninstall [--purge]` | Removes that install. `--purge` also deletes `~/.mu`. |

## Options

| Option | Description |
|---|---|
| `-p`, `--print <prompt>` | Run one prompt and print the final answer. |
| `--json` | With `-p`, print every event as a JSON line instead. |
| `--image <file>` | With `-p`, attach a PNG, JPEG, GIF or WebP image. Repeatable. |
| `--rpc` | Run in [RPC mode](rpc.md). |
| `--tui-mode <mode>` | Choose how the app uses the terminal. `fullscreen` (the default) opens the [fullscreen app](using-mu.md#fullscreen) with mouse controls in the alternate screen. `inline` uses the normal screen and scrollback. Overrides `tuiMode` in `~/.mu/config.json`. |
| `--model <ref>` | Use this model, such as `anthropic/claude-opus-5`. Defaults to `model` in `~/.mu/config.json`. |
| `--thinking <level>` | Use this reasoning level. Defaults to the level last chosen for the model. |
| `--profile <name>` | Load `coding`, `browser`, or a profile from a module path or package. |
| `--resume <session>` | Continue a saved session, in the app, with `-p` or with `--rpc`. |
| `--safe-mode` | [Start without extensions](extensions.md#recover-from-a-broken-extension), skills, Markdown commands, or MCP servers. Use a built-in profile and a standalone session. |
| `--permission-mode <mode>` | Start in this [permission mode](permissions.md). |
| `--allow-all` | Start in the profile's unrestricted mode: `yolo` for coding, `autonomous` for browser. |
| `--add-dir <folder>` | Let the file tools reach this folder too. Repeatable. |
| `--system-prompt <file>` | Use this file's text as the system prompt instead of Mu's. Subagents add their role to it. |
| `--append-system-prompt <file>` | Add this file's text to the end of the system prompt, for the agent and its `task` and `counsel` subagents. |
| `--max-turns <n>` | Stop after `n` model turns. With `-p` and `--rpc`. |
| `--max-cost <usd>` | Stop once the run has cost this much. With `-p` and `--rpc`. |
| `-h`, `--help` | Show help. |
| `-v`, `--version` | Show the version. |

`--tui-mode` applies only to the interactive app. Mu rejects it with `-p` or `--rpc`.

### Coding agent

| Option | Description |
|---|---|
| `--no-instructions` | Don't load `AGENTS.md` or other [instruction files](instructions.md). |
| `--no-checkpoints` | Don't take [checkpoints](checkpoints.md). `/undo`, `/redo` and `/diff` aren't available. |

### Browser agent

| Option | Description |
|---|---|
| `--browser-profile <name>` | Use this managed browser profile. Defaults to `default`. |
| `--cdp <url>` | Drive a running browser through its DevTools endpoint. Not for `login` or `close`. |
| `--headless` | Run the managed browser without a window. Not for `login`. |

## Permission modes

| Agent | Modes |
|---|---|
| Coding | `default`, `accept-edits`, `plan-readonly`, `yolo` |
| Browser | `default`, `supervised`, `read-only`, `autonomous` |

See [Permissions](permissions.md) and [Browser agent](browser.md#permission-modes).

## Exit codes

For `mu -p`:

| Code | Meaning |
|---|---|
| `0` | Finished |
| `1` | Error |
| `2` | Invalid arguments |
| `3` | Stopped at a turn, cost or token budget |
| `130` | Interrupted |

## Files

| Path | Contents |
|---|---|
| `~/.mu/config.json` | Your settings: default model, reasoning levels, permission rules, subagent models, skills, MCP servers, browser settings |
| `~/.mu/auth.json` | Credentials saved by `/login` |
| `~/.mu/sessions/` | Saved sessions, by profile and project |
| `~/.mu/checkpoints/` | Checkpoints for `/undo` |
| `~/.mu/AGENTS.md` | Instructions for every project |
| `~/.mu/commands/` | Your [Markdown commands](commands.md) |
| `~/.mu/skills/` | Your [skills](skills.md) |
| `~/.mu/extensions/` | Your [extensions](extensions.md) |
| `~/.mu/browser/` | Browser profiles and downloads |
| `~/.mu/docs/<version>/` | A copy of these docs, written by native installs so the agent can read them |
| `.mu/config.json` | Project settings: permission rules, model, instructions, checkpoints, MCP servers |
| `.mu/config.local.json` | Rules saved by **always allow** in this project |

## Environment variables

| Variable | Effect |
|---|---|
| Provider keys | See [Providers and models](providers.md#use-an-api-key). |
| `NO_COLOR` | Turn off color. |
| `MU_FORCE_COLOR` | Force a color depth: `truecolor`, `ansi256`, `ansi16` or `none`. |
| `MU_BACKGROUND` | Set the terminal background for choosing colors: `light`, `dark` or `#rrggbb`. By default, Mu asks the terminal. |
| `MU_HOME` | State folder for `mu agents`. Defaults to `~/.mu`. |

See [Display](environment.md#display) for fullscreen accent colors and image settings.
