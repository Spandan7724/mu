# Sessions

Mu saves every conversation as a session. You can leave and resume it later, start a new one, or fork it to try a different approach. Sessions belong to a profile and a project: `/resume` in a project lists that project's coding sessions.

Mu stores sessions as JSON Lines files under `~/.mu/sessions`. A session file only grows. Undo, forks and compaction add entries instead of rewriting earlier ones.

## Resume a session

`/resume` opens a list of the project's sessions. Choose one to continue it.

When you exit, Mu prints the command that resumes the session, with its ID:

```sh
mu --resume <session-id>
```

`--resume` also works with `-p` and `--rpc`, so a script can continue a session that you started in the app:

```sh
mu --resume <session-id> -p "now update the changelog"
```

Only one process can write to a session at a time. If the session is open in another Mu process, `--resume` fails and names that process. If that process has exited without closing the session cleanly, the next `--resume` takes the session over.

## Start, name and export sessions

| Command | Effect |
|---|---|
| `/new` | Start a new session. The previous one is kept and stays in `/resume`. |
| `/rename` | Give the session a name to show in `/resume`. |
| `/export [path.md]` | Save the conversation as Markdown. Without a path, Mu writes `mu-transcript-<timestamp>.md` in the current directory. |

`/export` writes the whole conversation, including the parts that compaction has summarized for the model.

## Fork a conversation

`/fork` starts a new session from an earlier prompt, or from the current point. The original session stays as it was, so you can return to it with `/resume`.

Use `/fork` to try another approach while keeping the first one. Use [`/undo`](checkpoints.md) when you want to discard the last prompts and their file changes.

## Compaction

A model can read only so much at once. Before the conversation outgrows the current model's context window, Mu compacts it: older turns are replaced with a summary for the model, and recent work stays as it was. Mu leaves room for the model's reply when it decides to compact. If a provider still rejects a request because the context is too long, Mu compacts and retries once.

To compact earlier, type `/compact`. To tell Mu what the summary should keep, add a focus:

```text
/compact keep the failing test names and the decision to drop SQLite
```

The summary keeps your current request and project instructions word for word, along with the constraints, decisions, results and evidence from the conversation. Large tool output from recent turns can be shortened, but each tool call keeps its result.

Before compacting, Mu removes output that repeats exactly, and older copies of instructions that a newer copy replaced. Images from tools are dropped three replies after they appear. Images that you attach are kept.

Summaries lose detail. The session file still holds every original message, so `/export` and [`recall`](subagents.md#recall) can reach what the summary left out.
