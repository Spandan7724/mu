// Components return styled lines at a width — not React, no virtual DOM.

import { isAbsolute, relative, resolve, sep } from "node:path";
import type { PermissionModeTone } from "@mu-agent/core";
import {
  Editor as BaseEditor,
  BLOCK_CURSOR_OFF,
  BLOCK_CURSOR_ON,
  graphemes,
  renderMarkdown,
  sanitizeUntrusted,
  stringWidth,
  truncateToWidth,
} from "@mu-agent/tui";
import { type DiffFile, diffCell } from "./cells.ts";
import { type ColorDepth, GLYPHS, MARGIN, type Style, styleText } from "./style.ts";

export {
  BLOCK_CURSOR_ON,
  type LineHighlighter,
  type SelectItem,
  SelectList,
  Spinner,
} from "@mu-agent/tui";

const accent = (t: string, d: ColorDepth) => styleText(t, { accent: true }, d);
const dim = (t: string, d: ColorDepth) => styleText(t, { dim: true }, d);

const COMMAND_TOKEN = /^\/[A-Za-z][\w:-]*/;
const MENTION_TOKEN = /(?:^|\s)(@\S+)/g;

// One style per character, so a mention inside a shell line paints over the
// shell run without either token needing to know about the other.
function inputStyles(line: string, isFirst: boolean): (Style | undefined)[] {
  const styles: (Style | undefined)[] = new Array(line.length).fill(undefined);
  const paint = (start: number, end: number, style: Style) => {
    for (let i = start; i < Math.min(end, line.length); i++) styles[i] = style;
  };
  if (isFirst) {
    const command = COMMAND_TOKEN.exec(line);
    if (command) paint(0, command[0].length, { accent: true });
    else if (line.startsWith("!")) {
      paint(1, line.length, { code: true });
      paint(0, 1, { toolExec: true });
    }
  }
  for (const match of line.matchAll(MENTION_TOKEN)) {
    const token = match[1] as string;
    const start = (match.index ?? 0) + match[0].length - token.length;
    paint(start, start + token.length, { path: true });
  }
  return styles;
}

// The composer: slash commands, `!` shell lines and `@` mentions are highlighted.
export class Editor extends BaseEditor {
  constructor() {
    super({ highlight: inputStyles });
  }
}

export type QueuedInputKind = "steer" | "follow-up";

export interface FooterData {
  cwd: string;
  model: string;
  contextPercent?: number;
  hideContext?: boolean;
  // Tokens in the context at the last request; 0 until one is measured.
  contextTokens?: number;
  contextWindow?: number;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  // Running subagents and background shells; ↓ opens the panel that lists them.
  running?: { subagents: number; shells: number };
  status?: string;
  // Present only while rendering an ephemeral side conversation: its notes and keys,
  // shown after the location and dropped from the end when the row is too narrow.
  side?: string[];
  hint?: string;
  permissionMode?: { label: string; tone?: PermissionModeTone | undefined };
}

export const PERMISSION_TONE_STYLES: Record<PermissionModeTone, Style> = {
  restrictive: { link: true },
  permissive: { permissive: true },
  unrestricted: { red: true },
};

export function formatTokens(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return "0";
  if (count < 1_000) return Math.round(count).toString();
  if (count < 10_000) return `${(count / 1_000).toFixed(1)}k`;
  if (count < 1_000_000) return `${Math.round(count / 1_000)}k`;
  if (count < 10_000_000) return `${(count / 1_000_000).toFixed(1)}m`;
  return `${Math.round(count / 1_000_000)}m`;
}

export function formatCwdForFooter(cwd: string, home?: string): string {
  if (!home) return cwd;
  const resolvedCwd = resolve(cwd);
  const resolvedHome = resolve(home);
  const relativeToHome = relative(resolvedHome, resolvedCwd);
  const isInsideHome =
    relativeToHome === "" ||
    (relativeToHome !== ".." &&
      !relativeToHome.startsWith(`..${sep}`) &&
      !isAbsolute(relativeToHome));
  if (!isInsideHome) return cwd;
  return relativeToHome === "" ? "~" : `~${sep}${relativeToHome}`;
}

