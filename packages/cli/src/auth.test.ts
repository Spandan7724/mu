import { expect, test } from "bun:test";
import { findModel, getProvider } from "@mu-agent/ai";
import { muCredentialResolver } from "./auth.ts";

const nothingStored = async () => undefined;

test("a stored credential or an environment key is used as before", async () => {
  const stored = muCredentialResolver(async () => ({ type: "apiKey", apiKey: "saved" }), {});
  expect(await stored("anthropic")).toEqual({ type: "apiKey", apiKey: "saved" });
  const fromEnv = muCredentialResolver(nothingStored, { ANTHROPIC_API_KEY: "env" });
  expect(await fromEnv("anthropic")).toBeUndefined();
});

test("missing credentials end the reply with an auth error that names /login", async () => {
  const resolve = muCredentialResolver(nothingStored, {});
  const model = findModel("anthropic/claude-sonnet-5");
  if (!model) throw new Error("model missing from the catalog");
  const reply = await getProvider("anthropic")
    .stream(
      model,
      { messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 0 }] },
      { getCredentials: () => resolve("anthropic") },
    )
    .result();
  expect(reply.stopReason).toBe("error");
  expect(reply.errorKind).toBe("auth");
  expect(reply.errorMessage).toBe(
    'No credentials for provider "anthropic" (set ANTHROPIC_API_KEY or run /login)',
  );
});
