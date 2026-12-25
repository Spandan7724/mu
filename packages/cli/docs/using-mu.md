# Use the app

Run `mu` in a project to open the app. You type requests in the composer at the bottom, and Mu's replies, tool calls and file changes appear above it. By default, the app is [fullscreen](#fullscreen). It can also run [inline](#inline) on your terminal's normal screen.

## Fullscreen

The composer stays in place while you scroll the conversation. Mu uses the terminal's alternate screen. When you exit, Mu restores your shell screen and prints the resume command. The conversation stays out of terminal scrollback.

The welcome screen lists the last three sessions used in this folder. Press `Tab`, choose one with the arrow keys and press `Enter` to resume it, or click it. Any key finishes the opening animation. To turn it off, set [`"welcomeAnimation": false`](configuration.md).

Scroll with the wheel or `Page Up`. Your place stays fixed as new output arrives. To follow it again, press `Ctrl+End` or click **jump to latest** at the bottom of the conversation. Click a row of tool calls to list them, then click a call to see its output. `Ctrl+O` opens or closes everything.

When Mu finishes, the steps of that turn fold into one row above the answer, such as `worked for 6m 52s · edited 3 files +61 −12, ran 9 commands`. Click it to see the steps. If you've scrolled up, or opened something in the turn, Mu leaves the steps where they are. To always keep them on screen, set [`"foldTurns": false`](configuration.md).

Press `Ctrl+F` and type a search term. Press `Enter` to reveal matches inside closed calls. When you change the query or press `Esc`, Mu closes calls it opened for the search. Calls you opened or closed yourself stay as you left them.

Drag to copy text, including inside a window or session preview. Mu rejoins wrapped lines and leaves out window borders. If the status line says Mu sent the text to the terminal's clipboard, Mu couldn't confirm that the terminal accepted it.

In the `/resume` picker, press `Tab` to see sessions from every folder for the same profile. If you choose a session from another folder, Mu shows and tries to copy the command to resume it there. You can delete sessions only in the current folder view.

See [fullscreen keys and mouse controls](keybindings.md#fullscreen) for navigation and shortcuts.

## Inline

Run `mu --tui-mode inline` to use your terminal's normal screen. The conversation stays in your terminal's scrollback, and you scroll, select and search it with the terminal's own controls.

To use inline every time, set `"tuiMode": "inline"` in [`~/.mu/config.json`](configuration.md). Run `mu --tui-mode fullscreen` to switch back for one session.

## Write a request

Type a request and press `Enter`. To add a line break without sending, press `Ctrl+J`, or type `\` and then press `Enter`. On terminals that report modifier keys, `Shift+Enter` also adds a line break.

Press `Ctrl+P` to open the command menu while keeping your draft. In an empty composer, you can also type `/`. [Slash commands](slash-commands.md) lists every command.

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

The calls Mu makes after a message are one row under it, such as `Edited 2 files +24 −11, ran 3 commands`. A call on its own shows what it did, such as the file it changed and how many lines it added and removed. With `/show-thinking` on, one row shows the latest sentence while the model thinks.

In fullscreen, click a row to open it, or press `Ctrl+O` to open all of them. In the inline app, press `Ctrl+O` to open review mode. Use the arrow keys to select a row and `Enter` to expand it to the full command output, diff or thinking text. Type `/` in review mode to search the transcript.

Press `Alt+T` to collapse everything you expanded.

## Run a shell command yourself

Type `!` at the start of an empty composer to switch to shell mode, then type a command and press `Enter`. Mu runs it in the project without calling the model. The command and its output are added to the conversation, so Mu can see them in later requests.

## Ask a side question

`/btw` opens a side conversation that sees the main conversation but doesn't change it. It can read and inspect files and run read-only commands, but it can't edit files or run other commands, and it has no skills, MCP servers or subagents. The side conversation isn't saved.

`/btw <question>` asks directly. Press `Ctrl+B` to switch between the side conversation and the main one, and `Esc` to close an idle side conversation.

## Watch background work

When Mu starts a long-running command in the background, such as a development server, or runs a subagent, the inline app shows it in a panel below the conversation. In fullscreen, with an empty composer, press `Down` or click the running count on the status line. Choose a subagent to switch the whole screen to its conversation (press `Esc` to return to the main conversation), or a shell to open its window. Mu can read the output of background commands and wait for them while it works.

## The footer

In the inline app, the footer under the composer shows the project directory, the model and reasoning level, the permission mode, how full the model's context is, the tokens and cost so far, and how many subagents and background commands are running. In fullscreen, the composer border shows the model, reasoning level and directory. Click the changed file count on the status line to open `/diff`.

`/cost` breaks the cost down by model and shows what fills the context.

## Exit

If you have a fullscreen selection, press `Ctrl+C` to copy and clear it first. Press `Ctrl+C` twice while the composer is empty. While Mu is running, the first `Ctrl+C` stops the run, and while the composer has text, it clears the text. When Mu exits, it prints the command that resumes the conversation.
