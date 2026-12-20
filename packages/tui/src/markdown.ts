import { sanitizeUntrusted } from "./sanitize.ts";
import {
  type ColorDepth,
  GLYPHS,
  INDENT,
  isLightBackground,
  mix,
  paletteName,
  RESET,
  type RGB,
  type Style,
  styleText,
  terminalBackground,
} from "./style.ts";
import { growingCodeParts, highlightCode } from "./syntax-highlight.ts";
import { stringWidth } from "./width.ts";
import { softWrapMarksOn, withoutSoftWrapMarks, wrapLine } from "./wrap.ts";

// Rich blocks: a view that owns every cell (the fullscreen surface) gives code blocks
// a panel of their own and quotes a bar. Inline output keeps the plain forms, which
// survive the terminal's own scrollback, copy and reflow.
let rich = false;
export function setRichMarkdown(on: boolean): void {
  rich = on;
}

// A panel one step off the terminal's background, or undefined where background
// colours are unavailable.
function panelOpen(depth: ColorDepth): string | undefined {
  if (depth !== "truecolor" && depth !== "ansi256") return undefined;
  const background: RGB = terminalBackground() ?? [20, 20, 24];
  const light = isLightBackground(background);
  const rgb = mix(background, light ? [0, 0, 0] : [255, 255, 255], light ? 0.045 : 0.055);
  if (depth === "truecolor") return `\u001b[48;2;${rgb.join(";")}m`;
  const grey =
    232 + Math.max(0, Math.min(23, Math.round(((rgb[0] + rgb[1] + rgb[2]) / 3 - 8) / 10)));
  return `\u001b[48;5;${grey}m`;
}

// Rows on a panel `width` wide, one cell of padding each side; the fill is erased in the
// panel colour so copying a row takes only its text.
function onPanel(rows: string[], width: number, open: string): string[] {
  return rows.map((row) => {
    const fill = Math.max(0, width - 1 - stringWidth(row));
    return `${open} ${row.replaceAll(RESET, RESET + open)}${fill > 0 ? `\u001b[${fill}X` : ""}${RESET}`;
  });
}

function codeRows(
  code: string,
  language: string | undefined,
  width: number,
  depth: ColorDepth,
): string[] {
  const open = rich ? panelOpen(depth) : undefined;
  const rows = highlightCode(code, language, depth).flatMap((line) =>
    rich
      ? wrapLine(line, Math.max(1, width - 2)).map(withoutSoftWrapMarks)
      : wrapLine(line, Math.max(1, width - 2)),
  );
  return open ? onPanel(rows, width, open) : rows.map((row) => INDENT + row);
}

// The rows over and under a rich block: its language, or a blank row, and a blank row.
function panelEdges(language: string | undefined, width: number, depth: ColorDepth) {
  const open = rich ? panelOpen(depth) : undefined;
  if (!open) return { top: [], bottom: [] };
  const label = language ? styleText(language, { dim: true, italic: true }, depth) : "";
  return { top: onPanel([label], width, open), bottom: onPanel([""], width, open) };
}

interface InlineMatch {
  index: number;
  length: number;
  rendered: string;
}

interface TableRow {
  cells: string[];
}

const INLINE_PATTERNS = [
  /(?<!\\)`([^`\n]+)(?<!\\)`/,
  /(?<!\\)!\[([^\]\n]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/,
  /(?<!\\)\[([^\]\n]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/,
  /(?<!\\)\*\*([^*\n]+)(?<!\\)\*\*/,
  /(?<!\\)__([^_\n]+)(?<!\\)__/,
  /(?<!\\)~~([^~\n]+)(?<!\\)~~/,
  /(?<!\\)\*([^*\n]+)(?<!\\)\*/,
  /(?<!\\)_([^_\n]+)(?<!\\)_/,
  /<(https?:\/\/[^>\s]+)>/,
] as const;

// A `path:line` code span is evidence for a claim, not part of it.
const CITATION = /^[\w@.~/-]*[\w-]\.\w+:\d+(?:[-–]\d+)?(?::\d+)?$/;
// Models list citations with whatever separator they like: commas, `·`, `;`, `|`, dashes, "and".
const SEPARATOR_CHARACTERS = ",;·•|/&–—";
const DANGLING_SEPARATOR = /\s*(?:[,;·•|/&–—]|\band)\s*$/;

// Where the separator before `end` starts, if one stands there (whitespace alone counts).
function separatorStart(text: string, end: number): number {
  let at = end;
  while (at > 0 && /\s/.test(text[at - 1] ?? "")) at--;
  if (SEPARATOR_CHARACTERS.includes(text[at - 1] ?? "\u0000")) at--;
  else if (text.slice(Math.max(0, at - 4), at) === " and") at -= 3;
  while (at > 0 && /\s/.test(text[at - 1] ?? "")) at--;
  return at;
}

// Splits the citations ending a paragraph or item from its text, grouped per file in
// first-cited order: `a.ts:1, :9 · b.ts:4`. Scans back from the end, so a long paragraph
// costs one pass however many code spans it holds.
function splitCitations(text: string): { body: string; citations?: string } {
  let end = text.trimEnd().length;
  const stop = text[end - 1] === ".";
  if (stop) end--;
  const close = text[end - 1] === ")" || text[end - 1] === "]" ? text[end - 1] : undefined;
  if (close) end--;
  const spans: string[] = [];
  let start = end;
  for (let at = end; text[at - 1] === "`"; ) {
    const open = text.lastIndexOf("`", at - 2);
    const span = text.slice(open + 1, at - 1);
    if (open < 0 || !CITATION.test(span)) break;
    spans.unshift(span);
    start = open;
    at = separatorStart(text, open);
  }
  if (spans.length === 0) return { body: text };
  let before = text.slice(0, start).trimEnd();
  if (close) {
    if (!before.endsWith(close === ")" ? "(" : "[")) return { body: text };
    before = before.slice(0, -1);
  }
  let body = before.replace(DANGLING_SEPARATOR, "").trimEnd();
  if (!body) return { body: text };
  const files = new Map<string, string[]>();
  for (const span of spans) {
    const at = span.search(/:\d/);
    const file = span.slice(0, at);
    files.set(file, [...(files.get(file) ?? []), span.slice(at + 1)]);
  }
  if (stop && !/[.!?:;]$/.test(body)) body += ".";
  return {
    body,
    citations: [...files].map(([file, lines]) => `${file}:${lines.join(", :")}`).join(" · "),
  };
}

