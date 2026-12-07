# Checkpoints

Before each prompt, the coding agent records the state of your workspace. `/undo` uses these checkpoints to put files and the conversation back to how they were before a prompt, and `/diff` uses them to show what a session changed.

Mu stores checkpoints in a separate Git repository under `~/.mu/checkpoints`. It doesn't commit to your repository, create branches or refs in it, or touch its index.

## Undo a prompt

`/undo` reverts the most recent prompt. Mu restores every file that prompt changed, whether through an edit or a shell command, and removes the prompt and its replies from the conversation.

`/undo 3` reverts the last three prompts. `/redo` re-applies the most recent undo.

To go back further without losing the later conversation, use `/fork` instead. It starts a new session from an earlier prompt and leaves the original as it was. See [Sessions](sessions.md#fork-a-conversation).

## See what a session changed

`/diff` shows every file the session changed in the workspace, with a diff for each.

## What a checkpoint includes

A checkpoint covers files in the workspace whether Git tracks them, ignores them or doesn't know about them yet. It leaves out the repository's `.git` metadata and Mu's own `.mu` folder.

The first checkpoint in a large repository can take a while, because Mu reads every file once. Later checkpoints skip files that haven't changed since the previous one.

## Turn checkpoints off

Without checkpoints, `/undo`, `/redo` and `/diff` aren't available, and each prompt starts a little sooner. To turn them off for one run, pass `--no-checkpoints`. To turn them off for a project or for every project, set this in `.mu/config.json` or `~/.mu/config.json`:

```json
{
  "checkpoints": { "enabled": false }
}
```

`--no-checkpoints` takes precedence over both files.
