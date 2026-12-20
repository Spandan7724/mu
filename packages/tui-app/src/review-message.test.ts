import { describe, expect, test } from "bun:test";
import { type DiffLine, userCell } from "./cells.ts";
import { formatReview, parseReview, type ReviewNote } from "./review-message.ts";

const lines: DiffLine[] = [
  { kind: "context", lineNumber: 4, oldLineNumber: 4, text: "a" },
  { kind: "del", lineNumber: 5, text: "old" },
  { kind: "add", lineNumber: 5, text: "new" },
];
const note = (change: Partial<ReviewNote> = {}): ReviewNote => ({
  path: "src/a.ts",
  where: "src/a.ts:4–5",
  text: "why?",
  quote: lines,
  whole: false,
  ...change,
});

describe("messages about a diff", () => {
  test("carry the words, the place and the lines as a patch", () => {
    expect(formatReview([note()])).toBe("why?\n\nsrc/a.ts:4–5\n```diff\n a\n-old\n+new\n```");
  });

  test("read back as the parts they were written from", () => {
    const text = formatReview([
      note({ text: "first\n\nwith a blank line" }),
      note({ where: "src/b.ts (whole file)", text: "second", whole: true }),
      note({ where: "src/c.ts:7 (removed)", text: "third" }),
    ]);
    const parts = parseReview(text);
    expect(parts?.map((part) => [part.text, part.where])).toEqual([
      ["first\n\nwith a blank line", "src/a.ts:4–5"],
      ["second", "src/b.ts (whole file)"],
      ["third", "src/c.ts:7 (removed)"],
    ]);
    expect(parts?.[1]?.patch[0]).toBe("@@ line 4 @@");
  });

  test("quoted fences cannot end the patch", () => {
    const quote: DiffLine[] = [{ kind: "add", lineNumber: 1, text: "````" }];
    const text = formatReview([note({ where: "README.md:1", quote })]);
    expect(text).toContain("`````diff\n+````\n`````");
    expect(parseReview(text)?.[0]?.patch).toEqual(["+````"]);
  });

  test("other text stays as written", () => {
    for (const text of [
      "look:\n\n```diff\n-a\n+b\n```",
      "fix\n\nsrc/a.ts:4\n```diff\n+b\n```\nand this too",
      "fix\n\nsrc/a.ts:4\n```diff\n+b",
      "plain",
    ])
      expect(parseReview(text)).toBeUndefined();
  });

  test("a very long quote says how much was left out", () => {
    const quote = Array.from(
      { length: 1000 },
      (_, i): DiffLine => ({ kind: "add", lineNumber: i + 1, text: `l${i}` }),
    );
    const text = formatReview([note({ quote })]);
    expect(text).toContain("+l399\n(600 more lines not shown: read the file)\n```");
  });

  test("the conversation shows the place, a cut patch and the words", () => {
    const ctx = { width: 60, depth: "none" as const };
    const quote = Array.from(
      { length: 10 },
      (_, i): DiffLine => ({ kind: "add", lineNumber: i + 1, text: `l${i}` }),
    );
    const rows = userCell(formatReview([note({ where: "src/a.ts:1–10", quote })]), ctx);
    expect(rows[0]).toBe("  src/a.ts:1–10");
    expect(rows).toContain("  + l7");
    expect(rows.join("\n")).toContain("… 2 more lines");
    expect(rows.join("\n")).not.toContain("```");
    expect(rows.at(-1)?.trim()).toBe("why?");
  });

  test("a whole file shows only its name and counts; queued ones, the words", () => {
    const ctx = { width: 80, depth: "none" as const };
    const text = formatReview([note({ where: "src/a.ts (whole file)", whole: true })]);
    expect(userCell(text, ctx)[0]).toBe("  src/a.ts whole file  +1 −1");
    expect(userCell(text, ctx, { queued: true, note: "queued" }).join("")).toContain(
      "why? (src/a.ts (whole file)) · queued",
    );
  });
});
