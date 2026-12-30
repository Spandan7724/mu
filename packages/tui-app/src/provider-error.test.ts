import { expect, test } from "bun:test";
import { providerErrorText } from "./provider-error.ts";

test("usage limits show only the wait time", () => {
  const error = { type: "usage_limit_reached", plan_type: "plus", resets_in_seconds: 4099 };
  expect(providerErrorText(JSON.stringify({ error }))).toBe(
    "Usage limit reached. Try again in about 69 min.",
  );
});

test("an OpenCode Go limit names itself and the ways to keep going", () => {
  const metadata = { workspace: "wrk_1", limitName: "5 hour" };
  const text =
    'OpenCode Go 5 hour limit reached. Switch to a free model, or turn on "Use balance" in the OpenCode Console.';
  const error = { type: "GoUsageLimitError", message: "Go usage limit exceeded" };
  expect(providerErrorText(JSON.stringify({ type: "error", error, metadata }))).toBe(text);
  const details = [{ reason: "GoUsageLimitError", metadata }];
  expect(providerErrorText(JSON.stringify({ error: { code: 429, details } }))).toBe(text);
  expect(providerErrorText(JSON.stringify({ error }))).toStartWith("OpenCode Go usage limit");
});

test("provider errors omit payloads and fetch debugging advice", () => {
  expect(providerErrorText("{" + '"error":{"message":"Slow down"}}')).toBe("Slow down");
  expect(
    providerErrorText(
      "ECONNRESET: The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()",
    ),
  ).toBe("Connection lost");
  expect(providerErrorText("Missing API key")).toBe("Missing API key");
});
