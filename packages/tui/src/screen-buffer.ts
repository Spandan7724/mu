import { graphemes, graphemeWidth } from "./width.ts";

// A colour is a palette index (0–255) or 24-bit RGB tagged with RGB_FLAG; undefined is the
// terminal's default.
export type CellColor = number;
const RGB_FLAG = 0x1000000;

export function rgb(r: number, g: number, b: number): CellColor {
  return RGB_FLAG | ((r & 255) << 16) | ((g & 255) << 8) | (b & 255);
}

export function isRgb(color: CellColor): boolean {
  return (color & RGB_FLAG) !== 0;
}

export interface CellStyle {
  readonly fg?: CellColor | undefined;
  readonly bg?: CellColor | undefined;
  readonly bold?: boolean | undefined;
  readonly dim?: boolean | undefined;
  readonly italic?: boolean | undefined;
  readonly underline?: boolean | undefined;
  readonly inverse?: boolean | undefined;
  readonly strike?: boolean | undefined;
  // OSC 8 hyperlink target.
  readonly link?: string | undefined;
}

// Styles are interned so a cell holds a small integer; id 0 is the default style.
export class StyleTable {
  private ids = new Map<string, number>();
  private styles: CellStyle[] = [{}];

  constructor() {
    this.ids.set(styleKey({}), 0);
  }

  id(style: CellStyle): number {
    const key = styleKey(style);
    let id = this.ids.get(key);
    if (id === undefined) {
      id = this.styles.length;
      this.styles.push(normalize(style));
      this.ids.set(key, id);
    }
    return id;
  }

  get(id: number): CellStyle {
    return this.styles[id] ?? {};
  }

  // The same style with some fields replaced.
  with(id: number, change: CellStyle): number {
    return this.id({ ...this.get(id), ...change });
  }
}

function normalize(style: CellStyle): CellStyle {
  const out: { -readonly [K in keyof CellStyle]: CellStyle[K] } = {};
  if (style.fg !== undefined) out.fg = style.fg;
  if (style.bg !== undefined) out.bg = style.bg;
  if (style.bold) out.bold = true;
  if (style.dim) out.dim = true;
  if (style.italic) out.italic = true;
  if (style.underline) out.underline = true;
  if (style.inverse) out.inverse = true;
  if (style.strike) out.strike = true;
  if (style.link) out.link = style.link;
  return out;
}

function styleKey(style: CellStyle): string {
  return [
    style.fg ?? "",
    style.bg ?? "",
    style.bold ? 1 : 0,
    style.dim ? 1 : 0,
    style.italic ? 1 : 0,
    style.underline ? 1 : 0,
    style.inverse ? 1 : 0,
    style.strike ? 1 : 0,
    style.link ?? "",
  ].join("|");
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function intersect(a: Rect, b: Rect): Rect {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  return { x, y, width: Math.max(0, right - x), height: Math.max(0, bottom - y) };
}

// The continuation half of a wide grapheme.
export const CONTINUATION = "";

// A width × height grid of cells. Writes are clipped to the current clip rect; a wide
// grapheme that would straddle the clip edge becomes a space instead of being split.
export class ScreenBuffer {
  readonly chars: string[];
  readonly styles: Uint32Array;
  private clips: Rect[] = [];

  constructor(
    readonly width: number,
    readonly height: number,
    readonly table: StyleTable = new StyleTable(),
  ) {
    this.chars = new Array(width * height).fill(" ");
    this.styles = new Uint32Array(width * height);
  }

  get clip(): Rect {
    return this.clips.at(-1) ?? { x: 0, y: 0, width: this.width, height: this.height };
  }

  // Moves rows top..bottom (inclusive) up by `delta` (down when negative), as a terminal
  // scroll region does; rows that come in are blank.
  shiftRows(top: number, bottom: number, delta: number): void {
    const w = this.width;
    const count = bottom - top + 1;
    if (delta === 0 || count <= 0) return;
    const n = Math.min(Math.abs(delta), count);
    if (delta > 0) {
      this.chars.copyWithin(top * w, (top + n) * w, (bottom + 1) * w);
      this.styles.copyWithin(top * w, (top + n) * w, (bottom + 1) * w);
      this.chars.fill(" ", (bottom + 1 - n) * w, (bottom + 1) * w);
      this.styles.fill(0, (bottom + 1 - n) * w, (bottom + 1) * w);
    } else {
      this.chars.copyWithin((top + n) * w, top * w, (bottom + 1 - n) * w);
      this.styles.copyWithin((top + n) * w, top * w, (bottom + 1 - n) * w);
      this.chars.fill(" ", top * w, (top + n) * w);
      this.styles.fill(0, top * w, (top + n) * w);
    }
  }

  pushClip(rect: Rect): void {
    this.clips.push(intersect(this.clip, rect));
  }

  popClip(): void {
    this.clips.pop();
  }

  char(x: number, y: number): string {
    return this.chars[y * this.width + x] ?? " ";
  }

  style(x: number, y: number): number {
    return this.styles[y * this.width + x] ?? 0;
  }

  fill(rect: Rect, style = 0, char = " "): void {
    const r = intersect(this.clip, rect);
    for (let y = r.y; y < r.y + r.height; y++)
      for (let x = r.x; x < r.x + r.width; x++) this.put(x, y, char, style);
  }

  // Changes the style of cells without touching their text.
  restyle(rect: Rect, change: (style: number) => number): void {
    const r = intersect(this.clip, rect);
    for (let y = r.y; y < r.y + r.height; y++)
      for (let x = r.x; x < r.x + r.width; x++) {
        const i = y * this.width + x;
        this.styles[i] = change(this.styles[i] ?? 0);
      }
  }

  // Writes text at (x, y) on one row; returns the column after the last cell written.
  text(x: number, y: number, text: string, style = 0): number {
    return this.spans(x, y, [{ text, style }]);
  }

  spans(x: number, y: number, spans: readonly { text: string; style: number }[]): number {
    const clip = this.clip;
    if (y < clip.y || y >= clip.y + clip.height) return x;
    const right = clip.x + clip.width;
    let col = x;
    for (const span of spans) {
      for (const g of graphemes(span.text)) {
        if (col >= right) return col;
        const w = graphemeWidth(g);
        if (w === 0) continue;
        if (col < clip.x) {
          // A wide grapheme starting left of the clip shows its visible half as a space.
          if (col + w > clip.x) this.put(clip.x, y, " ", span.style);
          col += w;
          continue;
        }
        if (w === 2 && col + 1 >= right) {
          this.put(col, y, " ", span.style);
          return col + 1;
        }
        this.put(col, y, g, span.style);
        if (w === 2) this.put(col + 1, y, CONTINUATION, span.style);
        col += w;
      }
    }
    return col;
  }

  private put(x: number, y: number, char: string, style: number): void {
    const i = y * this.width + x;
    // Overwriting half of a wide grapheme leaves the other half as a space.
    const old = this.chars[i];
    if (old === CONTINUATION && x > 0 && this.chars[i - 1] !== CONTINUATION)
      this.chars[i - 1] = " ";
    if (old !== CONTINUATION && old !== undefined && graphemeWidth(old) === 2 && x + 1 < this.width)
      this.chars[i + 1] = " ";
    this.chars[i] = char;
    this.styles[i] = style;
  }

  // Plain text of each row, for tests.
  lines(): string[] {
    const out: string[] = [];
    for (let y = 0; y < this.height; y++) {
      let row = "";
      for (let x = 0; x < this.width; x++) row += this.chars[y * this.width + x];
      out.push(row);
    }
    return out;
  }
}
