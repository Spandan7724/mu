# Headless runs

`mu -p` runs one prompt without opening the app, prints the result and exits. Use it in scripts, Git hooks and CI jobs.

```sh
mu -p "explain how sessions are saved"
```

The coding agent works in the current directory, as it does in the app. `mu browser -p` runs the [browser agent](browser.md) the same way.

## Allow what the task needs

A headless run can't ask you for approval. When the agent tries something that would ask, Mu denies it, prints the denial to stderr, and the run continues without it. In the default mode, the agent can read and search but not edit files or run commands, so choose a mode for tasks that change things:

```sh
# Edits files without asking; shell commands are still denied.
mu -p "fix the typo in README.md" --permission-mode accept-edits

# Edits files and runs commands without asking.
mu -p "make the failing tests pass" --allow-all --max-turns 40
```

[Permission rules](permissions.md#write-rules) in your config files apply to headless runs too, so you can allow specific commands such as `bun test *` without allowing everything.

## Set a budget

An unattended run should have limits:

| Flag | Stops the run |
|---|---|
| `--max-turns <n>` | After `n` model turns |
| `--max-cost <usd>` | Once the run has cost this many US dollars |

When a run stops at a budget, Mu prints `mu: halted early (<reason>)` to stderr and exits with code `3`.

## Read the output

Without `--json`, Mu writes the agent's replies to stdout and everything else, such as denials, retries and errors, to stderr. A script can use stdout as the answer.

With `--json`, Mu writes one JSON object per line to stdout: every event of the run, followed by a final line with the outcome.

```json
{"type":"result","reason":"done","sessionId":"<session-id>","usage":{...}}
```

The events are the same ones the app and [RPC mode](rpc.md) receive.

## Exit codes

| Code | Meaning |
|---|---|
| `0` | The run finished. |
| `1` | An error, such as a provider failure or missing credentials. |
| `2` | Invalid command-line arguments. |
| `3` | The run stopped at a turn, cost or token budget. |
| `130` | The run was interrupted, for example with `Ctrl+C`. |

## Attach images

`--image <file>` attaches a PNG, JPEG, GIF or WebP file to the prompt. Repeat it for more images:

```sh
mu -p "what's wrong with this layout?" --image before.png --image after.png
```

## Continue a session

Pass `--resume` to continue an earlier session, from the app or from a previous headless run. With `--json`, the `result` line includes the session ID.

```sh
mu --resume <session-id> -p "now add tests for the fix"
```

## Run slash commands

The prompt can be a slash command, including [Markdown commands](commands.md) and skills:

```sh
mu -p "/review-pr 142"
```

## Background commands

When the agent's turn ends, a headless run ends too, and background commands that are still running, such as a development server, are stopped. Before stopping, Mu tells the agent which background commands are still running so it can wait for the ones whose results it needs. Background subagents are different: Mu waits for them to report back and for the agent to answer before it exits.
