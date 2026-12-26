// The /diff window of the fullscreen view: the changed files, the chosen file whole with
// its changes marked, and messages to the agent about the lines under the cursor. Only the
// rows on screen are laid out, so a file's length costs nothing per frame.

import { basename, dirname } from "node:path";
import type { CheckpointDiffFile } from "@mu-agent/core";
import {
  BLOCK_CURSOR_ON,
  type CellStyle,
  Editor,
  type Frame,
  highlightCodePart,
  type InputEvent,
  type Key,
  type Rect,
  type ScreenBuffer,
  sanitizeUntrusted,
  scrollbarThumb,
  stringWidth,
  truncateToWidth,
  wrapText,
} from "@mu-agent/tui";
import { type DiffLine, diffLinesFromHunks } from "./cells.ts";
import { languageForPath } from "./registry.ts";
import { formatReview, lineSpan, type ReviewNote } from "./review-message.ts";
import {
  type ColorDepth,
  paletteName,
  stripAnsi,
  styleText,
  userBand,
  userBandOpen,
} from "./style.ts";

export type ReviewScope = "session" | "last-turn";

// What the CLI lends the window.
export interface ReviewSource {
  // The session it belongs to: its messages and place are dropped for another one.
  session: string;
  files: (scope: ReviewScope) => Promise<CheckpointDiffFile[]>;
  // One file's diff with all of its unchanged lines.
  whole: (path: string, scope: ReviewScope) => Promise<CheckpointDiffFile | undefined>;
  lastPrompt: () => string | undefined;
  // Puts a file back as it was before the session; resolves to why it could not.
  revert: (path: string) => Promise<string | undefined>;
  // False when the message was not taken.
  send: (text: string) => boolean;
  // True while a run would make the message wait.
  busy: () => boolean;
}

export interface ReviewTheme {
  depth: ColorDepth;
  faint: CellStyle;
  frame: CellStyle;
  accent: CellStyle;
  err: CellStyle;
  highlight: CellStyle;
  diffAdd: CellStyle;
  diffDel: CellStyle;
}

// What the surface lends it to draw and act with.
export interface ReviewKit {
  theme: () => ReviewTheme;
  style: (style: CellStyle) => number;
  ansi: (b: ScreenBuffer, x: number, y: number, line: string, base?: number) => number;
  frame: (b: ScreenBuffer, r: Rect, style: CellStyle, labels?: { topLeft?: string }) => void;
  // Registers the message box on screen, so the mouse edits it like any composer.
  draft: (editor: Editor, rows: readonly string[], top: number, rect: Rect) => void;
  copy: (text: string) => void;
  render: () => void;
}

// Edits with at most this many unchanged lines between them are one change: Git splits an
// edit wherever a line happened to stay the same.
const JOIN_LINES = 3;
// Below this the file list would leave the diff too narrow to read.
const LIST_MIN_WIDTH = 98;
const SPLIT_MIN_WIDTH = 110;
const DRAFT_ROWS = 8;
// A minified line would otherwise wrap over whole screens.
const LINE_MAX = 4_000;

// ── the file as rows ─────────────────────────────────────────────────────────────────

interface Row {
  block: number;
  gap?: true;
  // Unified: one line. Side by side: the line before and the line after.
  line?: DiffLine;
  left?: DiffLine;
  right?: DiffLine;
}

interface Doc {
  rows: Row[];
  blocks: { from: number; to: number }[];
}

// Which change each line belongs to, -1 for none. The unchanged lines between joined edits
// belong to the change too.
export function changeBlocks(lines: readonly DiffLine[]): number[] {
  const blocks = new Array<number>(lines.length).fill(-1);
  let block = -1;
  let last = -1;
  let gap = false;
  lines.forEach((line, i) => {
    if (line.kind === "gap") gap = true;
    if (line.kind !== "add" && line.kind !== "del") return;
    if (last < 0 || gap || i - last - 1 > JOIN_LINES) block++;
    else blocks.fill(block, last + 1, i);
    blocks[i] = block;
    last = i;
    gap = false;
  });
  return blocks;
}

function buildDoc(lines: readonly DiffLine[], split: boolean): Doc {
  const of = changeBlocks(lines);
  const rows: Row[] = [];
  const line = (i: number) => lines[i] as DiffLine;
  for (let i = 0; i < lines.length; ) {
    const block = of[i] as number;
    if (line(i).kind === "gap") rows.push({ block: -1, gap: true });
    else if (!split) rows.push({ block, line: line(i) });
    else if (line(i).kind === "context") rows.push({ block, left: line(i), right: line(i) });
    else {
      const sides: Record<"add" | "del", DiffLine[]> = { add: [], del: [] };
      for (; i < lines.length; i++) {
        const kind = line(i).kind;
        if (kind !== "add" && kind !== "del") break;
        sides[kind].push(line(i));
      }
      for (let k = 0; k < Math.max(sides.add.length, sides.del.length); k++) {
        const [left, right] = [sides.del[k], sides.add[k]];
        rows.push({ block, ...(left ? { left } : {}), ...(right ? { right } : {}) });
      }
      continue;
    }
    i++;
  }
  const blocks: Doc["blocks"] = [];
  rows.forEach((row, i) => {
    if (row.block < 0) return;
    const range = blocks[row.block];
    if (range) range.to = i;
    else blocks[row.block] = { from: i, to: i };
  });
  return { rows, blocks };
}

const linesOf = (row: Row | undefined): DiffLine[] =>
  !row
    ? []
    : row.line
      ? [row.line]
      : [row.left, row.right === row.left ? undefined : row.right].filter(
          (line) => line !== undefined,
        );

// The same line of the file in another view of it: with more context, side by side, or
// compared with another prompt.
const sameLine = (a: DiffLine, b: DiffLine) =>
  (a.kind === "del") === (b.kind === "del") && a.lineNumber === b.lineNumber && a.text === b.text;

// Patch order: in a run of changed lines, the ones taken out come before the ones put in.
function inPatchOrder(lines: readonly DiffLine[]): DiffLine[] {
  const out: DiffLine[] = [];
  let added: DiffLine[] = [];
  for (const line of lines) {
    if (line.kind === "add") added.push(line);
    else if (line.kind === "del") out.push(line);
    else {
      out.push(...added, line);
      added = [];
    }
  }
  return [...out, ...added];
}

function sourceText(line: DiffLine): string {
  return sanitizeUntrusted(line.text.slice(0, LINE_MAX)).replace(/\t/g, "    ");
}

// Each revision has its own parser state, even on lines common to both sides.
class RevisionColors {
  readonly colors = new WeakMap<DiffLine, string>();
  private index = 0;
  private batch = 128;

