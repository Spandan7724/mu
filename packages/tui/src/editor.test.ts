import { describe, expect, test } from "bun:test";
import { Editor } from "./components.ts";

function editor(text: string, offset?: number): Editor {
  const e = new Editor();
  e.setText(text);
  if (offset !== undefined) e.setOffset(offset);
  return e;
}

describe("editor line edits", () => {
  test("ctrl+u cuts to the line's start and ctrl+k to its end", () => {
    const e = editor("first\nhello world", 7);
    e.deleteToLineStart();
    expect([e.text, e.offset]).toEqual(["first\nello world", 6]);
    e.deleteToLineEnd();
    expect(e.text).toBe("first\n");
    // At a line's start or end they take the line break, as readline does.
    e.deleteToLineStart();
    expect(e.text).toBe("first");
    const joined = editor("a\nb", 1);
    joined.deleteToLineEnd();
    expect(joined.text).toBe("ab");
  });

  test("ctrl+w cuts the word before the cursor and the spaces after it", () => {
    const e = editor("run the tests  ");
    e.deleteWordBefore();
    expect(e.text).toBe("run the ");
    e.deleteWordBefore();
    expect(e.text).toBe("run ");
  });

  test("words move the cursor over a word and its spaces", () => {
    const e = editor("one two  three", 0);
    e.moveWord("right");
    expect(e.offset).toBe(3);
    e.moveWord("right");
    expect(e.offset).toBe(7);
    e.moveWord("left");
    expect(e.offset).toBe(4);
  });
});
