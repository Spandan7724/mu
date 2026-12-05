import { describe, expect, test } from "bun:test";
import { customMessage, userMessage } from "./messages.ts";
import {
  MemorySessionStore,
  migrateSession,
  parseSession,
  SESSION_VERSION,
  type SessionMigration,
  SessionTree,
  serializeSession,
} from "./session.ts";

function newTree(): SessionTree {
  return new SessionTree({
    type: "session",
    version: SESSION_VERSION,
    id: "s1",
    createdAt: "2026-07-26T00:00:00.000Z",
    profile: "coding",
    environment: { scope: "test" },
  });
}

function assistant(text: string, signature?: string) {
  return {
    role: "assistant" as const,
    content: signature
      ? [
          { type: "thinking" as const, thinking: "reasoning", signature },
          { type: "text" as const, text },
        ]
      : [{ type: "text" as const, text }],
    model: "fake/fake-1",
    usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
    stopReason: "end" as const,
    timestamp: 1,
  };
}

describe("SessionTree", () => {
  test("writes and reloads a JSONL tree", () => {
    const tree = newTree();
    tree.appendMessage(userMessage("hello"));
    tree.appendMessage(assistant("hi there"));

    const jsonl = tree.toJsonl();
    expect(jsonl.split("\n").filter(Boolean).length).toBe(3); // header + 2
    const reloaded = SessionTree.fromJsonl(jsonl);
    expect(reloaded.header?.id).toBe("s1");
    expect(reloaded.messagesAt().length).toBe(2);
    expect(reloaded.toJsonl()).toBe(jsonl);
  });

  test("thinking signatures round-trip through storage", () => {
    const tree = newTree();
    tree.appendMessage(assistant("answer", "SIG_ROUNDTRIP"));
    const reloaded = SessionTree.fromJsonl(tree.toJsonl());
    const message = reloaded.messagesAt()[0];
    expect(message?.role).toBe("assistant");
    if (message?.role === "assistant") {
      const thinking = message.content.find((c) => c.type === "thinking");
      expect(thinking?.type === "thinking" && thinking.signature).toBe("SIG_ROUNDTRIP");
    }
  });

  test("web search activity and citations round-trip through storage", () => {
    const tree = newTree();
    tree.appendMessage({
      ...assistant("answer"),
      content: [
        {
          type: "webSearch",
          id: "ws_1",
          status: "completed",
          action: { type: "search", query: "mu agent" },
        },
        {
          type: "text",
          text: "answer",
          citations: [{ url: "https://example.com", title: "Example", startIndex: 0, endIndex: 6 }],
        },
      ],
    });

    expect(SessionTree.fromJsonl(tree.toJsonl()).messagesAt()).toEqual(tree.messagesAt());
  });

  test("subagent usage on tool results round-trips through storage", () => {
    const tree = newTree();
    tree.appendMessage({
      role: "toolResult",
      toolCallId: "task-1",
      toolName: "task",
      content: [{ type: "text", text: "done" }],
      usage: {
        inputTokens: 12,
        outputTokens: 4,
        cacheReadTokens: 3,
        cacheWriteTokens: 0,
      },
      isError: false,
      timestamp: 1,
    });

    const [message] = SessionTree.fromJsonl(tree.toJsonl()).messagesAt();
    expect(message?.role === "toolResult" && message.usage).toEqual({
      inputTokens: 12,
      outputTokens: 4,
      cacheReadTokens: 3,
      cacheWriteTokens: 0,
    });
  });

  test("entries form a parent chain", () => {
    const tree = newTree();
    const a = tree.appendMessage(userMessage("a"));
    const b = tree.appendMessage(userMessage("b"));
    expect(a.parentId).toBeNull();
    expect(b.parentId).toBe(a.id);
    expect(tree.activePath().map((e) => e.id)).toEqual([a.id, b.id]);
  });

  test("fork branches from an arbitrary entry", () => {
    const tree = newTree();
    const first = tree.appendMessage(userMessage("shared"));
    tree.appendMessage(userMessage("branch-1"));
    expect(tree.messagesAt().length).toBe(2);

    tree.fork(first.id);
    tree.appendMessage(userMessage("branch-2"));

    const texts = tree
      .messagesAt()
      .map((m) => (m.role === "user" && m.content[0]?.type === "text" ? m.content[0].text : ""));
    expect(texts).toEqual(["shared", "branch-2"]);
    // The abandoned branch is still on disk — nothing is destroyed by forking.
    expect(tree.all().length).toBe(4);
  });

  test("forking from an unknown entry throws", () => {
    const tree = newTree();
    expect(() => tree.fork("nope")).toThrow("unknown entry");
  });

  test("resume reconstructs the active branch only", () => {
    const tree = newTree();
    const root = tree.appendMessage(userMessage("root"));
    tree.appendMessage(userMessage("dead-end"));
    tree.fork(root.id);
    tree.appendMessage(userMessage("live"));

    const reloaded = SessionTree.fromJsonl(tree.toJsonl());
    // Reload replays in file order, so head is the last written entry.
    const texts = reloaded
      .messagesAt()
      .map((m) => (m.role === "user" && m.content[0]?.type === "text" ? m.content[0].text : ""));
    expect(texts).toEqual(["root", "live"]);
  });

  test("compaction entry rebuilds context as summary + tail", () => {
    const tree = newTree();
    tree.appendMessage(userMessage("old-1"));
    tree.appendMessage(userMessage("old-2"));
    const kept = tree.appendMessage(userMessage("kept"));
    tree.append({
      type: "compaction",
      summary: "Earlier discussion summarized.",
      carryover: { files: ["a", "b"] },
      firstKeptEntryId: kept.id,
    });
    tree.appendMessage(userMessage("after"));

    const messages = tree.messagesAt();
    const texts = messages.map((m) =>
      m.role === "custom" || m.role === "user"
        ? m.content[0]?.type === "text"
          ? m.content[0].text
          : ""
        : "",
    );
    expect(texts[0]).toContain("Earlier discussion summarized.");
    expect(texts[0]).toContain('"files"');
    expect(texts.slice(1)).toEqual(["kept", "after"]);
    expect(messages[0]?.role).toBe("custom");
  });

  test("a compaction entry's compactor usage survives a JSONL round-trip", () => {
    const tree = newTree();
    tree.appendMessage(userMessage("old-1"));
    const kept = tree.appendMessage(userMessage("kept"));
    const usage = {
      inputTokens: 1200,
      outputTokens: 300,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0.01,
    };
    tree.append({
      type: "compaction",
      summary: "Earlier discussion summarized.",
      firstKeptEntryId: kept.id,
      usage,
    });

    const reloaded = SessionTree.fromJsonl(tree.toJsonl());
    const entry = reloaded.activePath().find((e) => e.type === "compaction");
    expect(entry?.type === "compaction" && entry.usage).toEqual(usage);
  });

  test("a malformed compaction anchor preserves the original transcript", () => {
    const tree = newTree();
    tree.appendMessage(userMessage("old-1"));
    tree.appendMessage(userMessage("old-2"));
    tree.append({
      type: "compaction",
      summary: "must not replace history",
      firstKeptEntryId: "missing",
    });
    tree.appendMessage(userMessage("after"));

    const texts = tree
      .messagesAt()
      .filter((message) => message.role === "user")
      .map((message) => (message.content[0]?.type === "text" ? message.content[0].text : ""));
    expect(texts).toEqual(["old-1", "old-2", "after"]);
    expect(tree.messagesAt().some((message) => message.role === "custom")).toBe(false);
  });

  test("microcompaction replacements survive a JSONL round-trip", () => {
    const tree = newTree();
    const result = tree.appendMessage({
      role: "toolResult",
      toolCallId: "call",
      toolName: "read",
      content: [{ type: "text", text: "large output" }],
      isError: false,
      timestamp: 1,
    });
    tree.append({
      type: "microcompaction",
      replacements: [
        {
          entryId: result.id,
          message: {
            role: "toolResult",
            toolCallId: "call",
            toolName: "read",
            content: [{ type: "text", text: "[cleared]" }],
            isError: false,
            evicted: true,
            timestamp: 1,
          },
        },
      ],
    });

    expect(SessionTree.fromJsonl(tree.toJsonl()).messagesAt()).toEqual(tree.messagesAt());
  });

  test("checkpointRef is preserved on message entries", () => {
    const tree = newTree();
    tree.appendMessage(userMessage("mutating step"), "abc123");
    const reloaded = SessionTree.fromJsonl(tree.toJsonl());
    const entry = reloaded.activePath()[0];
    expect(entry?.type === "message" && entry.checkpointRef).toBe("abc123");
  });

  test("checkpoint steps preserve both state refs and the conversation target", () => {
    const tree = newTree();
    const message = userMessage("change it");
    const prompt = tree.appendMessage(message);
    const entry = tree.append({
      type: "checkpoint",
      beforeEntryId: prompt.id,
      checkpointRef: "before",
      checkpointAfterRef: "after",
      label: "change",
    });

    const loaded = SessionTree.fromJsonl(tree.toJsonl()).get(entry.id);
    expect(loaded).toEqual(entry);
    expect(SessionTree.fromJsonl(tree.toJsonl()).messagesAt()).toEqual([message]);
  });

  test("forking to the session root clears the active transcript", () => {
    const tree = newTree();
    tree.appendMessage(userMessage("one"));
    tree.fork(null);

    expect(tree.head).toBeNull();
    expect(tree.messagesAt()).toEqual([]);
  });

  test("custom messages survive the round trip", () => {
    const tree = newTree();
    tree.appendMessage(customMessage("system-reminder", "stop repeating", true));
    const reloaded = SessionTree.fromJsonl(tree.toJsonl());
    const message = reloaded.messagesAt()[0];
    expect(message?.role).toBe("custom");
    if (message?.role === "custom") {
      expect(message.customType).toBe("system-reminder");
      expect(message.display).toBe(true);
    }
  });

  test("settings-change entries are recorded without affecting the transcript", () => {
    const tree = newTree();
    tree.appendMessage(userMessage("hi"));
    tree.append({ type: "settings-change", model: "anthropic/claude-opus-5" });
    tree.appendMessage(userMessage("bye"));
    expect(tree.messagesAt().length).toBe(2);
    expect(tree.all().some((e) => e.type === "settings-change")).toBe(true);
  });

  test("rejects malformed entries and invalid tree topology", () => {
    const header = JSON.stringify(newTree().header);
    const validMessage = JSON.stringify({
      type: "message",
      id: "e1",
      parentId: null,
      message: userMessage("hello"),
    });
    const cases = [
      validMessage,
      `${header}\n${JSON.stringify({ type: "message", id: "e1", parentId: null })}`,
      `${header}\n${validMessage}\n${validMessage}`,
      `${header}\n${JSON.stringify({
        type: "message",
        id: "e2",
        parentId: "missing",
        message: userMessage("orphan"),
      })}`,
      `${header}\n${header}`,
      `${header}\n${JSON.stringify({
        type: "message",
        id: "",
        parentId: null,
        message: userMessage("empty id"),
      })}`,
      `${header}\n${JSON.stringify({ type: "custom", id: "e1", parentId: null, customType: "x" })}`,
    ];

    for (const jsonl of cases) expect(() => SessionTree.fromJsonl(jsonl)).toThrow();
  });

  test("failed compaction usage round-trips without changing model context", () => {
    const tree = newTree();
    tree.appendMessage(userMessage("hello"));
    tree.append({
      type: "compaction-attempt",
      status: "failed",
      trigger: "manual",
      model: "fake/fake-1",
      compactorModel: "fake/fake-1",
      timestamp: 2,
      usage: { inputTokens: 4, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 },
    });

    const loaded = SessionTree.fromJsonl(tree.toJsonl());
    expect(loaded.activePath().at(-1)?.type).toBe("compaction-attempt");
    expect(loaded.messagesAt()).toEqual(tree.messagesAt());
  });
});

