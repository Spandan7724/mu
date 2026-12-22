# Configuration files

Mu reads settings from JSON files in your home directory and in the project. Most settings change through the app: `/model`, `/permissions`, `/skills` and `/subagents` write to `~/.mu/config.json`, and **always allow** writes to `.mu/config.local.json`. Edit the files by hand for settings that have no command.

| File | Scope | Who writes it |
|---|---|---|
| `~/.mu/config.json` | You, in every project | You and the app |
| `.mu/config.json` | Everyone who works on the project; commit it | You, and `/track` |
| `.mu/config.local.json` | You, in this project; Mu adds it to `.mu/.gitignore` | **always allow** |

Mu reports a file it can't parse, or a key with the wrong type, when it starts, and ignores what it couldn't read.

## Layouts and themes

Put named JSON files under `~/.mu/layouts/` or `.mu/layouts/`. For example, `desk.json` can contain `{"version":1,"items":{"meter/usage":{"slot":"footer.right","collapsed":true}}}`. Review `desk` in `/extensions`, approve it and reload. Mu merges defaults, personal files, approved project files and your local `/layout` choices in that order. Missing widgets keep their settings.

To change widget colors, put `{"version":1,"tokens":{"accent":"#66ccff"}}` in `~/.mu/themes/night.json`. Review and approve `night`, reload, then run `/layout theme night`. The host uses the accent on supported truecolor surfaces. Widgets can read tokens from `snapshot.colors`.

