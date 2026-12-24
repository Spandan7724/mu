import type { AnsiCache } from "./screen-ansi.ts";
import type { Rect, ScreenBuffer } from "./screen-buffer.ts";
import { stripAnsi } from "./style.ts";
import { graphemes, graphemeWidth, stringWidth } from "./width.ts";
import { SOFT_WRAP, SOFT_WRAP_SPACE } from "./wrap.ts";

// An item in a scroll view. Its rows depend on the width; `version` changes whenever they
// may have changed, so cached rows are reused only while it holds.
export interface ScrollItem {
  readonly id: string;
  readonly version: number;
  render(width: number): readonly string[];
  // Rows to assume before the item is first laid out at this width.
  readonly estimate?: number;
}

export interface ContentPoint {
  id: string;
  row: number;
  col: number;
}

interface Measured {
  version: number;
  width: number;
  lines: readonly string[];
}

// Display columns [from, to) of plain text.
export function sliceColumns(text: string, from: number, to: number): string {
  let col = 0;
  let out = "";
  for (const g of graphemes(text)) {
    const w = graphemeWidth(g);
    if (col >= from && col + w <= to) out += g;
    col += w;
    if (col >= to) break;
  }
  return out;
}

// A row that the wrap broke, so the next row continues its line (see wrap.ts).
function isContinued(row: string | undefined): boolean {
  return row !== undefined && (row.includes(SOFT_WRAP) || row.includes(SOFT_WRAP_SPACE));
}

// How many logical lines end before row `offset`.
function logicalLine(lines: readonly string[], offset: number): number {
  let line = 0;
  for (let row = 0; row < offset && row < lines.length; row++) if (!isContinued(lines[row])) line++;
  return line;
}

// A virtualized list of variable-height items. Only items that reach the viewport are laid
// out. The position is an anchor (item id, row inside it), so changes above it, such as an
// expansion, a stream or a resize, never move what is on screen. At the bottom it follows:
// new rows keep it at the bottom.
export class ScrollView {
  private items: ScrollItem[] = [];
  private indexById = new Map<string, number>();
  private measured = new Map<string, Measured>();
  // Prefixes of the estimates are width-independent. A sparse Fenwick tree holds
  // corrections for measured items, so a scrollbar query never scans the history.
  private estimates: number[] = [0];
  private corrections = new Map<number, number>();
  private anchor = { id: undefined as string | undefined, index: 0, offset: 0 };
  private following = true;
  private width = 0;
  private height = 0;
  // What each screen row of the last paint showed, for hit testing and selection.
  private painted: { id: string; row: number }[] = [];
  private paintedRect: Rect = { x: 0, y: 0, width: 0, height: 0 };
  selection: { anchor: ContentPoint; head: ContentPoint } | undefined;

  // Content shorter than the view sits at its top, or with `rest: "bottom"` at its bottom,
  // growing upward until the view is full.
  constructor(private readonly options: { rest?: "top" | "bottom" } = {}) {}

  setItems(items: readonly ScrollItem[]): void {
    this.replaceTail(0, items);
  }

  // Keep the prefix [0, from) and its measurements. A live tail can become
  // committed items followed by a new live tail without reindexing history.
  replaceTail(from: number, tail: readonly ScrollItem[]): void {
    const items = this.items;
    if (!Number.isInteger(from) || from < 0 || from > items.length)
      throw new RangeError("invalid scroll item index");
    if (from === 0) {
      this.indexById = new Map();
      this.corrections = new Map();
    } else {
      for (let i = from; i < items.length; i++) {
        this.indexById.delete((items[i] as ScrollItem).id);
        this.corrections.delete(i + 1);
      }
    }
    items.length = from;
    this.estimates.length = from + 1;
    let total = this.estimates[from] ?? 0;
    for (const item of tail) {
      const i = items.length;
      this.indexById.set(item.id, i);
      const estimate = item.estimate ?? 1;
      total += estimate;
      this.estimates.push(total);
      const cached = this.measured.get(item.id);
      let delta = 0;
      if (cached?.version === item.version) delta = cached.lines.length - estimate;
      else if (cached) this.measured.delete(item.id);
      // A new Fenwick node also covers the complete subtrees just to its left.
      const n = items.push(item);
      const start = n - (n & -n);
      for (let j = i; j > start; j -= j & -j) delta += this.corrections.get(j) ?? 0;
      if (delta) this.corrections.set(n, delta);
    }
    if (this.anchor.id !== undefined) {
      const index = this.indexById.get(this.anchor.id);
      if (index !== undefined) this.anchor.index = index;
      else
        this.anchor = {
          id: items[Math.min(this.anchor.index, items.length - 1)]?.id,
          index: Math.min(this.anchor.index, Math.max(0, items.length - 1)),
          offset: 0,
        };
    }
    // Drop rows of items that are gone.
    if (this.measured.size > items.length * 2)
      for (const id of this.measured.keys()) if (!this.indexById.has(id)) this.measured.delete(id);
  }

