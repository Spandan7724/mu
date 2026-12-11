// What of a reply still streaming is settled enough to draw. Text on screen should only
// grow: a frame that rewrites what is already shown (asterisks that turn into bold, a
// word that jumps to the next row, a table that widens with every row) reads as a jerk.
// So the fullscreen view draws the reply up to its last whole word, closes emphasis
// that is still open, waits for a line that is only a list or fence marker, and holds a
// table until its last row has arrived. The finished reply is drawn from the full text.

const FENCE = /^\s*(`{3,}|~{3,})/;
const TABLE_LINE = /^\s*\|/;
const TABLE_DELIMITER = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;
// A line that is a block marker and nothing yet: what it opens is unknown.
const MARKER_ONLY = /^\s*([-*+]|\d+[.)]|#{1,6}|>|`{1,}|~{1,})?\s*$/;

export function settledStreamingText(text: string): string {
  const lineStart = text.lastIndexOf("\n") + 1;
  const body = text.slice(0, lineStart);
  let line = text.slice(lineStart);

  const fence = openFence(body);
  if (fence) {
    // A closing fence still being typed waits; code, like prose, shows whole words,
    // since a code panel wraps long lines at spaces too.
    if (/^\s*[`~]+\s*$/.test(line)) return body;
    if (/\s$/.test(line)) return text;
    const cut = line.search(/\s\S*$/);
    const kept = cut === -1 ? "" : line.slice(0, cut);
    return kept.trim() ? body + kept : body;
  }
  if (FENCE.test(line)) line = "";

  // A table grows a whole row at a time: the row being written waits, and so does the
  // header until its delimiter and first row have arrived. Its column widths hold still
  // while rows arrive (renderTable keeps a capped layout), so rows only add below.
  if (TABLE_LINE.test(line)) {
    const lines = body.split("\n");
    lines.pop();
    let tableStart = lines.length;
    while (tableStart > 0 && TABLE_LINE.test(lines[tableStart - 1] ?? "")) tableStart--;
    const tableRows = lines.length - tableStart;
    // The header waits for the first row too: laid out alone, it would be laid out
    // again when that row arrives.
    if (tableRows < 3 || !TABLE_DELIMITER.test(lines[tableStart + 1] ?? ""))
      return closeInline(lines.slice(0, tableStart).join("\n"));
    // Later rows show as they are written, up to their last whole word; the renderer
    // keeps them out of the column widths until they end.
    if (!/\s$/.test(line)) line = line.slice(0, Math.max(0, line.search(/\s\S*$/)));
    return /[^\s|]/.test(line) ? closeInline(body + line) : closeInline(body);
  }
  {
    const lines = body.split("\n");
    lines.pop();
    let tableStart = lines.length;
    while (tableStart > 0 && TABLE_LINE.test(lines[tableStart - 1] ?? "")) tableStart--;
    // A header without its first row (or its delimiter) waits.
    if (lines.length - tableStart > 0 && lines.length - tableStart < 3 && line === "")
      return closeInline(lines.slice(0, tableStart).join("\n"));
  }

  if (MARKER_ONLY.test(line)) return closeInline(body);
  // Up to the last whole word: a word still arriving could wrap to the next row.
  if (!/\s$/.test(line)) {
    const cut = line.search(/\s\S*$/);
    line = cut === -1 ? "" : line.slice(0, cut);
    // A line that is only its marker so far waits for its first word.
    if (MARKER_ONLY.test(line)) line = "";
  }
  return closeInline(body + line);
}

function openFence(text: string): string | undefined {
  let open: string | undefined;
  for (const line of text.split("\n")) {
    const match = FENCE.exec(line);
    if (!match?.[1]) continue;
    if (!open) open = match[1];
    else if (
      match[1][0] === open[0] &&
      match[1].length >= open.length &&
      /^\s*[`~]+\s*$/.test(line)
    )
      open = undefined;
  }
  return open;
}

// Emphasis, code spans and link text still open in the last paragraph are closed (or,
// for a link, held), so the words inside them show styled from the start.
function closeInline(text: string): string {
  const blank = text.lastIndexOf("\n\n");
  const paragraphStart = blank === -1 ? 0 : blank + 2;
  const paragraph = text.slice(paragraphStart);
  if (FENCE.test(paragraph)) return text;
  const withoutCode = paragraph.replace(/`[^`]*`/g, "");
  let out = text;
  // An unclosed link: its text waits for the link.
  const open = withoutCode.lastIndexOf("[");
  const tail = open === -1 ? "" : withoutCode.slice(open);
  if (open !== -1 && (!tail.includes("]") || (tail.includes("](") && !tail.includes(")")))) {
    const at = paragraph.lastIndexOf("[");
    out = text.slice(0, paragraphStart + at).replace(/\s+$/, "");
    return closeInline(out);
  }
  const markers = openMarkers(paragraph);
  const last = markers.at(-1);
  // An opener with nothing after it yet waits.
  if (last && last.at + last.marker.length === paragraph.trimEnd().length) {
    out = text.slice(0, paragraphStart + last.at).replace(/\s+$/, "");
    markers.pop();
  }
  // The rest close innermost first, right after the last word.
  if (markers.length > 0) out = out.replace(/\s+$/, "");
  for (const { marker } of markers.reverse()) out += marker;
  return out;
}

// Code spans, bold, strikethrough and italics left open, in the order they opened.
// A `*` that starts a line and is followed by a space is a list marker.
function openMarkers(paragraph: string): { marker: string; at: number }[] {
  const stack: { marker: string; at: number }[] = [];
  for (let i = 0; i < paragraph.length; ) {
    const inCode = stack.at(-1)?.marker === "`";
    let marker: string | undefined;
    if (paragraph[i] === "`") marker = "`";
    else if (!inCode && paragraph.startsWith("**", i)) marker = "**";
    else if (!inCode && paragraph.startsWith("~~", i)) marker = "~~";
    else if (!inCode && paragraph[i] === "*") {
      const lineStart =
        i === 0 ||
        paragraph[i - 1] === "\n" ||
        /^\s*$/.test(paragraph.slice(paragraph.lastIndexOf("\n", i - 1) + 1, i));
      if (!(lineStart && paragraph[i + 1] === " ")) marker = "*";
    }
    if (!marker) {
      i++;
      continue;
    }
    const index = stack.findIndex((open) => open.marker === marker);
    if (index !== -1 && (marker !== "`" || index === stack.length - 1)) stack.splice(index);
    else if (!inCode || marker === "`") stack.push({ marker, at: i });
    i += marker.length;
  }
  return stack;
}
