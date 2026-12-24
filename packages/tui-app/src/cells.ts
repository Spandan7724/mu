import type {
  CheckpointDiffFile,
  CompactionProgress,
  CompactionStage,
  Interruption,
} from "@mu-agent/core";
import {
  renderMarkdown,
  sanitizeUntrusted,
  stringWidth,
  truncateToWidth,
  wrapText,
} from "@mu-agent/tui";
import { parseReview, type ReviewPart } from "./review-message.ts";
import {
  type ColorDepth,
  GLYPHS,
  INDENT,
  MARGIN,
  mutateShimmer,
  type Style,
  styleText,
  styleUncolored,
  userBand,
  userTextPlain,
} from "./style.ts";

export interface RenderContext {
  width: number;
  depth: ColorDepth;
  spinner?: string;
  spinnerFrame?: number;
}

const dim = (text: string, depth: ColorDepth) => styleText(text, { dim: true }, depth);

// What a tool did, not which tool it was: an unknown tool that reads still reads.
// `state` is the odd one out — it changes the agent's own working state rather
// than the world's, so it speaks in mu's voice the way a heading does.
export type ToolTone = "read" | "mutate" | "exec" | "state" | "task" | "counsel";
const TOOL_TONES: Record<ToolTone, Style> = {
  read: { toolRead: true },
  mutate: { toolMutate: true },
  exec: { toolExec: true },
  state: { accent: true },
  task: { task: true },
  counsel: { counsel: true },
};
// A path is a location and a command is code; neither is mu speaking, which is
// what the accent means everywhere else.
export type PrimaryRole = "path" | "code";
const PRIMARY_ROLES: Record<PrimaryRole, Style> = {
  path: { path: true },
  code: { code: true },
};

function body(ctx: RenderContext): number {
  return Math.max(20, ctx.width - MARGIN.length);
}

// User input on a band; no glyph shares its rows, so a copied prompt is only its text.
export interface UserCellOptions {
  // Dim metadata after the text, such as `steered`.
  note?: string;
  // Not yet delivered to the agent: pending glyph, everything dim.
  queued?: boolean;
}

export function userCell(
  text: string,
  ctx: RenderContext,
  options: UserCellOptions = {},
): string[] {
  const { note, queued } = options;
  const review = parseReview(text);
  if (review) return reviewCell(review, ctx, options);
  const suffix = note ? ` ${GLYPHS.separator} ${note}` : "";
  const safe = sanitizeUntrusted(text);
  // Styled per line: wrapping carries a style across breaks but not across newlines.
  const paint = (line: string) =>
    queued
      ? dim(line, ctx.depth)
      : userTextPlain()
        ? line
        : styleText(line, { user: true }, ctx.depth);
  const lines = (queued ? safe + suffix : safe).split("\n").map(paint).join("\n");
  const content = queued || !suffix ? lines : lines + dim(suffix, ctx.depth);
  if (queued) {
    const marker = `${dim(GLYPHS.pending, ctx.depth)} `;
    return wrapText(content, body(ctx) - 2).map(
      (line, i) => MARGIN + (i === 0 ? marker : "  ") + line,
    );
  }
  // The band spans the page between its margins, where the composer's rules run,
  // with one column of padding inside each end.
  const span = body(ctx) - MARGIN.length;
  return wrapText(content, span - 2).map(
    (line) => MARGIN + userBand(` ${line}`, span - 1 - stringWidth(line), ctx.depth),
  );
}

// Lines of a patch a message about a diff shows before it is cut.
const REVIEW_PATCH_ROWS = 8;