  setSize(width: number, height: number): void {
    // A new width rewraps every item: keep the anchor on the same line of text, not on
    // the same row number, which would now land lines away.
    if (width !== this.width && this.anchor.id !== undefined && !this.following) {
      const old = this.measured.get(this.anchor.id);
      if (old && old.width === this.width)
        this.relayout = {
          line: logicalLine(old.lines, this.anchor.offset),
          ...this.relayoutPart(old.lines),
        };
    }
    if (width !== this.width) {
      this.measured = new Map();
      this.corrections = new Map();
    }
    this.width = width;
    this.height = height;
  }

  // Where in its logical line the anchor row sits, as a fraction, so a line that wraps to
  // more rows keeps roughly the same part of it in view.
  private relayoutPart(lines: readonly string[]): { part: number } {
    const offset = this.anchor.offset;
    let first = offset;
    while (first > 0 && isContinued(lines[first - 1])) first--;
    let last = offset;
    while (last < lines.length - 1 && isContinued(lines[last])) last++;
    return { part: last > first ? (offset - first) / (last - first + 1) : 0 };
  }

  private relayout: { line: number; part: number } | undefined;

  // The content row on each screen row of the last paint.
  get paintedRows(): readonly { id: string; row: number }[] {
    return this.painted;
  }

  // The screen row of the first painted row: below the view's top when short content
  // rests at the bottom.
  get paintedTop(): number {
    return this.paintedRect.y;
  }

  get atBottom(): boolean {
    return this.following;
  }

  rows(index: number): readonly string[] {
    const item = this.items[index];
    if (!item) return [];
    const cached = this.measured.get(item.id);
    if (cached && cached.version === item.version && cached.width === this.width)
      return cached.lines;
    const lines = item.render(this.width);
    this.correct(index, lines.length - (cached?.lines.length ?? item.estimate ?? 1));
    this.measured.set(item.id, { version: item.version, width: this.width, lines });
    return lines;
  }

  private correct(index: number, delta: number): void {
    if (!delta) return;
    for (let i = index + 1; i <= this.items.length; i += i & -i)
      this.corrections.set(i, (this.corrections.get(i) ?? 0) + delta);
  }

  private heightBefore(index: number): number {
    let rows = this.estimates[index] ?? 0;
    for (let i = index; i > 0; i -= i & -i) rows += this.corrections.get(i) ?? 0;
    return rows;
  }

  scrollBy(delta: number): void {
    if (this.items.length === 0 || delta === 0) return;
    if (this.following) this.pinTop();
    this.following = false;
    let { index, offset } = this.anchor;
    offset += delta;
    while (offset < 0 && index > 0) {
      index--;
      offset += this.rows(index).length;
    }
    if (offset < 0) offset = 0;
    while (index < this.items.length - 1 && offset >= this.rows(index).length) {
      offset -= this.rows(index).length;
      index++;
    }
    this.anchor = { id: this.items[index]?.id, index, offset };
    this.layout();
  }

  scrollToTop(): void {
    this.following = false;
    this.anchor = { id: this.items[0]?.id, index: 0, offset: 0 };
  }

  scrollToBottom(): void {
    this.following = true;
  }

  // Puts a row of an item at the top if it is not already showing.
  reveal(id: string, row = 0): void {
    const index = this.indexById.get(id);
    if (index === undefined) return;
    if (this.layout().some((line) => line.id === id && line.row === row)) return;
    this.following = false;
    this.anchor = { id, index, offset: Math.min(row, Math.max(0, this.rows(index).length - 1)) };
    this.layout();
  }

  // Brings one row of an item into view, a third of the way down, unless it shows already.
  revealRow(id: string, row: number): void {
    const index = this.indexById.get(id);
    if (index === undefined) return;
    if (this.layout().some((line) => line.id === id && line.row === row)) return;
    this.following = false;
    this.anchor = { id, index, offset: row };
    this.scrollBy(-Math.floor(this.height / 3));
  }

