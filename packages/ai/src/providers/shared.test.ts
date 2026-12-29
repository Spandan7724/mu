import { describe, expect, test } from "bun:test";
import { AiError } from "../errors.ts";
import { postSse } from "./shared.ts";

// Accepts the request and never answers, like a dropped connection nobody closed.
const silent = ((_url: string, init: RequestInit) =>
  new Promise((_, reject) => {
    init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
  })) as unknown as typeof fetch;

describe("postSse", () => {
  test("a reply that never begins counts as a dropped connection, which is retried", async () => {
    const failure = await postSse("https://a.test", {}, {}, { fetch: silent, idleTimeoutMs: 20 })
      .then(() => undefined)
      .catch((error) => error);
    expect(failure).toBeInstanceOf(AiError);
    expect(failure).toMatchObject({ kind: "network", retryable: true });
    expect(failure.message).toContain("no reply from the provider");
  });

  test("the caller's own abort is passed on as it is", async () => {
    const mine = new AbortController();
    const reply = postSse("https://a.test", {}, {}, { fetch: silent, signal: mine.signal });
    mine.abort(new Error("stopped"));
    expect(reply).rejects.toThrow("stopped");
  });

  test("0 waits without end", async () => {
    const reply = postSse("https://a.test", {}, {}, { fetch: silent, idleTimeoutMs: 0 });
    expect(await Promise.race([reply, Bun.sleep(40).then(() => "waiting")])).toBe("waiting");
  });
});
