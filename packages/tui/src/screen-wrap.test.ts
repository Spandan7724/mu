import { afterEach, describe, expect, test } from "bun:test";
import { ScrollView } from "./screen-scroll.ts";
import { stripAnsi } from "./style.ts";
import { stringWidth } from "./width.ts";
import { SOFT_WRAP, SOFT_WRAP_SPACE, setSoftWrapMarks, terminalRows, wrapLine } from "./wrap.ts";

afterEach(() => setSoftWrapMarks(false));

function view(rows: string[], width = 20) {
  const scroll = new ScrollView();
  scroll.setItems([{ id: "a", version: 1, render: () => rows }]);
  scroll.setSize(width, 10);
  scroll.layout();
  return scroll;
}

describe("soft-wrap marks", () => {
  test("are off by default, so inline rows are unchanged", () => {
    const rows = wrapLine("one two three four five six", 10);
    expect(rows.join("")).not.toContain("\u001b");
  });

  test("mark each broken row with whether the break took a space", () => {
    setSoftWrapMarks(true);
    const words = wrapLine("one two three four", 9);
    expect(words.slice(0, -1).every((row) => row.endsWith(SOFT_WRAP_SPACE))).toBe(true);
    expect(words.at(-1)).not.toContain("\u001b");
    const long = wrapLine("abcdefghijklmnop", 6);
    expect(long[0]?.endsWith(SOFT_WRAP)).toBe(true);
    // The marks have no width and vanish from plain text.
    for (const row of [...words, ...long]) expect(stringWidth(row)).toBeLessThanOrEqual(9);
    expect(stripAnsi(long.join(""))).toBe("abcdefghijklmnop");
  });

  test("a copy joins wrapped rows into the line they came from", () => {
    setSoftWrapMarks(true);
    const rows = [
      ...wrapLine("  the quick brown fox jumps over the lazy dog", 16, "  "),
      ...wrapLine("  https://example.com/a/very/long/path", 16, "  "),
      "  next paragraph",
    ];
    const scroll = view(rows);
    scroll.selection = {
      anchor: { id: "a", row: 0, col: 0 },
      head: { id: "a", row: rows.length - 1, col: 40 },
    };
    expect(scroll.selectedText().split("\n")).toEqual([
      "  the quick brown fox jumps over the lazy dog",
      "  https://example.com/a/very/long/path",
      "  next paragraph",
    ]);
  });

  test("a copy keeps a coloured space the line broke at", () => {
    setSoftWrapMarks(true);
    const line = 'load("a fairly long argument", "and another one")';
    for (const color of ["\u001b[32m", "\u001b[38;2;1;2;3m"])
      for (let width = 8; width <= 40; width++) {
        const rows = wrapLine(`${color}${line}\u001b[0m`, width);
        const scroll = view(rows, width);
        scroll.selection = {
          anchor: { id: "a", row: 0, col: 0 },
          head: { id: "a", row: rows.length - 1, col: width },
        };
        expect(scroll.selectedText()).toBe(line);
      }
  });

  test("a triple click takes the whole wrapped line without its indent", () => {
    setSoftWrapMarks(true);
    const rows = ["  heading", ...wrapLine("    alpha beta gamma delta epsilon", 14, "    ")];
    const scroll = view(rows);
    const line = scroll.lineAround({ id: "a", row: 2, col: 5 });
    expect(line?.anchor).toEqual({ id: "a", row: 1, col: 4 });
    scroll.selection = line;
    expect(scroll.selectedText()).toBe("alpha beta gamma delta epsilon");
  });

  test("marks survive being wrapped again as terminal rows", () => {
    setSoftWrapMarks(true);
    const markdown = wrapLine("alpha beta gamma delta", 12);
    expect(markdown[0]?.endsWith(SOFT_WRAP_SPACE)).toBe(true);
    const rows = terminalRows(markdown, 40);
    expect(rows[0]?.endsWith(SOFT_WRAP_SPACE)).toBe(true);
    expect(rows.at(-1)?.includes(SOFT_WRAP)).toBe(false);
  });
});
