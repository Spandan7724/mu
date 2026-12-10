import { describe, expect, test } from "bun:test";
import { App } from "./app.ts";
import { stripAnsi } from "./style.ts";

function app(width = 60) {
  return new App({
    width,
    depth: "none",
    model: "fake/fake-1",
    callbacks: { onSubmit: () => {}, onAbort: () => {}, onExit: () => {} },
  });
}

function rowsItems(target: App) {
  return (target.conversation()?.transcript ?? []).filter((item) => item.kind === "lines");
}

describe("conversation model", () => {
  test("rows App draws keep the inline rows and can be drawn at another width", () => {
    const target = app(60);
    target.handleEvent({ type: "agent_start" });
    target.handleEvent({
      type: "provider_retry",
      scope: "request",
      errorMessage: "the provider is overloaded and asked mu to wait before trying again",
      delayMs: 2_000,
      attempt: 1,
      maxAttempts: 5,
    });
    target.handleEvent({ type: "agent_end", messages: [], reason: "done" });
    const items = rowsItems(target);
    expect(items.length).toBe(2);
    for (const item of items) {
      if (item.kind !== "lines") continue;
      expect(item.render).toBeDefined();
      // At the inline width the redraw is exactly what the inline view shows.
      expect(item.render?.(60)).toEqual(item.lines);
    }
    const retry = items[0];
    if (retry?.kind !== "lines") throw new Error("expected a retry row");
    const narrow = retry.render?.(30) ?? [];
    expect(narrow.length).toBeGreaterThan(retry.lines.length);
    expect(narrow.every((line) => stripAnsi(line).length <= 30)).toBe(true);
  });

  test("the version changes with the transcript", () => {
    const target = app();
    const before = target.conversation()?.transcriptVersion ?? 0;
    target.appendTranscript(["  a notice"]);
    expect(target.conversation()?.transcriptVersion).toBeGreaterThan(before);
    expect(target.conversation("side")).toBeUndefined();
  });
});
