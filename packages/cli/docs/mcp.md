# MCP servers

The Model Context Protocol (MCP) lets the agent use tools from other programs and services, such as an issue tracker or a documentation search. Mu starts each server the first time the agent uses it.

## Add a server

Add servers under `mcpServers` in `~/.mu/config.json` for every project, or `.mu/config.json` for one project:

```json
{
  "mcpServers": {
    "docs": {
      "command": "bunx",
      "args": ["-y", "your-mcp-server"],
      "env": { "TOKEN": "${DOCS_TOKEN}" }
    },
    "linear": {
      "url": "https://mcp.linear.app/mcp",
      "headers": { "Authorization": "Bearer ${LINEAR_TOKEN}" }
    }
  }
}
```

Mu replaces `${NAME}` with the value of the environment variable `NAME`, so you don't need to put tokens in the file.

| Key | Use |
|---|---|
| `command`, `args`, `env`, `cwd` | Start a local server that talks over stdin and stdout. |
| `url`, `headers` | Connect to a remote server over HTTP. Add `"type": "sse"` for servers that use the older SSE transport. |
| `enabled` | Set to `false` to turn the server off. |
| `description` | Text shown to the model about what the server is for. |
| `includeTools`, `excludeTools` | Lists of tool names to offer or hide. |
| `startupTimeoutMs` | How long to wait for the server to start. |
| `toolTimeoutMs` | How long to wait for one tool call. |
| `exposure` | Set to `"direct"` to offer the server's tools as separate tools. See [How the agent sees servers](#how-the-agent-sees-servers). |

## Servers configured for other agents

Mu also reads the servers you configured for Claude Code, Codex, Cursor, opencode, Gemini and VS Code, including a project's `.mcp.json`. To change one of those servers for Mu only, add an entry with the same name to `~/.mu/config.json` that contains only the settings to change:

```json
{
  "mcpServers": {
    "github": { "enabled": false }
  }
}
```

## Approve project servers

A server defined by the project, in `.mcp.json`, `.mu/config.json` or another agent's project config, runs a command chosen by whoever wrote the file. Mu doesn't start it until you approve it:

```text
/mcp approve <name>
```

## Manage servers

| Command | Effect |
|---|---|
| `/mcp` | List servers and their state |
| `/mcp approve <name>` | Allow a project-defined server to start |
| `/mcp enable <name>` | Turn a server on |
| `/mcp disable <name>` | Turn a server off |
| `/mcp reconnect <name>` | Restart a server |

## How the agent sees servers

To keep the context small, the model sees one line per server instead of every tool. When it needs a server, it opens it to see its tools, and then calls them through the `mcp_call` tool. For a server with many tools, opening it lists the tool names, and the model asks for the details of the ones it needs.

Each call asks for permission as `mcp_call: <server>/<tool>`, so you can write [permission rules](permissions.md#write-rules) for particular tools. With `"exposure": "direct"`, the server's tools are offered to the model as separate tools named `mcp_<server>_<tool>`.

In the app, a server's calls appear as one row, such as `github — opened · search_issues ✓  add_labels ✗`. Click it, or press `Ctrl+O`, to see each call and its error. In the inline app, select it in review mode (`Ctrl+O`).

## Limitations

Mu doesn't support remote servers that require an OAuth sign-in. Servers' prompts don't become slash commands, and you can't mention a server's resources with `@server:uri`. Subagents don't see the list of MCP servers.
