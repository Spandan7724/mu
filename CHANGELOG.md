# Changelog

## 0.5.8 — 2026-12-29

### Terminal

- Press `Shift+Up` or `Shift+Down` in an empty composer to adjust the model's reasoning
  level. If a run is in progress, the change applies to the next turn.
- `/keybindings` now lists the shared composer shortcuts in both views and includes
  previously missing shortcuts for tasks, review, and menus.

### Browser

- `select` and `fill_form` can pick options from read-only dropdowns. Place names can
  omit the region, so “Bengaluru, India” matches “Bengaluru, Karnataka, India”.
- Invisible loading indicators no longer delay form updates.
- The agent now asks you to take over a CAPTCHA only if it can't complete it.
- On Linux with Xvfb, `hidden` runs the browser on a private virtual screen. Hidden
  sessions refuse to reuse a profile with visible windows and clean up cancelled launches.

### Browser host API

- Hosts can read long pages in full, fill fields by reference, inspect dropdown choices,
  and close open lists without selecting an option.
- Hosts can display the browser page and forward mouse and keyboard input. Handoffs
  honor cancellation and wait for outstanding widgets before returning control.

## 0.5.7 — 2026-12-27

### Fullscreen

- Streaming thinking draws open in place and a click folds it to its one-line row.
- When thinking commits it stays as an expandable row instead of disappearing.
- `Ctrl+O` opens every thinking block along with the calls.

## 0.5.6 — 2026-12-27

### Highlights

- **Subagents run in the background and resume later.** `task` and `counsel` return an id
  at once, so the agent keeps working or waits without polling, and reports arrive
  together. Completed workers keep their conversation for follow-ups in the same session.
- **Fullscreen subagent screens.** Opening a subagent takes over the whole screen with
  its own conversation, composer and a kind-coloured `subagent · <kind>` badge; `Esc`
  returns to the main conversation.
- **Tinted diffs.** Added and removed rows in the fullscreen `/diff` window carry green
  and red backgrounds in both layouts.

### Subagents

- `task` and `counsel` always start in the background, and `run_in_background` is gone.
  Background results arrive together when all workers finish, while errors and reports
  starting with `Blocked:` arrive sooner.
- `subagent_status({waitSeconds:600})` waits for running workers. A message from you or
  the main agent interrupts the wait, and a `task` worker answers questions and continues
  its assignment.
- Completed `task` and `counsel` workers appear under `history` in the tasks panel and
  can be resumed by sending them a message from the panel or with `subagent_send`.
- Clarified in the docs what the main agent sees from a subagent.

### Fullscreen and inline

- A subagent's screen takes over the terminal, with a kind-coloured badge (`task`,
  `recall` or `counsel`) and its own composer title. Shell windows still float over the
  conversation.
- Each conversation pane keeps its own scroll position, `Ctrl+O` expansion and search
  state.
- The tasks panel has a `history` tab, switches tabs with `Left` and `Right`, and its
  overflow line tracks the scroll window (`… N above`, `N more`).

### Browser agent

- Parallel sub-task browser lanes are uncapped by default (was three). Set
  `browser.maxLanes` in `~/.mu/config.json` to cap them; the prompt and `/browser` show
  the limit. Invalid limits are rejected.

### Errors and prompts

- Provider errors in the TUI are shorter: connection drops read `Connection lost`, JSON
  error payloads show their message, and usage caps report when they reset.
- A 429 usage cap is no longer retried.
- The coding prompt prefers Markdown tables and unboxed diagrams in chat.

### Layer packages

`@mu-agent/agent`:

- `ChildControl.stop` is optional; a completed worker only registers `send`.
- `ChildAgentOptions.initialMessages` starts a child with existing messages.
- `Agent.onPendingInput` registers a wake callback for pending input; `Agent.notify`
  accepts related messages.
- The `task` tool no longer takes `run_in_background`; `task` and `counsel` start in the
  background, and `subagent_send` resumes a completed same-session worker.

`@mu-agent/ai`:

- `classifyHttpError` returns `api` for a 429 with `usage_limit_reached`, so it is not
  retried.

## 0.5.5 — 2026-12-25

### Highlights

- **Browser agents work in background tabs.** Mu opens and controls tabs without selecting
  them in Chrome, so it doesn't take desktop focus, and parallel sub-tasks each get their
  own background tab.

### Browser agent