  constructor(
    readonly lines: DiffLine[],
    private old: boolean,
  ) {}

  get done(): boolean {
    return this.index >= this.lines.length;
  }

  advance(language: string, depth: ColorDepth): void {
    const part: DiffLine[] = [];
    let size = 0;
    let end = this.index;
    while (end < this.lines.length && part.length < this.batch && size < this.batch * 64) {
      const line = this.lines[end++] as DiffLine;
      if (line.kind === "gap") break;
      if (line.kind === (this.old ? "add" : "del")) continue;
      part.push(line);
      size += line.text.length;
    }
    const code = part.map(sourceText).join("\n");
    const more = end < this.lines.length && this.lines[end - 1]?.kind !== "gap";
    const result = highlightCodePart(more ? `${code}\n` : code, language, depth);
    if (more && !result.closed) {
      this.batch *= 2;
      return;
    }
    for (const [i, line] of part.entries())
      this.colors.set(line, result.lines[i] ?? sourceText(line));
    this.index = end;
    this.batch = 128;
  }
}

class ReviewFile {
  readonly path: string;
  readonly status: "A" | "M" | "D";
  readonly language: string | undefined;
  readonly binary: boolean;
  // With every unchanged line, once loaded; until then the diff's own few show.
  whole: DiffLine[] | undefined;
  loading = false;
  private near: DiffLine[] | undefined;
  private docs = new Map<boolean, Doc>();

  constructor(
    readonly diff: CheckpointDiffFile,
    // The same file before the list was read again: an unchanged diff keeps what it loaded.
    previous?: ReviewFile,
  ) {
    this.path = diff.path;
    this.language = languageForPath(diff.path);
    const body = diff.hunks.findIndex((line) => line.startsWith("@@"));
    const head = diff.hunks.slice(0, body === -1 ? undefined : body);
    const has = (start: string) => head.some((line) => line.startsWith(start));
    this.status = has("new file mode") ? "A" : has("deleted file mode") ? "D" : "M";
    this.binary = has("Binary files ");
    if (
      previous?.whole &&
      previous.diff.hunks.length === diff.hunks.length &&
      previous.diff.hunks.every((line, i) => line === diff.hunks[i])
    ) {
      this.whole = previous.whole;
      this.near = previous.near;
      this.docs = previous.docs;
    }
  }

  // The diff with a few unchanged lines around each change: what a message quotes.
  get changes(): DiffLine[] {
    this.near ??= diffLinesFromHunks(this.diff.hunks);
    return this.near;
  }

  setWhole(lines: DiffLine[]): void {
    this.whole = lines;
    this.docs.clear();
  }

  doc(split: boolean): Doc {
    let doc = this.docs.get(split);
    if (!doc) {
      doc = buildDoc(this.whole ?? this.changes, split);
      this.docs.set(split, doc);
    }
    return doc;
  }
}

// ── the window ───────────────────────────────────────────────────────────────────────

const WORDS = { A: "new", M: "edited", D: "deleted" } as const;
const STATUS = { A: { green: true }, M: { dim: true }, D: { red: true } } as const;
const SCOPES: { id: ReviewScope; label: string }[] = [
  { id: "session", label: "whole session" },
  { id: "last-turn", label: "last prompt" },
];
// Mission Control takes ctrl with the up and down arrows on macOS.
const CHANGE_KEYS = process.platform === "darwin" ? "alt+↑↓" : "ctrl+↑↓";
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const contains = (r: Rect | undefined, x: number, y: number) =>
  r !== undefined && x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height;

// Keeps the end of a path, which names the file.
function pathTail(path: string, width: number): string {
  if (stringWidth(path) <= width) return path;
  let cut = path;
  while (cut && stringWidth(cut) > width - 1) cut = cut.slice(1);
  return `…${cut}`;
}

interface Top {
  row: number;
  sub: number;
}
type Painter = (b: ScreenBuffer, x: number, y: number, width: number) => void;

export class DiffReview {
  visible = false;
  private editing: { editor: Editor; target: Omit<ReviewNote, "text"> } | undefined;
  private pendingScope: { scope: ReviewScope; files: readonly CheckpointDiffFile[] } | undefined;
  private scopeRequest = 0;
  private scope: ReviewScope = "session";
  private files = new Map<ReviewScope, ReviewFile[]>();
  private list: ReviewFile[] = [];
  private filter = "";
  private filtering = false;
  private file = 0;
  private cursor = 0;
  private anchor: number | undefined;
  private wholeFile = false;
  // Side by side was asked for; it shows only while the window is wide enough.
  private wantSplit = false;
  private split = false;
  // Undefined until the cursor's place is known; then it is put a third of the way down.
  private top: Top | undefined;
  private follow = true;
  private notes: ReviewNote[] = [];
  private confirmRevert: ReviewFile | undefined;
  private message: string | undefined;
  private body: Rect = { x: 0, y: 0, width: 0, height: 0 };
  private listRect: Rect | undefined;
  private listRows: { y: number; file: number }[] = [];
  private listTop = 0;
  private titleY = -1;
  // The window's width as last drawn.
  private frameWidth = Number.POSITIVE_INFINITY;
  // The file last in view, for a list that comes back after an empty one.
  private lastPath: string | undefined;
  // Where each visible row is, for the mouse.
  private shown: number[] = [];
  private code = new WeakMap<DiffLine, Map<string, string[]>>();
  private revisions = new Map<boolean, RevisionColors>();
  private syntaxUntil = 0;
  private palette = paletteName();
  // Notes under the row they are about, for the document they were placed in.
  private placed:
    | { doc: Doc; notes: readonly ReviewNote[]; at: Map<number, ReviewNote[]>; loose: ReviewNote[] }
    | undefined;
  private aimed: { key: string; doc: Doc; note: Omit<ReviewNote, "text"> } | undefined;

  constructor(
    private source: ReviewSource,
    private kit: ReviewKit,
  ) {}

  get session(): string {
    return this.source.session;
  }

  get unsent(): number {
    return this.notes.length;
  }

  get draft(): Editor | undefined {
    return this.editing?.editor;
  }

  open(files: readonly CheckpointDiffFile[], lastTurnFiles?: readonly CheckpointDiffFile[]): void {
    this.visible = true;
    this.message = undefined;
    if (lastTurnFiles?.length) {
      this.store("session", files);
      this.setScope("last-turn", lastTurnFiles);
    } else this.setScope("session", files);
  }

  // The files changed on disk (a run ended, a revert): the place and messages stay.
  refresh(files: readonly CheckpointDiffFile[]): void {
    if (!this.visible) return;
    if (this.scope === "session") this.setScope("session", files);
    else {
      this.store("session", files);
      void this.loadScope("last-turn");
    }
  }

