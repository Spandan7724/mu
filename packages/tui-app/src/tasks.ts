import type { AgentMessage } from "@mu-agent/core";
import { sanitizeUntrusted, stringWidth, truncateToWidth, wrapText } from "@mu-agent/tui";
import { formatDuration, type RenderContext } from "./cells.ts";
import { composerBox } from "./components.ts";
import type { RendererRegistry, SubagentProgressState } from "./registry.ts";
import { GLYPHS, MARGIN, stripAnsi, styleText } from "./style.ts";

export type TasksTab = "subagents" | "shells" | "history";

export interface RunningSubagent {
  // The subagent id once it runs in the background, otherwise its tool call's id.
  id: string;
  description: string;
  prompt: string | undefined;
  startedAt: number;
  background: boolean;
  progress: SubagentProgressState | undefined;
}

export interface RunningShell {
  id: string;
  command: string;
  startedAt: number;
  lines: string[];
}

const PANEL_ROWS = 6;
const sep = ` ${GLYPHS.separator} `;

export function subagentActions(messages: readonly AgentMessage[]): number {
  return messages.reduce(
    (count, message) =>
      message.role === "assistant"
        ? count + message.content.filter((block) => block.type === "toolCall").length
        : count,
    0,
  );
}

// What the subagent is doing now, in the words its own tool row would use.
function currentStep(
  progress: SubagentProgressState | undefined,
  registry: RendererRegistry,
  ctx: RenderContext,
): string {
  const messages = progress?.messages ?? [];
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message?.role !== "assistant") continue;
    const call = [...message.content].reverse().find((block) => block.type === "toolCall");
    if (!call || call.type !== "toolCall") break;
    const result = messages
      .slice(index + 1)
      .find((later) => later.role === "toolResult" && later.toolCallId === call.id);
    const row = registry.render(
      {
        toolName: call.name,
        args: call.arguments,
        ...(result?.role === "toolResult" ? { result } : { running: true }),
      },
      { ...ctx, width: 200 },
    )[0];
    const text = stripAnsi(row ?? "").trim();
    if (text) return text;
    break;
  }
  return progress?.answer.trim() ? "writing" : "starting";
}

function newestLine(lines: readonly string[]): string {
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = sanitizeUntrusted(lines[index] ?? "").trim();
    if (line) return line;
  }
  return "";
}

interface PanelEntry {
  id: string;
  mark: string;
  label: string;
  meta: string;
}

export function panelEntries(
  tab: TasksTab,
  subagents: readonly RunningSubagent[],
  shells: readonly RunningShell[],
  spinnerFrame: number,
  registry: RendererRegistry,
  ctx: RenderContext,
): PanelEntry[] {
  const spinner = styleText(
    GLYPHS.subagentSpinner[spinnerFrame % GLYPHS.subagentSpinner.length] ?? "⠋",
    { accent: true },
    ctx.depth,
  );
  const now = Date.now();
  if (tab !== "shells") {
    return subagents.map((item) => {
      const actions = subagentActions(item.progress?.messages ?? []);
      return {
        id: item.id,
        mark: tab === "history" ? "✓" : spinner,
        label: styleText(sanitizeUntrusted(item.description), { task: true }, ctx.depth),
        meta:
          tab === "history"
            ? `done${sep}${actions} action${actions === 1 ? "" : "s"}`
            : [
                ...(item.background ? ["background"] : []),
                currentStep(item.progress, registry, ctx),
                `${actions} action${actions === 1 ? "" : "s"}`,
                formatDuration(now - item.startedAt),
              ].join(sep),
      };
    });
  }
  return shells.map((item) => ({
    id: item.id,
    mark: spinner,
    label: `${styleText("$", { toolExec: true, bold: true }, ctx.depth)} ${styleText(
      sanitizeUntrusted(item.command.split("\n")[0] ?? ""),
      { code: true },
      ctx.depth,
    )}`,
    meta: [newestLine(item.lines), formatDuration(now - item.startedAt)].filter(Boolean).join(sep),
  }));
}

