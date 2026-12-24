// Housekeeping calls (checking or stopping background work) read as quiet dim
// rows and fold with neighbouring checks, so polling never outweighs the work.

import { sanitizeUntrusted, truncateToWidth } from "@mu-agent/tui";
import { formatDuration, type RenderContext } from "./cells.ts";
import type { ToolRendererFn, ToolRenderInfo } from "./registry.ts";
import { type ColorDepth, GLYPHS, INDENT, MARGIN, styleText } from "./style.ts";

const sep = ` ${GLYPHS.separator} `;

function arg(info: ToolRenderInfo, key: string): unknown {
  return typeof info.args === "object" && info.args !== null
    ? (info.args as Record<string, unknown>)[key]
    : undefined;
}

function text(info: ToolRenderInfo): string {
  return (info.result?.content ?? [])
    .map((block) => (block.type === "text" ? block.text : ""))
    .join("\n");
}

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

// A command up to its first flag or operator, at most four words: `gh run watch 47415700277 …`.
// A leading `cd <dir> &&` is skipped; a command that would keep under two words stays whole.
export function shortCommand(command: string): string {
  const line = (command.split("\n")[0] ?? "").trim();
  const words = line.split(/\s+/);
  while (words[0] === "cd" && (words[2] === "&&" || words[2] === ";")) words.splice(0, 3);
  const kept: string[] = [];
  for (const word of words) {
    if (kept.length === 4 || word.startsWith("-") || /^[|;&<>]/.test(word)) break;
    kept.push(word);
  }
  if (kept.length < 2) return line;
  return kept.length < words.length || line !== command.trim() ? `${kept.join(" ")} …` : line;
}

// Each task named by its short command, or the whole first line where two short
// commands would read alike; a task the TUI does not know keeps its id.
function taskLabels(infos: readonly ToolRenderInfo[]): Map<string, string> {
  const commands = new Map<string, string>();
  for (const info of infos) {
    const id = arg(info, "taskId");
    if (typeof id === "string" && info.task) commands.set(id, info.task.command);
  }
  const short = new Map([...commands].map(([id, command]) => [id, shortCommand(command)]));
  const labels = new Map<string, string>();
  for (const [id, label] of short) {
    const clash = [...short].some(([other, value]) => other !== id && value === label);
    labels.set(id, clash ? (commands.get(id)?.split("\n")[0] ?? label).trim() : label);
  }
  return labels;
}

function waited(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  return seconds < 60 ? `${seconds}s` : formatDuration(seconds * 1000);
}

interface Check {
  target: string;
  state: string;
  failed?: boolean;
}

type Describe = (info: ToolRenderInfo, labels?: Map<string, string>) => Check;

function targetOf(info: ToolRenderInfo, labels: Map<string, string> | undefined): string {
  const id = arg(info, "taskId");
  if (typeof id !== "string") return "task";
  return (labels ?? taskLabels([info])).get(id) ?? id;
}

const failure = (info: ToolRenderInfo, target: string): Check => ({
  target,
  state: text(info).split("\n")[0] ?? "failed",
  failed: true,
});

const describers: Record<string, Describe> = {
  task_output: (info, labels) => {
    const target = targetOf(info, labels);
    if (!info.result) {
      const ms = waitMs(info);
      if (ms === undefined) return { target: `checking ${target}`, state: "" };
      const so = (info.elapsedMs ?? 0) >= 1000 ? `${sep}${waited(info.elapsedMs ?? 0)}` : "";
      return { target: `waiting on ${target}`, state: `up to ${formatWait(ms)}${so}` };
    }
    if (info.result.isError) return failure(info, target);
    const details = info.result.details as
      | { status?: string; exitCode?: number | null; waitedMs?: number; waitCancelled?: boolean }
      | undefined;
    if (details?.status === "exited") return { target, state: `exited ${details.exitCode ?? "?"}` };
    if (details?.status === "killed") return { target, state: "killed" };
    if (details?.waitCancelled) return { target, state: `still running${sep}wait cancelled` };
    if (details?.waitedMs !== undefined)
      return { target, state: `still running after ${formatWait(details.waitedMs)}` };
    return { target, state: "running" };
  },
  task_list: (info) => {
    if (!info.result) return { target: "listing tasks", state: "" };
    if (info.result.isError) return failure(info, "tasks");
    const rows = text(info).startsWith("No background tasks") ? [] : text(info).split("\n");
    const running = rows.filter((row) => row.includes(`${GLYPHS.separator} running`)).length;
    return {
      target: "tasks",
      state: rows.length === 0 ? "none" : `${plural(rows.length, "task")}, ${running} running`,
    };
  },
  task_kill: (info, labels) => {
    const target = targetOf(info, labels);
    if (!info.result) return { target: `stopping ${target}`, state: "" };
    if (info.result.isError) return failure(info, target);
    return { target, state: text(info).startsWith("Killed") ? "stopped" : "already stopped" };
  },
  subagent_status: (info) => {
    const id = arg(info, "subagentId");
    const target = typeof id === "string" ? id : "subagents";
    if (!info.result) {
      const wait = arg(info, "waitSeconds");
      return !info.argsStreaming && typeof wait === "number" && wait > 0
        ? { target: `waiting on ${target}`, state: `up to ${formatWait(wait * 1000)}` }
        : { target: `checking ${target}`, state: "" };
    }
    if (info.result.isError) return failure(info, target);
    const status = (info.result.details as { status?: string } | undefined)?.status;
    if (status) return { target, state: status };
    const rows = text(info).startsWith("No background subagents") ? [] : text(info).split("\n");
    return { target, state: rows.length === 0 ? "none" : plural(rows.length, "subagent") };
  },
};