  private store(scope: ReviewScope, files: readonly CheckpointDiffFile[]): void {
    const before = new Map((this.files.get(scope) ?? []).map((file) => [file.path, file]));
    this.files.set(
      scope,
      files.map((file) => new ReviewFile(file, before.get(file.path))),
    );
  }

  private setScope(scope: ReviewScope, files?: readonly CheckpointDiffFile[]): void {
    this.scopeRequest++;
    this.confirmRevert = undefined;
    // Keep the quoted file visible until the editor closes, even if it disappears on disk.
    if (this.editing && files) {
      this.pendingScope = { scope, files };
      return;
    }
    this.keepingPlace(() => {
      this.scope = scope;
      if (files) this.store(scope, files);
      this.updateList();
    });
    this.load();
    this.kit.render();
  }

  private async loadScope(scope: ReviewScope): Promise<void> {
    this.pendingScope = undefined;
    const request = ++this.scopeRequest;
    try {
      const files = await this.source.files(scope);
      if (request === this.scopeRequest && this.visible) this.setScope(scope, files);
    } catch (error) {
      if (request !== this.scopeRequest || !this.visible) return;
      this.say(`could not read the changes: ${error instanceof Error ? error.message : error}`);
    }
  }

  private updateList(): void {
    const all = this.files.get(this.scope) ?? [];
    const query = this.filter.toLowerCase();
    this.list = query ? all.filter((file) => file.path.toLowerCase().includes(query)) : all;
  }

  private setFilter(text: string): void {
    this.confirmRevert = undefined;
    const current = this.current;
    this.filter = sanitizeUntrusted(text)
      .replace(/[\r\n\t]/g, " ")
      .slice(0, 512);
    this.updateList();
    const index = current ? this.list.indexOf(current) : -1;
    if (index === -1) this.openFile(0);
    else this.file = index;
  }

  private get current(): ReviewFile | undefined {
    return this.list[this.file];
  }

  private get doc(): Doc {
    return this.current?.doc(this.split) ?? { rows: [], blocks: [] };
  }

  private say(text: string): void {
    this.message = text;
    this.kit.render();
  }

  // Reads the file in view whole, then the next one, so moving on does not wait.
  private load(): void {
    const scope = this.scope;
    const list = this.list;
    const read = async (file: ReviewFile | undefined): Promise<void> => {
      if (!file || file.whole || file.loading || file.binary) return;
      file.loading = true;
      const whole = await this.source.whole(file.path, scope).catch(() => undefined);
      file.loading = false;
      const lines = whole ? diffLinesFromHunks(whole.hunks) : [];
      if (lines.length === 0) return;
      if (this.current === file) this.keepingPlace(() => file.setWhole(lines));
      else file.setWhole(lines);
      this.kit.render();
    };
    const at = this.file;
    void read(list[at]).then(() => {
      if (this.visible && this.file === at && this.list === list) return read(list[at + 1]);
    });
  }

  // Runs a change of what is shown, then finds the cursor's line again and leaves it on
  // the same row of the screen.
  private keepingPlace(change: () => void): void {
    const path = this.current?.path ?? this.lastPath;
    const rows = this.doc.rows;
    const line = linesOf(rows[this.cursor]).at(-1);
    const held = this.anchor === undefined ? undefined : linesOf(rows[this.anchor]).at(-1);
    const offset = this.top ? this.distance(this.top, this.cursor, this.body.height) : undefined;
    change();
    const file = this.list.findIndex((item) => item.path === path);
    if (file === -1) {
      this.openFile(Math.min(this.file, this.list.length - 1));
      return;
    }
    this.file = file;
    const find = (wanted: DiffLine | undefined) =>
      wanted
        ? this.doc.rows.findIndex((row) => linesOf(row).some((own) => sameLine(own, wanted)))
        : -1;
    const at = find(line);
    if (at === -1) {
      this.openFile(file);
      return;
    }
    this.cursor = at;
    const anchor = find(held);
    this.anchor = anchor === -1 ? undefined : anchor;
    this.top = offset === undefined ? undefined : this.back(at, offset);
  }

  private openFile(index: number): void {
    this.file = Math.max(0, Math.min(this.list.length - 1, index));
    this.anchor = undefined;
    this.wholeFile = false;
    this.lastPath = this.current?.path ?? this.lastPath;
    this.cursor = this.doc.blocks[0]?.from ?? 0;
    this.top = undefined;
    this.follow = true;
    this.load();
  }

  // ── what a message is about ──

  private target(): { from: number; to: number } {
    const { rows, blocks } = this.doc;
    if (this.anchor !== undefined)
      return {
        from: Math.min(this.cursor, this.anchor),
        to: Math.max(this.cursor, this.anchor),
      };
    return blocks[rows[this.cursor]?.block ?? -1] ?? { from: this.cursor, to: this.cursor };
  }

  private get aboutFile(): boolean {
    return this.wholeFile || this.doc.rows.length === 0;
  }

  private aim(): Omit<ReviewNote, "text"> | undefined {
    const file = this.current;
    if (!file) return undefined;
    const doc = this.doc;
    const { from, to } = this.target();
    const key = this.aboutFile ? "file" : `${from}:${to}`;
    if (this.aimed?.key === key && this.aimed.doc === doc) return this.aimed.note;
    let note: Omit<ReviewNote, "text">;
    if (this.aboutFile)
      note = {
        path: file.path,
        where: `${file.path} (whole file)`,
        quote: file.changes,
        whole: true,
      };
    else {
      const quote = inPatchOrder(doc.rows.slice(from, to + 1).flatMap(linesOf));
      const after = linesOf(doc.rows[to]).at(-1);
      note = {
        path: file.path,
        where: `${file.path}${lineSpan(quote)}`,
        quote,
        whole: false,
        ...(after ? { after } : {}),
      };
    }
    this.aimed = { key, doc, note };
    return note;
  }

  private noteHere(): ReviewNote | undefined {
    const where = this.aim()?.where;
    return this.notes.find((note) => note.where === where);
  }

  private place(): NonNullable<DiffReview["placed"]> {
    const doc = this.doc;
    if (this.placed?.doc === doc && this.placed.notes === this.notes) return this.placed;
    const at = new Map<number, ReviewNote[]>();
    const loose: ReviewNote[] = [];
    for (const note of this.notes) {
      if (note.path !== this.current?.path) continue;
      const after = note.after;
      const row = after
        ? doc.rows.findIndex((own) => linesOf(own).some((line) => sameLine(line, after)))
        : -1;
      // About the whole file, or about lines that have changed since: under the file's name.
      if (row === -1) loose.push(note);
      else at.set(row, [...(at.get(row) ?? []), note]);
    }
    this.placed = { doc, notes: this.notes, at, loose };
    return this.placed;
  }

