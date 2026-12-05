import { expect, test } from "bun:test";
import { rewriteDeclaration } from "./build-layer.ts";

test("declarations point relative imports at the emitted .js files", () => {
  const source = [
    'import type { A } from "./types.ts";',
    'export { B } from "../stream.ts";',
    'export type C = import("./c.ts").C;',
    'import { D } from "@mu-agent/ai";',
    'import { E } from "./e.js";',
  ].join("\n");
  expect(rewriteDeclaration(source)).toBe(
    [
      'import type { A } from "./types.js";',
      'export { B } from "../stream.js";',
      'export type C = import("./c.js").C;',
      'import { D } from "@mu-agent/ai";',
      'import { E } from "./e.js";',
    ].join("\n"),
  );
});