describe("SessionTree.clone", () => {
  test("a clone grows and forks without touching its source", () => {
    const tree = newTree();
    const first = tree.appendMessage(userMessage("one"));
    const second = userMessage("two");
    tree.appendMessage(second);

    const copy = tree.clone();
    copy.fork(first.id);
    const added = copy.appendMessage(userMessage("other branch"));

    expect(tree.head).not.toBe(copy.head);
    expect(tree.has(added.id)).toBe(false);
    expect(tree.messagesAt().length).toBe(2);
    expect(copy.messagesAt().length).toBe(2);
    expect(copy.toJsonl().startsWith(tree.toJsonl())).toBe(true);
    // Entries are shared, so a message keeps the identity callers map it by.
    expect(tree.clone().entryIdForMessage(second)).toBe(tree.entryIdForMessage(second));
  });
});

describe("jsonl helpers", () => {
  test("serialize/parse round-trip", () => {
    const tree = newTree();
    tree.appendMessage(userMessage("x"));
    const entries = tree.all();
    expect(parseSession(serializeSession(entries))).toEqual(entries);
  });

  test("blank lines are ignored on parse", () => {
    expect(
      parseSession('\n{"type":"custom","id":"a","parentId":null,"customType":"x","data":1}\n\n')
        .length,
    ).toBe(1);
  });

  test("a fork's origin round-trips and a malformed one is rejected", () => {
    const header = { ...newTree().header, forkedFrom: { sessionId: "s0", entryId: "e9" } };
    expect(SessionTree.fromJsonl(JSON.stringify(header)).header?.forkedFrom).toEqual({
      sessionId: "s0",
      entryId: "e9",
    });
    expect(
      SessionTree.fromJsonl(
        JSON.stringify({ ...header, forkedFrom: { sessionId: "s0", entryId: null } }),
      ).header?.forkedFrom?.entryId,
    ).toBeNull();
    for (const forkedFrom of [{ sessionId: "", entryId: null }, { sessionId: "s0" }, "s0"]) {
      expect(() => SessionTree.fromJsonl(JSON.stringify({ ...header, forkedFrom }))).toThrow();
    }
  });

  test("session titles round-trip and can be removed", () => {
    const tree = newTree();
    tree.setTitle("Fix authentication");
    expect(SessionTree.fromJsonl(tree.toJsonl()).header?.title).toBe("Fix authentication");

    tree.setTitle(undefined);
    expect(tree.header?.title).toBeUndefined();
  });
});

