import { RESET } from "./style.ts";
import { graphemes, graphemeWidth, stringWidth } from "./width.ts";

interface Token {
  text: string; // visible characters
  ansi: string; // styling that applies from here on
  link: string; // OSC 8 opener active here, "" outside a hyperlink
}

const OSC8_OPEN = "\u001b]8;";

// Reuses the opener's terminator: a terminal that only accepts BEL-terminated
// hyperlinks would otherwise lose the link on every row after the first.
function closeLink(open: string): string {
  return open.endsWith("\u0007") ? `${OSC8_OPEN};\u0007` : `${OSC8_OPEN};\u001b\\`;
}

// Reads an OSC 8 sequence at `start`, returning the whole sequence and the
// index after it. The payload is `params;url`; an empty url closes the link.
function readLink(line: string, start: number): { open: string; next: number } | undefined {
  if (!line.startsWith(OSC8_OPEN, start)) return undefined;
  const bel = line.indexOf("\u0007", start + OSC8_OPEN.length);
  const st = line.indexOf("\u001b\\", start + OSC8_OPEN.length);
  const bodyEnd = bel === -1 ? st : st === -1 ? bel : Math.min(bel, st);
  if (bodyEnd === -1) return undefined;
  const next = bodyEnd + (bodyEnd === bel ? 1 : 2);
  const body = line.slice(start + OSC8_OPEN.length, bodyEnd);
  const separator = body.indexOf(";");
  const url = separator === -1 ? "" : body.slice(separator + 1);
  return { open: url === "" ? "" : line.slice(start, next), next };
}

// Splits a styled string into visible graphemes, each carrying the ANSI state
// active at that point — so a wrapped line can re-open the styles it inherited.
function tokenize(line: string): Token[] {
  const tokens: Token[] = [];
  let active = "";
  let link = "";
  let i = 0;
  while (i < line.length) {
    if (line[i] === "\u001b" && line[i + 1] === "[") {
      const end = line.indexOf("m", i);
      if (end === -1) break;
      const code = line.slice(i, end + 1);
      active = code === RESET ? "" : active + code;
      i = end + 1;
      continue;
    }
    const hyperlink = readLink(line, i);
    if (hyperlink) {
      link = hyperlink.open;
      i = hyperlink.next;
      continue;
    }
    const nextEscape = line.indexOf("\u001b", i);
    const end = nextEscape === -1 ? line.length : nextEscape;
    if (end === i) {
      tokens.push({ text: line[i] ?? "", ansi: active, link });
      i++;
      continue;
    }
    for (const cluster of graphemes(line.slice(i, end))) {
      tokens.push({ text: cluster, ansi: active, link });
    }
    i = end;
  }
  return tokens;
}

// The same split as `tokenize`, by run of text under one style instead of by
// grapheme, with the line's width. Enough to lay out a line that needs no break.
function scan(line: string): { runs: Token[]; width: number } {
  const runs: Token[] = [];
  let width = 0;
  let active = "";
  let link = "";
  let i = 0;
  const add = (text: string) => {
    const last = runs[runs.length - 1];
    if (last && last.ansi === active && last.link === link) last.text += text;
    else runs.push({ text, ansi: active, link });
  };
  while (i < line.length) {
    if (line[i] === "\u001b" && line[i + 1] === "[") {
      const end = line.indexOf("m", i);
      if (end === -1) break;
      const code = line.slice(i, end + 1);
      active = code === RESET ? "" : active + code;
      i = end + 1;
      continue;
    }
    const hyperlink = readLink(line, i);
    if (hyperlink) {
      link = hyperlink.open;
      i = hyperlink.next;
      continue;
    }
    const nextEscape = line.indexOf("\u001b", i);
    const end = nextEscape === -1 ? line.length : nextEscape;
    if (end === i) {
      add(line[i] ?? "");
      i++;
      continue;
    }
    const text = line.slice(i, end);
    width += stringWidth(text);
    add(text);
    i = end;
  }
  return { runs, width };
}

