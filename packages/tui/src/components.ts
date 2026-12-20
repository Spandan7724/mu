// Components return styled lines at a width — not React, no virtual DOM.

import { sanitizeUntrusted } from "./sanitize.ts";
import { type ColorDepth, eaterSpinner, GLYPHS, MARGIN, type Style, styleText } from "./style.ts";
import { graphemes, stringWidth, truncateToWidth } from "./width.ts";
import { wrapEditorLine, wrapText } from "./wrap.ts";

const accent = (t: string, d: ColorDepth) => styleText(t, { accent: true }, d);
const dim = (t: string, d: ColorDepth) => styleText(t, { dim: true }, d);
const pointer = (d: ColorDepth) => accent(GLYPHS.pointer, d);
export const BLOCK_CURSOR_ON = "\u001b[7m";
export const BLOCK_CURSOR_OFF = "\u001b[0m";

// One style per character of a line; `undefined` leaves a character plain.
export type LineHighlighter = (line: string, isFirst: boolean) => (Style | undefined)[];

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

// Where the word ending at or before `col` starts: spaces, then non-spaces.
function wordStart(line: string, col: number): number {
  let start = col;
  while (start > 0 && /\s/.test(line[start - 1] ?? "")) start--;
  while (start > 0 && !/\s/.test(line[start - 1] ?? "")) start--;
  return start;
}

// Multi-line editor with history. Paste never submits — that is the decoder's
// job, but the editor must accept embedded newlines without treating them as
// a submit either.
export class Editor {
  constructor(private readonly options: { highlight?: LineHighlighter } = {}) {}

  private lines: string[] = [""];
  private row = 0;
  private col = 0;
  private history: string[] = [];
  private historyIndex = -1;
  // Where a selection started, as an offset; it runs from here to the cursor.
  private anchor: number | undefined;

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

  // The selected range of `text`, if it holds anything.
  get selection(): { from: number; to: number } | undefined {
    if (this.anchor === undefined) return undefined;
    const head = this.offset;
    if (this.anchor === head) return undefined;
    return { from: Math.min(this.anchor, head), to: Math.max(this.anchor, head) };
  }

  get selectedText(): string {
    const range = this.selection;
    return range ? this.text.slice(range.from, range.to) : "";
  }

  // Selects between two offsets and leaves the cursor on the second.
  select(anchor: number, head: number): void {
    this.setOffset(anchor);
    const from = this.offset;
    this.setOffset(head);
    this.anchor = from;
  }

  // The word around an offset; nothing on a space.
  selectWord(offset: number): void {
    const text = this.text;
    let from = offset;
    let to = offset;
    while (from > 0 && /\S/.test(text[from - 1] ?? "")) from--;
    while (to < text.length && /\S/.test(text[to] ?? "")) to++;
    if (/\S/.test(text[offset] ?? "")) this.select(from, to);
    else this.setOffset(offset);
  }

  // Moves the cursor as the arrow keys do, selecting what it passes.
  extendSelection(
    direction: "left" | "right" | "up" | "down" | "home" | "end",
    byWord = false,
  ): void {
    const anchor = this.anchor ?? this.offset;
    this.anchor = undefined;
    if (byWord && (direction === "left" || direction === "right")) this.moveWord(direction);
    else if (direction === "up" && this.row === 0) this.move("home");
    else if (direction === "down" && this.row === this.lines.length - 1) this.move("end");
    else this.move(direction);
    this.anchor = anchor;
  }

  clearSelection(): void {
    this.anchor = undefined;
  }

  // True when there was a selection to delete.
  deleteSelection(): boolean {
    const range = this.selection;
    this.anchor = undefined;
    if (!range) return false;
    const text = this.text;
    this.setText(text.slice(0, range.from) + text.slice(range.to));
    this.setOffset(range.from);
    return true;
  }