describe("MemorySessionStore", () => {
  test("saves, lists, loads, and deletes sessions", async () => {
    const store = new MemorySessionStore();
    const tree = newTree();
    tree.appendMessage(userMessage("persisted"));
    await store.save("s1", tree);

    expect(await store.list()).toEqual(["s1"]);
    const loaded = await store.load("s1");
    expect(loaded?.messagesAt().length).toBe(1);
    expect(await store.load("missing")).toBeUndefined();
    expect(await store.delete("s1")).toBe(true);
    expect(await store.delete("s1")).toBe(false);
    expect(await store.list()).toEqual([]);
  });
});

// Written as mu 0.3.x writes version 1 files, one line per entry type. Frozen:
// when the format changes, this must still load (through migrations).
const V1_FILE = [
  `{"type":"session","version":1,"id":"v1","createdAt":"2026-11-01T00:00:00.000Z","profile":"general","environment":{"scope":"x"},"title":"old","forkedFrom":{"sessionId":"v0","entryId":null}}`,
  `{"type":"message","id":"e1","parentId":null,"message":{"role":"user","content":[{"type":"text","text":"hi"},{"type":"image","mimeType":"image/png","data":"AAAA"}],"timestamp":1}}`,
  `{"type":"message","id":"e2","parentId":"e1","message":{"role":"assistant","content":[{"type":"thinking","thinking":"t","signature":"sig"},{"type":"webSearch","id":"w1","status":"completed","action":{"type":"search","query":"q"}},{"type":"text","text":"ok","citations":[{"url":"https://example.com"}]},{"type":"toolCall","id":"c1","name":"echo","arguments":{"x":1}}],"model":"fake/fake-1","usage":{"inputTokens":1,"outputTokens":1,"cacheReadTokens":0,"cacheWriteTokens":0,"costUsd":0.01},"stopReason":"toolUse","timestamp":2}}`,
  `{"type":"message","id":"e3","parentId":"e2","message":{"role":"toolResult","toolCallId":"c1","toolName":"echo","content":[{"type":"text","text":"long output"}],"isError":false,"retention":{"key":"k","summary":"s"},"timestamp":3},"checkpointRef":"ref1"}`,
  `{"type":"checkpoint","id":"e4","parentId":"e3","beforeEntryId":"e1","checkpointRef":"ref1","checkpointAfterRef":"ref2","label":"turn"}`,
  `{"type":"microcompaction","id":"e5","parentId":"e4","replacements":[{"entryId":"e3","message":{"role":"toolResult","toolCallId":"c1","toolName":"echo","content":[{"type":"text","text":"[cleared]"}],"isError":false,"evicted":true,"timestamp":3}}]}`,
  `{"type":"settings-change","id":"e6","parentId":"e5","model":"fake/fake-2","thinkingLevel":"high"}`,
  `{"type":"custom","id":"e7","parentId":"e6","customType":"note","data":{"any":true}}`,
  `{"type":"message","id":"e8","parentId":"e7","message":{"role":"custom","customType":"context","content":[{"type":"text","text":"ctx"}],"display":false,"timestamp":4}}`,
  `{"type":"compaction-attempt","id":"e9","parentId":"e8","status":"failed","trigger":"threshold","model":"fake/fake-2","compactorModel":"fake/fake-2","timestamp":5,"usage":{"inputTokens":2,"outputTokens":0,"cacheReadTokens":0,"cacheWriteTokens":0}}`,
  `{"type":"compaction","id":"e10","parentId":"e9","summary":"earlier work","firstKeptEntryId":"e8","preservedEntryIds":["e1"],"timestamp":6,"trigger":"manual","contextTokensBefore":10,"contextTokensAfter":4,"model":"fake/fake-2","compactorModel":"fake/fake-2","windowNumber":1,"strategy":"summary-tail","keptTokens":2,"toolResultsCleared":1,"usage":{"inputTokens":3,"outputTokens":1,"cacheReadTokens":0,"cacheWriteTokens":0}}`,
  `{"type":"message","id":"e11","parentId":"e10","message":{"role":"assistant","content":[{"type":"text","text":"after"}],"model":"fake/fake-2","usage":{"inputTokens":1,"outputTokens":1,"cacheReadTokens":0,"cacheWriteTokens":0},"stopReason":"end","timestamp":7}}`,
].join("\n");