Mu keeps trust decisions and private [widget state](extensions.md#save-widget-data) under `~/.mu/state/customization/`. Don't commit that directory. Custom model pins use `custom:<role-id>` inside the profile's `subagents` settings.

## `~/.mu/config.json`

```json
{
  "model": "anthropic/claude-opus-5",
  "thinking": { "anthropic/claude-opus-5": "high" },
  "permissionMode": { "coding": "accept-edits" },
  "permissions": [{ "permission": "bash", "pattern": "git push *", "action": "deny" }],
  "showThinking": false,
  "tuiMode": "inline",
  "skills": { "release-notes": "manual" },
  "subagents": { "coding": { "counsel": { "thinking": "xhigh" } } },
  "instructions": { "claudeRules": false },
  "checkpoints": { "enabled": true },
  "mcpServers": { "docs": { "command": "bunx", "args": ["-y", "your-mcp-server"] } },
  "browser": { "channel": "chrome" }
}
```

| Key | Type | Set by | Description |
|---|---|---|---|
| `model` | string | `/model` | The model Mu starts with, such as `anthropic/claude-opus-5`. If you aren't signed in to its provider, or it has left the model list, Mu warns and picks another. |
| `thinking` | object | `/model`, `/thinking` | The reasoning level last chosen for each model, keyed by model name. |
| `permissionMode` | object | `/permissions`, `Shift+Tab` | The mode the app starts in, keyed by profile: `coding` or `browser`. |
| `permissions` | array | You | [Permission rules](permissions.md#write-rules) for every project. |
| `showThinking` | boolean | `/show-thinking` | Whether Mu shows the model's thinking as it runs and lets you expand it later. |
| `tuiMode` | string | You | How the interactive app uses the terminal: [`"fullscreen"`](using-mu.md#fullscreen) (the default) or [`"inline"`](using-mu.md#inline). `--tui-mode` overrides this setting for one run. |
| `welcomeAnimation` | boolean | You | Play the picture on the [fullscreen](using-mu.md#fullscreen) welcome screen when Mu starts. Without this setting it plays everywhere except over SSH. `false` always shows the finished picture, and `true` plays it over SSH too. |
| `skills` | object | `/skills` | `"on"`, `"manual"` or `"off"` for each [skill](skills.md), keyed by skill name. A skill not listed is on, or manual if its frontmatter sets `disable-model-invocation: true`. |
| `subagents` | object | `/subagents` | The model and level for each [subagent](subagents.md#choose-a-model-for-a-subagent), keyed by profile and then `task`, `counsel` or `recall`. Each entry takes `model`, `thinking` or both. |
| `instructions` | object | You | [Instruction settings](#instructions). |
| `checkpoints` | object | You | `{ "enabled": false }` turns off [checkpoints](checkpoints.md) in every project. |
| `mcpServers` | object | You | [MCP servers](#mcpservers) for every project. |
| `browser` | object | You | [Browser agent settings](browser.md#settings). |

## `.mu/config.json`

```json
{
  "permissions": [{ "permission": "bash", "pattern": "bun test *", "action": "allow" }],
  "instructions": { "fallbackFilenames": ["CONTRIBUTING.md"] },
  "checkpoints": { "include": ["fixtures/large-sample.db"] },
  "mcpServers": { "linear": { "url": "https://mcp.linear.app/mcp" } }
}
```

| Key | Type | Description |
|---|---|---|
| `permissions` | array | [Permission rules](permissions.md#write-rules) for this project. They come after your own rules, so a matching `allow` or `ask` here wins. |
| `instructions` | object | [Instruction settings](#instructions). Values here override yours. |
| `checkpoints` | object | `enabled: false` turns off checkpoints for this project. `include` lists paths to add to checkpoints, which `/track` and `/untrack` maintain. See [Checkpoints](checkpoints.md#what-a-checkpoint-includes). |
| `mcpServers` | object | [MCP servers](#mcpservers) for this project. Each one needs `/mcp approve <name>` before it starts. |

## `.mu/config.local.json`

```json
{
  "permissions": [{ "permission": "bash", "pattern": "bun run test *", "action": "allow" }]
}
```

| Key | Type | Description |
|---|---|---|
| `permissions` | array | Rules saved by **always allow**. They come after the project's rules. |

A `deny` rule in any of the three files wins over every `allow`. See [Permissions](permissions.md#write-rules).

## `instructions`

| Key | Default | Description |
|---|---|---|
| `enabled` | `true` | `false` loads no instruction files. |
| `fallbackFilenames` | `[".mu/AGENTS.md", "CLAUDE.local.md", "CLAUDE.md", "CLAUDE.MD", ".claude/CLAUDE.md"]` | Files to look for in each directory when there's no `AGENTS.md`. |
| `projectRootMarkers` | `[".git"]` | Files or directories that mark the project root. `[]` makes the current directory the root. |
| `imports` | `true` | `false` ignores `@path` imports. |
| `claudeRules` | `true` | `false` skips `.claude/rules/`. |

See [Project instructions](instructions.md).

## `mcpServers`

Each key is a server name. An entry starts a local server with `command`, or connects to a remote one with `url`.

| Key | Type | Default | Description |
|---|---|---|---|
| `command` | string | | Program that starts a local server. |
| `args` | string array | | Its arguments. |
| `env` | object | | Environment variables for it. `${NAME}` expands from your environment. |
| `cwd` | string | | Its working directory. |
| `url` | string | | Address of a remote server. |
| `headers` | object | | HTTP headers for a remote server. `${NAME}` expands. |
| `type` | string | | `"sse"` for remote servers that use the older SSE transport. |
| `enabled` | boolean | `true` | `false` turns the server off. |
| `description` | string | | What the server is for, shown to the model. |
| `includeTools` | string array | | Offer only these tools. |
| `excludeTools` | string array | | Hide these tools. |
| `startupTimeoutMs` | number | `30000` | How long to wait for the server to start. |
| `toolTimeoutMs` | number | `60000` | How long to wait for one tool call. |
| `exposure` | string | `"open"` | `"direct"` offers each tool to the model separately. |

An entry in `~/.mu/config.json` that has only these settings, with no `command` or `url`, changes a server defined in another agent's config. See [MCP servers](mcp.md).

## `browser`

See [Browser agent settings](browser.md#settings).

## Other files in `~/.mu`

These are written by Mu. You don't need to edit them.

| Path | Contents |
|---|---|
| `auth.json` | Credentials saved by `/login` |
| `models.json` | A cache of the model list |
| `mcp/approvals.json` | Project MCP servers you approved |
| `sessions/` | Saved sessions. See [Session file format](session-format.md). |
| `checkpoints/` | Checkpoint stores |
| `docs/` | A copy of these docs, written by native installs |
| `browser/` | Browser profiles and downloads |