- `/background [on|off]` switches between background tabs and showing the work, with a
  window per sub-task. Running sub-tasks keep their current mode, and the choice is saved
  as `browser.background` in `~/.mu/config.json`.
- Dialogs in an unselected tab can be answered, and closing an opener moves to its popup.

## 0.5.4 — 2026-12-25

### Highlights

- **Fold finished turns in fullscreen.** When a turn finishes, its steps fold into one row
  above the answer, such as `worked for 6m 52s · edited 3 files +61 −12, ran 9 commands`.
  Click the row or press `Ctrl+O` to see the steps, or set `"foldTurns": false` to keep
  them on screen.
- **Reload extensions without restarting Mu.** `/reload-extensions` saves the session and
  reopens it in the same terminal with a fresh extension runtime.
- **Quieter steps.** The calls each step makes now sit in one row under the agent's
  message, with no agent mark, in both fullscreen and inline.

### Fullscreen and inline

- Clicking a row keeps it in view when what it opens is taller than the pane.

### Commands

- `/reload-extensions` reloads extensions and reopens the current interactive session.
  `/reload` still refreshes instruction files only. On systems without process
  replacement, restart Mu manually.

## 0.5.3 — 2026-12-21

### Highlights

- **Shell edits appear as edits.** A bash command that changes files shows `Edited N files
  +A −R` and groups with native edits. Expanding it shows the command and its output before
  the per-file diffs.

### Coding prompt

- The agent can use shell commands or Python scripts for repetitive or multi-file changes
  and verifies the resulting diff, while targeted changes still use edit.

## 0.5.2 — 2026-12-20

### Highlights

- **Review changes in fullscreen with `/diff`.** Switch between the session and the last
  prompt, filter files by path with Ctrl+F, and compare whole files side by side. Send mu
  feedback on a change, selected lines or a whole file.
- **Press Ctrl+P to run a slash command without losing your draft.** Commands go into
  history, and undo, redo and fork leave your draft in place.
- **Click Jump to latest** to return to the newest reply after scrolling up.

### Fullscreen and syntax highlighting

- Long code blocks highlight faster as they stream. The new palette distinguishes
  properties and function calls, and comments are easier to read on dark backgrounds.
  Diffs track multiline strings and comments separately on each side.
- Fullscreen code blocks no longer have a background panel. An accent dot replaces the
  `mu` label at the start of each reply.

### Fixes

- Diff actions keep their original targets even if the selection changes. You can review
  the last prompt's changes even when the session has no net changes.
- Copying wrapped code keeps the space between words. Narrow message boxes no longer
  clip draft text, and clicking after a run of wrapped spaces places the cursor correctly.
- Fullscreen no longer redraws after exit.

### Layer APIs

- `@mu-agent/agent`: `Agent.lastTurnDiff()` returns the last turn's changes, and
  `Agent.changedFile()` loads a single file for review.
- `@mu-agent/core`: `CheckpointDiffOptions` lets callers limit a diff to specific
  `resources` and choose how many lines of `context` to include.
- `@mu-agent/tui`: `growingCodeParts()` and `highlightCodePart()` support incremental
  highlighting. `wrapEditorLine()` preserves draft offsets across soft wraps.

## 0.5.1 — 2026-12-18

### Fixes

- Mu no longer crashes at startup when a provider's model list can't be reached (for
  example offline, `getaddrinfo ENOTFOUND api.inceptionlabs.ai`). The failure is reported
  as a warning and that provider keeps its cached models.

## 0.5.0 — 2026-12-15

### Highlights

