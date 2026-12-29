# Keybindings

`/keybindings` shows shortcuts for the interface you're using.

## Anywhere

| Key | Action |
|---|---|
| `Ctrl+C` | In fullscreen, copy and clear a selection first. Otherwise, stop a run, clear the composer or press twice on an empty composer to exit |
| `Ctrl+O` | In the inline app, open review mode. In fullscreen, expand all calls and thinking blocks or collapse them again |
| `Ctrl+Z` | Move eligible running tools to the background |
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
| `Ctrl+A`, `Ctrl+E` | Move to the start or end of the line |
| `Ctrl+U`, `Ctrl+K` | Delete to the start or end of the line |
| `Alt+Left`, `Alt+Right` | Move one word back or forward. `Ctrl+Left` and `Ctrl+Right` also work |
| `Ctrl+W`, `Alt+Backspace` | Delete the preceding word |
| `Esc` | Stop a running turn and return queued messages to the composer; clear a started `!` command; close an idle side conversation |
| `/` in an empty composer | Open the command menu |
| `Ctrl+P` | Open the command menu while keeping your draft |
| `Shift+Up`, `Shift+Down` | Increase or decrease the model's reasoning level by one supported step. During a run, the change applies to the next turn |
| `@` | Mention a file |
| `Ctrl+V`, `Alt+V` | Attach the clipboard's image |
| `Backspace` after `[image N]` | Remove that image |
| `!` at the start of an empty line | Enter shell mode and run a command without the model |

## Review mode

In the inline app, press `Ctrl+O` to enter review mode.

| Key | Action |
|---|---|
| `Enter` | Expand or collapse the selected row |
| `/` | Search the transcript |
| `x` twice | Stop the selected background subagent |

## Fullscreen

In [fullscreen](using-mu.md#fullscreen), you review output in the conversation.

| Key or action | Effect |
|---|---|
| `Page Up`, `Page Down` | Scroll the conversation, a subagent's screen or a visible session preview |
| `Ctrl+Home`, `Ctrl+End` | Jump to the start or follow the latest output. While you're scrolled up, you can also click **jump to latest** |
| `Ctrl+Up`, `Ctrl+Down` | Jump to the previous or next prompt |
| `Ctrl+F` | Search the conversation, a subagent's screen or the shell window. In the shell window, `/` also starts a search |
| `Enter` or `Up` in search | Move to an older match |
| `Down` in search | Move to a newer match |
| `Ctrl+U`, `Esc` in search | Clear the query or close search |
| `Down` with an empty composer | List running work and completed subagents. Use `Left` or `Right` to switch tabs and `Enter` to open an item |
| `Enter` in a subagent's screen | Send a message or [resume a completed subagent](subagents.md#talk-to-a-subagent-or-resume-its-work) |
| `Ctrl+Left`, `Ctrl+Right` in a subagent's screen | Switch between running subagents |
| `Esc` in a subagent's screen | Clear a draft, then return to the main conversation |
| `x` twice in a shell window | Stop the running command |
| `Left`, `Right` in `/model` | Choose a reasoning level. Press `Enter` to apply the model and level |
| `Left`, `Right` in `/subagents` | Change the role's reasoning level immediately. Press `Enter` to choose a model |
| `Tab` on the welcome screen | Choose a recent session; `Enter` resumes it, `Esc` goes back |
| `Tab` in `/resume` | Switch between this folder and every folder for the current profile |
| Mouse wheel | Scroll the pane, menu, preview or long draft under the pointer |
| Click | Expand or collapse a group, call or thinking block, place the caret in the composer or choose a menu item |
| Click an approval option | Answer the request. Click **Deny** once to enter an optional reason and again to confirm |
| Drag, double-click, triple-click | Copy the selection, a word or a whole line |
| Drag, double-click, triple-click in the composer | Select draft text, a word or a line. `Ctrl+C` copies it, `Ctrl+X` cuts it, and typing or pasting replaces it |
| `Shift` with `Left`, `Right`, `Home` or `End` | Select draft text. Add `Ctrl` to `Left` or `Right` to select by word. `Shift+Up` and `Shift+Down` extend an existing selection instead of changing reasoning |
| `Ctrl+click`, `Alt+click` | Open an HTTP, HTTPS or file link. Over SSH, Mu copies the address |

### The `/diff` window

In fullscreen, [`/diff`](checkpoints.md#see-what-a-session-changed) opens a window with these keys:

| Key or action | Effect |
|---|---|
| `Ctrl+F` | Filter files by path. Use `↑` and `↓` to choose a match, `Enter` to apply, and `Esc` to clear |
| Any text | Write a message to Mu about the marked lines |
| `Enter` | Send the message and every message you kept, then close the window. While Mu is running, queue them |
| `Tab` while writing | Keep the message and go to the next change |
| `Tab` | Switch between the whole session and the last prompt |
| `Backspace` on lines with a kept message | Edit that message |
| `Ctrl+Up`, `Ctrl+Down`, `Alt+Up`, `Alt+Down` | Go to the previous or next change |
| `Left`, `Right` | Go to the previous or next file |
| `Up`, `Down`, `Page Up`, `Page Down`, `Home`, `End` | Move through the file |
| `Shift+Up`, `Shift+Down`, or drag | Select lines. `Ctrl+C` copies them |
| `Space`, or click the file name | Select or unselect the whole file |
| `Ctrl+L` | Show the file before and after side by side in terminals at least 110 columns wide |
| `Delete` twice in **whole session** | Restore the file to its state before the session. This deletes a file the session created |
| `Esc` | Discard the message, clear the selection or close the window |