function citationRows(citations: string, width: number, indent: string, depth: ColorDepth) {
  return wrapLine(citations, Math.max(1, width - indent.length - 2)).map(
    (row, index) =>
      `${indent}${styleText(`${index === 0 ? "↳" : " "} ${row}`, { dim: true }, depth)}`,
  );
}

function mergeStyle(base: Style, addition: Style): Style {
  const changesColor =
    addition.accent ||
    addition.green ||
    addition.red ||
    addition.heading ||
    addition.link ||
    addition.code ||
    addition.inlineCode ||
    addition.codeAccent ||
    addition.syntax !== undefined;
  const { syntax: _syntax, ...baseWithoutSyntax } = base;
  return {
    ...(changesColor ? baseWithoutSyntax : base),
    ...(changesColor
      ? {
          accent: false,
          green: false,
          red: false,
          heading: false,
          link: false,
          code: false,
          inlineCode: false,
          codeAccent: false,
        }
      : {}),
    ...addition,
  };
}

function earliestInlineMatch(
  text: string,
  base: Style,
  depth: ColorDepth,
): InlineMatch | undefined {
  let earliest: InlineMatch | undefined;

  for (const [patternIndex, pattern] of INLINE_PATTERNS.entries()) {
    const match = pattern.exec(text);
    if (!match || match.index === undefined) continue;

    let rendered: string;
    const content = match[1] ?? "";
    switch (patternIndex) {
      case 0:
        rendered = styleText(
          content,
          CITATION.test(content) ? { dim: true } : mergeStyle(base, { inlineCode: true }),
          depth,
        );
        break;
      case 1: {
        const url = match[2] ?? "";
        rendered = `${styleText("image", mergeStyle(base, { inlineCode: true }), depth)}${styleText(
          `: ${content} (${url})`,
          mergeStyle(base, { dim: true, link: true }),
          depth,
        )}`;
        break;
      }
      case 2: {
        const url = match[2] ?? "";
        const label = renderInline(
          content,
          depth,
          mergeStyle(base, { underline: true, link: true }),
        );
        rendered =
          content === url
            ? label
            : `${label}${styleText(
                ` (${url})`,
                mergeStyle(base, { dim: true, link: true }),
                depth,
              )}`;
        break;
      }
      case 3:
      case 4:
        rendered = renderInline(content, depth, mergeStyle(base, { bold: true }));
        break;
      case 5:
        rendered = renderInline(content, depth, mergeStyle(base, { strikethrough: true }));
        break;
      case 6:
      case 7:
        rendered = renderInline(content, depth, mergeStyle(base, { italic: true }));
        break;
      case 8:
        rendered = styleText(content, mergeStyle(base, { underline: true, link: true }), depth);
        break;
      default:
        rendered = match[0];
    }

    const candidate = { index: match.index, length: match[0].length, rendered };
    if (!earliest || candidate.index < earliest.index) earliest = candidate;
  }

  return earliest;
}

