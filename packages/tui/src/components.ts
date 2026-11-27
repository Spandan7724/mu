// Components return styled lines at a width — not React, no virtual DOM.

import { isAbsolute, relative, resolve, sep } from "node:path";
import type { PermissionModeTone } from "@mu/core";
import { type DiffFile, diffCell } from "./cells.ts";
import { renderMarkdown } from "./markdown.ts";
import { sanitizeUntrusted } from "./sanitize.ts";
import { type ColorDepth, eaterSpinner, GLYPHS, MARGIN, type Style, styleText } from "./style.ts";
import { graphemes, stringWidth, truncateToWidth } from "./width.ts";
import { wrapText } from "./wrap.ts";

const accent = (t: string, d: ColorDepth) => styleText(t, { accent: true }, d);
const dim = (t: string, d: ColorDepth) => styleText(t, { dim: true }, d);
const pointer = (d: ColorDepth) => accent(GLYPHS.pointer, d);
export const BLOCK_CURSOR_ON = "\u001b[7m";
const BLOCK_CURSOR_OFF = "\u001b[0m";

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

function paintRange(
  line: string,
  styles: (Style | undefined)[],
  from: number,
  to: number,
  depth: ColorDepth,
): string {
  let out = "";
  let i = from;
  while (i < to) {
    const style = styles[i];
    let end = i + 1;
    while (end < to && styles[end] === style) end++;
    const text = line.slice(i, end);
    out += style ? styleText(text, style, depth) : text;
    i = end;
  }
  return out;
}

function graphemeOffsets(line: string): number[] {
  const offsets = [0];
  for (const cluster of graphemes(line)) offsets.push((offsets.at(-1) ?? 0) + cluster.length);
  return offsets;
}

function floorGraphemeOffset(line: string, offset: number): number {
  let floor = 0;
  for (const boundary of graphemeOffsets(line)) {
    if (boundary > offset) break;
    floor = boundary;
  }
  return floor;
}

function previousGraphemeOffset(line: string, offset: number): number {
  let previous = 0;
  for (const boundary of graphemeOffsets(line)) {
    if (boundary >= offset) break;
    previous = boundary;
  }
  return previous;
}

function nextGraphemeOffset(line: string, offset: number): number {
  for (const boundary of graphemeOffsets(line)) {
    if (boundary > offset) return boundary;
  }
  return line.length;
}

// Multi-line editor with history. Paste never submits — that is the decoder's
// job, but the editor must accept embedded newlines without treating them as
// a submit either.
export class Editor {
  private lines: string[] = [""];
  private row = 0;
  private col = 0;
  private history: string[] = [];
  private historyIndex = -1;

  get text(): string {
    return this.lines.join("\n");
  }

  get cursor(): { row: number; col: number } {
    return { row: this.row, col: this.col };
  }

  get textBeforeCursor(): string {
    return (this.lines[this.row] ?? "").slice(0, this.col);
  }

  // Absolute offset of the cursor within `text`, so callers can splice at the
  // real insertion point rather than assuming it sits at the very end.
  get offset(): number {
    let offset = 0;
    for (let i = 0; i < this.row; i++) offset += (this.lines[i] ?? "").length + 1;
    return offset + this.col;
  }

  // Replaces [start, cursor) with `replacement`, keeping everything after the
  // cursor intact and leaving the cursor just after what was inserted.
  spliceBeforeCursor(start: number, replacement: string): void {
    const text = this.text;
    const cursor = this.offset;
    if (start < 0 || start > cursor) return;
    const next = text.slice(0, start) + replacement + text.slice(cursor);
    this.setText(next);
    this.setOffset(start + replacement.length);
  }

  setOffset(offset: number): void {
    let remaining = Math.max(0, offset);
    for (let row = 0; row < this.lines.length; row++) {
      const length = (this.lines[row] ?? "").length;
      if (remaining <= length) {
        this.row = row;
        this.col = floorGraphemeOffset(this.lines[row] ?? "", remaining);
        return;
      }
      remaining -= length + 1;
    }
    this.row = this.lines.length - 1;
    this.col = (this.lines[this.row] ?? "").length;
  }

  get isEmpty(): boolean {
    return this.lines.every((line) => line.length === 0);
  }

  get isRecallingHistory(): boolean {
    return this.historyIndex >= 0 && this.historyIndex < this.history.length;
  }

  setText(text: string): void {
    this.lines = text.split("\n");
    this.row = this.lines.length - 1;
    this.col = (this.lines[this.row] ?? "").length;
    this.historyIndex = this.history.length;
  }

  insert(text: string): void {
    this.historyIndex = this.history.length;
    // Terminals disagree on whether pasted line endings arrive as LF, CRLF,
    // or bare CR. Never retain a carriage return in the editor: rendering one
    // would move the real terminal cursor back to column zero and let later
    // pasted text overwrite earlier rows on screen.
    const normalized = text.replace(/\r\n?/g, "\n");
    const parts = normalized.split("\n");
    const line = this.lines[this.row] ?? "";
    const before = line.slice(0, this.col);
    const after = line.slice(this.col);

    if (parts.length === 1) {
      this.lines[this.row] = before + normalized + after;
      this.col += normalized.length;
      return;
    }
    const inserted = [
      before + (parts[0] ?? ""),
      ...parts.slice(1, -1),
      (parts[parts.length - 1] ?? "") + after,
    ];
    this.lines.splice(this.row, 1, ...inserted);
    this.row += parts.length - 1;
    this.col = (parts[parts.length - 1] ?? "").length;
  }

