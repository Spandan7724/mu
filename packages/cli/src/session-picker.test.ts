import { describe, expect, test } from "bun:test";
import { MemorySessionStore, SESSION_VERSION, SessionTree, userMessage } from "@mu-agent/core";
import {
  allFolderResumeItems,
  normalizeSessionTitle,
  recentSessions,
  resumePickerItems,
  sessionPickerLabel,
  sessionPreview,
  shellQuote,
} from "./session-picker.ts";

function session(
  id: string,
  firstPrompt?: string,
  createdAt = "2026-07-27T00:00:00.000Z",
  header: { profile?: string; environment?: Record<string, string> } = {},
): SessionTree {
  const tree = new SessionTree({
    type: "session",
    version: SESSION_VERSION,
    id,
    createdAt,
    profile: header.profile ?? "coding",
    environment: header.environment ?? {},
  });
  if (firstPrompt !== undefined) tree.appendMessage(userMessage(firstPrompt));
  return tree;
}

// The listing tests compare labels and order; previews have their own tests.
const withoutPreview = (items: { preview?: unknown }[]) =>
  items.map(({ preview: _preview, ...item }) => item);

describe("resume picker labels", () => {
  test("normalizes entered titles", () => {
    expect(normalizeSessionTitle("  Authentication\n cleanup  ")).toBe("Authentication cleanup");
  });

  test("prefers a saved conversation title", () => {
    const tree = session("session-a", "first prompt");
    tree.setTitle("  Authentication\n cleanup  ");

    expect(sessionPickerLabel(tree, "session-a")).toBe("Authentication cleanup");
  });

  test("uses the first user message and normalizes it to one line", () => {
    const tree = session("session-a", "  fix the login\n\nflow  ");
    tree.appendMessage(userMessage("this later message is not the title"));

    expect(sessionPickerLabel(tree, "session-a")).toBe("fix the login flow");
  });

  test("uses the first user message on the active branch", () => {
    const tree = session("session-a", "abandoned prompt");
    tree.fork(null);
    tree.appendMessage(userMessage("current branch prompt"));

    expect(sessionPickerLabel(tree, "session-a")).toBe("current branch prompt");
  });

  test("falls back to the session id when no text prompt is available", () => {
    expect(sessionPickerLabel(session("session-a"), "session-a")).toBe("session-a");
  });

  test("keeps duplicate prompts mapped to their distinct session ids", async () => {
    const store = new MemorySessionStore();
    await store.save("session-a", session("session-a", "same prompt"));
    await store.save("session-b", session("session-b", "same prompt"));

    expect(withoutPreview(await resumePickerItems(store))).toEqual([
      { label: "same prompt", value: "session-a" },
      { label: "same prompt", value: "session-b" },
    ]);
  });

  test("orders sessions from newest to oldest regardless of store order", async () => {
    const store = new MemorySessionStore();
    await store.save("oldest", session("oldest", "old work", "2026-07-25T12:00:00.000Z"));
    await store.save("newest", session("newest", "new work", "2026-07-27T12:00:00.000Z"));
    await store.save("middle", session("middle", "middle work", "2026-07-26T12:00:00.000Z"));

    expect((await resumePickerItems(store)).map((item) => item.value)).toEqual([
      "newest",
      "middle",
      "oldest",
    ]);
  });

  test("a fork says which session it came from", async () => {
    const store = new MemorySessionStore();
    await store.save("parent", session("parent", "explain js", "2026-07-25T12:00:00.000Z"));
    const fork = new SessionTree({
      type: "session",
      version: SESSION_VERSION,
      id: "child",
      createdAt: "2026-07-26T12:00:00.000Z",
      profile: "coding",
      environment: {},
      forkedFrom: { sessionId: "parent", entryId: null },
    });
    fork.appendMessage(userMessage("explain ts"));
    await store.save("child", fork);
    const orphan = new SessionTree({
      ...(fork.header as NonNullable<typeof fork.header>),
      id: "orphan",
      createdAt: "2026-07-27T12:00:00.000Z",
      forkedFrom: { sessionId: "deleted", entryId: null },
    });
    await store.save("orphan", orphan);

    expect(withoutPreview(await resumePickerItems(store))).toEqual([
      { label: "orphan", value: "orphan", description: "forked from deleted" },
      { label: "explain ts", value: "child", description: "forked from explain js" },
      { label: "explain js", value: "parent" },
    ]);
  });

  test("a corrupt session remains selectable by its id", async () => {
    const items = await resumePickerItems({
      list: async () => ["broken-session"],
      load: async () => {
        throw new Error("bad jsonl");
      },
    });

    expect(items).toEqual([{ label: "broken-session", value: "broken-session" }]);
  });
});

describe("resume preview", () => {
  test("shows the last prompt and the reply after it", () => {
    const tree = session("session-a", "first prompt");
    tree.appendMessage(userMessage("latest prompt"));
    tree.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "the answer" }],
      model: "fake/fake-1",
      usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      stopReason: "end",
      timestamp: 1,
    });
    expect(sessionPreview(tree)).toEqual([
      { who: "you", text: "latest prompt" },
      { who: "mu", text: "the answer" },
    ]);
  });

  test("has nothing without a prompt", () => {
    expect(sessionPreview(session("session-a"))).toBeUndefined();
  });
});

describe("every folder's sessions", () => {
  test("lists one profile's sessions from every store, newest first, by folder", async () => {
    const here = new MemorySessionStore();
    const there = new MemorySessionStore();
    await here.save(
      "a",
      session("a", "older here", "2026-07-01T00:00:00.000Z", {
        environment: { directory: "/home/me/code/mu" },
      }),
    );
    await there.save(
      "b",
      session("b", "newer there", "2026-07-02T00:00:00.000Z", {
        environment: { directory: "/srv/other app" },
      }),
    );
    await there.save(
      "c",
      session("c", "a browser task", "2026-07-03T00:00:00.000Z", { profile: "browser" }),
    );
    const { items, folders } = await allFolderResumeItems([here, there], "coding", "/home/me");
    expect(items.map(({ label, description }) => ({ label, description }))).toEqual([
      { label: "newer there", description: "/srv/other app" },
      { label: "older here", description: "~/code/mu" },
    ]);
    expect(folders.get("b")).toBe("/srv/other app");
    expect(shellQuote(folders.get("b") ?? "")).toBe("'/srv/other app'");
    expect(shellQuote("/home/me/code/mu")).toBe("/home/me/code/mu");
    expect(shellQuote("/tmp/it's")).toBe(`'/tmp/it'\\''s'`);
  });
});

describe("recent sessions", () => {
  test("names each by title or first prompt, without the current or unnamed ones", async () => {
    const store = {
      async *recent() {
        for (const [i, [id, prompt]] of [
          ["now", "current"],
          ["a", "fix \u001b[31mthe\nbuild"],
          ["empty", undefined],
          ["b", "second"],
          ["c", "third"],
          ["d", "fourth"],
        ].entries() as Iterable<[number, [string, string | undefined]]>)
          yield { sessionId: id, usedAt: 100 - i, start: session(id, prompt) };
      },
    };
    const found = await recentSessions(store, "now");
    expect(found.map((item) => [item.id, item.title])).toEqual([
      ["a", "fix the build"],
      ["b", "second"],
      ["c", "third"],
    ]);
  });
});