  // The message box opens under the lines it is about, or under the cursor when their end
  // is too far down to show without leaving the place being read.
  private draftRow(): number {
    if (!this.draft || this.aboutFile) return -1;
    const { to } = this.target();
    return to - this.cursor < this.body.height / 2 ? to : this.cursor;
  }

  // ── layout: only the rows asked for ──

  private codeRows(line: DiffLine | undefined, old: boolean, width: number): string[] {
    if (!line) return [""];
    const { depth } = this.kit.theme();
    const key = `${depth}${old}${width}`;
    let kept = this.code.get(line);
    if (!kept) {
      kept = new Map();
      this.code.set(line, kept);
    }
    let rows = kept.get(key);
    if (!rows) {
      const file = this.current;
      let body: string | undefined;
      if (file?.language && depth !== "none") {
        const lines = file.whole ?? file.changes;
        const before = old || line.kind === "del";
        let revision = this.revisions.get(before);
        if (revision?.lines !== lines) {
          revision = new RevisionColors(lines, before);
          this.revisions.set(before, revision);
          revision.advance(file.language, depth);
        }
        while (!revision.colors.has(line) && !revision.done) {
          this.syntaxUntil ||= performance.now() + 6;
          if (performance.now() >= this.syntaxUntil) {
            this.kit.render();
            return this.wrapCode(line, old, width);
          }
          revision.advance(file.language, depth);
        }
        body = revision.colors.get(line);
      }
      rows = this.wrapCode(line, old, width, body);
      kept.set(key, rows);
    }
    return rows;
  }

  private wrapCode(line: DiffLine, old: boolean, width: number, code?: string): string[] {
    const { depth } = this.kit.theme();
    const number = String((old ? line.oldLineNumber : undefined) ?? line.lineNumber ?? "");
    const sign = line.kind === "add" ? "+" : line.kind === "del" ? "−" : " ";
    const style = line.kind === "add" ? { green: true } : line.kind === "del" ? { red: true } : {};
    const cut = line.text.length > LINE_MAX;
    const body = code ?? styleText(sourceText(line), style, depth);
    const numberStyle = line.kind === "context" ? { dim: true } : style;
    const rows = wrapText(body, Math.max(8, width - 8)).map((chunk, i) => {
      const gutter = styleText((i === 0 ? number : "").padStart(5), numberStyle, depth);
      return `${gutter} ${styleText(i === 0 ? sign : " ", style, depth)} ${chunk}`;
    });
    if (cut)
      rows.push(
        `        ${styleText(`… ${line.text.length - LINE_MAX} more characters`, { dim: true }, depth)}`,
      );
    return rows;
  }

  private sides(row: Row, width: number): { left: string[]; right: string[] } {
    if (!this.split) return { left: this.codeRows(row.line, false, width - 2), right: [] };
    const half = Math.floor((width - 3) / 2);
    return {
      left: this.codeRows(row.left, true, half - 1),
      right: this.codeRows(row.right, false, half - 1),
    };
  }

  private noteRows(note: ReviewNote): string[] {
    return wrapText(sanitizeUntrusted(note.text), Math.max(10, this.body.width - 16));
  }

  private draftLines(): { rows: string[]; first: number } {
    const depth = this.kit.theme().depth;
    const all = (this.draft?.render(Math.max(10, this.body.width - 12), depth) ?? []).map((row) =>
      row.slice(2),
    );
    const caret = all.findIndex((row) => row.includes(BLOCK_CURSOR_ON));
    return { rows: all, first: Math.max(0, caret - DRAFT_ROWS + 1) };
  }

  private draftHeight(): number {
    return Math.min(DRAFT_ROWS, this.draftLines().rows.length) + 2;
  }

  private height(index: number): number {
    const row = this.doc.rows[index];
    if (!row) return 0;
    if (row.gap) return 1;
    const { left, right } = this.sides(row, this.body.width);
    let rows = Math.max(left.length, right.length);
    const editing = this.draft ? this.noteHere() : undefined;
    for (const note of this.place().at.get(index) ?? [])
      if (note !== editing) rows += this.noteRows(note).length;
    if (index === this.draftRow()) rows += this.draftHeight();
    return rows;
  }

  // The place `rows` screen rows above the start of a row of the file.
  private back(index: number, rows: number): Top {
    let left = rows;
    let at = index;
    while (left > 0 && at > 0) {
      const height = this.height(--at);
      if (height >= left) return { row: at, sub: height - left };
      left -= height;
    }
    return { row: at, sub: 0 };
  }

  // Screen rows from a place down to the start of a row; undefined above it or past `limit`.
  private distance(top: Top, index: number, limit: number): number | undefined {
    if (index < top.row) return undefined;
    let rows = -top.sub;
    for (let at = top.row; at < index; at++) {
      rows += this.height(at);
      if (rows > limit) return undefined;
    }
    return rows;
  }

  private scroll(rows: number): void {
    const top = this.top ?? { row: 0, sub: 0 };
    let [row, sub] = [top.row, top.sub + rows];
    while (sub < 0 && row > 0) sub += this.height(--row);
    const last = this.doc.rows.length - 1;
    while (row < last && sub >= this.height(row)) sub -= this.height(row++);
    this.top = { row, sub: Math.max(0, sub) };
    this.follow = false;
  }

  // Puts the cursor (and the message box) in view, and never shows blank rows past the end.
  private settle(): void {
    const h = this.body.height;
    const { rows } = this.doc;
    if (h <= 0 || rows.length === 0) return;
    if (this.follow) {
      const pad = Math.min(3, Math.floor(h / 4));
      const draft = this.draftRow();
      let need = this.height(this.cursor);
      for (let at = this.cursor + 1; at <= draft; at++) need += this.height(at);
      const above = this.top && this.cursor < this.top.row && this.top.row - this.cursor <= pad;
      const offset = this.top && this.distance(this.top, this.cursor, h);
      // A jump lands a third of the way down, with the code before and after it in view.
      if (offset === undefined && !above) this.top = this.back(this.cursor, Math.floor(h / 3));
      else if (offset === undefined || offset < pad) this.top = this.back(this.cursor, pad);
      const now = this.distance(this.top as Top, this.cursor, Number.POSITIVE_INFINITY) ?? 0;
      const below = draft >= 0 ? 0 : pad;
      if (now + need > h - below) this.top = this.back(this.cursor, Math.max(0, h - below - need));
    }
    const end = this.back(rows.length, h);
    const top = this.top ?? end;
    if (top.row > end.row || (top.row === end.row && top.sub > end.sub)) this.top = end;
  }

  // ── drawing ──