  newline(): void {
    this.insert("\n");
  }

  backspace(): void {
    if (this.col > 0) {
      this.historyIndex = this.history.length;
      const line = this.lines[this.row] ?? "";
      const clusters = graphemes(line.slice(0, this.col));
      const removed = clusters[clusters.length - 1] ?? "";
      this.lines[this.row] = line.slice(0, this.col - removed.length) + line.slice(this.col);
      this.col -= removed.length;
      return;
    }
    if (this.row > 0) {
      this.historyIndex = this.history.length;
      const current = this.lines[this.row] ?? "";
      const previous = this.lines[this.row - 1] ?? "";
      this.col = previous.length;
      this.lines[this.row - 1] = previous + current;
      this.lines.splice(this.row, 1);
      this.row -= 1;
    }
  }

  move(direction: "left" | "right" | "up" | "down" | "home" | "end"): void {
    this.historyIndex = this.history.length;
    const line = this.lines[this.row] ?? "";
    switch (direction) {
      case "left":
        if (this.col > 0) this.col = previousGraphemeOffset(line, this.col);
        else if (this.row > 0) {
          this.row -= 1;
          this.col = (this.lines[this.row] ?? "").length;
        }
        break;
      case "right":
        if (this.col < line.length) this.col = nextGraphemeOffset(line, this.col);
        else if (this.row < this.lines.length - 1) {
          this.row += 1;
          this.col = 0;
        }
        break;
      case "up":
        if (this.row > 0) {
          this.row -= 1;
          const target = this.lines[this.row] ?? "";
          this.col = floorGraphemeOffset(target, Math.min(this.col, target.length));
        }
        break;
      case "down":
        if (this.row < this.lines.length - 1) {
          this.row += 1;
          const target = this.lines[this.row] ?? "";
          this.col = floorGraphemeOffset(target, Math.min(this.col, target.length));
        }
        break;
      case "home":
        this.col = 0;
        break;
      case "end":
        this.col = line.length;
        break;
    }
  }

  submit(): string {
    const text = this.text;
    if (text.trim().length > 0) {
      this.history.push(text);
      this.historyIndex = this.history.length;
    }
    this.lines = [""];
    this.row = 0;
    this.col = 0;
    return text;
  }

  replaceHistory(entries: readonly string[]): void {
    this.history = entries.filter((entry) => entry.trim().length > 0);
    this.historyIndex = this.history.length;
  }

  recallHistory(direction: "up" | "down"): boolean {
    if (this.history.length === 0) return false;
    let nextIndex: number;
    if (direction === "up") {
      if (this.historyIndex <= 0) return false;
      nextIndex = this.historyIndex - 1;
    } else {
      if (this.historyIndex >= this.history.length - 1) {
        this.setText("");
        return true;
      }
      nextIndex = this.historyIndex + 1;
    }
    this.setText(this.history[nextIndex] ?? "");
    this.historyIndex = nextIndex;
    return true;
  }

  render(
    width: number,
    depth: ColorDepth,
    active = true,
    options: { marker?: string; firstLineHiddenPrefix?: number } = {},
  ): string[] {
    const marker = `${options.marker ?? pointer(depth)} `;
    const available = width - MARGIN.length - stringWidth(marker);
    const out: string[] = [];
    for (const [index, line] of this.lines.entries()) {
      const hidden = index === 0 ? (options.firstLineHiddenPrefix ?? 0) : 0;
      const visibleLine = line.slice(hidden);
      const visibleCol = Math.max(0, this.col - hidden);
      const styles = inputStyles(visibleLine, index === 0);
      let display =
        visibleLine.length === 0
          ? " "
          : paintRange(visibleLine, styles, 0, visibleLine.length, depth);
      if (active && index === this.row) {
        const after = visibleLine.slice(visibleCol);
        const atEnd = after.length === 0;
        const cluster = graphemes(after)[0] ?? " ";
        const cursorEnd = atEnd ? visibleCol : visibleCol + cluster.length;
        display =
          paintRange(visibleLine, styles, 0, visibleCol, depth) +
          BLOCK_CURSOR_ON +
          (atEnd ? " " : paintRange(visibleLine, styles, visibleCol, cursorEnd, depth)) +
          BLOCK_CURSOR_OFF +
          paintRange(visibleLine, styles, cursorEnd, visibleLine.length, depth);
      }
      const wrapped = wrapText(display, available);
      for (const [i, chunk] of wrapped.entries()) {
        out.push(index === 0 && i === 0 ? MARGIN + marker + chunk : `${MARGIN}  ${chunk}`);
      }
    }
    return out;
  }

