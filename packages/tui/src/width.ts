import { WIDE_RANGES } from "./east-asian-width.ts";
import { stripAnsi } from "./style.ts";

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
// An emoji's width follows its presentation, as terminals draw it: emoji-default
// characters, and any emoji forced to emoji style by VS16, take two cells;
// text-default ones such as ▪ ❤ © take one unless VS16 follows.
const EMOJI_PRESENTATION = /\p{Emoji_Presentation}/u;
const WIDE_EMOJI_CLUSTER = /\p{Emoji_Presentation}|\p{Emoji}\ufe0f|\p{Regional_Indicator}|\u20e3/u;
// No emoji-presentation character sits below this code point (⌚).
const FIRST_EMOJI_PRESENTATION = 0x231a;
export const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;

// Terminal cell width. Wide (East-Asian W/F) and emoji-presentation characters
// occupy two columns; combining marks and zero-width joiners occupy none.
// Getting this wrong is what makes CJK and emoji input break a layout.

function isCombining(code: number): boolean {
  return (
    (code >= 0x0300 && code <= 0x036f) ||
    (code >= 0x1ab0 && code <= 0x1aff) ||
    (code >= 0x1dc0 && code <= 0x1dff) ||
    (code >= 0x20d0 && code <= 0x20ff) ||
    (code >= 0xfe00 && code <= 0xfe0f) || // variation selectors
    (code >= 0xfe20 && code <= 0xfe2f) ||
    code === 0x200d || // zero-width joiner
    code === 0x200b ||
    // Every other nonspacing or enclosing mark: Hebrew points, Arabic harakat,
    // Devanagari signs, and the diacritics kitty's image placeholders carry.
    (code > 0x036f && MARK.test(String.fromCodePoint(code)))
  );
}

const MARK = /^[\p{Mn}\p{Me}]$/u;

// East Asian Wide and Fullwidth characters, from Unicode's own table.
function isWide(code: number): boolean {
  if (code < 0x1100) return false;
  let low = 0;
  let high = WIDE_RANGES.length / 2 - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (code < (WIDE_RANGES[middle * 2] as number)) high = middle - 1;
    else if (code > (WIDE_RANGES[middle * 2 + 1] as number)) low = middle + 1;
    else return true;
  }
  return false;
}

export function charWidth(codePoint: number): number {
  if (codePoint === 0x09) return 4;
  if (codePoint < 0x20 || (codePoint >= 0x7f && codePoint < 0xa0)) return 0;
  // Marks are never wide, so the common wide case skips the mark test.
  if (isWide(codePoint)) return 2;
  if (isCombining(codePoint)) return 0;
  return codePoint >= FIRST_EMOJI_PRESENTATION &&
    EMOJI_PRESENTATION.test(String.fromCodePoint(codePoint))
    ? 2
    : 1;
}

export function graphemeWidth(cluster: string): number {
  if (cluster.length === 1) {
    const code = cluster.charCodeAt(0);
    if (code >= 0x20 && code < 0x7f) return 1;
  }
  if (WIDE_EMOJI_CLUSTER.test(cluster)) return 2;
  let width = 0;
  for (const char of cluster) width += charWidth(char.codePointAt(0) ?? 0);
  return width;
}

// Width of a string in terminal cells, ignoring ANSI styling.
export function stringWidth(text: string): number {
  const plain = text.includes("\u001b") ? stripAnsi(text) : text;
  if (PRINTABLE_ASCII.test(plain)) return plain.length;
  let width = 0;
  for (const cluster of graphemes(plain)) width += graphemeWidth(cluster);
  return width;
}

// Splits by Unicode extended grapheme cluster so cursor movement and wrapping
// cannot cut combining text, flags, modifiers, keycaps, or ZWJ emoji sequences.
export function graphemes(text: string): string[] {
  // Every printable ASCII character is its own cluster; the segmenter is the
  // slow part of laying out text that is almost always exactly that.
  if (PRINTABLE_ASCII.test(text)) return text.split("");
  return Array.from(graphemeSegmenter.segment(text), ({ segment }) => segment);
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: matches the sequences stripAnsi removes
const ESCAPE = /\u001b(?:\[[0-9;]*[A-Za-z]|\]8;[^\u0007\u001b]*(?:\u0007|\u001b\\))/y;
const LINK_END = "\u001b]8;;\u0007";

// Truncates to a cell width, appending an ellipsis when it had to cut. Styling and
// links take no cells; a cut inside them closes them after the ellipsis.
export function truncateToWidth(text: string, maxWidth: number, ellipsis = "…"): string {
  if (stringWidth(text) <= maxWidth) return text;
  const limit = maxWidth - stringWidth(ellipsis);
  let width = 0;
  let out = "";
  let styled = false;
  let linked = false;
  let index = 0;
  while (index < text.length) {
    if (text[index] === "\u001b") {
      ESCAPE.lastIndex = index;
      const sequence = ESCAPE.exec(text)?.[0];
      if (sequence) {
        out += sequence;
        if (sequence[1] === "[") styled = true;
        else linked = sequence !== LINK_END && sequence !== "\u001b]8;;\u001b\\";
        index += sequence.length;
        continue;
      }
    }
    const next = text.indexOf("\u001b", index + 1);
    const run = text.slice(index, next === -1 ? text.length : next);
    for (const cluster of graphemes(run)) {
      const after = width + graphemeWidth(cluster);
      if (after > limit) {
        return `${out}${linked ? LINK_END : ""}${ellipsis}${styled ? "\u001b[0m" : ""}`;
      }
      out += cluster;
      width = after;
    }
    index += run.length;
  }
  return `${out}${linked ? LINK_END : ""}${ellipsis}${styled ? "\u001b[0m" : ""}`;
}

export function padToWidth(text: string, width: number): string {
  const current = stringWidth(text);
  return current >= width ? text : text + " ".repeat(width - current);
}
