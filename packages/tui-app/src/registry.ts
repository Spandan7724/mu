import type { SubagentDetails, SubagentKind, SubagentProgressUpdate } from "@mu-agent/agent";
import { formatBytes } from "@mu-agent/agent/internal";
import type { AgentMessage, CheckpointDiffFile, ToolResultMessage } from "@mu-agent/core";
import {
  highlightCode,
  renderMarkdown,
  sanitizeUntrusted,
  stringWidth,
  truncateToWidth,
  wrapLine,
  wrapText,
} from "@mu-agent/tui";
import {
  type DiffLine,
  diffCell,
  diffLinesFromHunks,
  formatDuration as formatCellDuration,
  type PlanItem,
  type PlanStatus,
  type PrimaryRole,
  planCell,
  type RenderContext,
  type ToolCellOptions,
  toolCell,
  toolOutputCell,
} from "./cells.ts";
import { subagentCheckRenderers, taskCheckRenderers } from "./check-renderers.ts";
import { describeWork, diffLineCounts, type StepWork } from "./step-work.ts";
import {
  type ColorDepth,
  GLYPHS,
  hyperlink,
  INDENT,
  MARGIN,
  stripAnsi,
  styleText,
} from "./style.ts";

const COMPACT_OUTPUT_LINES = 5;
const COMPACT_DIFF_LINES = 9;
export const EXPANDED_OUTPUT_LINES = 200;
// Sessions saved before the search subagent was removed still hold its rows.
type RenderedSubagentKind = SubagentKind | "search";
const SUBAGENT_KINDS: ReadonlySet<string> = new Set(["task", "search", "recall", "counsel"]);

export interface ToolRenderInfo {
  toolName: string;
  args: unknown;
  result?: ToolResultMessage;
  running?: boolean;
  elapsedMs?: number;
  expanded?: boolean;
  // Arguments are still arriving from the model, so anything rendered from them
  // is a fragment of itself.
  argsStreaming?: boolean;
  // A later call to the same tool has replaced what this one reported.
  superseded?: boolean;
  // Ephemeral renderer-owned state assembled from tool_execution_update details.
  progress?: unknown;
  // The background task named by the call's `taskId`, as the user knows it;
  // `exitShown` once its own exit row is in the transcript.
  task?: { command: string; startedAt?: number; exitShown?: true };
}

// Calls of the "step" kind between two agent messages are one row, whatever each did.
// A profile may declare other kinds; the TUI only compares them.
export type ActivityKind = "step" | (string & {});

// The files a shell command reads and whether it searches; undefined when it is
// neither, and counts as a command.
export type CommandReader = (command: string) => { files: string[]; search: boolean } | undefined;

export interface ToolRendererFn {
  (info: ToolRenderInfo, ctx: RenderContext, registry?: RendererRegistry): string[];
  // The renderer draws its own expanded form, so the registry must not staple
  // the raw result text underneath it as well.
  ownsExpansion?: boolean;
  // Each call replaces the last rather than adding to it, so only the newest
  // is still true. Earlier ones render as `superseded` and are expected to
  // shrink to a record of what changed.
  supersedes?: boolean;
  // Consecutive calls with the same activity kind may be presented as one
  // collapsible transcript group. Profiles declare the semantic class here;
  // the TUI remains unaware of tool names and domains.
  activityKind?: ActivityKind | ((info: ToolRenderInfo) => ActivityKind | undefined);
  // Narrows a group to calls sharing this key (one page, one target). Without
  // it, consecutive calls of the same kind group.
  activityGroup?: (info: ToolRenderInfo) => string | undefined;
  // Thinking-only turns between calls do not close this renderer's groups; the
  // thinking moves inside the group, shown when it is expanded.
  groupsAcrossThinking?: boolean;
  // What this call adds to the summary of its step, and of its finished turn.
  work?: (info: ToolRenderInfo, registry: RendererRegistry) => StepWork[];
  // A finished call whose row would only repeat another row commits nothing.
  omitted?: (info: ToolRenderInfo) => boolean;
  // The collapsed header for a group of this renderer's calls, in at most
  // `width` columns. Used when every call in the group has one; otherwise the
  // group reads as the work its calls declare.
  summarizeActivity?: (
    infos: readonly ToolRenderInfo[],
    depth: ColorDepth,
    width?: number,
  ) => string;
  // Where the agent is after this call (a page, a remote host). It replaces the
  // footer's directory until another call reports a location.
  location?: (info: ToolRenderInfo) => string | undefined;
  // A short plain phrase for what the call is doing or did, used where a
  // whole row would not fit (a running sub-task's latest step).
  describe?: (info: ToolRenderInfo) => string | undefined;
  // When a run ends on this call, the agent is waiting for the user to act
  // outside the conversation; the phrase is shown until the next run.
  awaitsUser?: (info: ToolRenderInfo) => string | undefined;
  // Explicit user actions may make their result the primary response rather
  // than supporting agent machinery. They can start open while retaining the
  // same disclosure controls and output bound.
  expandedByDefault?: boolean | ((info: ToolRenderInfo) => boolean);
  // The renderer can present meaningful structured output before completion.
  supportsLiveExpansion?: boolean;
  // What an unfinished call shows when opened in review, from its arguments as
  // they stream: the newest of it in at most `rows` rows, under the header row.
  liveBody?: (
    info: ToolRenderInfo,
    ctx: RenderContext,
    rows: number,
    registry?: RendererRegistry,
  ) => string[];
  // Calls of this tool running at the same time are drawn as one block, without
  // their live output (it is reachable in review and the tasks panel).
  renderRunning?: (infos: readonly ToolRenderInfo[], ctx: RenderContext) => string[];
}

