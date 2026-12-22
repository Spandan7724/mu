# Subagents

A subagent is a separate agent that the coding agent starts to do part of a task. It has its own context, so its reading and searching don't fill the main conversation, and it reports back when it finishes. Running subagents appear in the panel below the conversation.

The coding agent has three built-in subagents:

| Subagent | Use it for | Runs on by default |
|---|---|---|
| `task` | Work you want split up or run in parallel | Your model, at your reasoning level |
| `counsel` | A second opinion on a plan, a diff or a hard bug | Your model, one level above yours: at least `high`, at most `xhigh` |
| `recall` | Questions about earlier sessions in this project | Your model, at `low` |

Run `/subagents` to see each subagent's description, the model and level it runs on, and an example request.

## Add a reviewer

1. Run `/customize reviewer project parser.ts`. Replace `parser.ts` with a project-relative file. For several files, separate the names with commas.
2. Inspect the proposed `.mu/agents/reviewer.md`, then run the displayed apply command. Use `/extensions review team.reviewer` to approve the role and `/reload-extensions` to load it.
3. Run `/subagents` to inspect the role or pin its model. Start a message with `@team.reviewer ` followed by the task. When the model calls `task`, Mu binds the call to your selected role and rejects a different role.
4. For a panel, run `/customize findings home`, apply it, review `findings` and reload. Run `/layout open findings/review` and use the arrow keys to browse the latest result lines. Escape returns to the editor.

This is a complete role file:

```md
---
id: team.reviewer
description: Review approved files for correctness.
context: isolated
tools: [read]
files: [parser.ts]
maxTurns: 8
---
Read only the approved files. Return one finding per line with file and line number.
```

The coding profile reads approved roles from `~/.mu/agents/` and `.mu/agents/`. Each field occupies one line. `tools` accepts only `read` with named files, or `[]` without files. The child inherits permission checks, not parent history, shell access, hosted search, or delegation. `maxTurns` accepts 1 through 32. `maxCostUsd` sets a positive limit up to 100, checked after each turn. `model` defaults to `inherit`. An explicit call model takes precedence over a pin, then the role's model. An unavailable custom model blocks dispatch.

Set `automatic: true` only if the parent may select the role and supply its brief without an explicit mention. A trusted extension can also call `api.registerSubagent?.()` during activation with the same fields and a `prompt` string. These restrictions apply to the managed child, not to the extension's own code.

## task

Mu starts `task` subagents when you ask for them:

```text
launch 3 subagents to survey the auth, billing and search modules and report how each handles errors
```

A `task` subagent follows the main agent's permission mode and rules. When it needs approval, the request comes to you, labeled with the subagent's task.

To use a different model for one request, name it in the request:

```text
launch 3 subagents to survey the codebase and use terra at low reasoning for them
```

Mu matches the name against the models you can use. If several match, for example the same model from two providers you have connected, Mu asks which one you mean and at what level before it starts anything. If no model matches, Mu suggests the closest name.

## counsel

Ask for a second opinion and Mu consults `counsel`:

```text
ask counsel whether this migration is safe to run on a live database
```

`counsel` reads files and runs read-only inspection commands, but it can't edit files or run other commands. Its answer comes back to the main agent, which decides what to do with it.

## recall

`recall` answers questions from this project's saved sessions, including forks and parts of conversations that compaction has summarized. It reads only session history, not the workspace, and its answer cites the sessions and entries it used.

Mu uses `recall` only when you ask for it by name:

```text
ask recall why we rejected SQLite
```

`recall` searches the sessions of the current project directory. Other clones and worktrees of the same repository are separate projects, and their sessions aren't included.

## Choose a model for a subagent

The editor under the `/subagents` list sets a model, a reasoning level or both for `task`, `counsel` or `recall`. The model can come from any provider you have connected. Mu saves the choice in `~/.mu/config.json`:

```json
{
  "subagents": {
    "coding": {
      "task": { "model": "openai-codex/gpt-5.6-terra" },
      "counsel": { "model": "openai-codex/gpt-6-astra", "thinking": "xhigh" }
    }
  }
}
```