function renderInline(text: string, depth: ColorDepth, base: Style = {}): string {
  let remaining = text;
  let out = "";

  while (remaining.length > 0) {
    const match = earliestInlineMatch(remaining, base, depth);
    if (!match) {
      out += styleText(remaining.replace(/\\([\\`*_[\]()~])/g, "$1"), base, depth);
      break;
    }

    const before = remaining.slice(0, match.index);
    out += styleText(before.replace(/\\([\\`*_[\]()~])/g, "$1"), base, depth);
    out += match.rendered;
    remaining = remaining.slice(match.index + match.length);
  }

  return out;
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const cells: string[] = [];
  let current = "";
  let escaped = false;

  for (const char of trimmed) {
    if (escaped) {
      current += char;
      escaped = false;
    } else if (char === "\\") {
      escaped = true;
      current += char;
    } else if (char === "|") {
      cells.push(current.trim());
      current = "";
    } else {
      current += char;
    }
  }
  cells.push(current.trim());
  return cells;
}

function isTableDelimiter(line: string): boolean {
  const cells = splitTableRow(line);
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

function visibleInlineText(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[*_~`]/g, "")
    .replace(/\\([\\`*_[\]()~|])/g, "$1");
}

// Below this a wrapped column holds a word or two per row, which reads worse than
// stacking each row's cells under their headers.
const MIN_WRAPPED_CELL_WIDTH = 6;

function stackedTable(rows: TableRow[], columns: number, width: number, depth: ColorDepth) {
  const headers = rows[0]?.cells ?? [];
  const out: string[] = [];
  for (const row of rows.slice(1)) {
    if (out.length > 0) out.push("");
    for (let column = 0; column < columns; column++) {
      const header = headers[column] ?? "";
      const label = header ? `${renderInline(header, depth, { bold: true, heading: true })}: ` : "";
      out.push(...wrapLine(label + renderInline(row.cells[column] ?? "", depth), width, INDENT));
    }
  }
  return out;
}

// A table wider than the room has its columns capped, and each row that arrives while
// it streams could move the caps: every row above would rewrap. In rich mode the first
// capped widths are kept for that table (its header and first row, at this width), for
// the rows still to come and for the finished table, so rows only ever add below.
const TABLE_LAYOUT_LIMIT = 500;
const tableLayouts = new Map<string, number[]>();