function firstString(args: unknown, keys: string[]): string | undefined {
  if (typeof args !== "object" || args === null) return undefined;
  const record = args as Record<string, unknown>;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

function resultText(result: ToolResultMessage | undefined): string {
  if (!result) return "";
  return result.content
    .map((block) => (block.type === "text" ? block.text : `[image: ${block.mimeType}]`))
    .join("\n");
}

function compactLines(text: string, maxLines = COMPACT_OUTPUT_LINES): string[] {
  const lines = text.split("\n");
  if (lines.length <= maxLines) return lines;
  const contentLines = Math.max(2, maxLines - 1);
  const head = Math.ceil(contentLines / 2);
  const tail = Math.floor(contentLines / 2);
  return [
    ...lines.slice(0, head),
    `… ${lines.length - head - tail} lines omitted · ctrl+o to expand`,
    ...lines.slice(-tail),
  ];
}

function expandedResultLines(info: ToolRenderInfo): string[] {
  if (!info.result) return [];
  const visible = EXPANDED_OUTPUT_LINES - 1;
  const head = Math.ceil(visible / 2);
  const tail = Math.floor(visible / 2);
  const text = resultText(info.result);
  const first: string[] = [];
  const recent: string[] = Array(tail + 1);
  let recentCount = 0;
  let lineCount = 0;
  let lineStart = 0;
  for (let index = 0; index <= text.length; index++) {
    if (index < text.length && text[index] !== "\n") continue;
    const line = text.slice(lineStart, index);
    lineCount++;
    if (first.length < head) first.push(line);
    else {
      recent[recentCount % recent.length] = line;
      recentCount++;
    }
    lineStart = index + 1;
  }
  const recentLength = Math.min(recentCount, recent.length);
  const recentStart = recentCount < recent.length ? 0 : recentCount % recent.length;
  const orderedRecent = Array.from(
    { length: recentLength },
    (_, index) => recent[(recentStart + index) % recent.length] ?? "",
  );
  const selected =
    lineCount <= EXPANDED_OUTPUT_LINES
      ? [...first, ...orderedRecent]
      : [
          ...first,
          `… ${lineCount - head - tail} lines omitted from expanded view`,
          ...orderedRecent.slice(-tail),
        ];
  return selected;
}

function expandedResult(info: ToolRenderInfo, ctx: RenderContext): string[] {
  const lineWidth = Math.max(18, ctx.width - 4);
  const lines = expandedResultLines(info);
  if (lines.every((line) => line.trim() === "")) return toolOutputCell("(no output)", ctx);
  return lines.flatMap((line) => toolOutputCell(truncateToWidth(line, lineWidth), ctx));
}

function resultPreview(info: ToolRenderInfo, ctx: RenderContext, maxLines?: number): string[] {
  if (info.running || info.expanded || !info.result) return [];
  const text = resultText(info.result);
  if (!text) return [];
  return compactLines(text, maxLines).flatMap((line) =>
    toolOutputCell(truncateToWidth(line, Math.max(20, ctx.width - 6)), ctx),
  );
}

function errorPreview(info: ToolRenderInfo, ctx: RenderContext): string[] {
  if (!info.result?.isError) return [];
  return info.expanded ? expandedResult(info, ctx) : resultPreview(info, ctx);
}

const EXTENSION_LANGUAGES: Record<string, string> = {
  bash: "bash",
  cjs: "javascript",
  h: "c",
  hpp: "cpp",
  html: "xml",
  js: "javascript",
  jsx: "javascript",
  jsonc: "json",
  kts: "kotlin",
  mdx: "markdown",
  mjs: "javascript",
  py: "python",
  rb: "ruby",
  sh: "bash",
  svg: "xml",
  toml: "ini",
  ts: "typescript",
  tsx: "typescript",
  yml: "yaml",
  zsh: "bash",
};

export function languageForPath(path: string): string | undefined {
  const name = path.split(/[\\/]/).at(-1)?.toLowerCase() ?? "";
  if (name === "dockerfile") return "dockerfile";
  if (name === "makefile") return "makefile";
  const extension = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : "";
  return extension ? (EXTENSION_LANGUAGES[extension] ?? extension) : undefined;
}

function highlightedReadResult(info: ToolRenderInfo, ctx: RenderContext): string[] {
  const path = stringArg(info.args, "path");
  const language = languageForPath(path);
  const selected = expandedResultLines(info).map((line) =>
    sanitizeUntrusted(line).replace(/\t/g, "    "),
  );
  const parsed = selected.map((line) => /^(\s*\d+\s{2})(.*)$/.exec(line));
  const out: string[] = [];

  let index = 0;
  while (index < selected.length) {
    const match = parsed[index];
    if (!match) {
      out.push(...toolOutputCell(selected[index] ?? "", ctx));
      index++;
      continue;
    }

    const start = index;
    const source: string[] = [];
    while (index < selected.length && parsed[index]) {
      source.push(parsed[index]?.[2] ?? "");
      index++;
    }
    const highlighted = highlightCode(source.join("\n"), language, ctx.depth);
    for (let offset = 0; offset < source.length; offset++) {
      const prefix = parsed[start + offset]?.[1] ?? "";
      const available = Math.max(1, ctx.width - MARGIN.length - 2 - prefix.length);
      const chunks = wrapLine(highlighted[offset] ?? "", available);
      for (const [chunkIndex, chunk] of chunks.entries()) {
        const gutter = chunkIndex === 0 ? prefix : " ".repeat(prefix.length);
        out.push(`${MARGIN}${INDENT}${styleText(gutter, { dim: true }, ctx.depth)}${chunk}`);
      }
    }
  }
  return out;
}

export function formatDuration(durationMs: number | undefined): string | undefined {
  return durationMs === undefined ? undefined : formatCellDuration(durationMs);
}

function stringArg(args: unknown, key: string): string {
  return firstString(args, [key]) ?? "";
}

// Arguments arrive raw from the model and stream in partially, so both the edits array
// and the flat single-edit shape the coding profile accepts have to render here.
function editArgs(args: unknown): { oldString: string; newString: string }[] {
  if (typeof args !== "object" || args === null) return [];
  const { edits, oldString, newString } = args as Record<string, unknown>;
  if (Array.isArray(edits)) {
    return edits
      .filter((edit): edit is Record<string, unknown> => typeof edit === "object" && edit !== null)
      .map((edit) => ({
        oldString: typeof edit.oldString === "string" ? edit.oldString : "",
        newString: typeof edit.newString === "string" ? edit.newString : "",
      }))
      .filter((edit) => edit.oldString !== "" || edit.newString !== "");
  }
  if (typeof oldString === "string" || typeof newString === "string") {
    return [
      {
        oldString: typeof oldString === "string" ? oldString : "",
        newString: typeof newString === "string" ? newString : "",
      },
    ];
  }
  return [];
}

// Positions come from the tool's result, read structurally so the TUI still does
// not import the profile. Absent while the call is running or after it failed —
// there is no position to report for a replacement that never happened.
function editHunks(
  result: ToolResultMessage | undefined,
): { edit: number; oldLine: number; newLine: number }[] | undefined {
  const hunks = (result?.details as { hunks?: unknown } | undefined)?.hunks;
  if (!Array.isArray(hunks)) return undefined;
  const parsed = hunks.filter(
    (hunk): hunk is { edit: number; oldLine: number; newLine: number } =>
      typeof hunk === "object" &&
      hunk !== null &&
      typeof (hunk as Record<string, unknown>).edit === "number" &&
      typeof (hunk as Record<string, unknown>).oldLine === "number" &&
      typeof (hunk as Record<string, unknown>).newLine === "number",
  );
  return parsed.length === hunks.length ? parsed : undefined;
}

function booleanArg(args: unknown, key: string): boolean {
  return (
    typeof args === "object" && args !== null && (args as Record<string, unknown>)[key] === true
  );
}

function boundedDiffLines(lines: DiffLine[], expanded: boolean | undefined): DiffLine[] {
  const limit = expanded ? EXPANDED_OUTPUT_LINES : COMPACT_DIFF_LINES;
  if (lines.length <= limit) return lines;
  const visible = limit - 1;
  const head = Math.ceil(visible / 2);
  const tail = Math.floor(visible / 2);
  return [
    ...lines.slice(0, head),
    {
      kind: "context",
      text: expanded
        ? `… ${lines.length - head - tail} lines omitted · full diff remains in session`
        : `… ${lines.length - head - tail} lines omitted · ctrl+o to expand`,
    },
    ...lines.slice(-tail),
  ];
}

function displayedDiffLines(
  lines: DiffLine[],
  info: ToolRenderInfo,
  ctx: RenderContext,
): DiffLine[] {
  const bounded = boundedDiffLines(lines, info.expanded);
  const width = Math.max(20, ctx.width - 14);
  return bounded.map((line) => ({ ...line, text: truncateToWidth(line.text, width) }));
}

// Answers what live edit counts need to know about a file without the TUI reading
// it; the profile that owns file access supplies it. Undefined means unknown.
export interface FileProbe {
  occurrences(path: string, text: string): number | undefined;
  exists(path: string): boolean | undefined;
}

export interface LineCounts {
  added: number;
  removed: number;
}

// What a write or edit adds and removes, counted from its arguments as they
// stream. Rows the model has not finished are never guessed at: anything that
// cannot be known yet (a file to overwrite, an oldString not found or not unique)
// shows no counts, and removed rows wait until an edit's text is complete.
export function liveLineCounts(
  info: ToolRenderInfo,
  probe: FileProbe | undefined,
): LineCounts | undefined {
  const path = knownPath(info);
  if (!path || !probe) return undefined;
  if (info.toolName === "write") {
    if (probe.exists(path) !== false) return undefined;
    const rows = stringArg(info.args, "content").split("\n");
    if (rows.at(-1) === "") rows.pop();
    return { added: rows.length, removed: 0 };
  }
  const edits = streamedEdits(info.args);
  let counts: LineCounts | undefined;
  for (const [index, edit] of edits.entries()) {
    const complete = !info.argsStreaming || index < edits.length - 1;
    if (edit.oldString === undefined || edit.newString === undefined) break;
    if (!complete && !edit.newStringLast) break;
    if (edit.oldString === "") return undefined;
    const occurrences = probe.occurrences(path, edit.oldString);
    if (!occurrences || (occurrences > 1 && !edit.replaceAll)) return undefined;
    const times = edit.replaceAll ? occurrences : 1;
    const one = editLineCounts(edit.oldString, edit.newString, complete);
    counts = {
      added: (counts?.added ?? 0) + one.added * times,
      removed: (counts?.removed ?? 0) + one.removed * times,
    };
  }
  return counts;
}

// The path once it is whole: some models send it last, a character at a time, and
// a half-written path would name a file that does not exist (a write would then
// count as a new file). It is whole once another key follows it or the arguments end.
export function knownPath(info: ToolRenderInfo): string | undefined {
  const path = stringArg(info.args, "path");
  if (!path) return undefined;
  if (!info.argsStreaming) return path;
  const keys = Object.keys(info.args as Record<string, unknown>);
  return keys.indexOf("path") < keys.length - 1 ? path : undefined;
}

// How much of the body has arrived while the path has not, so a long call that sends
// its path last still shows progress. A size, not a line count, so it cannot be
// mistaken for the +N −M that replaces it.
function receivedSummary(info: ToolRenderInfo): string | undefined {
  const edits = streamedEdits(info.args);
  const texts =
    info.toolName === "write"
      ? [stringArg(info.args, "content")]
      : edits.flatMap((edit) => [edit.oldString ?? "", edit.newString ?? ""]);
  const bytes = texts.reduce((sum, text) => sum + Buffer.byteLength(text), 0);
  if (bytes === 0) return undefined;
  const size =
    bytes < 1024
      ? `${bytes} B`
      : bytes < 1024 * 1024
        ? `${(bytes / 1024).toFixed(1)} KB`
        : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  const count = info.toolName === "edit" && edits.length > 1 ? `${edits.length} edits · ` : "";
  return `${count}${size} so far`;
}

// Edits as streamed, keeping a key that has not arrived apart from an empty one.
// `newStringLast` says oldString was finished before newString began.
function streamedEdits(args: unknown): {
  oldString?: string;
  newString?: string;
  replaceAll?: boolean;
  newStringLast: boolean;
}[] {
  if (typeof args !== "object" || args === null) return [];
  const record = args as Record<string, unknown>;
  const raw = Array.isArray(record.edits) ? record.edits : [];
  const flat = typeof record.oldString === "string" || typeof record.newString === "string";
  return [...raw, ...(flat ? [record] : [])].flatMap((edit) => {
    if (typeof edit !== "object" || edit === null) return [];
    const fields = edit as Record<string, unknown>;
    const keys = Object.keys(fields);
    return [
      {
        ...(typeof fields.oldString === "string" ? { oldString: fields.oldString } : {}),
        ...(typeof fields.newString === "string" ? { newString: fields.newString } : {}),
        ...(fields.replaceAll === true ? { replaceAll: true } : {}),
        newStringLast: keys.indexOf("oldString") < keys.indexOf("newString"),
      },
    ];
  });
}

function editLineCounts(oldString: string, newString: string, complete: boolean): LineCounts {
  const oldRows = oldString.split("\n");
  const newRows = newString.split("\n");
  // The last streamed row may still be half written.
  const settled = complete ? newRows.length : newRows.length - 1;
  let prefix = 0;
  while (prefix < oldRows.length && prefix < settled && oldRows[prefix] === newRows[prefix]) {
    prefix++;
  }
  let suffix = 0;
  if (complete) {
    while (
      suffix < oldRows.length - prefix &&
      suffix < newRows.length - prefix &&
      oldRows[oldRows.length - 1 - suffix] === newRows[newRows.length - 1 - suffix]
    ) {
      suffix++;
    }
  }
  // A half-written row that still matches the old row may yet be context.
  const pending =
    !complete && prefix === settled && (oldRows[prefix] ?? "").startsWith(newRows[prefix] ?? "")
      ? 1
      : 0;
  return {
    added: Math.max(0, newRows.length - prefix - suffix - pending),
    removed: complete ? oldRows.length - prefix - suffix : 0,
  };
}

export function earlierRowsNote(count: number, ctx: RenderContext): string {
  const text = `… ${count} earlier line${count === 1 ? "" : "s"}`;
  return MARGIN + INDENT + styleText(text, { dim: true }, ctx.depth);
}

// The newest rows that fit in `rows`, the first of them saying how many came before.
export function newestRows(lines: string[], rows: number, ctx: RenderContext): string[] {
  if (lines.length <= rows) return lines;
  const kept = Math.max(1, rows - 1);
  return [earlierRowsNote(lines.length - kept, ctx), ...lines.slice(-kept)];
}

// A write being written, as its committed diff will read: numbered rows, green
// when the file is new. Over an existing file the rows are unmarked, since what
// they replace is not known until the tool runs. Only the newest rows are cut
// out of the content, so the cost does not grow with the file.
function liveWriteBody(
  info: ToolRenderInfo,
  ctx: RenderContext,
  rows: number,
  registry?: RendererRegistry,
): string[] {
  const path = stringArg(info.args, "path");
  let content = stringArg(info.args, "content");
  if (!content) return [];
  if (content.endsWith("\n")) content = content.slice(0, -1);
  const kept = Math.max(1, rows - 1);
  let start = content.length;
  let taken = 0;
  while (taken < kept && start > 0) {
    start = content.lastIndexOf("\n", start - 1);
    taken++;
    if (start < 0) break;
  }
  const newest = start < 0 ? content : content.slice(start + 1);
  let total = 1;
  for (let at = content.indexOf("\n"); at !== -1; at = content.indexOf("\n", at + 1)) total++;
  const tail = newest.split("\n");
  const first = total - tail.length + 1;
  const whole = knownPath(info);
  const kind = whole && registry?.fileProbe?.exists(whole) === false ? "add" : "context";
  const [, ...body] = diffCell(
    {
      path,
      added: 0,
      removed: 0,
      lines: tail.map((text, index): DiffLine => ({ kind, lineNumber: first + index, text })),
    },
    ctx,
  );
  if (first === 1) return newestRows(body, rows, ctx);
  return [earlierRowsNote(first - 1, ctx), ...body.slice(-kept)];
}

// An edit being written: per edit, the rows its new text repeats from the start
// of the old are context, then the old rows and the new ones. A half-written last
// row joins the context only once it is complete, and rows repeated at the end
// only once the edit's text is, as in the live counts. Unnumbered: where the edit
// lands is known only once the tool runs.
function liveEditBody(info: ToolRenderInfo, ctx: RenderContext, rows: number): string[] {
  const edits = streamedEdits(info.args);
  const lines: DiffLine[] = [];
  for (const [index, edit] of edits.entries()) {
    const oldRows = edit.oldString ? edit.oldString.split("\n") : [];
    const newRows = edit.newString !== undefined ? edit.newString.split("\n") : [];
    const complete = !info.argsStreaming || index < edits.length - 1;
    const settled = complete ? newRows.length : newRows.length - 1;
    let prefix = 0;
    while (prefix < settled && prefix < oldRows.length && oldRows[prefix] === newRows[prefix]) {
      prefix++;
    }
    let suffix = 0;
    if (complete) {
      while (
        suffix < oldRows.length - prefix &&
        suffix < newRows.length - prefix &&
        oldRows[oldRows.length - 1 - suffix] === newRows[newRows.length - 1 - suffix]
      ) {
        suffix++;
      }
    }
    if (lines.length > 0 && oldRows.length + newRows.length > 0) {
      lines.push({ kind: "gap", text: "" });
    }
    const context = (text: string): DiffLine => ({ kind: "context", text });
    lines.push(
      ...oldRows.slice(0, prefix).map(context),
      ...oldRows
        .slice(prefix, oldRows.length - suffix)
        .map((text): DiffLine => ({ kind: "del", text })),
      ...newRows
        .slice(prefix, newRows.length - suffix)
        .map((text): DiffLine => ({ kind: "add", text })),
      ...oldRows.slice(oldRows.length - suffix).map(context),
    );
  }
  if (lines.length === 0) return [];
  const [, ...body] = diffCell(
    { path: stringArg(info.args, "path"), added: 0, removed: 0, lines },
    ctx,
  );
  return newestRows(body, rows, ctx);
}

// A running write or edit is one row whose counts climb as its arguments stream;
// the diff itself waits for the tool's result.
function liveFileRow(
  info: ToolRenderInfo,
  ctx: RenderContext,
  registry: RendererRegistry | undefined,
  cell: ToolCellOptions,
): string[] {
  const path = knownPath(info);
  const separator = styleText(` ${GLYPHS.separator} `, { dim: true }, ctx.depth);
  const counts = liveLineCounts(info, registry?.fileProbe);
  const received = path ? undefined : receivedSummary(info);
  const suffix = counts
    ? `${separator}${styleText(`+${counts.added}`, { green: true }, ctx.depth)} ${styleText(`−${counts.removed}`, { red: true }, ctx.depth)}`
    : received
      ? `${separator}${styleText(received, { dim: true }, ctx.depth)}`
      : "";
  const { primaryArg: _partial, primaryRole: _role, ...bare } = cell;
  const [header = ""] = toolCell(path ? cell : bare, ctx);
  if (!suffix) return [header];
  const room = Math.max(1, ctx.width - stringWidth(stripAnsi(suffix)));
  const fitted = stringWidth(stripAnsi(header)) > room ? truncateToWidth(header, room) : header;
  return [fitted + suffix];
}

interface CommandChange extends CheckpointDiffFile {
  hunksOmitted?: boolean;
}

// Files a shell command changed, as the coding profile measured them.
function commandChanges(info: ToolRenderInfo): CommandChange[] {
  if (!info.result) return [];
  const files = (info.result.details as { changedFiles?: unknown } | undefined)?.changedFiles;
  return Array.isArray(files) ? (files as CommandChange[]) : [];
}

function resultDiff(info: ToolRenderInfo): CheckpointDiffFile | undefined {
  return (info.result?.details as { diff?: CheckpointDiffFile } | undefined)?.diff;
}

// Without a command reader, only a plain ripgrep call is known to be a search.
const searchOnly: CommandReader = (command) =>
  /^(?:rg|ripgrep)(?:\s|$)/.test(command) ? { files: [], search: true } : undefined;

function changeTotals(files: readonly CommandChange[]): { added: number; removed: number } {
  return {
    added: files.reduce((sum, file) => sum + file.added, 0),
    removed: files.reduce((sum, file) => sum + file.removed, 0),
  };
}

function editSummary(
  files: number,
  diffs: readonly CheckpointDiffFile[],
  failed: number,
  depth: ColorDepth,
): string {
  const failure = styleText(`${failed} failed`, { red: true }, depth);
  const counts = diffLineCounts(
    { ...changeTotals(diffs), approximate: diffs.some((diff) => diff.approximate) },
    depth,
  );
  return `Edited ${fileCount(files)} ${counts}${failed > 0 ? `, ${failure}` : ""}`;
}

function fileCount(count: number): string {
  return `${count} file${count === 1 ? "" : "s"}`;
}

// The result ends with a line naming the changed files for the model; the row
// already shows them, so the user's view of the output leaves it out.
// The notes bash writes for the model; the row shows the same facts its own way.
function withoutModelNotes(info: ToolRenderInfo): ToolRenderInfo {
  const changed = commandChanges(info).length > 0;
  if (!info.result || (!changed && savedOutput(info) === undefined)) return info;
  const content = info.result.content.map((block, index, blocks) => {
    if (block.type !== "text" || index !== blocks.length - 1) return block;
    let text = block.text.replace(/\n*\[output truncated: the middle was dropped\.[^\n]*\]/, "");
    if (changed) text = text.replace(/\n*\[changed \d+ files?: [^\n]*\]$/, "");
    return { ...block, text };
  });
  return { ...info, result: { ...info.result, content } };
}

interface SavedOutput {
  file: string;
  lines: number;
  bytes: number;
}

function savedOutput(info: ToolRenderInfo): SavedOutput | undefined {
  const details = info.result?.details as
    | { outputFile?: unknown; outputLines?: unknown; outputBytes?: unknown }
    | undefined;
  if (typeof details?.outputFile !== "string") return undefined;
  return {
    file: details.outputFile,
    lines: typeof details.outputLines === "number" ? details.outputLines : 0,
    bytes: typeof details.outputBytes === "number" ? details.outputBytes : 0,
  };
}

// One row when it fits; otherwise the path gets a row of its own so it is never broken.
function savedOutputRows(info: ToolRenderInfo, ctx: RenderContext): string[] {
  const saved = savedOutput(info);
  if (!saved) return [];
  const size = [
    saved.lines > 0 ? `${saved.lines.toLocaleString("en-US")} lines` : "",
    saved.bytes > 0 ? formatBytes(saved.bytes) : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const prefix = `… full output${size ? ` (${size})` : ""} saved to`;
  const room = Math.max(18, ctx.width - stringWidth(MARGIN + INDENT));
  const path = (text: string) =>
    hyperlink(`file://${saved.file}`, styleText(sanitizeUntrusted(text), { dim: true }, ctx.depth));
  const dimmed = styleText(prefix, { dim: true }, ctx.depth);
  if (stringWidth(`${prefix} ${saved.file}`) <= room) {
    return [`${MARGIN}${INDENT}${dimmed} ${path(saved.file)}`];
  }
  return [
    `${MARGIN}${INDENT}${dimmed}`,
    `${MARGIN}${INDENT}${path(truncateToWidth(saved.file, room))}`,
  ];
}

function commandDiffs(info: ToolRenderInfo, ctx: RenderContext): string[] {
  return commandChanges(info).flatMap((file) => {
    const [header = "", ...lines] = diffCell(
      {
        path: file.path,
        added: file.added,
        removed: file.removed,
        lines: displayedDiffLines(diffLinesFromHunks(file.hunks), info, ctx),
      },
      ctx,
    );
    const omitted = file.hunksOmitted
      ? [
          `${MARGIN}${INDENT}${styleText("diff too large to keep in the session", { dim: true }, ctx.depth)}`,
        ]
      : [];
    return [header, ...omitted, ...lines];
  });
}

// A diff is only meaningful whole: a completed call shows the tool's authoritative
// before/after file diff, and a failed one what it proposed, unnumbered.
function fileDiff(info: ToolRenderInfo, ctx: RenderContext): string[] {
  if (info.argsStreaming || !info.result) return [];
  const path = stringArg(info.args, "path");
  if (!path) return [];

  const completed = (info.result?.details as { diff?: CheckpointDiffFile } | undefined)?.diff;
  if (completed && !info.result?.isError) {
    const [, ...lines] = diffCell(
      {
        path: completed.path,
        added: completed.added,
        removed: completed.removed,
        lines: displayedDiffLines(diffLinesFromHunks(completed.hunks), info, ctx),
      },
      ctx,
    );
    if (!completed.approximate) return lines;
    const note = "≈ too many changes for a line diff: the changed region is shown whole";
    return [
      MARGIN + INDENT + styleText(truncateToWidth(note, ctx.width - 4), { dim: true }, ctx.depth),
      ...lines,
    ];
  }

  if (info.toolName === "write") {
    const content = stringArg(info.args, "content");
    if (!content) return [];
    const sourceLines = content.split("\n");
    const lines = sourceLines.map(
      (text, index): DiffLine => ({ kind: "add", lineNumber: index + 1, text }),
    );
    const [, ...rendered] = diffCell(
      {
        path,
        added: sourceLines.length,
        removed: 0,
        lines: displayedDiffLines(lines, info, ctx),
      },
      ctx,
    );
    return rendered;
  }

  const edits = editArgs(info.args);
  const hunks = editHunks(info.result);
  // With positions the diff reads in file order, like the file itself; without
  // them it keeps the model's order and goes unnumbered rather than guessed at.
  const blocks: { oldString: string; newString: string; oldLine?: number; newLine?: number }[] =
    hunks?.flatMap((hunk) => {
      const edit = edits[hunk.edit];
      return edit ? [{ ...edit, oldLine: hunk.oldLine, newLine: hunk.newLine }] : [];
    }) ?? edits;

  const lines: DiffLine[] = [];
  let added = 0;
  let removed = 0;
  for (const block of blocks) {
    const oldLines = block.oldString ? block.oldString.split("\n") : [];
    const newLines = block.newString ? block.newString.split("\n") : [];
    lines.push(
      ...oldLines.map(
        (text, index): DiffLine => ({
          kind: "del",
          ...(block.oldLine === undefined ? {} : { lineNumber: block.oldLine + index }),
          text,
        }),
      ),
      ...newLines.map(
        (text, index): DiffLine => ({
          kind: "add",
          ...(block.newLine === undefined ? {} : { lineNumber: block.newLine + index }),
          text,
        }),
      ),
    );
    removed += oldLines.length;
    added += newLines.length;
  }
  if (lines.length === 0) return [];
  const [, ...rendered] = diffCell(
    { path, added, removed, lines: displayedDiffLines(lines, info, ctx) },
    ctx,
  );
  return rendered;
}

// The generic fallback: name, primary argument, truncated result. This is what
// makes the TUI domain-swappable — an unknown tool still renders sensibly.
// An unknown tool declares no action class, but the shape of its primary
// argument still says whether it is a location or something machine-readable.
const PRIMARY_KEY_ROLES: [key: string, role: PrimaryRole][] = [
  ["path", "path"],
  ["command", "code"],
  ["pattern", "code"],
  ["query", "code"],
  ["url", "path"],
  ["name", "path"],
];

export const genericRenderer: ToolRendererFn = (info, ctx) => {
  const match = PRIMARY_KEY_ROLES.find(([key]) => firstString(info.args, [key]) !== undefined);
  const primary = match ? firstString(info.args, [match[0]]) : undefined;
  const text = resultText(info.result);
  const firstLine = text.split("\n")[0] ?? "";

  const options: ToolCellOptions = {
    name: info.toolName,
    ...(primary && match ? { primaryArg: primary, primaryRole: match[1] } : {}),
    ...(info.result?.isError ? { isError: true } : {}),
    ...(info.running
      ? { summary: "running" }
      : text
        ? { summary: truncateToWidth(firstLine, 40) }
        : {}),
  };
  return toolCell(options, ctx);
};

function subagentDetails(info: ToolRenderInfo): SubagentDetails | undefined {
  const details = info.result?.details;
  if (typeof details !== "object" || details === null) return undefined;
  const candidate = details as Partial<SubagentDetails>;
  if (
    candidate.type !== "subagent" ||
    !SUBAGENT_KINDS.has(candidate.kind ?? "") ||
    typeof candidate.description !== "string" ||
    typeof candidate.model !== "string" ||
    typeof candidate.thinkingLevel !== "string" ||
    typeof candidate.durationMs !== "number" ||
    !Array.isArray(candidate.messages)
  ) {
    return undefined;
  }
  return candidate as SubagentDetails;
}

export interface SubagentProgressState {
  type: "subagent-progress-state";
  kind: RenderedSubagentKind;
  description: string;
  model: string;
  thinkingLevel: string;
  ownModel?: boolean;
  messages: AgentMessage[];
  answer: string;
  // Indexes of the user-role messages the user sent; the rest came from the parent.
  fromUser?: number[];
}

function progressUpdate(details: unknown): SubagentProgressUpdate | undefined {
  if (typeof details !== "object" || details === null) return undefined;
  const candidate = details as Partial<SubagentProgressUpdate>;
  if (
    candidate.type !== "subagent-progress" ||
    !SUBAGENT_KINDS.has(candidate.kind ?? "") ||
    typeof candidate.description !== "string" ||
    typeof candidate.model !== "string" ||
    typeof candidate.thinkingLevel !== "string" ||
    typeof candidate.event !== "object" ||
    candidate.event === null
  ) {
    return undefined;
  }
  const event = candidate.event as Partial<SubagentProgressUpdate["event"]>;
  if (event.type === "assistant_start") return candidate as SubagentProgressUpdate;
  if (event.type === "text_delta" && typeof event.text === "string") {
    return candidate as SubagentProgressUpdate;
  }
  if (event.type !== "message" || typeof event.message !== "object" || event.message === null) {
    return undefined;
  }
  const message = event.message as Partial<AgentMessage>;
  if (
    !["assistant", "toolResult", "user"].includes(message.role ?? "") ||
    !Array.isArray(message.content) ||
    !message.content.every((block) => typeof block === "object" && block !== null)
  ) {
    return undefined;
  }
  return candidate as SubagentProgressUpdate;
}

export function updateSubagentProgress(
  current: unknown,
  details: unknown,
): SubagentProgressState | undefined {
  const update = progressUpdate(details);
  if (!update) return undefined;
  const previous =
    typeof current === "object" &&
    current !== null &&
    (current as Partial<SubagentProgressState>).type === "subagent-progress-state"
      ? (current as SubagentProgressState)
      : undefined;
  const state: SubagentProgressState = {
    type: "subagent-progress-state",
    kind: update.kind,
    description: update.description,
    model: update.model,
    thinkingLevel: update.thinkingLevel,
    ...(update.ownModel ? { ownModel: true } : {}),
    messages: previous?.messages ?? [],
    answer: previous?.answer ?? "",
    ...(previous?.fromUser ? { fromUser: previous.fromUser } : {}),
  };
  if (update.event.type === "assistant_start") return { ...state, answer: "" };
  if (update.event.type === "text_delta") {
    return { ...state, answer: state.answer + update.event.text };
  }
  const messages = [...state.messages, update.event.message];
  if (update.event.message.role === "user") {
    return update.event.from === "user"
      ? { ...state, messages, fromUser: [...(state.fromUser ?? []), messages.length - 1] }
      : { ...state, messages };
  }
  if (update.event.message.role !== "assistant") return { ...state, messages };
  const answer = update.event.message.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("");
  return { ...state, messages, answer };
}

function subagentProgress(info: ToolRenderInfo): SubagentProgressState | undefined {
  const progress = info.progress;
  if (typeof progress !== "object" || progress === null) return undefined;
  return (progress as Partial<SubagentProgressState>).type === "subagent-progress-state"
    ? (progress as SubagentProgressState)
    : undefined;
}

const SUBAGENT_ACTIONS: Record<
  RenderedSubagentKind,
  { running: string; completed: string; tone: NonNullable<ToolCellOptions["tone"]> }
> = {
  task: { running: "delegating", completed: "delegated", tone: "task" },
  search: { running: "searching codebase", completed: "searched codebase", tone: "read" },
  recall: { running: "recalling history", completed: "recalled history", tone: "read" },
  counsel: { running: "consulting counsel", completed: "consulted counsel", tone: "counsel" },
};

function subagentDescription(info: ToolRenderInfo, kind: RenderedSubagentKind): string {
  return (
    firstString(info.args, kind === "task" ? ["description", "prompt"] : ["query", "question"]) ??
    kind
  );
}

interface SubagentToolCall {
  info: ToolRenderInfo;
}

function subagentToolCalls(messages: AgentMessage[], running: boolean): SubagentToolCall[] {
  const results = new Map(
    messages
      .filter(
        (message): message is ToolResultMessage =>
          typeof message === "object" && message !== null && message.role === "toolResult",
      )
      .map((message) => [message.toolCallId, message]),
  );
  return messages.flatMap((message) => {
    if (typeof message !== "object" || message === null || message.role !== "assistant") return [];
    return message.content.flatMap((block) => {
      if (block.type !== "toolCall") return [];
      // Managed children never receive delegation tools. Persisted details that
      // claim otherwise are malformed and must not recursively invoke these
      // renderers through an untrusted nested result.
      if (SUBAGENT_KINDS.has(block.name)) return [];
      const result = results.get(block.id);
      return [
        {
          info: {
            toolName: block.name,
            args: block.arguments,
            ...(result ? { result } : running ? { running: true } : {}),
          },
        },
      ];
    });
  });
}

function subagentPrompt(
  info: ToolRenderInfo,
  kind: RenderedSubagentKind,
  fallback: string,
): string {
  return firstString(info.args, kind === "task" ? ["prompt"] : ["query", "question"]) ?? fallback;
}

function boundedSubagentRows(lines: string[], ctx: RenderContext): string[] {
  if (lines.length <= EXPANDED_OUTPUT_LINES) return lines;
  const visible = EXPANDED_OUTPUT_LINES - 1;
  const head = Math.ceil(visible / 2);
  const tail = Math.floor(visible / 2);
  return [
    ...lines.slice(0, head),
    `${MARGIN}  ${styleText(
      `… ${lines.length - head - tail} rows omitted · full output remains in session`,
      { dim: true },
      ctx.depth,
    )}`,
    ...lines.slice(-tail),
  ];
}

function renderSubagentTool(
  call: SubagentToolCall,
  contentIndent: string,
  contentWidth: number,
  ctx: RenderContext,
  registry: RendererRegistry,
): string[] {
  const nestedContext = {
    ...ctx,
    width: contentWidth + stringWidth(MARGIN),
  };
  const [header] = registry.render({ ...call.info, expanded: false }, nestedContext);
  if (!header) return [];
  let rendered = header;
  const diff = resultDiff(call.info);
  if (diff) rendered += ` ${diffLineCounts(diff, ctx.depth)}`;
  const body = rendered.startsWith(MARGIN) ? rendered.slice(MARGIN.length) : rendered;
  return wrapLine(body, contentWidth, "  ").map((line) => `${contentIndent}${line}`);
}

function renderSubagentActivity(
  calls: SubagentToolCall[],
  contentIndent: string,
  contentWidth: number,
  ctx: RenderContext,
  registry: RendererRegistry,
): string[] {
  const groups: { kind?: ActivityKind; group?: string; calls: SubagentToolCall[] }[] = [];
  for (const call of calls) {
    const kind = registry.activityKind(call.info);
    const group = kind ? registry.activityGroup(call.info) : undefined;
    const previous = groups.at(-1);
    if (kind && previous?.kind === kind && previous.group === group) previous.calls.push(call);
    else groups.push({ ...(kind ? { kind } : {}), ...(group ? { group } : {}), calls: [call] });
  }

  return groups.flatMap((group) => {
    const lines: string[] = [];
    if (group.kind && group.calls.length > 1) {
      lines.push(
        `${contentIndent}${styleText(
          registry.activitySummary(
            group.calls.map((call) => call.info),
            ctx.depth,
            Math.max(1, contentWidth),
          ),
          { bold: true },
          ctx.depth,
        )}`,
      );
    }
    for (const call of group.calls) {
      lines.push(...renderSubagentTool(call, contentIndent, contentWidth, ctx, registry));
    }
    return lines;
  });
}

function subagentTrace(
  details: SubagentDetails | SubagentProgressState,
  info: ToolRenderInfo,
  ctx: RenderContext,
  registry: RendererRegistry,
): string[] {
  const calls = subagentToolCalls(details.messages, details.type === "subagent-progress-state");
  const sectionIndent = `${MARGIN}  `;
  const contentIndent = `${sectionIndent}  `;
  const contentWidth = Math.max(1, ctx.width - stringWidth(contentIndent));
  const prompt = subagentPrompt(info, details.kind, details.description);
  const trace: string[] = [
    `${sectionIndent}${styleText("prompt", { dim: true }, ctx.depth)}`,
    ...wrapText(sanitizeUntrusted(prompt), contentWidth).map((line) =>
      line.length === 0 ? "" : `${contentIndent}${styleText(line, { dim: true }, ctx.depth)}`,
    ),
  ];
  if (calls.length > 0) {
    trace.push(
      "",
      `${sectionIndent}${styleText(
        `activity ${GLYPHS.separator} ${calls.length} action${calls.length === 1 ? "" : "s"}`,
        { dim: true },
        ctx.depth,
      )}`,
    );
    trace.push(...renderSubagentActivity(calls, contentIndent, contentWidth, ctx, registry));
  }
  const answer = (details.type === "subagent" ? resultText(info.result) : details.answer).trim();
  if (answer) {
    const label = details.type === "subagent" ? "result" : "response";
    trace.push("", `${sectionIndent}${styleText(label, { dim: true }, ctx.depth)}`);
    const liveAnswer =
      details.type === "subagent-progress-state" && answer.length > 16_000
        ? `… earlier response omitted while streaming\n\n${answer.slice(-16_000)}`
        : answer;
    trace.push(
      ...renderMarkdown(liveAnswer, Math.max(1, contentWidth - MARGIN.length), ctx.depth).map(
        (line) => (line.length === 0 ? "" : `${contentIndent}${line}`),
      ),
    );
  }
  return boundedSubagentRows(trace, ctx);
}

// Where a running child is and what it is doing, for children whose tools
// report a location. Other children keep a single row.
function latestChildStep(
  state: SubagentProgressState,
  registry: RendererRegistry,
): string | undefined {
  const calls = subagentToolCalls(state.messages, true);
  let location: string | undefined;
  for (const call of calls) {
    if (call.info.result) location = registry.location(call.info) ?? location;
  }
  if (!location) return undefined;
  const last = calls.at(-1);
  const step = last ? registry.describe(last.info) : undefined;
  return step ? `${location} ${GLYPHS.separator} ${step}` : location;
}

function makeSubagentRenderer(kind: RenderedSubagentKind): ToolRendererFn {
  const renderer: ToolRendererFn = (info, ctx, registry) => {
    const details = subagentDetails(info);
    const progress = subagentProgress(info);
    const state = details ?? progress;
    const action = SUBAGENT_ACTIONS[kind];
    const description = state?.description ?? subagentDescription(info, kind);
    const callCount = state
      ? subagentToolCalls(state.messages, state.type === "subagent-progress-state").length
      : 0;
    const compactTask = kind === "task" && !info.expanded;
    const summary = compactTask
      ? [
          // A delegation off the main model says which one; otherwise the row stays quiet.
          state?.ownModel ? state.model : "",
          callCount > 0 ? `${callCount} action${callCount === 1 ? "" : "s"}` : "",
          details ? formatDuration(details.durationMs) : (formatDuration(info.elapsedMs) ?? "0ms"),
        ]
          .filter(Boolean)
          .join(` ${GLYPHS.separator} `)
      : details
        ? [
            details.model,
            details.thinkingLevel,
            callCount > 0 ? `${callCount} action${callCount === 1 ? "" : "s"}` : "",
            formatDuration(details.durationMs),
          ]
            .filter(Boolean)
            .join(` ${GLYPHS.separator} `)
        : [
            progress?.model,
            progress?.thinkingLevel,
            callCount > 0 ? `${callCount} action${callCount === 1 ? "" : "s"}` : "",
            formatDuration(info.elapsedMs) ?? "0ms",
          ]
            .filter(Boolean)
            .join(` ${GLYPHS.separator} `);
    const spinnerFrame = ctx.spinnerFrame ?? 0;
    const spinner =
      GLYPHS.subagentSpinner[spinnerFrame % GLYPHS.subagentSpinner.length] ??
      GLYPHS.subagentSpinner[0];
    const name = details ? action.completed : `${spinner} ${action.running}`;
    if (kind === "task" && !details && !info.running && info.result) {
      const backgrounded = (info.result.details as { type?: unknown } | undefined)?.type;
      return toolCell(
        {
          name: description,
          tone: action.tone,
          summary:
            backgrounded === "subagent-background"
              ? "background"
              : truncateToWidth(resultText(info.result).split("\n")[0] ?? "", 60),
          statusFirst: true,
          ...(info.result.isError ? { isError: true, summaryError: true } : { isSuccess: true }),
        },
        ctx,
      );
    }
    if (kind === "task") {
      const step =
        !details && !info.expanded && progress && registry
          ? latestChildStep(progress, registry)
          : undefined;
      const lines = details
        ? toolCell(
            {
              name: description,
              tone: action.tone,
              summary,
              statusFirst: true,
              ...(info.result?.isError
                ? { isError: true, summaryError: true }
                : { isSuccess: true }),
            },
            ctx,
          )
        : toolCell(
            {
              name: `${spinner} ${description}`,
              tone: action.tone,
              summary,
              ...(step ? { tail: [step] } : {}),
            },
            ctx,
          );
      return info.expanded && state
        ? [...lines, ...subagentTrace(state, info, ctx, registry ?? new RendererRegistry())]
        : lines;
    }
    const lines = toolCell(
      {
        name,
        tone: action.tone,
        ...(info.expanded && state ? {} : { primaryArg: description }),
        summary,
        ...(details && !info.result?.isError ? { isSuccess: true } : {}),
        ...(info.result?.isError ? { isError: true, summaryError: true } : {}),
      },
      ctx,
    );
    return info.expanded && state
      ? [...lines, ...subagentTrace(state, info, ctx, registry ?? new RendererRegistry())]
      : lines;
  };
  renderer.ownsExpansion = true;
  renderer.supportsLiveExpansion = true;
  renderer.work = () => [{ did: "ran", what: "subagent" }];
  return renderer;
}

export const subagentRenderers: Record<string, ToolRendererFn> = {
  task: makeSubagentRenderer("task"),
  search: makeSubagentRenderer("search"),
  recall: makeSubagentRenderer("recall"),
  counsel: makeSubagentRenderer("counsel"),
  ...subagentCheckRenderers,
};

// A provider-hosted web search is not a tool call, but it reads like exploration
// and folds with it. The space keeps it from colliding with any real tool name.
export const WEB_SEARCH_TOOL = "web search";

const webSearchRenderer: ToolRendererFn = (info, ctx) => {
  const query = firstString(info.args, ["query"]) ?? "web";
  const text = truncateToWidth(
    sanitizeUntrusted(`searched · ${query}`),
    Math.max(1, ctx.width - 4),
  );
  return [MARGIN + INDENT + styleText(text, { dim: true }, ctx.depth)];
};
webSearchRenderer.activityKind = "step";
webSearchRenderer.groupsAcrossThinking = true;
webSearchRenderer.work = () => [
  { did: "explored", alone: "made", what: "web search", plural: "web searches" },
];

export class RendererRegistry {
  private renderers = new Map<string, ToolRendererFn>([[WEB_SEARCH_TOOL, webSearchRenderer]]);
  fileProbe: FileProbe | undefined;
  commandReader: CommandReader | undefined;

  setCommandReader(reader: CommandReader | undefined): void {
    this.commandReader = reader;
  }

  setFileProbe(probe: FileProbe | undefined): void {
    this.fileProbe = probe;
  }

  register(toolName: string, renderer: ToolRendererFn): void {
    this.renderers.set(toolName, renderer);
  }

  registerAll(renderers: Record<string, ToolRendererFn>): void {
    for (const [name, renderer] of Object.entries(renderers)) this.register(name, renderer);
  }

  has(toolName: string): boolean {
    return this.renderers.has(toolName);
  }

  // Whether later calls to this tool replace earlier ones, so the transcript
  // can mark all but the newest as superseded.
  supersedes(toolName: string): boolean {
    return this.renderers.get(toolName)?.supersedes === true;
  }

  activityKind(info: ToolRenderInfo): ActivityKind | undefined {
    const activityKind = this.renderers.get(info.toolName)?.activityKind;
    return typeof activityKind === "function" ? activityKind(info) : activityKind;
  }

  expandedByDefault(info: ToolRenderInfo): boolean {
    const expanded = this.renderers.get(info.toolName)?.expandedByDefault;
    return typeof expanded === "function" ? expanded(info) : expanded === true;
  }

  supportsLiveExpansion(toolName: string): boolean {
    return this.renderers.get(toolName)?.supportsLiveExpansion === true;
  }

  hasLiveBody(toolName: string): boolean {
    return this.renderers.get(toolName)?.liveBody !== undefined;
  }

  rendersRunningTogether(toolName: string): boolean {
    return this.renderers.get(toolName)?.renderRunning !== undefined;
  }

  renderRunning(infos: readonly ToolRenderInfo[], ctx: RenderContext): string[] {
    const first = infos[0];
    const renderer = first && this.renderers.get(first.toolName);
    if (!first || !renderer?.renderRunning) return [];
    try {
      return renderer.renderRunning(infos, ctx);
    } catch {
      return infos.flatMap((info) => this.render(info, ctx));
    }
  }

  liveBody(info: ToolRenderInfo, ctx: RenderContext, rows: number): string[] {
    try {
      return (
        this.renderers.get(info.toolName)?.liveBody?.(info, ctx, Math.max(2, rows), this) ?? []
      );
    } catch {
      return [];
    }
  }

  location(info: ToolRenderInfo): string | undefined {
    try {
      return this.renderers.get(info.toolName)?.location?.(info);
    } catch {
      return undefined;
    }
  }

  awaitsUser(info: ToolRenderInfo): string | undefined {
    try {
      return this.renderers.get(info.toolName)?.awaitsUser?.(info);
    } catch {
      return undefined;
    }
  }

  describe(info: ToolRenderInfo): string | undefined {
    try {
      return this.renderers.get(info.toolName)?.describe?.(info);
    } catch {
      return undefined;
    }
  }

  private workOf = new WeakMap<ToolRenderInfo, StepWork[]>();

  work(infos: readonly ToolRenderInfo[]): StepWork[] {
    return infos.flatMap((info) => {
      const known = this.workOf.get(info);
      if (known) return known;
      let work: StepWork[] = [];
      try {
        work = this.renderers.get(info.toolName)?.work?.(info, this) ?? [];
      } catch {}
      // A step counts all its calls again for each one that joins it.
      if (info.result) this.workOf.set(info, work);
      return work;
    });
  }

  omitted(info: ToolRenderInfo): boolean {
    return this.renderers.get(info.toolName)?.omitted?.(info) === true;
  }

  groupsAcrossThinking(info: ToolRenderInfo): boolean {
    return this.renderers.get(info.toolName)?.groupsAcrossThinking === true;
  }

  activityGroup(info: ToolRenderInfo): string | undefined {
    return this.renderers.get(info.toolName)?.activityGroup?.(info);
  }

  activitySummary(infos: readonly ToolRenderInfo[], depth: ColorDepth, width?: number): string {
    const summarizers = infos.map((info) => this.renderers.get(info.toolName)?.summarizeActivity);
    if (summarizers[0] && summarizers.every(Boolean)) return summarizers[0](infos, depth, width);
    const did = describeWork(this.work(infos), depth);
    const failed = infos.filter((info) => info.result?.isError).length;
    const failure = did ? `${failed} failed` : `${failed} call${failed === 1 ? "" : "s"} failed`;
    const summary = [did, failed > 0 ? styleText(failure, { red: true }, depth) : ""]
      .filter(Boolean)
      .join(", ");
    const text = summary || `${infos.length} calls`;
    return truncateToWidth(text.charAt(0).toUpperCase() + text.slice(1), width ?? 80);
  }

  render(info: ToolRenderInfo, ctx: RenderContext): string[] {
    const renderer = this.renderers.get(info.toolName) ?? genericRenderer;
    let lines: string[];
    let ownsExpansion = renderer.ownsExpansion === true;
    try {
      lines = renderer(info, ctx, this);
    } catch {
      // A broken renderer must never take the UI down with it — and the
      // fallback has no expanded form of its own.
      lines = genericRenderer(info, ctx);
      ownsExpansion = false;
    }
    return info.expanded && info.result && !ownsExpansion
      ? [...lines, ...expandedResult(info, ctx)]
      : lines;
  }
}

const PLAN_STATUSES: PlanStatus[] = ["completed", "in_progress", "pending"];

// The task list, read structurally from the result so the TUI still does not
// import the profile. Anything malformed returns nothing rather than a
// half-plan, and the cell degrades to its header.
function planItems(info: ToolRenderInfo): PlanItem[] | undefined {
  const fromResult = (info.result?.details as { items?: unknown } | undefined)?.items;
  const fromArgs =
    typeof info.args === "object" && info.args !== null
      ? (info.args as Record<string, unknown>).items
      : undefined;
  const source = Array.isArray(fromResult) ? fromResult : fromArgs;
  if (!Array.isArray(source)) return undefined;
  const items = source.filter((item): item is PlanItem => {
    if (typeof item !== "object" || item === null) return false;
    const { content, status } = item as Record<string, unknown>;
    return typeof content === "string" && PLAN_STATUSES.includes(status as PlanStatus);
  });
  return items.length === source.length ? items : undefined;
}

// A plan is state, not an event: it is only readable whole, and a list rendered
// from half-arrived arguments shows tasks that were never recorded.
const planRenderer: ToolRendererFn = (info, ctx) => {
  const items = info.argsStreaming ? undefined : planItems(info);
  if (!items || info.result?.isError) {
    return [
      ...toolCell(
        {
          name: "plan",
          tone: "state",
          ...(info.result?.isError ? { isError: true } : {}),
        },
        ctx,
      ),
      ...(info.result?.isError ? resultPreview(info, ctx) : []),
    ];
  }
  return planCell(
    {
      items,
      ...(info.expanded ? { expanded: true } : {}),
      ...(info.superseded ? { superseded: true } : {}),
    },
    ctx,
  );
};
planRenderer.ownsExpansion = true;
// The tool replaces the whole list every call, so an earlier plan is not a
// second plan — it is the same one, out of date.
planRenderer.supersedes = true;

// Renderers for the coding profile's tools, expressed as data so the TUI does
// not import the profile (dependency direction).
export const codingRenderers: Record<string, ToolRendererFn> = {
  ...taskCheckRenderers,
  // No profile ships `todo` any more (D82); saved sessions still contain its calls.
  todo: planRenderer,
  read: (info, ctx) => {
    const details = info.result?.details as
      | {
          lines?: number;
          startLine?: number;
          endLine?: number;
          returnedLines?: number;
          truncated?: boolean;
          image?: {
            mimeType: string;
            width: number;
            height: number;
            bytes: number;
            source?: { width: number; height: number };
          };
        }
      | undefined;
    let summary: string | undefined;
    if (details?.image) {
      const { mimeType, width, height, bytes, source } = details.image;
      const size =
        source && (source.width !== width || source.height !== height)
          ? `${source.width}×${source.height} → ${width}×${height}`
          : `${width}×${height}`;
      summary = `${mimeType.replace("image/", "")} image · ${size} · ${formatBytes(bytes)}`;
    } else if (details?.lines !== undefined) {
      if (details.returnedLines === 0) {
        summary = `0 lines returned · ${details.lines} total`;
      } else if (details.startLine !== undefined && details.endLine !== undefined) {
        summary = `lines ${details.startLine}–${details.endLine} of ${details.lines}`;
      } else {
        summary = `${details.lines} ${details.lines === 1 ? "line" : "lines"}`;
      }
      if (details.truncated) summary += " · output truncated";
    }
    return [
      ...toolCell(
        {
          name: "read",
          tone: "read",
          ...(firstString(info.args, ["path"])
            ? { primaryArg: firstString(info.args, ["path"]) as string, primaryRole: "path" }
            : {}),
          ...(info.result?.isError ? { isError: true } : {}),
          ...(summary ? { summary } : {}),
        },
        ctx,
      ),
      ...(info.result?.isError
        ? errorPreview(info, ctx)
        : details?.image
          ? []
          : info.expanded
            ? highlightedReadResult(info, ctx)
            : resultPreview(info, ctx)),
    ];
  },
  write: (info, ctx, registry) => {
    const details = info.result?.details as { created?: boolean } | undefined;
    const cell: ToolCellOptions = {
      name:
        info.result && !info.result.isError ? (details?.created ? "created" : "updated") : "write",
      tone: "mutate",
      ...(stringArg(info.args, "path")
        ? { primaryArg: stringArg(info.args, "path"), primaryRole: "path" }
        : {}),
      ...(info.result?.isError ? { isError: true } : {}),
    };
    if (!info.result) return liveFileRow(info, ctx, registry, cell);
    return [...toolCell(cell, ctx), ...fileDiff(info, ctx), ...errorPreview(info, ctx)];
  },
  edit: (info, ctx, registry) => {
    const details = info.result?.details as { occurrences?: number } | undefined;
    const cell: ToolCellOptions = {
      name: info.result && !info.result.isError ? "edited" : "edit",
      tone: "mutate",
      ...(firstString(info.args, ["path"])
        ? { primaryArg: firstString(info.args, ["path"]) as string, primaryRole: "path" }
        : {}),
      ...(info.result?.isError ? { isError: true } : {}),
      ...(details?.occurrences
        ? {
            summary: `${details.occurrences} replacement${details.occurrences === 1 ? "" : "s"}`,
          }
        : {}),
    };
    if (!info.result) return liveFileRow(info, ctx, registry, cell);
    return [...toolCell(cell, ctx), ...fileDiff(info, ctx), ...errorPreview(info, ctx)];
  },
  bash: (info, ctx) => {
    const details = info.result?.details as
      | {
          exitCode?: number | null;
          background?: boolean;
          taskId?: string;
          durationMs?: number;
          killed?: boolean;
          blocked?: string;
        }
      | undefined;
    const ok = details?.exitCode === 0;
    const duration = formatDuration(details?.durationMs);
    const userShell = booleanArg(info.args, "userShell");
    // A backgrounded command reports the task it is waiting on until that task
    // exits, and then reports like any other finished command — the row is the
    // same row throughout, so its summary tracks the process, not the call.
    const task = details?.background ? `${details.taskId ?? "task"} bg` : undefined;
    const pendingTask = task !== undefined && details?.exitCode === undefined;
    const outcome = [
      task,
      details?.blocked ?? (details?.killed ? "killed" : `exit ${details?.exitCode ?? "?"}`),
      duration,
    ]
      .filter(Boolean)
      .join(" · ");
    const succeeded = [task, duration].filter(Boolean).join(" · ");
    // A multi-line script is one row until expanded, so live rows and the
    // background bracket show its output rather than its source.
    const command = firstString(info.args, ["command"])?.trimEnd();
    const [firstLine = "", ...moreLines] = command?.split("\n") ?? [];
    const shownCommand = info.expanded || moreLines.length === 0 ? command : `${firstLine} …`;
    const changes = commandChanges(info);
    const rows: string[] = [];
    if (!userShell && changes.length > 0) {
      const summary = editSummary(changes.length, changes, info.result?.isError ? 1 : 0, ctx.depth);
      rows.push(`${MARGIN}${INDENT}${styleText(summary, { bold: true }, ctx.depth)}`);
      if (!info.expanded) return rows;
    }
    // The counts are reserved before the command is fitted, so they never wrap.
    const changed =
      userShell && changes.length > 0
        ? `${styleText(` ${GLYPHS.separator} `, { dim: true }, ctx.depth)}${fileCount(changes.length)} ${diffLineCounts(changeTotals(changes), ctx.depth)}`
        : "";
    const shown = withoutModelNotes(info);
    const [header = "", ...cell] = toolCell(
      {
        name: userShell ? "$" : info.running ? "running" : info.result ? "ran" : "bash",
        tone: "exec",
        ...(shownCommand ? { primaryArg: shownCommand, primaryRole: "code" } : {}),
        ...(info.result?.isError ? { isError: true } : {}),
        ...(info.result
          ? pendingTask
            ? { summary: task as string }
            : ok
              ? { isSuccess: true, ...(succeeded ? { summary: succeeded } : {}) }
              : { summary: outcome, summaryError: true }
          : {}),
      },
      changed ? { ...ctx, width: ctx.width - stringWidth(stripAnsi(changed)) } : ctx,
    );
    return [
      ...rows,
      header + changed,
      ...cell,
      ...(info.expanded && info.result
        ? [...expandedResult(shown, ctx), ...savedOutputRows(info, ctx), ...commandDiffs(info, ctx)]
        : resultPreview(shown, ctx)),
    ];
  },
  ls: (info, ctx) => [
    ...toolCell(
      {
        name: "ls",
        tone: "read",
        ...(firstString(info.args, ["path"])
          ? { primaryArg: firstString(info.args, ["path"]) as string, primaryRole: "path" }
          : {}),
        ...(info.result?.isError ? { isError: true } : {}),
      },
      ctx,
    ),
    ...resultPreview(info, ctx),
  ],
};

const { read, ls, write, edit, bash } = codingRenderers;
if (read) {
  read.ownsExpansion = true;
  read.work = (info) => [{ did: "explored", what: "file", names: [stringArg(info.args, "path")] }];
}
if (ls) {
  ls.work = (info) => [{ did: "explored", what: "folder", names: [stringArg(info.args, "path")] }];
}
for (const renderer of [write, edit]) {
  if (!renderer) continue;
  renderer.ownsExpansion = true;
  renderer.liveBody = renderer === write ? liveWriteBody : liveEditBody;
  // A failed edit changed nothing: its arguments are only a proposal.
  renderer.work = (info) => {
    if (!info.result || info.result.isError) return [];
    const diff = resultDiff(info);
    const names = [diff?.path ?? stringArg(info.args, "path")];
    return [{ did: "edited", what: "file", names, ...(diff ? { lines: diff } : {}) }];
  };
}
if (bash) {
  bash.ownsExpansion = true;
  bash.expandedByDefault = (info) => booleanArg(info.args, "userShell");
  // Work handed to the background is a row of its own, so how it ended is not lost in
  // the count of the step it happens to end in.
  bash.activityGroup = (info) => {
    const details = info.result?.details as { background?: unknown; taskId?: unknown } | undefined;
    return details?.background === true ? String(details.taskId) : undefined;
  };
  bash.work = (info, registry) => {
    // A failed command can still leave changes.
    const changes = commandChanges(info);
    if (changes.length > 0) {
      const names = changes.map((file) => file.path);
      const approximate = changes.some((file) => file.approximate);
      const lines = { ...changeTotals(changes), approximate };
      return [{ did: "edited", what: "file", names, lines }];
    }
    const command = firstString(info.args, ["command"])?.trim() ?? "";
    const reads = (registry.commandReader ?? searchOnly)(command);
    if (!reads) return [{ did: "ran", what: "command" }];
    return [
      ...(reads.files.length > 0 ? [{ did: "explored", what: "file", names: reads.files }] : []),
      ...(reads.search
        ? [{ did: "explored", alone: "made", what: "search", plural: "searches" }]
        : []),
    ];
  };
}
// The thinking between two calls of a step stays inside it (shown when it is open),
// so a model that thinks before every call still reads as one step.
for (const renderer of [read, ls, write, edit, bash]) {
  if (!renderer) continue;
  renderer.activityKind = (info) => (booleanArg(info.args, "userShell") ? undefined : "step");
  renderer.groupsAcrossThinking = true;
}