  private counts(file: { added: number; removed: number }, binary = false): string {
    const { depth } = this.kit.theme();
    if (binary) return styleText("binary", { dim: true }, depth);
    return [
      file.added || !file.removed ? styleText(`+${file.added}`, { green: true }, depth) : "",
      file.removed ? styleText(`−${file.removed}`, { red: true }, depth) : "",
    ]
      .filter(Boolean)
      .join(" ");
  }

  draw(f: Frame, rect: Rect): void {
    const t = this.kit.theme();
    const { depth } = t;
    const faint = (text: string) => styleText(text, { dim: true }, depth);
    const accent = (text: string) => styleText(text, { accent: true }, depth);
    f.float({
      rect,
      z: 2,
      paint: (b, r) => {
        if (this.palette !== paletteName()) {
          this.palette = paletteName();
          this.revisions.clear();
          this.code = new WeakMap();
        }
        this.syntaxUntil = 0;
        f.cursor = undefined;
        f.region(r, "review");
        this.kit.frame(b, r, t.frame);
        const inner = { x: r.x + 2, y: r.y + 1, width: r.width - 4, height: r.height - 2 };
        const list = this.list;
        this.frameWidth = r.width;

        const tabs = SCOPES.map(({ id, label }) =>
          id === this.scope ? styleText(label, { bold: true }, depth) : faint(label),
        ).join(faint(" │ "));
        const total = {
          added: list.reduce((sum, file) => sum + file.diff.added, 0),
          removed: list.reduce((sum, file) => sum + file.diff.removed, 0),
        };
        const waiting = this.notes.length;
        const right = [
          ...(waiting ? [`${accent(plural(waiting, "message"))}${faint(" to send")}`] : []),
          `${plural(list.length, "file")} ${this.counts(total)}`,
        ].join(faint(" · "));
        const rightWidth = stringWidth(stripAnsi(right));
        const title = `${styleText("/diff", { accent: true, bold: true }, depth)}  ${tabs}`;
        const x = this.kit.ansi(b, inner.x, inner.y, title);
        const room = inner.x + inner.width - rightWidth - x - 5;
        const prompt = this.scope === "last-turn" ? this.source.lastPrompt() : undefined;
        if (prompt && room > 12) {
          const words = sanitizeUntrusted(prompt).replace(/\s+/g, " ").trim();
          this.kit.ansi(b, x + 2, inner.y, faint(truncateToWidth(`“${words}”`, room)));
        }
        if (x + rightWidth + 1 < inner.x + inner.width)
          this.kit.ansi(b, inner.x + inner.width - rightWidth, inner.y, right);

        if (this.filtering || this.filter) {
          const totalFiles = this.files.get(this.scope)?.length ?? 0;
          const label = `filter ${list.length}/${totalFiles}  `;
          const query = pathTail(this.filter, Math.max(1, inner.width - label.length - 1));
          const cursor = this.filtering ? "▏" : "";
          b.text(inner.x, inner.y + 1, label + query + cursor, this.kit.style(t.accent));
        }
        const area = { x: inner.x, y: inner.y + 2, width: inner.width, height: inner.height - 4 };
        this.drawKeys(b, inner.x, r.y + r.height - 2, inner.width);
        this.listRect = undefined;
        this.shown = [];
        const split = this.wantSplit && r.width >= SPLIT_MIN_WIDTH;
        if (split !== this.split)
          this.keepingPlace(() => {
            this.split = split;
          });
        const file = this.current;
        if (!file) {
          const words = this.filter
            ? "No matching files."
            : this.scope === "last-turn"
              ? "The last prompt changed no files."
              : "No changes yet.";
          b.text(area.x, area.y, words, this.kit.style(t.faint));
          return;
        }
        if (!this.split && r.width >= LIST_MIN_WIDTH) {
          const longest = Math.max(
            ...list.map(
              (item) =>
                stringWidth(basename(item.path)) +
                stringWidth(stripAnsi(this.counts(item.diff, item.binary))) +
                12,
            ),
          );
          const width = Math.min(44, Math.floor(area.width * 0.34), Math.max(26, longest));
          this.listRect = { x: area.x - 1, y: area.y, width, height: area.height };
          this.drawList(b, this.listRect);
          for (let y = area.y; y < area.y + area.height; y++)
            b.text(area.x + width, y, "│", this.kit.style(t.faint));
          area.x += width + 2;
          area.width -= width + 2;
        }
        this.drawFile(f, b, area, file);
      },
    });
  }

  private drawFile(f: Frame, b: ScreenBuffer, area: Rect, file: ReviewFile): void {
    const t = this.kit.theme();
    const { depth } = t;
    const doc = this.doc;
    const block = doc.rows[this.cursor]?.block ?? -1;
    const spot = this.wholeFile
      ? "whole file selected"
      : [
          ...(this.listRect ? [] : [`file ${this.file + 1} of ${this.list.length}`]),
          ...(doc.blocks.length > 0
            ? [
                block >= 0
                  ? `change ${block + 1} of ${doc.blocks.length}`
                  : plural(doc.blocks.length, "change"),
              ]
            : []),
        ].join(" · ");
    const facts = `  ${styleText(WORDS[file.status], STATUS[file.status], depth)}  ${this.counts(file.diff, file.binary)}`;
    const room = area.width - stringWidth(stripAnsi(facts)) - stringWidth(spot) - 3;
    const name = styleText(pathTail(sanitizeUntrusted(file.path), room), { bold: true }, depth);
    this.titleY = area.y;
    this.kit.ansi(b, area.x, area.y, `${name}${facts}`);
    b.text(
      area.x + area.width - stringWidth(spot),
      area.y,
      spot,
      this.kit.style(this.wholeFile ? t.accent : t.faint),
    );

    this.body = { x: area.x, y: area.y + 2, width: area.width - 1, height: area.height - 2 };
    const body = this.body;
    const editing = this.draft ? this.noteHere() : undefined;
    // Messages about the whole file stay under its name while the file scrolls below.
    const pinned = this.place()
      .loose.filter((note) => note !== editing)
      .flatMap((note) => this.notePainters(note));
    if (this.draft && this.aboutFile) pinned.push(...this.draftPainters(f));
    const fit = pinned.slice(Math.max(0, pinned.length - Math.max(0, body.height - 4)));
    for (const [i, paint] of fit.entries()) paint(b, body.x, body.y + i, body.width);
    if (fit.length > 0) {
      body.y += fit.length + 1;
      body.height -= fit.length + 1;
    }
    if (body.height <= 0) return;
    if (doc.rows.length === 0) {
      const words = file.binary
        ? "A binary file: there are no lines to show. A message is about the whole file."
        : "No lines to show: the file is empty or only its mode changed.";
      b.text(body.x, body.y, truncateToWidth(words, body.width), this.kit.style(t.faint));
      return;
    }

    this.settle();
    const top = this.top ?? { row: 0, sub: 0 };
    b.pushClip(body);
    let y = body.y - top.sub;
    for (let at = top.row; at < doc.rows.length && y < body.y + body.height; at++)
      for (const paint of this.rowPainters(at, f)) {
        if (y >= body.y && y < body.y + body.height) {
          this.shown[y - body.y] = at;
          paint(b, body.x, y, body.width);
        }
        y++;
      }
    b.popClip();
    const thumb = scrollbarThumb(doc.rows.length, top.row, body.height, body.height);
    if (doc.rows.length > body.height)
      for (let i = 0; i < thumb.size; i++)
        b.text(body.x + body.width, body.y + thumb.start + i, "┃", this.kit.style(t.faint));
  }