  // Puts an item's first row at the top (or rests on the bottom when it is near the end).
  scrollTo(id: string): void {
    const index = this.indexById.get(id);
    if (index === undefined) return;
    this.following = false;
    this.anchor = { id, index, offset: 0 };
    this.layout();
  }

  // Anchors at the current top, so a view leaving follow mode stays where it is.
  private pinTop(): void {
    const first = this.layout()[0];
    if (!first) return;
    this.anchor = { id: first.id, index: this.indexById.get(first.id) ?? 0, offset: first.row };
  }

  // The rows on screen, top to bottom.
  layout(): { id: string; row: number; line: string }[] {
    const out: { id: string; row: number; line: string }[] = [];
    if (this.items.length === 0 || this.height <= 0) return out;
    if (!this.following && this.relayout && this.anchor.id !== undefined) {
      const lines = this.rows(this.anchor.index);
      const { line, part } = this.relayout;
      this.relayout = undefined;
      let row = 0;
      for (let seen = 0; row < lines.length && seen < line; row++)
        if (!isContinued(lines[row])) seen++;
      let end = row;
      while (end < lines.length - 1 && isContinued(lines[end])) end++;
      this.anchor.offset = Math.min(
        Math.max(0, lines.length - 1),
        row + Math.floor(part * (end - row + 1)),
      );
    }
    if (!this.following) {
      let { index, offset } = this.anchor;
      index = Math.min(index, this.items.length - 1);
      while (index < this.items.length && out.length < this.height) {
        const lines = this.rows(index);
        const id = this.items[index]?.id ?? "";
        for (let row = offset; row < lines.length && out.length < this.height; row++)
          out.push({ id, row, line: lines[row] ?? "" });
        index++;
        offset = 0;
      }
      if (out.length >= this.height) return out;
      // Reached the end with room to spare: rest on the bottom.
      this.following = true;
    }
    const tail: { id: string; row: number; line: string }[] = [];
    for (let index = this.items.length - 1; index >= 0 && tail.length < this.height; index--) {
      const lines = this.rows(index);
      const id = this.items[index]?.id ?? "";
      for (let row = lines.length - 1; row >= 0 && tail.length < this.height; row--)
        tail.push({ id, row, line: lines[row] ?? "" });
    }
    tail.reverse();
    const top = tail[0];
    if (top) this.anchor = { id: top.id, index: this.indexById.get(top.id) ?? 0, offset: top.row };
    return tail;
  }

  // Total rows and the first visible row, for a scrollbar. Items never laid out at this
  // width count by their estimate, so the total can shift as they are measured.
  metrics(): { total: number; top: number; height: number } {
    const total = this.heightBefore(this.items.length);
    const top = this.heightBefore(this.anchor.index) + this.anchor.offset;
    return { total, top: Math.min(top, Math.max(0, total - this.height)), height: this.height };
  }

  paint(buffer: ScreenBuffer, rect: Rect, cache: AnsiCache, base = 0): void {
    this.setSize(rect.width, rect.height);
    const rows = this.layout();
    this.painted = rows.map(({ id, row }) => ({ id, row }));
    const gap = this.options.rest === "bottom" ? Math.max(0, rect.height - rows.length) : 0;
    const top = rect.y + gap;
    this.paintedRect = { ...rect, y: top, height: rect.height - gap };
    buffer.pushClip(rect);
    buffer.fill(rect, base);
    rows.forEach((row, i) => {
      buffer.spans(rect.x, top + i, cache.get(row.line, base));
    });
    if (this.selection) this.paintSelection(buffer);
    buffer.popClip();
  }

  // The content point under a screen cell of the last paint. Below the last row it is that
  // row's end; above the first there is none.
  pointAt(x: number, y: number): ContentPoint | undefined {
    const r = this.paintedRect;
    if (x < r.x || x >= r.x + r.width || y < r.y) return undefined;
    const row = this.painted[y - r.y] ?? this.painted.at(-1);
    if (!row) return undefined;
    const col = y - r.y >= this.painted.length ? r.width : x - r.x;
    return { id: row.id, row: row.row, col };
  }

  private order(a: ContentPoint, b: ContentPoint): number {
    const ia = this.indexById.get(a.id) ?? -1;
    const ib = this.indexById.get(b.id) ?? -1;
    return ia - ib || a.row - b.row || a.col - b.col;
  }

