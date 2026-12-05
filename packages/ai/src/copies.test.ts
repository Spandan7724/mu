import { describe, expect, test } from "bun:test";
import { AiError, isAiError } from "./errors.ts";
import { withRetries } from "./retry.ts";

// A second copy of the module, as when an extension or a mismatched install brings its own.
function secondCopy(): Promise<typeof import("./errors.ts")> {
  return import(`./errors.ts?copy=${Math.random()}`);
}

describe("an AiError from another copy of the package", () => {
  test("is recognised, though instanceof fails", async () => {
    const copy = await secondCopy();
    const foreign = new copy.AiError("rate_limit", "slow down");
    expect(foreign instanceof AiError).toBe(false);
    expect(isAiError(foreign)).toBe(true);
    expect(isAiError(new AiError("api", "x"))).toBe(true);
    expect(isAiError(new Error("x"))).toBe(false);
    expect(isAiError({ kind: "rate_limit" })).toBe(false);
    expect(isAiError(undefined)).toBe(false);
  });

  test("is retried", async () => {
    const copy = await secondCopy();
    let calls = 0;
    const result = await withRetries(
      async () => {
        calls++;
        if (calls === 1) throw new copy.AiError("overloaded", "busy", { retryAfterMs: 1 });
        return "ok";
      },
      { maxRetries: 2 },
    );
    expect(result).toBe("ok");
    expect(calls).toBe(2);
  });
});