  private rowPainters(index: number, f: Frame): Painter[] {
    const row = this.doc.rows[index] as Row;
    const t = this.kit.theme();
    if (row.gap)
      return [(b, x, y) => void this.kit.ansi(b, x + 6, y, styleText("⋮", { dim: true }, t.depth))];
    const { from, to } = this.target();
    const aimed = this.wholeFile || (index >= from && index <= to);
    const here = !this.wholeFile && index === this.cursor;
    const { left, right } = this.sides(row, this.body.width);
    const half = Math.floor((this.body.width - 3) / 2);
    const addTint = this.kit.style(t.diffAdd);
    const delTint = this.kit.style(t.diffDel);
    const unified = row.line !== undefined;
    const leftTint = unified
      ? row.line?.kind === "add"
        ? addTint
        : row.line?.kind === "del"
          ? delTint
          : 0
      : row.left?.kind === "del"
        ? delTint
        : 0;
    const rightTint = unified ? 0 : row.right?.kind === "add" ? addTint : 0;
    // A changed row already carries its own tint; the pointer still marks the cursor.
    const band = here && !leftTint && !rightTint ? userBandOpen(t.depth) : "";
    const out: Painter[] = [];
    for (let k = 0; k < Math.max(left.length, right.length); k++)
      out.push((b, x, y, width) => {
        if (band) this.kit.ansi(b, x, y, `${band}${" ".repeat(width)}\u001b[0m`);
        const bandBase = band ? b.style(x, y) : 0;
        const leftBase = bandBase || leftTint;
        const rightBase = bandBase || rightTint;
        if (!band && leftTint)
          b.fill({ x, y, width: this.split ? half + 2 : width, height: 1 }, leftTint);
        if (!band && rightTint)
          b.fill(
            { x: x + half + 3, y, width: Math.max(0, width - half - 3), height: 1 },
            rightTint,
          );
        const mark = here && k === 0 ? "❯" : aimed ? "▎" : "";
        if (mark) b.text(x, y, mark, b.table.with(leftBase, t.accent));
        this.kit.ansi(b, x + 2, y, left[k] ?? "", leftBase);
        if (!this.split) return;
        b.text(x + 2 + half, y, "│", b.table.with(bandBase, t.faint));
        this.kit.ansi(b, x + 3 + half, y, right[k] ?? "", rightBase);
      });
    const editing = this.draft ? this.noteHere() : undefined;
    for (const note of this.place().at.get(index) ?? [])
      if (note !== editing) out.push(...this.notePainters(note));
    if (index === this.draftRow()) out.push(...this.draftPainters(f));
    return out;
  }

  private notePainters(note: ReviewNote): Painter[] {
    const { depth } = this.kit.theme();
    return this.noteRows(note).map((row, i) => (b, x, y, width) => {
      if (i === 0) this.kit.ansi(b, x + 9, y, styleText("↳", { accent: true }, depth));
      const fill = Math.max(1, width - 13 - stringWidth(row));
      this.kit.ansi(b, x + 11, y, userBand(` ${row}`, fill, depth));
    });
  }

  private draftPainters(f: Frame): Painter[] {
    const editor = this.draft as Editor;
    const t = this.kit.theme();
    const { rows, first } = this.draftLines();
    const shown = rows.slice(first, first + DRAFT_ROWS);
    const height = shown.length + 2;
    const where = this.aim()?.where ?? "";
    const to = styleText("to mu", { accent: true, bold: true }, t.depth);
    return Array.from({ length: height }, (_, i) => (b, x, y, width) => {
      const box = { x: x + 9, y: y - i, width: width - 10, height };
      // Each row draws its own slice, so a box half scrolled out still reads right.
      b.pushClip({ ...box, y, height: 1 });
      this.kit.frame(b, box, t.frame, {
        topLeft: `${to} · ${pathTail(where, Math.max(8, box.width - 18))}`,
      });
      const row = shown[i - 1];
      if (row !== undefined) {
        const inside = { x: box.x + 2, y: box.y + 1, width: box.width - 4, height: shown.length };
        this.kit.ansi(b, inside.x, y, row);
        const caret = row.indexOf(BLOCK_CURSOR_ON);
        if (caret >= 0) f.cursor = { x: inside.x + stringWidth(row.slice(0, caret)), y };
        if (i === shown.length) this.kit.draft(editor, rows, first, inside);
      }
      b.popClip();
    });
  }

  private drawList(b: ScreenBuffer, r: Rect): void {
    const t = this.kit.theme();
    const rows: { head?: string; file?: number }[] = [];
    let dir: string | undefined;
    this.list.forEach((file, i) => {
      const own = dirname(file.path);
      if (own !== dir) rows.push({ head: `${own}/` });
      dir = own;
      rows.push({ file: i });
    });
    const at = rows.findIndex((row) => row.file === this.file);
    if (this.follow) {
      // The folder's name stays in view above its first file.
      const from = rows[at - 1]?.head !== undefined ? at - 1 : at;
      this.listTop = Math.max(Math.min(this.listTop, from), at - r.height + 1);
    }
    this.listTop = Math.max(0, Math.min(rows.length - r.height, this.listTop));
    this.listRows = [];
    rows.slice(this.listTop, this.listTop + r.height).forEach((row, i) => {
      const y = r.y + i;
      if (row.head !== undefined) {
        b.text(r.x + 1, y, pathTail(row.head, r.width - 2), this.kit.style(t.faint));
        return;
      }
      const index = row.file as number;
      const file = this.list[index] as ReviewFile;
      this.listRows.push({ y, file: index });
      const chosen = index === this.file;
      const notes = this.notes.filter((note) => note.path === file.path).length;
      const count = this.counts(file.diff, file.binary);
      const right = notes
        ? `${styleText(`↳${notes}`, { accent: true }, t.depth)}  ${count}`
        : count;
      const base = chosen ? this.kit.style(t.highlight) : 0;
      if (chosen) b.fill({ x: r.x, y, width: r.width, height: 1 }, base);
      // On the highlight every part takes its text colour.
      const plain = (text: string) => (chosen ? stripAnsi(text) : text);
      const rightWidth = stringWidth(stripAnsi(right));
      const status = styleText(file.status, STATUS[file.status], t.depth);
      this.kit.ansi(b, r.x + 1, y, plain(status), base);
      const name = sanitizeUntrusted(basename(file.path));
      b.text(
        r.x + 3,
        y,
        truncateToWidth(name, r.width - 6 - rightWidth),
        b.table.with(base, { bold: true }),
      );
      this.kit.ansi(b, r.x + r.width - 1 - rightWidth, y, plain(right), base);
    });
  }