  private range(): { from: ContentPoint; to: ContentPoint } | undefined {
    if (!this.selection) return undefined;
    const { anchor, head } = this.selection;
    return this.order(anchor, head) <= 0 ? { from: anchor, to: head } : { from: head, to: anchor };
  }

  private paintSelection(buffer: ScreenBuffer): void {
    const range = this.range();
    if (!range) return;
    const r = this.paintedRect;
    this.painted.forEach((row, i) => {
      const start = { id: row.id, row: row.row, col: 0 };
      const end = { id: row.id, row: row.row, col: r.width };
      if (this.order(end, range.from) < 0 || this.order(start, range.to) > 0) return;
      const x0 = this.order(start, range.from) < 0 ? range.from.col : 0;
      const x1 = this.order(end, range.to) > 0 ? range.to.col + 1 : r.width;
      buffer.restyle({ x: r.x + x0, y: r.y + i, width: Math.max(0, x1 - x0), height: 1 }, (id) =>
        buffer.table.with(id, { inverse: !buffer.table.get(id).inverse }),
      );
    });
  }

  // The selected text, one line per row, without styling or trailing spaces.
  selectedText(): string {
    const range = this.range();
    if (!range) return "";
    const from = this.indexById.get(range.from.id);
    const to = this.indexById.get(range.to.id);
    if (from === undefined || to === undefined) return "";
    const pieces: string[] = [];
    for (let index = from; index <= to; index++) {
      const lines = this.rows(index);
      pieces.push(
        rowsText(
          lines,
          index === from ? range.from : { row: 0, col: 0 },
          index === to ? range.to : { row: lines.length - 1, col: Number.POSITIVE_INFINITY },
        ),
      );
    }
    return pieces.join("\n");
  }

  // The rows of the wrapped line around a point, from its first character to its last
  // (no leading indent), for a triple click.
  lineTextAt(point: ContentPoint): { text: string; index: number } {
    const index = this.indexById.get(point.id);
    if (index === undefined) return { text: "", index: -1 };
    return lineTextAt(this.rows(index), point);
  }

  lineAround(point: ContentPoint): { anchor: ContentPoint; head: ContentPoint } | undefined {
    const index = this.indexById.get(point.id);
    if (index === undefined) return undefined;
    const { from, to } = lineAroundRow(this.rows(index), point.row);
    return { anchor: { id: point.id, ...from }, head: { id: point.id, ...to } };
  }
}

// The logical line through a point (wrapped rows joined as a copy joins them) and the
// index in it of the point's column; -1 when the column is past the row's text.
export function lineTextAt(
  lines: readonly string[],
  point: RowPoint,
): { text: string; index: number } {
  let first = point.row;
  while (first > 0 && isContinued(lines[first - 1])) first--;
  let last = point.row;
  while (last < lines.length - 1 && isContinued(lines[last])) last++;
  let text = "";
  let index = -1;
  let join: string | undefined;
  for (let row = first; row <= last; row++) {
    const line = lines[row] ?? "";
    const full = stripAnsi(line).trimEnd();
    const plain = join !== undefined ? full.trimStart() : full;
    if (join !== undefined) text += join;
    if (row === point.row) {
      const at = sliceColumns(stripAnsi(line), 0, point.col).length - (full.length - plain.length);
      if (at >= 0 && at < plain.length) index = text.length + at;
    }
    text += plain;
    join = line.includes(SOFT_WRAP_SPACE) ? " " : line.includes(SOFT_WRAP) ? "" : undefined;
  }
  return { text, index };
}

// A point in a list of rows: the row's index and a display column.
export interface RowPoint {
  row: number;
  col: number;
}

// Plain text from one point to another (both inclusive) of rows, one line per row without
// trailing spaces; a row a wrap broke joins the next again (a space where the break took one).
export function rowsText(lines: readonly string[], from: RowPoint, to: RowPoint): string {
  let out = "";
  let join: string | undefined;
  for (let row = Math.max(0, from.row); row <= to.row && row < lines.length; row++) {
    const line = lines[row] ?? "";
    const start = row === from.row ? from.col : 0;
    const end = row === to.row ? to.col + 1 : Number.POSITIVE_INFINITY;
    const piece = sliceColumns(stripAnsi(line), start, end).trimEnd();
    if (join !== undefined) out += join + piece.trimStart();
    else out += (row > from.row ? "\n" : "") + piece;
    join = line.includes(SOFT_WRAP_SPACE) ? " " : line.includes(SOFT_WRAP) ? "" : undefined;
  }
  return out;
}

