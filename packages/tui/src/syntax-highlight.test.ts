import { expect, spyOn, test } from "bun:test";
import hljs from "./highlight-js.js";
import { renderMarkdown } from "./markdown.ts";
import { growingCodeParts } from "./syntax-highlight.ts";

test("matching lookahead colors do not settle a part inside a multiline comment", () => {
  const start = [
    "```ts",
    ...Array(31).fill("const a = 1;"),
    "/*",
    ...Array(8).fill("// note"),
  ].join("\n");
  renderMarkdown(start.slice(0, -1), 80, "truecolor");
  renderMarkdown(start, 80, "truecolor");
  const next = `${start}\nconst hidden = 3;`;
  expect(renderMarkdown(next, 80, "truecolor")).toEqual(
    renderMarkdown(`${next}\n\`\`\``, 80, "truecolor"),
  );
});

test("a newline after a single-line comment still permits a streaming split", () => {
  const code = Array(40).fill("const b = 1; // note").join("\n");
  growingCodeParts(code, "ts");
  const parts = growingCodeParts(`${code} `, "ts");
  expect(parts).toHaveLength(2);
  expect(parts.join("\n")).toBe(`${code} `);
});

test("uncolored streaming fences never invoke the syntax parser", () => {
  const parse = spyOn(hljs, "highlight");
  try {
    const code = `\`\`\`ts\n${Array(40).fill("let plain = 1;").join("\n")}`;
    renderMarkdown(code, 80, "none");
    renderMarkdown(`${code}\n`, 80, "none");
    expect(parse).not.toHaveBeenCalled();
  } finally {
    parse.mockRestore();
  }
});
