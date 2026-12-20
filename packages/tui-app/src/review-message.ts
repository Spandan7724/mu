// A message about lines of a diff: the words, where the lines are, and the lines as a
// patch. It is ordinary text, so a session, an undo or another surface needs nothing to
// carry it; the conversation recognises the shape and draws the patch as a diff.

import type { DiffLine } from "./cells.ts";

export interface ReviewNote {
  path: string;
  // `path:29–31`, `path:12 (removed)` or `path (whole file)`.
  where: string;
  text: string;
  quote: readonly DiffLine[];
  // About the file's whole diff rather than one place in it.
  whole: boolean;
  // The last line it is about, which it is drawn under.
  after?: DiffLine;
}

export interface ReviewPart {
  text: string;
  where: string;
  // Patch lines, sign first.
  patch: string[];
}

// Past this the agent reads the file instead: a new file can run to thousands of lines.
const QUOTE_LINES = 400;

const SIGNS = { add: "+", del: "-", context: " " } as const;

export function lineSpan(lines: readonly DiffLine[]): string {
  const span = (numbers: number[]) => {
    const [first, last] = [numbers[0], numbers.at(-1)];
    return first === last ? `${first}` : `${first}–${last}`;
  };
  const now = lines.flatMap((line) =>
    line.kind !== "del" && line.lineNumber !== undefined ? [line.lineNumber] : [],
  );
  if (now.length > 0) return `:${span(now)}`;
  const gone = lines.flatMap((line) => (line.lineNumber !== undefined ? [line.lineNumber] : []));
  return gone.length > 0 ? `:${span(gone)} (removed)` : "";
}

function patchLines(note: ReviewNote): string[] {
  if (note.quote.length === 0) return ["(no lines to show: a binary or empty file)"];
  const out: string[] = [];
  let skipped = note.whole;
  for (const line of note.quote.slice(0, QUOTE_LINES)) {
    if (line.kind === "gap") {
      skipped = true;
      continue;
    }
    if (skipped) out.push(`@@ line ${line.lineNumber} @@`);
    skipped = false;
    out.push(SIGNS[line.kind] + line.text);
  }
  const left = note.quote.length - QUOTE_LINES;
  if (left > 0) out.push(`(${left} more lines not shown: read the file)`);
  return out;
}

export function formatReview(notes: readonly ReviewNote[]): string {
  return notes
    .map((note) => {
      const patch = patchLines(note).join("\n");
      // A fence longer than any in the quoted lines, so they cannot end it.
      const longest = Math.max(2, ...(patch.match(/`{3,}/g) ?? []).map((run) => run.length));
      const fence = "`".repeat(longest + 1);
      return `${note.text.trim()}\n\n${note.where}\n${fence}diff\n${patch}\n${fence}`;
    })
    .join("\n\n");
}

const PLACE = /^\S.*(?::\d+(?:–\d+)?(?: \(removed\))?| \(whole file\))$/;

// The parts of a message formatReview wrote; undefined for any other text.
export function parseReview(text: string): ReviewPart[] | undefined {
  if (!text.includes("\n```")) return undefined;
  const lines = text.split("\n");
  const parts: ReviewPart[] = [];
  let start = 0;
  for (let i = 2; i < lines.length; i++) {
    const fence = /^(`{3,})diff$/.exec(lines[i] ?? "")?.[1];
    const where = lines[i - 1] ?? "";
    if (!fence || lines[i - 2] !== "" || !PLACE.test(where)) continue;
    const end = lines.indexOf(fence, i + 1);
    if (end === -1) return undefined;
    parts.push({
      text: lines.slice(start, i - 2).join("\n"),
      where,
      patch: lines.slice(i + 1, end),
    });
    // Parts follow one another after one blank line, and the last one ends the text.
    if (end + 1 < lines.length && lines[end + 1] !== "") return undefined;
    start = end + 2;
    i = end + 3;
  }
  return parts.length > 0 && start >= lines.length ? parts : undefined;
}