// The wrapped line around a row, from its first character (after its indent) to its last.
export function lineAroundRow(
  lines: readonly string[],
  row: number,
): { from: RowPoint; to: RowPoint } {
  let first = row;
  while (first > 0 && isContinued(lines[first - 1])) first--;
  let last = row;
  while (last < lines.length - 1 && isContinued(lines[last])) last++;
  const head = stripAnsi(lines[first] ?? "");
  const tail = stripAnsi(lines[last] ?? "").trimEnd();
  const indent = stringWidth(head) - stringWidth(head.trimStart());
  return {
    from: { row: first, col: indent },
    to: { row: last, col: Math.max(0, stringWidth(tail) - 1) },
  };
}

// The columns of the word (a run of non-spaces) at a column of plain text.
export function wordAround(text: string, col: number): { from: number; to: number } {
  let at = 0;
  let start = 0;
  let end = 0;
  for (const g of graphemes(text)) {
    const w = graphemeWidth(g);
    if (!/\S/.test(g)) {
      if (at >= col) break;
      start = at + w;
    }
    at += w;
    end = at;
  }
  return { from: start, to: Math.max(start, end - 1) };
}

// Selection over rows a float draws itself (a window's log, a preview): the float reports
// what each paint showed, and the selection lives in row indices, so it survives scrolling
// and rows added at the end.
export class RowsSelection {
  private lines: readonly string[] = [];
  private rect: Rect = { x: 0, y: 0, width: 0, height: 0 };
  private top = 0;
  private count = 0;
  selection: { anchor: RowPoint; head: RowPoint } | undefined;

  // Rows from `top` were drawn from the rect's top-left, `count` of them.
  painted(rect: Rect, lines: readonly string[], top: number, count: number): void {
    this.rect = rect;
    this.lines = lines;
    this.top = top;
    this.count = Math.max(0, Math.min(count, rect.height));
  }

  get area(): Rect {
    return this.rect;
  }

  contains(x: number, y: number): boolean {
    const r = this.rect;
    return x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + Math.max(1, this.count);
  }

  // The row point under a cell, clamped to the rows on screen.
  pointAt(x: number, y: number): RowPoint | undefined {
    if (this.count === 0) return undefined;
    const r = this.rect;
    const i = Math.max(0, Math.min(this.count - 1, y - r.y));
    const col = y - r.y >= this.count ? r.width : Math.max(0, Math.min(r.width - 1, x - r.x));
    return { row: this.top + i, col };
  }

  private range(): { from: RowPoint; to: RowPoint } | undefined {
    if (!this.selection) return undefined;
    const { anchor, head } = this.selection;
    const before = anchor.row - head.row || anchor.col - head.col;
    return before <= 0 ? { from: anchor, to: head } : { from: head, to: anchor };
  }

  paint(buffer: ScreenBuffer): void {
    const range = this.range();
    if (!range) return;
    const r = this.rect;
    for (let i = 0; i < this.count; i++) {
      const row = this.top + i;
      if (row < range.from.row || row > range.to.row) continue;
      const x0 = row === range.from.row ? range.from.col : 0;
      const x1 = row === range.to.row ? range.to.col + 1 : r.width;
      buffer.restyle(
        { x: r.x + x0, y: r.y + i, width: Math.max(0, Math.min(r.width, x1) - x0), height: 1 },
        (id) => buffer.table.with(id, { inverse: !buffer.table.get(id).inverse }),
      );
    }
  }

  text(): string {
    const range = this.range();
    return range ? rowsText(this.lines, range.from, range.to) : "";
  }

  lineTextAt(point: RowPoint): { text: string; index: number } {
    return lineTextAt(this.lines, point);
  }

  selectWord(point: RowPoint): void {
    const { from, to } = wordAround(stripAnsi(this.lines[point.row] ?? ""), point.col);
    this.selection = { anchor: { row: point.row, col: from }, head: { row: point.row, col: to } };
  }

  selectLine(point: RowPoint): void {
    const { from, to } = lineAroundRow(this.lines, point.row);
    this.selection = { anchor: from, head: to };
  }
}

// Thumb position and size for a scrollbar track of `track` cells.
export function scrollbarThumb(
  total: number,
  top: number,
  view: number,
  track: number,
): { start: number; size: number } {
  if (total <= view || track <= 0) return { start: 0, size: track };
  const size = Math.max(1, Math.round((view / total) * track));
  const start = Math.round((top / Math.max(1, total - view)) * (track - size));
  return { start: Math.min(track - size, start), size };
}
