// mu's conversation model: transcript items, tool calls in flight, background work and
// per-conversation state. Views (inline, fullscreen) read it; it holds no rows.

import type {
  AgentEvent,
  AssistantMessage,
  CompactionProgress,
  PermissionModeTone,
  ToolResultMessage,
} from "@mu-agent/core";
import type { FooterData, QueuedInputKind } from "./components.ts";
import type { ActivityKind, SubagentProgressState, ToolRenderInfo } from "./registry.ts";
import type { StepWork } from "./step-work.ts";

export interface LiveTask {
  taskId: string;
  command: string;
  startedAt: number;
  tail: string[];
  partial: string;
  retainedChars: number;
  omittedLines: number;
  omittedChars: number;
  exit?: Extract<AgentEvent, { type: "task_exited" }>;
}

export interface PendingInput {
  kind: QueuedInputKind;
  text: string;
}

// A bash result describing a task it just spawned, rather than a command it ran
// to completion. `exitCode` is what separates the two.
export function backgroundTaskDetails(details: unknown): { taskId: string } | undefined {
  if (typeof details !== "object" || details === null) return undefined;
  const record = details as { background?: unknown; taskId?: unknown; exitCode?: unknown };
  if (record.background !== true || typeof record.taskId !== "string") return undefined;
  return record.exitCode === undefined ? { taskId: record.taskId } : undefined;
}