// How long a running task_output call waits, or undefined when it only reads: the
// wait is unknown until the arguments are complete, and the default is not a guess to show.
function waitMs(info: ToolRenderInfo): number | undefined {
  if (info.argsStreaming) return undefined;
  const wait = arg(info, "timeoutMs");
  const ms = typeof wait === "number" ? wait : 10_000;
  return ms > 0 ? ms : undefined;
}

function formatWait(ms: number): string {
  return ms % 1000 === 0 ? `${ms / 1000}s` : `${ms}ms`;
}

function checkRow(check: Check, done: boolean, depth: ColorDepth, width: number): string {
  const head = done ? `checked ${check.target}` : check.target;
  const line = truncateToWidth(
    sanitizeUntrusted(check.state ? `${head}${sep}${check.state}` : head),
    width,
  );
  return styleText(line, check.failed ? { red: true } : { dim: true }, depth);
}

function makeCheckRenderer(describe: Describe): ToolRendererFn {
  const render: ToolRendererFn = (info, ctx: RenderContext) => [
    MARGIN +
      INDENT +
      checkRow(describe(info), info.result !== undefined, ctx.depth, Math.max(1, ctx.width - 4)),
  ];
  render.activityKind = "step";
  render.groupsAcrossThinking = true;
  // Each target once, in first-check order, with how often and its latest state.
  render.summarizeActivity = (infos, depth, width) => {
    const latest = new Map<string, { check: Check; count: number }>();
    const labels = taskLabels(infos);
    for (const info of infos) {
      const check = (describers[info.toolName] ?? describe)(info, labels);
      const seen = latest.get(check.target);
      latest.set(check.target, { check, count: (seen?.count ?? 0) + 1 });
    }
    const parts = [...latest.values()].map(
      ({ check, count }) =>
        `${check.target}${count > 1 ? ` ×${count}` : ""}${check.state ? `${sep}${check.state}` : ""}`,
    );
    const failed = [...latest.values()].some(({ check }) => check.failed);
    const summary = truncateToWidth(
      sanitizeUntrusted(`checked ${parts.join(", ")}`),
      Math.max(1, width ?? 80),
    );
    return styleText(summary, failed ? { red: true } : { dim: true }, depth);
  };
  return render;
}

// Waits running at once share a header; each shell gets a row with how long it has run.
// A lone wait stays one row. Their output is in review and the shells panel.
function renderWaits(infos: readonly ToolRenderInfo[], ctx: RenderContext): string[] {
  const single = infos[0];
  if (infos.length === 1 && single) return taskOutput(single, ctx);
  const { depth } = ctx;
  const width = Math.max(1, ctx.width - 4);
  const labels = taskLabels(infos);
  const waits = infos.map(waitMs).filter((ms): ms is number => ms !== undefined);
  const longest = Math.max(0, ...infos.map((info) => info.elapsedMs ?? 0));
  const head =
    waits.length > 0
      ? `waiting on ${plural(infos.length, "shell")}${sep}up to ${formatWait(Math.max(...waits))}${
          longest >= 1000 ? `${sep}${waited(longest)}` : ""
        }`
      : `checking ${plural(infos.length, "shell")}`;
  const rows = [MARGIN + INDENT + styleText(truncateToWidth(head, width), { dim: true }, depth)];
  const now = Date.now();
  const seen = new Set<string>();
  for (const info of infos) {
    const id = arg(info, "taskId");
    const key = typeof id === "string" ? id : "task";
    if (seen.has(key)) continue;
    seen.add(key);
    const label = sanitizeUntrusted(targetOf(info, labels));
    const started = info.task?.startedAt;
    const state =
      waitMs(info) === undefined
        ? "checking"
        : started !== undefined
          ? `running ${formatDuration(now - started)}`
          : "";
    const lead = info.task ? `${styleText("$", { toolExec: true }, depth)} ` : "";
    const text = truncateToWidth(
      `${label}${state ? `${sep}${state}` : ""}`,
      Math.max(1, width - INDENT.length - (lead ? 2 : 0)),
    );
    rows.push(MARGIN + INDENT + INDENT + lead + styleText(text, { dim: true }, depth));
  }
  return rows;
}

const taskOutput = makeCheckRenderer(describers.task_output as Describe);
taskOutput.renderRunning = renderWaits;
// Finding the shell already ended repeats the exit row the transcript shows. A
// replayed session has no exit rows, so there the check is the only record.
taskOutput.omitted = (info) => {
  const status = (info.result?.details as { status?: string } | undefined)?.status;
  return (
    info.task?.exitShown === true &&
    !info.result?.isError &&
    (status === "exited" || status === "killed")
  );
};

export const taskCheckRenderers: Record<string, ToolRendererFn> = {
  task_output: taskOutput,
  ...Object.fromEntries(
    ["task_list", "task_kill"].map((name) => [
      name,
      makeCheckRenderer(describers[name] as Describe),
    ]),
  ),
};

export const subagentCheckRenderers: Record<string, ToolRendererFn> = {
  subagent_status: makeCheckRenderer(describers.subagent_status as Describe),
};