  setOffset(offset: number): void {
    this.anchor = undefined;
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
    this.anchor = undefined;
    this.lines = text.split("\n");
    this.row = this.lines.length - 1;
    this.col = (this.lines[this.row] ?? "").length;
    this.historyIndex = this.history.length;
  }

  insert(text: string): void {
    this.deleteSelection();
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
    if (this.deleteSelection()) return;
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

  // Readline's line edits: what is cut stays within the cursor's line.
  deleteToLineStart(): void {
    if (this.deleteSelection()) return;
    if (this.col === 0) {
      this.backspace();
      return;
    }
    this.historyIndex = this.history.length;
    const line = this.lines[this.row] ?? "";
    this.lines[this.row] = line.slice(this.col);
    this.col = 0;
  }

  deleteToLineEnd(): void {
    if (this.deleteSelection()) return;
    const line = this.lines[this.row] ?? "";
    if (this.col === line.length) {
      // At the end of a line, the line break goes, joining the next line.
      if (this.row < this.lines.length - 1) {
        this.historyIndex = this.history.length;
        this.lines[this.row] = line + (this.lines[this.row + 1] ?? "");
        this.lines.splice(this.row + 1, 1);
      }
      return;
    }
    this.historyIndex = this.history.length;
    this.lines[this.row] = line.slice(0, this.col);
  }

  // The word before the cursor and the spaces after it, as readline's ctrl+w.
  deleteWordBefore(): void {
    if (this.deleteSelection()) return;
    if (this.col === 0) {
      this.backspace();
      return;
    }
    this.historyIndex = this.history.length;
    const line = this.lines[this.row] ?? "";
    const start = wordStart(line, this.col);
    this.lines[this.row] = line.slice(0, start) + line.slice(this.col);
    this.col = start;
  }

  moveWord(direction: "left" | "right"): void {
    this.anchor = undefined;
    this.historyIndex = this.history.length;
    const line = this.lines[this.row] ?? "";
    if (direction === "left") {
      if (this.col === 0) {
        this.move("left");
        return;
      }
      this.col = wordStart(line, this.col);
      return;
    }
    if (this.col === line.length) {
      this.move("right");
      return;
    }
    let col = this.col;
    while (col < line.length && /\s/.test(line[col] ?? "")) col++;
    while (col < line.length && !/\s/.test(line[col] ?? "")) col++;
    this.col = col;
  }

  move(direction: "left" | "right" | "up" | "down" | "home" | "end"): void {
    this.historyIndex = this.history.length;
    const range = this.selection;
    this.anchor = undefined;
    // Left and right leave a selection at its near end.
    if (range && (direction === "left" || direction === "right")) {
      this.setOffset(direction === "left" ? range.from : range.to);
      return;
    }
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
    this.remember(text);
    this.lines = [""];
    this.row = 0;
    this.col = 0;
    this.anchor = undefined;
    return text;
  }

  // Adds an entry submitted elsewhere (the command palette) without touching the draft.
  remember(text: string): void {
    if (text.trim().length === 0) return;
    this.history.push(text);
    this.historyIndex = this.history.length;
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
      const styles =
        this.options.highlight?.(visibleLine, index === 0) ??
        new Array<Style | undefined>(visibleLine.length).fill(undefined);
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
      const wrapped = wrapEditorLine(display, available);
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
  // The section a command belongs to; the fullscreen palette shows it as a column.
  group?: string;
  // Text about the selected item that a surface with room shows beside the list
  // (the fullscreen /resume shows a session's latest exchange): who spoke and what.
  preview?: readonly { who: string; text: string }[];
  // Levels the item offers (a model's thinking), for a surface that lets ←→ pick one
  // in the list: the fullscreen /model draws them as stops under it.
  levels?: { options: readonly string[]; chosen: string; choose(level: string): void };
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

  get list(): readonly SelectItem[] {
    return this.items;
  }

  select(index: number): void {
    if (index >= 0 && index < this.items.length) this.index = index;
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
