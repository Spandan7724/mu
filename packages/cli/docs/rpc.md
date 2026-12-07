# RPC mode

`mu --rpc` runs the agent as a child process that another program controls over stdin and stdout. Each message is one JSON object on its own line. Your program writes operations to Mu's stdin and reads Mu's messages from its stdout. Use RPC mode to drive Mu from a language other than TypeScript, or to keep the agent in a separate process.

```sh
mu --rpc --permission-mode accept-edits
```

The flags you'd pass to `mu` work here too, such as `--model`, `--resume`, `--max-turns` and `--max-cost`. `mu browser --rpc` runs the browser agent.

## A session

Mu writes `{"type":"ready"}` when it's ready for operations. Send a prompt:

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
| `command` | `text` | Run a slash command, such as `"/compact"`. |
| `thinking` | `level` | Change the reasoning level. |
| `resume` | `sessionId` | Switch to a saved session. |
| `remove_queued` | `kind`, `text` | Remove a queued message. `kind` is `"steer"` or `"follow-up"`. |
| `send_now` | `text` | Send a queued follow-up into the current run now. |
| `abort` | | Stop the current run. |
| `stop_subagent` | `subagentId` | Stop a background subagent or background command. |
| `background_tools` | `toolCallIds` | Move running tool calls to the background. |
| `resize` | `cols`, `rows` | Tell Mu the size of your terminal view. |
| `shutdown` | | Exit. |

`images` is an optional list of PNG, JPEG, GIF or WebP file paths, absolute or relative to Mu's working directory.

The `shell`, `snapshot`, `permission_mode` and `cycle_permission_mode` operations are part of the protocol, but `mu --rpc` doesn't support them yet and answers them with an error. Choose the permission mode with `--permission-mode` when you start the process.

## Messages from Mu

| Message | Fields | Meaning |
|---|---|---|
| `ready` | | Mu accepts operations. |
| `event` | `event` | One event from the run. |
| `command_result` | `message`, `data` | The result of a `command` operation. |
| `op_result` | `operationId`, `ok`, `message` | Whether an operation with an `operationId` succeeded. |
| `error` | `message` | An operation without an `operationId` failed, or a line wasn't valid JSON. |
| `shutdown` | | Mu is exiting. |