// A rounded box with a rule between rows: once cells wrap, the rules are what tell
// one row from the next.
//
// `partialLast`: the last row is still being written. It is drawn inside the widths of
// the complete rows and has no say in them, so columns do not slide as its words arrive.
function renderTable(
  rows: TableRow[],
  width: number,
  depth: ColorDepth,
  partialLast = false,
): string[] {
  // Body cells end their text and put closing citations on a `↳` line, as paragraphs do.
  const split = rows.map((row, rowIndex) =>
    row.cells.map((cell) => (rowIndex === 0 ? { body: cell } : splitCitations(cell))),
  );
  const complete = partialLast && split.length > 2 ? split.slice(0, -1) : split;
  const columns = Math.max(...rows.map((row) => row.cells.length));
  // Each column costs a border and a space either side of its text, plus the closing border.
  const chrome = columns * 3 + 1;
  const minimumCellWidth = 3;
  const widths = Array.from({ length: columns }, (_, column) =>
    Math.max(
      minimumCellWidth,
      // A row still being written counts by its longest word only: a word that
      // cannot fit makes room as it arrives, the rest of the row never moves columns.
      ...(complete === split
        ? []
        : visibleInlineText(split.at(-1)?.[column]?.body ?? "")
            .split(/\s+/)
            .map((word) => stringWidth(word))),
      ...complete.map((cells) => {
        const cell = cells[column];
        return Math.max(
          stringWidth(visibleInlineText(cell?.body ?? "")),
          cell?.citations ? stringWidth(`↳ ${cell.citations}`) : 0,
        );
      }),
    ),
  );
  const layoutKey =
    rich && rows.length > 1
      ? [width, ...rows.slice(0, 2).map((row) => row.cells.join("\u0000"))].join("\u0001")
      : undefined;
  const kept = layoutKey ? tableLayouts.get(layoutKey) : undefined;
  const floor = widths.reduce(
    (sum, cellWidth) => sum + Math.min(cellWidth, MIN_WRAPPED_CELL_WIDTH),
    chrome,
  );
  if (!kept && floor > width) return stackedTable(rows, columns, width, depth);

  const cellBudget = width - chrome;
  const capped = widths.reduce((sum, cellWidth) => sum + cellWidth, 0) > cellBudget;
  const longestWord = Array.from({ length: columns }, (_, column) =>
    Math.max(
      0,
      ...split.map((cells) =>
        Math.max(
          0,
          ...visibleInlineText(cells[column]?.body ?? "")
            .split(/\s+/)
            .map((word) => stringWidth(word)),
        ),
      ),
    ),
  );
  if (capped) {
    // No column narrower than its longest word when all of them fit, so words wrap
    // whole; above that, the largest cap that fits: narrow columns keep their natural
    // width and only the wide ones wrap.
    const natural = [...widths];
    const wordFloor = natural.map((cellWidth, column) =>
      Math.min(cellWidth, Math.max(minimumCellWidth, longestWord[column] ?? 0)),
    );
    const floors =
      wordFloor.reduce((sum, cellWidth) => sum + cellWidth, 0) <= cellBudget
        ? wordFloor
        : natural.map((cellWidth) => Math.min(cellWidth, minimumCellWidth));
    const at = (cap: number) =>
      natural.map((cellWidth, column) => Math.max(floors[column] ?? 0, Math.min(cellWidth, cap)));
    let low = minimumCellWidth;
    let high = Math.max(...widths);
    while (low < high) {
      const cap = Math.ceil((low + high) / 2);
      const total = at(cap).reduce((sum, cellWidth) => sum + cellWidth, 0);
      if (total <= cellBudget) low = cap;
      else high = cap - 1;
    }
    widths.splice(0, columns, ...at(low));
    let spare = cellBudget - widths.reduce((sum, cellWidth) => sum + cellWidth, 0);
    for (let column = widths.length - 1; column >= 0 && spare > 0; column--) {
      if ((widths[column] ?? 0) < (natural[column] ?? 0)) {
        widths[column] = (widths[column] ?? 0) + 1;
        spare--;
      }
    }
  }
  if (layoutKey && capped) {
    // The kept widths stay while no word has to break inside them that the fresh
    // layout would fit: a row with a longer word lays the table out again, once.
    const keep =
      kept?.length === columns &&
      kept.every(
        (keptWidth, column) => keptWidth >= Math.min(longestWord[column] ?? 0, widths[column] ?? 0),
      );
    if (keep) widths.splice(0, columns, ...kept);
    else {
      if (tableLayouts.size >= TABLE_LAYOUT_LIMIT) tableLayouts.clear();
      tableLayouts.set(layoutKey, [...widths]);
    }
  }

  const rule = (left: string, middle: string, right: string) =>
    styleText(
      left + widths.map((cellWidth) => "─".repeat(cellWidth + 2)).join(middle) + right,
      { dim: true },
      depth,
    );
  const bar = styleText("│", { dim: true }, depth);
  const out = [rule("╭", "┬", "╮")];
  split.forEach((cellsOfRow, rowIndex) => {
    if (rowIndex > 0) out.push(rule("├", "┼", "┤"));
    const base: Style = rowIndex === 0 ? { bold: true, heading: true } : {};
    const cells = Array.from({ length: columns }, (_, column) => {
      const cell = cellsOfRow[column];
      const lines = wrapLine(renderInline(cell?.body ?? "", depth, base), widths[column] ?? 1).map(
        withoutSoftWrapMarks,
      );
      return cell?.citations
        ? [...lines, ...citationRows(cell.citations, widths[column] ?? 1, "", depth)]
        : lines;
    });
    const height = Math.max(...cells.map((lines) => lines.length));
    for (let line = 0; line < height; line++) {
      const text = cells.map((lines, column) => {
        const cell = lines[line] ?? "";
        return ` ${cell}${" ".repeat(Math.max(0, (widths[column] ?? 0) - stringWidth(cell)))} `;
      });
      out.push(bar + text.join(bar) + bar);
    }
  });
  out.push(rule("╰", "┴", "╯"));
  return out;
}