  private drawKeys(b: ScreenBuffer, x: number, y: number, width: number): void {
    const t = this.kit.theme();
    const text = this.message ?? (this.confirmRevert ? this.revertWords() : this.keys(width));
    const warn = this.message !== undefined || this.confirmRevert !== undefined;
    b.text(x, y, truncateToWidth(text, width), this.kit.style(warn ? t.err : t.faint));
  }

  private revertWords(): string {
    return `del again puts ${basename(this.current?.path ?? "")} back as it was before the session`;
  }

  private keys(width: number): string {
    if (this.filtering) return "↑↓ file · enter apply · ctrl+u reset · esc clear";
    const send = this.source.busy() ? "queue" : "send";
    if (this.draft) {
      const here = this.noteHere();
      const kept = this.notes.filter((note) => note !== here).length;
      return [
        kept ? `enter ${send} all ${kept + 1}` : `enter ${send}`,
        "tab keep and go on",
        "shift+enter new line",
        "esc discard",
      ].join(" · ");
    }
    // Narrow, the least needed go first; how to write, send and leave always show.
    const hints: [string, number][] = [
      [this.wholeFile ? "type to message mu about this file" : "type to message mu", 9],
      ...(this.notes.length > 0
        ? [[`enter ${send} ${plural(this.notes.length, "message")}`, 9] as [string, number]]
        : []),
      ...(this.anchor !== undefined ? [["ctrl+c copy", 8] as [string, number]] : []),
      [`${CHANGE_KEYS} change`, 7],
      ["←→ file", 8],
      ["ctrl+f filter", 8],
      [`space ${this.wholeFile ? "unselect" : "select"} file`, 6],
      ["shift+↑↓ select lines", 2],
      [`tab ${this.scope === "session" ? "last prompt" : "whole session"}`, 5],
      [`ctrl+l ${this.split ? "one column" : "side by side"}`, 3],
      ...(this.scope === "session" ? [["del revert file", 4] as [string, number]] : []),
      [this.filter ? "esc clear filter" : "esc close", 10],
    ];
    const line = () => hints.map(([text]) => text).join(" · ");
    while (stringWidth(line()) > width && hints.length > 2)
      hints.splice(hints.indexOf(hints.reduce((low, hint) => (hint[1] < low[1] ? hint : low))), 1);
    return line();
  }

  // ── acting ──

  private moveTo(index: number, by: 1 | -1): boolean {
    const { rows } = this.doc;
    let at = Math.max(0, Math.min(rows.length - 1, index));
    while (rows[at]?.gap) at += by;
    if (!rows[at]) return false;
    this.cursor = at;
    return true;
  }

  private toChange(by: 1 | -1): void {
    const { rows, blocks } = this.doc;
    const own = rows[this.cursor]?.block ?? -1;
    this.anchor = undefined;
    const next =
      own >= 0
        ? blocks[own + by]
        : by > 0
          ? blocks.find((block) => block.from > this.cursor)
          : blocks.findLast((block) => block.to < this.cursor);
    if (next) this.cursor = next.from;
  }

  private keepDraft(): void {
    if (!this.editing) return;
    const { target: here, editor } = this.editing;
    const text = editor.text.trim();
    this.editing = undefined;
    const others = this.notes.filter((note) => note.where !== here.where);
    this.notes = text ? [...others, { ...here, text }] : others;
    this.anchor = undefined;
  }

  private startDraft(text: string): void {
    const here = this.aim();
    if (!here) return;
    this.confirmRevert = undefined;
    const editor = new Editor();
    const kept = this.noteHere();
    this.editing = { editor, target: kept ?? here };
    if (kept) editor.setText(kept.text);
    if (text) editor.insert(text);
  }

  private sendNotes(): void {
    if (this.draft) this.keepDraft();
    this.wholeFile = false;
    if (this.notes.length === 0) return;
    if (!this.source.send(formatReview(this.notes))) {
      this.say("not sent: mu is not taking messages right now");
      return;
    }
    this.notes = [];
    this.close();
  }

  private async revert(): Promise<void> {
    const file = this.current;
    if (!file) return;
    const problem = await this.source
      .revert(file.path)
      .catch((error: unknown) => (error instanceof Error ? error.message : String(error)));
    if (problem) {
      this.say(`could not revert ${file.path}: ${problem}`);
      return;
    }
    this.notes = this.notes.filter((note) => note.path !== file.path);
    await this.loadScope("session");
  }

  // Closes the window; kept messages wait for the next time it opens.
  close(): void {
    this.editing = undefined;
    this.pendingScope = undefined;
    this.filter = "";
    this.filtering = false;
    this.anchor = undefined;
    this.wholeFile = false;
    this.visible = false;
  }

  private copyLines(): boolean {
    if (this.anchor === undefined && !this.wholeFile) return false;
    const lines = (this.aim()?.quote ?? []).filter((line) => line.kind !== "gap");
    // The code as it is now; lines taken out only when there is nothing else.
    const now = lines.filter((line) => line.kind !== "del");
    this.kit.copy((now.length > 0 ? now : lines).map((line) => line.text).join("\n"));
    return true;
  }

  key(k: Key): void {
    this.message = undefined;
    this.follow = true;
    if (this.filtering) this.filterKey(k);
    else if (this.draft) {
      this.draftKey(k, this.draft);
      if (!this.editing && this.pendingScope) {
        const { scope, files } = this.pendingScope;
        this.pendingScope = undefined;
        this.setScope(scope, files);
      }
    } else this.reviewKey(k);
    this.kit.render();
  }

