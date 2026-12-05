import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { check, scan } from "./layer-identity.ts";

describe("layer identity", () => {
  test("flags the product name, its folder and variables, and Bun calls", () => {
    const source = [
      'import { x } from "@mu-agent/core";',
      'import { y } from "bun:sqlite";',
      'const prompt = "You are mu, an assistant";',
      'const dir = join(home, ".mu", "sessions");',
      "const depth = process.env.MU_FORCE_COLOR;",
      "await Bun.sleep(5);",
      "const page = `<html>\n<title>mu — $" + "{heading}</title>`;",
      '// mu in a comment is fine; "mu" too',
      'const ok = "music, emu and @mu-agent/ai are fine";',
    ].join("\n");
    expect(scan("a.ts", source).map((hit) => `${hit.line}:${hit.rule}`)).toEqual([
      "2:bun",
      "3:identity",
      "4:identity",
      "5:env",
      "6:bun",
      "8:identity",
    ]);
  });

  test("the repository passes, with no stale allowlist entries", () => {
    expect(check(join(import.meta.dir, ".."))).toEqual({ hits: [], stale: [] });
  });
});