function styleFooterPart(text: string, style: Style, depth: ColorDepth): string {
  return text
    .split(/([↑↓])/)
    .map((part) =>
      part === "↑" || part === "↓"
        ? accent(part, depth)
        : part.length > 0
          ? styleText(part, style, depth)
          : "",
    )
    .join("");
}

function styleFooterText(text: string, depth: ColorDepth): string {
  return styleFooterPart(text, { dim: true }, depth);
}

// The context window is a budget, and the footer is the only place it is ever
// shown. Below half there is nothing to warn about, so it reads as ordinary mu
// chrome and only escalates once the budget is actually going.
function contextPressure(percent: number): Style {
  if (percent >= 0.8) return { red: true };
  if (percent >= 0.5) return { toolMutate: true };
  return { accent: true };
}

// A dim cwd and live status row followed by model, context window, cumulative I/O and cost.
// A stats row too wide for the terminal sheds token counts, then cost, then hint segments
// from the end, so the model, context and permission mode keep their colours.
export function footer(data: FooterData, width: number, depth: ColorDepth): string[] {
  const maxWidth = Math.max(0, width - MARGIN.length);
  const safeCwd = sanitizeUntrusted(data.cwd);
  const safeStatus = sanitizeUntrusted(data.status ?? "");
  const status = safeStatus ? truncateToWidth(`(${safeStatus})`, maxWidth) : "";
  const statusWidth = stringWidth(status);
  const cwd = truncateToWidth(
    safeCwd,
    Math.max(0, maxWidth - statusWidth - (statusWidth > 0 ? 1 : 0)),
  );
  const separator = ` ${GLYPHS.separator} `;
  let location = cwd + (statusWidth > 0 ? `${cwd ? " " : ""}${status}` : "");
  const sideParts = (data.side ?? []).map(sanitizeUntrusted);
  while (
    sideParts.length > 0 &&
    stringWidth(location + separator + sideParts.join(separator)) > maxWidth
  ) {
    sideParts.pop();
  }
  if (sideParts.length > 0) location += separator + sideParts.join(separator);

  const fits = (parts: { text: string }[]) =>
    stringWidth(parts.map((part) => part.text).join(separator)) <= maxWidth;
  let parts = statsParts(data, true, true, data.hint);
  if (!fits(parts)) parts = statsParts(data, false, true, data.hint);
  if (!fits(parts)) parts = statsParts(data, false, false, data.hint);
  const hintParts = data.hint?.split(separator) ?? [];
  while (!fits(parts) && hintParts.length > 0) {
    hintParts.pop();
    parts = statsParts(data, false, false, hintParts.join(separator) || undefined);
  }
  // Per-part styling cannot survive truncation of the joined string, so a row
  // too narrow to hold even the essentials falls back to the uniformly quiet rendering.
  const stats = fits(parts)
    ? parts.map((part) => styleFooterPart(part.text, part.style, depth)).join(dim(separator, depth))
    : styleFooterText(
        truncateToWidth(parts.map((part) => part.text).join(separator), maxWidth),
        depth,
      );
  return [MARGIN + dim(location, depth), MARGIN + stats];
}