// Messages sent from /diff: for each, where and what the lines are, then the words.
// A whole file's diff stays out of the conversation; its name and counts stand for it.
function reviewCell(
  parts: readonly ReviewPart[],
  ctx: RenderContext,
  options: UserCellOptions,
): string[] {
  const { depth } = ctx;
  if (options.queued) {
    const words = parts.map((part) => `${part.text} (${part.where})`).join("\n");
    return userCell(words, ctx, options);
  }
  return parts.flatMap((part, index) => {
    const count = (sign: string) => part.patch.filter((line) => line.startsWith(sign)).length;
    const whole = / \(whole file\)$/.exec(part.where);
    const place = styleText(
      sanitizeUntrusted(whole ? part.where.slice(0, whole.index) : part.where),
      { path: true },
      depth,
    );
    const counts = `${styleText(`+${count("+")}`, { green: true }, depth)} ${styleText(`−${count("-")}`, { red: true }, depth)}`;
    const head = whole ? `${place} ${dim("whole file", depth)}  ${counts}` : place;
    const patch = whole ? [] : part.patch;
    const rows = patch.slice(0, REVIEW_PATCH_ROWS).flatMap((line) => {
      const sign = line[0] === "-" ? "−" : (line[0] ?? " ");
      const style: Style = sign === "+" ? { green: true } : sign === "−" ? { red: true } : {};
      const code = sanitizeUntrusted(line.slice(1)).replace(/\t/g, "    ");
      return wrapText(code, body(ctx) - 4).map(
        (chunk, i) => `${MARGIN}${styleText(`${i === 0 ? sign : " "} ${chunk}`, style, depth)}`,
      );
    });
    const left = patch.length - REVIEW_PATCH_ROWS;
    if (left > 0)
      rows.push(`${MARGIN}${dim(`  … ${left} more line${left === 1 ? "" : "s"}`, depth)}`);
    const last = index === parts.length - 1;
    return [
      ...(index > 0 ? [""] : []),
      `${MARGIN}${head}`,
      ...rows,
      ...userCell(part.text, ctx, last && options.note ? { note: options.note } : {}),
    ];
  });
}

// The agent's words start at the page margin with no mark: its calls step in under them,
// and the user's sit on a band.
export function agentCell(
  text: string,
  ctx: RenderContext,
  options: { partialLastLine?: boolean } = {},
): string[] {
  // One margin short of the edge: a row reaching the last column copies joined to the next.
  const rendered = renderMarkdown(text, body(ctx) - MARGIN.length, ctx.depth, options);
  return rendered.map((line) => (line ? MARGIN + line : ""));
}