function renderParagraph(
  lines: string[],
  width: number,
  depth: ColorDepth,
  style: Style = {},
): string[] {
  return wrapLine(renderInline(lines.join(" ").trim(), depth, style), width);
}

// A block's rows depend only on its own source, the width, the colour depth and the palette.
// A streaming reply is laid out again on every frame with all but its last block
// unchanged, so finished blocks are looked up instead of rendered again.
const BLOCK_MEMO_LIMIT = 2_000;
const blockMemo = new Map<string, readonly string[]>();

function memoBlock(
  kind: string,
  source: string,
  width: number,
  depth: ColorDepth,
  render: () => string[],
): readonly string[] {
  const marks = `${softWrapMarksOn() ? "m" : ""}${rich ? `r${terminalBackground()?.join(",") ?? ""}` : ""}`;
  const key = `${kind}\u0000${width}\u0000${depth}\u0000${paletteName()}${marks}\u0000${source}`;
  const cached = blockMemo.get(key);
  if (cached) return cached;
  const rows = render();
  if (blockMemo.size >= BLOCK_MEMO_LIMIT) {
    // Oldest half out: blocks of the reply in progress were all touched recently.
    let drop = BLOCK_MEMO_LIMIT / 2;
    for (const stale of blockMemo.keys()) {
      if (drop-- <= 0) break;
      blockMemo.delete(stale);
    }
  }
  blockMemo.set(key, rows);
  return rows;
}

export interface MarkdownOptions {
  // The text is still arriving and its last line is not finished (a streaming reply).
  partialLastLine?: boolean;
}