function statsParts(
  data: FooterData,
  tokens: boolean,
  cost: boolean,
  hint?: string,
): { text: string; style: Style }[] {
  const quiet: Style = { dim: true };
  const tokenParts: string[] = [];
  if ((data.inputTokens ?? 0) > 0) tokenParts.push(`↑${formatTokens(data.inputTokens ?? 0)}`);
  if ((data.outputTokens ?? 0) > 0) tokenParts.push(`↓${formatTokens(data.outputTokens ?? 0)}`);
  const percent = Math.max(0, data.contextPercent ?? 0);
  const parts: { text: string; style: Style }[] = [{ text: data.model, style: quiet }];
  if (!data.hideContext && data.contextPercent !== undefined && data.contextWindow !== undefined) {
    parts.push({
      text: `${(percent * 100).toFixed(1)}%/${formatTokens(data.contextWindow)}`,
      style: contextPressure(percent),
    });
  }
  if (tokens && tokenParts.length > 0) parts.push({ text: tokenParts.join(" "), style: quiet });
  if (cost && data.costUsd !== undefined) {
    parts.push({ text: `$${data.costUsd.toFixed(2)}`, style: quiet });
  }
  const running = [
    ...(data.running?.subagents
      ? [`${data.running.subagents} subagent${data.running.subagents === 1 ? "" : "s"}`]
      : []),
    ...(data.running?.shells
      ? [`${data.running.shells} shell${data.running.shells === 1 ? "" : "s"}`]
      : []),
  ];
  if (running.length > 0) parts.push({ text: `↓ ${running.join(" · ")}`, style: quiet });
  if (hint) parts.push({ text: hint, style: quiet });
  if (data.permissionMode) {
    const tone = data.permissionMode.tone;
    parts.push({
      text: data.permissionMode.label,
      style: tone ? PERMISSION_TONE_STYLES[tone] : quiet,
    });
  }
  return parts;
}

const composerOuterWidth = (width: number) => Math.max(4, width - MARGIN.length * 2);

export function composerRule(width: number, depth: ColorDepth): string {
  return MARGIN + dim("─".repeat(Math.max(0, width - MARGIN.length * 2)), depth);
}

// Content rows carry their own margin and end one margin short of the edge, where
// the rules end. No glyph shares a content row, so native selection copies only text.
export function composerContentWidth(width: number): number {
  return Math.max(8, width - MARGIN.length);
}

export function composerBoxBottom(width: number, _depth: ColorDepth): string {
  return MARGIN + "─".repeat(composerOuterWidth(width));
}

export function composerBox(
  lines: string[],
  width: number,
  depth: ColorDepth,
  title?: string,
): string[] {
  const outerWidth = composerOuterWidth(width);
  const label = title ? truncateToWidth(title, Math.max(0, outerWidth - 4)) : "";
  const top = label
    ? `${MARGIN}── ${label} ${"─".repeat(Math.max(0, outerWidth - stringWidth(label) - 4))}`
    : composerBoxBottom(width, depth);
  const contentWidth = composerContentWidth(width);
  const body = lines.map((line) => {
    const physical = line.replace(/[\r\n]/g, " ");
    return truncateToWidth(
      physical.startsWith(MARGIN) ? physical : MARGIN + physical,
      contentWidth,
    );
  });
  return [top, ...body, composerBoxBottom(width, depth)];
}

export interface ApprovalSection {
  title?: string;
  fields: { label: string; value: string }[];
}

export interface ApprovalData {
  title: string;
  preview?: string[];
  diff?: DiffFile;
  sections?: ApprovalSection[];
  maxPreviewRows?: number;
  selectedIndex: number;
  // What "allow for session" and "always allow" add.
  rules?: { permission: string; pattern: string }[];
  // The denial reason being typed; undefined until the user starts typing on deny.
  reason?: string | undefined;
}

export const APPROVAL_OPTIONS = [
  "allow once",
  "allow for session",
  "always allow",
  "deny",
] as const;

function approvalRule(
  rules: { permission: string; pattern: string }[],
  width: number,
  depth: ColorDepth,
): string {
  const clean = (text: string) => sanitizeUntrusted(text).replace(/[\r\n\t]+/g, " ");
  const permissions = [...new Set(rules.map((rule) => rule.permission))];
  const shared = permissions.length === 1 ? `${clean(permissions[0] ?? "")}  ` : "";
  const patterns = rules
    .map((rule) =>
      styleText(
        shared ? clean(rule.pattern) : `${clean(rule.permission)} ${clean(rule.pattern)}`,
        {
          code: true,
        },
        depth,
      ),
    )
    .join(dim(", ", depth));
  return truncateToWidth(`${MARGIN}${dim(`rule  ${shared}`, depth)}${patterns}`, width);
}

