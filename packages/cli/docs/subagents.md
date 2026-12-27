# Subagents

A subagent is a separate agent that the coding agent starts to do part of a task. It has its own context, so its reading and searching don't fill the main conversation, and it reports back when it finishes. Running subagents appear in the panel below the conversation.

The coding agent has three subagents:

| Subagent | Use it for | Runs on by default |
|---|---|---|
| `task` | Work you want split up or run in parallel | Your model, at your reasoning level |
| `counsel` | A second opinion on a plan, a diff or a hard bug | Your model, one level above yours: at least `high`, at most `xhigh` |
| `recall` | Questions about earlier sessions in this project | Your model, at `low` |

Run `/subagents` to see each subagent's description, the model and level it runs on, and an example request.

## What the main agent sees

The main agent receives the subagent's report and can request status updates. Mu doesn't automatically add the subagent's full conversation, file contents, or tool output to the main agent's model context. The report can include excerpts, and Mu includes a note with messages you sent directly to the subagent.

When you or the main agent resume a completed subagent, Mu restores the previous conversation for that subagent only. Opening **history** to read a conversation doesn't start a model call.

## Talk to a subagent or resume its work

`task` and `counsel` run in the background. You can message the main agent while they work. If it's waiting for subagents, `Enter` or `Tab` interrupts the wait without stopping them. Mu normally sends their reports together. Errors and reports that start with `Blocked:` reach the main agent sooner.

To message a subagent directly, press `Down` with an empty composer, select the subagent, and press `Enter`. Type your question or correction and press `Enter` again. A `task` subagent should answer and continue its assignment unless you change it or ask it to stop.

To follow up after a `task` or `counsel` subagent finishes, open the same panel and select **history** with `Left` or `Right` if other tabs are visible. Open the subagent and send a message, or ask the main agent to follow up with it. The subagent keeps its conversation for the current live session. Stopped and failed runs can't resume this way.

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
