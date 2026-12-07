# Keybindings

`/keybindings` in the app lists the same keys.

## Anywhere

| Key | Action |
|---|---|
| `Ctrl+C` | Stop a run; clear the composer; with an empty composer, press twice to exit |
| `Ctrl+O` | Open review mode, where `/` searches the transcript |
| `Alt+T` | Collapse all expanded tool output |
| `Shift+Tab` | Cycle permission modes |
| `Ctrl+B` | Switch between the main and side conversations |
| `Ctrl+J` | Insert a line break in the composer |

## Composer

| Key | Action |
|---|---|
| `Enter` | Send; while Mu is running, queue the message for after the run |
| `Shift+Enter`, `Ctrl+Enter`, `Alt+Enter` | Insert a line break, on terminals that report the modifier |
| `\` then `Enter` | Insert a line break, on every terminal |
| `Tab` | Complete the highlighted command or file; while Mu is running, send the draft now, or the newest queued message when the draft is empty |
| `Alt+Up` | Edit the most recently queued message |
| `Esc` | Stop a running turn and return queued messages to the composer; clear a started `!` command; close an idle side conversation |
| `/` at the start of an empty line | Open the command menu |
| `@` | Mention a file |
| `Ctrl+V`, `Alt+V` | Attach the clipboard's image |
| `Backspace` after `[image N]` | Remove that image |
| `!` at the start of an empty line | Enter shell mode and run a command without the model |

## Review mode

| Key | Action |
|---|---|
| `Enter` | Expand or collapse the selected row |
| `/` | Search the transcript |
| `x` twice | Stop the selected background subagent |
