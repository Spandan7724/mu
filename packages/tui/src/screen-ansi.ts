import { type CellStyle, rgb, type StyleTable } from "./screen-buffer.ts";

export interface StyledSpan {
  text: string;
  style: number;
}

// Parses a line of ANSI-styled text (SGR and OSC 8, as produced by `style.ts`, Markdown and
// the highlighter) into spans of interned styles. Other sequences are dropped. `base` is
// the style unstyled text starts from, so a pane's background shows through.
export function parseAnsi(line: string, table: StyleTable, base = 0): StyledSpan[] {
  const spans: StyledSpan[] = [];
  let style: CellStyle = table.get(base);
  const baseStyle = style;
  let id = base;
  let text = "";
  const flush = () => {
    if (text) spans.push({ text, style: id });
    text = "";
  };
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch !== "\u001b") {
      const next = line.indexOf("\u001b", i);
      const end = next < 0 ? line.length : next;
      // biome-ignore lint/suspicious/noControlCharactersInRegex: drops control characters from cell text
      text += line.slice(i, end).replace(/[\u0000-\u0008\u000a-\u001f\u007f]/g, "");
      i = end;
      continue;
    }
    const kind = line[i + 1];
    if (kind === "[") {
      let j = i + 2;
      while (j < line.length && !/[@-~]/.test(line[j] ?? "")) j++;
      const final = line[j];
      if (final === "m") {
        flush();
        style = applySgr(style, line.slice(i + 2, j), baseStyle);
        id = table.id(style);
      } else if (final === "X") {
        // Erase characters ends a row's band fill (the user band): cells in the pen's
        // colours. Rows use it only at their end, so it is written as blank cells.
        text += " ".repeat(Math.min(1_000, Number(line.slice(i + 2, j)) || 1));
      }
      i = j + 1;
      continue;
    }
    if (kind === "]") {
      // OSC ends at BEL or ST (ESC \).
      let j = i + 2;
      let end = -1;
      let after = -1;
      while (j < line.length) {
        if (line[j] === "\u0007") {
          end = j;
          after = j + 1;
          break;
        }
        if (line[j] === "\u001b" && line[j + 1] === "\\") {
          end = j;
          after = j + 2;
          break;
        }
        j++;
      }
      if (end < 0) break;
      const body = line.slice(i + 2, end);
      if (body.startsWith("8;")) {
        flush();
        const url = body.slice(body.indexOf(";", 2) + 1);
        style = { ...style, link: url || undefined };
        id = table.id(style);
      }
      i = after;
      continue;
    }
    i += 2;
  }
  flush();
  return spans;
}

export function applySgr(current: CellStyle, params: string, base: CellStyle): CellStyle {
  const codes = params === "" ? [0] : params.split(/[;:]/).map((p) => (p === "" ? 0 : Number(p)));
  const s: { -readonly [K in keyof CellStyle]: CellStyle[K] } = { ...current };
  for (let k = 0; k < codes.length; k++) {
    const c = codes[k] ?? 0;
    if (c === 0) {
      for (const key of Object.keys(s) as (keyof CellStyle)[]) if (key !== "link") delete s[key];
      Object.assign(s, { ...base, link: s.link });
    } else if (c === 1) s.bold = true;
    else if (c === 2) s.dim = true;
    else if (c === 3) s.italic = true;
    else if (c === 4) s.underline = true;
    else if (c === 7) s.inverse = true;
    else if (c === 9) s.strike = true;
    else if (c === 22) {
      s.bold = false;
      s.dim = false;
    } else if (c === 23) s.italic = false;
    else if (c === 24) s.underline = false;
    else if (c === 27) s.inverse = false;
    else if (c === 29) s.strike = false;
    else if (c >= 30 && c <= 37) s.fg = c - 30;
    else if (c >= 90 && c <= 97) s.fg = c - 90 + 8;
    else if (c === 39) s.fg = base.fg;
    else if (c >= 40 && c <= 47) s.bg = c - 40;
    else if (c >= 100 && c <= 107) s.bg = c - 100 + 8;
    else if (c === 49) s.bg = base.bg;
    else if (c === 38 || c === 48) {
      let color: number | undefined;
      if (codes[k + 1] === 5) {
        color = codes[k + 2];
        k += 2;
      } else if (codes[k + 1] === 2) {
        color = rgb(codes[k + 2] ?? 0, codes[k + 3] ?? 0, codes[k + 4] ?? 0);
        k += 4;
      }
      if (color !== undefined) {
        if (c === 38) s.fg = color;
        else s.bg = color;
      }
    }
  }
  return s;
}

// Parsed lines cached by content: renderers repaint the same rows every frame.
export class AnsiCache {
  private cache = new Map<string, StyledSpan[]>();

  constructor(
    private table: StyleTable,
    private limit = 5_000,
  ) {}

  get(line: string, base = 0): StyledSpan[] {
    const key = base === 0 ? line : `${base}\u0000${line}`;
    let spans = this.cache.get(key);
    if (!spans) {
      spans = parseAnsi(line, this.table, base);
      if (this.cache.size >= this.limit) this.cache.clear();
      this.cache.set(key, spans);
    }
    return spans;
  }
}
