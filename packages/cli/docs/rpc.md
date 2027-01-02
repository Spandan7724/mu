# RPC mode

`mu --rpc` runs the agent as a child process that another program controls over stdin and stdout. Each message is one JSON object on its own line. Your program writes operations to Mu's stdin and reads Mu's messages from its stdout. Use RPC mode to drive Mu from a language other than TypeScript, or to keep the agent in a separate process.

```sh
mu --rpc --permission-mode accept-edits
```

The flags you'd pass to `mu` work here too, such as `--model`, `--resume`, `--max-turns` and `--max-cost`. `mu browser --rpc` runs the browser agent.

## A session

Mu writes a `ready` message, with the session's ID and model, when it's ready for operations. Send a prompt:

```json
{"type":"input","text":"list the TODO comments in src/","operationId":"op-1"}
```

Mu streams the run as `event` messages. Each wraps one event from the same stream that the app and `mu -p --json` use:

```json
{"type":"event","event":{"type":"agent_start"}}
{"type":"event","event":{"type":"message_update","message":{...},"delta":{"kind":"text_delta","contentIndex":0,"text":"Found 3"}}}
{"type":"event","event":{"type":"agent_end","reason":"done",...}}
```

When a tool call needs approval, Mu sends a `permission_asked` event. Its `request` includes the tool name, the command or path, a `description`, and a preview of the change:

```json
{"type":"event","event":{"type":"permission_asked","request":{"id":"perm-7","toolName":"bash",...}}}
```

Answer it with the request's `id`:

```json
{"type":"permission_reply","requestId":"perm-7","outcome":"allow"}
```

To end the process, send `{"type":"shutdown"}`. Mu replies with `{"type":"shutdown"}` and exits.

## Operations

Any operation can carry an `operationId`. Mu then answers with an `op_result` that has the same ID and `"ok": true`, or `"ok": false` with a `message`. Without an `operationId`, a failed operation produces an `error` message.

| Operation | Fields | Effect |
|---|---|---|
| `input` | `text`, `images` | Start a run with this prompt. |
| `steer` | `text`, `images` | Send a message into the current run. |
| `follow_up` | `text`, `images` | Queue a message for after the current run. |
| `permission_reply` | `requestId`, `outcome`, `remember`, `message` | Answer a permission request. `outcome` is `"allow"` or `"deny"`. `remember: "session"` allows matching calls until Mu exits, and `remember: true` saves a rule. `message` tells the model why. |
| `command` | `text` | Run a slash command, such as `"/compact"`. What it prints, such as the `/help` list, comes back in the `command_result` message. |
| `shell` | `command` | Run a shell command directly, without the model, like `!` in the app. Its output streams as events and is saved to the session. Refused while a run is active. |
| `thinking` | `level` | Change the reasoning level. |
| `resume` | `sessionId` | Switch to a saved session. |
| `remove_queued` | `kind`, `text` | Remove a queued message. `kind` is `"steer"` or `"follow-up"`. |
| `send_now` | `text` | Send a queued follow-up into the current run now. |
| `permission_mode` | `id` | Switch to a permission mode, such as `"default"` or `"accept-edits"`. |
| `cycle_permission_mode` | | Switch to the next permission mode, like Shift+Tab in the app. |
| `snapshot` | | Ask for the session's current state. Mu answers with a `snapshot` message. |
| `abort` | | Stop the current run. |
| `stop_subagent` | `subagentId` | Stop a background subagent or background command. |
| `background_tools` | `toolCallIds` | Move running tool calls to the background. |
| `resize` | `cols`, `rows` | Tell Mu the size of your terminal view. |
| `shutdown` | | Exit. |

`images` is an optional list of PNG, JPEG, GIF or WebP file paths, absolute or relative to Mu's working directory. To place images within the message, you can instead send a list of `{"path":"shot.png","offset":12}` objects. Each offset counts UTF-16 code units from the start of `text`. Each image must follow a nonblank text segment. Both forms accept up to 20 images.

## Messages from Mu

| Message | Fields | Meaning |
|---|---|---|
| `ready` | `sessionId`, `model`, `contextWindow`, `thinking`, `thinkingLevels` | Mu accepts operations. |
| `event` | `event` | One event from the run. |
| `command_result` | `message`, `data` | The result of a `command`, `permission_mode` or `cycle_permission_mode` operation. |
| `snapshot` | `snapshot` | The answer to a `snapshot` operation: the visible messages, model, usage, context use, whether a run is active, running background work, the permission modes and the current one, and the available slash commands. |
| `op_result` | `operationId`, `ok`, `message` | Whether an operation with an `operationId` succeeded. |
| `error` | `message` | An operation without an `operationId` failed, or a line wasn't valid JSON. |
| `shutdown` | | Mu is exiting. |