export function renderMarkdown(
  text: string,
  width: number,
  depth: ColorDepth,
  options: MarkdownOptions = {},
): string[] {
  const safe = sanitizeUntrusted(text).replace(/\t/g, "    ");
  const source = safe.split("\n");
  const out: string[] = [];
  let index = 0;

  while (index < source.length) {
    const raw = source[index] ?? "";
    if (raw.trim().length === 0) {
      if (out.length > 0 && out.at(-1) !== "") out.push("");
      index++;
      continue;
    }

    const fence = /^\s*(`{3,}|~{3,})\s*([^ ]*)?.*$/.exec(raw);
    if (fence) {
      const marker = fence[1] ?? "```";
      const language = fence[2]?.trim();
      if (language && !rich)
        out.push(styleText(language, { codeAccent: true, italic: true }, depth));
      index++;
      const codeLines: string[] = [];
      while (
        index < source.length &&
        !new RegExp(`^\\s*${marker[0]}{${marker.length},}\\s*$`).test(source[index] ?? "")
      ) {
        codeLines.push(source[index] ?? "");
        index++;
      }
      const code = codeLines.join("\n");
      // An unclosed fence is still being written.
      const parts =
        depth === "none" || index < source.length ? [code] : growingCodeParts(code, language);
      const { top, bottom } = panelEdges(language, width, depth);
      out.push(...top);
      for (const part of parts)
        out.push(
          ...memoBlock(`code:${language ?? ""}`, part, width, depth, () =>
            codeRows(part, language, width, depth),
          ),
        );
      out.push(...bottom);
      if (index < source.length) index++;
      continue;
    }

    if (
      index + 1 < source.length &&
      raw.includes("|") &&
      isTableDelimiter(source[index + 1] ?? "")
    ) {
      const rows: TableRow[] = [{ cells: splitTableRow(raw) }];
      index += 2;
      while (index < source.length && (source[index] ?? "").includes("|")) {
        rows.push({ cells: splitTableRow(source[index] ?? "") });
        index++;
      }
      const partial = options.partialLastLine === true && index === source.length;
      out.push(
        ...memoBlock(
          partial ? "table-partial" : "table",
          rows.map((row) => row.cells.join("\u0000")).join("\n"),
          width,
          depth,
          () => renderTable(rows, width, depth, partial),
        ),
      );
      continue;
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(raw);
    if (heading) {
      const level = (heading[1] ?? "").length;
      const style: Style =
        level === 1
          ? { bold: true, heading: true, underline: true }
          : level <= 3
            ? { bold: true, heading: true }
            : { dim: true, bold: true, heading: true };
      out.push(...renderParagraph([heading[2] ?? ""], width, depth, style));
      index++;
      continue;
    }

    if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(raw)) {
      out.push(styleText("─".repeat(Math.max(1, width)), { dim: true }, depth));
      index++;
      continue;
    }

    const quote = /^\s*>\s?(.*)$/.exec(raw);
    if (quote) {
      const quoteLines: string[] = [];
      while (index < source.length) {
        const next = /^\s*>\s?(.*)$/.exec(source[index] ?? "");
        if (!next) break;
        quoteLines.push(next[1] ?? "");
        index++;
      }
      if (rich) {
        const bar = `${styleText("▎", { dim: true }, depth)} `;
        out.push(
          ...memoBlock("quote", quoteLines.join("\n"), width, depth, () =>
            renderParagraph(quoteLines, Math.max(1, width - 2), depth, { italic: true }).map(
              (line) => bar + line,
            ),
          ),
        );
        continue;
      }
      out.push(
        ...renderParagraph(quoteLines, Math.max(1, width - 2), depth, {
          dim: true,
          italic: true,
          link: true,
        }).map((line) => INDENT + line),
      );
      continue;
    }

    const list = /^(\s*)([-+*]|\d+[.)])\s+(.*)$/.exec(raw);
    if (list) {
      const indent = list[1] ?? "";
      const marker = /^\d/.test(list[2] ?? "") ? (list[2] ?? "") : "•";
      let content = list[3] ?? "";
      let renderedMarker = marker;
      const task = /^\[([ xX])\]\s+(.*)$/.exec(content);
      if (task) {
        renderedMarker = task[1]?.toLowerCase() === "x" ? GLYPHS.ok : "○";
        content = task[2] ?? "";
      }
      // A list marker is structure, not mu speaking; the accent is reserved for
      // the latter now that other roles carry their own colour.
      const markerStyle: Style = task
        ? task[1]?.toLowerCase() === "x"
          ? { green: true }
          : { dim: true }
        : { dim: true };
      out.push(
        ...memoBlock("list", raw, width, depth, () => {
          const prefix = `${indent}${styleText(renderedMarker, markerStyle, depth)} `;
          const continuation = " ".repeat(stringWidth(prefix));
          const { body, citations } = splitCitations(content);
          const rows = wrapLine(prefix + renderInline(body, depth), width, continuation);
          return citations
            ? [...rows, ...citationRows(citations, width, continuation, depth)]
            : rows;
        }),
      );
      index++;
      continue;
    }

    const paragraph = [raw];
    index++;
    while (index < source.length) {
      const next = source[index] ?? "";
      if (
        next.trim().length === 0 ||
        /^\s*(`{3,}|~{3,})/.test(next) ||
        /^(#{1,6})\s+/.test(next) ||
        /^\s*>\s?/.test(next) ||
        /^(\s*)([-+*]|\d+[.)])\s+/.test(next) ||
        /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(next) ||
        (index + 1 < source.length &&
          next.includes("|") &&
          isTableDelimiter(source[index + 1] ?? ""))
      ) {
        break;
      }
      paragraph.push(next);
      index++;
    }
    out.push(
      ...memoBlock("paragraph", paragraph.join("\n"), width, depth, () => {
        const { body, citations } = splitCitations(paragraph.join(" ").trim());
        const rows = renderParagraph([body], width, depth);
        return citations ? [...rows, ...citationRows(citations, width, "", depth)] : rows;
      }),
    );
  }

  while (out.at(-1) === "") out.pop();
  return out.length > 0 ? out : [""];
}