describe("session versions", () => {
  test("a version 1 file with every entry type loads", () => {
    const tree = SessionTree.fromJsonl(V1_FILE);
    expect(tree.header?.version).toBe(SESSION_VERSION);
    expect(tree.header?.forkedFrom).toEqual({ sessionId: "v0", entryId: null });
    expect(tree.all()).toHaveLength(12);
    expect(tree.head).toBe("e11");
    const visible = tree.messagesAt();
    expect(visible.map((message) => message.role)).toEqual([
      "custom",
      "user",
      "custom",
      "assistant",
    ]);
    expect(JSON.stringify(visible[0])).toContain("earlier work");
  });

  test("a file from a newer version is refused, not misread", () => {
    const newer = V1_FILE.replace('"version":1', `"version":${SESSION_VERSION + 1}`);
    expect(() => SessionTree.fromJsonl(newer)).toThrow("written by a newer version");
    for (const bad of ['"version":0', '"version":1.5', '"version":"1"']) {
      expect(() => SessionTree.fromJsonl(V1_FILE.replace('"version":1', bad))).toThrow(
        "Invalid session version",
      );
    }
  });

  test("migrations run in order from the file's version to the current one", () => {
    const ran: number[] = [];
    const migrations: SessionMigration[] = [
      {
        from: 2,
        migrate(lines) {
          ran.push(2);
          for (const line of lines) if (line.type === "message") line.renamed = line.legacy;
        },
      },
      {
        from: 1,
        migrate(lines) {
          ran.push(1);
          for (const line of lines) if (line.type === "message") line.legacy = "v1";
        },
      },
    ];
    const lines = V1_FILE.split("\n").map((line) => JSON.parse(line));
    migrateSession(lines, migrations, 3);
    expect(ran).toEqual([1, 2]);
    expect(lines[0].version).toBe(3);
    expect(lines[1].renamed).toBe("v1");

    const current = V1_FILE.split("\n").map((line) => JSON.parse(line));
    migrateSession(current, migrations, 1);
    expect(current[1].legacy).toBeUndefined();
  });

  test("a gap in the migration chain is an error", () => {
    const lines = V1_FILE.split("\n").map((line) => JSON.parse(line));
    expect(() => migrateSession(lines, [{ from: 1, migrate() {} }], 3)).toThrow(
      "No migration for session version 2",
    );
  });
});