  // Secret prompts keep the real value in the editor for normal cursor and
  // deletion behavior, but never render it (or add it to command history).
  renderMasked(width: number, depth: ColorDepth): string[] {
    const marker = `${pointer(depth)} `;
    const available = width - MARGIN.length - 2;
    const flat = this.text.replace(/\n/g, "");
    const beforeCount = graphemes(flat.slice(0, this.offset)).length;
    const total = graphemes(flat).length;
    const masked =
      "•".repeat(beforeCount) +
      BLOCK_CURSOR_ON +
      (beforeCount < total ? "•" : " ") +
      BLOCK_CURSOR_OFF +
      "•".repeat(Math.max(0, total - beforeCount - 1));
    return wrapText(masked, available).map((chunk, index) =>
      index === 0 ? MARGIN + marker + chunk : `${MARGIN}  ${chunk}`,
    );
  }
}

export interface SelectItem {
  label: string;
  description?: string;
  value?: string;
  // A state glyph before the label and a word after it, each in its own style.
  mark?: { glyph: string; style: Style };
  tag?: { text: string; style: Style };
  // A dim second row under the item while it is selected.
  detail?: string;
  // Dim label when not selected (an item that is switched off).
  muted?: boolean;
}

export class SelectList {
  private index = 0;

  constructor(
    private items: SelectItem[],
    private maxVisible = 8,
  ) {}

  get selected(): SelectItem | undefined {
    return this.items[this.index];
  }

  get selectedIndex(): number {
    return this.index;
  }

  setItems(items: SelectItem[], selectedValue?: string): void {
    this.items = items;
    const selected =
      selectedValue === undefined
        ? -1
        : items.findIndex((item) => (item.value ?? item.label) === selectedValue);
    this.index = Math.max(0, selected);
  }

  move(direction: "up" | "down"): void {
    if (this.items.length === 0) return;
    this.index =
      direction === "up"
        ? (this.index - 1 + this.items.length) % this.items.length
        : (this.index + 1) % this.items.length;
  }

  render(width: number, depth: ColorDepth): string[] {
    if (this.items.length === 0) return [`${MARGIN}${dim("no matches", depth)}`];

    // Keep the selection inside the visible window.
    const start = Math.max(
      0,
      Math.min(this.index - Math.floor(this.maxVisible / 2), this.items.length - this.maxVisible),
    );
    const visible = this.items.slice(start, start + this.maxVisible);

    return visible.flatMap((item, i) => {
      const isSelected = start + i === this.index;
      const separator = ` ${GLYPHS.separator} `;
      const markWidth = item.mark ? stringWidth(item.mark.glyph) + 1 : 0;
      const tagText = item.tag ? separator + sanitizeUntrusted(item.tag.text) : "";
      const available = Math.max(
        1,
        width - stringWidth(MARGIN) - 2 - markWidth - stringWidth(tagText),
      );
      const safeDescription = item.description ? sanitizeUntrusted(item.description) : undefined;
      const descriptionBudget = safeDescription
        ? Math.min(Math.floor(available / 2), stringWidth(separator) + stringWidth(safeDescription))
        : 0;
      const descriptionText =
        safeDescription && descriptionBudget > stringWidth(separator)
          ? separator + truncateToWidth(safeDescription, descriptionBudget - stringWidth(separator))
          : "";
      const safeLabel = truncateToWidth(
        sanitizeUntrusted(item.label),
        Math.max(1, available - stringWidth(descriptionText)),
      );
      const label = isSelected
        ? accent(safeLabel, depth)
        : item.muted
          ? dim(safeLabel, depth)
          : safeLabel;
      const marker = isSelected ? accent(GLYPHS.pointer, depth) : " ";
      const description = descriptionText ? dim(descriptionText, depth) : "";
      const mark = item.mark ? `${styleText(item.mark.glyph, item.mark.style, depth)} ` : "";
      const tag = item.tag
        ? dim(separator, depth) + styleText(tagText.slice(separator.length), item.tag.style, depth)
        : "";
      const row = `${MARGIN}${marker} ${mark}${label}${tag}${description}`;
      if (!isSelected || !item.detail) return [row];
      const indent = `${MARGIN}  ${" ".repeat(markWidth)}`;
      const room = Math.max(1, width - stringWidth(indent));
      return [row, indent + dim(truncateToWidth(sanitizeUntrusted(item.detail), room), depth)];
    });
  }
}

// Understated accent pulse built from the identity glyph.
export class Spinner {
  private frame = 0;

  get glyph(): string {
    return eaterSpinner(this.frame, "none");
  }

  get frameIndex(): number {
    return this.frame;
  }

  tick(): void {
    this.frame++;
  }

  render(depth: ColorDepth, label = ""): string {
    const glyph = eaterSpinner(this.frame, depth);
    return label ? `${glyph} ${dim(label, depth)}` : glyph;
  }
}

export type QueuedInputKind = "steer" | "follow-up";

export interface FooterData {
  cwd: string;
  model: string;
  contextPercent?: number;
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
  if (data.contextPercent !== undefined && data.contextWindow !== undefined) {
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