// The panel in the composer's place: tabs in the top rule, one row per running item,
// then its keys. Only tabs with something running exist.
export function panelBox(
  tabs: readonly TasksTab[],
  active: TasksTab,
  entries: readonly PanelEntry[],
  selected: number,
  armed: string | undefined,
  canStop: boolean,
  width: number,
  ctx: RenderContext,
): string[] {
  const { depth } = ctx;
  const dim = (text: string) => styleText(text, { dim: true }, depth);
  const title = tabs
    .map((tab) => (tab === active ? styleText(tab, { accent: true, bold: true }, depth) : dim(tab)))
    .join("  ");
  const inner = width - MARGIN.length * 2;
  const labelColumn = Math.min(
    Math.floor(inner * 0.45),
    Math.max(12, ...entries.map((entry) => stringWidth(stripAnsi(entry.label)))),
  );
  const first = Math.max(
    0,
    Math.min(selected - Math.floor(PANEL_ROWS / 2), entries.length - PANEL_ROWS),
  );
  const shown = entries.slice(first, first + PANEL_ROWS);
  const rows = shown.map((entry, offset) => {
    const isSelected = first + offset === selected;
    const marker = isSelected
      ? styleText(GLYPHS.pointer, { accent: true, bold: true }, depth)
      : " ";
    const label = truncateToWidth(entry.label, labelColumn);
    const pad = " ".repeat(Math.max(0, labelColumn - stringWidth(stripAnsi(label))));
    const lead = `${marker} ${entry.mark} ${isSelected ? styleText(stripAnsi(label), { bold: true }, depth) : label}${pad}  `;
    const room = inner - stringWidth(stripAnsi(lead));
    return MARGIN + lead + dim(truncateToWidth(entry.meta, Math.max(1, room)));
  });
  const above = first;
  const below = entries.length - first - shown.length;
  if (above > 0 || below > 0) {
    const parts = [
      ...(above > 0 ? [`${above} above`] : []),
      ...(below > 0 ? [`${below} more`] : []),
    ];
    rows.push(MARGIN + dim(`  … ${parts.join(sep)}`));
  }
  const current = entries[selected];
  const keys = [
    ...(current ? ["enter open"] : []),
    ...(current && canStop ? [armed === current.id ? "x again to stop" : "x stop"] : []),
    ...(tabs.length > 1 ? ["←/→ tabs"] : []),
    "esc close",
  ];
  return composerBox([...rows, "", MARGIN + dim(keys.join(sep))], width, depth, title);
}

// The brief a subagent was given, at the top of its window.
export function briefRows(prompt: string, ctx: RenderContext): string[] {
  const dim = (text: string) => styleText(text, { dim: true }, ctx.depth);
  return [
    MARGIN + dim("brief from mu"),
    ...wrapText(sanitizeUntrusted(prompt), Math.max(10, ctx.width - MARGIN.length * 2 - 2)).map(
      (line) => `${MARGIN}  ${dim(line)}`,
    ),
  ];
}

export function shellWindowTitle(
  command: string,
  state: string,
  width: number,
  ctx: RenderContext,
): string {
  const title = `${styleText("$", { toolExec: true, bold: true }, ctx.depth)} ${styleText(
    sanitizeUntrusted(command.split("\n")[0] ?? ""),
    { code: true },
    ctx.depth,
  )}${styleText(`${sep}${state}`, { dim: true }, ctx.depth)}`;
  return composerBox([], width, ctx.depth, title)[0] as string;
}

export function shellLogRows(lines: readonly string[], width: number): string[] {
  return lines.map(
    (line) =>
      MARGIN +
      truncateToWidth(sanitizeUntrusted(line).replace(/\t/g, "    "), width - MARGIN.length * 2),
  );
}
