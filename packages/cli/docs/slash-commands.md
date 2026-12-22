# Slash commands

Press `Ctrl+P` to open the command menu while keeping your draft. In an empty composer, you can also type `/`. `/help` lists the commands available in the current session.

## Every session

| Command | Effect |
|---|---|
| `/help` | List the commands in this session. |
| `/model [ref]` | Show or change the model, then its reasoning level. During a run, change only the level. |
| `/thinking [level]` | Change the reasoning level. Without a level, list the levels the model offers. |
| `/show-thinking [on\|off]` | Show or hide the model's thinking. On, one row shows its latest sentence while it thinks and you can expand the full text later; off hides it there too. What the model receives doesn't change. |
| `/login` | Connect a provider account or API key. |
| `/logout` | Remove a credential that Mu saved. |
| `/permissions` | Choose the permission mode, and list or delete saved rules. |
| `/compact [focus]` | Summarize older context now. |
| `/fork` | Start a new session from an earlier prompt or from here. |
| `/resume` | Continue a saved session. |
| `/rename` | Name the current session. |
| `/new` | Start a new session. |
| `/btw [question]` | Open a side conversation that isn't saved. |
| `/add-dir [path]` | Let the file tools reach another folder for this session, or list the folders. |
| `/copy` | Copy the last answer to the clipboard as Markdown, so tables paste as real tables. |
| `/export [path]` | Save the conversation as Markdown. |
| `/cost` | Show cost by source and model, and what fills the context. |
| `/skills` | List skills and turn each one on, to manual or off. |
| `/mcp` | List MCP servers. `/mcp approve`, `enable`, `disable` and `reconnect` take a server name. |
| `/keybindings` | List every key binding. |
| `/extensions` | Inspect, review, approve, disable or recover [customizations](extensions.md). |
| `/customize` | Preview a meter, reviewer or findings panel. Use `undo` to remove the last unchanged template file. |
| `/layout` | [Move, open or hide widgets](extensions.md#customize-the-interface). Use `undo` or `reset` for local preferences. |
| `/reload-extensions` | [Reload extensions](extensions.md#reload-extensions) and reopen the current session in the same terminal. |

## Coding agent

| Command | Effect |
|---|---|
| `/undo [n]` | Revert the last `n` prompts: files and conversation together. |
| `/redo` | Re-apply the most recent undo. |
| `/diff` | Show everything this session changed in the workspace. In fullscreen, you can also [send Mu messages about the changes](checkpoints.md#send-mu-a-message-about-a-change). |
| `/track [path]` | Include an ignored or large file or folder in checkpoints, or list the paths you added. |
| `/untrack <path>` | Stop including a path added with `/track`. |
| `/instructions [reload]` | Show the loaded instruction files, or reload them. |
| `/reload` | Reload instruction files. |
| `/subagents` | List subagents and the models they run on, and change a subagent's model or level. |

## Browser agent

| Command | Effect |
|---|---|
| `/browser` | Show the browser's status, the active tab and the consequential actions taken. |
| `/tabs` | List the browser's open tabs. |
| `/signin [url]` | Open a site in the browser window so you can sign in. |

## Your own commands

Each [Markdown command](commands.md) in `~/.mu/commands/` or `.mu/commands/`, and each [skill](skills.md), adds a command named after it.