// Shown under the options while deny is selected; the end of a long reason stays in view.
function approvalReason(reason: string | undefined, width: number, depth: ColorDepth): string {
  const label = `${MARGIN}${dim("why  ", depth)}`;
  if (reason === undefined) return label + dim("type to tell mu, or enter to deny", depth);
  const room = Math.max(2, width - stringWidth(label) - 1);
  const clean = sanitizeUntrusted(reason).replace(/[\r\n\t]+/g, " ");
  let shown = clean;
  while (stringWidth(shown) > (shown === clean ? room : room - 1) && shown.length > 0) {
    shown = graphemes(shown).slice(1).join("");
  }
  return `${label}${shown !== clean ? "…" : ""}${shown}${BLOCK_CURSOR_ON} ${BLOCK_CURSOR_OFF}`;
}

// Never a modal box — same quiet layout language as everything else.
export function approvalOverlay(data: ApprovalData, width: number, depth: ColorDepth): string[] {
  const title = sanitizeUntrusted(data.title).replace(/[\r\n]+/g, " ");
  const out: string[] = [MARGIN + styleText(title, { bold: true }, depth)];
  const preview = data.diff
    ? diffCell(data.diff, { width, depth })
    : data.sections
      ? approvalFields(data.sections, width, depth)
      : // The command being approved is the whole question; it must not be the
        // dimmest thing on the screen.
        (data.preview ?? []).flatMap((line) =>
          sanitizeUntrusted(line)
            .split("\n")
            .map(
              (physical) =>
                MARGIN +
                styleText(truncateToWidth(physical, width - MARGIN.length), { code: true }, depth),
            ),
        );
  const bounded = boundPreview(preview, data.maxPreviewRows);
  for (const line of bounded) {
    // The preview is a command string or diff — never trusted.
    out.push(line);
  }
  if (data.rules && data.rules.length > 0) out.push(approvalRule(data.rules, width, depth));
  const options =
    MARGIN +
    APPROVAL_OPTIONS.map((option, i) =>
      i === data.selectedIndex ? accent(option, depth) : dim(option, depth),
    ).join(dim(` ${GLYPHS.separator} `, depth));
  out.push(options);
  if (APPROVAL_OPTIONS[data.selectedIndex] === "deny") {
    out.push(approvalReason(data.reason, width, depth));
  }
  return out;
}

const MAX_LABEL_WIDTH = 24;

// Labels in one dim column, values in terminal default: what will be sent is
// the question, so it reads as content rather than as code or metadata.
function approvalFields(sections: ApprovalSection[], width: number, depth: ColorDepth): string[] {
  const clean = (text: string) => sanitizeUntrusted(text).replace(/[\r\n\t]+/g, " ");
  const labelWidth = Math.min(
    MAX_LABEL_WIDTH,
    Math.max(0, ...sections.flatMap((section) => section.fields.map((f) => stringWidth(f.label)))),
  );
  const valueWidth = Math.max(8, width - MARGIN.length - labelWidth - 2);
  const out: string[] = [];
  for (const section of sections) {
    if (section.fields.length === 0) continue;
    out.push("");
    if (section.title) out.push(MARGIN + dim(truncateToWidth(clean(section.title), width), depth));
    for (const field of section.fields) {
      const label = truncateToWidth(clean(field.label), labelWidth);
      const pad = " ".repeat(labelWidth - stringWidth(label) + 2);
      out.push(MARGIN + dim(label, depth) + pad + truncateToWidth(clean(field.value), valueWidth));
    }
  }
  return out;
}

function boundPreview(lines: string[], maxRows = 12): string[] {
  if (lines.length <= maxRows) return lines;
  if (maxRows <= 1) return lines.slice(0, maxRows);
  const head = Math.max(1, Math.ceil((maxRows - 1) / 2));
  const tail = Math.max(0, maxRows - head - 1);
  return [
    ...lines.slice(0, head),
    `${MARGIN}… ${lines.length - head - tail} more lines`,
    ...(tail > 0 ? lines.slice(-tail) : []),
  ];
}

export { renderMarkdown, stringWidth };