- **Mu opens fullscreen.** `mu` and `mu browser` now use the whole terminal. The composer
  stays in place while you scroll the conversation, and menus, approvals and diffs open in
  floating windows. See [Fullscreen](packages/cli/docs/using-mu.md#fullscreen).
- **The previous interface is still here.** Run `mu --tui-mode inline`, or set
  `"tuiMode": "inline"` in `~/.mu/config.json`, to keep the conversation in your terminal's
  scrollback.

### Fullscreen

**Reading and searching**

- Scroll with the wheel or Page Up. Your place stays fixed while new output arrives, and
  Ctrl+End follows it again. Ctrl+Up and Ctrl+Down jump between your prompts.
- Click a group to list its calls, and a call to see its output. Ctrl+O opens or closes
  everything.
- Ctrl+F searches the conversation, including inside closed calls, and works in subagent
  and shell windows too.
- Replies stream in whole words, and tables grow a row at a time, so text already on
  screen doesn't move.
- PNG attachments and tool results show as images in kitty and Ghostty. `MU_IMAGES`
  overrides the detection.

**Mouse, selection and copy**

- Drag to copy from the conversation, a window or a preview. Wrapped lines are rejoined.
  Double-click takes a word and triple-click a line.
- Ctrl+click or Alt+click opens a link. Over SSH, Mu copies the address instead.
- In the composer, click to place the caret and select draft text with the mouse or
  Shift+arrows. Ctrl+C copies it, Ctrl+X cuts it, and typing replaces it.
- Answer an approval by clicking an option.

**Menus and windows**

- The welcome screen lists the folder's last three sessions: press Tab, then Enter to
  resume one. Its opening animation is off over SSH; set `"welcomeAnimation": false` to turn
  it off everywhere.
- `/` opens a palette with commands in groups.
- `/resume` shows the selected session's latest exchange beside the list.
- `/model` and `/subagents` change the reasoning level with Left and Right.
- `/diff` lists the changed files. Press Delete twice to put one file back as it was before
  the session.
- `/mcp` lets you pick a server and then an action.
- `MU_ACCENT` sets the accent color.

Fullscreen hasn't been tested by hand in iTerm2 or Windows Terminal. `mu agents` keeps its
own screen, and `--tui-mode` doesn't apply to it.

### Both interfaces

- `/context` is new and shows what fills the context window.
- In `/resume`, Tab lists sessions from every folder. Choosing one from another folder
  shows and copies the command that resumes it there.
- The composer takes Ctrl+A, Ctrl+E, Ctrl+U, Ctrl+K, Ctrl+W, Alt+Backspace and word
  movement with Alt or Ctrl and the arrow keys.
- Long hyphenated words wrap after a hyphen, and a word that exactly fills a row stays on it.
- Hebrew, Arabic, Devanagari and other text with combining marks lines up correctly.
- Suspending Mu with `kill -TSTP` gives the shell a clean terminal, and resuming redraws
  the app.

### Layer packages

No exports were removed.

`@mu-agent/tui`:

- New screen engine for apps that own the whole terminal: `ScreenRenderer`, `ScrollView`,
  layout helpers, and `HeadlessTerminal` for tests. See
  [Fullscreen rendering](packages/tui/README.md#fullscreen-rendering).
- `new InputDecoder({ mouse: true })` decodes mouse and focus events. This adds `mouse` and
  `focus` to the `InputEvent` type, so an exhaustive `switch` over it needs two more cases.
- `Editor` has selection, word movement and line-editing methods.
- `renderMarkdown` takes `partialLastLine` for text that is still streaming.
- `Terminal` handles `SIGTSTP` and `SIGCONT`. Set `onResume` to redraw after a resume.

`@mu-agent/agent`:

- `agent.revertFile(path)` restores one file to its state before the session and tells the
  model.
- `FileSessionStore.recent()` lists sessions by last use, reading only the start of each file.
- `/mcp` returns its server list as `McpCommandData`.

`@mu-agent/core`:

- `Command.group` names the menu section a command belongs to.

## 0.4.2 — 2026-12-11

### Terminal UI

- Your messages appear in bright white on dark terminals. Light terminals are unchanged.
- File citations at the end of a paragraph stay together on their own row, even when
  separated by middle dots, dashes, or words such as “and”.

## 0.4.1 — 2026-12-09

### CLI and terminal UI

- `/copy` copies the last answer as Markdown.
- Markdown tables wrap long cells and stack rows in narrow terminals. Boxed tables
  retain their row breaks when copied from Ghostty. Inline code and file citations
  are easier to distinguish.
- Live thinking takes one row; completed thinking remains available in Ctrl+O review.
- Browser hand-off can resume after you solve a CAPTCHA without leaving the page.
- On Windows, shell commands prefer `pwsh` when available, preserve native exit codes,
  and use UTF-8. Shell hooks run in PowerShell.
- `/resume` and opening a fork show the session's context use again instead of 0.0%.

### `@mu-agent/agent`

- `@mu-agent/agent` takes `zod` as a peer dependency (`^4.4.3`) and uses your project's
  copy. With 0.4.0, `npm install @mu-agent/agent zod` installed a second zod, and tools
  defined with it failed to typecheck.

## 0.4.0 — 2026-12-09

### Layer packages

Mu's layers are published as their own packages at mu's version, for agents built on them:
`@mu-agent/ai`, `@mu-agent/core`, `@mu-agent/agent` and `@mu-agent/tui`. They are ES
modules with declarations and run on Node.js 22+ and Bun. `@mu-agent/mu` depends on all
four at its exact version and its root export re-exports `@mu-agent/agent`. Keep every
`@mu-agent/*` package on one version: a second copy of a layer in one process prints a
warning naming both versions.

API changes for code using `@mu-agent/mu` 0.3.4 or the layers:

- Helpers that read or write files take the caller's locations and no longer default to
  `~/.mu` or `.mu`: `root` on `FileSessionStore`; `authFile` on `createCredentialResolver`
  and the login functions; `folder` on `skillRoots`, `loadMarkdownCommands`,
  `loadMcpConfig` and `loadExtensions`; `cacheDir` on `mcpExtension`. `defaultAuthFile` is
  removed.
- Identity comes from the caller: logins take an `app` (`{ name, mark }`) shown on the
  sign-in page and sent as the OpenAI `originator`; `mcpExtension` takes the `client`
  name and version it gives MCP servers. Skills and MCP servers from the caller's own
  folder report the source `"own"` (was `"mu"`).
- `new Agent()` without a prompt uses a neutral general prompt that does not name mu.
  `createAgent` from `@mu-agent/mu` keeps mu's prompt.
- `detectColorDepth` and `detectTerminalBackground` take overrides as arguments instead
  of reading `MU_FORCE_COLOR` and `MU_BACKGROUND`; `Terminal` takes a `fatalLabel`.
- `isAiError(error)` recognises an `AiError` from any copy of `@mu-agent/ai`.
- The missing-credentials error from `@mu-agent/ai` reads `set <VARIABLE> or pass an API
  key` instead of naming mu's `/login`.
- `@mu-agent/core/testing` exports `FakeProvider` and `fakeModel` for offline tests.
- Helpers only mu uses moved to each package's `/internal` entry, which may change in any
  release.

## 0.3.4 — 2026-12-04

### Highlights

- **Send now or queue a follow-up.** During a run, Enter queues your message and Tab sends
  it into the current run. With an empty draft, Tab sends the newest queued message.
  Esc or Ctrl+C returns unsent messages to the composer.
- **Review work as it streams.** In `Ctrl+O` review, open unfinished writes, edits, and
  thinking. A write or edit stays open when it finishes. If the model sends the path
  last, the live row shows how much it has received while you wait.
- **Attach images to your prompt.** Paste or drop an image into the terminal, or pass
  `--image <file>` to a one-shot run. The `read` tool can also return images to models
  that support them. Large images are resized before they reach the model.
- **Inspect running work.** Press `↓` to see subagents and background shells. Open a
  subagent to read its conversation or send it a message, or open a shell to see its log.
- **Read output that didn't fit.** When a bash result omits its middle, the result and
  expanded tool row point to a saved log in the session folder.

### Terminal UI and providers

- `/model` now picks the model and then its reasoning level. It replaces `Ctrl+T` for
  changing reasoning. llama.cpp models with reasoning controls offer the levels their
  chat template reports; `default` leaves the choice to the model.
- The models.dev catalog is reused for an hour and then checked for changes. Provider
  discovery can run while the public catalog refreshes.
- User messages use a background band instead of a left-edge marker, so copied
  transcripts have less decoration. The light palette uses darker text colors.
- Concurrent mu processes no longer overwrite one another's config, MCP approvals, or
  refreshed OAuth credentials.

### Browser

- A denied action skips that item instead of ending the task. The browser reports
  refused page loads and detects repeated action cycles.
- Dropdown selection verifies choices even when a field shows a shortened label, and
  handoff recognizes dialogs hidden in place without waiting for them to be removed.

### SDK and RPC

- Set a custom system prompt for the main agent and its subagents. The CLI accepts
  `--system-prompt <file>` and `--append-system-prompt <file>`.
- `Agent.sendQueuedNow` and the RPC `send_now` operation move a queued message into the
  current run. RPC prompts also accept image attachments.
- Set `profileOptions.outputFolder` to retain truncated bash output in an in-memory
  coding session. The SDK exports `OutputLocation` for callers that supply separate
  write and read paths.

**Full commit list:** https://github.com/Spandan7724/mu/compare/v0.3.3...v0.3.4

## 0.3.3 — 2026-11-17

### Highlights

- **Skills' own files are reachable.** The file tools of both agents now reach skill
  folders, so a skill's `references/` and `scripts/` can be read from any project, and
  skills can be created and edited with read/write/edit (edits ask in default mode).
  Symlinked skills work.
- **`--add-dir` and `/add-dir`.** Give the file tools another folder: `--add-dir <folder>`
  (repeatable) for the run, or `/add-dir <path>` for the current session only. A session's
  folders come back on resume and `/fork`, not in new sessions; `/add-dir` alone lists
  them. Only you can add folders: any other path stays refused in every permission mode,
  including yolo and autonomous.

### Changes

- The `@` file picker respects ignore rules, skips dependency and cache folders, hides
  `.git`, and lists folders on disk after a slash. Tab opens a folder; Enter mentions it.

### Browser

- The browser agent reads skills under `~/.mu/skills` (they were refused as mu's own
  state). Uploads and `delegate` follow the same folders as the file tools.

## 0.3.2 — 2026-11-14

### Highlights

- **Bash shows the files a command changed.** In a git repository, each command that may
  write is checkpointed; its row ends `· N files +A −R` and expands to the output followed
  by the diffs. Changed files carry over through compaction.
- **Interrupted runs say so.** A stopped run ends `interrupted · esc · 3m 39s` (also after
  resume) instead of `worked for`, and the model is told it was interrupted and by whom, so
  it no longer invents a reason. `mu agents` lists such runs as `interrupted`.
- **Thinking opens and hides.** A thinking block longer than its row takes the `›` marker
  and opens to its full text in review. `/show-thinking [on|off]` hides thinking in the TUI
  and `mu agents`; it only changes the display and is saved as `showThinking`.

### Changes

- Images never reach a model that cannot read them. Tools learn whether the current model
  accepts images, leftover images are replaced with a note, and a provider that refuses
  images is retried once without them and then remembered. After `/model`, the browser
  uses the new model instead of a stale one.

### Browser

- **Faster, more complete settle.** Page-initiated writes and endless background traffic
  no longer hold an action; a visible loading indicator does. Pages whose network never
  goes quiet return once the viewport has been unchanged for 3 s. On public sites settle
  time fell by about a quarter to a third (p90 10–12 s → 5–7 s).
- Settle checks the DOM is still quiet when it finishes, so half-drawn responses are not
  read, and reports unfinished work to the model instead of waiting it out.
- mu waits for an edit to save before leaving a page it typed into, and closes tabs
  through the page so "leave site?" dialogs reach the model.
- Pages keep rendering in a window on a hidden workspace: mu restarts stalled animation
  frames before reading the page. The README describes a Hyprland `render_unfocused` rule
  that avoids the restart.
- A headless browser closes when mu exits. A visible window stays open for the next run,
  including one a headless run re-attached to.
- Page capture retries when a node handle disappears mid-capture.

### Terminal UI

- The interrupted-run row is dim like the other status rows.
- Review: Enter opens a tool row or a `›` thinking row; `Alt+T` collapses everything
  opened.

### SDK and RPC

- Tools receive a `ToolCallContext` (`model`, `acceptsImages`) as a new optional last
  argument to `execute`; `tool()` handlers get `model` and `acceptsImages`.
- `Agent.abort({ by, via })` records who stopped a run; an aborted run ends with an
  `interrupted` message (`INTERRUPTED_TYPE`, `Interruption`). The RPC `abort` op takes
  optional `by` (`user` | `host`, default `user`) and `via`.
- Browser `keepOpen` defaults to `true` for a visible window and `false` when headless.

**Full commit list:** https://github.com/Spandan7724/mu/compare/v0.3.1...v0.3.2

## 0.3.1 — 2026-11-12

### Highlights

- **`/fork` picks where to branch.** Start a new session from before any earlier prompt, or
  copy the whole conversation with "here". The original session is left untouched.
- **`/skills` turns each skill on, manual or off.** Manual skills run only when you invoke
  them with `/name` or `$name`; off skills are ignored. Choices are saved by skill name in
  `~/.mu/config.json`.
- **`/cost` breaks down spend** by source (main turns, subagents, tools, compaction,
  `/btw`) and by model, and shows what fills the context window.

### Changes

- **`/btw` is a fixed read-only side conversation.** It can read files, list folders, run
  inspection commands and check background tasks. Everything else is denied rather than
  asked, configured denies still hold, and skills, MCP and subagents stay out of it. Its
  spend counts toward the session.
- `$name` attaches the named skill's instructions as hidden context, the same as `/name`.
- Codex models no longer offer the `ultra` alias; a saved `ultra` setting falls back to
  `max` instead of being rejected.
- Recall groups a fork's copied history under the entries it was copied from.

### Providers and cost

- Better prompt caching: Anthropic requests mark the last two user turns as cache
  breakpoints, and direct OpenAI requests send a cache key.
- The SSE parser treats a CRLF split across two chunks as one line ending.

### Reliability

- Every tool call gets a result after an interrupt, so an aborted turn never leaves a call
  unanswered. Parallel tool calls share one pool and report as each one settles.
- A refused `bash` call reads as denied or blocked instead of `exit ?`.
- The agent view shortens long command descriptions, so attaching no longer kills the
  worker.
- Session files grow by appending instead of being rewritten; listing sessions reads only
  their headers.

### Performance

- Streamed updates cross RPC, `mu -p --json` and the agent view as deltas instead of the
  whole partial message per token, and the agent roster is no longer rewritten per token.
- Streaming tool arguments are parsed on a timer instead of on every fragment.
- Faster TUI layout: a no-wrap fast path, remembered rows and markdown blocks, a cached
  review screen and row-level repaint.

### Terminal UI

- Parallel tool rows appear in call order and show each result as it settles.
- User turns carry a seafoam edge on every row with text.
- The running spinner is a one-cell braille eater whose tail grows every half lap.
- The `/btw` window titles its composer "side", drops the header row and shows its keys on
  the location row. The footer drops parts instead of truncating when space runs out.

### SDK and RPC

- **Wire format:** `message_update` events over RPC and `mu -p --json` carry only the
  `delta`, not the accumulated `message`. Rebuild the partial message with
  `WireEventDecoder`, or `toWireEvent` to produce the same format. `toolcall_start` and
  `toolcall_end` deltas now carry the tool name, and `toolcall_end` carries the parsed
  arguments.

**Full commit list:** https://github.com/Spandan7724/mu/compare/v0.3.0...v0.3.1

## 0.3.0 — 2026-11-03

### Breaking changes

- **The `todo` plan tool is gone** from the coding and browser profiles, and the SDK no
  longer exports `todoTool`, `TodoStore`, `renderTodos` or `TodoItem`. With/without evals
  on both profiles found no quality gain and up to 60% more time per task. Saved sessions
  still show their old plans.
- **The `search` subagent is removed.** Investigation is the main agent's work, or a `task`
  you ask for. A saved `search` pin is ignored, and old sessions still show `search` rows.
- **`task` subagents run only when asked:** by you, by operating or project instructions,
  or by a skill. The agent no longer delegates on its own.
- **In `mu -p`, `/model` and `/thinking` only list.** They never change saved defaults; use
  `--model` and `--thinking` to configure a run.
- **SDK:** `agent_end` is published after the turn's checkpoint and session save.

### Background work

- Move a running shell command or subagent to the background with `ctrl+z`, or with `b` on
  the selected row in transcript review. The model is told you want to keep working, so it
  does not wait on it. SDK: `Agent.backgroundToolCalls`; RPC: the `background_tools` op.
- Background `task` subagents, with `subagent_status`, `subagent_send` and `subagent_stop`.
  They follow the parent's live permission mode and share its budget.
- A background command or subagent finishing wakes a running agent, and `task_output` can
  wait for one.
- Press `x` twice in transcript review, or use `mu agents`, to stop a background command or
  subagent. The model is told that you stopped it.

### Skills and MCP

- Skills are found in other agents' skill folders as well as mu's own.
- MCP tools reach the model through `mcp_open`, `mcp_describe` and `mcp_call`. Servers start
  lazily, configs from other agents are picked up, and `${VAR}` placeholders work.
- `mu -p` runs skills and markdown commands.
- Invoking a skill or markdown command shows only what you typed. The instructions reach the
  model as hidden context.
- An MCP server's calls fold into one row marking each tool. `/mcp` and `/skills` reply on
  every surface, and approvals name the server's tool.

### Permissions

- Each command in a shell line is judged on its own, so `ls && rm -rf x` no longer passes as
  an inspection.
- Approvals show the rule they would add, can allow for the session, and take a typed
  reason when you deny. `/permissions` lists and removes saved rules.
- Prefix rules are saved to a gitignored local config, and configured denies hold in every
  mode, including full access.
- The permission mode is remembered per profile, including full access. Mode changes show
  in the footer instead of the transcript.

### Checkpoints and undo

- Inside a git repository, checkpoints record what the repository does not ignore. They
  rehash only changed paths and skip large untracked files. Outside a repository, and in
  your home directory or `/`, edits and writes can still be undone.
- `/track` and `/untrack` add ignored files or folders to checkpoints.
- Turn checkpoints off with `--no-checkpoints` or `checkpoints.enabled` in config.
- Faster checkpoints:
  - the before-turn checkpoint runs alongside the provider request;
  - read-only turns reuse it;
  - edit-only turns capture just the files they change;
  - stores repack in the background.
- `ctrl+c` cancels a slow checkpoint, a stale git index lock no longer blocks snapshots, and
  undo removes folders left empty by the files it deletes.

### Subagents

- Subagents run on your current model: `task` at your reasoning level, `recall` at `low`,
  and `counsel` one level above yours (at least `high`, at most `xhigh`).
- `/subagents` shows each role's model and level. Its editor can pin `task`, `counsel` or
  `recall` to any model you can use; pins are saved per profile.
- Name a model or level in a request ("use terra at low for them") and the delegation runs
  on it. An ambiguous or misspelled name makes the agent ask instead of guessing.

### Providers and models

- **Inception Labs** (`inception`): Mercury 3, 2.5 and 2, via `/login` or
  `INCEPTION_API_KEY`, with model discovery and reasoning levels.
- **Failed turns retry.** A turn that fails from a mid-stream overload, a rate limit, a
  dropped connection or a stalled stream runs again after the server's retry-after: up to 4
  attempts, waiting at most 10 minutes. Failed attempts are never sent back to the model.
- A reasoning request never falls back to off. Models with guessed metadata are marked
  inferred, and runs warn when the chosen thinking level is not offered.
- OpenAI fixes:
  - `cache_write_tokens` count as cache writes;
  - citation markup is stripped;
  - reasoning summary parts are kept separate;
  - a model call that returns nothing says so.
- Structured output reminds the model to report before failing, and failures carry the
  provider's error.

### Headless `mu -p`

- It now behaves like the app. Background tasks still running get one notice turn before
  they are stopped, and a browser hand-off is awaited in a visible window.
- `--thinking` sets the reasoning level for the run. `/diff` and `/undo` print text, and
  `/export` works.
- With `--json`, `/model` and `/thinking` return JSON data, and the output ends with a
  `result` line carrying the session id.
- Each reply prints once it is complete, so a retried attempt leaves no partial text.

### Terminal UI

- New transcript layout:
  - bodies step in two columns instead of sitting behind a rail;
  - thinking is dim italic;
  - one spacing rule for history and live rows;
  - background tasks sit in a rounded bracket.
- Transcript review (`ctrl+o`) scrolls with the mouse wheel and touchpad. It opens on the
  alternate screen and leaves your scrollback untouched.
- Diffs:
  - counts match git;
  - a dim `⋮` marks skipped lines between hunks;
  - large rewrites diff exactly;
  - running edits count lines instead of previewing a diff.
- Queued steers and follow-ups show in full above the composer.
- Web searches fold into exploration rows, and multi-line commands are one row until
  expanded.
- `/thinking` sets or lists the active model's reasoning level. The footer shows the
  permission mode.
- Smoother redraws: rows rebuild from the first changed item, and shrinking frames clear in
  place.
- The running spinner is a bouncing comet. Emoji width follows presentation, so symbols like
  `▪` take one cell.
- Up-arrow history recalls a command chosen from the `/` popup.

### Browser agent

- `select` and `fill_form` wait for a dropdown's search results instead of failing on
  "Loading…".
- Clicks on scrolled pages no longer report a false cover.
- Typing into a list combobox opens its list, and the agent is told when typed text is not
  a choice.
- The loop detector catches repeating call sequences, not only identical consecutive calls.

**Full commit list:** https://github.com/Spandan7724/mu/compare/v0.2.4...v0.3.0
