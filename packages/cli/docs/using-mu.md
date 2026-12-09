# Use the app

Run `mu` in a project to open the app. You type requests in the composer at the bottom, and Mu's replies, tool calls and file changes appear above it. The app runs in your terminal's normal screen, so earlier output stays in your terminal's scrollback.

## Write a request

Type a request and press `Enter`. To add a line break without sending, press `Ctrl+J`, or type `\` and then press `Enter`. On terminals that report modifier keys, `Shift+Enter` also adds a line break.

Type `/` at the start of an empty composer to open the command menu. [Slash commands](slash-commands.md) lists every command.

### Mention a file

Type `@` and start typing a path. Mu lists matching files in the project, and `Tab` completes the highlighted one. The mention puts the file's path in your message. Mu reads the file with its own tools when it needs the contents.

### Attach an image

Press `Ctrl+V` or `Alt+V` to attach an image from the clipboard, or paste or drop an image file's path into the composer. The composer shows `[image 1]` where the image is attached. Press `Backspace` right after the marker to remove the image. Mu accepts PNG, JPEG, GIF and WebP files.

If the current model can't read images, Mu sends a note in the image's place.

## Steer a running task

You can keep typing while Mu works:

- `Enter` queues your message. Mu sends it when the current run ends.
- `Tab` sends your message into the current run now, so Mu takes it into account before its next step. With an empty composer, `Tab` sends the newest queued message now.
- `Alt+Up` takes the newest queued message back into the composer so you can edit it.
- `Esc` stops the run. Queued messages return to the composer instead of being sent.

A message sent into a running task adjusts the task. It doesn't cancel tool calls Mu has already started.

## Review what Mu did

Tool calls appear as one-line summaries, such as the file an edit changed and how many lines it added and removed. While the model thinks, one row shows the latest sentence of its thinking; the row goes when the thinking ends, and the full text stays in review mode. Press `Ctrl+O` to open review mode. Use the arrow keys to select a row and `Enter` to expand it to the full command output, diff or thinking text. Type `/` in review mode to search the transcript.

Press `Alt+T` to collapse everything you expanded.

## Run a shell command yourself

Type `!` at the start of an empty composer to switch to shell mode, then type a command and press `Enter`. Mu runs it in the project without calling the model. The command and its output are added to the conversation, so Mu can see them in later requests.

## Ask a side question

`/btw` opens a side conversation that sees the main conversation but doesn't change it. It can read and inspect files and run read-only commands, but it can't edit files or run other commands, and it has no skills, MCP servers or subagents. The side conversation isn't saved.

`/btw <question>` asks directly. Press `Ctrl+B` to switch between the side conversation and the main one, and `Esc` to close an idle side conversation.

## Watch background work

When Mu starts a long-running command in the background, such as a development server, or runs a subagent, the running work appears in a panel below the conversation. Mu can read the output of background commands and wait for them while it works.

## The footer

The footer under the composer shows the project directory, the model and reasoning level, the permission mode, how full the model's context is, the tokens and cost so far, and how many subagents and background commands are running. `/cost` breaks the cost down by model and shows what fills the context.

## Exit

Press `Ctrl+C` twice while the composer is empty. While Mu is running, the first `Ctrl+C` stops the run, and while the composer has text, it clears the text. When Mu exits, it prints the command that resumes the conversation.
