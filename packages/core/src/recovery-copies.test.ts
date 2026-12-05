import { describe, expect, test } from "bun:test";
import { isContextTooLongError } from "./recovery.ts";

describe("context-overflow recovery", () => {
  test("recognises an AiError from another copy of the ai package by its kind", async () => {
    const path = "../../ai/src/errors.ts?copy";
    const copy: typeof import("@mu-agent/ai") = await import(path);
    expect(isContextTooLongError(new copy.AiError("context_too_long", "request rejected"))).toBe(
      true,
    );
    expect(isContextTooLongError(new copy.AiError("api", "request rejected"))).toBe(false);
  });
});