  private draftKey(k: Key, editor: Editor): void {
    const word = k.ctrl || k.alt;
    if (k.name === "escape" || (k.ctrl && k.name === "c")) this.editing = undefined;
    else if (k.name === "return") {
      const slashes = /\\*$/.exec(editor.textBeforeCursor)?.[0].length ?? 0;
      if (k.shift || word) editor.newline();
      else if (slashes % 2 === 1) {
        editor.backspace();
        editor.newline();
      } else this.sendNotes();
    } else if (k.name === "tab" && !k.shift) {
      const about = this.wholeFile;
      this.keepDraft();
      this.wholeFile = false;
      // After a message about a whole file, the next thing to read is the next file.
      if (about) this.openFile(this.file + 1);
      else this.toChange(1);
    } else if (k.name === "backspace") {
      if (editor.isEmpty) this.keepDraft();
      else if (k.alt) editor.deleteWordBefore();
      else editor.backspace();
    } else if (k.name === "left" || k.name === "right") {
      if (word) editor.moveWord(k.name);
      else editor.move(k.name);
    } else if (k.name === "up" || k.name === "down" || k.name === "home" || k.name === "end")
      editor.move(k.name);
    else if (k.ctrl && k.name === "j") editor.newline();
    else if (k.ctrl && k.name === "a") editor.move("home");
    else if (k.ctrl && k.name === "e") editor.move("end");
    else if (k.ctrl && k.name === "w") editor.deleteWordBefore();
    else if (k.ctrl && k.name === "u") editor.deleteToLineStart();
    else if (k.ctrl && k.name === "k") editor.deleteToLineEnd();
    else if (k.text && !word) editor.insert(k.text);
  }

  private filterKey(k: Key): void {
    if (k.name === "escape" || (k.ctrl && k.name === "c")) {
      this.filtering = false;
      this.setFilter("");
    } else if (k.name === "return" || (k.ctrl && k.name === "f")) {
      this.filtering = false;
    } else if (k.name === "up" || k.name === "down") {
      const next = this.file + (k.name === "up" ? -1 : 1);
      if (this.list[next]) this.openFile(next);
    } else if (k.name === "backspace") this.setFilter([...this.filter].slice(0, -1).join(""));
    else if (k.ctrl && k.name === "u") this.setFilter("");
    else if (k.text && !k.ctrl && !k.alt) this.setFilter(this.filter + k.text);
  }

  private reviewKey(k: Key): void {
    const armed = this.confirmRevert;
    this.confirmRevert = undefined;
    const about = this.wholeFile;
    if (k.ctrl && k.name === "f") {
      this.filtering = true;
      return;
    }
    if (k.name === "space" && !k.ctrl && !k.alt) {
      if (this.doc.rows.length === 0) return;
      this.wholeFile = !about;
      this.anchor = undefined;
      return;
    }
    switch (k.name) {
      case "up":
      case "down": {
        const by = k.name === "up" ? -1 : 1;
        this.wholeFile = false;
        if (k.ctrl || k.alt) this.toChange(by);
        else if (k.shift) {
          // The first shift+arrow takes the cursor's line alone; the next ones extend it.
          if (this.anchor === undefined) this.anchor = this.cursor;
          else this.moveTo(this.cursor + by, by);
        } else {
          this.anchor = undefined;
          this.moveTo(this.cursor + by, by);
        }
        return;
      }
      case "pageup":
      case "pagedown": {
        const by = k.name === "pageup" ? -1 : 1;
        this.anchor = undefined;
        this.wholeFile = false;
        this.moveTo(this.cursor + by * Math.max(1, this.body.height - 2), by);
        return;
      }
      case "home":
      case "end":
        this.anchor = undefined;
        this.wholeFile = false;
        this.moveTo(k.name === "home" ? 0 : this.doc.rows.length - 1, k.name === "home" ? 1 : -1);
        return;
      case "left":
      case "right": {
        const next = this.file + (k.name === "left" ? -1 : 1);
        if (this.list[next]) this.openFile(next);
        return;
      }
      case "tab": {
        if (k.shift) return;
        this.wholeFile = false;
        // The last prompt's changes are read each time, and shown once they are here.
        if (this.scope === "session") void this.loadScope("last-turn");
        else this.setScope("session");
        return;
      }
      case "delete":
        if (!this.current || this.scope !== "session") return;
        if (armed === this.current) void this.revert();
        else this.confirmRevert = this.current;
        return;
      case "return":
        this.sendNotes();
        return;
      case "escape":
        if (about) this.wholeFile = false;
        else if (this.anchor !== undefined) this.anchor = undefined;
        else if (this.filter) this.setFilter("");
        else this.close();
        return;
      case "backspace":
        // Takes a kept message back into the box.
        if (this.noteHere()) this.startDraft("");
        return;
    }
    if (k.ctrl && k.name === "c") {
      if (!this.copyLines()) this.close();
    } else if (k.ctrl && k.name === "l") {
      if (this.frameWidth < SPLIT_MIN_WIDTH)
        this.message = `side by side needs a terminal ${SPLIT_MIN_WIDTH} columns wide`;
      else this.wantSplit = !this.wantSplit;
    } else if (k.text && !k.ctrl && !k.alt) this.startDraft(k.text);
  }

  paste(text: string): void {
    this.follow = true;
    if (this.filtering) this.setFilter(this.filter + text);
    else if (this.draft) this.draft.insert(text);
    else this.startDraft(text);
    this.kit.render();
  }

  wheel(direction: "up" | "down", x: number, y: number, rows: number): void {
    const by = direction === "up" ? -rows : rows;
    if (contains(this.listRect, x, y)) {
      this.listTop += by;
      this.follow = false;
    } else this.scroll(by);
    this.kit.render();
  }

  mouse(event: Extract<InputEvent, { type: "mouse" }>, x: number, y: number): void {
    if (event.button !== "left" || event.action === "move" || this.draft) return;
    const press = event.action === "press";
    this.message = undefined;
    if (press) {
      this.confirmRevert = undefined;
      this.filtering = false;
    }
    if (press && contains(this.listRect, x, y)) {
      const hit = this.listRows.find((row) => row.y === y);
      if (hit) this.openFile(hit.file);
    } else if (press && y === this.titleY && x >= this.body.x) {
      if (this.doc.rows.length > 0) this.wholeFile = !this.wholeFile;
      this.anchor = undefined;
    } else if (press) {
      const row = this.shown[y - this.body.y];
      if (row !== undefined && x >= this.body.x && !this.doc.rows[row]?.gap) {
        this.follow = false;
        this.anchor = undefined;
        this.wholeFile = false;
        this.cursor = row;
      }
    } else if (event.action === "drag" && !this.wholeFile) {
      // Past either edge the selection goes on line by line, and the view with it.
      const inside = y >= this.body.y && y < this.body.y + this.body.height;
      const by = y < this.body.y ? -1 : 1;
      const row = inside ? this.shown[y - this.body.y] : this.cursor + by;
      if (row === undefined || row === this.cursor) return;
      this.anchor ??= this.cursor;
      this.follow = !inside;
      this.moveTo(row, by);
    }
    this.kit.render();
  }
}