function renderTokens(tokens: Token[]): string {
  let out = "";
  let current = "";
  let link = "";
  for (const token of tokens) {
    if (token.link !== link) {
      if (link !== "") out += closeLink(link);
      out += token.link;
      link = token.link;
    }
    if (token.ansi !== current) {
      if (current !== "") out += RESET;
      out += token.ansi;
      current = token.ansi;
    }
    out += token.text;
  }
  if (current !== "") out += RESET;
  if (link !== "") out += closeLink(link);
  return out;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: parsing terminal output requires it
const ROW_FILL = /\u001b\[(?:\d*X|K)/;

// An erase (to the end of the line, or of N cells) paints cells in the style
// active where it appears without writing them (the user band). It belongs to the
// row, not to a position in the text, so it is lifted out before wrapping and
// closes every row the line becomes.
function takeEdgeFill(line: string): { line: string; fill: string } {
  const match = ROW_FILL.exec(line);
  if (!match) return { line, fill: "" };
  const at = match.index;
  const erase = match[0];
  let active = "";
  // biome-ignore lint/suspicious/noControlCharactersInRegex: parsing terminal output requires it
  for (const [code] of line.slice(0, at).matchAll(/\u001b\[[0-9;]*m/g)) {
    active = code === RESET ? "" : active + code;
  }
  const rest = line.slice(0, at) + line.slice(at + erase.length);
  return { line: rest, fill: active && `${active}${erase}${RESET}` };
}

// Soft-wrap marks: a row that a wrap broke ends with one, so a copy can join it to the
// next row again. They are private CSI sequences that the cell parser, stripAnsi and the
// width functions skip; only the fullscreen surface turns them on, because there rows
// become cells and never reach the terminal as text (inline output is unchanged).
export const SOFT_WRAP_SPACE = "\u001b[1z"; // the break took a space
export const SOFT_WRAP = "\u001b[2z"; // the break split a word
let softWrapMarks = false;

export function softWrapMarksOn(): boolean {
  return softWrapMarks;
}

// Drops the marks from a row that is laid out inside something else (a table cell):
// that row's end is not the end of the screen row it lands in.
export function withoutSoftWrapMarks(row: string): string {
  return row.includes("\u001b[")
    ? row.replaceAll(SOFT_WRAP_SPACE, "").replaceAll(SOFT_WRAP, "")
    : row;
}

export function setSoftWrapMarks(on: boolean): void {
  if (on === softWrapMarks) return;
  softWrapMarks = on;
  rowMemo.clear();
}

// Word-wraps at a cell width, preserving ANSI styles across the break.
// Words longer than the width are hard-broken rather than overflowing.
export function wrapLine(line: string, width: number, indent = ""): string[] {
  // A row wrapped once already (Markdown, then the terminal rows) keeps its mark: the
  // style normalising below would drop the unknown sequence.
  const kept = line.endsWith(SOFT_WRAP_SPACE)
    ? SOFT_WRAP_SPACE
    : line.endsWith(SOFT_WRAP)
      ? SOFT_WRAP
      : "";
  const { line: text, fill } = takeEdgeFill(kept ? line.slice(0, -kept.length) : line);
  const breaks: boolean[] = [];
  const rows = wrapPlain(text, width, indent, breaks);
  const filled = fill ? rows.map((row) => row + fill) : rows;
  if (kept) filled[filled.length - 1] += kept;
  if (!softWrapMarks || filled.length < 2) return filled;
  const last = filled.length - 1;
  return filled.map((row, i) => (i < last ? row + (breaks[i] ? SOFT_WRAP_SPACE : SOFT_WRAP) : row));
}

// Draft hit testing needs every source space accounted for. Keep spaces that fit
// on the row; only an overflowing space can be consumed by a draft break.
export function wrapEditorLine(line: string, width: number): string[] {
  if (!softWrapMarks) return wrapLine(line, width);
  const breaks: boolean[] = [];
  const rows = wrapPlain(line, width, "", breaks, true);
  return rows.map((row, i) =>
    i === rows.length - 1 ? row : row + (breaks[i] ? SOFT_WRAP_SPACE : SOFT_WRAP),
  );
}

function wrapPlain(
  line: string,
  width: number,
  indent: string,
  breaks: boolean[],
  draft = false,
): string[] {
  if (width <= 0) return [line];
  const indentWidth = stringWidth(indent);
  const usable = Math.max(1, width - indentWidth);

  // Most lines already fit: they need their styles normalised and the trailing
  // blanks dropped, not a walk over every grapheme.
  const scanned = scan(line);
  if (scanned.width <= usable) {
    const runs = scanned.runs;
    if (draft) return [renderTokens(runs)];
    for (let last = runs[runs.length - 1]; last && last.ansi === "" && last.link === ""; ) {
      last.text = last.text.replace(/ +$/, "");
      if (last.text !== "") break;
      runs.pop();
      last = runs[runs.length - 1];
    }
    return [renderTokens(runs)];
  }

  const tokens = tokenize(line);
  if (tokens.length === 0) return [""];

  const out: string[] = [];
  let current: Token[] = [];
  let currentWidth = 0;
  let wordStart = 0; // index in `current` where the in-progress word began

  const flush = () => {
    // A space that sits exactly at the break is consumed by the break.
    // A coloured one stays on the row, which still ends in a space rather than mid-word.
    let consumed = !draft && current[current.length - 1]?.text === " ";
    while (
      !draft &&
      current.length > 0 &&
      current[current.length - 1]?.text === " " &&
      current[current.length - 1]?.ansi === "" &&
      current[current.length - 1]?.link === ""
    ) {
      current.pop();
      consumed = true;
    }
    breaks.push(consumed);
    out.push((out.length === 0 ? "" : indent) + renderTokens(current));
    current = [];
    currentWidth = 0;
    wordStart = 0;
  };

  for (const token of tokens) {
    const w = graphemeWidth(token.text);

    if (currentWidth + w > usable) {
      // Prefer breaking at the last space; hard-break if the word is too long.
      // Breaking after leading margin alone would emit a blank row and push the
      // word to column zero, which is what a long URL used to do.
      const prefixHasText = current.slice(0, wordStart).some((t) => t.text !== " ");
      // A space that overflows ends the row; the word before it fitted and stays.
      const space = token.text === " " && token.ansi === "" && token.link === "";
      if (!space && prefixHasText && wordStart > 0 && wordStart < current.length) {
        const carried = current.slice(wordStart);
        current = current.slice(0, wordStart);
        flush();
        current = carried;
        currentWidth = carried.reduce((sum, t) => sum + graphemeWidth(t.text), 0);
        wordStart = 0;
        // Text of no width before the space lets the carried word fill the row.
        if (currentWidth + w > usable) flush();
      } else {
        flush();
        if (space || (!draft && token.text === " ")) breaks[breaks.length - 1] = true;
        if (space) {
          // The break takes the space: the next row starts with the next word.
          wordStart = 0;
          continue;
        }
      }
    }

    const previous = current[current.length - 1]?.text;
    current.push(token);
    currentWidth += w;
    if (token.text === " ") wordStart = current.length;
    // A hyphen inside a word is a break too: object- / oriented, not object-oriente / d.
    else if (token.text === "-" && previous !== undefined && /[\p{L}\p{N}]/u.test(previous))
      wordStart = current.length;
  }

  if (current.length > 0) flush();
  return out.length > 0 ? out : [""];
}

export function wrapText(text: string, width: number, indent = ""): string[] {
  return text.split("\n").flatMap((line) => wrapLine(line, width, indent));
}

// Frames are laid out again and again from mostly the same lines (every frame
// of a streaming reply, every rebuild after a disclosure toggles), so the rows
// of recent lines are remembered for the width in use.
const ROW_MEMO_LIMIT = 8_192;
let rowMemoWidth = 0;
const rowMemo = new Map<string, readonly string[]>();

export function terminalRows(lines: string[], width: number): string[] {
  const safeWidth = Math.max(1, width);
  if (safeWidth !== rowMemoWidth) {
    rowMemo.clear();
    rowMemoWidth = safeWidth;
  }
  const out: string[] = [];
  for (const line of lines) {
    let rows = rowMemo.get(line);
    if (!rows) {
      rows = wrapText(line, safeWidth);
      if (rowMemo.size >= ROW_MEMO_LIMIT) {
        let drop = ROW_MEMO_LIMIT / 2;
        for (const stale of rowMemo.keys()) {
          if (drop-- <= 0) break;
          rowMemo.delete(stale);
        }
      }
      rowMemo.set(line, rows);
    }
    for (const row of rows) out.push(row);
  }
  return out;
}
