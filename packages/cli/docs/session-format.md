# Session file format

Mu saves each session as a JSON Lines file: one JSON object per line. Read these files to build tools on top of Mu, such as a search over past sessions or a cost report. To continue a session, use `mu --resume` or the [SDK](sdk.md) instead of editing the file.

## Where sessions are saved

```text
~/.mu/sessions/<scope>/<session-id>.jsonl
```

`<scope>` groups sessions so `/resume` lists only the ones that belong together:

| Profile | Scope | Example |
|---|---|---|
| Coding agent | The project folder's path, with every run of other characters than letters and digits replaced by `-` | `home-you-code-app` |
| Browser agent | `browser-` and the browser profile name | `browser-default` |

Only your user account can read the files and folders. Session output that was too long for the model to read in one go is kept next to the sessions, in an `output` folder under the scope, and deleted after a while.

## Structure

Line 1 is the header. Every other line is an entry with an `id` and a `parentId`, which links it to the entry before it. `parentId` is `null` for the first entry.

The entries form a tree rather than a list. When `/undo` goes back to an earlier point, Mu adds the next entry with its `parentId` set to that point, and the undone entries stay in the file as another branch. `/fork` writes a new file instead, with a copy of the branch up to the chosen point. The current branch runs from the root to the **last entry in the file**, following `parentId` links. Entries that aren't on that path belong to other branches.

```jsonl
{"type":"session","version":1,"id":"smxd1jf7n-42e70e28","createdAt":"2026-12-07T09:01:13.283Z","profile":"coding","environment":{"directory":"/home/you/code/app","branch":"main"}}
{"type":"message","id":"e1","parentId":null,"message":{"role":"user","content":[{"type":"text","text":"Fix the failing test"}],"timestamp":1796634073283}}
{"type":"message","id":"e2","parentId":"e1","message":{"role":"assistant","content":[{"type":"text","text":"Done."}],"model":"anthropic/claude-opus-5","usage":{"inputTokens":4200,"outputTokens":310,"cacheReadTokens":0,"cacheWriteTokens":0,"costUsd":0.029},"stopReason":"end","timestamp":1796634080122}}
```

Mu appends lines as the session grows. A change to the header, such as a new title, rewrites the file. It writes the new copy to a temporary file and renames it over the old one, so a reader never sees half a file.

## Header

| Field | Description |
|---|---|
| `type` | `"session"` |
| `version` | Format version. Currently `1`. |
| `id` | Session ID, the same as the file name. |
| `createdAt` | ISO 8601 time the session started. |
| `profile` | `"coding"` or `"browser"`, or a custom profile's name. |
| `environment` | What the profile recorded about where the session started, such as the folder, platform, date and Git branch for the coding agent. All values are strings. |
| `title` | The session's title, once it has one. |
| `forkedFrom` | For a forked session: `sessionId` of the original, and `entryId` of the last entry copied from it. |

Mu refuses a file with a higher `version` than it supports and asks you to update. It converts files from older versions when it reads them.

## Entries

| `type` | Fields | Description |
|---|---|---|
| `message` | `message`, `checkpointRef` | A message in the conversation. `message` has the shape described in [Event types](events.md#messages-and-content). |
| `compaction` | `summary`, `firstKeptEntryId`, `trigger`, `contextTokensBefore`, `contextTokensAfter`, `model`, `compactorModel`, `usage` | The conversation was compacted. When Mu loads the session, the model sees `summary` in place of the entries before `firstKeptEntryId`. `usage` is the cost of writing the summary. |
| `compaction-attempt` | `status`, `trigger`, `model`, `compactorModel`, `usage`, `timestamp` | Compaction failed or was cancelled. Recorded so its cost counts toward the session's total. |
| `microcompaction` | `replacements` | Older tool output was shortened. Each replacement has the `entryId` of a message and the shorter `message` that replaces it. |
| `checkpoint` | `beforeEntryId`, `checkpointRef`, `checkpointAfterRef`, `label` | Workspace snapshots taken before and after a turn. `/undo` restores `checkpointRef`. See [Checkpoints](checkpoints.md). |
| `settings-change` | `model`, `thinkingLevel` | The model or reasoning level changed. |
| `custom` | `customType`, `data` | State saved by Mu or by an [extension](extensions.md). Its contents depend on `customType`. |

Every entry also has `id` and `parentId`. Ignore fields you don't recognize, and entry types too: later versions of Mu can add both without changing `version`.

## Read a session

This script prints the current branch of a session, with the cost of each reply:

```ts
import { readFileSync } from "node:fs";

const lines = readFileSync(process.argv[2]!, "utf8")
  .split("\n")
  .filter(Boolean)
  .map((line) => JSON.parse(line));

const byId = new Map(lines.slice(1).map((entry) => [entry.id, entry]));
const branch = [];
for (let entry = lines.at(-1); entry; entry = byId.get(entry.parentId)) branch.unshift(entry);

for (const entry of branch) {
  if (entry.type !== "message") continue;
  const { role, content, usage } = entry.message;
  const text = content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("");
  if (role === "user" || role === "assistant") {
    console.log(`${role}: ${text.slice(0, 80)}${usage ? `  ($${usage.costUsd ?? 0})` : ""}`);
  }
}
```

```sh
bun show-session.ts ~/.mu/sessions/home-you-code-app/smxd1jf7n-42e70e28.jsonl
```

The [SDK](sdk.md) reads session files for you: `session.load(id)` returns the saved session, and `session.list()` lists them.
