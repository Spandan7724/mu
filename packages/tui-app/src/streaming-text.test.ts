import { describe, expect, test } from "bun:test";
import { settledStreamingText } from "./streaming-text.ts";

describe("settled streaming text", () => {
  test("stops at the last whole word", () => {
    expect(settledStreamingText("The first approach keeps o")).toBe("The first approach keeps");
    expect(settledStreamingText("The first ")).toBe("The first ");
    expect(settledStreamingText("Hello")).toBe("");
  });

  test("closes bold and code spans that are still open", () => {
    expect(settledStreamingText("keeps **every row in")).toBe("keeps **every row**");
    expect(settledStreamingText("keeps **every*")).toBe("keeps");
    expect(settledStreamingText("call `rowsFor with")).toBe("call `rowsFor`");
    expect(settledStreamingText("keeps ** ")).toBe("keeps");
    expect(settledStreamingText("That is ~~Old claim ")).toBe("That is ~~Old claim~~");
    expect(settledStreamingText("in *some words in")).toBe("in *some words*");
    expect(settledStreamingText("**bold `code and")).toBe("**bold `code`**");
    // A star that starts a list item is not emphasis.
    expect(settledStreamingText("* first item ")).toBe("* first item ");
  });

  test("holds link text until the link, not brackets", () => {
    expect(settledStreamingText("see the [standard library](https://en ")).toBe("see the");
    expect(settledStreamingText("see the [standard libr")).toBe("see the");
    expect(settledStreamingText("index array[0] then ")).toBe("index array[0] then ");
  });

  test("waits for a list item's first word and a fence's newline", () => {
    expect(settledStreamingText("Points:\n\n- ")).toBe("Points:\n\n");
    expect(settledStreamingText("Points:\n\n- Compl")).toBe("Points:\n\n");
    expect(settledStreamingText("Points:\n\n- Complexity is ")).toBe("Points:\n\n- Complexity is ");
    expect(settledStreamingText("Code:\n\n```t")).toBe("Code:\n\n");
  });

  test("code inside a fence shows as it arrives", () => {
    expect(settledStreamingText("```ts\nconst x = rowsF")).toBe("```ts\nconst x =");
    expect(settledStreamingText("```ts\n  return")).toBe("```ts\n");
    expect(settledStreamingText("```ts\nconst x = 1; ")).toBe("```ts\nconst x = 1; ");
    expect(settledStreamingText("```ts\nconst x = 1;\n``")).toBe("```ts\nconst x = 1;\n");
  });

  test("a table grows a whole row at a time", () => {
    const head = "Compare:\n\n| A | B |\n| --- | --- |\n";
    // The header waits for its delimiter and first row.
    expect(settledStreamingText("Compare:\n\n| A | B |\n| --")).toBe("Compare:\n");
    expect(settledStreamingText("Compare:\n\n| A | B |\n")).toBe("Compare:\n");
    // Then rows show once complete; the one being written waits.
    expect(settledStreamingText(`${head}| one | t`)).toBe("Compare:\n");
    expect(settledStreamingText(head)).toBe("Compare:\n");
    expect(settledStreamingText(`${head}| one | two |\n`)).toBe(`${head}| one | two |\n`);
    expect(settledStreamingText(`${head}| one | two |\n| thr`)).toBe(`${head}| one | two |\n`);
    expect(settledStreamingText(`${head}| one | two |\n\nAfter `)).toBe(
      `${head}| one | two |\n\nAfter `,
    );
  });
});