// Reasoning summaries open with a markdown heading such as `**Planning**`; the
// one-line summary is not rendered as markdown, so the markers would show.
function plainSummary(line: string): string {
  return line
    .replace(/^#{1,6}\s+/, "")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/__(.+?)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1");
}

const THINKING_LABEL = `thinking ${GLYPHS.separator} `;
const THINKING_TITLE = /^(?:\*\*(.+?)\*\*|__(.+?)__|#{1,6}\s+(.+?))\s*$/;

function thinkingRoom(ctx: RenderContext): number {
  return body(ctx) - 2 - THINKING_LABEL.length;
}

// The newest finished sentence or title of thinking still streaming; until the first
// one ends, the words so far. A line the model has moved past counts as finished.
export function latestThought(text: string): string {
  const lines = sanitizeUntrusted(text)
    .trim()
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  let latest = "";
  for (const [index, line] of lines.entries()) {
    const title = THINKING_TITLE.exec(line);
    if (title) {
      latest = plainSummary(title[1] ?? title[2] ?? title[3] ?? "");
      continue;
    }
    const plain = plainSummary(line).replace(/\s+/g, " ");
    // A full stop after a digit is more often a list number than a sentence end.
    const sentences = plain.split(/(?<=[\p{L}"'”’)\]][.!?…])\s+/u);
    const finished =
      index < lines.length - 1 || /[.!?…]["'”’)\]]?$/.test(plain)
        ? sentences
        : sentences.slice(0, -1);
    if (finished.length > 0) latest = finished.at(-1) ?? latest;
    else if (!latest) latest = plain;
  }
  return latest;
}

// Whether opening the block would show more than its collapsed row does. A live
// row shows the latest sentence rather than the first line.
export function thinkingExpandable(text: string, ctx: RenderContext, latest = false): boolean {
  const lines = sanitizeUntrusted(text)
    .trim()
    .split("\n")
    .filter((line) => line.trim() !== "");
  if (latest) {
    const shown = latestThought(text);
    const whole = lines.map((line) => plainSummary(line.trim())).join(" ");
    return stringWidth(shown) > thinkingRoom(ctx) || whole.replace(/\s+/g, " ") !== shown;
  }
  return lines.length > 1 || stringWidth(plainSummary(lines[0] ?? "")) > thinkingRoom(ctx);
}

export interface ThinkingDisplay {
  expanded?: boolean;
  selected?: boolean;
  // Rows that cannot be opened (thinking inside a group) carry no marker.
  inert?: boolean;
  // Thinking still streaming: the row follows its latest sentence.
  latest?: boolean;
}

// Thinking is dim italic, one row by default. A block with more to show takes the
// disclosure marker tool rows use and opens to its complete text, stepped in under
// the header the way tool output is.
export function thinkingCell(
  text: string,
  ctx: RenderContext,
  display: ThinkingDisplay = {},
): string[] {
  const paint = (line: string, style: Style = {}) =>
    styleText(line, { dim: true, italic: true, ...style }, ctx.depth);
  const safe = sanitizeUntrusted(text);
  const expandable = thinkingExpandable(text, ctx, display.latest === true);
  const open = expandable && display.expanded === true;
  const marker = display.selected
    ? styleText(GLYPHS.pointer, { accent: true, bold: true }, ctx.depth)
    : expandable && !display.inert
      ? styleText(open ? "⌄" : "›", { dim: true }, ctx.depth)
      : " ";
  if (!open) {
    const shown = display.latest
      ? latestThought(text)
      : plainSummary(safe.trim().split("\n")[0] ?? "");
    const summary = truncateToWidth(shown, thinkingRoom(ctx));
    return [`${MARGIN}${marker} ${paint(`${THINKING_LABEL}${summary}`)}`];
  }
  const rows: string[] = [`${MARGIN}${marker} ${paint("thinking")}`];
  const width = body(ctx) - INDENT.length;
  for (const [index, paragraph] of safe
    .trim()
    .split(/\n\s*\n/)
    .entries()) {
    if (index > 0) rows.push("");
    for (const line of paragraph.split("\n")) {
      const title = THINKING_TITLE.exec(line.trim());
      if (title) {
        const heading = plainSummary(title[1] ?? title[2] ?? title[3] ?? "");
        for (const row of wrapText(heading, width)) {
          rows.push(MARGIN + INDENT + paint(row, { italic: false, bold: true }));
        }
        continue;
      }
      for (const row of wrapText(line.replace(/\t/g, "    "), width)) {
        rows.push(row ? MARGIN + INDENT + paint(row) : "");
      }
    }
  }
  return rows;
}

export interface ToolCellOptions {
  name: string;
  tone?: ToolTone;
  primaryArg?: string;
  primaryRole?: PrimaryRole;
  summary?: string; // right-hand metadata, e.g. "142 lines"
  // A failure detail is the opposite of metadata — it is the reason to look.
  summaryError?: boolean;
  isSuccess?: boolean;
  isError?: boolean;
  // Places success/failure before the action when the action itself is the
  // primary subject, rather than a verb such as read, edited, or ran.
  statusFirst?: boolean;
  // Live output tail shown while running; omitted once collapsed.
  tail?: string[];
}

//   read src/api/client.ts · 142 lines
export function toolCell(options: ToolCellOptions, ctx: RenderContext): string[] {
  const available = ctx.width - MARGIN.length - INDENT.length;
  const separator = ` ${GLYPHS.separator} `;
  const status = options.isError
    ? styleText(GLYPHS.error, { red: true }, ctx.depth)
    : options.isSuccess
      ? styleText(GLYPHS.ok, { green: true }, ctx.depth)
      : "";
  const leadingStatus = options.statusFirst ? status : "";
  const trailingStatus = options.statusFirst ? "" : status;
  const leading = leadingStatus ? `${leadingStatus} ` : "";
  const contentAvailable = available - stringWidth(leading);
  const rawPrimary = options.primaryArg
    ? sanitizeUntrusted(options.primaryArg).replace(/\t/g, "    ")
    : "";
  const primaryLines = rawPrimary.split("\n");
  const firstPrimary = primaryLines[0] ?? "";
  const rawSummary = options.summary ? sanitizeUntrusted(options.summary) : "";
  const actionReserve = (firstPrimary ? 4 : 0) + (trailingStatus ? 4 : 0);
  const name = truncateToWidth(
    sanitizeUntrusted(options.name),
    Math.max(1, contentAvailable - actionReserve),
  );
  const summaryBudget =
    contentAvailable -
    stringWidth(name) -
    (firstPrimary ? 4 : 0) -
    stringWidth(separator) -
    stringWidth(trailingStatus) -
    (trailingStatus ? 1 : 0);
  const summary = summaryBudget >= 2 ? truncateToWidth(rawSummary, summaryBudget) : "";
  const summaryStyle: Style = options.summaryError ? { red: true } : { dim: true };
  const metadata = [trailingStatus, summary ? styleText(summary, summaryStyle, ctx.depth) : ""]
    .filter(Boolean)
    .join(" ");
  const primaryBudget =
    contentAvailable -
    stringWidth(name) -
    (firstPrimary ? 1 : 0) -
    (metadata ? stringWidth(separator) + stringWidth(metadata) : 0);
  const primary = firstPrimary ? truncateToWidth(firstPrimary, Math.max(1, primaryBudget)) : "";
  const primaryStyle = options.primaryRole ? PRIMARY_ROLES[options.primaryRole] : undefined;
  const styledPrimary =
    primaryStyle && primary ? styleText(primary, primaryStyle, ctx.depth) : primary;
  // Bold as well as coloured, so the verb still leads the row under NO_COLOR.
  const action = styleText(
    name,
    { bold: true, ...(options.tone ? TOOL_TONES[options.tone] : {}) },
    ctx.depth,
  );
  const head =
    MARGIN +
    INDENT +
    leading +
    action +
    (styledPrimary ? ` ${styledPrimary}` : "") +
    (metadata ? dim(separator, ctx.depth) + metadata : "");
  const lines = [head];

  for (const line of primaryLines.slice(1)) {
    const continuation = truncateToWidth(line, Math.max(1, available));
    lines.push(
      MARGIN +
        INDENT +
        (primaryStyle ? styleText(continuation, primaryStyle, ctx.depth) : continuation),
    );
  }
  for (const line of options.tail ?? []) {
    lines.push(
      MARGIN + INDENT + dim(truncateToWidth(sanitizeUntrusted(line), body(ctx) - 2), ctx.depth),
    );
  }
  return lines;
}

export function toolOutputCell(text: string, ctx: RenderContext): string[] {
  const safe = sanitizeUntrusted(text).replace(/\t/g, "    ");
  if (safe.trim() === "") return [""];
  return wrapText(safe, body(ctx) - 2).map((line) => MARGIN + INDENT + dim(line, ctx.depth));
}

// Exactly `rows` one-row lines, padded with blank rows, so a live tail keeps
// its height while output arrives.
export function fixedTailCell(
  lines: readonly string[],
  rows: number,
  ctx: RenderContext,
): string[] {
  const shown = lines.slice(-rows).map((line) => {
    const safe = sanitizeUntrusted(line).replace(/\t/g, "    ");
    return MARGIN + INDENT + dim(truncateToWidth(safe, body(ctx) - 2), ctx.depth);
  });
  while (shown.length < rows) shown.push("");
  return shown;
}

export type PlanStatus = "completed" | "in_progress" | "pending";

export interface PlanItem {
  content: string;
  status: PlanStatus;
}

export interface PlanCellOptions {
  items: PlanItem[];
  expanded?: boolean;
  // A later plan has replaced this one. It is history now, so it says what was
  // true at this point instead of reprinting a list that no longer is.
  superseded?: boolean;
}

const PLAN_MARKS: Record<PlanStatus, string> = {
  completed: GLYPHS.ok,
  in_progress: GLYPHS.pointer,
  pending: GLYPHS.pending,
};
const PLAN_MARK_STYLES: Record<PlanStatus, Style> = {
  completed: { green: true },
  in_progress: { accent: true },
  pending: { dim: true },
};
// Finished work is struck through as well as dimmed, so the eye lands on what
// is left instead of re-reading what is done. A terminal without SGR 9 loses
// the line and keeps the dim and the green ✓, which still say the same thing.
const PLAN_TEXT_STYLES: Record<PlanStatus, Style> = {
  completed: { dim: true, strikethrough: true },
  in_progress: {},
  pending: { dim: true },
};

// A compact plan is one row per task; wrapping is what expansion is for.
const COMPACT_PLAN_ROWS = 8;

//   plan · 3/6 done
//   ✓ read the registry
//   ❯ update the docs
//   ▹ run the full ci pass
export function planCell(options: PlanCellOptions, ctx: RenderContext): string[] {
  const { items, expanded } = options;
  const completed = items.filter((item) => item.status === "completed").length;
  const summary = items.length === 0 ? "no tasks" : `${completed}/${items.length} done`;

  if (options.superseded && !expanded && items.length > 0) {
    const active = items.find((item) => item.status === "in_progress");
    const progress = `${completed}/${items.length}`;
    return toolCell(
      {
        name: "plan",
        tone: "state",
        summary: active
          ? `${progress} ${GLYPHS.separator} ${active.content}`
          : completed === items.length
            ? `${progress} done`
            : progress,
      },
      ctx,
    );
  }
  const header = toolCell({ name: "plan", tone: "state", summary }, ctx);
  if (items.length === 0) return header;

  const textWidth = Math.max(8, body(ctx) - 4);
  const paint = (item: PlanItem, text: string) =>
    styleText(text, PLAN_TEXT_STYLES[item.status], ctx.depth);

  // Completed work already recedes on its own — struck through and dim — so a
  // plan that fits is shown whole. Only an overlong one gives anything up, and
  // what it gives up is the finished head: models work the list top-down, so
  // that is the part already read. Completed tasks below the head stay in
  // place rather than being hoisted, which would misreport their position.
  const overflow = expanded ? 0 : items.length - COMPACT_PLAN_ROWS;
  let head = 0;
  while (head < items.length && items[head]?.status === "completed") head++;
  // Folding a single task into a "… 1 done" row saves no space and reads worse.
  const collapsed = overflow > 0 ? Math.min(head, overflow + 1) : 0;
  const rest = collapsed >= 2 ? items.slice(collapsed) : items;

  const budget = COMPACT_PLAN_ROWS - (collapsed >= 2 ? 1 : 0);
  const shown = expanded || rest.length <= budget ? rest : rest.slice(0, budget - 1);
  const hidden = rest.length - shown.length;

  const rows: string[] = [];
  if (collapsed >= 2) rows.push(dim(`… ${collapsed} done`, ctx.depth));
  for (const item of shown) {
    const mark = styleText(PLAN_MARKS[item.status], PLAN_MARK_STYLES[item.status], ctx.depth);
    const content = sanitizeUntrusted(item.content).replace(/\t/g, "    ");
    if (!expanded) {
      rows.push(`${mark} ${paint(item, truncateToWidth(content, textWidth))}`);
      continue;
    }
    const wrapped = wrapText(content, textWidth);
    rows.push(`${mark} ${paint(item, wrapped[0] ?? "")}`);
    // Continuation hangs under the task text, not under its mark.
    for (const line of wrapped.slice(1)) rows.push(`  ${paint(item, line)}`);
  }
  if (hidden > 0) {
    rows.push(dim(`… ${hidden} more ${GLYPHS.separator} ctrl+o to expand`, ctx.depth));
  }

  return [...header, ...rows.map((row) => MARGIN + INDENT + row)];
}

export interface TaskCellOptions {
  taskId: string;
  command: string;
  status: "running" | "exited" | "killed";
  exitCode?: number | null;
  durationMs?: number;
  tail?: string[];
}

export function formatDuration(durationMs: number): string {
  const ms = Math.max(0, durationMs);
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  if (ms < 9_950) return `${(ms / 1_000).toFixed(1)}s`;
  // Round once, then split: 179.6 s is 3m, not 2m 60s.
  const seconds = Math.round(ms / 1_000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return seconds % 60 === 0 ? `${minutes}m` : `${minutes}m ${seconds % 60}s`;
}

// A finished turn's work in one quiet row, above the answer it led to.
export function turnRow(
  turn: { durationMs?: number; did: string; expanded: boolean },
  ctx: RenderContext,
): string {
  const worked =
    turn.durationMs === undefined ? "" : `worked for ${formatDuration(turn.durationMs)}`;
  const text = [worked, turn.did].filter(Boolean).join(` ${GLYPHS.separator} `) || "worked";
  const room = Math.max(1, ctx.width - MARGIN.length - INDENT.length);
  const row = styleUncolored(truncateToWidth(text, room), { dim: true }, ctx.depth);
  return `${MARGIN}${dim(turn.expanded ? "⌄" : "›", ctx.depth)} ${row}`;
}

// Closes a run: how long it worked, or that it was cut off and by what, so an
// interrupted run never reads as finished. A resumed session has no duration.
export function runEndRow(
  options: { durationMs?: number; interrupted?: boolean; interruption?: Interruption },
  ctx: RenderContext,
): string {
  const duration =
    options.durationMs === undefined ? undefined : formatDuration(options.durationMs);
  if (!options.interrupted) return MARGIN + dim(`worked for ${duration ?? ""}`.trim(), ctx.depth);
  const by = options.interruption?.by;
  const via =
    by === "user" && options.interruption?.via
      ? sanitizeUntrusted(options.interruption.via)
      : undefined;
  const label = by === "host" ? "stopped" : "interrupted";
  return MARGIN + dim([label, via, duration].filter(Boolean).join(" · "), ctx.depth);
}

// Background process cells live in the managed region while running and are
// committed as a one-line outcome when they exit.
export function taskCell(options: TaskCellOptions, ctx: RenderContext): string[] {
  const taskId = truncateToWidth(
    sanitizeUntrusted(options.taskId),
    Math.max(4, Math.min(12, Math.floor(body(ctx) / 4))),
  );
  const metadata: { text: string; rendered: string; optional?: boolean }[] = [];

  if (options.status === "killed") {
    metadata.push({
      text: GLYPHS.error,
      rendered: styleText(GLYPHS.error, { red: true }, ctx.depth),
    });
    metadata.push({
      text: "killed",
      rendered: styleText("killed", { red: true }, ctx.depth),
      optional: true,
    });
  } else if (options.status === "exited") {
    if (options.exitCode === 0) {
      metadata.push({
        text: GLYPHS.ok,
        rendered: styleText(GLYPHS.ok, { green: true }, ctx.depth),
      });
    } else {
      metadata.push({
        text: GLYPHS.error,
        rendered: styleText(GLYPHS.error, { red: true }, ctx.depth),
      });
      const detail = `exit ${options.exitCode ?? "?"}`;
      metadata.push({
        text: detail,
        rendered: styleText(detail, { red: true }, ctx.depth),
        optional: true,
      });
    }
  }
  if (options.durationMs !== undefined) {
    const duration = formatDuration(options.durationMs);
    metadata.push({ text: duration, rendered: dim(duration, ctx.depth), optional: true });
  }

  const command = sanitizeUntrusted(options.command);
  const separatorWidth = stringWidth(` ${GLYPHS.separator} `);
  const commandBudget = () =>
    body(ctx) -
    INDENT.length -
    stringWidth(taskId) -
    metadata.reduce((total, item) => total + stringWidth(item.text), 0) -
    separatorWidth * (metadata.length + 1);
  while (commandBudget() < 5) {
    const index = metadata.findLastIndex((item) => item.optional);
    if (index === -1) break;
    metadata.splice(index, 1);
  }
  const parts = [
    dim(taskId, ctx.depth),
    styleText(truncateToWidth(command, Math.max(1, commandBudget())), { code: true }, ctx.depth),
    ...metadata.map((item) => item.rendered),
  ];
  const lines = [MARGIN + INDENT + parts.join(dim(` ${GLYPHS.separator} `, ctx.depth))];
  for (const line of options.tail ?? []) {
    if (line.length === 0) continue;
    lines.push(
      MARGIN + INDENT + dim(truncateToWidth(sanitizeUntrusted(line), body(ctx) - 2), ctx.depth),
    );
  }
  return lines;
}

export function errorCell(message: string, ctx: RenderContext): string[] {
  const glyph = styleText(GLYPHS.error, { red: true }, ctx.depth);
  return wrapText(sanitizeUntrusted(message), body(ctx) - 2, "  ").map((line, i) =>
    i === 0 ? `${MARGIN + glyph} ${line}` : MARGIN + line,
  );
}

// A compaction boundary is a visible, honest marker that history was summarized.
export interface CompactionCellDetails {
  status?: "completed" | "failed" | "cancelled" | "noop";
  contextTokensBefore?: number;
  contextTokensAfter?: number;
  toolResultsCleared?: number;
  keptTokens?: number;
}

export function compactionCell(
  tokensFreed: number,
  ctx: RenderContext,
  details: CompactionCellDetails = {},
): string[] {
  const counts =
    details.contextTokensBefore !== undefined && details.contextTokensAfter !== undefined
      ? `${details.contextTokensBefore.toLocaleString()} → ${details.contextTokensAfter.toLocaleString()} tokens`
      : `${tokensFreed.toLocaleString()} tokens freed`;
  const extras = [
    `${tokensFreed.toLocaleString()} freed`,
    details.keptTokens !== undefined
      ? `${details.keptTokens.toLocaleString()} recent tokens kept`
      : "",
    details.toolResultsCleared ? `${details.toolResultsCleared} tool outputs cleared` : "",
  ].filter(Boolean);
  const headline = details.status === "noop" ? "Context already compact" : "Context compacted";
  const detail =
    details.status === "noop"
      ? ""
      : `${counts}${details.contextTokensBefore !== undefined ? ` ${GLYPHS.separator} ${extras.join(` ${GLYPHS.separator} `)}` : ""}`;
  // Compaction rewrites history, so the boundary wears the mutation colour.
  const glyph = styleText(GLYPHS.bullet, { toolMutate: true }, ctx.depth);
  const text = detail ? `${headline} ${GLYPHS.separator} ${detail}` : headline;
  return wrapText(text, body(ctx) - 2, "  ").map((line, index) => {
    if (index > 0) return MARGIN + dim(line, ctx.depth);
    // The headline stays undimmed so the boundary is legible at a glance.
    return `${MARGIN}${glyph} ${line.slice(0, headline.length)}${dim(line.slice(headline.length), ctx.depth)}`;
  });
}

export interface CompactionProgressState {
  stage: CompactionStage;
  progress?: CompactionProgress;
  // Since the summarizer request in flight was sent, or since summarizing began
  // when no request has reported yet.
  waitingMs: number;
}

// Nothing reports while the model reads its input, so that wait creeps, slowing
// as it goes; it never claims the next phase.
const readingCreep = (ms: number) => 1 - Math.exp(-ms / 6_000);

// An estimate, not a measurement: the share of source already summarized is
// exact, but the in-flight request's output is judged against an expected summary
// length, so a summary that ends early jumps forward at the end.
export function compactionTargetPercent(state: CompactionProgressState): number {
  if (state.stage === "clearing-tool-output") return 3;
  if (state.stage === "installing") return 96;
  const progress = state.progress;
  if (!progress || (progress.request === 1 && progress.outputChars === 0)) {
    return 5 + 15 * readingCreep(state.waitingMs);
  }
  const source = Math.max(1, progress.sourceChars);
  const share = progress.requestChars / source;
  const within =
    progress.outputChars === 0
      ? 0.1 * readingCreep(state.waitingMs)
      : 0.1 +
        0.9 * Math.min(0.97, progress.outputChars / Math.max(1, progress.expectedOutputChars));
  return Math.min(92, 20 + 72 * (progress.summarizedChars / source + share * within));
}

function compactionStageLabel(state: CompactionProgressState): string {
  if (state.stage === "clearing-tool-output") return "clearing tool output";
  if (state.stage === "installing") return "installing checkpoint";
  const progress = state.progress;
  if (!progress) return "summarizing earlier context";
  const part =
    progress.request > 1 || progress.requestChars < progress.sourceChars
      ? ` part ${progress.request}`
      : "";
  if (progress.outputChars > 0) return `summarizing${part}`;
  if (part) return `reading${part}`;
  const tokens = progress.sourceTokens;
  return `reading ${tokens >= 1_000 ? `${Math.round(tokens / 1_000)}k` : tokens} tokens`;
}

const COMPACTION_HEADLINE = "Compacting context";
const COMPACTION_BAR_CELLS = 20;
const COMPACTION_MIN_BAR_CELLS = 8;

// The live row that `• Context compacted` replaces in place. A narrow terminal
// shortens the bar before it drops the stage.
export function compactionProgressRow(
  state: CompactionProgressState,
  percent: number,
  tick: number,
  ctx: RenderContext,
): string {
  const shown = Math.max(0, Math.min(100, percent));
  const label = `${Math.floor(shown)}%`;
  const stage = ` ${GLYPHS.separator} ${compactionStageLabel(state)}`;
  const fixed = MARGIN.length + 2 + COMPACTION_HEADLINE.length + 2 + label.length;
  const room = ctx.width - fixed;
  const withStage = room - stringWidth(stage);
  const keepStage = withStage >= COMPACTION_MIN_BAR_CELLS;
  const cells = Math.max(0, Math.min(COMPACTION_BAR_CELLS, keepStage ? withStage : room));
  const exact = (shown / 100) * cells;
  const full = Math.floor(exact);
  const half = exact - full >= 0.5 && full < cells;
  const fill = "━".repeat(full) + (half ? "╸" : "");
  const track = (half || full >= cells ? "" : "╺") + "━".repeat(Math.max(0, cells - full - 1));
  const row = `${MARGIN}${styleText(GLYPHS.bullet, { toolMutate: true }, ctx.depth)} ${mutateShimmer(
    [
      { text: COMPACTION_HEADLINE, glow: true },
      { text: cells > 0 ? " " : "", style: {} },
      { text: fill, glow: true },
      { text: track, style: { dim: true } },
    ],
    tick,
    ctx.depth,
  )} ${label}`;
  return keepStage ? row + dim(stage, ctx.depth) : row;
}

export interface CheckpointCellOptions {
  action: "undo" | "redo";
  files: CheckpointDiffFile[];
  turnCount: number;
  messageCount: number;
  promptRestored?: boolean;
}

export function checkpointCell(options: CheckpointCellOptions, ctx: RenderContext): string[] {
  const fileCount = options.files.length;
  const messageLabel = `${options.messageCount} message${options.messageCount === 1 ? "" : "s"}`;
  const fileLabel = `${fileCount} file${fileCount === 1 ? "" : "s"}`;
  const action = styleText(options.action, { toolMutate: true, bold: true }, ctx.depth);
  const turnLabel = `${options.turnCount} prompt${options.turnCount === 1 ? "" : "s"}`;
  const status =
    options.action === "undo"
      ? `${turnLabel} ${GLYPHS.separator} ${messageLabel} reverted ${GLYPHS.separator} ${fileLabel} ${GLYPHS.separator} /redo to restore`
      : `${messageLabel} restored ${GLYPHS.separator} ${fileLabel}`;
  const lines = [MARGIN + INDENT + action + dim(` ${GLYPHS.separator} ${status}`, ctx.depth)];

  for (const file of options.files) {
    const path = styleText(
      truncateToWidth(sanitizeUntrusted(file.path), Math.max(1, body(ctx) - 18)),
      { path: true },
      ctx.depth,
    );
    const added =
      file.added > 0 ? styleText(`+${file.added}`, { green: true }, ctx.depth) : undefined;
    const removed =
      file.removed > 0 ? styleText(`−${file.removed}`, { red: true }, ctx.depth) : undefined;
    const counts = [added, removed].filter(Boolean).join(" ");
    lines.push(MARGIN + INDENT + path + (counts ? ` ${counts}` : ""));
  }
  if (options.promptRestored) {
    lines.push(MARGIN + INDENT + dim("prompt restored to editor", ctx.depth));
  }
  return lines;
}

export interface DiffLine {
  // "gap" marks unchanged lines skipped between two hunks.
  kind: "add" | "del" | "context" | "gap";
  // A removed line's number is the old file's; any other line's, the new file's.
  lineNumber?: number;
  // A context line's number in the old file.
  oldLineNumber?: number;
  text: string;
}

export interface DiffFile {
  path: string;
  added: number;
  removed: number;
  lines: DiffLine[];
}

export function diffLinesFromHunks(hunks: string[]): DiffLine[] {
  const lines: DiffLine[] = [];
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;

  for (const raw of hunks) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (header) {
      // An empty old side ("-5,0") sits after its line rather than on it.
      const firstOld = header[2] === "0" ? Number(header[1]) + 1 : Number(header[1]);
      if (lines.length > 0 && firstOld > oldLine) lines.push({ kind: "gap", text: "" });
      oldLine = Number(header[1]);
      newLine = Number(header[3]);
      inHunk = true;
      continue;
    }
    if (!inHunk || raw.startsWith("\\ No newline")) continue;
    if (raw.startsWith("+")) {
      lines.push({ kind: "add", lineNumber: newLine++, text: raw.slice(1) });
      continue;
    }
    if (raw.startsWith("-")) {
      lines.push({ kind: "del", lineNumber: oldLine++, text: raw.slice(1) });
      continue;
    }
    if (raw.startsWith(" ")) {
      lines.push({
        kind: "context",
        lineNumber: newLine++,
        oldLineNumber: oldLine++,
        text: raw.slice(1),
      });
    }
  }
  return lines;
}

export function diffCell(file: DiffFile, ctx: RenderContext): string[] {
  const header =
    styleText(sanitizeUntrusted(file.path), { path: true }, ctx.depth) +
    dim(` ${GLYPHS.separator} `, ctx.depth) +
    styleText(`+${file.added}`, { green: true }, ctx.depth) +
    " " +
    styleText(`−${file.removed}`, { red: true }, ctx.depth);
  const out = [MARGIN + INDENT + header];

  const gutterWidth = 5;
  for (const line of file.lines) {
    if (line.kind === "gap") {
      out.push(`${MARGIN}${INDENT}${dim(GLYPHS.hunkGap.padStart(gutterWidth), ctx.depth)}`);
      continue;
    }
    const number = line.lineNumber === undefined ? "" : String(line.lineNumber);
    const sign = line.kind === "add" ? "+" : line.kind === "del" ? "−" : " ";
    // Prefix is margin(2) + indent(2) + gutter(5) + space + sign(1) + space.
    const available = ctx.width - MARGIN.length - 2 - gutterWidth - 3;
    const text = sanitizeUntrusted(line.text).replace(/\t/g, "    ");
    const accentStyle: Style =
      line.kind === "add" ? { green: true } : line.kind === "del" ? { red: true } : {};

    for (const [i, chunk] of wrapText(text, available).entries()) {
      const numberCell = styleText(
        i === 0 ? number.padStart(gutterWidth) : " ".repeat(gutterWidth),
        { dim: true },
        ctx.depth,
      );
      const gutter = i === 0 ? sign : " ";
      const signStyled =
        line.kind === "context" ? gutter : styleText(gutter, accentStyle, ctx.depth);
      const content = line.kind === "context" ? chunk : styleText(chunk, accentStyle, ctx.depth);
      out.push(`${MARGIN}${INDENT}${numberCell} ${signStyled} ${content}`);
    }
  }
  return out;
}

export function separator(): string[] {
  return [""];
}

export type { Style };
