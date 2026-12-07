# Event types

Everything that happens during a run is reported as an event. The same events reach every consumer: the app, `mu -p --json`, [RPC mode](rpc.md), the [SDK's](sdk.md) `stream()` and `subscribe()`, and [extensions](extensions.md). Every event is a JSON object with a `type` field.

## Order of a run

A run that makes one tool call produces events in this order:

```text
agent_start
message_start, message_end            your prompt
turn_start
message_start                         the model's reply begins
message_update ...                    streamed text, thinking and tool-call arguments
message_end                           the reply is complete
tool_execution_start
tool_execution_update ...             output while the tool runs, for tools that stream it
tool_execution_end
message_start, message_end            the tool result
turn_end
usage_updated                         totals after this turn
turn_start                            the model sees the result and replies again
...
turn_end
usage_updated
agent_end
```

Permission, compaction, background-command and subagent events can appear anywhere between `agent_start` and `agent_end`. Background commands and subagents can also report after `agent_end`.

## Run and turn

| Type | Fields | Meaning |
|---|---|---|
| `agent_start` | | A run started. |
| `agent_end` | `messages`, `reason`, `interruption` | The run ended. `reason` is `"done"`, `"aborted"`, `"budget"`, `"maxTurns"` or `"error"`. With `"aborted"`, `interruption` can say who stopped it: `{ "by": "user" }` or `{ "by": "host" }`, with an optional `via` such as the key pressed. |
| `turn_start` | | Mu is sending a request to the model. |
| `turn_end` | `message`, `toolResults` | The model's reply and the results of the tools it called. |
| `usage_updated` | `sessionTotals`, `contextTokens`, `contextPercent` | Token and cost totals for the session, and how full the context window is. |
| `provider_retry` | `attempt`, `maxAttempts`, `delayMs`, `errorMessage`, `scope` | A request failed on a temporary provider error, such as a rate limit, and Mu retries after `delayMs`. |
| `thinking_adjusted` | `model`, `requested`, `level` | The model doesn't offer the requested reasoning level, so Mu uses `level`. |
| `notices_held` | `count` | Results from background work are waiting for your next message, because you stopped the run. |

## Messages

| Type | Fields | Meaning |
|---|---|---|
| `message_start` | `message` | A message was added: your prompt, the model's reply as it begins, a tool result, or a message from Mu. |
| `message_update` | `message`, `delta` | Part of the model's reply arrived. |
| `message_end` | `message` | The message is complete. |

`delta.kind` says what arrived:

| `kind` | Fields |
|---|---|
| `text_start`, `text_end` | `contentIndex` |
| `text_delta` | `contentIndex`, `text` |
| `thinking_start`, `thinking_end` | `contentIndex` |
| `thinking_delta` | `contentIndex`, `text` |
| `toolcall_start` | `contentIndex`, `toolCallId`, `toolName` |
| `toolcall_delta` | `contentIndex`, `argsFragment`: part of the arguments' JSON text |
| `toolcall_end` | `contentIndex`, `toolCallId`, `toolName`, `args` |

`contentIndex` is the position of the block in the message's `content`.

In the SDK and in extensions, `message_update` also carries `message`, the reply so far. On the wire, in `--json` output and RPC mode, `message_update` has only `delta`, because resending the whole reply with every fragment would grow with the square of its length. Rebuild the reply from the deltas, starting from the `message` in `message_start`.

## Tools and permissions

| Type | Fields | Meaning |
|---|---|---|
| `tool_execution_start` | `toolCallId`, `toolName`, `args`, `backgroundable` | A tool call started. `backgroundable` is `true` when the call can be moved to the background. |
| `tool_execution_update` | `toolCallId`, `partial`, `details` | Output so far from a running tool. |
| `tool_execution_end` | `toolCallId`, `result` | The tool call finished. `result` is the tool-result message. |
| `permission_asked` | `request` | A tool call needs approval. `request` has `id`, `toolCallId`, `toolName`, `permission`, `pattern`, `description` and an optional `preview` of the change. Answer it with the request's `id`. |
| `permission_resolved` | `requestId`, `outcome`, `remembered` | The request was answered `"allow"` or `"deny"`. `remembered` is `true` when the answer saved a rule. |
| `web_search_start`, `web_search_end` | `search` | The provider's hosted web search ran a search or opened a page. |

## Compaction

| Type | Fields | Meaning |
|---|---|---|
| `compaction_start` | `layer`, `trigger`, `contextTokensBefore` | Compaction started. `trigger` is `"manual"` for `/compact`, `"threshold"` when the context filled up, `"overflow"` after the provider rejected a request as too long, or `"model-change"` after switching to a model with a smaller context window. |
| `compaction_update` | `layer`, `stage`, `toolResultsCleared`, `progress` | Progress. `stage` is `"clearing-tool-output"`, `"summarizing"` or `"installing"`. |
| `compaction_end` | `layer`, `status`, `tokensFreed`, `contextTokensBefore`, `contextTokensAfter`, `errorMessage` | Compaction finished. `status` is `"completed"`, `"failed"`, `"cancelled"` or `"noop"`. |

## Background commands

| Type | Fields | Meaning |
|---|---|---|
| `task_started` | `taskId`, `command`, `background`, `startedAt` | A shell command started. `background` is `true` when it runs in the background. |
| `task_output` | `taskId`, `chunk` | Output from the command. |
| `task_exited` | `taskId`, `exitCode`, `status` | The command ended. `status` is `"exited"`, or `"killed"` when it was stopped. |

## Subagents

These events cover subagents that run in the background after the tool call that started them returns.

| Type | Fields | Meaning |
|---|---|---|
| `subagent_started` | `subagentId`, `toolCallId`, `kind`, `description` | A subagent started. `kind` is the subagent's name, such as `task`. |
| `subagent_progress` | `subagentId`, `details` | Progress from the subagent. |
| `subagent_ended` | `subagentId`, `status`, `content`, `details` | The subagent finished. `status` is `"done"`, `"error"` or `"stopped"`, and `content` is its report. |

## Messages and content

Each `message` has a `role` and a `timestamp` in milliseconds:

| `role` | Fields |
|---|---|
| `user` | `content`: text and image blocks |
| `assistant` | `content`, `model`, `usage`, `stopReason` (`"end"`, `"toolUse"`, `"length"`, `"aborted"` or `"error"`), `errorMessage` |
| `toolResult` | `toolCallId`, `toolName`, `content`, `isError`, `details` |
| `custom` | `customType`, `content`, `display`. Messages from Mu rather than from you or the model, such as instructions, compaction summaries and background-command notices. |

Content blocks have a `type`:

| `type` | Fields |
|---|---|
| `text` | `text`, and `citations` from web search |
| `image` | `mimeType`, `data` (base64) |
| `thinking` | `thinking` |
| `toolCall` | `id`, `name`, `arguments` |
| `webSearch` | `id`, `status`, `action` |

`usage` has `inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens` and `costUsd`.

`details` fields are for display. Their shape depends on the tool, and they aren't sent to the model.
