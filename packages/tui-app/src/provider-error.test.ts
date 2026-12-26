import { expect, test } from "bun:test";
import { providerErrorText } from "./provider-error.ts";

test("usage limits show only the wait time", () => {
  const error = { type: "usage_limit_reached", plan_type: "plus", resets_in_seconds: 4099 };
  expect(providerErrorText(JSON.stringify({ error }))).toBe(
    "Usage limit reached. Try again in about 69 min.",
  );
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
