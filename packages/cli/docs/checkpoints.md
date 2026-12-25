# Checkpoints

Before each prompt, the coding agent records the state of your workspace. `/undo` uses these checkpoints to put files and the conversation back to how they were before a prompt, and `/diff` uses them to show what a session changed.

Mu stores checkpoints in a separate Git repository under `~/.mu/checkpoints`. It doesn't commit to your repository, create branches or refs in it, or touch its index.

## Undo a prompt

`/undo` reverts the most recent prompt. Mu restores every file that prompt changed, whether through an edit or a shell command, and removes the prompt and its replies from the conversation.

`/undo 3` reverts the last three prompts. `/redo` re-applies the most recent undo.

To go back further without losing the later conversation, use `/fork` instead. It starts a new session from an earlier prompt and leaves the original as it was. See [Sessions](sessions.md#fork-a-conversation).

## See what a session changed

`/diff` shows every file the session changed in the workspace, with a diff for each.

In the inline app, `/diff` prints the changes into the conversation. In [fullscreen](using-mu.md#fullscreen), it opens a window with the changed files on the left and the selected file on the right. The window shows the whole file with syntax highlighting for recognized languages. Green `+` and red `−` markers identify added and removed lines. Changes with three or fewer unchanged lines between them count as one change.

Press `Ctrl+F` and type part of a file name or directory path to filter the list. Matching ignores case. Use `↑` and `↓` to choose a match, then press `Enter` to keep the filter and return to the code. Press `Esc` to clear the filter.

Press `Tab` to switch between the whole session and the last prompt. If the last prompt undid all earlier changes, `/diff` opens on the last prompt. In a terminal at least 110 columns wide, press `Ctrl+L` to see the file before and after side by side.

Reverting a file deletes it if the session created it. To restore a file to its state before the session, select it in **whole session** and press `Delete` twice. If the list refreshes, confirm again.

### Send Mu a message about a change

In the fullscreen window, the marked lines are the ones your message is about. To write about them, start typing:

1. Move to a change with `Ctrl+Up` and `Ctrl+Down`, or `Alt+Up` and `Alt+Down`. macOS uses the `Ctrl` pair for Mission Control by default.
2. Type your message. A box opens under the change.
3. Press `Enter` to send it and close the window, or `Tab` to keep it and go to the next change.

Mu receives your message with the file name, line numbers and diff lines, in the same conversation. `Enter` sends every message you kept as one prompt. While Mu is working, `Enter` queues the prompt for after the run.

To write about specific lines, select them with `Shift` and the arrow keys or drag over them. To write about a whole file, press `Space` or click its name above the diff. Mu then receives all of that file's changes, up to 400 lines of diff.

While you write, Mu keeps the original lines in view even if the files change. Press `Esc` to discard your draft. Messages you kept with `Tab` remain available when you reopen `/diff` in the same session, but not after you exit Mu.

## What a checkpoint includes

In a Git repository, a checkpoint includes:

- every file Git tracks
- untracked files that Git doesn't ignore, up to 2 MiB each
- files and folders you add with `/track`, even if Git ignores them or they're larger than 2 MiB

It never includes the repository's `.git` folder or Mu's own `.mu` folder. `/undo` neither restores nor deletes files a checkpoint doesn't include, such as a gitignored build folder.

`/track <path>` adds a path to the project's checkpoints from the next prompt, and `/track` alone lists the paths you added. `/untrack <path>` removes one. Mu saves the list as `checkpoints.include` in `.mu/config.json`.

The first checkpoint in a large repository can take a while, because Mu reads every file once. Later checkpoints skip files that haven't changed since the previous one.

### Outside a Git repository

Outside a Git repository, in your home directory, and at the filesystem root, Mu doesn't snapshot the whole folder. It records only the files that its edit and write tools change, so `/undo` can't revert changes made by shell commands or subagents there. Mu shows a notice when this applies. Run `git init` to make every change undoable.

## Turn checkpoints off

Without checkpoints, `/undo`, `/redo` and `/diff` aren't available, and each prompt starts a little sooner. To turn them off for one run, pass `--no-checkpoints`. To turn them off for a project or for every project, set this in `.mu/config.json` or `~/.mu/config.json`:

```json
{
  "checkpoints": { "enabled": false }
}
```

`--no-checkpoints` takes precedence over both files.