export function firstStringArg(args: unknown, keys: string[]): string | undefined {
  if (typeof args !== "object" || args === null) return undefined;
  for (const key of keys) {
    const value = (args as Record<string, unknown>)[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return undefined;
}

export function backgroundSubagentDetails(details: unknown): { subagentId: string } | undefined {
  if (typeof details !== "object" || details === null) return undefined;
  const record = details as { type?: unknown; subagentId?: unknown };
  return record.type === "subagent-background" && typeof record.subagentId === "string"
    ? { subagentId: record.subagentId }
    : undefined;
}

export interface LiveSubagent {
  description: string;
  resumed?: { prompt: string | undefined };
  startedAt: number;
  progress?: SubagentProgressState;
  ended?: Extract<AgentEvent, { type: "subagent_ended" }>;
}

// Guardrails against a runaway process, independent of core's much tighter
// model-facing token budget. Both dimensions matter: a line count alone still
// permits a small number of enormous lines to exhaust the TUI.
export const TASK_RETAINED_LINES = 50_000;
export const TASK_RETAINED_CHARS = 5_000_000;
export const TASK_RETAINED_LINE_CHARS = 10_000;
export const TASK_PARTIAL_CHARS = 2_000;
export const LIVE_TOOL_OUTPUT_LINES = 50;
export const LIVE_TOOL_TAIL_LINES = 4;

export function appendTaskOutput(task: LiveTask, chunk: string): void {
  const parts = `${task.partial}${chunk}`.split(/\r\n|\n|\r/);
  task.partial = parts.pop() ?? "";
  if (task.partial.length > TASK_PARTIAL_CHARS) {
    task.omittedChars += task.partial.length - TASK_PARTIAL_CHARS;
    task.partial = `…${task.partial.slice(-(TASK_PARTIAL_CHARS - 1))}`;
  }
  for (const part of parts) {
    if (part.length <= TASK_RETAINED_LINE_CHARS) {
      task.tail.push(part);
      task.retainedChars += part.length;
      continue;
    }
    task.omittedChars += part.length - TASK_RETAINED_LINE_CHARS;
    const retained = `…${part.slice(-(TASK_RETAINED_LINE_CHARS - 1))}`;
    task.tail.push(retained);
    task.retainedChars += retained.length;
  }
  let dropped = Math.max(0, task.tail.length - TASK_RETAINED_LINES);
  let retainedChars = task.retainedChars;
  for (let index = 0; index < dropped; index++) {
    retainedChars -= task.tail[index]?.length ?? 0;
  }
  while (dropped < task.tail.length && retainedChars + task.partial.length > TASK_RETAINED_CHARS) {
    retainedChars -= task.tail[dropped]?.length ?? 0;
    dropped++;
  }
  if (dropped > 0) {
    task.tail.splice(0, dropped);
    task.retainedChars = retainedChars;
    task.omittedLines += dropped;
  }
}

export class LiveToolOutput {
  private lines: string[] = [];
  private partial = "";
  private omitted = 0;
  private afterCarriageReturn = false;

  append(chunk: string): void {
    for (const char of chunk) {
      if (char === "\n" && this.afterCarriageReturn) {
        this.afterCarriageReturn = false;
        continue;
      }
      if (char === "\n" || char === "\r") {
        this.finishLine();
        this.afterCarriageReturn = char === "\r";
        continue;
      }
      this.afterCarriageReturn = false;
      this.partial += char;
      if (this.partial.length > TASK_PARTIAL_CHARS) {
        this.partial = `…${this.partial.slice(-(TASK_PARTIAL_CHARS - 1))}`;
      }
    }
  }

  display(maxLines: number): string[] {
    const retained = [...this.lines, ...(this.partial.length > 0 ? [this.partial] : [])];
    const total = this.omitted + retained.length;
    if (total <= maxLines) return retained;
    const visibleCount = Math.max(1, maxLines - 1);
    const visible = retained.slice(-visibleCount);
    const hidden = total - visible.length;
    return [`… ${hidden} earlier lines · ctrl+o to expand`, ...visible];
  }

  // The newest non-blank lines, the first row giving way to a count of the lines above
  // once there are more; nothing until output exists.
  tail(rows: number): string[] | undefined {
    const retained = [...this.lines, this.partial];
    if (this.omitted === 0 && this.lines.length === 0 && this.partial === "") return undefined;
    const found: number[] = [];
    for (let index = retained.length - 1; index >= 0 && found.length <= rows; index--) {
      if ((retained[index] ?? "").trim().length > 0) found.push(index);
    }
    if (found.length <= rows && this.omitted === 0) {
      return found.reverse().map((index) => retained[index] ?? "");
    }
    const shown = found.slice(0, rows - 1).reverse();
    const hidden = this.omitted + (shown[0] ?? retained.length);
    return [
      `… ${hidden} earlier lines · ctrl+o to expand`,
      ...shown.map((index) => retained[index] ?? ""),
    ];
  }

  private finishLine(): void {
    this.lines.push(this.partial);
    this.partial = "";
    if (this.lines.length > LIVE_TOOL_OUTPUT_LINES) {
      const removed = this.lines.length - LIVE_TOOL_OUTPUT_LINES;
      this.lines.splice(0, removed);
      this.omitted += removed;
    }
  }
}

export type PendingTool = Omit<ToolRenderInfo, "expanded"> & {
  id: string;
  expanded: boolean;
  output: LiveToolOutput;
  startedAt?: number;
  // A backgrounded command's tool call returns the moment the process spawns,
  // but the row it owns stays live until the task itself exits, so its output
  // lands under the command that produced it instead of floating on its own.
  taskId?: string;
  // The same for a subagent started with run_in_background.
  subagentId?: string;
  // The agent can move this running call to the background.
  backgroundable?: boolean;
  // The call's result, held while a call before it in the same batch still runs.
  settled?: ToolResultMessage;
};
export interface ActivityTool {
  id: string;
  info: ToolRenderInfo;
  expanded: boolean;
  // A thinking-only turn that came between this call and the previous one in
  // its group, kept here so it does not split the group.
  thinking?: AssistantMessage;
  rendered?: { width: number; expanded: boolean; lines: string[] };
}

// The row a finished turn folds into, above its answer. The items it stands for keep
// their places in the transcript and point back to it.
export interface TurnItem {
  kind: "turn";
  id: string;
  // Unknown for a turn of a resumed session.
  durationMs?: number;
  work: readonly StepWork[];
  expanded: boolean;
}

export type TranscriptItem =
  // `tool` spaces the lines like a one-row tool, so consecutive ones sit together.
  // `owner` is the background call a `started` row stands for: in review, while it
  // runs, the row is that call's selectable row.
  // `lines` were drawn at the inline width; `render` draws them again at another width,
  // for a view that lays rows out itself. Absent for rows only the caller can draw.
  (
    | {
        kind: "lines";
        lines: string[];
        render?: (width: number) => string[];
        tool?: boolean;
        owner?: string;
        // What a startup notice says. It does not begin the conversation, so the fullscreen
        // welcome screen stays and shows it there.
        notices?: readonly string[];
      }
    | {
        kind: "user";
        text: string;
        pending?: boolean;
        steered?: boolean;
        note?: string;
        // Attached images, which a view that draws images shows under the words.
        images?: { data: string; mimeType: string }[];
      }
    | {
        kind: "assistant";
        message: AssistantMessage;
        // Content indexes of the thinking blocks opened in review.
        openThinking?: Set<number> | undefined;
        // Thinking blocks with more to show than their row, at this width.
        expandable?: { width: number; indexes: Set<number> } | undefined;
        rendered?: { width: number; lines: string[] } | undefined;
        // Review lays out the thinking the main view leaves out.
        reviewRendered?: { width: number; lines: string[] } | undefined;
      }
    | {
        kind: "tool";
        id: string;
        info: ToolRenderInfo;
        expanded: boolean;
        rendered?: { width: number; expanded: boolean; superseded: boolean; lines: string[] };
      }
    | {
        kind: "activity";
        id: string;
        activityKind: ActivityKind;
        group?: string;
        tools: ActivityTool[];
        expanded: boolean;
      }
    | TurnItem
  ) & {
    // The folded turn this item is work of; it shows only while that is open.
    turn?: TurnItem;
  };

// A run that ended with an answer and is not folded yet.
export interface FinishedRun {
  // The item before its first one; undefined when it began the transcript.
  after: TranscriptItem | undefined;
  end: TranscriptItem | undefined;
  durationMs: number;
}

export const SUBAGENT_TOOL_NAMES = new Set(["task", "search", "recall", "counsel"]);

export function isSubagentTool(item: TranscriptItem | undefined): boolean {
  return item?.kind === "tool" && SUBAGENT_TOOL_NAMES.has(item.info.toolName);
}

export function hasAssistantText(message: AssistantMessage): boolean {
  return message.content.some((block) => block.type === "text" && block.text.trim().length > 0);
}

// A message that ends a turn: words, and no calls to go on with.
export function isAnswer(message: AssistantMessage): boolean {
  return (
    hasAssistantText(message) &&
    message.stopReason !== "error" &&
    message.stopReason !== "aborted" &&
    !message.content.some((block) => block.type === "toolCall")
  );
}

export function hasAssistantDisplay(message: AssistantMessage): boolean {
  return message.content.some(
    (block) =>
      (block.type === "thinking" && block.thinking.trim().length > 0) ||
      (block.type === "text" && block.text.trim().length > 0),
  );
}

// A conversation's state, independent of how it is drawn: what both the inline and
// the fullscreen view read.
export interface ConversationState {
  running: boolean;
  // The newest completed tool of the current run, and what the agent is waiting
  // for from the user if that tool handed the turn over.
  lastTool: ToolRenderInfo | undefined;
  awaitingUser: string | undefined;
  runStartedAt: number;
  compacting: boolean;
  compactionStage: "clearing-tool-output" | "summarizing" | "installing" | undefined;
  compactionProgress: CompactionProgress | undefined;
  compactionWaitingSince: number;
  // When the model call in flight last produced anything (or began), so a
  // stalled stream can say how long it has been silent.
  modelQuietSince: number | undefined;
  // Background results the agent holds for the user's next message after a stop.
  heldNotices: number;
  pendingTools: Map<string, PendingTool>;
  pendingInputs: PendingInput[];
  transcript: TranscriptItem[];
  // The newest item when the run in progress began, and the runs waiting to be folded.
  runAfter: TranscriptItem | undefined;
  finishedRuns: FinishedRun[];
  transcriptVersion: number;
  streaming: string | undefined;
  // Thinking of the message still streaming, shown as it will be once committed.
  streamingThinking: { index: number; text: string }[];
  // Content indexes of that thinking opened in review; they stay open on commit.
  openLiveThinking: Set<number>;
  // Fullscreen shows streaming thinking whole unless its index is collapsed here.
  closedLiveThinking: Set<number>;
  lastError: string | undefined;
  footerData: FooterData;
  thinkingLevel: string;
  thinkingLevels: string[];
  permissionMode: { label: string; tone?: PermissionModeTone | undefined } | undefined;
}

export function conversationState(
  footerData: FooterData,
  thinkingLevels: readonly string[],
): ConversationState {
  return {
    running: false,
    lastTool: undefined,
    awaitingUser: undefined,
    runStartedAt: 0,
    compacting: false,
    compactionStage: undefined,
    compactionProgress: undefined,
    compactionWaitingSince: 0,
    modelQuietSince: undefined,
    heldNotices: 0,
    pendingTools: new Map(),
    pendingInputs: [],
    transcript: [],
    runAfter: undefined,
    finishedRuns: [],
    transcriptVersion: 0,
    streaming: undefined,
    streamingThinking: [],
    openLiveThinking: new Set(),
    closedLiveThinking: new Set(),
    lastError: undefined,
    footerData,
    thinkingLevel: thinkingLevels[0] ?? "off",
    thinkingLevels: [...thinkingLevels],
    permissionMode: undefined,
  };
}
