// Integration: a scripted fake-agent event stream drives the whole UI with
// zero network, exactly as the milestone requires.
import { describe, expect, spyOn, test } from "bun:test";
import type { AgentEvent, AgentMessage, ToolResultMessage } from "@mu-agent/core";
import { interruptionMessage, userMessage } from "@mu-agent/core";
import {
  BLOCK_CURSOR_OFF,
  BLOCK_CURSOR_ON,
  FullScreenRenderer,
  InputDecoder,
  type RenderFrame,
  stringWidth,
  Terminal,
  type TerminalIo,
  terminalRows,
} from "@mu-agent/tui";
import { App, type AppCallbacks, type AppOptions, CTRL_C_EXIT_WINDOW_MS } from "./app.ts";
import { diffCell, diffLinesFromHunks } from "./cells.ts";
import {
  codingRenderers,
  genericRenderer,
  knownPath,
  liveLineCounts,
  RendererRegistry,
  subagentRenderers,
} from "./registry.ts";
import { stripAnsi, styleText, userBandOpen } from "./style.ts";

const ESC = "\u001b";

function physicalFrame(lines: string[], width = 80): RenderFrame {
  return { transcript: [], managed: terminalRows(lines, width), dirtyFrom: 0 };
}

function harness(
  overrides: Partial<AppCallbacks> = {},
  options: Partial<Pick<AppOptions, "depth" | "version" | "tagline" | "fullscreen">> = {},
) {
  const submitted: string[] = [];
  const steers: string[] = [];
  const followUps: string[] = [];
  const sentNow: string[] = [];
  const commands: string[] = [];
  const replies: {
    id: string;
    outcome: string;
    remember: boolean | "session";
    message?: string;
  }[] = [];
  let aborted: "esc" | "ctrl+c" | false = false;
  let exited = false;

  const registry = new RendererRegistry();
  registry.registerAll(codingRenderers);
  registry.registerAll(subagentRenderers);

  const app = new App({
    width: 60,
    depth: "none",
    model: "fake/fake-1",
    cwd: "~/code/mu",
    contextWindow: 272_000,
    registry,
    ...options,
    callbacks: {
      onSubmit: (text) => void submitted.push(text),
      onSteer: (text) => {
        steers.push(text);
        return true;
      },
      onFollowUp: (text) => {
        followUps.push(text);
        return true;
      },
      onSendQueuedNow: (text) => {
        sentNow.push(text);
        return true;
      },
      onAbort: (via) => {
        aborted = via;
      },
      onExit: () => {
        exited = true;
      },
      onCommand: (text) => commands.push(text),
      onPermissionReply: (id, outcome, remember, _source, message) =>
        replies.push({ id, outcome, remember, ...(message ? { message } : {}) }),
      ...overrides,
    },
  });

  return {
    app,
    submitted,
    steers,
    followUps,
    sentNow,
    commands,
    replies,
    get aborted() {
      return aborted;
    },
    get exited() {
      return exited;
    },
  };
}

function feed(app: App, raw: string): void {
  for (const event of new InputDecoder().push(raw)) app.handleInput(event);
}

function press(app: App, name: string): void {
  app.handleInput({ type: "key", key: { name, ctrl: false, alt: false, shift: false } });
}

const assistant = (text: string) => ({
  role: "assistant" as const,
  content: [{ type: "text" as const, text }],
  model: "fake/fake-1",
  usage: {
    inputTokens: 5,
    outputTokens: 5,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0.01,
  },
  stopReason: "end" as const,
  timestamp: 1,
});

describe("fake-agent session", () => {
  test("a scripted event stream renders a full transcript", () => {
    const { app } = harness();
    const script: AgentEvent[] = [
      { type: "agent_start" },
      {
        type: "message_end",
        message: { role: "user", content: [{ type: "text", text: "add retries" }], timestamp: 1 },
      },
      { type: "turn_start" },
      {
        type: "tool_execution_start",
        toolCallId: "c1",
        toolName: "read",
        args: { path: "src/api/client.ts" },
      },
      {
        type: "tool_execution_end",
        toolCallId: "c1",
        result: {
          role: "toolResult",
          toolCallId: "c1",
          toolName: "read",
          content: [{ type: "text", text: "…file…" }],
          details: { lines: 142 },
          isError: false,
          timestamp: 2,
        },
      },
      { type: "message_end", message: assistant("Done — retries added.") },
      {
        type: "usage_updated",
        sessionTotals: {
          inputTokens: 1_100,
          outputTokens: 11,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          costUsd: 0.14,
        },
        contextTokens: 1_088,
        contextPercent: 0.004,
      },
      { type: "agent_end", messages: [], reason: "done" },
    ];

    for (const event of script) app.handleEvent(event);
    const visible = app.renderTranscript().map(stripAnsi);

    expect(visible).toContain("   add retries");
    expect(visible).toContain("    › read src/api/client.ts · 142 lines");
    expect(visible.some((line) => line.startsWith("  Done"))).toBe(true);

    app.setWidth(100);
    const bottom = app.renderBottom().map(stripAnsi);
    expect(bottom.at(-2)).toBe("  ~/code/mu");
    const footerLine = bottom.at(-1) ?? "";
    expect(footerLine).toContain("0.4%/272k");
    expect(footerLine).toContain("↑1.1k ↓11");
    expect(footerLine).toContain("$0.14");
  });

  test("parallel calls show each result as it settles and commit in call order", () => {
    const { app } = harness();
    const start = (id: string, toolName: string, args: Record<string, unknown>): AgentEvent => ({
      type: "tool_execution_start",
      toolCallId: id,
      toolName,
      args,
    });
    const end = (id: string, toolName: string, details: Record<string, unknown>): AgentEvent => ({
      type: "tool_execution_end",
      toolCallId: id,
      result: {
        role: "toolResult",
        toolCallId: id,
        toolName,
        content: [{ type: "text", text: `out ${id}` }],
        details,
        isError: details.exitCode !== undefined && details.exitCode !== 0,
        timestamp: 2,
      },
    });
    const named = (lines: string[]) =>
      lines.map(stripAnsi).filter((line) => /sleep 5|notes\.md|make fail/.test(line));
    const order = (lines: string[]) =>
      named(lines).map((line) => line.match(/sleep 5|notes\.md|make fail/)?.[0]);

    app.handleEvent({ type: "agent_start" });
    app.handleEvent({ type: "turn_start" });
    app.handleEvent(start("c1", "bash", { command: "sleep 5" }));
    app.handleEvent(start("c2", "read", { path: "notes.md" }));
    app.handleEvent(start("c3", "bash", { command: "make fail" }));

    // The fast calls settle first: nothing joins the transcript ahead of c1,
    // but their rows stop running and show the outcome on one line each.
    expect(app.handleEvent(end("c3", "bash", { exitCode: 1 }))).toEqual([]);
    expect(app.handleEvent(end("c2", "read", { lines: 12 }))).toEqual([]);
    expect(named(app.renderTranscript())).toEqual([]);
    const live = named(app.renderBottom());
    expect(order(app.renderBottom())).toEqual(["sleep 5", "notes.md", "make fail"]);
    expect(live[0]).toContain("running");
    expect(live[1]).toContain("12 lines");
    expect(live[2]).toContain("✗ exit 1");
    expect(app.renderBottom().map(stripAnsi).join("\n")).not.toContain("out c3");

    const committed = app.handleEvent(end("c1", "bash", { exitCode: 0 }));
    expect(order(committed)).toEqual(["sleep 5", "notes.md", "make fail"]);
    app.setAllExpanded(true);
    expect(order(app.renderTranscript())).toEqual(["sleep 5", "notes.md", "make fail"]);
    expect(named(app.renderBottom())).toEqual([]);
  });

  test("a result held behind a call that never ends is committed when the turn does", () => {
    const { app } = harness();
    app.handleEvent({ type: "agent_start" });
    for (const id of ["c1", "c2"]) {
      app.handleEvent({
        type: "tool_execution_start",
        toolCallId: id,
        toolName: "bash",
        args: { command: `echo ${id}` },
      });
    }
    app.handleEvent({
      type: "tool_execution_end",
      toolCallId: "c2",
      result: {
        role: "toolResult",
        toolCallId: "c2",
        toolName: "bash",
        content: [{ type: "text", text: "c2" }],
        details: { exitCode: 0 },
        isError: false,
        timestamp: 2,
      },
    });
    expect(app.renderTranscript().map(stripAnsi).join("\n")).not.toContain("echo c2");
    app.handleEvent({ type: "agent_end", messages: [], reason: "aborted" });
    expect(app.renderTranscript().map(stripAnsi).join("\n")).toContain("echo c2");
  });

  test("a failing tool renders with the error glyph", () => {
    const { app } = harness();
    app.handleEvent({
      type: "tool_execution_start",
      toolCallId: "c1",
      toolName: "bash",
      args: { command: "bun test" },
    });
    const lines = app.handleEvent({
      type: "tool_execution_end",
      toolCallId: "c1",
      result: {
        role: "toolResult",
        toolCallId: "c1",
        toolName: "bash",
        content: [{ type: "text", text: "failed" }],
        details: { exitCode: 1 },
        isError: true,
        timestamp: 2,
      },
    });
    expect(stripAnsi(lines[0] ?? "")).toContain("✗");
    expect(stripAnsi(lines[0] ?? "")).toContain("exit 1");
  });

  test("a denied command says denied instead of an unknown exit", () => {
    const { app } = harness();
    app.handleEvent({
      type: "tool_execution_start",
      toolCallId: "c1",
      toolName: "bash",
      args: { command: "touch x" },
    });
    const lines = app.handleEvent({
      type: "tool_execution_end",
      toolCallId: "c1",
      result: {
        role: "toolResult",
        toolCallId: "c1",
        toolName: "bash",
        content: [{ type: "text", text: "Permission denied for bash" }],
        details: { blocked: "denied" },
        isError: true,
        timestamp: 2,
      },
    });
    const row = stripAnsi(lines[0] ?? "");
    expect(row).toContain("denied");
    expect(row).not.toContain("exit ?");
  });

  test("native web searches fold into exploration with one blank before streamed text", () => {
    const { app } = harness();
    expect(
      app.handleEvent({
        type: "web_search_start",
        search: {
          type: "webSearch",
          id: "ws_1",
          status: "searching",
          action: { type: "search", query: "mu agent" },
        },
      }),
    ).toEqual([]);

    const lines = app.handleEvent({
      type: "web_search_end",
      search: {
        type: "webSearch",
        id: "ws_1",
        status: "completed",
        action: { type: "search", query: "mu agent" },
      },
    });

    expect(lines.map(stripAnsi)).toEqual(["    searched · mu agent"]);
    app.handleEvent({
      type: "web_search_end",
      search: {
        type: "webSearch",
        id: "ws_2",
        status: "completed",
        action: { type: "openPage", url: "https://example.com" },
      },
    });
    app.handleEvent({
      type: "message_update",
      message: assistant("response"),
      delta: { kind: "text_delta", contentIndex: 0, text: "response" },
    });

    expect(app.renderTranscript().map(stripAnsi)).toEqual(["    › Made 2 web searches"]);
    expect(app.renderBottom().map(stripAnsi).slice(0, 2)).toEqual(["", "  response"]);
  });

  test("the spinner and interrupt hint appear only while running", () => {
    const { app } = harness();
    expect(stripAnsi(app.renderBottom().at(-1) ?? "")).not.toContain("esc to interrupt");
    app.handleEvent({ type: "agent_start" });
    const runningHint = () => app.renderBottom().map(stripAnsi).join(" ").replace(/\s+/g, " ");
    expect(runningHint()).toContain("esc interrupt · ctrl+o transcript");
    expect(runningHint()).not.toContain("enter queue");
    feed(app, "also lint");
    expect(runningHint()).toContain("enter queue · tab send now · esc interrupt");
    app.handleEvent({ type: "agent_end", messages: [], reason: "done" });
    expect(stripAnsi(app.renderBottom().at(-1) ?? "")).not.toContain("enter queue");
  });

  test("the running row shows elapsed time, ticking without a new event", () => {
    const { app } = harness();
    const now = Date.now();
    const spy = spyOn(Date, "now").mockReturnValue(now);
    try {
      app.handleEvent({ type: "agent_start" });
      const started = app.renderBottom().map(stripAnsi).join(" ").replace(/\s+/g, " ");
      expect(started).toContain("0ms");

      // No new event — a repaint alone (e.g. the spinner's tick timer) must
      // still reflect real elapsed time, since nothing else drives this row.
      spy.mockReturnValue(now + 14_000);
      const later = app.renderBottom().map(stripAnsi).join(" ").replace(/\s+/g, " ");
      expect(later).toContain("14s");

      app.handleEvent({ type: "agent_end", messages: [], reason: "done" });
      spy.mockReturnValue(now + 20_000);
      // agent_start on the next turn resets the clock, not carries it over.
      app.handleEvent({ type: "agent_start" });
      const nextTurn = app.renderBottom().map(stripAnsi).join(" ").replace(/\s+/g, " ");
      expect(nextTurn).toContain("0ms");
    } finally {
      spy.mockRestore();
    }
  });

  test("a running subagent uses Braille and replaces running with elapsed time", () => {
    const { app } = harness();
    const now = Date.now();
    const spy = spyOn(Date, "now").mockReturnValue(now);
    try {
      app.handleEvent({
        type: "tool_execution_start",
        toolCallId: "counsel-1",
        toolName: "counsel",
        args: { question: "Review parser" },
      });
      const started = app.renderScreen().map(stripAnsi).join("\n");
      expect(started).toContain("⠋ consulting counsel Review parser · 0ms");

      spy.mockReturnValue(now + 12_000);
      app.tickSpinner();
      const laterRows = app.renderScreen().map(stripAnsi);
      const later = laterRows.join("\n");
      expect(later).toContain("⠙ consulting counsel Review parser · 12s");
      expect(later).not.toContain("· running");
      const composer = laterRows.findIndex((line) => line.startsWith("  ─"));
      expect(composer).toBeGreaterThan(0);
      expect(laterRows[composer - 1]).toBe("");
    } finally {
      spy.mockRestore();
    }
  });

  test("a running subagent streams an expandable activity trace", () => {
    const { app } = harness();
    const progress = (event: Record<string, unknown>) => ({
      type: "subagent-progress",
      kind: "search",
      description: "Trace parser ownership",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "low",
      event,
    });
    app.handleEvent({
      type: "tool_execution_start",
      toolCallId: "search-1",
      toolName: "search",
      args: { query: "Trace parser ownership across every relevant package" },
    });
    app.handleEvent({
      type: "tool_execution_update",
      toolCallId: "search-1",
      partial: [],
      details: progress({ type: "assistant_start" }),
    });
    app.handleEvent({
      type: "tool_execution_update",
      toolCallId: "search-1",
      partial: [],
      details: progress({
        type: "message",
        message: {
          ...assistant(""),
          content: [
            {
              type: "toolCall",
              id: "read-1",
              name: "read",
              arguments: { path: "packages/parser.ts", offset: 10, limit: 20 },
            },
          ],
        },
      }),
    });
    app.handleEvent({
      type: "tool_execution_update",
      toolCallId: "search-1",
      partial: [],
      details: progress({ type: "assistant_start" }),
    });
    app.handleEvent({
      type: "tool_execution_update",
      toolCallId: "search-1",
      partial: [],
      details: progress({ type: "text_delta", text: "## Finding\n\nParser owns the flow." }),
    });

    feed(app, "\u000f");
    expect(app.currentMode).toBe("activity");
    press(app, "right");
    const expanded = app.renderScreen().map(stripAnsi).join("\n");
    expect(expanded).toContain("❯ ⠋ searching codebase");
    expect(expanded).toContain("prompt");
    expect(expanded).toContain("Trace parser ownership across every relevant package");
    expect(expanded).toContain("read packages/parser.ts");
    expect(expanded).toContain("response");
    expect(expanded).toContain("Finding");
    expect(expanded).toContain("Parser owns the flow.");

    app.handleEvent({
      type: "tool_execution_end",
      toolCallId: "search-1",
      result: {
        role: "toolResult",
        toolCallId: "search-1",
        toolName: "search",
        content: [{ type: "text", text: "## Finding\n\nParser owns the flow." }],
        details: {
          type: "subagent",
          kind: "search",
          description: "Trace parser ownership",
          model: "openai/gpt-5.6-terra",
          thinkingLevel: "low",
          durationMs: 1000,
          messages: [],
          usage: {
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
          },
          reason: "done",
        },
        isError: false,
        timestamp: 1,
      },
    });
    const completed = app.renderScreen().map(stripAnsi).join("\n");
    expect(completed).not.toContain("❯ consulted counsel");
    expect(completed).toContain("❯ searched codebase");
    expect(completed).toContain("Parser owns the flow.");
  });

  test("a completed run leaves a permanent 'worked for' transcript line", () => {
    const { app } = harness();
    const now = Date.now();
    const spy = spyOn(Date, "now").mockReturnValue(now);
    try {
      app.handleEvent({ type: "agent_start" });
      spy.mockReturnValue(now + 191_000); // 3m 11s
      const returned = app.handleEvent({ type: "agent_end", messages: [], reason: "done" });
      expect(stripAnsi(returned[0] ?? "")).toBe("  worked for 3m 11s");
      expect(returned[1]).toBe("");

      // Retained: still present in scrollback after later renders, and after
      // a second run — turns stack up rather than the caption being replaced.
      const screen = app.renderScreen().map(stripAnsi).join("\n");
      expect(screen).toContain("worked for 3m 11s");

      app.handleEvent({ type: "agent_start" });
      spy.mockReturnValue(now + 191_000 + 15_000);
      app.handleEvent({ type: "agent_end", messages: [], reason: "done" });
      const laterScreen = app.renderScreen().map(stripAnsi).join("\n");
      expect(laterScreen).toContain("worked for 3m 11s");
      expect(laterScreen).toContain("worked for 15s");
    } finally {
      spy.mockRestore();
    }
  });

  test("an interrupted run never reads as finished, live or resumed", () => {
    const { app } = harness();
    const now = Date.now();
    const spy = spyOn(Date, "now").mockReturnValue(now);
    try {
      app.handleEvent({ type: "agent_start" });
      spy.mockReturnValue(now + 219_000);
      const live = app.handleEvent({
        type: "agent_end",
        messages: [],
        reason: "aborted",
        interruption: { by: "user", via: "esc" },
      });
      expect(stripAnsi(live[0] ?? "")).toBe("  interrupted · esc · 3m 39s");

      app.handleEvent({ type: "agent_start" });
      const stopped = app.handleEvent({
        type: "agent_end",
        messages: [],
        reason: "aborted",
        interruption: { by: "host", via: "stop" },
      });
      expect(stripAnsi(stopped[0] ?? "")).toBe("  stopped · 0ms");

      app.handleEvent({ type: "agent_start" });
      const unexplained = app.handleEvent({ type: "agent_end", messages: [], reason: "aborted" });
      expect(stripAnsi(unexplained[0] ?? "")).toBe("  interrupted · 0ms");
    } finally {
      spy.mockRestore();
    }

    app.replaceTranscript([
      userMessage("explain the repo"),
      interruptionMessage({ by: "user", via: "ctrl+c" }),
      interruptionMessage(undefined),
    ]);
    const resumed = app.renderScreen().map(stripAnsi);
    expect(resumed).toContain("  interrupted · ctrl+c");
    expect(resumed).toContain("  interrupted");
    expect(resumed.join("\n")).not.toContain("worked for");
  });

  test("an error still reports elapsed time, after the error detail", () => {
    const { app } = harness();
    const lines = app.handleEvent({ type: "agent_end", messages: [], reason: "error" });
    const text = lines.map(stripAnsi).join("\n");
    expect(text).toContain("✗");
    expect(text).toContain("worked for");
    expect(text.indexOf("✗")).toBeLessThan(text.indexOf("worked for"));
  });

  test("compaction is shown as a visible boundary", () => {
    const { app } = harness();
    const lines = app.handleEvent({ type: "compaction_end", layer: 2, tokensFreed: 5000 });
    expect(stripAnsi(lines[0] ?? "")).toContain("• Context compacted");
  });

  test("compaction progress eases forward on spinner ticks and settles into the boundary", () => {
    const h = harness();
    const percent = () =>
      Number(
        h.app
          .renderBottom()
          .map(stripAnsi)
          .find((line) => line.includes("Compacting context"))
          ?.match(/(\d+)%/)?.[1] ?? Number.NaN,
      );
    h.app.handleEvent({ type: "agent_start" });
    h.app.handleEvent({ type: "compaction_start", layer: 2, trigger: "manual" });
    h.app.handleEvent({
      type: "compaction_update",
      layer: 2,
      stage: "summarizing",
      progress: {
        sourceTokens: 50_000,
        sourceChars: 175_000,
        summarizedChars: 0,
        request: 1,
        requestChars: 175_000,
        outputChars: 3_000,
        expectedOutputChars: 4_000,
      },
    });
    expect(percent()).toBe(0);
    const seen: number[] = [];
    for (let tick = 0; tick < 30; tick++) {
      h.app.tickSpinner();
      seen.push(percent());
    }
    expect(seen).toEqual([...seen].sort((a, b) => a - b));
    expect(seen.at(-1)).toBeGreaterThan(60);
    expect(seen.at(-1)).toBeLessThan(92);

    const lines = h.app.handleEvent({
      type: "compaction_end",
      layer: 2,
      tokensFreed: 40_000,
      status: "completed",
    });
    expect(stripAnsi(lines[0] ?? "")).toContain("• Context compacted");
    expect(h.app.renderBottom().map(stripAnsi).join("\n")).not.toContain("Compacting context");
  });

  test("compaction shows its stage and queues enter as a follow-up", () => {
    const h = harness();
    h.app.handleEvent({ type: "agent_start" });
    h.app.handleEvent({
      type: "compaction_start",
      layer: 2,
      trigger: "manual",
      contextTokensBefore: 90_000,
    });
    h.app.handleEvent({ type: "compaction_update", layer: 2, stage: "installing" });

    const running = h.app.renderBottom().map(stripAnsi);
    const row = running.find((line) => line.includes("Compacting context")) ?? "";
    expect(row).toContain("installing checkpoint");
    expect(running.indexOf(row)).toBeLessThan(running.findIndex((line) => line.startsWith("  ─")));
    expect(running.join(" ").replace(/\s+/g, " ")).toContain("enter queue · esc cancel");
    feed(h.app, "continue after compaction\r");
    expect(h.followUps).toEqual(["continue after compaction"]);
    expect(h.steers).toEqual([]);
  });

  test("rich compaction completion reports before, after, retained, and cleared context", () => {
    const { app } = harness();
    const lines = app.handleEvent({
      type: "compaction_end",
      layer: 2,
      trigger: "manual",
      status: "completed",
      tokensFreed: 62_000,
      contextTokensBefore: 90_000,
      contextTokensAfter: 28_000,
      keptTokens: 20_000,
      toolResultsCleared: 4,
    });
    const rendered = lines.map(stripAnsi).join(" ").replace(/\s+/g, " ");
    expect(rendered).toContain("• Context compacted");
    expect(rendered).toContain("90,000 → 28,000");
    expect(rendered).toContain("62,000 freed");
    expect(rendered).toContain("20,000 recent tokens kept");
    expect(rendered).toContain("4 tool outputs cleared");
  });

  test("the footer names the thinking level and the permission mode, no thinking key", () => {
    const { app } = harness();
    app.setSize(100, 30);
    const footerRow = () => stripAnsi(app.renderBottom().at(-1) ?? "");
    expect(footerRow()).toContain("think off");
    expect(footerRow()).not.toContain("ctrl+t");

    app.setPermissionMode({ label: "accept edits", tone: "permissive" });
    expect(footerRow()).toContain("think");
    expect(footerRow()).toContain("accept edits");

    const colored = harness({}, { depth: "truecolor" }).app;
    colored.setSize(100, 30);
    colored.setPermissionMode({ label: "full access", tone: "unrestricted" });
    const raw = colored.renderBottom().at(-1) ?? "";
    expect(raw).toContain(styleText("full access", { red: true }, "truecolor"));
  });

  test("running background shells reach the footer as the way into the panel", () => {
    const { app } = harness();
    app.handleEvent({ type: "task_started", taskId: "t1", command: "bun dev", background: true });
    expect(stripAnsi(app.renderBottom().at(-1) ?? "")).toContain("↓ 1 shell");
    app.handleEvent({ type: "task_exited", taskId: "t1", exitCode: 0 });
    expect(stripAnsi(app.renderBottom().at(-1) ?? "")).not.toContain("shell");
  });

  // A background task is always started by a bash call, and that call's row is
  // the one that stays live until the task exits.
  const startTask = (app: App, command = "bun test", taskId = "task_1", id = "c1") => {
    app.handleEvent({
      type: "tool_execution_start",
      toolCallId: id,
      toolName: "bash",
      args: { command, run_in_background: true },
    });
    // ProcessManager publishes this synchronously while bash is still inside
    // execute; the tool result follows after the task has been created.
    app.handleEvent({ type: "task_started", taskId, command, background: true });
    app.handleEvent({
      type: "tool_execution_end",
      toolCallId: id,
      result: {
        role: "toolResult",
        toolCallId: id,
        toolName: "bash",
        content: [{ type: "text", text: `Started ${taskId} in the background.` }],
        details: { taskId, command, background: true },
        isError: false,
        timestamp: Date.now(),
      },
    });
  };

  test("a background command leaves one quiet row and its output stays out of the conversation", () => {
    const { app } = harness();
    startTask(app);
    app.handleEvent({ type: "task_output", taskId: "task_1", chunk: "one\ntwo\nseven" });

    expect(app.renderTranscript("main").map(stripAnsi)).toContain(
      "      started bun test · background",
    );
    const live = app.renderBottom().map(stripAnsi).join("\n");
    expect(live).not.toContain("running bun test");
    expect(live).not.toContain("seven");
    expect(live).not.toContain("╭");
  });

  test("background starts sit together while ordinary tools stay live", () => {
    const { app } = harness();
    startTask(app, "bun test", "task_1", "c1");
    startTask(app, "bun dev", "task_2", "c2");
    app.handleEvent({
      type: "tool_execution_start",
      toolCallId: "read-1",
      toolName: "read",
      args: { path: "README.md" },
    });

    const rows = app.renderTranscript("main").map(stripAnsi);
    const first = rows.indexOf("      started bun test · background");
    expect(first).toBeGreaterThanOrEqual(0);
    expect(rows[first + 1]).toBe("      started bun dev · background");
    expect(app.renderBottom().map(stripAnsi).join("\n")).toContain("read README.md");
    expect(stripAnsi(app.renderBottom().at(-1) ?? "")).toContain("↓ 2 shells");
  });

  test("a running background task is selectable and expandable in activity mode", () => {
    const { app } = harness();
    startTask(app);
    app.handleEvent({
      type: "task_output",
      taskId: "task_1",
      chunk: "first\nsecond\nthird\nfourth\n",
    });
    expect(app.renderBottom().map(stripAnsi).join("\n")).not.toContain("first");

    feed(app, "\u000f");
    expect(app.currentMode).toBe("activity");
    let reviewRows = app.renderScreen().map(stripAnsi);
    const composer = reviewRows.findIndex((line) => line.startsWith("  ─"));
    expect(reviewRows[composer - 1]).toBe("");
    let review = reviewRows.join("\n");
    expect(review).toContain("❯ running bun test · task_1 bg");
    expect(review).not.toContain("  background");
    expect(review).not.toContain("first");

    press(app, "right");
    review = app.renderScreen().map(stripAnsi).join("\n");
    expect(review).toContain("first");
    expect(review).toContain("fourth");

    app.handleEvent({ type: "task_output", taskId: "task_1", chunk: "fifth\n" });
    expect(app.renderScreen().map(stripAnsi).join("\n")).toContain("fifth");

    feed(app, "\u000f");
    expect(app.currentMode).toBe("composing");
    expect(app.renderBottom().map(stripAnsi).join("\n")).not.toContain("fifth");

    feed(app, "\u000f");
    app.handleEvent({ type: "task_exited", taskId: "task_1", exitCode: 0, status: "exited" });
    reviewRows = app.renderScreen().map(stripAnsi);
    review = reviewRows.join("\n");
    expect(review).toContain("❯ ran bun test · ✓ task_1 bg");
    expect(review).toContain("first");
    expect(review).toContain("fifth");
    expect(review).not.toContain("  background");
  });

  test("the task's exit commits that one row, carrying its outcome", () => {
    const { app } = harness();
    startTask(app);
    app.handleEvent({ type: "task_output", taskId: "task_1", chunk: "one\ntwo\nthree\n" });
    const committed = app
      .handleEvent({ type: "task_exited", taskId: "task_1", exitCode: 0, status: "exited" })
      .map(stripAnsi)
      .join("\n");

    // Where it started, then how it ended; nothing left in the live region.
    expect(committed).toContain("ran bun test · ✓ task_1 bg");
    expect(app.renderBottom().map(stripAnsi).join("\n")).not.toContain("task_1");
    const rows = app
      .renderTranscript("main")
      .map(stripAnsi)
      .filter((row) => row.trim());
    expect(rows).toHaveLength(2);
    expect(rows[0]).toBe("      started bun test · background");
  });

  test("a fast exit waits for the spawning tool result instead of losing the row", () => {
    const { app } = harness();
    app.handleEvent({
      type: "tool_execution_start",
      toolCallId: "fast",
      toolName: "bash",
      args: { command: "true", run_in_background: true },
    });
    app.handleEvent({
      type: "task_started",
      taskId: "task_fast",
      command: "true",
      background: true,
    });
    app.handleEvent({ type: "task_exited", taskId: "task_fast", exitCode: 0, status: "exited" });
    const committed = app.handleEvent({
      type: "tool_execution_end",
      toolCallId: "fast",
      result: {
        role: "toolResult",
        toolCallId: "fast",
        toolName: "bash",
        content: [{ type: "text", text: "Started task_fast in the background." }],
        details: { taskId: "task_fast", command: "true", background: true },
        isError: false,
        timestamp: Date.now(),
      },
    });
    expect(committed.map(stripAnsi).join("\n")).toContain("ran true · ✓ task_fast bg");
    expect(app.renderBottom().map(stripAnsi).join("\n")).not.toContain("task_fast");
  });

  const subagentUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
  const backgroundStart = (id = "bg-call", subagentId = "sa-abc123"): ToolResultMessage => ({
    role: "toolResult",
    toolCallId: id,
    toolName: "task",
    content: [{ type: "text", text: `Started background subagent ${subagentId}.` }],
    details: {
      type: "subagent-background",
      subagentId,
      kind: "task",
      description: "port the parser",
    },
    isError: false,
    timestamp: Date.now(),
  });
  const finishedChild = {
    type: "subagent",
    kind: "task",
    description: "port the parser",
    model: "fake/fake-1",
    thinkingLevel: "medium",
    durationMs: 65_000,
    messages: [],
    usage: subagentUsage,
    reason: "done",
  };

  test("a background subagent stays live under its task row until it ends", () => {
    const { app } = harness();
    const args = { description: "port the parser", prompt: "Port it", run_in_background: true };
    app.handleEvent({
      type: "tool_execution_start",
      toolCallId: "bg-call",
      toolName: "task",
      args,
    });
    app.handleEvent({
      type: "subagent_started",
      subagentId: "sa-abc123",
      toolCallId: "bg-call",
      kind: "task",
      description: "port the parser",
    });
    app.handleEvent({
      type: "tool_execution_end",
      toolCallId: "bg-call",
      result: backgroundStart(),
    });
    app.handleEvent({
      type: "subagent_progress",
      subagentId: "sa-abc123",
      details: {
        type: "subagent-progress",
        kind: "task",
        description: "port the parser",
        model: "fake/fake-1",
        thinkingLevel: "medium",
        event: { type: "text_delta", text: "reading" },
      },
    });

    expect(app.renderTranscript("main").map(stripAnsi)).toContain(
      "      started port the parser · background",
    );
    const live = app.renderBottom().map(stripAnsi).join("\n");
    expect(live).not.toContain("reading");
    expect(live).toContain("↓ 1 subagent");

    const committed = app.handleEvent({
      type: "subagent_ended",
      subagentId: "sa-abc123",
      status: "done",
      content: [{ type: "text", text: "Ported." }],
      details: finishedChild,
    });
    expect(committed.map(stripAnsi).join("\n")).toContain("port the parser");
    expect(committed.map(stripAnsi).join("\n")).toContain("1m 5s");
    const after = app.renderBottom().map(stripAnsi).join("\n");
    expect(after).not.toContain("port the parser");
    expect(after).not.toContain("subagent");
  });

  test("history reopens a completed worker and keeps its conversation on resume", () => {
    const sent: string[] = [];
    const { app } = harness({
      onMessageSubagent: (id, text) => !!sent.push(`${id}: ${text}`),
      onStopBackground: () => {},
    });
    const start = {
      type: "subagent_started",
      subagentId: "sa-abc123",
      toolCallId: "bg-call",
      kind: "task",
      description: "port the parser",
    } as const;
    const finish = {
      type: "subagent_ended",
      subagentId: start.subagentId,
      status: "done",
      content: [{ type: "text", text: "Ported." }],
      details: finishedChild,
    } as const;
    const report = (text: string) =>
      app.handleEvent({
        type: "subagent_progress",
        subagentId: start.subagentId,
        details: {
          ...finishedChild,
          type: "subagent-progress",
          event: { type: "message", message: assistant(text) },
        },
      });
    const screen = () => app.renderScreen().map(stripAnsi).join("\n");
    app.handleEvent({
      type: "tool_execution_start",
      toolCallId: start.toolCallId,
      toolName: "task",
      args: { description: start.description, prompt: "Port it" },
    });
    app.handleEvent(start);
    app.handleEvent({
      type: "tool_execution_end",
      toolCallId: start.toolCallId,
      result: backgroundStart(),
    });
    expect(app.renderTranscript("main").map(stripAnsi)).toContain(
      "      started port the parser · background",
    );
    report("Ported.");
    app.handleEvent({ ...finish, content: [...finish.content] });
    expect(app.hasRunningWork).toBe(false);
    press(app, "down");
    expect(screen()).toContain("history");
    expect(screen()).not.toContain("x stop");
    press(app, "return");
    expect(screen()).toContain("Port it");
    expect(screen()).toContain("Ported.");
    feed(app, "Verify it\r");
    expect(sent).toEqual(["sa-abc123: Verify it"]);
    app.handleEvent(start);
    expect(app.hasRunningSubagents).toBe(true);
    report("Verified.");
    app.handleEvent({ ...finish, content: [...finish.content] });
    expect(screen()).toContain("Ported.");
    expect(screen()).toContain("Verified.");
    expect(app.hasRunningSubagents).toBe(false);
  });

  test("a background subagent row keeps animating while the main agent is idle", () => {
    const { app } = harness();
    const args = { description: "port the parser", prompt: "Port it", run_in_background: true };
    app.handleEvent({
      type: "tool_execution_start",
      toolCallId: "bg-call",
      toolName: "task",
      args,
    });
    app.handleEvent({
      type: "subagent_started",
      subagentId: "sa-abc123",
      toolCallId: "bg-call",
      kind: "task",
      description: "port the parser",
    });
    app.handleEvent({
      type: "tool_execution_end",
      toolCallId: "bg-call",
      result: backgroundStart(),
    });
    app.handleEvent({ type: "agent_end", messages: [], reason: "done" });

    expect(app.isRunning).toBe(false);
    expect(app.hasRunningSubagents).toBe(true);
    expect(app.hasRunningWork).toBe(true);
    press(app, "down");
    expect(app.currentMode).toBe("tasks");
    const row = () =>
      app
        .renderBottom()
        .map(stripAnsi)
        .find((line) => line.includes("port the parser"));
    const before = row();
    app.tickSpinner();
    expect(row()).not.toBe(before);

    app.handleEvent({
      type: "subagent_ended",
      subagentId: "sa-abc123",
      status: "done",
      content: [{ type: "text", text: "Ported." }],
      details: finishedChild,
    });
    expect(app.hasRunningSubagents).toBe(false);
    expect(app.hasRunningWork).toBe(false);
    app.renderBottom();
    expect(app.currentMode).toBe("composing");
  });

  test("x twice in transcript review stops the selected background subagent", () => {
    const stopped: string[] = [];
    const { app } = harness({ onStopBackground: (id) => void stopped.push(id) });
    const args = { description: "port the parser", prompt: "Port it", run_in_background: true };
    app.handleEvent({
      type: "tool_execution_start",
      toolCallId: "bg-call",
      toolName: "task",
      args,
    });
    app.handleEvent({
      type: "subagent_started",
      subagentId: "sa-abc123",
      toolCallId: "bg-call",
      kind: "task",
      description: "port the parser",
    });
    app.handleEvent({
      type: "tool_execution_end",
      toolCallId: "bg-call",
      result: backgroundStart(),
    });
    const key = (name: string, text?: string) =>
      app.handleInput({
        type: "key",
        key: { name, ctrl: name === "o", alt: false, shift: false, ...(text ? { text } : {}) },
      });
    const hint = () => stripAnsi(app.renderBottom().join("\n"));

    key("o");
    expect(hint()).toContain("x stop");
    key("x", "x");
    expect(stopped).toEqual([]);
    expect(hint()).toContain("x again to stop");
    key("right");
    key("x", "x");
    expect(stopped).toEqual([]);
    key("x", "x");
    expect(stopped).toEqual(["sa-abc123"]);
  });

  test("a resumed background subagent shows the result its record carried", () => {
    const { app } = harness();
    const call: AgentMessage = {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "bg-call",
          name: "task",
          arguments: { description: "port the parser", prompt: "Port it", run_in_background: true },
        },
      ],
      usage: subagentUsage,
      model: "fake/fake-1",
      stopReason: "toolUse",
      timestamp: Date.now(),
    };
    app.replaceTranscript([call, backgroundStart()]);
    expect(app.renderTranscript("main").map(stripAnsi).join("\n")).toContain(
      "✓ port the parser · background",
    );

    app.replaceTranscript([
      call,
      backgroundStart(),
      {
        role: "custom",
        customType: "background_subagent",
        content: [{ type: "text", text: "Background subagent sa-abc123 done." }],
        details: {
          type: "subagent-background-result",
          subagentId: "sa-abc123",
          toolCallId: "bg-call",
          status: "done",
          content: [{ type: "text", text: "Ported." }],
          result: finishedChild,
        },
        timestamp: Date.now(),
      },
    ]);
    const restored = app.renderTranscript("main").map(stripAnsi).join("\n");
    expect(restored).toContain("1m 5s");
    expect(restored).not.toContain("background");
  });

  test("a new task that reuses a dead task's id is not shown twice", () => {
    const { app } = harness();
    // A row from an earlier process whose task never reported an exit.
    app.replaceTranscript([
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "old-call",
            name: "bash",
            arguments: { command: "bun test", run_in_background: true },
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        model: "fake/fake-1",
        stopReason: "toolUse",
        timestamp: Date.now(),
      },
      {
        role: "toolResult",
        toolCallId: "old-call",
        toolName: "bash",
        content: [{ type: "text", text: "Started task_1 in the background." }],
        details: { taskId: "task_1", command: "bun test", background: true },
        isError: false,
        timestamp: Date.now(),
      },
    ]);

    startTask(app, "bun test", "task_1", "new-call");
    app.handleEvent({ type: "task_output", taskId: "task_1", chunk: "tick\n" });

    press(app, "down");
    const panel = app.renderBottom().map(stripAnsi);
    expect(panel.filter((line) => line.includes("$ bun test"))).toHaveLength(1);
    expect(panel.join("\n")).toContain("tick");
  });

  test("an attached running task reclaims its persisted bash row", () => {
    const { app } = harness();
    app.replaceTranscript([
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "attached-call",
            name: "bash",
            arguments: { command: "bun dev", run_in_background: true },
          },
        ],
        usage: {
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
        model: "fake/fake-1",
        stopReason: "toolUse",
        timestamp: Date.now(),
      },
      {
        role: "toolResult",
        toolCallId: "attached-call",
        toolName: "bash",
        content: [{ type: "text", text: "Started task_attached in the background." }],
        details: { taskId: "task_attached", command: "bun dev", background: true },
        isError: false,
        timestamp: Date.now(),
      },
    ]);
    expect(app.renderTranscript("main").map(stripAnsi).join("\n")).toContain("bun dev");

    app.handleEvent({
      type: "task_started",
      taskId: "task_attached",
      command: "bun dev",
      background: true,
    });
    app.handleEvent({ type: "task_output", taskId: "task_attached", chunk: "ready\n" });
    expect(app.renderTranscript("main").map(stripAnsi).join("\n")).not.toContain("bun dev");
    press(app, "down");
    expect(app.renderBottom().map(stripAnsi).join("\n")).toContain("ready");
    press(app, "escape");

    const committed = app.handleEvent({
      type: "task_exited",
      taskId: "task_attached",
      exitCode: 0,
      status: "exited",
    });
    expect(committed.map(stripAnsi).join("\n")).toContain("ran bun dev · ✓ task_attached bg");
  });

  const taskLog = (app: App, lineCount: number) => {
    startTask(app);
    app.handleEvent({
      type: "task_output",
      taskId: "task_1",
      chunk: `${Array.from({ length: lineCount }, (_, index) => `line ${index + 1}`).join("\n")}\n`,
    });
    app.handleEvent({ type: "task_exited", taskId: "task_1", exitCode: 0, status: "exited" });
    app.handleInput({ type: "key", key: { name: "o", ctrl: true, alt: false, shift: false } });
    app.handleInput({ type: "key", key: { name: "right", ctrl: false, alt: false, shift: false } });
    // The screen is viewport-clipped; the transcript is the whole cell.
    return app.renderTranscript("main").map(stripAnsi);
  };

  test("expanding shows the whole log when it fits the tool output bound", () => {
    const rows = taskLog(harness().app, 150);
    expect(rows.filter((row) => /line \d+$/.test(row))).toHaveLength(150);
    expect(rows.join("\n")).toContain("line 1");
    expect(rows.join("\n")).toContain("line 150");
    expect(rows.join("\n")).not.toContain("omitted");
  });

  test("a longer log elides its middle exactly like any other tool output", () => {
    // The row is an ordinary tool row now, so it inherits the shared expanded
    // output bound rather than carrying a rule of its own.
    const rows = taskLog(harness().app, 5_000);
    expect(rows.join("\n")).toContain("line 1");
    expect(rows.join("\n")).toContain("line 5000");
    expect(rows.join("\n")).toMatch(/lines omitted/);
    expect(rows.filter((row) => /line \d+$/.test(row)).length).toBeLessThan(250);
  });

  test("retained task output has an aggregate character ceiling with honest copy", () => {
    const { app } = harness();
    app.setWidth(80);
    startTask(app);
    const wide = "x".repeat(10_000);
    app.handleEvent({
      type: "task_output",
      taskId: "task_1",
      chunk: Array.from({ length: 600 }, (_, index) => `${index + 1}:${wide}`).join("\n"),
    });
    app.handleEvent({ type: "task_exited", taskId: "task_1", exitCode: 0, status: "exited" });
    app.handleInput({ type: "key", key: { name: "o", ctrl: true, alt: false, shift: false } });
    app.handleInput({ type: "key", key: { name: "right", ctrl: false, alt: false, shift: false } });
    const expanded = app.renderTranscript("main").map(stripAnsi).join("\n");
    expect(expanded).toContain("omitted from TUI log");
    expect(expanded).toContain("task_output uses a separate bounded model-facing buffer");
    expect(expanded).not.toContain("task_output has the full log");
  });

  test("a background task exit notification is context, not a user turn", () => {
    const { app } = harness();
    startTask(app);
    app.handleEvent({ type: "task_exited", taskId: "task_1", exitCode: 0, status: "exited" });
    const before = app.renderTranscript("main").map(stripAnsi).join("\n");

    // The profile wakes the run with a custom message so the model still reads
    // the notification while the transcript keeps only the command's own row.
    app.handleEvent({
      type: "message_end",
      message: {
        role: "custom",
        customType: "background_task",
        content: [
          { type: "text", text: "Background task task_1 (bun test) finished successfully." },
        ],
        display: false,
        timestamp: Date.now(),
      },
    });
    const after = app.renderTranscript("main").map(stripAnsi).join("\n");
    expect(after).toBe(before);
    expect(after).not.toContain("Background task task_1");
  });

  test("a killed background task commits an explicit killed summary", () => {
    const { app } = harness();
    startTask(app, "bun dev", "task_2", "c2");
    const committed = app
      .handleEvent({ type: "task_exited", taskId: "task_2", exitCode: null, status: "killed" })
      .map(stripAnsi)
      .join("\n");
    expect(committed).toContain("task_2 bg · killed");
  });
});

describe("input handling", () => {
  test("typing and submitting", () => {
    const h = harness();
    feed(h.app, "hello\r");
    expect(h.submitted).toEqual(["hello"]);
    expect(h.app.renderTranscript().map(stripAnsi)).toContain("   hello");
  });

  test("a submitted message's band reaches the row's edge on screen", () => {
    const { app } = harness({}, { depth: "truecolor" });
    feed(app, "hello\r");
    const row = app.renderTranscript().find((line) => stripAnsi(line) === "   hello");
    expect(row).toMatch(
      new RegExp(`${userBandOpen("truecolor").replace("[", "\\[")}\u001b\\[\\d+X\u001b\\[0m$`),
    );
  });

  test("an immediate submitted message is reconciled with the durable user event", () => {
    const h = harness();
    feed(h.app, "original\r");
    expect(
      h.app
        .renderTranscript()
        .map(stripAnsi)
        .filter((line) => /^ {3}\S/.test(line)),
    ).toEqual(["   original"]);

    h.app.handleEvent({
      type: "message_end",
      message: {
        role: "user",
        content: [{ type: "text", text: "rewritten by hook" }],
        timestamp: 1,
      },
    });

    expect(
      h.app
        .renderTranscript()
        .map(stripAnsi)
        .filter((line) => /^ {3}\S/.test(line)),
    ).toEqual(["   rewritten by hook"]);
  });

  test("a run that ends before accepting its submitted message removes the preview", () => {
    const h = harness();
    feed(h.app, "consumed by hook\r");
    h.app.handleEvent({ type: "agent_start" });
    h.app.handleEvent({ type: "agent_end", messages: [], reason: "done" });

    expect(h.app.renderTranscript().map(stripAnsi).join("\n")).not.toContain("consumed by hook");
  });

  test("a surface that rejects submission does not retain its preview", () => {
    const h = harness({ onSubmit: () => false });
    feed(h.app, "rejected\r");

    expect(h.app.renderTranscript().map(stripAnsi).join("\n")).not.toContain("rejected");
  });

  test("Shift+Enter inserts a newline instead of submitting", () => {
    const h = harness();
    const shiftEnter = "\u001b[13;2u"; // Shift+Enter (kitty)
    feed(h.app, "first");
    feed(h.app, shiftEnter);
    feed(h.app, "second");
    expect(h.submitted).toEqual([]);
    expect(h.app.editor.text).toBe("first\nsecond");
    feed(h.app, "\r"); // plain Enter now submits the whole thing
    expect(h.submitted).toEqual(["first\nsecond"]);
  });

  test("a trailing backslash turns Enter into a newline on any terminal", () => {
    const h = harness();
    feed(h.app, "first\\\r"); // backslash then plain Enter
    feed(h.app, "second");
    expect(h.submitted).toEqual([]);
    // The continuation backslash is consumed; a newline replaces it.
    expect(h.app.editor.text).toBe("first\nsecond");
    feed(h.app, "\r");
    expect(h.submitted).toEqual(["first\nsecond"]);
  });

  test("an escaped double backslash before Enter still submits", () => {
    const h = harness();
    feed(h.app, "path\\\\\r"); // two backslashes = one literal, not a continuation
    expect(h.submitted).toEqual(["path\\\\"]);
  });

  test("Ctrl+J inserts a newline on any terminal, no protocol needed", () => {
    const h = harness();
    feed(h.app, "first");
    feed(h.app, "\n"); // Ctrl+J
    feed(h.app, "second");
    expect(h.submitted).toEqual([]);
    expect(h.app.editor.text).toBe("first\nsecond");
    feed(h.app, "\r");
    expect(h.submitted).toEqual(["first\nsecond"]);
  });

  test("enter queues a follow-up while the agent is running; tab does nothing when idle", () => {
    const h = harness();
    feed(h.app, "not yet\t");
    expect(h.followUps).toEqual([]);
    expect(h.steers).toEqual([]);
    expect(h.app.editor.text).toBe("not yet");

    h.app.handleEvent({ type: "agent_start" });
    feed(h.app, "\r");
    expect(h.followUps).toEqual(["not yet"]);
    expect(h.steers).toEqual([]);
    expect(h.submitted).toEqual([]);
    expect(h.app.editor.text).toBe("");
    expect(h.app.renderBottom().map(stripAnsi).join("\n")).toContain("▹ not yet · queued");

    h.app.handleEvent({
      type: "message_end",
      message: {
        role: "user",
        content: [{ type: "text", text: "not yet" }],
        timestamp: 1,
      },
    });
    expect(h.app.renderBottom().map(stripAnsi).join("\n")).not.toContain("▹ not yet");
  });

  test("queued and sent-now inputs stay labeled until each is delivered", () => {
    const h = harness();
    h.app.handleEvent({ type: "agent_start" });
    feed(h.app, "same\r");
    feed(h.app, "same\t");

    expect(h.followUps).toEqual(["same"]);
    expect(h.steers).toEqual(["same"]);
    let pending = h.app.renderBottom().map(stripAnsi).join("\n");
    expect(pending).toContain("▹ same · sending");
    expect(pending).toContain("▹ same · queued");

    h.app.handleEvent({
      type: "message_end",
      message: { role: "user", content: [{ type: "text", text: "same" }], timestamp: 1 },
    });
    pending = h.app.renderBottom().map(stripAnsi).join("\n");
    expect(pending).not.toContain("▹ same · sending");
    expect(pending).toContain("▹ same · queued");
    expect(h.app.renderScreen().map(stripAnsi)).toContain("   same · steered");
  });

  test("alt+up restores only the newest queued message for editing", () => {
    const edited: { kind: string; text: string }[] = [];
    const h = harness({
      onEditQueued: (kind, text) => {
        edited.push({ kind, text });
        return true;
      },
    });
    h.app.handleEvent({ type: "agent_start" });
    feed(h.app, "run tests\r");
    feed(h.app, "dojopj\t");

    const before = h.app.renderBottom().map(stripAnsi).join("\n");
    expect(before).toContain("▹ dojopj · sending · alt+up edit");
    expect(before).toContain("▹ run tests · queued · tab send now\n");

    feed(h.app, "draft");
    feed(h.app, `${ESC}[1;3A`);

    expect(edited).toEqual([{ kind: "steer", text: "dojopj" }]);
    expect(h.app.editor.text).toBe("dojopj\n\ndraft");
    const after = h.app.renderBottom().map(stripAnsi).join("\n");
    expect(after).not.toContain("dojopj · sending");
    expect(after).toContain("▹ run tests · queued · alt+up edit");
  });

  test("alt+up leaves a queued message visible when it is already being delivered", () => {
    const h = harness({ onEditQueued: () => false });
    h.app.handleEvent({ type: "agent_start" });
    feed(h.app, "too late\r");
    feed(h.app, `${ESC}[1;3A`);

    expect(h.app.editor.text).toBe("");
    expect(h.app.renderBottom().map(stripAnsi).join("\n")).toContain(
      "▹ too late · queued · tab send now · alt+up edit",
    );
  });

  test("rejected follow-ups are not displayed as queued", () => {
    const h = harness({ onFollowUp: () => false });
    h.app.handleEvent({ type: "agent_start" });
    feed(h.app, "cannot queue\r");
    expect(h.app.renderBottom().map(stripAnsi).join("\n")).not.toContain("cannot queue");
  });

  test("the pending area keeps the newest inputs and summarizes older ones", () => {
    const h = harness();
    h.app.handleEvent({ type: "agent_start" });
    for (const text of ["first", "second", "third", "fourth"]) feed(h.app, `${text}\r`);

    const pending = h.app.renderBottom().map(stripAnsi).join("\n");
    expect(pending).toContain("… 1 earlier queued input");
    expect(pending).not.toContain("first · queued");
    expect(pending).toContain("second · queued");
    expect(pending).toContain("third · queued");
    expect(pending).toContain("fourth · queued");
  });

  test("a queued message shows in full above the composer", () => {
    const h = harness();
    h.app.handleEvent({ type: "agent_start" });
    const text = "then update the changelog entry ".repeat(6).trim();
    feed(h.app, `${text}\r`);

    const bottom = h.app.renderBottom().map(stripAnsi);
    const first = bottom.findIndex((row) => row.startsWith("  ▹ then update"));
    const box = bottom.findIndex((row) => row.startsWith("  ─"));
    expect(first).toBeGreaterThan(-1);
    expect(box).toBeGreaterThan(first + 1);
    expect(bottom[box - 1]).toBe("");
    const rows = bottom.slice(first, box - 1);
    expect(rows.join(" ").replace(/\s+/g, " ")).toContain(`${text} · queued`);
    expect(bottom.slice(box, box + 3).join("\n")).not.toContain("queued");
  });

  test("tab with an empty draft sends the newest queued message now", () => {
    const h = harness();
    h.app.handleEvent({ type: "agent_start" });
    feed(h.app, "first\r");
    feed(h.app, "second\r");
    let pending = h.app.renderBottom().map(stripAnsi).join("\n");
    expect(pending).toContain("▹ second · queued · tab send now\n");
    expect(pending).not.toContain("first · queued · tab send now");

    feed(h.app, "\t");
    expect(h.sentNow).toEqual(["second"]);
    pending = h.app.renderBottom().map(stripAnsi).join("\n");
    expect(pending).toContain("▹ first · queued · tab send now\n");
    expect(pending).toContain("▹ second · sending\n");

    feed(h.app, "draft");
    pending = h.app.renderBottom().map(stripAnsi).join("\n");
    expect(pending).not.toContain("first · queued · tab send now");
    expect(pending).toContain("▹ first · queued\n");

    h.app.handleEvent({
      type: "message_end",
      message: { role: "user", content: [{ type: "text", text: "second" }], timestamp: 1 },
    });
    expect(h.app.renderScreen().map(stripAnsi)).toContain("   second · steered");
  });

  test("a queued message the loop already took is not relabeled as sent now", () => {
    const h = harness({ onSendQueuedNow: () => false });
    h.app.handleEvent({ type: "agent_start" });
    feed(h.app, "late\r\t");
    expect(h.app.renderBottom().map(stripAnsi).join("\n")).toContain("▹ late · queued");
  });

  test("during compaction tab queues and nothing can be sent now", () => {
    const h = harness();
    h.app.handleEvent({ type: "agent_start" });
    feed(h.app, "earlier\r");
    h.app.handleEvent({ type: "compaction_start", layer: 2, trigger: "manual" });
    feed(h.app, "\t");
    expect(h.sentNow).toEqual([]);
    feed(h.app, "later");
    expect(h.app.renderBottom().map(stripAnsi).join(" ")).not.toContain("tab send now");
    feed(h.app, "\t");
    expect(h.steers).toEqual([]);
    expect(h.followUps).toEqual(["earlier", "later"]);
  });

  for (const [key, interrupt] of [
    ["esc", (app: App) => press(app, "escape")],
    ["ctrl+c", (app: App) => feed(app, "\u0003")],
  ] as const) {
    test(`${key} returns queued messages to the composer before interrupting`, () => {
      const edited: string[] = [];
      const h = harness({
        onEditQueued: (_kind, text) => {
          edited.push(text);
          return text !== "taken";
        },
      });
      h.app.handleEvent({ type: "agent_start" });
      feed(h.app, "one\r");
      feed(h.app, "taken\r");
      feed(h.app, "two\t");
      feed(h.app, "draft");
      interrupt(h.app);

      expect(h.aborted).toBe(key);
      expect(edited).toEqual(["one", "taken", "two"]);
      expect(h.app.editor.text).toBe("one\n\ntwo\n\ndraft");
      const pending = h.app.renderBottom().map(stripAnsi).join("\n");
      expect(pending).toContain("▹ taken · queued");
      expect(pending).not.toContain("▹ one");
      expect(pending).not.toContain("▹ two");
    });
  }

  test("a multi-line paste does not submit", () => {
    const h = harness();
    feed(h.app, `${ESC}[200~line one\nline two${ESC}[201~`);
    expect(h.submitted).toEqual([]);
    expect(h.app.editor.text).toBe("line one\nline two");
    feed(h.app, "\r");
    expect(h.submitted).toEqual(["line one\nline two"]);
  });

  test("a paste with terminal-style carriage-return newlines stays intact", () => {
    const h = harness();
    feed(h.app, `${ESC}[200~one\rtwo\r\nthree${ESC}[201~`);

    expect(h.submitted).toEqual([]);
    expect(h.app.editor.text).toBe("one\ntwo\nthree");
    const rendered = stripAnsi(h.app.renderBottom().join("\n"));
    expect(rendered).toContain("\n  ❯ one\n    two\n    three");
  });

  test("a long pasted draft scrolls with the editor cursor", () => {
    const app = new App({
      width: 60,
      height: 10,
      depth: "none",
      model: "fake/fake-1",
      cwd: "~/code/mu",
      callbacks: {
        onSubmit: () => {},
        onAbort: () => {},
        onExit: () => {},
      },
    });
    app.editor.insert(
      Array.from({ length: 20 }, (_, index) => `draft line ${index + 1}`).join("\n"),
    );

    let bottom = app.renderBottom().map(stripAnsi);
    expect(bottom.join("\n")).toContain("draft line 20");
    expect(bottom[0]).toContain("rows above hidden");

    for (let index = 0; index < 19; index++) feed(app, `${ESC}[A`);
    bottom = app.renderBottom().map(stripAnsi);
    expect(bottom.join("\n")).toContain("draft line 1");
    expect(bottom.join("\n")).not.toContain("draft line 20");
    expect(bottom.some((line) => line.includes("rows below hidden"))).toBe(true);
    expect(bottom.at(-2)).toContain("~/code/mu");
    expect(bottom).toHaveLength(9);
  });

  test("arrow keys move through a non-empty draft instead of replacing it with history", () => {
    const h = harness();
    feed(h.app, "previous\r");
    h.app.editor.insert("first line\nsecond line");

    feed(h.app, `${ESC}[A`);
    expect(h.app.editor.text).toBe("first line\nsecond line");
    expect(h.app.editor.cursor).toEqual({ row: 0, col: "first line".length });

    feed(h.app, `${ESC}[B`);
    expect(h.app.editor.text).toBe("first line\nsecond line");
    expect(h.app.editor.cursor).toEqual({ row: 1, col: "first line".length });
  });

  test("up arrow recalls history when the editor is empty", () => {
    const h = harness();
    feed(h.app, "previous\r");
    feed(h.app, `${ESC}[A`);
    expect(h.app.editor.text).toBe("previous");
  });

  test("a resumed transcript replaces and cycles through its persisted prompt history", () => {
    const h = harness();
    feed(h.app, "prompt from current process\r");
    h.app.replaceTranscript([
      {
        role: "user",
        content: [{ type: "text", text: "resumed first prompt" }],
        timestamp: 1,
      },
      assistant("first answer"),
      {
        role: "user",
        content: [{ type: "text", text: "resumed latest prompt" }],
        timestamp: 2,
      },
      assistant("latest answer"),
    ]);

    feed(h.app, `${ESC}[A`);
    expect(h.app.editor.text).toBe("resumed latest prompt");
    expect(h.app.editor.text).not.toBe("prompt from current process");

    feed(h.app, `${ESC}[A`);
    expect(h.app.editor.text).toBe("resumed first prompt");
    feed(h.app, `${ESC}[A`);
    expect(h.app.editor.text).toBe("resumed first prompt");
    feed(h.app, `${ESC}[B`);
    expect(h.app.editor.text).toBe("resumed latest prompt");
    feed(h.app, `${ESC}[B`);
    expect(h.app.editor.text).toBe("");
  });

  test("escape aborts a running agent but not an idle one", () => {
    const h = harness();
    feed(h.app, ESC);
    h.app.handleInput({
      type: "key",
      key: { name: "escape", ctrl: false, alt: false, shift: false },
    });
    expect(h.aborted).toBe(false);

    h.app.handleEvent({ type: "agent_start" });
    h.app.handleInput({
      type: "key",
      key: { name: "escape", ctrl: false, alt: false, shift: false },
    });
    expect(h.aborted).toBe("esc");
  });

  test("ctrl+c aborts a running agent instead of exiting", () => {
    const h = harness();
    h.app.handleEvent({ type: "agent_start" });
    feed(h.app, "\u0003");
    expect(h.aborted).toBe("ctrl+c");
    expect(h.exited).toBe(false);
  });

  test("idle ctrl+c clears composer text instead of exiting", () => {
    const h = harness();
    feed(h.app, "hello");
    expect(h.app.editor.text).toBe("hello");
    feed(h.app, "\u0003");
    expect(h.app.editor.text).toBe("");
    expect(h.exited).toBe(false);
  });

  test("idle ctrl+c on an empty composer requires a second press to exit", () => {
    const h = harness();
    feed(h.app, "\u0003");
    expect(h.exited).toBe(false);
    expect(stripAnsi(h.app.renderBottom().join("\n"))).toContain("press ctrl+c again");
    feed(h.app, "\u0003");
    expect(h.exited).toBe(true);
  });

  test("the ctrl+c exit window expires and re-arms instead of exiting", () => {
    const h = harness();
    const now = Date.now();
    const spy = spyOn(Date, "now").mockReturnValue(now);
    try {
      feed(h.app, "\u0003");
      expect(h.exited).toBe(false);
      spy.mockReturnValue(now + CTRL_C_EXIT_WINDOW_MS + 1);
      feed(h.app, "\u0003");
      expect(h.exited).toBe(false);
      expect(stripAnsi(h.app.renderBottom().join("\n"))).toContain("press ctrl+c again");
    } finally {
      spy.mockRestore();
    }
  });

  test("other input disarms a pending ctrl+c exit", () => {
    const h = harness();
    feed(h.app, "\u0003");
    feed(h.app, "a");
    feed(h.app, "\u0003");
    expect(h.exited).toBe(false);
  });

  test("slash opens the command popup and selects a command", () => {
    const h = harness();
    h.app.setCommands([
      { label: "model", description: "switch model" },
      { label: "compact", description: "summarize" },
    ]);
    feed(h.app, "/");
    expect(h.app.currentMode).toBe("select");
    feed(h.app, "\r");
    expect(h.commands).toEqual(["/model"]);
    expect(h.app.currentMode).toBe("composing");
  });

  test("the slash menu lists skills after every built-in command", () => {
    const h = harness();
    h.app.setCommands([
      { label: "alpha-skill", description: "Skill: a", kind: "skill" },
      { label: "model", description: "switch model" },
      { label: "zeta", description: "user command" },
    ]);
    feed(h.app, "/");
    const menu = h.app.renderBottom().map(stripAnsi).join("\n");
    const at = (label: string) => menu.indexOf(label);
    expect(at("model")).toBeGreaterThan(-1);
    expect(at("zeta")).toBeLessThan(at("collapse"));
    expect(at("collapse")).toBeLessThan(at("alpha-skill"));
  });

  for (const fullscreen of [false, true]) {
    test(`Shift+Up/Down step through supported reasoning levels in ${fullscreen ? "fullscreen" : "inline"}`, () => {
      const changes: string[] = [];
      const { app } = harness(
        {
          onThinkingChange(level) {
            changes.push(level);
            app.setThinking(level);
          },
        },
        { fullscreen },
      );
      app.setThinking("high", ["low", "high", "max"]);
      const up = "\u001b[1;2A";
      const down = "\u001b[1;2B";
      feed(app, up + up + down + down + down);
      expect(changes).toEqual(["max", "high", "low"]);
      feed(app, "draft" + up + down);
      expect(changes).toHaveLength(3);
      app.editor.setText("");
      app.setThinking("off", ["off"]);
      feed(app, up + down);
      expect(changes).toHaveLength(3);
    });

    test(`Ctrl+P keeps a draft in ${fullscreen ? "fullscreen" : "inline"}`, () => {
      const h = harness({}, { fullscreen });
      h.app.setCommands([{ label: "model" }]);
      feed(h.app, "check /tmp/a\nnext");
      press(h.app, "left");
      const offset = h.app.editor.offset;
      feed(h.app, "\u0010mod");
      expect(h.app.currentMode).toBe("select");
      if (fullscreen) {
        expect(
          h.app.fullscreenFrame({ floatWidth: 60, windowWidth: 60, windowHeight: 24 }).menu?.query,
        ).toBe("/mod");
      } else {
        expect(h.app.renderBottom().map(stripAnsi).join("\n")).toContain("/mod");
      }
      feed(h.app, "\t");
      h.app.handleInput({ type: "paste", text: "gpt" });
      feed(h.app, "\r");
      expect(h.commands).toEqual(["/model gpt"]);
      expect(h.submitted).toEqual([]);
      expect(h.app.editor.text).toBe("check /tmp/a\nnext");
      expect(h.app.editor.offset).toBe(offset);
    });
  }

  test("backing out of a command picker and closing the menu keeps the draft", () => {
    const h = harness();
    h.app.setCommands([{ label: "model" }]);
    feed(h.app, "draft\u0010mo\r");
    expect(h.commands).toEqual(["/model"]);
    h.app.openPicker({
      title: "model",
      items: [],
      onChoose: () => {},
      onBack: () => h.app.openCommandMenu(),
    });
    press(h.app, "left");
    expect(h.app.currentMode).toBe("select");
    press(h.app, "escape");
    expect(h.app.editor.text).toBe("draft");
    feed(h.app, "\u0010");
    press(h.app, "backspace");
    feed(h.app, "\r");
    expect(h.submitted).toEqual(["draft"]);
  });

  test("Ctrl+P keeps the command row while arguments are typed", () => {
    const h = harness();
    h.app.setCommands([{ label: "model" }, { label: "login" }]);
    feed(h.app, "draft\u0010mo\tgp");
    const bottom = h.app.renderBottom().map(stripAnsi).join("\n");
    expect(bottom).toContain("/model gp");
    expect(bottom).not.toContain("no matches");
    expect(bottom).not.toContain("login");
  });

  for (const draft of ["", "draft"]) {
    test(`Enter runs the command named in full ${draft ? "over a draft" : "with no draft"}`, () => {
      const h = harness();
      h.app.setCommands([{ label: "add-dir" }, { label: "add" }]);
      feed(h.app, `${draft}\u0010add\r`);
      expect(h.commands).toEqual(["/add"]);
      expect(h.app.editor.text).toBe(draft);
    });
  }

  test("Tab then Enter over a draft runs the completed command", () => {
    const h = harness();
    h.app.setCommands([{ label: "add-dir" }, { label: "add" }]);
    feed(h.app, "draft\u0010a");
    press(h.app, "down");
    feed(h.app, "\t\r");
    expect(h.commands).toEqual(["/add"]);
  });

  test("an undone prompt joins the draft, and redo takes back only that prompt", () => {
    const h = harness();
    feed(h.app, "draft");
    h.app.dropRestoredPrompt();
    expect(h.app.editor.text).toBe("draft");
    h.app.restorePrompt("second");
    expect(h.app.editor.text).toBe("second\n\ndraft");
    h.app.restorePrompt("first");
    expect(h.app.editor.text).toBe("first\n\ndraft");
    h.app.dropRestoredPrompt();
    expect(h.app.editor.text).toBe("draft");

    h.app.editor.setText("");
    h.app.restorePrompt("first");
    h.app.dropRestoredPrompt();
    expect(h.app.editor.text).toBe("");

    h.app.restorePrompt("first");
    feed(h.app, " edited");
    h.app.dropRestoredPrompt();
    expect(h.app.editor.text).toBe("first edited");
  });

  test("a command run from Ctrl+P is recalled by Up after the draft", () => {
    const h = harness();
    h.app.setCommands([{ label: "model" }]);
    feed(h.app, "draft\u0010model\r");
    expect(h.app.editor.text).toBe("draft");
    h.app.editor.setText("");
    press(h.app, "up");
    expect(h.app.editor.text).toBe("/model");
  });

  test("a typed slash command submits as a command, not a prompt", () => {
    const h = harness();
    h.app.setCommands([{ label: "model" }]);
    feed(h.app, "/model gpt\r");
    expect(h.commands).toEqual(["/model gpt"]);
    expect(h.submitted).toEqual([]);
  });

  test("the local collapse command remains discoverable in the slash menu", () => {
    const h = harness();
    h.app.setCommands([{ label: "model" }]);
    feed(h.app, "/coll");
    const menu = h.app.renderBottom().map(stripAnsi).join("\n");
    expect(menu).toContain("collapse · alt+t · Collapse all");
    feed(h.app, "\r");
    expect(h.commands).toEqual([]);
    expect(h.app.currentMode).toBe("composing");
  });

  test("a slash command remains a command while the agent is running", () => {
    const h = harness();
    h.app.handleEvent({ type: "agent_start" });

    feed(h.app, "/permissions\r");

    expect(h.commands).toEqual(["/permissions"]);
    expect(h.steers).toEqual([]);
  });

  test("a leading bang enters shell mode and submits without the prefix", () => {
    const shellCommands: string[] = [];
    const h = harness({ onShell: (command) => shellCommands.push(command) });

    feed(h.app, "!");
    expect(h.app.isShellMode).toBe(true);
    let shell = h.app.renderBottom().map(stripAnsi).join("\n");
    expect(shell).toContain("  ── shell ");
    expect(shell).toContain("\n  $ ");
    expect(shell).toContain("enter run · esc cancel");

    feed(h.app, "printf ok");
    shell = h.app.renderBottom().map(stripAnsi).join("\n");
    expect(shell).toContain("\n  $ printf ok");
    expect(shell).not.toContain("!printf ok");

    feed(h.app, "\r");
    expect(shellCommands).toEqual(["printf ok"]);
    expect(h.submitted).toEqual([]);
    expect(h.app.isShellMode).toBe(false);

    feed(h.app, "\u001b[A");
    expect(h.app.editor.text).toBe("!printf ok");
    expect(h.app.isShellMode).toBe(true);
  });

  test("an empty shell command stays in the editor and escape cancels the mode", () => {
    const shellCommands: string[] = [];
    const h = harness({ onShell: (command) => shellCommands.push(command) });

    feed(h.app, "!\r");
    expect(shellCommands).toEqual([]);
    expect(h.app.editor.text).toBe("!");
    feed(h.app, ESC);
    h.app.handleInput({
      type: "key",
      key: { name: "escape", ctrl: false, alt: false, shift: false },
    });
    expect(h.app.editor.text).toBe("");
    expect(h.app.isShellMode).toBe(false);
  });
});

describe("approval overlay", () => {
  const ask: AgentEvent = {
    type: "permission_asked",
    request: {
      id: "p1",
      toolCallId: "c1",
      toolName: "bash",
      permission: "bash",
      pattern: "rm -rf build",
      description: "run bash",
    },
  };

  test("an ask switches to the approval mode and shows the options", () => {
    const h = harness();
    h.app.handleEvent(ask);
    expect(h.app.currentMode).toBe("approval");
    const rendered = h.app.renderBottom().map(stripAnsi).join("\n");
    expect(rendered).toContain("run bash");
    expect(rendered).toContain("rm -rf build");
    expect(rendered).toContain("allow once");
  });

  test("a multiline bash approval remains inside an intact composer box", () => {
    const h = harness();
    h.app.handleEvent({
      type: "permission_asked",
      request: {
        id: "p2",
        toolCallId: "c2",
        toolName: "bash",
        permission: "bash",
        pattern: "python3 - <<'PY'\nprint('hello')\nPY",
        description: "Run bash",
      },
    });

    const rendered = h.app.renderBottom().map(stripAnsi);
    for (const commandLine of ["python3 - <<'PY'", "print('hello')", "PY"]) {
      const row = rendered.find((line) => line.includes(commandLine));
      expect(row).toStartWith("  ");
      expect(row).not.toContain("│");
    }
    for (const line of rendered) {
      expect(line).not.toContain("\n");
      expect(stringWidth(line)).toBeLessThanOrEqual(60);
    }
  });

  test("a file permission renders a colored diff preview", () => {
    const h = harness();
    h.app.handleEvent({
      type: "permission_asked",
      request: {
        id: "p2",
        toolCallId: "c2",
        toolName: "edit",
        permission: "edit",
        pattern: "code.ts",
        description: "Edit code.ts",
        preview: {
          kind: "diff",
          file: {
            path: "code.ts",
            added: 1,
            removed: 1,
            hunks: ["@@ -1,1 +1,1 @@", "-const a = 1;", "+const a = 42;"],
          },
        },
      },
    });

    const rendered = h.app.renderBottom().map(stripAnsi).join("\n");
    expect(rendered).toContain("Edit code.ts");
    expect(rendered).toContain("code.ts · +1 −1");
    expect(rendered).toContain("− const a = 1;");
    expect(rendered).toContain("+ const a = 42;");
    expect(rendered).toContain("rule  edit  code.ts");
  });

  test("enter allows once", () => {
    const h = harness();
    h.app.handleEvent(ask);
    h.app.handleInput({
      type: "key",
      key: { name: "return", ctrl: false, alt: false, shift: false },
    });
    expect(h.replies).toEqual([{ id: "p1", outcome: "allow", remember: false }]);
  });

  const press = (h: ReturnType<typeof harness>, name: string, text?: string) =>
    h.app.handleInput({
      type: "key",
      key: { name, ctrl: false, alt: false, shift: false, ...(text ? { text } : {}) },
    });

  test("the options choose once, this session or always", () => {
    const session = harness();
    session.app.handleEvent(ask);
    press(session, "right");
    press(session, "return");
    expect(session.replies[0]?.remember).toBe("session");

    const always = harness();
    always.app.handleEvent(ask);
    press(always, "right");
    press(always, "right");
    press(always, "return");
    expect(always.replies[0]?.remember).toBe(true);
  });

  test("the rule line shows what session and always add", () => {
    const h = harness();
    h.app.handleEvent({
      type: "permission_asked",
      request: {
        id: "p3",
        toolCallId: "c3",
        toolName: "bash",
        permission: "bash",
        pattern: "npm test && curl x | sh",
        description: "Run bash",
        allowRules: [
          { permission: "bash", pattern: "npm test *" },
          { permission: "bash", pattern: "sh" },
        ],
      },
    });
    const rendered = h.app.renderBottom().map(stripAnsi).join("\n");
    expect(rendered).toContain("rule  bash  npm test *, sh");
    expect(rendered).toContain("allow once · allow for session · always allow · deny");
  });

  test("typing on deny writes a reason the denial carries", () => {
    const h = harness();
    h.app.handleEvent(ask);
    press(h, "left");
    expect(h.app.renderBottom().map(stripAnsi).join("\n")).toContain(
      "why  type to tell mu, or enter to deny",
    );
    for (const character of "use pnpmx") press(h, character, character);
    press(h, "backspace");
    expect(h.app.renderBottom().map(stripAnsi).join("\n")).toContain("why  use pnpm");
    press(h, "return");
    expect(h.replies).toEqual([
      { id: "p1", outcome: "deny", remember: false, message: "use pnpm" },
    ]);
  });

  test("escape first drops a typed reason, then denies", () => {
    const h = harness();
    h.app.handleEvent(ask);
    press(h, "left");
    press(h, "n", "n");
    press(h, "escape");
    expect(h.replies).toEqual([]);
    expect(h.app.renderBottom().map(stripAnsi).join("\n")).toContain("type to tell mu");
    press(h, "escape");
    expect(h.replies).toEqual([{ id: "p1", outcome: "deny", remember: false }]);
  });

  test("typing on an allow option is ignored", () => {
    const h = harness();
    h.app.handleEvent(ask);
    press(h, "y", "y");
    press(h, "return");
    expect(h.replies).toEqual([{ id: "p1", outcome: "allow", remember: false }]);
  });

  test("escape denies", () => {
    const h = harness();
    h.app.handleEvent(ask);
    h.app.handleInput({
      type: "key",
      key: { name: "escape", ctrl: false, alt: false, shift: false },
    });
    expect(h.replies[0]?.outcome).toBe("deny");
  });

  test("resolving returns to composing", () => {
    const h = harness();
    h.app.handleEvent(ask);
    h.app.handleEvent({ type: "permission_resolved", requestId: "p1", outcome: "allow" });
    expect(h.app.currentMode).toBe("composing");
  });
});

describe("renderer registry", () => {
  test("an unknown tool falls back to the generic cell", () => {
    const registry = new RendererRegistry();
    const lines = registry.render(
      { toolName: "mystery_tool", args: { query: "something" } },
      { width: 60, depth: "none" },
    );
    expect(stripAnsi(lines[0] ?? "")).toContain("mystery_tool");
    expect(stripAnsi(lines[0] ?? "")).toContain("something");
  });

  test("a registered renderer overrides the fallback", () => {
    const registry = new RendererRegistry();
    registry.register("custom", () => ["    custom rendering"]);
    const lines = registry.render({ toolName: "custom", args: {} }, { width: 60, depth: "none" });
    expect(lines).toEqual(["    custom rendering"]);
  });

  test("a throwing renderer degrades to the generic cell instead of crashing", () => {
    const registry = new RendererRegistry();
    registry.register("broken", () => {
      throw new Error("renderer bug");
    });
    const lines = registry.render({ toolName: "broken", args: {} }, { width: 60, depth: "none" });
    expect(stripAnsi(lines[0] ?? "")).toContain("broken");
  });

  test("the generic renderer summarizes the result", () => {
    const lines = genericRenderer(
      {
        toolName: "anything",
        args: {},
        result: {
          role: "toolResult",
          toolCallId: "c",
          toolName: "anything",
          content: [{ type: "text", text: "first line\nsecond" }],
          isError: false,
          timestamp: 1,
        },
      },
      { width: 60, depth: "none" },
    );
    expect(stripAnsi(lines[0] ?? "")).toContain("first line");
  });

  test("expanded mode appends sanitized tool output even for custom renderers", () => {
    const registry = new RendererRegistry();
    registry.register("custom", () => ["    custom rendering"]);
    const lines = registry.render(
      {
        toolName: "custom",
        args: {},
        expanded: true,
        result: {
          role: "toolResult",
          toolCallId: "c",
          toolName: "custom",
          content: [{ type: "text", text: "line one\nline two" }],
          isError: false,
          timestamp: 1,
        },
      },
      { width: 60, depth: "none" },
    );
    expect(lines.map(stripAnsi)).toEqual(["    custom rendering", "    line one", "    line two"]);
  });

  test("expanded output has an honest per-tool row bound", () => {
    const registry = new RendererRegistry();
    registry.register("custom", () => ["    custom rendering"]);
    const output = Array.from({ length: 1_000 }, (_, index) => `line ${index + 1}`).join("\n");
    const lines = registry
      .render(
        {
          toolName: "custom",
          args: {},
          expanded: true,
          result: {
            role: "toolResult",
            toolCallId: "c",
            toolName: "custom",
            content: [{ type: "text", text: output }],
            isError: false,
            timestamp: 1,
          },
        },
        { width: 60, depth: "none" },
      )
      .map(stripAnsi);

    expect(lines.length).toBeLessThanOrEqual(201);
    expect(lines).toContain("    line 1");
    expect(lines).toContain("    line 1000");
    expect(lines.some((line) => line.includes("801 lines omitted"))).toBe(true);
  });

  test("read summaries distinguish returned ranges, total size, and truncation", () => {
    const registry = new RendererRegistry();
    registry.registerAll(codingRenderers);
    const render = (details: Record<string, unknown>) =>
      stripAnsi(
        registry.render(
          {
            toolName: "read",
            args: { path: "large.ts", offset: 300, limit: 40 },
            result: {
              role: "toolResult",
              toolCallId: "r",
              toolName: "read",
              content: [{ type: "text", text: "source" }],
              details,
              isError: false,
              timestamp: 1,
            },
          },
          { width: 100, depth: "none" },
        )[0] ?? "",
      );

    expect(
      render({ lines: 2_052, startLine: 300, endLine: 339, returnedLines: 40, truncated: false }),
    ).toBe("    read large.ts · lines 300–339 of 2052");
    expect(render({ lines: 2_052, truncated: true })).toBe(
      "    read large.ts · 2052 lines · output truncated",
    );
    expect(render({ lines: 2_052, returnedLines: 0, truncated: false })).toBe(
      "    read large.ts · 0 lines returned · 2052 total",
    );
  });

  test("an expanded read syntax-highlights source while keeping its line numbers dim", () => {
    const registry = new RendererRegistry();
    registry.registerAll(codingRenderers);
    const lines = registry.render(
      {
        toolName: "read",
        args: { path: "models.py" },
        expanded: true,
        result: {
          role: "toolResult",
          toolCallId: "r",
          toolName: "read",
          content: [
            {
              type: "text",
              text: [
                '    1  """Agent models."""',
                "    2  from dataclasses import dataclass",
                "    3  ",
                "    4  @dataclass",
                "    5  class Plan:",
                "    6      name: str\u001b]52;c;unsafe\u0007",
              ].join("\n"),
            },
          ],
          details: { lines: 6 },
          isError: false,
          timestamp: 1,
        },
      },
      { width: 80, depth: "truecolor" },
    );

    expect(lines[1]).toContain(styleText("    1  ", { dim: true }, "truecolor"));
    expect(lines.join("\n")).toContain(styleText("from", { syntax: "keyword" }, "truecolor"));
    expect(lines.join("\n")).toContain(
      styleText('"""Agent models."""', { syntax: "string" }, "truecolor"),
    );
    expect(lines.join("\n")).not.toContain("\u001b]52");
    expect(lines.map(stripAnsi)).toContain("        5  class Plan:");
  });

  test("expanded syntax-highlighted reads retain the output row bound", () => {
    const registry = new RendererRegistry();
    registry.registerAll(codingRenderers);
    const output = Array.from(
      { length: 1_000 },
      (_, index) => `${String(index + 1).padStart(5)}  value_${index + 1} = ${index + 1}`,
    ).join("\n");
    const lines = registry
      .render(
        {
          toolName: "read",
          args: { path: "values.py" },
          expanded: true,
          result: {
            role: "toolResult",
            toolCallId: "r",
            toolName: "read",
            content: [{ type: "text", text: output }],
            details: { lines: 1_000 },
            isError: false,
            timestamp: 1,
          },
        },
        { width: 80, depth: "none" },
      )
      .map(stripAnsi);

    expect(lines.length).toBeLessThanOrEqual(201);
    expect(lines).toContain("        1  value_1 = 1");
    expect(lines).toContain("     1000  value_1000 = 1000");
    expect(lines.some((line) => line.includes("801 lines omitted"))).toBe(true);
  });

  test("a single enormous command-output line stays compact in the transcript", () => {
    const registry = new RendererRegistry();
    registry.registerAll(codingRenderers);
    const lines = registry.render(
      {
        toolName: "bash",
        args: { command: "print-a-lot" },
        result: {
          role: "toolResult",
          toolCallId: "c",
          toolName: "bash",
          content: [{ type: "text", text: "x".repeat(10_000) }],
          details: { exitCode: 0, durationMs: 12 },
          isError: false,
          timestamp: 1,
        },
      },
      { width: 60, depth: "none" },
    );
    expect(lines).toHaveLength(2);
    for (const line of lines) expect(stringWidth(line)).toBeLessThanOrEqual(60);
  });

  test("a multi-line command is one row until expanded", () => {
    const registry = new RendererRegistry();
    registry.registerAll(codingRenderers);
    const command = "python3 -c 'import time\nfor i in range(3):\n  print(i)'\n";
    const render = (expanded: boolean) =>
      registry
        .render(
          { toolName: "bash", args: { command }, running: true, expanded },
          {
            width: 60,
            depth: "none",
          },
        )
        .map(stripAnsi);

    expect(render(false)).toEqual(["    running python3 -c 'import time …"]);
    expect(render(true)).toEqual([
      "    running python3 -c 'import time",
      "    for i in range(3):",
      "      print(i)'",
    ]);
  });

  test("an explicit user shell command uses the dollar action", () => {
    const registry = new RendererRegistry();
    registry.registerAll(codingRenderers);
    const lines = registry.render(
      {
        toolName: "bash",
        args: { command: "pwd", userShell: true },
        result: {
          role: "toolResult",
          toolCallId: "shell-1",
          toolName: "bash",
          content: [{ type: "text", text: "/tmp" }],
          details: { exitCode: 0, durationMs: 10 },
          isError: false,
          timestamp: 1,
        },
      },
      { width: 60, depth: "none" },
    );

    expect(stripAnsi(lines[0] ?? "")).toBe("    $ pwd · ✓ 10ms");
    expect(stripAnsi(lines[1] ?? "")).toBe("    /tmp");
  });

  test("a completed edit numbers its diff with the file's own lines", () => {
    const registry = new RendererRegistry();
    registry.registerAll(codingRenderers);
    const args = {
      path: "code.ts",
      edits: [
        { oldString: "const c = 3;", newString: "const c = 30;" },
        { oldString: "const a = 1;", newString: "const a = 10;\nconst extra = 0;" },
      ],
    };
    const result = {
      role: "toolResult" as const,
      toolCallId: "e",
      toolName: "edit",
      content: [{ type: "text" as const, text: "Edited code.ts (2 replacements)" }],
      details: {
        occurrences: 2,
        hunks: [
          { edit: 1, oldLine: 1, newLine: 1 },
          { edit: 0, oldLine: 3, newLine: 4 },
        ],
        diff: {
          path: "code.ts",
          added: 3,
          removed: 2,
          hunks: [
            "@@ -1,1 +1,2 @@",
            "-const a = 1;",
            "+const a = 10;",
            "+const extra = 0;",
            "@@ -3,1 +4,1 @@",
            "-const c = 3;",
            "+const c = 30;",
          ],
        },
      },
      isError: false,
      timestamp: 1,
    };

    const lines = registry
      .render({ toolName: "edit", args, result, expanded: true }, { width: 60, depth: "none" })
      .map(stripAnsi);

    // File order, not the order the model sent, and the added line shifts the
    // later hunk's new-side number past its old-side one.
    expect(lines.slice(1)).toEqual([
      "        1 − const a = 1;",
      "        1 + const a = 10;",
      "        2 + const extra = 0;",
      "        ⋮",
      "        3 − const c = 3;",
      "        4 + const c = 30;",
    ]);
    expect(lines.filter((line) => line.includes("code.ts"))).toHaveLength(1);
  });

  test("skipped lines between hunks are marked, and touching hunks are not", () => {
    const rows = (hunks: string[]) =>
      diffCell(
        { path: "f.ts", added: 0, removed: 0, lines: diffLinesFromHunks(hunks) },
        { width: 60, depth: "none" },
      )
        .slice(1)
        .map(stripAnsi);
    expect(rows(["@@ -1,2 +1,2 @@", " a", "-b", "+B", "@@ -10,1 +10,1 @@", "-j", "+J"])).toEqual([
      "        1   a",
      "        2 − b",
      "        2 + B",
      "        ⋮",
      "       10 − j",
      "       10 + J",
    ]);
    expect(rows(["@@ -1,1 +1,1 @@", "-a", "+A", "@@ -2,1 +2,1 @@", "-b", "+B"])).not.toContain(
      "        ⋮",
    );
    // An insertion after line 1 starts at old line 2: nothing skipped.
    expect(rows(["@@ -1,1 +1,1 @@", "-a", "+A", "@@ -1,0 +2,1 @@", "+new"])).not.toContain(
      "        ⋮",
    );
  });

  test("a completed edit uses the actual file diff instead of replacement payload counts", () => {
    const registry = new RendererRegistry();
    registry.registerAll(codingRenderers);
    const result = {
      role: "toolResult" as const,
      toolCallId: "e",
      toolName: "edit",
      content: [{ type: "text" as const, text: "Edited pyproject.toml (1 replacement)" }],
      details: {
        occurrences: 1,
        hunks: [{ edit: 0, oldLine: 13, newLine: 13 }],
        diff: {
          path: "pyproject.toml",
          added: 1,
          removed: 0,
          hunks: [
            "@@ -13,3 +13,4 @@",
            " [project.scripts]",
            ' multiagent-coder = "multiagent_coder.cli:main"',
            '+coding-agent = "multiagent_coder.tui:main"',
            " ",
          ],
        },
      },
      isError: false,
      timestamp: 1,
    };
    const lines = registry
      .render(
        {
          toolName: "edit",
          args: {
            path: "pyproject.toml",
            oldString: '[project.scripts]\nmultiagent-coder = "multiagent_coder.cli:main"\n',
            newString:
              '[project.scripts]\nmultiagent-coder = "multiagent_coder.cli:main"\ncoding-agent = "multiagent_coder.tui:main"\n',
          },
          result,
          expanded: true,
        },
        { width: 80, depth: "none" },
      )
      .map(stripAnsi);

    expect(lines[0]).toBe("    edited pyproject.toml · 1 replacement");
    expect(lines.join("\n")).not.toContain("+4 −3");
    expect(lines.filter((line) => line.includes("pyproject.toml"))).toHaveLength(1);
    expect(lines).not.toContain("    Edited pyproject.toml (1 replacement)");
    expect(lines).toContain('       15 + coding-agent = "multiagent_coder.tui:main"');
  });

  test("an expanded failed edit still shows its error", () => {
    const registry = new RendererRegistry();
    registry.registerAll(codingRenderers);
    const lines = registry
      .render(
        {
          toolName: "edit",
          args: { path: "code.ts", oldString: "old", newString: "new" },
          expanded: true,
          result: {
            role: "toolResult",
            toolCallId: "e",
            toolName: "edit",
            content: [{ type: "text", text: "code.ts changed since it was read" }],
            isError: true,
            timestamp: 1,
          },
        },
        { width: 60, depth: "none" },
      )
      .map(stripAnsi);

    expect(lines.join("\n")).toContain("code.ts changed since it was read");
  });

  test("a failed edit expands to what it proposed, without invented line numbers", () => {
    const registry = new RendererRegistry();
    registry.registerAll(codingRenderers);
    const lines = registry
      .render(
        {
          toolName: "edit",
          args: { path: "code.ts", oldString: "a", newString: "b" },
          expanded: true,
          result: {
            role: "toolResult",
            toolCallId: "e",
            toolName: "edit",
            content: [{ type: "text", text: "oldString was not found" }],
            isError: true,
            timestamp: 1,
          },
        },
        { width: 60, depth: "none" },
      )
      .map(stripAnsi);

    expect(lines.slice(1, 3)).toEqual(["          − a", "          + b"]);
  });

  test("a running edit or write is one row, with no diff until its result", () => {
    const registry = new RendererRegistry();
    registry.registerAll(codingRenderers);
    const ctx = { width: 60, depth: "none" as const };
    const args = { path: "a.ts", oldString: "const limit = 3;", newString: "const li" };

    for (const argsStreaming of [true, false]) {
      expect(
        registry
          .render({ toolName: "edit", args, argsStreaming, running: true }, ctx)
          .map(stripAnsi),
      ).toEqual(["    edit a.ts"]);
    }
    const write = { path: "b.ts", content: "one\ntwo\n" };
    expect(registry.render({ toolName: "write", args: write }, ctx).map(stripAnsi)).toEqual([
      "    write b.ts",
    ]);

    registry.setFileProbe({ occurrences: () => 1, exists: () => false });
    expect(registry.render({ toolName: "write", args: write }, ctx).map(stripAnsi)).toEqual([
      "    write b.ts · +2 −0",
    ]);
    expect(
      registry
        .render({ toolName: "edit", args: { ...args, newString: "const limit = 5;" } }, ctx)
        .map(stripAnsi),
    ).toEqual(["    edit a.ts · +1 −1"]);
  });

  test("live counts climb as edit arguments stream and never guess", () => {
    const files: Record<string, string> = {
      "a.ts": "one\ntwo\nthree\nfour\n",
      "dup.ts": "x\nx\n",
    };
    const probe = {
      occurrences: (path: string, text: string) => {
        const content = files[path];
        return content === undefined ? undefined : content.split(text).length - 1;
      },
      exists: (path: string) => path in files,
    };
    const counts = (args: unknown, argsStreaming = true, toolName = "edit") =>
      liveLineCounts({ toolName, args, argsStreaming }, probe);
    const edit = (oldString?: string, newString?: string) => ({
      path: "a.ts",
      edits: [
        {
          ...(oldString !== undefined ? { oldString } : {}),
          ...(newString !== undefined ? { newString } : {}),
        },
      ],
    });

    // oldString may still be growing until newString starts.
    expect(counts(edit("two\nthr"))).toBeUndefined();
    expect(counts(edit("two\nthree", ""))).toEqual({ added: 0, removed: 0 });
    // A row matching the old row is context, and a half-written one that still could be waits.
    expect(counts(edit("two\nthree", "two\nth"))).toEqual({ added: 0, removed: 0 });
    expect(counts(edit("two\nthree", "two\nTHREE\nnew"))).toEqual({ added: 2, removed: 0 });
    // Removed rows and the common suffix are known only once the call is complete.
    expect(counts(edit("two\nthree", "two\nTHREE\nnew"), false)).toEqual({
      added: 2,
      removed: 1,
    });
    expect(counts(edit("two\nthree", "three"), false)).toEqual({ added: 0, removed: 1 });

    expect(counts(edit("missing", "x"), false)).toBeUndefined();
    expect(counts({ path: "dup.ts", edits: [{ oldString: "x", newString: "y" }] }, false)).toBe(
      undefined,
    );
    expect(
      counts(
        { path: "dup.ts", edits: [{ oldString: "x", newString: "y", replaceAll: true }] },
        false,
      ),
    ).toEqual({ added: 2, removed: 2 });

    // An earlier edit is complete once the next one has begun; the call sums them.
    expect(
      counts({
        path: "a.ts",
        edits: [
          { oldString: "one", newString: "ONE" },
          { oldString: "four", newString: "four\nfive\nsi" },
        ],
      }),
    ).toEqual({ added: 3, removed: 1 });
    expect(counts({ path: "a.ts", oldString: "one", newString: "1" }, false)).toEqual({
      added: 1,
      removed: 1,
    });

    expect(counts({ path: "new.ts", content: "a\nb\nc" }, true, "write")).toEqual({
      added: 3,
      removed: 0,
    });
    expect(counts({ path: "new.ts", content: "a\nb\n" }, true, "write")).toEqual({
      added: 2,
      removed: 0,
    });
    // Overwriting has an unknown removal count until the tool's diff arrives.
    expect(counts({ path: "a.ts", content: "a" }, true, "write")).toBeUndefined();
    expect(liveLineCounts({ toolName: "edit", args: edit("one", "1") }, undefined)).toBeUndefined();
  });

  for (const stopReason of ["aborted", "error"] as const) {
    test(`a call still streaming when the reply ends ${stopReason} leaves no row behind`, () => {
      const { app } = harness();
      app.handleEvent({ type: "agent_start" });
      const message = {
        ...assistant(""),
        content: [{ type: "toolCall" as const, id: "e1", name: "edit", arguments: { edits: [] } }],
      };
      app.handleEvent({
        type: "message_update",
        message,
        delta: { kind: "toolcall_delta", contentIndex: 0, argsFragment: "{" },
      } as AgentEvent);
      expect(app.renderBottom().map(stripAnsi)).toContain("    › edit");

      app.handleEvent({ type: "message_end", message: { ...message, stopReason } });
      app.handleEvent({ type: "agent_end", messages: [], reason: stopReason });
      app.handleEvent({ type: "agent_start" });
      expect(app.renderBottom().map(stripAnsi)).not.toContain("    › edit");
      expect(app.renderTranscript().map(stripAnsi)).not.toContain("    › edit");
    });
  }

  test("a running edit commits in place as its completed row", () => {
    const { app } = harness();
    app.registry.setFileProbe({ occurrences: () => 1, exists: () => true });
    app.handleEvent({ type: "message_end", message: assistant("Editing.") });
    const args = { path: "a.ts", edits: [{ oldString: "a", newString: "b\nc" }] };
    app.handleEvent({
      type: "message_update",
      message: {
        ...assistant(""),
        content: [{ type: "toolCall", id: "e1", name: "edit", arguments: args }],
      },
      delta: { kind: "toolcall_end", contentIndex: 0, toolCallId: "e1" },
    } as AgentEvent);
    app.handleEvent({ type: "tool_execution_start", toolCallId: "e1", toolName: "edit", args });
    const above = (rows: string[]) =>
      rows.slice(
        0,
        rows.findIndex((row) => row.startsWith("  ─")),
      );
    expect(above(app.renderScreen().map(stripAnsi))).toEqual([
      "  Editing.",
      "    › edit a.ts · +2 −1",
      "",
    ]);

    app.handleEvent({
      type: "tool_execution_end",
      toolCallId: "e1",
      result: {
        role: "toolResult",
        toolCallId: "e1",
        toolName: "edit",
        content: [{ type: "text", text: "Edited a.ts (1 replacement)" }],
        details: {
          occurrences: 1,
          diff: { path: "a.ts", added: 2, removed: 1, hunks: [] },
        },
        isError: false,
        timestamp: 1,
      },
    });
    expect(above(app.renderScreen().map(stripAnsi))).toEqual([
      "  Editing.",
      "    › edited a.ts · 1 replacement +2 −1",
      "",
    ]);
  });

  test("a todo call renders a plan list instead of one truncated line", () => {
    const registry = new RendererRegistry();
    registry.registerAll(codingRenderers);
    const items = [
      { content: "add the plan cell", status: "completed" },
      { content: "update the docs", status: "in_progress" },
      { content: "run the full ci pass", status: "pending" },
    ];

    const lines = registry
      .render(
        {
          toolName: "todo",
          args: { items },
          result: {
            role: "toolResult",
            toolCallId: "p",
            toolName: "todo",
            content: [{ type: "text", text: "[x] add the plan cell" }],
            details: { items },
            isError: false,
            timestamp: 1,
          },
        },
        { width: 60, depth: "none" },
      )
      .map(stripAnsi);

    expect(lines).toEqual([
      "    plan · 1/3 done",
      "    ✓ add the plan cell",
      "    ❯ update the docs",
      "    ▹ run the full ci pass",
    ]);
  });

  test("an expanded plan is not also dumped as raw result text", () => {
    const registry = new RendererRegistry();
    registry.registerAll(codingRenderers);
    const items = [{ content: "update the docs", status: "in_progress" }];
    const lines = registry
      .render(
        {
          toolName: "todo",
          args: { items },
          expanded: true,
          result: {
            role: "toolResult",
            toolCallId: "p",
            toolName: "todo",
            content: [{ type: "text", text: "[~] update the docs" }],
            details: { items },
            isError: false,
            timestamp: 1,
          },
        },
        { width: 60, depth: "none" },
      )
      .map(stripAnsi);

    expect(lines).toEqual(["    plan · 0/1 done", "    ❯ update the docs"]);
  });

  test("a plan whose arguments are still streaming renders no partial list", () => {
    const registry = new RendererRegistry();
    registry.registerAll(codingRenderers);
    // Half the list has arrived; showing it would report tasks never recorded.
    const args = { items: [{ content: "add the plan c", status: "in_progress" }] };

    const streaming = registry.render(
      { toolName: "todo", args, argsStreaming: true },
      { width: 60, depth: "none" },
    );
    expect(streaming.map(stripAnsi)).toEqual(["    plan"]);
  });

  test("a malformed plan degrades to its header rather than half a list", () => {
    const registry = new RendererRegistry();
    registry.registerAll(codingRenderers);
    const lines = registry.render(
      { toolName: "todo", args: { items: [{ content: "no status" }] } },
      { width: 60, depth: "none" },
    );
    expect(lines.map(stripAnsi)).toEqual(["    plan"]);
  });
});

describe("transcript spacing", () => {
  const completed = (app: App, id: string, toolName: string, args: unknown) => {
    app.handleEvent({ type: "tool_execution_start", toolCallId: id, toolName, args });
    app.handleEvent({
      type: "tool_execution_end",
      toolCallId: id,
      result: {
        role: "toolResult",
        toolCallId: id,
        toolName,
        content: [{ type: "text", text: "done" }],
        details: {},
        isError: false,
        timestamp: 1,
      },
    });
  };

  const ran = (app: App, id: string, command: string, output: string) => {
    app.handleEvent({
      type: "tool_execution_start",
      toolCallId: id,
      toolName: "bash",
      args: { command },
    });
    app.handleEvent({
      type: "tool_execution_end",
      toolCallId: id,
      result: {
        role: "toolResult",
        toolCallId: id,
        toolName: "bash",
        content: [{ type: "text", text: output }],
        details: { exitCode: 0, durationMs: 5 },
        isError: false,
        timestamp: 1,
      },
    });
  };

  test("consecutive commands collapse into one chronological activity group", () => {
    const { app } = harness();
    app.handleEvent({ type: "agent_start" });
    ran(app, "c1", "bun test", "270 pass\n0 fail");
    ran(app, "c2", "pwd", "");
    ran(app, "c3", "whoami", "");

    const screen = app.renderScreen().map(stripAnsi);
    expect(screen).toContain("    › Ran 3 commands");
    expect(screen.some((line) => line.includes("270 pass"))).toBe(false);
  });

  test("speech after machinery always gets a break", () => {
    const { app } = harness();
    app.handleEvent({ type: "agent_start" });
    ran(app, "c1", "pwd", "");
    app.handleEvent({ type: "message_end", message: assistant("Done — that is the cwd.") });

    const screen = app.renderScreen().map(stripAnsi);
    const cell = screen.findIndex((line) => line.includes("ran pwd"));
    expect(screen[cell + 1]).toBe("");
    expect(screen[cell + 2]).toContain("Done — that is the cwd.");
  });

  test("a subagent run has one leading blank while sibling subagents stay together", () => {
    const { app } = harness();
    completed(app, "plan", "todo", {
      items: [{ content: "Map the repository", status: "in_progress" }],
    });
    app.appendTranscript(["  Cannot switch models during a run."]);
    completed(app, "task-1", "task", {
      description: "Repository architecture map",
      prompt: "Inspect the architecture.",
    });
    completed(app, "search-1", "search", {
      query: "Core packages review",
    });

    const rows = app.renderTranscript().map(stripAnsi);
    const first = rows.findIndex((line) => line.includes("Repository architecture map"));
    const second = rows.findIndex((line) => line.includes("Core packages review"));
    expect(rows[first - 2]).toContain("Cannot switch models during a run.");
    expect(rows[first - 1]).toBe("");
    expect(rows[second - 1]).not.toBe("");
  });

  test("running subagents have the same leading blank above the composer", () => {
    const { app } = harness();
    completed(app, "plan", "todo", {
      items: [{ content: "Delegate project reviews", status: "in_progress" }],
    });
    app.handleEvent({
      type: "tool_execution_start",
      toolCallId: "task-1",
      toolName: "task",
      args: { description: "Review Mu monorepo", prompt: "Inspect Mu." },
    });
    app.handleEvent({
      type: "tool_execution_start",
      toolCallId: "task-2",
      toolName: "task",
      args: { description: "Review Songbird project", prompt: "Inspect Songbird." },
    });

    const rows = app.renderScreen().map(stripAnsi);
    const first = rows.findIndex((line) => line.includes("Review Mu monorepo"));
    const second = rows.findIndex((line) => line.includes("Review Songbird project"));
    expect(rows[first - 1]).toBe("");
    expect(rows[second - 1]).not.toBe("");
  });
});

describe("activity disclosure", () => {
  const complete = (
    app: App,
    id: string,
    toolName: string,
    args: unknown,
    output: string,
    details: unknown = {},
    isError = false,
  ) => {
    app.handleEvent({ type: "tool_execution_start", toolCallId: id, toolName, args });
    app.handleEvent({
      type: "tool_execution_end",
      toolCallId: id,
      result: {
        role: "toolResult",
        toolCallId: id,
        toolName,
        content: [{ type: "text", text: output }],
        details,
        isError,
        timestamp: 1,
      },
    });
  };

  test("groups exploration and expands a selected child with the keyboard", () => {
    const { app } = harness();
    app.handleEvent({
      type: "message_end",
      message: assistant("I’m checking the relevant files."),
    });
    complete(app, "r1", "read", { path: "a.ts" }, "a1\na2\na3\na4\na5\na6", { lines: 6 });
    complete(app, "r2", "read", { path: "b.ts" }, "b", { lines: 1 });
    complete(app, "s1", "bash", { command: "rg -n TODO packages" }, "packages/a.ts:4:TODO", {
      exitCode: 0,
    });

    expect(app.renderTranscript().map(stripAnsi)).toContain("    › Explored 2 files, 1 search");

    feed(app, "\u000f");
    expect(app.currentMode).toBe("activity");
    let review = app.renderScreen().map(stripAnsi);
    expect(review.some((line) => line.includes("checking the relevant files"))).toBe(true);
    expect(review.some((line) => line.includes("fake/fake-1"))).toBe(true);
    expect(review).not.toContain("  Activity");
    expect(app.renderScreen().join("\n")).not.toContain("\u001b[7m");
    expect(review.some((line) => line.includes("read a.ts"))).toBe(false);

    press(app, "right");
    review = app.renderScreen().map(stripAnsi);
    expect(review.some((line) => line.includes("read a.ts"))).toBe(true);
    expect(review.some((line) => line.includes("rg -n TODO packages"))).toBe(true);
    expect(review.some((line) => line.includes("    a1"))).toBe(false);
    expect(review.some((line) => line.includes("packages/a.ts:4:TODO"))).toBe(false);

    press(app, "down");
    press(app, "return");
    review = app.renderScreen().map(stripAnsi);
    expect(review).toContain("        a4");
    expect(review).toContain("      › read b.ts · 1 line");

    feed(app, "\u000f");
    expect(app.currentMode).toBe("composing");
    expect(
      app
        .renderTranscript()
        .map(stripAnsi)
        .some((line) => line.includes("    a4")),
    ).toBe(true);

    feed(app, "/collapse\r");
    expect(app.areToolOutputsExpanded).toBe(false);
    expect(app.renderTranscript().map(stripAnsi)).not.toContain("    › read a.ts · 6 lines");
  });

  test("searches the transcript and temporarily reveals collapsed content", () => {
    const { app } = harness();
    app.handleEvent({
      type: "message_end",
      message: {
        ...assistant("The visible response has no match."),
        content: [
          { type: "thinking", thinking: "private quartz thought" },
          { type: "text", text: "The visible response has no match." },
        ],
      },
    });
    complete(app, "r1", "read", { path: "a.ts" }, "hidden quartz output", { lines: 1 });
    app.appendTranscript(["  local quartz notice"]);

    expect(app.renderTranscript().map(stripAnsi).join("\n")).not.toContain("hidden quartz output");
    feed(app, "\u000f/QUARTZ\r");

    let screen = app.renderScreen().map(stripAnsi);
    expect(screen.join("\n")).toContain("search transcript");
    expect(screen.join("\n")).toContain("1/3 · n/N next/previous");
    expect(screen.find((line) => line.startsWith("❯ "))).toContain("private quartz thought");

    feed(app, "n");
    screen = app.renderScreen().map(stripAnsi);
    expect(screen.find((line) => line.startsWith("❯ "))).toContain("hidden quartz output");

    feed(app, "N");
    screen = app.renderScreen().map(stripAnsi);
    expect(screen.find((line) => line.startsWith("❯ "))).toContain("private quartz thought");

    feed(app, "n");
    press(app, "escape");
    expect(app.currentMode).toBe("activity");
    expect(app.areToolOutputsExpanded).toBe(false);
    screen = app.renderScreen().map(stripAnsi);
    expect(screen.join("\n")).not.toContain("search transcript");
    expect(screen.find((line) => line.startsWith("❯ "))).toContain("hidden quartz output");
    press(app, "escape");
    expect(app.currentMode).toBe("composing");
    expect(app.renderTranscript().map(stripAnsi).join("\n")).not.toContain("hidden quartz output");
  });

  test("reports an empty transcript search without leaving activity navigation", () => {
    const { app } = harness();
    app.handleEvent({ type: "message_end", message: assistant("alpha") });

    feed(app, "\u000f/missing\r");

    expect(app.currentMode).toBe("activity");
    expect(app.renderBottom().map(stripAnsi).join("\n")).toContain("no matches");
  });

  test("a single scripted edit opens to its command, output and diffs, and groups with native edits", () => {
    const { app } = harness({}, { depth: "truecolor" });
    const changedFiles = [
      { path: "a.ts", added: 1, removed: 1, hunks: ["@@ -1 +1 @@", "-old", "+new"] },
      { path: "b.ts", added: 5, removed: 0, hunks: [] },
      { path: "c.ts", added: 3, removed: 0, hunks: [] },
      { path: "d.ts", added: 0, removed: 2, hunks: [] },
    ];
    complete(app, "b1", "bash", { command: "python3 migrate.py" }, "done", {
      exitCode: 0,
      changedFiles,
    });
    expect(app.renderTranscript().map(stripAnsi)).toContain("    › Edited 4 files +9 −3");
    feed(app, "\u000f");
    press(app, "right");
    const expanded = app.renderScreen().map(stripAnsi).join("\n");
    expect(expanded).toContain("a.ts · +1 −1");
    expect(expanded).toContain("1 − old");
    expect(expanded).toContain("1 + new");
    const command = expanded.indexOf("ran python3 migrate.py");
    const output = expanded.indexOf("done");
    const firstDiff = expanded.indexOf("a.ts · +1 −1");
    expect(command).toBeGreaterThan(0);
    expect(output).toBeGreaterThan(command);
    expect(firstDiff).toBeGreaterThan(output);
    press(app, "left");
    press(app, "escape");
    complete(app, "e1", "edit", { path: "a.ts", edits: [] }, "ok", { diff: changedFiles[0] });
    expect(app.renderTranscript().map(stripAnsi)).toContain("    › Edited 4 files +10 −4");
  });

  test("edit groups show colored aggregate and per-file line totals", () => {
    const { app } = harness({}, { depth: "truecolor" });
    complete(app, "e1", "edit", { path: "a.ts", edits: [] }, "Edited a.ts (1 replacement)", {
      occurrences: 1,
      diff: {
        path: "a.ts",
        added: 3,
        removed: 1,
        hunks: ["@@ -1,1 +1,3 @@", "-old", "+new", "+extra", "+more"],
      },
    });
    complete(app, "e2", "write", { path: "b.ts", content: "x\ny" }, "Updated b.ts", {
      diff: { path: "b.ts", added: 1, removed: 2, hunks: [] },
    });

    const collapsed = app.renderTranscript().join("\n");
    expect(stripAnsi(collapsed)).toContain("Edited 2 files +4 −3");

    feed(app, "\u000f");
    press(app, "right");
    let expanded = app.renderScreen().map(stripAnsi).join("\n");
    expect(expanded).toContain("edited a.ts · 1 replacement +3 −1");
    expect(expanded).toContain("updated b.ts +1 −2");

    press(app, "down");
    press(app, "right");
    expanded = app.renderScreen().map(stripAnsi).join("\n");
    expect(expanded.match(/a\.ts/g)).toHaveLength(1);
    expect(expanded.match(/b\.ts/g)).toHaveLength(1);
    expect(expanded).not.toContain("Edited a.ts (1 replacement)");
    expect(expanded).toContain("          1 − old");
  });

  test("expanded group children step in under the group, and the group gets air when open", () => {
    const { app } = harness();
    complete(app, "c1", "bash", { command: "git status --short" }, "clean", { exitCode: 0 });
    complete(app, "c2", "bash", { command: "git log -1" }, "abc change", { exitCode: 0 });
    complete(app, "s1", "bash", { command: "rg -n TODO packages" }, "packages/a.ts:1:TODO", {
      exitCode: 0,
    });

    app.handleEvent({ type: "message_end", message: assistant("Clean.") });

    feed(app, "\u000f");
    let rows = app.renderScreen().map(stripAnsi);
    expect(rows[0]).toBe("    ❯ Made 1 search, ran 2 commands");

    press(app, "return");
    rows = app.renderScreen().map(stripAnsi);
    expect(rows.slice(0, 6)).toEqual([
      "    ❯ Made 1 search, ran 2 commands",
      "      › ran git status --short · ✓",
      "      › ran git log -1 · ✓",
      "      › ran rg -n TODO packages · ✓",
      "",
      "  Clean.",
    ]);
  });

  test("an explicit user shell command stays standalone and starts expanded", () => {
    const { app, commands } = harness();
    complete(app, "c1", "bash", { command: "git status --short" }, "clean", {
      exitCode: 0,
    });
    complete(app, "shell-1", "bash", { command: "pwd", userShell: true }, "/tmp", {
      exitCode: 0,
    });

    const expanded = app.renderScreen().map(stripAnsi).join("\n");
    expect(expanded).toContain("› ran git status --short");
    expect(expanded).toContain("⌄ $ pwd");
    expect(expanded).toContain("  /tmp");
    expect(expanded).not.toContain("Ran 2 commands");

    feed(app, "/collapse\r");
    expect(commands).toEqual([]);
    const collapsed = app.renderScreen().map(stripAnsi).join("\n");
    expect(collapsed).toContain("› $ pwd");
    expect(collapsed).not.toContain("  /tmp");
  });

  test("an explicit user shell result has a blank boundary on both sides", () => {
    const { app } = harness();
    app.appendTranscript(["  Keybindings"]);
    complete(app, "shell-1", "bash", { command: "ls", userShell: true }, "README.md", {
      exitCode: 0,
    });
    app.appendTranscript(["  worked for 5ms"]);

    const rows = app.renderScreen().map(stripAnsi);
    const shellIndex = rows.findIndex((line) => line.includes("$ ls"));
    const outputIndex = rows.findIndex((line) => line.includes("  README.md"));
    expect(rows[shellIndex - 2]).toBe("  Keybindings");
    expect(rows[shellIndex - 1]).toBe("");
    expect(rows[outputIndex + 1]).toBe("");
    expect(rows[outputIndex + 2]).toBe("  worked for 5ms");
  });
});

describe("transcript review scrolling", () => {
  const scroll = (app: App, direction: "up" | "down", times = 1) => {
    for (let index = 0; index < times; index++) {
      app.handleInput({ type: "scroll", direction, column: 1, row: 1 });
    }
  };
  const visible = (app: App) => app.renderFrame().transcript.map(stripAnsi);
  const longSession = (
    turns: number,
    prelude?: (app: App) => void,
    depth?: AppOptions["depth"],
  ) => {
    const { app } = harness({}, depth ? { depth } : {});
    app.setSize(60, 20);
    prelude?.(app);
    for (let turn = 0; turn < turns; turn++) {
      app.handleEvent({
        type: "message_end",
        message: {
          role: "user",
          content: [{ type: "text", text: `question ${turn}` }],
          timestamp: 1,
        },
      });
      app.handleEvent({
        type: "tool_execution_start",
        toolCallId: `r${turn}`,
        toolName: "read",
        args: { path: `f${turn}.ts` },
      });
      app.handleEvent({
        type: "tool_execution_end",
        toolCallId: `r${turn}`,
        result: {
          role: "toolResult",
          toolCallId: `r${turn}`,
          toolName: "read",
          content: [{ type: "text", text: "x" }],
          details: { lines: 1 },
          isError: false,
          timestamp: 1,
        },
      });
      app.handleEvent({ type: "message_end", message: assistant(`answer ${turn}`) });
    }
    return app;
  };

  test("review rows from the cache match a fresh layout after every kind of change", () => {
    const app = longSession(12);
    const fresh = () => {
      const view = (app as unknown as { view: Record<string, unknown> }).view;
      const cached = app.renderFrame().transcript;
      view.selectableCache = undefined;
      view.transcriptCache = undefined;
      expect(app.renderFrame().transcript).toEqual(cached);
    };
    const key = (name: string, ctrl = false) =>
      app.handleInput({ type: "key", key: { name, ctrl, alt: false, shift: false } });

    key("o", true);
    fresh();
    for (const name of ["up", "up", "return", "up", "return", "down", "down", "return", "up"]) {
      key(name);
      fresh();
    }
    // The transcript grows and an earlier row changes while review is open.
    app.handleEvent({
      type: "tool_execution_start",
      toolCallId: "late",
      toolName: "bash",
      args: { command: "echo late" },
    });
    app.handleEvent({
      type: "tool_execution_end",
      toolCallId: "late",
      result: {
        role: "toolResult",
        toolCallId: "late",
        toolName: "bash",
        content: [{ type: "text", text: "late" }],
        details: { exitCode: 0 },
        isError: false,
        timestamp: 1,
      },
    });
    fresh();
    app.handleEvent({ type: "message_end", message: assistant("a late answer") });
    fresh();
    key("up");
    fresh();
    app.setSize(48, 20);
    fresh();
    key("down");
    fresh();
  });

  test("review is one alternate screen that opens at the bottom", () => {
    const app = longSession(12);
    expect(app.renderFrame().alternate).toBeUndefined();
    feed(app, "\u000f");
    const frame = app.renderFrame();
    expect(frame.alternate).toBe(true);
    expect(frame.transcript.length + frame.managed.length).toBe(20);
    expect(visible(app).some((line) => line.includes("answer 11"))).toBe(true);
    expect(visible(app).some((line) => line.includes("❯ read f11.ts"))).toBe(true);
  });

  test("the wheel scrolls the view three rows a tick and leaves the selection alone", () => {
    const app = longSession(12);
    feed(app, "\u000f");
    const bottom = visible(app);
    scroll(app, "up");
    const scrolled = visible(app);
    expect(scrolled.slice(3)).toEqual(bottom.slice(0, -3));

    scroll(app, "up", 4);
    expect(visible(app).some((line) => line.includes("❯"))).toBe(false);

    scroll(app, "up", 100);
    expect(visible(app).some((line) => line.includes("question 0"))).toBe(true);
    scroll(app, "down", 100);
    expect(visible(app)).toEqual(bottom);
  });

  test("a key brings an off-screen selection back with the least scrolling", () => {
    const app = longSession(12);
    feed(app, "\u000f");
    scroll(app, "up", 5);
    press(app, "up");
    const rows = visible(app);
    expect(rows.at(-1)).toContain("❯ read f10.ts");

    press(app, "up");
    expect(visible(app)).toEqual(
      rows.map((line) => line.replace("❯", "›").replace(/› read f9/, "❯ read f9")),
    );
  });

  test("an in-progress plan row higher up is not taken for the selection", () => {
    const items = [{ content: "update the docs", status: "in_progress" }];
    const app = longSession(
      12,
      (app) => {
        app.handleEvent({
          type: "tool_execution_start",
          toolCallId: "p",
          toolName: "todo",
          args: { items },
        });
        app.handleEvent({
          type: "tool_execution_end",
          toolCallId: "p",
          result: {
            role: "toolResult",
            toolCallId: "p",
            toolName: "todo",
            content: [{ type: "text", text: "[~] update the docs" }],
            details: { items },
            isError: false,
            timestamp: 1,
          },
        });
      },
      "truecolor",
    );
    feed(app, "\u000f");
    scroll(app, "up", 5);
    press(app, "up");
    expect(visible(app).at(-1)).toContain("❯ read f10.ts");
  });

  test("a view on the bottom follows new rows; a scrolled view stays put", () => {
    const app = longSession(12);
    feed(app, "\u000f");
    visible(app);
    app.handleEvent({ type: "message_end", message: assistant("late answer") });
    expect(visible(app).some((line) => line.includes("late answer"))).toBe(true);

    scroll(app, "up", 2);
    const reading = visible(app);
    app.handleEvent({ type: "message_end", message: assistant("later answer") });
    expect(visible(app)).toEqual(reading);
  });

  test("the wheel does nothing outside review", () => {
    const app = longSession(3);
    const before = app.renderFrame();
    scroll(app, "up", 3);
    expect(app.renderFrame().transcript).toEqual(before.transcript);
    expect(app.editor.text).toBe("");
  });
});

describe("superseded plans", () => {
  const plan = (statuses: ("completed" | "in_progress" | "pending")[]) =>
    statuses.map((status, index) => ({ content: `task ${index + 1}`, status }));

  const record = (app: App, id: string, items: ReturnType<typeof plan>) => {
    app.handleEvent({
      type: "tool_execution_start",
      toolCallId: id,
      toolName: "todo",
      args: { items },
    });
    app.handleEvent({
      type: "tool_execution_end",
      toolCallId: id,
      result: {
        role: "toolResult",
        toolCallId: id,
        toolName: "todo",
        content: [{ type: "text", text: "[~] task 1" }],
        details: { items },
        isError: false,
        timestamp: 1,
      },
    });
  };

  test("only the newest plan stays a full list; earlier ones become one row", () => {
    const { app } = harness();
    app.handleEvent({ type: "agent_start" });
    record(app, "p1", plan(["in_progress", "pending", "pending"]));
    record(app, "p2", plan(["completed", "in_progress", "pending"]));
    record(app, "p3", plan(["completed", "completed", "in_progress"]));

    const screen = app.renderScreen().map(stripAnsi);
    expect(screen).toContain("    › plan · 0/3 · task 1");
    expect(screen).toContain("    › plan · 1/3 · task 2");
    // The disclosure marker replaces the bracket's opening glyph; its task rail still closes.
    expect(screen).toContain("    › plan · 2/3 done");
    expect(screen).toContain("      ✓ task 1");
    expect(screen).toContain("      ❯ task 3");
    // Three plans of three tasks would be twelve rows unfolded.
    expect(screen.filter((line) => line.includes("task 1"))).toHaveLength(2);
  });

  test("a superseded plan that finished reports done rather than a live task", () => {
    const { app } = harness();
    app.handleEvent({ type: "agent_start" });
    record(app, "p1", plan(["completed", "completed"]));
    record(app, "p2", plan(["completed", "completed", "in_progress"]));

    expect(app.renderScreen().map(stripAnsi)).toContain("    › plan · 2/2 done");
  });

  test("ctrl+o restores a superseded plan to its full list", () => {
    const { app } = harness();
    app.handleEvent({ type: "agent_start" });
    record(app, "p1", plan(["in_progress", "pending"]));
    record(app, "p2", plan(["completed", "in_progress"]));

    expect(app.renderScreen().map(stripAnsi)).toContain("    › plan · 0/2 · task 1");
    feed(app, "\u000f");
    feed(app, "\u001b[A");
    press(app, "return");
    feed(app, "\u000f");
    const expanded = app.renderScreen().map(stripAnsi);
    expect(expanded.filter((line) => line.includes("⌄ plan · 0/2 done"))).toHaveLength(1);
    expect(expanded.filter((line) => line.includes("task 1"))).toHaveLength(2);
  });

  test("consecutive exploration tools collapse without losing their count", () => {
    const { app } = harness();
    app.handleEvent({ type: "agent_start" });
    for (const id of ["c1", "c2"]) {
      app.handleEvent({
        type: "tool_execution_end",
        toolCallId: id,
        result: {
          role: "toolResult",
          toolCallId: id,
          toolName: "read",
          content: [{ type: "text", text: "contents" }],
          details: { lines: 4 },
          isError: false,
          timestamp: 1,
        },
      });
    }
    const screen = app.renderScreen().map(stripAnsi);
    expect(screen).toContain("    › Explored 2 files");
  });
});

describe("tool output toggle", () => {
  test("ctrl+o navigates without toggling and /collapse closes every disclosure", () => {
    const { app, commands } = harness();
    app.handleEvent({ type: "agent_start" });
    app.handleEvent({
      type: "tool_execution_start",
      toolCallId: "c1",
      toolName: "bash",
      args: { command: "bun test" },
    });
    app.handleEvent({
      type: "tool_execution_end",
      toolCallId: "c1",
      result: {
        role: "toolResult",
        toolCallId: "c1",
        toolName: "bash",
        content: [
          {
            type: "text",
            text: Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n"),
          },
        ],
        details: { exitCode: 0 },
        isError: false,
        timestamp: 1,
      },
    });
    const collapsed = app.renderScreen().map(stripAnsi).join("\n");
    expect(collapsed).not.toContain("  line 1");
    expect(collapsed).not.toContain("lines omitted");

    feed(app, "\u000f");
    expect(app.currentMode).toBe("activity");
    expect(app.areToolOutputsExpanded).toBe(false);
    press(app, "right");
    expect(app.areToolOutputsExpanded).toBe(true);
    const expanded = app.renderScreen().map(stripAnsi).join("\n");
    expect(expanded).toContain("ran bun test");
    expect(expanded).toContain("  line 6");

    feed(app, `${ESC}t`);
    expect(app.currentMode).toBe("activity");
    expect(app.areToolOutputsExpanded).toBe(false);
    expect(commands).toEqual([]);

    press(app, "right");
    expect(app.areToolOutputsExpanded).toBe(true);
    feed(app, "\u000f");
    expect(app.currentMode).toBe("composing");
    expect(app.areToolOutputsExpanded).toBe(true);

    feed(app, "/collapse\r");
    expect(app.areToolOutputsExpanded).toBe(false);
    expect(commands).toEqual([]);
    expect(app.renderScreen().map(stripAnsi).join("\n")).not.toContain("  line 6");
  });

  test("expanded tools keep the final assistant response last", () => {
    const { app } = harness();
    app.handleEvent({ type: "agent_start" });
    app.handleEvent({
      type: "message_end",
      message: { ...assistant("I’ll inspect the project first."), stopReason: "toolUse" },
    });
    app.handleEvent({
      type: "tool_execution_start",
      toolCallId: "c1",
      toolName: "bash",
      args: { command: "bun test" },
    });
    app.handleEvent({
      type: "tool_execution_end",
      toolCallId: "c1",
      result: {
        role: "toolResult",
        toolCallId: "c1",
        toolName: "bash",
        content: [{ type: "text", text: "one\ntwo" }],
        details: { exitCode: 0 },
        isError: false,
        timestamp: 1,
      },
    });
    app.handleEvent({
      type: "message_end",
      message: assistant("Done — the tests pass."),
    });

    feed(app, "\u000f");
    press(app, "right");
    feed(app, "\u000f");
    const expanded = app.renderScreen().map(stripAnsi);
    const preambleIndex = expanded.findIndex((line) => line.includes("inspect the project"));
    const toolIndex = expanded.findIndex((line) => line.includes("ran bun test"));
    const resultIndex = expanded.findIndex((line) => line.includes("  two"));
    const finalIndex = expanded.findIndex((line) => line.includes("the tests pass"));

    expect(preambleIndex).toBeGreaterThanOrEqual(0);
    expect(toolIndex).toBeGreaterThan(preambleIndex);
    expect(resultIndex).toBeGreaterThan(toolIndex);
    expect(finalIndex).toBeGreaterThan(resultIndex);
  });

  test("the expanded output stays complete and in place before the final response", () => {
    const { app } = harness();
    app.handleEvent({
      type: "tool_execution_start",
      toolCallId: "c1",
      toolName: "bash",
      args: { command: "long command" },
    });
    app.handleEvent({
      type: "tool_execution_end",
      toolCallId: "c1",
      result: {
        role: "toolResult",
        toolCallId: "c1",
        toolName: "bash",
        content: [
          {
            type: "text",
            text: Array.from({ length: 80 }, (_, index) => `line ${index + 1}`).join("\n"),
          },
        ],
        details: { exitCode: 0 },
        isError: false,
        timestamp: 1,
      },
    });
    app.handleEvent({
      type: "message_end",
      message: assistant("Done — this response stays after the expanded output."),
    });
    feed(app, "\u000f");
    press(app, "right");
    feed(app, "\u000f");
    const screen = app.renderScreen().map(stripAnsi);
    const toolIndex = screen.findIndex((line) => line.includes("ran long command"));
    const resultIndex = screen.findIndex((line) => line.includes("line 80"));
    const finalIndex = screen.findIndex((line) => line.includes("this response stays"));
    expect(toolIndex).toBeGreaterThanOrEqual(0);
    expect(resultIndex).toBeGreaterThanOrEqual(0);
    expect(resultIndex).toBeGreaterThan(toolIndex);
    expect(finalIndex).toBeGreaterThan(resultIndex);
    expect(screen.some((line) => line.includes("keeps this view bounded"))).toBe(false);
  });

  test("a resumed session restores expandable tools at their original position", () => {
    const { app } = harness();
    app.appendTranscript(["stale session"]);
    const messages: AgentMessage[] = [
      {
        role: "user",
        content: [{ type: "text", text: "explain it" }],
        timestamp: 1,
      },
      {
        ...assistant("I’ll read it first."),
        content: [
          { type: "text", text: "I’ll read it first." },
          {
            type: "toolCall",
            id: "read-1",
            name: "read",
            arguments: { path: "numpy_stock_trading.py" },
          },
        ],
        stopReason: "toolUse",
      },
      {
        role: "toolResult",
        toolCallId: "read-1",
        toolName: "read",
        content: [
          {
            type: "text",
            text: Array.from({ length: 12 }, (_, index) => `source line ${index + 1}`).join("\n"),
          },
        ],
        details: { lines: 12 },
        isError: false,
        timestamp: 2,
      },
      assistant("The explanation remains last."),
    ];

    app.replaceTranscript(messages, ["restored session"]);
    let screen = app.renderScreen().map(stripAnsi);
    expect(screen.join("\n")).not.toContain("stale session");
    expect(screen.join("\n")).not.toContain("source line 6");

    feed(app, "\u000f");
    press(app, "right");
    feed(app, "\u000f");
    screen = app.renderScreen().map(stripAnsi);
    const preambleIndex = screen.findIndex((line) => line.includes("read it first"));
    const toolIndex = screen.findIndex((line) => line.includes("read numpy_stock_trading.py"));
    const outputIndex = screen.findIndex((line) => line.includes("source line 12"));
    const finalIndex = screen.findIndex((line) => line.includes("explanation remains last"));

    expect(screen).toContain("restored session");
    expect(screen.join("\n")).toContain("source line 6");
    expect(toolIndex).toBeGreaterThan(preambleIndex);
    expect(outputIndex).toBeGreaterThan(toolIndex);
    expect(finalIndex).toBeGreaterThan(outputIndex);
  });

  test("the managed region never exceeds the terminal viewport", () => {
    const app = new App({
      width: 60,
      height: 10,
      depth: "none",
      model: "fake/fake-1",
      callbacks: {
        onSubmit: () => {},
        onAbort: () => {},
        onExit: () => {},
      },
    });
    app.handleEvent({
      type: "tool_execution_start",
      toolCallId: "c1",
      toolName: "bash",
      args: { command: "long command" },
    });
    app.handleEvent({
      type: "tool_execution_end",
      toolCallId: "c1",
      result: {
        role: "toolResult",
        toolCallId: "c1",
        toolName: "bash",
        content: [
          {
            type: "text",
            text: Array.from({ length: 80 }, (_, index) => `line ${index + 1}`).join("\n"),
          },
        ],
        details: { exitCode: 0 },
        isError: false,
        timestamp: 1,
      },
    });
    feed(app, "\u000f");
    app.handleEvent({
      type: "permission_asked",
      request: {
        id: "p1",
        toolCallId: "c2",
        toolName: "edit",
        permission: "edit",
        pattern: "{}",
        description: "Edit large.txt",
        preview: {
          kind: "text",
          lines: Array.from({ length: 20 }, (_, index) => `change ${index + 1}`),
        },
      },
    });

    const bottom = app.renderBottom().map(stripAnsi);
    expect(bottom.length).toBeLessThanOrEqual(9);
    expect(bottom.join("\n")).toContain("allow once");
    expect(bottom.at(-1)).toContain("ctrl+o");
  });
});

describe("resize", () => {
  test("renderFrame stays physical, viewport-bounded, and compatible with renderScreen", () => {
    const app = new App({
      width: 40,
      height: 6,
      depth: "none",
      model: "fake/fake-1",
      callbacks: {
        onSubmit: () => {},
        onAbort: () => {},
        onExit: () => {},
      },
    });
    app.editor.insert("one two three four five six seven eight nine ten eleven twelve");

    const frame = app.renderFrame();
    expect(frame.managed.length).toBeLessThanOrEqual(5);
    expect(frame.managed.every((row) => !row.includes("\n") && stringWidth(row) <= 40)).toBe(true);
    expect(app.renderScreen()).toEqual([...frame.transcript, ...frame.managed]);
  });

  test("the complete retained screen re-wraps to the new width", () => {
    const h = harness();
    h.app.handleEvent({
      type: "message_end",
      message: assistant(
        "A retained assistant response with enough words to wrap differently after a resize.",
      ),
    });
    h.app.editor.insert("x".repeat(120));

    h.app.setWidth(40);
    const narrow = h.app.renderScreen();
    for (const line of narrow) expect(stringWidth(line)).toBeLessThanOrEqual(40);

    h.app.setWidth(100);
    const wide = h.app.renderScreen();
    for (const line of wide) expect(stringWidth(line)).toBeLessThanOrEqual(100);
    expect(wide.length).toBeLessThan(narrow.length);
  });
});

describe("terminal safety", () => {
  async function runSafetyChild(mode: "signal" | "throw") {
    const child = Bun.spawn(
      [
        process.execPath,
        new URL("./fixtures/terminal-safety-child.ts", import.meta.url).pathname,
        mode,
      ],
      {
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    let stdout = "";
    let ready!: () => void;
    const isReady = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const stdoutDone = (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of child.stdout) {
        stdout += decoder.decode(chunk, { stream: true });
        if (stdout.includes("ready\n")) ready();
      }
      stdout += decoder.decode();
    })();

    await isReady;
    if (mode === "signal") child.kill("SIGTERM");
    const [, stderr, exitCode] = await Promise.all([
      stdoutDone,
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { stdout, stderr, exitCode };
  }

  function fakeIo(): { io: TerminalIo; written: string[] } {
    const written: string[] = [];
    return {
      written,
      io: {
        write: (data) => written.push(data),
        columns: 80,
        rows: 24,
        isTty: true,
        setRawMode: (value) => written.push(`raw:${value}`),
        onResize: () => () => {},
      },
    };
  }

  test("restore always re-shows the cursor and leaves raw mode", () => {
    const { io, written } = fakeIo();
    const terminal = new Terminal(io);
    terminal.start();
    terminal.restore();

    const output = written.join("");
    expect(output).toContain("\u001b[?25l"); // hid the cursor
    expect(output).toContain("\u001b[?25h"); // and showed it again
    expect(written).toContain("raw:true");
    expect(written).toContain("raw:false");
    // Bracketed paste is turned back off too.
    expect(output).toContain("\u001b[?2004l");
  });

  test("the alternate screen carries mouse reporting and restore turns both off", () => {
    const { io, written } = fakeIo();
    const terminal = new Terminal(io);
    terminal.start();
    terminal.setAlternateScreen(true);
    terminal.setAlternateScreen(true);
    expect(written.filter((data) => data.includes("\u001b[?1049h"))).toHaveLength(1);
    expect(written.join("")).toContain("\u001b[?1000h\u001b[?1006h");

    terminal.restore();
    const restored = written.join("");
    expect(restored.indexOf("\u001b[?1000l")).toBeLessThan(restored.indexOf("\u001b[?1049l"));
    expect(restored.indexOf("\u001b[?1049l")).toBeLessThan(restored.lastIndexOf("\u001b[?25h"));
    expect(terminal.isAlternateScreen).toBe(false);
  });

  test("restore without the alternate screen never leaves it", () => {
    const { io, written } = fakeIo();
    const terminal = new Terminal(io);
    terminal.start();
    terminal.restore();
    expect(written.join("")).not.toContain("\u001b[?1049l");
  });

  test("restore is idempotent", () => {
    const { io } = fakeIo();
    const terminal = new Terminal(io);
    terminal.start();
    terminal.restore();
    expect(() => terminal.restore()).not.toThrow();
  });

  test("an actual SIGTERM restores terminal state before exit", async () => {
    const result = await runSafetyChild("signal");

    expect(result.exitCode).not.toBe(0);
    expect(result.stdout).toContain('write:"\\u001b[<u\\u001b[>4;0m\\u001b[?2004l\\u001b[?25h"');
    expect(result.stdout).toContain("raw:false");
    expect(result.stdout).toContain("signal:SIGTERM");
  });

  test("an uncaught throw restores terminal state before exit", async () => {
    const result = await runSafetyChild("throw");

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain('write:"\\u001b[<u\\u001b[>4;0m\\u001b[?2004l\\u001b[?25h"');
    expect(result.stdout).toContain("raw:false");
    expect(result.stderr).toContain("Fatal error: Error: terminal safety fixture crash");
  });

  test("frames are wrapped in synchronized-output markers", () => {
    const { io, written } = fakeIo();
    const terminal = new Terminal(io);
    terminal.frame("hello");
    expect(written[0]).toBe("\u001b[?2026hhello\u001b[?2026l");
  });

  test("terminal titles use OSC 0 and strip injected controls", () => {
    const { io, written } = fakeIo();
    const terminal = new Terminal(io);
    terminal.setTitle("mu - project\u0007\u001b]0;injected");
    expect(written).toEqual(["\u001b]0;mu - project]0;injected\u0007"]);
  });
});

describe("full-screen renderer", () => {
  class VirtualScreen {
    readonly scrollback: string[] = [];
    lines: string[];
    private row = 0;
    private column = 0;
    // The main screen while the alternate one is shown (?1049h).
    private main: { lines: string[]; row: number; column: number } | undefined;

    constructor(private height: number) {
      this.lines = Array.from({ length: height }, () => "");
    }

    write(data: string): void {
      for (let index = 0; index < data.length; ) {
        const char = data[index] ?? "";
        if (char === ESC && data[index + 1] === "[") {
          const sequence = data.slice(index + 2);
          const commandOffset = sequence.search(/[A-Za-z]/);
          if (commandOffset < 0) {
            index += 1;
            continue;
          }
          this.control(sequence.slice(0, commandOffset), sequence[commandOffset] ?? "");
          index += commandOffset + 3;
          continue;
        }
        if (char === "\r") {
          this.column = 0;
        } else if (char === "\n") {
          this.lineFeed();
        } else {
          const line = this.lines[this.row] ?? "";
          this.lines[this.row] =
            line.slice(0, this.column) + char + line.slice(this.column + char.length);
          this.column += 1;
        }
        index += 1;
      }
    }

    private control(params: string, command: string): void {
      const count = Math.max(1, Number.parseInt(params, 10) || 1);
      if (command === "A") {
        this.row = Math.max(0, this.row - count);
      } else if (command === "B") {
        this.row = Math.min(this.height - 1, this.row + count);
      } else if (command === "G") {
        this.column = count - 1;
      } else if (command === "H") {
        const [row = 1, column = 1] = params.split(";").map((part) => Number(part) || 1);
        this.row = row - 1;
        this.column = column - 1;
      } else if (params === "?1049" && command === "h" && !this.main) {
        this.main = { lines: this.lines, row: this.row, column: this.column };
        this.lines = Array.from({ length: this.height }, () => "");
        this.row = 0;
        this.column = 0;
      } else if (params === "?1049" && command === "l" && this.main) {
        ({ lines: this.lines, row: this.row, column: this.column } = this.main);
        this.main = undefined;
      } else if (command === "K") {
        this.lines[this.row] = "";
      } else if (command === "J") {
        if (params === "3") {
          this.scrollback.length = 0;
        } else if (params === "2") {
          this.lines.fill("");
        } else {
          for (let row = this.row; row < this.height; row++) this.lines[row] = "";
        }
      }
    }

    private lineFeed(): void {
      if (this.row < this.height - 1) {
        this.row += 1;
        return;
      }
      const top = this.lines.shift() ?? "";
      if (!this.main) this.scrollback.push(top);
      this.lines.push("");
    }

    get alternate(): boolean {
      return this.main !== undefined;
    }

    get cursor(): { row: number; column: number } {
      return { row: this.row, column: this.column };
    }
  }

  test("the hidden cursor waits at the composer caret, and every paint starts from the bottom", () => {
    const screen = new VirtualScreen(8);
    const terminal = new Terminal({
      write: (data) => screen.write(data),
      columns: 40,
      rows: 8,
      isTty: true,
    });
    const renderer = new FullScreenRenderer(terminal, 0);
    const caret = (text: string) => `  > ${text}${BLOCK_CURSOR_ON} ${BLOCK_CURSOR_OFF}`;
    const frames: RenderFrame[] = [
      { transcript: ["one"], managed: [caret("日本"), "footer"], dirtyFrom: 1 },
      { transcript: ["one"], managed: [caret("日本語"), "footer"], dirtyFrom: 1 },
      { transcript: ["one", "two"], managed: [caret("x"), "footer"], dirtyFrom: 1 },
      { transcript: ["one", "two"], managed: [caret("x"), "line", "footer"], dirtyFrom: 2 },
      { transcript: ["one", "two"], managed: ["working", "footer"], dirtyFrom: 2 },
      { transcript: ["one", "two", "three"], managed: [caret(""), "footer"], dirtyFrom: 2 },
    ];
    for (const frame of frames) {
      renderer.renderNow(frame);
      const rows = [...frame.transcript, ...frame.managed].map((row) => stripAnsi(row).trimEnd());
      expect(screen.lines.slice(0, rows.length).map((row) => row.trimEnd())).toEqual(rows);
      const caretRow = frame.managed.findIndex((row) => row.includes(BLOCK_CURSOR_ON));
      const bottom = rows.length - 1;
      expect(screen.cursor).toEqual(
        caretRow < 0
          ? { row: bottom, column: rows[bottom]?.length ?? 0 }
          : {
              row: frame.transcript.length + caretRow,
              column: stringWidth(
                (frame.managed[caretRow] as string).split(BLOCK_CURSOR_ON)[0] as string,
              ),
            },
      );
    }
    renderer.renderNow({ transcript: ["one"], managed: [caret("ab"), "footer"], dirtyFrom: 0 });
    terminal.write("\r\nafter");
    expect(screen.lines.slice(0, 3).map((row) => row.trimEnd())).toEqual([
      "one",
      "  > ab",
      "footer",
    ]);
    expect(screen.lines[3]).toBe("after");
  });

  test("leaving the terminal moves the parked cursor back to the end of the frame", () => {
    const screen = new VirtualScreen(8);
    const terminal = new Terminal({
      write: (data) => screen.write(data),
      columns: 40,
      rows: 8,
      isTty: true,
    });
    terminal.start();
    new FullScreenRenderer(terminal, 0).renderNow({
      transcript: [],
      managed: [`> a${BLOCK_CURSOR_ON} ${BLOCK_CURSOR_OFF}`, "status"],
      dirtyFrom: 0,
    });
    expect(screen.cursor).toEqual({ row: 0, column: 3 });
    terminal.restore();
    expect(screen.cursor).toEqual({ row: 1, column: 6 });
  });

  function setup() {
    const written: string[] = [];
    const terminal = new Terminal({
      write: (data) => written.push(data),
      columns: 80,
      rows: 24,
      isTty: true,
    });
    return { written, renderer: new FullScreenRenderer(terminal, 0) };
  }

  test("identical frames are not repainted", async () => {
    const { written, renderer } = setup();
    renderer.renderNow(physicalFrame(["a", "b"]));
    const after = written.length;
    renderer.renderNow(physicalFrame(["a", "b"]));
    expect(written.length).toBe(after);
  });

  test("a managed-only update does not scan a stable transcript", () => {
    const { written, renderer } = setup();
    let transcriptReads = 0;
    const rows = Array.from({ length: 9_000 }, (_, index) => `history ${index}`);
    const transcript = new Proxy(rows, {
      get(target, property, receiver) {
        if (typeof property === "string" && /^\d+$/.test(property)) transcriptReads++;
        return Reflect.get(target, property, receiver);
      },
    });
    renderer.renderNow({ transcript, managed: ["composer a"], dirtyFrom: transcript.length });
    transcriptReads = 0;
    const after = written.length;

    renderer.renderNow({ transcript, managed: ["composer b"], dirtyFrom: transcript.length });

    expect(transcriptReads).toBe(0);
    expect(written.length).toBe(after + 1);
    expect(written.at(-1)).toContain("composer b");
  });

  test("an appended transcript replaces the old managed tail without duplication", () => {
    const screen = new VirtualScreen(8);
    const terminal = new Terminal({
      write: (data) => screen.write(data),
      columns: 80,
      rows: 8,
      isTty: true,
    });
    const renderer = new FullScreenRenderer(terminal, 0);
    renderer.renderNow({ transcript: ["history"], managed: ["draft"], dirtyFrom: 1 });
    renderer.renderNow({
      transcript: ["history", "committed"],
      managed: ["composer"],
      dirtyFrom: 2,
    });

    const rendered = [...screen.scrollback, ...screen.lines];
    expect(rendered.filter((row) => row === "history")).toHaveLength(1);
    expect(rendered.filter((row) => row === "committed")).toHaveLength(1);
    expect(rendered.filter((row) => row === "composer")).toHaveLength(1);
    expect(rendered).not.toContain("draft");
  });

  test("a changed frame repaints", async () => {
    const { written, renderer } = setup();
    renderer.renderNow(physicalFrame(["a"]));
    const after = written.length;
    renderer.renderNow(physicalFrame(["b"]));
    expect(written.length).toBeGreaterThan(after);
  });

  test("embedded newlines are counted as physical screen rows", () => {
    const { written, renderer } = setup();
    renderer.renderNow(physicalFrame(["first\nsecond", "third"]));
    expect(renderer.lineCount).toBe(3);

    renderer.renderNow(physicalFrame(["replacement"]));
    expect(renderer.lineCount).toBe(1);
    expect(written.at(-1)).toBe(`${ESC}[?2026h\r${ESC}[2A${ESC}[Jreplacement${ESC}[?2026l`);
  });

  function virtualSetup(height: number) {
    const screen = new VirtualScreen(height);
    const written: string[] = [];
    const io: TerminalIo = {
      write: (data) => {
        written.push(data);
        screen.write(data);
      },
      columns: 80,
      rows: height,
      isTty: true,
    };
    const renderer = new FullScreenRenderer(new Terminal(io), 0);
    const replays = () => written.filter((data) => data.includes(`${ESC}[2J`)).length;
    return { screen, io, renderer, replays };
  }

  // What is on screen must be the frame's bottom rows, with any rows a shrink
  // left behind blank.
  function expectScreenShows(screen: VirtualScreen, frame: RenderFrame) {
    const rows = [...frame.transcript, ...frame.managed].map(stripAnsi);
    const visible = [...screen.lines];
    while (visible.length > 0 && visible.at(-1) === "") visible.pop();
    expect(visible).toEqual(rows.slice(rows.length - visible.length));
    expect(visible.length).toBeGreaterThan(0);
  }

  test("a frame of the same height rewrites only the rows that changed", () => {
    const { screen, io, renderer, replays } = virtualSetup(8);
    const history = Array.from({ length: 20 }, (_, index) => `history ${index}`);
    const managed = ["tool row", "status 0", "╭──────╮", "│ ❯    │", "╰──────╯", "footer"];
    renderer.renderNow({ transcript: history, managed, dirtyFrom: 0 });
    let bytes = 0;
    const write = io.write;
    io.write = (data) => {
      bytes += data.length;
      write(data);
    };

    const ticked = { transcript: history, managed: managed.with(1, "status 1"), dirtyFrom: 20 };
    renderer.renderNow(ticked);
    expectScreenShows(screen, ticked);
    expect(bytes).toBeLessThan(60);

    // Several separate rows, a row that got shorter, and then growth afterwards.
    let seed = 7;
    const random = (limit: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % limit;
    };
    let current = ticked.managed;
    for (let step = 0; step < 200; step++) {
      const next = current.map((row) => (random(3) === 0 ? "x".repeat(random(12)) + step : row));
      const frame = { transcript: history, managed: next, dirtyFrom: 20 };
      renderer.renderNow(frame);
      const rows = [...history, ...next];
      expect(screen.lines).toEqual(rows.slice(rows.length - 8));
      current = next;
    }
    const grown = { transcript: history, managed: [...current, "one more"], dirtyFrom: 20 };
    renderer.renderNow(grown);
    expectScreenShows(screen, grown);
    expect(replays()).toBe(1);
  });

  test("a frame shrinking inside the viewport clears its leftover rows in place", () => {
    const { screen, renderer, replays } = virtualSetup(8);
    const history = Array.from({ length: 20 }, (_, index) => `history ${index}`);
    renderer.renderNow({
      transcript: history,
      managed: ["tool", "out 1", "out 2", "out 3", "composer"],
      dirtyFrom: 0,
    });
    const scrollback = [...screen.scrollback];

    const shrunk = { transcript: history, managed: ["tool done", "composer"], dirtyFrom: 20 };
    renderer.renderNow(shrunk);

    expect(replays()).toBe(1);
    expect(screen.scrollback).toEqual(scrollback);
    expect(screen.lines).toEqual([
      "history 17",
      "history 18",
      "history 19",
      "tool done",
      "composer",
      "",
      "",
      "",
    ]);
    expectScreenShows(screen, shrunk);
  });

  test("the viewport top survives a shrink, so later changes and growth land correctly", () => {
    const { screen, renderer, replays } = virtualSetup(8);
    const rows = (count: number, mark = "") =>
      Array.from({ length: count }, (_, index) => `row ${index}${index >= 24 ? mark : ""}`);
    renderer.renderNow(physicalFrame(rows(30)));
    // Top is row 22; a shrink to 26 rows leaves it there.
    renderer.renderNow(physicalFrame(rows(26)));
    // Row 24 is visible only because the top did not move to 18.
    const changed = physicalFrame(rows(26, " changed"));
    renderer.renderNow(changed);
    expectScreenShows(screen, changed);
    const grown = physicalFrame(rows(34, " changed"));
    renderer.renderNow(grown);
    expectScreenShows(screen, grown);
    expect(replays()).toBe(1);

    // Rows 22–25 are now in scrollback; changing one needs a replay.
    renderer.renderNow(physicalFrame(rows(34)));
    expect(replays()).toBe(2);
  });

  test("a shrink larger than the screen, or one removing visible history, replays", () => {
    const { screen, renderer, replays } = virtualSetup(8);
    const rows = (count: number) => Array.from({ length: count }, (_, index) => `row ${index}`);
    renderer.renderNow(physicalFrame(rows(30)));
    renderer.renderNow(physicalFrame(rows(21)));
    expect(replays()).toBe(2);
    const short = physicalFrame(rows(10));
    renderer.renderNow(short);
    expect(replays()).toBe(3);
    expectScreenShows(screen, short);
  });

  test("a scripted session never clears and replays the screen after its first frame", () => {
    const { app } = harness();
    const { screen, renderer, replays } = virtualSetup(24);
    const paint = () => {
      const frame = app.renderFrame();
      renderer.renderNow(frame);
      expectScreenShows(screen, frame);
    };
    const toolEnd = (id: string, toolName: string, text: string, details: unknown) => ({
      type: "tool_execution_end" as const,
      toolCallId: id,
      result: {
        role: "toolResult" as const,
        toolCallId: id,
        toolName,
        content: [{ type: "text" as const, text }],
        details,
        isError: false,
        timestamp: 1,
      },
    });
    paint();
    for (let turn = 0; turn < 4; turn++) {
      app.handleEvent({ type: "agent_start" });
      app.handleEvent({
        type: "message_end",
        message: { role: "user", content: [{ type: "text", text: `step ${turn}` }], timestamp: 1 },
      });
      paint();
      app.handleEvent({ type: "message_start", message: assistant("") });
      for (const word of "I will run the tests and read the config first.".split(" ")) {
        app.handleEvent({
          type: "message_update",
          message: assistant(""),
          delta: { kind: "text_delta", text: `${word} `, contentIndex: 0 },
        } as AgentEvent);
        paint();
      }
      app.handleEvent({
        type: "message_end",
        message: {
          ...assistant("I will run the tests and read the config first."),
          stopReason: "toolUse",
        },
      });
      paint();
      if (turn === 1) {
        app.handleEvent({
          type: "tool_execution_start",
          toolCallId: "bg",
          toolName: "bash",
          args: { command: "bun run ci", run_in_background: true },
        });
        app.handleEvent({
          type: "task_started",
          taskId: "task_1",
          command: "bun run ci",
          background: true,
        });
        app.handleEvent(
          toolEnd("bg", "bash", "Started task_1 in the background.", {
            taskId: "task_1",
            command: "bun run ci",
            background: true,
          }),
        );
      }
      app.handleEvent({
        type: "tool_execution_start",
        toolCallId: `t${turn}`,
        toolName: "bash",
        args: { command: "bun test" },
      });
      paint();
      for (const chunk of ["ok 1\n", "\n", "ok 2\nok 3\n", "ok 4\n"]) {
        app.handleEvent({
          type: "tool_execution_update",
          toolCallId: `t${turn}`,
          partial: [{ type: "text", text: chunk }],
        });
        if (turn >= 1) app.handleEvent({ type: "task_output", taskId: "task_1", chunk });
        paint();
      }
      app.handleEvent(toolEnd(`t${turn}`, "bash", "ok 1\nok 2\nok 3\nok 4", { exitCode: 0 }));
      paint();
      if (turn === 3) {
        app.handleEvent({ type: "task_exited", taskId: "task_1", exitCode: 0, status: "exited" });
        paint();
      }
      app.handleEvent({ type: "message_end", message: assistant(`Done with step ${turn}.`) });
      app.handleEvent({ type: "agent_end", reason: "done" } as AgentEvent);
      paint();
    }

    expect(screen.scrollback.length).toBeGreaterThan(0);
    expect(replays()).toBe(1);
  });

  test("a terminal resize forces a complete replay", () => {
    const written: string[] = [];
    const io: TerminalIo = {
      write: (data) => written.push(data),
      columns: 80,
      rows: 24,
      isTty: true,
    };
    const renderer = new FullScreenRenderer(new Terminal(io), 0);
    const frame = physicalFrame(["history", "composer"]);
    renderer.renderNow(frame);
    io.columns = 40;

    renderer.renderNow(frame);

    expect(written.at(-1)).toContain(`${ESC}[2J${ESC}[H${ESC}[3J`);
  });

  test("tool expansion replaces its original row and keeps the final response after it", () => {
    const screen = new VirtualScreen(8);
    const terminal = new Terminal({
      write: (data) => screen.write(data),
      columns: 80,
      rows: 8,
      isTty: true,
    });
    const renderer = new FullScreenRenderer(terminal, 0);
    renderer.renderNow(
      physicalFrame(["user", "tool compact", "final response", "rule", "composer"]),
    );

    const expanded = [
      "user",
      "tool",
      ...Array.from({ length: 6 }, (_, index) => `output ${index + 1}`),
      "final response",
      "rule",
      "composer",
    ];
    renderer.renderNow(physicalFrame(expanded));
    const rendered = [...screen.scrollback, ...screen.lines];
    expect(rendered).not.toContain("tool compact");
    expect(rendered.indexOf("output 6")).toBeLessThan(rendered.indexOf("final response"));
    expect(rendered.slice(-3)).toEqual(["final response", "rule", "composer"]);
  });

  test("review draws on the alternate screen and leaves the main screen and scrollback as they were", () => {
    const { app } = harness();
    app.setSize(60, 12);
    const screen = new VirtualScreen(12);
    const writes: string[] = [];
    const renderer = new FullScreenRenderer(
      new Terminal({
        write: (data) => {
          writes.push(data);
          screen.write(data);
        },
        columns: 60,
        rows: 12,
        isTty: true,
      }),
      0,
    );
    for (let turn = 0; turn < 8; turn++) {
      app.handleEvent({ type: "message_end", message: assistant(`answer ${turn}`) });
    }
    renderer.renderNow(app.renderFrame());
    const scrollback = [...screen.scrollback];
    const lines = [...screen.lines];
    expect(scrollback.length).toBeGreaterThan(0);

    feed(app, "\u000f");
    renderer.renderNow(app.renderFrame());
    expect(screen.alternate).toBe(true);
    expect(screen.lines.some((line) => line.includes("answer 7"))).toBe(true);
    app.handleInput({ type: "scroll", direction: "up", column: 1, row: 1 });
    renderer.renderNow(app.renderFrame());
    expect(screen.scrollback).toEqual(scrollback);

    writes.length = 0;
    feed(app, "\u000f");
    renderer.renderNow(app.renderFrame());
    expect(screen.alternate).toBe(false);
    expect(screen.scrollback).toEqual(scrollback);
    expect(screen.lines).toEqual(lines);
    expect(writes.join("")).not.toContain("\u001b[3J");
  });

  test("repeated long tool expansion never overlays or duplicates the final response", () => {
    const { app } = harness();
    const screen = new VirtualScreen(24);
    const renderer = new FullScreenRenderer(
      new Terminal({
        write: (data) => screen.write(data),
        columns: 60,
        rows: 24,
        isTty: true,
      }),
      0,
    );
    app.handleEvent({ type: "agent_start" });
    app.handleEvent({
      type: "message_end",
      message: { ...assistant("I’ll read the implementation."), stopReason: "toolUse" },
    });
    app.handleEvent({
      type: "tool_execution_start",
      toolCallId: "read-1",
      toolName: "read",
      args: { path: "numpy_stock_trading.py" },
    });
    app.handleEvent({
      type: "tool_execution_end",
      toolCallId: "read-1",
      result: {
        role: "toolResult",
        toolCallId: "read-1",
        toolName: "read",
        content: [
          {
            type: "text",
            text: Array.from({ length: 98 }, (_, index) => `${index + 1} code line`).join("\n"),
          },
        ],
        details: { lines: 98 },
        isError: false,
        timestamp: 1,
      },
    });
    app.handleEvent({
      type: "message_end",
      message: assistant(
        `${Array.from({ length: 30 }, (_, index) => `Explanation ${index + 1}`).join("\n")}\nFINAL LIMITATIONS`,
      ),
    });

    renderer.renderNow(app.renderFrame());
    for (let index = 0; index < 3; index++) {
      feed(app, "\u000f");
      press(app, "right");
      renderer.renderNow(app.renderFrame());
      feed(app, "\u000f");
      renderer.renderNow(app.renderFrame());
    }

    const rendered = [...screen.scrollback, ...screen.lines].join("\n");
    expect(rendered).not.toContain("expanded turn");
    expect(rendered.match(/LIMITATIONS/g)).toHaveLength(1);
    expect(rendered.indexOf("98 code line")).toBeLessThan(rendered.indexOf("LIMITATIONS"));
  });

  test("throttled renders coalesce into one paint", async () => {
    const written: string[] = [];
    const terminal = new Terminal({
      write: (data) => written.push(data),
      columns: 80,
      rows: 24,
      isTty: true,
    });
    const renderer = new FullScreenRenderer(terminal, 10);
    renderer.render(physicalFrame(["1"]));
    renderer.render(physicalFrame(["2"]));
    renderer.render(physicalFrame(["3"]));
    expect(written.length).toBe(0);
    await Bun.sleep(25);
    expect(written.length).toBe(1);
    expect(written[0]).toContain("3");
  });

  test("requested renders defer expensive frame production until after coalescing", async () => {
    const written: string[] = [];
    const terminal = new Terminal({
      write: (data) => written.push(data),
      columns: 80,
      rows: 24,
      isTty: true,
    });
    const renderer = new FullScreenRenderer(terminal, 10);
    let produced = 0;
    renderer.requestRender(() => {
      produced++;
      return physicalFrame(["discarded"]);
    });
    renderer.requestRender(() => {
      produced++;
      return physicalFrame(["latest"]);
    });

    expect(produced).toBe(0);
    await Bun.sleep(25);
    expect(produced).toBe(1);
    expect(written).toHaveLength(1);
    expect(written[0]).toContain("latest");
    expect(written[0]).not.toContain("discarded");
  });

  test("an immediate input frame cancels a pending throttled frame", async () => {
    const written: string[] = [];
    const terminal = new Terminal({
      write: (data) => written.push(data),
      columns: 80,
      rows: 24,
      isTty: true,
    });
    const renderer = new FullScreenRenderer(terminal, 10);
    renderer.requestRender(() => physicalFrame(["stale stream"]));
    renderer.renderNow(physicalFrame(["typed input"]));

    expect(written).toHaveLength(1);
    expect(written[0]).toContain("typed input");
    await Bun.sleep(25);
    expect(written).toHaveLength(1);
    expect(written[0]).not.toContain("stale stream");
  });
});

describe("@-file mention popup", () => {
  function mentionHarness() {
    const files = ["src/api/client.ts", "src/api/server.ts", "README.md"];
    const submitted: string[] = [];
    const app = new App({
      width: 60,
      depth: "none",
      model: "fake/fake-1",
      callbacks: {
        onSubmit: (text) => void submitted.push(text),
        onAbort: () => {},
        onExit: () => {},
        onMentionQuery: (query) =>
          files.filter((f) => f.includes(query)).map((label) => ({ label })),
      },
    });
    return { app, submitted };
  }

  test("@ opens the popup and lists files", () => {
    const { app } = mentionHarness();
    feed(app, "@");
    expect(app.currentMode).toBe("mention");
    expect(app.renderBottom().map(stripAnsi).join("\n")).toContain("src/api/client.ts");
  });

  test("typing filters the list", () => {
    const { app } = mentionHarness();
    feed(app, "@server");
    const rendered = app.renderBottom().map(stripAnsi).join("\n");
    expect(rendered).toContain("src/api/server.ts");
    expect(rendered).not.toContain("README.md");
  });

  test("enter completes the path into the composer without submitting", () => {
    const { app, submitted } = mentionHarness();
    feed(app, "look at @server");
    app.handleInput({
      type: "key",
      key: { name: "return", ctrl: false, alt: false, shift: false },
    });

    expect(submitted).toEqual([]);
    expect(app.editor.text).toBe("look at src/api/server.ts ");
    expect(app.currentMode).toBe("composing");
  });

  test("escape closes the popup and leaves the text alone", () => {
    const { app } = mentionHarness();
    feed(app, "@ser");
    app.handleInput({
      type: "key",
      key: { name: "escape", ctrl: false, alt: false, shift: false },
    });
    expect(app.currentMode).toBe("composing");
    expect(app.editor.text).toBe("@ser");
  });

  test("tab opens a folder and enter mentions one", () => {
    const queries: string[] = [];
    const app = new App({
      width: 60,
      depth: "none",
      model: "fake/fake-1",
      callbacks: {
        onSubmit: () => {},
        onAbort: () => {},
        onExit: () => {},
        onMentionQuery: (query) => {
          queries.push(query);
          return query === "config/"
            ? [{ label: "config/.env" }]
            : [{ label: "config/" }, { label: "README.md" }];
        },
      },
    });
    feed(app, "see @con");
    app.handleInput({ type: "key", key: { name: "tab", ctrl: false, alt: false, shift: false } });
    expect(app.editor.text).toBe("see @config/");
    expect(app.currentMode).toBe("mention");
    expect(queries.at(-1)).toBe("config/");
    app.handleInput({
      type: "key",
      key: { name: "return", ctrl: false, alt: false, shift: false },
    });
    expect(app.editor.text).toBe("see config/.env ");
    expect(app.currentMode).toBe("composing");

    feed(app, "and @con");
    app.handleInput({
      type: "key",
      key: { name: "return", ctrl: false, alt: false, shift: false },
    });
    expect(app.editor.text).toBe("see config/.env and config/ ");
    expect(app.currentMode).toBe("composing");
  });

  test("refreshMentionList re-queries only while the popup is open", () => {
    let calls = 0;
    const app = new App({
      width: 60,
      depth: "none",
      model: "fake/fake-1",
      callbacks: {
        onSubmit: () => {},
        onAbort: () => {},
        onExit: () => {},
        onMentionQuery: () => {
          calls++;
          return [{ label: calls > 1 ? "loaded.ts" : "early.ts" }];
        },
      },
    });
    app.refreshMentionList();
    expect(calls).toBe(0);
    feed(app, "@");
    app.refreshMentionList();
    expect(app.renderBottom().map(stripAnsi).join("\n")).toContain("loaded.ts");
  });

  test("a space closes the popup — @ was not a mention after all", () => {
    const { app } = mentionHarness();
    feed(app, "@ ");
    expect(app.currentMode).toBe("composing");
  });
});

describe("selection pickers (/model, /resume)", () => {
  test("a picker lists options and returns the chosen one", () => {
    const chosen: string[] = [];
    const h = harness();
    h.app.openPicker({
      title: "select a model",
      items: [
        { label: "anthropic/claude-opus-5", description: "most capable" },
        { label: "openai/gpt-5.1" },
      ],
      onChoose: (label) => chosen.push(label),
    });

    expect(h.app.currentMode).toBe("picker");
    const rendered = h.app.renderBottom().map(stripAnsi).join("\n");
    expect(rendered).toContain("select a model");
    expect(rendered).toContain("anthropic/claude-opus-5");

    h.app.handleInput({
      type: "key",
      key: { name: "down", ctrl: false, alt: false, shift: false },
    });
    h.app.handleInput({
      type: "key",
      key: { name: "return", ctrl: false, alt: false, shift: false },
    });

    expect(chosen).toEqual(["openai/gpt-5.1"]);
    expect(h.app.currentMode).toBe("composing");
  });

  test("a picker opens on its selected item", () => {
    const chosen: string[] = [];
    const h = harness();
    h.app.openPicker({
      title: "thinking for gpt-6.1-sol",
      items: [{ label: "low" }, { label: "medium" }, { label: "high", description: "current" }],
      selected: "high",
      onChoose: (label) => chosen.push(label),
    });
    expect(h.app.renderBottom().map(stripAnsi).join("\n")).toContain("❯ high · current");
    h.app.handleInput({
      type: "key",
      key: { name: "return", ctrl: false, alt: false, shift: false },
    });
    expect(chosen).toEqual(["high"]);
  });

  test("a toggle picker cycles with space or enter, stays open, and escape closes it", () => {
    const h = harness();
    const toggled: string[] = [];
    let closed = false;
    h.app.openPicker({
      title: "turn skills on or off",
      filterable: true,
      items: [{ label: "pdf" }, { label: "docx" }],
      onChoose: () => {},
      onToggle: (value) => toggled.push(value),
      onCancel: () => {
        closed = true;
      },
    });
    feed(h.app, "doc");
    press(h.app, "space");
    press(h.app, "return");
    expect(toggled).toEqual(["docx", "docx"]);
    expect(h.app.currentMode).toBe("picker");
    expect(h.app.renderBottom().map(stripAnsi).join("\n")).toContain("turn skills on or off · doc");
    press(h.app, "escape");
    expect(closed).toBe(true);
    expect(h.app.currentMode).toBe("composing");
  });

  test("an open picker can refresh without losing its filter or selection", () => {
    const h = harness();
    const chosen: string[] = [];
    const picker = {
      title: "select a model · refreshing",
      filterable: true,
      items: [{ label: "openai/gpt-5.1" }, { label: "openai/gpt-5.2" }],
      onChoose: (value: string) => chosen.push(value),
    };
    h.app.openPicker(picker);
    feed(h.app, "openai");
    press(h.app, "down");

    expect(
      h.app.updatePicker(picker, {
        title: "select a model · 3 available",
        items: [
          { label: "openai/gpt-5.1" },
          { label: "openai/gpt-5.2" },
          { label: "openai/gpt-5.3" },
        ],
      }),
    ).toBe(true);

    const rendered = h.app.renderBottom().map(stripAnsi).join("\n");
    expect(rendered).toContain("select a model · 3 available · openai");
    press(h.app, "return");
    expect(chosen).toEqual(["openai/gpt-5.2"]);
    expect(h.app.currentMode).toBe("composing");
  });

  test("a picker can display a friendly label while returning an opaque value", () => {
    const chosen: string[] = [];
    const h = harness();
    h.app.openPicker({
      title: "resume a session",
      items: [{ label: "fix the login flow", value: "sms3cabdw" }],
      onChoose: (value) => chosen.push(value),
    });

    expect(h.app.renderBottom().map(stripAnsi).join("\n")).toContain("fix the login flow");
    h.app.handleInput({
      type: "key",
      key: { name: "return", ctrl: false, alt: false, shift: false },
    });
    expect(chosen).toEqual(["sms3cabdw"]);
  });

  test("a picker can expose a delete action for its selected opaque value", () => {
    const deleted: string[] = [];
    const h = harness();
    h.app.openPicker({
      title: "resume a session",
      items: [{ label: "fix the login flow", value: "sms3cabdw" }],
      onChoose: () => {},
      onDelete: (value) => deleted.push(value),
    });

    expect(h.app.renderBottom().map(stripAnsi).join("\n")).toContain("del delete");
    press(h.app, "delete");
    expect(deleted).toEqual([]);
    expect(h.app.renderBottom().map(stripAnsi).join("\n")).toContain("del again confirm");
    press(h.app, "delete");
    expect(deleted).toEqual(["sms3cabdw"]);
    expect(h.app.currentMode).toBe("composing");
  });

  test("escape cancels a picker without choosing", () => {
    const chosen: string[] = [];
    const h = harness();
    h.app.openPicker({
      title: "pick",
      items: [{ label: "a" }],
      onChoose: (label) => chosen.push(label),
    });
    h.app.handleInput({
      type: "key",
      key: { name: "escape", ctrl: false, alt: false, shift: false },
    });
    expect(chosen).toEqual([]);
    expect(h.app.currentMode).toBe("composing");
  });

  test("left arrow returns a picker to its parent menu", () => {
    const h = harness();
    let wentBack = false;
    h.app.openPicker({
      title: "child menu",
      items: [{ label: "a" }],
      onChoose: () => {},
      onBack: () => {
        wentBack = true;
        h.app.openCommandMenu();
      },
    });

    expect(h.app.renderBottom().map(stripAnsi).join("\n")).toContain("← back");
    h.app.handleInput({
      type: "key",
      key: { name: "left", ctrl: false, alt: false, shift: false },
    });

    expect(wentBack).toBe(true);
    expect(h.app.currentMode).toBe("select");
    expect(h.app.editor.text).toBe("/");
  });

  test("left arrow does nothing when a picker has no parent", () => {
    const h = harness();
    h.app.openPicker({
      title: "top-level picker",
      items: [{ label: "a" }],
      onChoose: () => {},
    });
    h.app.handleInput({
      type: "key",
      key: { name: "left", ctrl: false, alt: false, shift: false },
    });
    expect(h.app.currentMode).toBe("picker");
  });

  test("a filterable picker narrows and ranks models as the user types", () => {
    const chosen: string[] = [];
    const h = harness();
    h.app.openPicker({
      title: "select a model",
      filterable: true,
      items: [
        { label: "anthropic/claude-opus-5", description: "Claude Opus" },
        { label: "openai/gpt-5.1", description: "GPT 5.1" },
        { label: "google/gemini-2.5-pro", description: "Gemini Pro" },
      ],
      onChoose: (label) => chosen.push(label),
    });

    feed(h.app, "gpt51");
    const rendered = h.app.renderBottom().map(stripAnsi).join("\n");
    expect(rendered).toContain("select a model · gpt51");
    expect(rendered).toContain("openai/gpt-5.1");
    expect(rendered).not.toContain("anthropic/claude-opus-5");
    expect(rendered).not.toContain("google/gemini-2.5-pro");

    h.app.handleInput({
      type: "key",
      key: { name: "return", ctrl: false, alt: false, shift: false },
    });
    expect(chosen).toEqual(["openai/gpt-5.1"]);
  });

  test("backspace broadens a filter and enter does nothing when there are no matches", () => {
    const chosen: string[] = [];
    const h = harness();
    h.app.openPicker({
      title: "select a model",
      filterable: true,
      items: [{ label: "anthropic/claude-opus-5" }, { label: "openai/gpt-5.1" }],
      onChoose: (label) => chosen.push(label),
    });

    feed(h.app, "gptx");
    expect(h.app.renderBottom().map(stripAnsi).join("\n")).toContain("no matches");
    h.app.handleInput({
      type: "key",
      key: { name: "return", ctrl: false, alt: false, shift: false },
    });
    expect(h.app.currentMode).toBe("picker");

    h.app.handleInput({
      type: "key",
      key: { name: "backspace", ctrl: false, alt: false, shift: false },
    });
    expect(h.app.renderBottom().map(stripAnsi).join("\n")).toContain("openai/gpt-5.1");
    expect(chosen).toEqual([]);
  });
});

describe("credential prompts", () => {
  test("a secret prompt never renders the API key and submits it once", () => {
    const h = harness();
    const submitted: string[] = [];
    h.app.openPrompt({
      title: "Enter API key for OpenAI:",
      secret: true,
      onSubmit: (value) => submitted.push(value),
    });

    feed(h.app, "sk-secret-value");
    const rendered = h.app.renderBottom().map(stripAnsi).join("\n");
    expect(rendered).toContain("Enter API key for OpenAI:");
    expect(rendered).not.toContain("sk-secret-value");
    expect(rendered).toContain("••••");

    feed(h.app, "\r");
    expect(submitted).toEqual(["sk-secret-value"]);
    expect(h.app.currentMode).toBe("composing");
    expect(h.app.editor.text).toBe("");
  });

  test("escape cancels a secret prompt without submitting", () => {
    const h = harness();
    let cancelled = false;
    const submitted: string[] = [];
    h.app.openPrompt({
      title: "Enter key:",
      secret: true,
      onSubmit: (value) => submitted.push(value),
      onCancel: () => {
        cancelled = true;
      },
    });
    feed(h.app, "secret");
    h.app.handleInput({
      type: "key",
      key: { name: "escape", ctrl: false, alt: false, shift: false },
    });
    expect(cancelled).toBe(true);
    expect(submitted).toEqual([]);
    expect(h.app.currentMode).toBe("composing");
  });
});

describe("error reporting", () => {
  test("a thinking level the model does not offer is noted in the transcript", () => {
    const { app } = harness();
    const lines = app.handleEvent({
      type: "thinking_adjusted",
      model: "openai/guessed",
      requested: "xhigh",
      level: "high",
      inferredModel: true,
    });
    expect(lines.map(stripAnsi).join("\n")).toBe(
      "  thinking · openai/guessed does not offer xhigh (not in mu's model catalog); using high",
    );
  });

  test("the real provider error is shown, not a generic line", () => {
    const { app } = harness();
    app.handleEvent({ type: "agent_start" });
    app.handleEvent({
      type: "message_end",
      message: {
        role: "assistant",
        content: [],
        model: "anthropic/claude-opus-5",
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        stopReason: "error",
        errorMessage: 'No API key for provider "anthropic" (set ANTHROPIC_API_KEY)',
        timestamp: 1,
      },
    });
    const lines = app.handleEvent({ type: "agent_end", messages: [], reason: "error" });
    const text = lines.map(stripAnsi).join("\n");

    expect(text).toContain("ANTHROPIC_API_KEY");
    expect(text).not.toContain("run ended with an error");
  });

  test("an error with no message still says something useful", () => {
    const { app } = harness();
    const lines = app.handleEvent({ type: "agent_end", messages: [], reason: "error" });
    expect(stripAnsi(lines[0] ?? "")).toContain("provider returned an error");
  });
});

describe("live streaming region", () => {
  test("streaming text appears before the turn completes", () => {
    const { app } = harness();
    app.handleEvent({ type: "agent_start" });
    app.handleEvent({
      type: "message_start",
      message: {
        role: "assistant",
        content: [],
        model: "fake/fake-1",
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        stopReason: "end",
        timestamp: 1,
      },
    });
    app.handleEvent({
      type: "message_update",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "partial" }],
        model: "fake/fake-1",
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        stopReason: "end",
        timestamp: 1,
      },
      delta: { kind: "text_delta", contentIndex: 0, text: "thinking out loud" },
    });

    expect(app.renderBottom().map(stripAnsi).join("\n")).toContain("thinking out loud");
  });

  test("long assistant output remains one mutable screen cell while streaming", () => {
    const { app } = harness();
    const text = Array.from({ length: 80 }, (_, index) => `word${index}`).join(" ");
    app.handleEvent({ type: "agent_start" });
    app.handleEvent({ type: "message_start", message: assistant("") });

    const committed = app.handleEvent({
      type: "message_update",
      message: assistant(text),
      delta: { kind: "text_delta", contentIndex: 0, text },
    });
    const live = app.renderScreen().map(stripAnsi);
    const final = app.handleEvent({ type: "message_end", message: assistant(text) });
    const screen = app.renderScreen().map(stripAnsi);

    expect(committed).toEqual([]);
    expect(live.some((line) => line.includes("word79"))).toBe(true);
    expect(final).toEqual([]);
    expect(screen.filter((line) => line.startsWith("  word0 "))).toHaveLength(1);
  });

  test("completed Markdown layout is deferred until a frame is requested", () => {
    const { app } = harness();
    const text = Array.from({ length: 2_000 }, (_, index) => `line ${index}`).join("\n");

    const committed = app.handleEvent({ type: "message_end", message: assistant(text) });

    expect(committed).toEqual([]);
    const rendered = app.renderFrame().transcript.map(stripAnsi).join("\n");
    expect(rendered).toContain("line 0");
    expect(rendered).toContain("line 1999");
  });

  test("very large live Markdown renders a bounded tail and completes in full", () => {
    const { app } = harness();
    const code = [
      "```ts",
      "const firstGeneratedLine = 0;",
      ...Array.from(
        { length: 2_000 },
        (_, index) => `const generatedValue${index}: number = ${index};`,
      ),
      "const finalGeneratedLine = true;",
      "```",
    ].join("\n");
    app.handleEvent({ type: "agent_start" });
    app.handleEvent({ type: "message_start", message: assistant("") });
    app.handleEvent({
      type: "message_update",
      message: assistant(code),
      delta: { kind: "text_delta", contentIndex: 0, text: code },
    });

    const live = app.renderScreen().map(stripAnsi);
    expect(live.join("\n")).toContain("rows above hidden");
    expect(live.join("\n")).not.toContain("firstGeneratedLine");
    expect(live.join("\n")).toContain("finalGeneratedLine");
    expect(live.length).toBeLessThan(1_000);

    app.handleEvent({ type: "message_end", message: assistant(code) });
    const completed = app.renderScreen().map(stripAnsi).join("\n");
    expect(completed).toContain("firstGeneratedLine");
    expect(completed).toContain("finalGeneratedLine");
    expect(completed).not.toContain("earlier characters retained while streaming");
  });

  test("streaming updates do not rerender unchanged transcript tools", () => {
    const registry = new RendererRegistry();
    let toolRenders = 0;
    registry.register("counted", () => {
      toolRenders++;
      return ["    counted"];
    });
    const app = new App({
      width: 80,
      height: 24,
      depth: "none",
      model: "fake/fake-1",
      registry,
      callbacks: {
        onSubmit: () => {},
        onAbort: () => {},
        onExit: () => {},
      },
    });
    app.handleEvent({
      type: "tool_execution_end",
      toolCallId: "counted-1",
      result: {
        role: "toolResult",
        toolCallId: "counted-1",
        toolName: "counted",
        content: [{ type: "text", text: "done" }],
        isError: false,
        timestamp: 1,
      },
    });
    app.renderScreen();
    const afterInitialRender = toolRenders;
    app.renderScreen();
    app.handleEvent({ type: "message_start", message: assistant("") });
    app.handleEvent({
      type: "message_update",
      message: assistant("new streamed text"),
      delta: { kind: "text_delta", contentIndex: 0, text: "new streamed text" },
    });
    app.renderScreen();

    expect(afterInitialRender).toBeGreaterThan(0);
    expect(toolRenders).toBe(afterInitialRender);
  });

  test("a running tool shows a live cell with its output tail", () => {
    const { app } = harness();
    app.handleEvent({
      type: "tool_execution_start",
      toolCallId: "c1",
      toolName: "bash",
      args: { command: "bun test" },
    });
    app.handleEvent({
      type: "tool_execution_update",
      toolCallId: "c1",
      partial: [{ type: "text", text: "ok 1 - first" }],
    });

    const rendered = app.renderBottom().map(stripAnsi).join("\n");
    expect(rendered).toContain("running bun test");
    expect(rendered).toContain("ok 1 - first");
  });

  test("a streaming multiline command is one row in the managed viewport", () => {
    const registry = new RendererRegistry();
    registry.registerAll(codingRenderers);
    const app = new App({
      width: 60,
      height: 10,
      depth: "none",
      model: "fake/fake-1",
      registry,
      callbacks: {
        onSubmit: () => {},
        onAbort: () => {},
        onExit: () => {},
      },
    });
    const command = Array.from({ length: 30 }, (_, index) => `command line ${index + 1}`).join(
      "\n",
    );
    app.handleEvent({
      type: "message_update",
      message: {
        ...assistant(""),
        content: [
          {
            type: "toolCall",
            id: "bash-1",
            name: "bash",
            arguments: { command },
          },
        ],
      },
      delta: { kind: "toolcall_delta", contentIndex: 0, argsFragment: "line 30" },
    });

    const bottom = app.renderBottom().map(stripAnsi);
    expect(bottom.length).toBeLessThanOrEqual(9);
    expect(bottom[0]).toBe("    › bash command line 1 …");
    expect(bottom.join("\n")).not.toContain("command line 2");
  });

  test("live tool chunks join partial lines and stay bounded", () => {
    const { app } = harness();
    app.handleEvent({
      type: "tool_execution_start",
      toolCallId: "c1",
      toolName: "bash",
      args: { command: "long command" },
    });
    app.handleEvent({
      type: "tool_execution_update",
      toolCallId: "c1",
      partial: [{ type: "text", text: "hel" }],
    });
    app.handleEvent({
      type: "tool_execution_update",
      toolCallId: "c1",
      partial: [{ type: "text", text: "lo\nworld" }],
    });
    for (let index = 0; index < 60; index++) {
      app.handleEvent({
        type: "tool_execution_update",
        toolCallId: "c1",
        partial: [{ type: "text", text: `\nline ${index}` }],
      });
    }

    const rendered = app.renderBottom().map(stripAnsi).join("\n");
    expect(rendered).toContain("earlier lines · ctrl+o to expand");
    expect(rendered).toContain("line 59");
    expect(rendered).not.toContain("line 0\n");
  });

  test("results held after a stop say they wait for the next message", () => {
    const { app } = harness();
    app.handleEvent({ type: "notices_held", count: 2 });
    const rendered = app.renderBottom().map(stripAnsi).join("\n");
    expect(rendered).toContain("2 background results wait for your next message");
    app.handleEvent({ type: "notices_held", count: 0 });
    expect(app.renderBottom().map(stripAnsi).join("\n")).not.toContain("background results");
  });

  test("a running command's output tail keeps one height as lines arrive", () => {
    const { app } = harness();
    app.handleEvent({
      type: "tool_execution_start",
      toolCallId: "c1",
      toolName: "bash",
      args: { command: "build" },
    });
    const heights: number[] = [];
    const chunks = ["one\n", "\n\n", `${"x".repeat(300)}\n`, "two\n", "three\nfour\nfive\n", "\n"];
    for (const text of chunks) {
      app.handleEvent({
        type: "tool_execution_update",
        toolCallId: "c1",
        partial: [{ type: "text", text }],
      });
      heights.push(app.renderBottom().length);
    }
    expect(new Set(heights).size).toBe(1);
    const rendered = app.renderBottom().map(stripAnsi).join("\n");
    expect(rendered).toContain("… 5 earlier lines · ctrl+o to expand");
    expect(rendered).toContain("five");
  });

  test("a streaming write is one counting row; its diff waits for the result", () => {
    const { app } = harness();
    app.registry.setFileProbe({ occurrences: () => undefined, exists: () => false });
    const streamed = (content: string, done: boolean): AgentEvent => ({
      type: "message_update",
      message: {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "write-1",
            name: "write",
            arguments: { path: "demo.py", content },
          },
        ],
        model: "fake/fake-1",
        usage: {
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
        stopReason: "toolUse",
        timestamp: 1,
      },
      delta: done
        ? { kind: "toolcall_end", contentIndex: 0, toolCallId: "write-1" }
        : { kind: "toolcall_delta", contentIndex: 0, argsFragment: "world" },
    });

    app.handleEvent(streamed("print('hello')\nprint('wor", false));
    const partial = app.renderBottom().map(stripAnsi).join("\n");
    // The user learns which file is coming and how much, without a half-written diff.
    expect(partial).toContain("› write demo.py · +2 −0");
    expect(partial).not.toContain("+ print('hello')");

    app.handleEvent(streamed("print('hello')\nprint('world')", true));
    const complete = app.renderBottom().map(stripAnsi).join("\n");
    expect(complete).toContain("› write demo.py · +2 −0");
    expect(complete).not.toContain("+ print('hello')");

    app.handleEvent({
      type: "tool_execution_start",
      toolCallId: "write-1",
      toolName: "write",
      args: { path: "demo.py", content: "print('hello')\nprint('world')" },
    });
    const running = app.renderBottom().map(stripAnsi).join("\n");
    expect(running.match(/write demo\.py/g)?.length).toBe(1);
    expect(running).not.toContain("+ print('world')");
  });
});

describe("concurrent permission asks", () => {
  const ask = (id: string, tool: string): AgentEvent => ({
    type: "permission_asked",
    request: {
      id,
      toolCallId: `c-${id}`,
      toolName: tool,
      permission: tool,
      pattern: "{}",
      description: `run ${tool}`,
    },
  });

  test("a second ask queues instead of overwriting the first", () => {
    const h = harness();
    h.app.handleEvent(ask("p1", "alpha"));
    h.app.handleEvent(ask("p2", "beta"));
    // The first is still the one displayed.
    expect(h.app.renderBottom().map(stripAnsi).join("\n")).toContain("run alpha");
  });

  test("resolving the visible ask advances to the queued one", () => {
    const h = harness();
    h.app.handleEvent(ask("p1", "alpha"));
    h.app.handleEvent(ask("p2", "beta"));
    h.app.handleEvent({ type: "permission_resolved", requestId: "p1", outcome: "allow" });

    expect(h.app.currentMode).toBe("approval");
    expect(h.app.renderBottom().map(stripAnsi).join("\n")).toContain("run beta");
  });

  test("resolving an unknown id does not close the visible ask", () => {
    const h = harness();
    h.app.handleEvent(ask("p1", "alpha"));
    h.app.handleEvent({ type: "permission_resolved", requestId: "stale", outcome: "allow" });
    expect(h.app.currentMode).toBe("approval");
  });

  test("the composer returns only when every ask is resolved", () => {
    const h = harness();
    h.app.handleEvent(ask("p1", "alpha"));
    h.app.handleEvent(ask("p2", "beta"));
    h.app.handleEvent({ type: "permission_resolved", requestId: "p1", outcome: "allow" });
    h.app.handleEvent({ type: "permission_resolved", requestId: "p2", outcome: "deny" });
    expect(h.app.currentMode).toBe("composing");
  });
});

describe("command popup filtering", () => {
  test("backspace widens the filtered list again", () => {
    const h = harness();
    h.app.setCommands([{ label: "model" }, { label: "compact" }, { label: "undo" }]);
    feed(h.app, "/m");
    let rendered = h.app.renderBottom().map(stripAnsi).join("\n");
    expect(rendered).toContain("model");
    expect(rendered).not.toContain("undo");

    h.app.handleInput({
      type: "key",
      key: { name: "backspace", ctrl: false, alt: false, shift: false },
    });
    rendered = h.app.renderBottom().map(stripAnsi).join("\n");
    expect(rendered).toContain("model");
    expect(rendered).toContain("undo");
  });

  test("tab completes the highlighted command into the composer instead of running it", () => {
    const commands: string[] = [];
    const h = harness({ onCommand: (text) => commands.push(text) });
    h.app.setCommands([{ label: "model" }, { label: "compact" }]);
    feed(h.app, "/m");
    h.app.handleInput({ type: "key", key: { name: "tab", ctrl: false, alt: false, shift: false } });

    expect(commands).toEqual([]);
    const rendered = h.app.renderBottom().map(stripAnsi).join("\n");
    expect(rendered).toContain("/model ");
    // The popup is gone — its filter is a prefix match the trailing space empties.
    expect(rendered).not.toContain("compact");

    // Arguments typed after the completion reach the command intact.
    feed(h.app, "anthropic");
    h.app.handleInput({
      type: "key",
      key: { name: "return", ctrl: false, alt: false, shift: false },
    });
    expect(commands).toEqual(["/model anthropic"]);
  });

  test("history recalls the command chosen from the popup, not the filter text", () => {
    const h = harness();
    h.app.setCommands([{ label: "model" }, { label: "compact" }]);
    feed(h.app, "/");
    press(h.app, "down");
    press(h.app, "return");
    feed(h.app, "/mo");
    press(h.app, "return");
    expect(h.commands).toEqual(["/compact", "/model"]);

    press(h.app, "up");
    expect(h.app.renderBottom().map(stripAnsi).join("\n")).toContain("/model");
    press(h.app, "up");
    const rendered = h.app.renderBottom().map(stripAnsi).join("\n");
    expect(rendered).toContain("/compact");
    expect(rendered).not.toContain("/model");
  });

  test("tab on an empty command list leaves the popup alone", () => {
    const h = harness();
    h.app.setCommands([{ label: "model" }]);
    feed(h.app, "/zz");
    h.app.handleInput({ type: "key", key: { name: "tab", ctrl: false, alt: false, shift: false } });
    expect(h.app.renderBottom().map(stripAnsi).join("\n")).toContain("/zz");
  });
});

describe("thinking level", () => {
  test("ctrl+t no longer changes the level", () => {
    const app = new App({
      width: 60,
      depth: "none",
      model: "fake/fake-1",
      callbacks: { onSubmit: () => {}, onAbort: () => {}, onExit: () => {} },
    });
    app.handleInput({ type: "key", key: { name: "t", ctrl: true, alt: false, shift: false } });
    expect(app.thinking).toBe("off");
  });

  test("setThinking follows the active model's levels", () => {
    const app = new App({
      width: 60,
      depth: "none",
      model: "openai-codex/gpt-specific",
      thinkingLevels: ["low", "xhigh", "max", "ultra"],
      callbacks: { onSubmit: () => {}, onAbort: () => {}, onExit: () => {} },
    });
    app.setThinking("max");
    expect(app.thinking).toBe("max");
    app.setThinking("medium", ["low", "medium"]);
    expect(app.thinking).toBe("medium");
    app.setThinking("ultra");
    expect(app.thinking).toBe("low");
  });

  test("the footer shows the current thinking level when idle", () => {
    const h = harness();
    expect(stripAnsi(h.app.renderBottom().at(-1) ?? "")).toContain("think off");
  });
});

describe("permission mode cycling", () => {
  test("shift+tab signals a cycle regardless of decoding path", () => {
    let calls = 0;
    const h = harness({ onCyclePermissionMode: () => calls++ });

    h.app.handleInput({
      type: "key",
      key: { name: "tab", ctrl: false, alt: false, shift: true },
    });
    expect(calls).toBe(1);

    // CSI Z (back-tab) — the universal, protocol-independent encoding.
    feed(h.app, `${ESC}[Z`);
    expect(calls).toBe(2);
  });

  test("plain tab does not trigger the cycle", () => {
    let calls = 0;
    const h = harness({ onCyclePermissionMode: () => calls++ });
    feed(h.app, "\t");
    expect(calls).toBe(0);
  });

  test("shift+tab works from any mode", () => {
    let calls = 0;
    const h = harness({ onCyclePermissionMode: () => calls++ });
    h.app.openCommandMenu();
    feed(h.app, `${ESC}[Z`);
    expect(calls).toBe(1);
  });
});

describe("startup banner", () => {
  test("identifies mu and lists the key affordances", () => {
    const h = harness({}, { depth: "truecolor", version: "1.2.3" });
    h.app.setModel("openai/gpt-5.1");
    const styledBanner = h.app.banner().join("\n");
    const banner = stripAnsi(styledBanner);

    expect(banner).toContain("mu");
    expect(banner).toContain("mu v1.2.3  a general-purpose, extensible agent");
    expect(styledBanner).toContain(styleText("v1.2.3", { dim: true }, "truecolor"));
    expect(banner).toContain("openai/gpt-5.1");
    expect(banner).toContain("/ for commands");
    expect(banner).not.toContain("ctrl+t");
    expect(banner).toContain("ctrl+c to exit");
  });

  test("a profile tagline replaces the generic one", () => {
    const h = harness({}, { version: "1.2.3", tagline: "browser agent · Google Chrome" });
    const banner = stripAnsi(h.app.banner().join("\n"));
    expect(banner).toContain("mu v1.2.3  browser agent · Google Chrome");
    expect(banner).not.toContain("general-purpose");
  });
});

describe("model footer state", () => {
  test("a model switch updates the full window and resets active context usage", () => {
    const h = harness();
    h.app.handleEvent({
      type: "usage_updated",
      sessionTotals: {
        inputTokens: 1_100,
        outputTokens: 11,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
      contextTokens: 136_000,
      contextPercent: 0.5,
    });

    h.app.setModel("openai/gpt-5.1", 1_000_000);
    h.app.setWidth(100);
    const footerLine = stripAnsi(h.app.renderBottom().at(-1) ?? "");
    expect(footerLine).toContain("openai/gpt-5.1 · 0.0%/1.0m");
    expect(footerLine).toContain("↑1.1k ↓11");
  });
});

describe("mid-buffer file mentions", () => {
  function mentionHarness() {
    const files = ["src/chosen.ts", "src/other.ts"];
    const submitted: string[] = [];
    const app = new App({
      width: 60,
      depth: "none",
      model: "fake/fake-1",
      callbacks: {
        onSubmit: (text) => void submitted.push(text),
        onAbort: () => {},
        onExit: () => {},
        onMentionQuery: (query) =>
          files.filter((f) => f.includes(query)).map((label) => ({ label })),
      },
    });
    return { app, submitted };
  }

  test("completing a mention in the middle keeps the text after the cursor", () => {
    const { app } = mentionHarness();
    app.editor.setText("before  after");
    // Put the cursor between the two spaces, as if editing an earlier part.
    app.editor.setOffset("before ".length);

    feed(app, "@chosen");
    app.handleInput({
      type: "key",
      key: { name: "return", ctrl: false, alt: false, shift: false },
    });

    expect(app.editor.text).toBe("before src/chosen.ts  after");
  });

  test("the query is taken from the mention span, not the rest of the line", () => {
    const queries: string[] = [];
    const app = new App({
      width: 60,
      depth: "none",
      model: "fake/fake-1",
      callbacks: {
        onSubmit: () => {},
        onAbort: () => {},
        onExit: () => {},
        onMentionQuery: (query) => {
          queries.push(query);
          return [{ label: "src/chosen.ts" }];
        },
      },
    });
    app.editor.setText("head  tail");
    app.editor.setOffset("head ".length);
    feed(app, "@s");

    expect(queries.at(-1)).toBe("s");
  });

  test("a mention at the end still behaves as before", () => {
    const { app } = mentionHarness();
    feed(app, "look at @chosen");
    app.handleInput({
      type: "key",
      key: { name: "return", ctrl: false, alt: false, shift: false },
    });
    expect(app.editor.text).toBe("look at src/chosen.ts ");
  });
});
describe("side conversations", () => {
  test("retain independent transcripts while ctrl+b switches views", () => {
    const { app } = harness();
    app.handleEvent({ type: "message_end", message: assistant("main answer") }, "main");
    app.openSideConversation("fake/fake-1", 100_000, ["off", "high"]);
    app.handleEvent({ type: "message_end", message: assistant("side answer") }, "side");

    expect(app.activeConversation).toBe("side");
    expect(stripAnsi(app.renderTranscript().join("\n"))).toContain("side answer");
    expect(stripAnsi(app.renderTranscript().join("\n"))).not.toContain("main answer");

    feed(app, "\u0002");
    expect(app.activeConversation).toBe("main");
    expect(stripAnsi(app.renderTranscript().join("\n"))).toContain("main answer");
    expect(stripAnsi(app.renderTranscript("side").join("\n"))).toContain("side answer");
  });

  test("the side slash menu lists only commands offered in side conversations", () => {
    const h = harness();
    h.app.setCommands([
      { label: "model", description: "switch model", side: true },
      { label: "compact", description: "summarize" },
      { label: "review", description: "Skill: review", kind: "skill" },
    ]);
    h.app.openSideConversation("fake/fake-1", 100_000, ["off"]);
    feed(h.app, "/");
    const side = h.app.renderBottom().map(stripAnsi).join("\n");
    expect(side).toContain("switch model");
    expect(side).toContain("collapse");
    expect(side).not.toContain("summarize");
    expect(side).not.toContain("review");
    feed(h.app, "\u001b");
    h.app.editor.setText("");

    feed(h.app, "\u0002");
    feed(h.app, "/");
    const main = h.app.renderBottom().map(stripAnsi).join("\n");
    expect(main).toContain("summarize");
    expect(main).toContain("review");
  });

  test("the side is marked only by its composer title and fits the current width", () => {
    const { app } = harness();
    app.setWidth(120);
    app.openSideConversation("fake/fake-1", 100_000, ["off"]);
    app.setWidth(40);
    expect(app.renderTranscript()).toEqual([]);
    const bottom = app.renderBottom().map(stripAnsi);
    expect(bottom.some((line) => line.startsWith("  ── side ─"))).toBe(true);
    for (const line of bottom) expect(line.length).toBeLessThanOrEqual(40);
    expect(bottom.at(-2)).toBe("  ~/code/mu · ctrl+b main · esc close");

    feed(app, "\u0002");
    const main = app.renderBottom().map(stripAnsi);
    expect(main.some((line) => line.includes("─ side"))).toBe(false);
    expect(main.at(-2)).toBe("  ~/code/mu · ctrl+b side");
  });

  test("main and side keep independent composer histories", () => {
    const { app } = harness();
    feed(app, "main question\r");
    app.openSideConversation("fake/fake-1", 100_000, ["off"]);
    feed(app, "side question\r");

    feed(app, "\u0002");
    app.handleInput({
      type: "key",
      key: { name: "up", ctrl: false, alt: false, shift: false },
    });
    expect(app.editor.text).toBe("main question");

    app.editor.setText("");
    feed(app, "\u0002");
    app.handleInput({
      type: "key",
      key: { name: "up", ctrl: false, alt: false, shift: false },
    });
    expect(app.editor.text).toBe("side question");
  });

  test("escape closes an idle side conversation and approvals retain their source", () => {
    let closed = 0;
    const replies: string[] = [];
    const { app } = harness({
      onCloseSide: () => closed++,
      onPermissionReply: (_id, _outcome, _remember, source) => replies.push(source),
    });
    app.openSideConversation("fake/fake-1", 100_000, ["off"]);
    app.handleEvent(
      {
        type: "permission_asked",
        request: {
          id: "side-permission",
          toolCallId: "call",
          toolName: "bash",
          permission: "bash",
          pattern: "pwd",
          description: "run pwd",
        },
      },
      "side",
    );
    app.handleInput({
      type: "key",
      key: { name: "return", ctrl: false, alt: false, shift: false },
    });
    expect(replies).toEqual(["side"]);
    app.handleEvent(
      { type: "permission_resolved", requestId: "side-permission", outcome: "allow" },
      "side",
    );

    app.handleInput({
      type: "key",
      key: { name: "escape", ctrl: false, alt: false, shift: false },
    });
    expect(closed).toBe(1);
  });
});

describe("moving running calls to the background", () => {
  const command = "bun test";
  function started(app: App, id = "bash-1", backgroundable = true) {
    app.handleEvent({ type: "agent_start" });
    app.handleEvent({
      type: "tool_execution_start",
      toolCallId: id,
      toolName: "bash",
      args: { command },
      ...(backgroundable ? { backgroundable: true as const } : {}),
    });
  }
  const ctrlZ = (app: App) =>
    app.handleInput({ type: "key", key: { name: "z", ctrl: true, alt: false, shift: false } });

  test("a long-running row offers ctrl+z, which moves every eligible call", () => {
    const moved: string[][] = [];
    const { app } = harness({ onBackgroundTools: (ids) => void moved.push(ids) });
    const spy = spyOn(Date, "now");
    const now = 1_000_000;
    try {
      spy.mockReturnValue(now);
      started(app);
      started(app, "bash-2", false);
      expect(app.renderBottom().map(stripAnsi).join("\n")).not.toContain("ctrl+z");
      ctrlZ(app);
      expect(moved).toEqual([]);

      spy.mockReturnValue(now + 5_000);
      const rows = app.renderBottom().map(stripAnsi);
      expect(rows.filter((row) => row.includes("ctrl+z background"))).toHaveLength(1);
      expect(rows.find((row) => row.includes("ctrl+z"))).toContain("running bun test");
      ctrlZ(app);
      expect(moved).toEqual([["bash-1"]]);
    } finally {
      spy.mockRestore();
    }
  });

  test("no hint without a host that can move calls", () => {
    const { app } = harness();
    const spy = spyOn(Date, "now");
    try {
      spy.mockReturnValue(1_000);
      started(app);
      spy.mockReturnValue(10_000);
      expect(app.renderBottom().map(stripAnsi).join("\n")).not.toContain("ctrl+z");
    } finally {
      spy.mockRestore();
    }
  });

  test("a moved command keeps its output and is timed from when it started", () => {
    const { app } = harness({ onBackgroundTools: () => {} });
    const spy = spyOn(Date, "now");
    try {
      spy.mockReturnValue(1_000);
      started(app);
      app.handleEvent({
        type: "tool_execution_update",
        toolCallId: "bash-1",
        partial: [{ type: "text", text: "(fail) parser\n" }],
      });
      spy.mockReturnValue(9_000);
      app.handleEvent({
        type: "task_started",
        taskId: "task_1",
        command,
        background: true,
        startedAt: 1_000,
      });
      app.handleEvent({ type: "task_output", taskId: "task_1", chunk: "(fail) parser\n" });
      app.handleEvent({
        type: "tool_execution_end",
        toolCallId: "bash-1",
        result: {
          role: "toolResult",
          toolCallId: "bash-1",
          toolName: "bash",
          content: [{ type: "text", text: "moved" }],
          details: { taskId: "task_1", command, background: true },
          isError: false,
          timestamp: 9_000,
        },
      });
      expect(app.renderTranscript("main").map(stripAnsi).join("\n")).toContain("to the background");
      const live = app.renderBottom().map(stripAnsi).join("\n");
      expect(live).not.toContain("(fail) parser");
      expect(live).not.toContain("ctrl+z");
      press(app, "down");
      expect(app.renderBottom().map(stripAnsi).join("\n")).toContain("(fail) parser");
      press(app, "escape");

      spy.mockReturnValue(31_000);
      const committed = app.handleEvent({
        type: "task_exited",
        taskId: "task_1",
        exitCode: 1,
        status: "exited",
      });
      expect(committed.map(stripAnsi).join("\n")).toContain("30s");
    } finally {
      spy.mockRestore();
    }
  });

  test("a moved subagent keeps the activity it showed in the foreground", () => {
    const { app } = harness({ onBackgroundTools: () => {} });
    const progress = (event: Record<string, unknown>) => ({
      type: "subagent-progress",
      kind: "task",
      description: "port the parser",
      model: "fake/fake-1",
      thinkingLevel: "medium",
      event,
    });
    const step = (id: string) =>
      progress({
        type: "message",
        message: {
          ...assistant(""),
          content: [{ type: "toolCall", id, name: "read", arguments: { path: `${id}.ts` } }],
        },
      });
    app.handleEvent({ type: "agent_start" });
    app.handleEvent({
      type: "tool_execution_start",
      toolCallId: "task-1",
      toolName: "task",
      args: { description: "port the parser", prompt: "Port it" },
      backgroundable: true,
    });
    app.handleEvent({
      type: "tool_execution_update",
      toolCallId: "task-1",
      partial: [],
      details: step("a"),
    });
    app.handleEvent({
      type: "subagent_started",
      subagentId: "sa-abc123",
      toolCallId: "task-1",
      kind: "task",
      description: "port the parser",
    });
    app.handleEvent({
      type: "tool_execution_end",
      toolCallId: "task-1",
      result: {
        role: "toolResult",
        toolCallId: "task-1",
        toolName: "task",
        content: [{ type: "text", text: "moved" }],
        details: {
          type: "subagent-background",
          subagentId: "sa-abc123",
          kind: "task",
          description: "port the parser",
        },
        isError: false,
        timestamp: 1,
      },
    });
    app.handleEvent({ type: "subagent_progress", subagentId: "sa-abc123", details: step("b") });

    expect(app.renderTranscript("main").map(stripAnsi)).toContain(
      "      moved port the parser to the background",
    );
    press(app, "down");
    const panel = app.renderBottom().map(stripAnsi).join("\n");
    expect(panel).toContain("background");
    expect(panel).toContain("2 actions");
  });

  test("x twice in review stops the selected background task", () => {
    const stopped: string[] = [];
    const { app } = harness({ onStopBackground: (id) => void stopped.push(id) });
    started(app);
    app.handleEvent({ type: "task_started", taskId: "task_1", command, background: true });
    app.handleEvent({
      type: "tool_execution_end",
      toolCallId: "bash-1",
      result: {
        role: "toolResult",
        toolCallId: "bash-1",
        toolName: "bash",
        content: [{ type: "text", text: "moved" }],
        details: { taskId: "task_1", command, background: true },
        isError: false,
        timestamp: 1,
      },
    });
    feed(app, "\u000f");
    expect(stripAnsi(app.renderBottom().join("\n"))).toContain("x stop");
    feed(app, "x");
    expect(stopped).toEqual([]);
    feed(app, "x");
    expect(stopped).toEqual(["task_1"]);
  });

  test("b in review moves only the selected call", () => {
    const moved: string[][] = [];
    const { app } = harness({ onBackgroundTools: (ids) => void moved.push(ids) });
    const spy = spyOn(Date, "now");
    try {
      spy.mockReturnValue(1_000);
      started(app, "bash-1");
      started(app, "bash-2");
      spy.mockReturnValue(10_000);
      feed(app, "\u000f");
      expect(app.renderBottom().map(stripAnsi).join("\n")).toContain("b background");
      feed(app, "b");
      expect(moved).toEqual([["bash-2"]]);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("transcript spacing", () => {
  const above = (app: App) => {
    const rows = app.renderScreen().map(stripAnsi);
    return rows.slice(
      0,
      rows.findIndex((row) => row.startsWith("  ─")),
    );
  };
  const thinking = (text: string, reply?: string) => ({
    ...assistant(""),
    content: [
      { type: "thinking" as const, thinking: text },
      ...(reply ? [{ type: "text" as const, text: reply }] : []),
    ],
  });
  const user = (text: string) => ({
    role: "user" as const,
    content: [{ type: "text" as const, text }],
    timestamp: 1,
  });
  const run = (
    app: App,
    id: string,
    toolName: string,
    args: unknown,
    output: string,
    details = {},
  ) => {
    app.handleEvent({ type: "tool_execution_start", toolCallId: id, toolName, args });
    app.handleEvent({
      type: "tool_execution_end",
      toolCallId: id,
      result: {
        role: "toolResult",
        toolCallId: id,
        toolName,
        content: [{ type: "text", text: output }],
        details,
        isError: false,
        timestamp: 1,
      },
    });
  };
  const webSearch = (app: App, query: string) =>
    app.handleEvent({
      type: "web_search_end",
      search: {
        type: "webSearch",
        id: query,
        status: "completed",
        action: { type: "search", query },
      },
    });

  const hit = (app: App, name: string, ctrl = false) =>
    app.handleInput({ type: "key", key: { name, ctrl, alt: false, shift: false } });

  test("one rule spaces every kind of history row", () => {
    const { app } = harness();
    app.handleEvent({ type: "message_end", message: user("fix it") });
    app.handleEvent({ type: "message_end", message: thinking("Reading the code") });
    run(app, "r1", "read", { path: "a.ts" }, "a", { lines: 1 });
    webSearch(app, "mu docs");
    run(app, "s1", "bash", { command: "rg -n TODO" }, "a.ts:1:TODO", { exitCode: 0 });
    app.handleEvent({ type: "message_end", message: thinking("Planning", "I'll run the tests.") });
    run(app, "b1", "bash", { command: "bun test" }, "ok", { exitCode: 0, durationMs: 1200 });
    run(app, "b2", "bash", { command: "bun x" }, "ok", { exitCode: 0, durationMs: 100 });
    run(app, "w1", "write", { path: "b.ts", content: "b\n" }, "Created b.ts", {
      created: true,
      diff: { path: "b.ts", added: 1, removed: 0, hunks: [] },
    });
    app.handleEvent({ type: "message_end", message: thinking("Done") });
    app.handleEvent({ type: "message_end", message: assistant("All set.") });
    app.appendTranscript(["", "", "  Exported to notes.md", "", ""]);

    expect(above(app)).toEqual([
      "   fix it",
      "",
      "    › Explored 1 file, 1 search, 1 web search",
      "",
      "  I'll run the tests.",
      "    › Edited 1 file +1 −0, ran 2 commands",
      "",
      "  All set.",
      "",
      "  Exported to notes.md",
      "",
    ]);
    hit(app, "o", true);
    expect(above(app)).toEqual([
      "   fix it",
      "",
      "      thinking · Reading the code",
      "    › Explored 1 file, 1 search, 1 web search",
      "",
      "      thinking · Planning",
      "  I'll run the tests.",
      "    ❯ Edited 1 file +1 −0, ran 2 commands",
      "",
      "      thinking · Done",
      "  All set.",
      "",
      "  Exported to notes.md",
      "",
    ]);
  });

  test("a running row wears the disclosure marker and spaces like its committed row", () => {
    const { app } = harness();
    app.handleEvent({ type: "message_end", message: assistant("Checking.") });
    app.handleEvent({
      type: "tool_execution_start",
      toolCallId: "r1",
      toolName: "read",
      args: { path: "a.ts" },
    });
    const running = above(app);
    expect(running).toEqual(["  Checking.", "    › read a.ts", ""]);

    app.handleEvent({
      type: "tool_execution_end",
      toolCallId: "r1",
      result: {
        role: "toolResult",
        toolCallId: "r1",
        toolName: "read",
        content: [{ type: "text", text: "a" }],
        details: { lines: 1 },
        isError: false,
        timestamp: 1,
      },
    });
    expect(above(app)).toEqual(["  Checking.", "    › read a.ts · 1 line", ""]);
  });

  test("review opens a thinking block to its whole text and closes it again", () => {
    const { app } = harness();
    app.handleEvent({ type: "message_end", message: user("why") });
    app.handleEvent({
      type: "message_end",
      message: thinking("**Weighing it**\n\nThe cache is warm.", "Because it is cached."),
    });
    app.handleEvent({ type: "message_end", message: thinking("Done") });
    run(app, "r1", "read", { path: "a.ts" }, "a", { lines: 1 });
    hit(app, "o", true);
    hit(app, "up");
    hit(app, "return");
    expect(above(app)).toEqual([
      "   why",
      "",
      "    ❯ thinking",
      "      Weighing it",
      "",
      "      The cache is warm.",
      "",
      "  Because it is cached.",
      "",
      "      thinking · Done",
      "    › read a.ts · 1 line",
      "",
    ]);
    hit(app, "escape");
    expect(above(app)).toEqual([
      "   why",
      "",
      "  Because it is cached.",
      "    › read a.ts · 1 line",
      "",
    ]);
    feed(app, "/collapse\r");
    hit(app, "o", true);
    expect(above(app).slice(2, 4)).toEqual([
      "    › thinking · Weighing it",
      "  Because it is cached.",
    ]);
  });

  test("thinking turned off is gone from the screen, live rows and review alike", () => {
    const { app } = harness();
    app.handleEvent({ type: "message_end", message: user("fix it") });
    app.handleEvent({ type: "message_end", message: thinking("Reading the code\nand the tests") });
    run(app, "r1", "read", { path: "a.ts" }, "a", { lines: 1 });
    app.handleEvent({ type: "message_end", message: thinking("Planning", "I'll run the tests.") });
    app.setShowThinking(false);
    app.handleEvent({
      type: "message_update",
      message: thinking("Weighing"),
      delta: { kind: "thinking_delta", contentIndex: 0, text: "Weighing" },
    } as never);
    expect(above(app)).toEqual([
      "   fix it",
      "",
      "    › read a.ts · 1 line",
      "",
      "  I'll run the tests.",
      "",
    ]);
    hit(app, "o", true);
    expect(above(app).join("\n")).not.toContain("thinking");
    hit(app, "escape");
    app.setShowThinking(true);
    expect(above(app).join("\n")).not.toContain("Reading the code");
    expect(above(app)).toContain("      thinking · Weighing");
    hit(app, "o", true);
    expect(above(app)).toContain("    › thinking · Reading the code");
  });

  test("coding calls group across thinking-only turns; review shows it inside the group", () => {
    const { app } = harness();
    app.handleEvent({ type: "message_end", message: user("check") });
    run(app, "b1", "bash", { command: "git status" }, "ok", { exitCode: 0 });
    app.handleEvent({ type: "message_end", message: thinking("Now the diff.") });
    run(app, "b2", "bash", { command: "git diff" }, "ok", { exitCode: 0 });
    app.handleEvent({
      type: "message_end",
      message: thinking("Then the log.", "Checking the log."),
    });
    run(app, "b3", "bash", { command: "git log" }, "ok", { exitCode: 0 });
    expect(above(app)).toEqual([
      "   check",
      "",
      "    › Ran 2 commands",
      "",
      "  Checking the log.",
      "    › ran git log · ✓",
      "",
    ]);
    hit(app, "o", true);
    hit(app, "up");
    hit(app, "up");
    hit(app, "right");
    const review = above(app);
    const group = review.findIndex((row) => row.includes("Ran 2 commands"));
    expect(review.slice(group + 1, group + 4)).toEqual([
      "      › ran git status · ✓",
      "        thinking · Now the diff.",
      "      › ran git diff · ✓",
    ]);
  });

  test("live thinking follows its latest sentence and leaves when it commits", () => {
    const { app } = harness();
    app.handleEvent({ type: "message_end", message: user("why") });
    run(app, "r1", "read", { path: "a.ts" }, "a", { lines: 1 });
    app.handleEvent({ type: "message_start", message: assistant("") });
    const stream = (text: string) =>
      app.handleEvent({
        type: "message_update",
        message: thinking(text),
        delta: { kind: "thinking_delta", contentIndex: 0, text },
      } as AgentEvent);
    stream("Weighing the cach");
    expect(above(app).at(-2)).toBe("      thinking · Weighing the cach");
    stream("Weighing the cache. It is war");
    expect(above(app).at(-2)).toBe("    › thinking · Weighing the cache.");
    stream("Weighing the cache. It is warm.\n\n**Checking the key**\n\nThe key");
    expect(above(app).at(-2)).toBe("    › thinking · Checking the key");
    const message = thinking("Weighing the cache. It is warm.", "Because it is cached.");
    app.handleEvent({ type: "message_end", message });
    expect(above(app)).toEqual([
      "   why",
      "",
      "    › read a.ts · 1 line",
      "",
      "  Because it is cached.",
      "",
    ]);
  });

  test("committing streamed text moves rows from live to history without a repaint", () => {
    const { app } = harness();
    const written: string[] = [];
    const renderer = new FullScreenRenderer(
      new Terminal({ write: (data) => written.push(data), columns: 60, rows: 24, isTty: true }),
      0,
    );
    app.handleEvent({ type: "message_end", message: user("why") });
    run(app, "r1", "read", { path: "a.ts" }, "a", { lines: 1 });
    const message = assistant("Because it is cached.");
    app.handleEvent({ type: "message_start", message: assistant("") });
    app.handleEvent({
      type: "message_update",
      message,
      delta: { kind: "text_delta", contentIndex: 0, text: "Because it is cached." },
    } as AgentEvent);
    renderer.renderNow(app.renderFrame());
    const live = above(app);
    const before = written.length;

    app.handleEvent({ type: "message_end", message });
    renderer.renderNow(app.renderFrame());

    expect(above(app)).toEqual(live);
    expect(live).toEqual([
      "   why",
      "",
      "    › read a.ts · 1 line",
      "",
      "  Because it is cached.",
      "",
    ]);
    expect(written.length).toBe(before);
  });

  test("notices never stack blank rows and keep one blank before the composer", () => {
    const { app } = harness();
    app.appendTranscript(["", "  first notice", "", ""]);
    app.appendTranscript([""]);
    app.appendTranscript(["  second notice"]);
    expect(above(app)).toEqual(["  first notice", "", "  second notice", ""]);
  });

  test("an expanded user command keeps one blank before the agent's calls", () => {
    const { app } = harness();
    run(app, "u1", "bash", { command: "ls", userShell: true }, "README.md", { exitCode: 0 });
    run(app, "b1", "bash", { command: "bun test" }, "ok", { exitCode: 0 });
    expect(above(app)).toEqual(["  ⌄ $ ls · ✓", "    README.md", "", "    › ran bun test · ✓", ""]);
  });
});

describe("incremental transcript rows", () => {
  test("rows rebuilt from the first changed item always equal a full rebuild", () => {
    const { app } = harness();
    // An id no item has: a selection render bypasses the cache and rebuilds everything.
    const full = () =>
      (app as unknown as { transcriptRows(id: string): string[] }).transcriptRows("-");
    const check = () => expect(app.renderTranscript()).toEqual(full());
    const user = (text: string) => ({
      role: "user" as const,
      content: [{ type: "text" as const, text }],
      timestamp: 1,
    });
    const run = (id: string, toolName: string, args: unknown, details: unknown = {}) => {
      app.handleEvent({ type: "tool_execution_start", toolCallId: id, toolName, args });
      check();
      app.handleEvent({
        type: "tool_execution_end",
        toolCallId: id,
        result: {
          role: "toolResult",
          toolCallId: id,
          toolName,
          content: [{ type: "text", text: "ok" }],
          details,
          isError: false,
          timestamp: 1,
        },
      });
      check();
    };
    const plan = (status: string) => ({ items: [{ content: "ship it", status }] });

    for (let turn = 0; turn < 3; turn++) {
      feed(app, `turn ${turn}\r`);
      check();
      app.handleEvent({ type: "message_end", message: user(`turn ${turn}`) });
      check();
      app.handleEvent({
        type: "message_end",
        message: { ...assistant(""), content: [{ type: "thinking", thinking: "Looking" }] },
      });
      check();
      run(`r${turn}a`, "read", { path: "a.ts" }, { lines: 1 });
      run(`r${turn}b`, "read", { path: "b.ts" }, { lines: 1 });
      app.handleEvent({
        type: "web_search_end",
        search: {
          type: "webSearch",
          id: `w${turn}`,
          status: "completed",
          action: { type: "search", query: "q" },
        },
      });
      check();
      run(`p${turn}`, "todo", plan("in_progress"), plan("in_progress"));
      app.handleEvent({ type: "message_end", message: assistant(`Step ${turn} done.`) });
      check();
      run(`b${turn}`, "bash", { command: "bun test" }, { exitCode: 0 });
      run(`b${turn}x`, "bash", { command: "bun x" }, { exitCode: 0 });
      app.appendTranscript(["", `  notice ${turn}`, ""]);
      check();
      app.handleEvent({ type: "agent_end", reason: "done" } as AgentEvent);
      check();
    }
    expect(app.renderTranscript().map(stripAnsi).join("\n")).toContain("plan");
  });
});

describe("activity summaries count what happened", () => {
  const call = (
    app: App,
    id: string,
    toolName: string,
    args: unknown,
    details: unknown,
    isError = false,
  ) => {
    app.handleEvent({ type: "tool_execution_start", toolCallId: id, toolName, args });
    app.handleEvent({
      type: "tool_execution_end",
      toolCallId: id,
      result: {
        role: "toolResult",
        toolCallId: id,
        toolName,
        content: [{ type: "text", text: isError ? "oldString was not found" : "ok" }],
        details,
        isError,
        timestamp: 1,
      },
    });
  };
  const diff = (path: string, added: number, removed: number, approximate?: boolean) => ({
    diff: { path, added, removed, hunks: [], ...(approximate ? { approximate } : {}) },
  });
  const rows = (app: App) => app.renderTranscript().map(stripAnsi);

  test("an edit group counts distinct files, names failures, and leaves them out of totals", () => {
    const { app } = harness();
    call(app, "e1", "edit", { path: "a.ts" }, diff("a.ts", 3, 1));
    call(app, "e2", "edit", { path: "a.ts" }, {}, true);
    call(app, "e3", "edit", { path: "./a.ts" }, diff("a.ts", 1, 0));
    call(app, "e4", "write", { path: "b.ts" }, { created: true, ...diff("b.ts", 4, 0) });
    call(app, "e5", "edit", { path: "c.ts" }, {}, true);
    expect(rows(app)).toEqual(["    › Edited 2 files +8 −1, 2 failed"]);
  });

  test("a group of only failed edits says so", () => {
    const { app } = harness();
    call(app, "e1", "edit", { path: "a.ts" }, {}, true);
    call(app, "e2", "edit", { path: "a.ts" }, {}, true);
    expect(rows(app)).toEqual(["    › 2 calls failed"]);
  });

  test("exploration counts a file read twice once", () => {
    const { app } = harness();
    call(app, "r1", "read", { path: "a.ts" }, { lines: 1 });
    call(app, "r2", "read", { path: "a.ts", offset: 5 }, { lines: 1 });
    call(app, "r3", "read", { path: "b.ts" }, { lines: 1 });
    expect(rows(app)).toEqual(["    › Explored 2 files"]);
  });

  test("approximate counts are marked on the row, the group and the expanded diff", () => {
    const { app } = harness();
    call(app, "w1", "write", { path: "big.ts" }, diff("big.ts", 900, 880, true));
    expect(rows(app)).toEqual(["    › updated big.ts ≈ +900 −880"]);
    call(app, "e1", "edit", { path: "c.ts" }, diff("c.ts", 1, 1));
    expect(rows(app)).toEqual(["    › Edited 2 files ≈ +901 −881"]);

    const registry = new RendererRegistry();
    registry.registerAll(codingRenderers);
    const expanded = registry
      .render(
        {
          toolName: "write",
          args: { path: "big.ts" },
          expanded: true,
          result: {
            role: "toolResult",
            toolCallId: "w",
            toolName: "write",
            content: [{ type: "text", text: "ok" }],
            details: diff("big.ts", 1, 1, true),
            isError: false,
            timestamp: 1,
          },
        },
        { width: 100, depth: "none" },
      )
      .map(stripAnsi);
    expect(expanded[1]).toBe(
      "    ≈ too many changes for a line diff: the changed region is shown whole",
    );
  });
});

describe("housekeeping rows", () => {
  const end = (
    app: App,
    id: string,
    toolName: string,
    text: string,
    details?: unknown,
    isError = false,
  ) =>
    app.handleEvent({
      type: "tool_execution_end",
      toolCallId: id,
      result: {
        role: "toolResult",
        toolCallId: id,
        toolName,
        content: [{ type: "text", text }],
        ...(details !== undefined ? { details } : {}),
        isError,
        timestamp: 1,
      },
    });
  const startCall = (app: App, id: string, toolName: string, args: unknown) =>
    app.handleEvent({ type: "tool_execution_start", toolCallId: id, toolName, args });
  const rows = (app: App) => app.renderTranscript().map(stripAnsi);

  test("a check is one quiet row naming the target and what it found", () => {
    const { app } = harness();
    startCall(app, "o1", "task_output", { taskId: "task_1" });
    end(app, "o1", "task_output", "a\nb\nc\n\n[still running after waiting 10s]", {
      taskId: "task_1",
      status: "running",
      exitCode: null,
      waitedMs: 10_000,
    });
    expect(rows(app)).toEqual(["    › checked task_1 · still running after 10s"]);
  });

  test("a check that only read says running, and a cancelled wait says so", () => {
    const { app } = harness();
    startCall(app, "o1", "task_output", { taskId: "task_1", timeoutMs: 0 });
    end(app, "o1", "task_output", "a\n\n\n[still running]", {
      taskId: "task_1",
      status: "running",
      exitCode: null,
    });
    expect(rows(app)).toEqual(["    › checked task_1 · running"]);
    const second = harness().app;
    startCall(second, "o1", "task_output", { taskId: "task_1" });
    end(second, "o1", "task_output", "(no new output)\n\n[still running; the wait was cancelled]", {
      taskId: "task_1",
      status: "running",
      exitCode: null,
      waitCancelled: true,
    });
    expect(rows(second)).toEqual(["    › checked task_1 · still running · wait cancelled"]);
  });

  test("a check that finds a shell ended leaves no row once its exit row is shown", () => {
    const { app } = harness();
    app.setWidth(100);
    startCall(app, "b1", "bash", { command: "sleep 30", run_in_background: true });
    app.handleEvent({
      type: "task_started",
      taskId: "task_2",
      command: "sleep 30",
      background: true,
    });
    end(app, "b1", "bash", "started", { taskId: "task_2", command: "sleep 30", background: true });
    startCall(app, "o1", "task_output", { taskId: "task_2", timeoutMs: 60_000 });
    app.handleEvent({ type: "task_output", taskId: "task_2", chunk: "tests done\n" });
    app.handleEvent({ type: "task_exited", taskId: "task_2", exitCode: 0, status: "exited" });
    end(app, "o1", "task_output", "tests done\n\n\n[exited (exit 0)]", {
      taskId: "task_2",
      status: "exited",
      exitCode: 0,
    });
    const shown = rows(app).join("\n");
    expect(shown).toContain("ran sleep 30");
    expect(shown).not.toContain("checked");
  });

  test("consecutive checks fold into one row with each target's latest state", () => {
    const { app } = harness();
    for (const [id, status, body] of [
      ["o1", "running", "(no new output)\n\n[still running]"],
      ["o2", "running", "x\n\n[still running]"],
      ["o3", "exited", "done\n\n[exited (exit 0)]"],
    ] as const) {
      startCall(app, id, "task_output", { taskId: "task_1" });
      end(app, id, "task_output", body, {
        taskId: "task_1",
        status,
        exitCode: status === "exited" ? 0 : null,
      });
    }
    startCall(app, "s1", "subagent_status", { subagentId: "sa-c9d014" });
    end(app, "s1", "subagent_status", "sa-c9d014 · done", {
      subagentId: "sa-c9d014",
      status: "done",
    });
    startCall(app, "l1", "task_list", {});
    end(app, "l1", "task_list", "task_1 · exited (exit 0) · bun run ci");
    expect(rows(app)).toEqual(["    › checked task_1 ×3 · exited 0, sa-c9d014 · done, tasks…"]);
    app.setWidth(120);
    expect(rows(app)).toEqual([
      "    › checked task_1 ×3 · exited 0, sa-c9d014 · done, tasks · 1 task, 0 running",
    ]);

    const app2 = harness().app;
    startCall(app2, "k1", "task_kill", { taskId: "task_2" });
    end(app2, "k1", "task_kill", "Killed task_2.");
    startCall(app2, "o9", "task_output", { taskId: "task_9" });
    end(app2, "o9", "task_output", "No such task: task_9", undefined, true);
    expect(rows(app2)).toEqual(["    › checked task_2 · stopped, task_9 · No such task: task…"]);
  });

  test("a check whose arguments are still streaming does not guess its wait", () => {
    const { app } = harness();
    const streamed = (args: unknown, kind: "toolcall_delta" | "toolcall_end") =>
      app.handleEvent({
        type: "message_update",
        message: {
          ...assistant(""),
          content: [{ type: "toolCall", id: "o1", name: "task_output", arguments: args }],
        },
        delta: { kind, contentIndex: 0, ...(kind === "toolcall_end" ? { toolCallId: "o1" } : {}) },
      } as AgentEvent);
    streamed({ taskId: "task_1" }, "toolcall_delta");
    expect(app.renderBottom().map(stripAnsi)).toContain("    › checking task_1");
    streamed({ taskId: "task_1", timeoutMs: 300_000 }, "toolcall_end");
    expect(app.renderBottom().map(stripAnsi)).toContain("    › waiting on task_1 · up to 300s");
  });

  test("a waiting check says what it waits on while it runs", () => {
    const { app } = harness();
    startCall(app, "o1", "task_output", { taskId: "task_1", timeoutMs: 120_000 });
    startCall(app, "s1", "subagent_status", { subagentId: "sa-1" });
    const live = app.renderBottom().map(stripAnsi);
    expect(live).toContain("    › waiting on task_1 · up to 120s");
    expect(live).toContain("    › checking sa-1");
  });

  const RELEASE = "gh run watch 47415700277 --exit-status --interval 20 --compact";
  const CI = "gh run watch 47415694461 --exit-status --interval 20 --compact";
  const shell = (app: App, taskId: string, command: string, startedAt?: number) =>
    app.handleEvent({
      type: "task_started",
      taskId,
      command,
      background: true,
      ...(startedAt !== undefined ? { startedAt } : {}),
    });

  test("a wait names the shell by its command, and so does the check it leaves", () => {
    const { app } = harness();
    app.setWidth(100);
    shell(app, "task_2", RELEASE);
    startCall(app, "o1", "task_output", { taskId: "task_2", timeoutMs: 115_000 });
    expect(app.renderBottom().map(stripAnsi)).toContain(
      "    › waiting on gh run watch 47415700277 … · up to 115s",
    );
    end(app, "o1", "task_output", "x\n\n[still running]", { taskId: "task_2", status: "running" });
    expect(rows(app)).toContain("    › checked gh run watch 47415700277 … · running");
  });

  test("waits running at once share one block with a row per shell and no output", () => {
    let now = 1_000_000;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    try {
      const { app } = harness();
      app.setWidth(100);
      shell(app, "task_2", RELEASE, now - 4_000);
      shell(app, "task_3", CI, now - 4_000);
      startCall(app, "o1", "task_output", { taskId: "task_2", timeoutMs: 115_000 });
      startCall(app, "o2", "task_output", { taskId: "task_3", timeoutMs: 105_000 });
      for (const id of ["o1", "o2"]) {
        app.handleEvent({
          type: "tool_execution_update",
          toolCallId: id,
          partial: [{ type: "text", text: "JOBS\n* verify (ID 145330705830)\n" }],
        });
      }
      now += 54_000;
      const live = app.renderBottom().map(stripAnsi);
      const head = live.indexOf("    › waiting on 2 shells · up to 115s · 54s");
      expect(head).toBeGreaterThan(-1);
      expect(live.slice(head + 1, head + 3)).toEqual([
        "        $ gh run watch 47415700277 … · running 58s",
        "        $ gh run watch 47415694461 … · running 58s",
      ]);
      expect(live.join("\n")).not.toContain("verify (ID");
    } finally {
      clock.mockRestore();
    }
  });

  test("review keeps waits as their block, without output", () => {
    const { app } = harness();
    app.setWidth(100);
    for (const [taskId, command] of [
      ["task_2", RELEASE],
      ["task_3", CI],
    ] as const) {
      startCall(app, `b-${taskId}`, "bash", { command, run_in_background: true });
      shell(app, taskId, command);
      end(app, `b-${taskId}`, "bash", "started", { taskId, command, background: true });
    }
    startCall(app, "o1", "task_output", { taskId: "task_2", timeoutMs: 60_000 });
    startCall(app, "o2", "task_output", { taskId: "task_3", timeoutMs: 60_000 });
    app.handleEvent({
      type: "tool_execution_update",
      toolCallId: "o1",
      partial: [{ type: "text", text: "build step 34\nbuild step 35\n" }],
    });
    feed(app, "\u000f");
    const screen = app.renderScreen().map(stripAnsi).join("\n");
    expect(screen).toContain("↑↓ select");
    expect(screen).toContain("waiting on 2 shells · up to 60s");
    expect(screen).not.toContain("build step");
  });

  test("in review a running shell is selectable at its started row, not added below", () => {
    const { app } = harness();
    app.setWidth(100);
    const started = (id: string, command: string) => {
      startCall(app, `b-${id}`, "bash", { command, run_in_background: true });
      shell(app, id, command);
      end(app, `b-${id}`, "bash", "started", { taskId: id, command, background: true });
    };
    started("task_2", "sleep 30");
    app.handleEvent({ type: "message_end", message: assistant("Both are running.") });
    started("task_3", "sleep 40");
    app.handleEvent({ type: "task_output", taskId: "task_2", chunk: "tests done\n" });
    const shown = () =>
      app
        .renderScreen()
        .map(stripAnsi)
        .filter((row) => row.includes("sleep"));

    expect(shown()).toEqual([
      "      started sleep 30 · background",
      "      started sleep 40 · background",
    ]);
    feed(app, "\u000f");
    expect(shown()).toEqual([
      "    › running sleep 30 · task_2 bg",
      "    ❯ running sleep 40 · task_3 bg",
    ]);
    const screen = app.renderScreen().map(stripAnsi);
    expect(screen.findIndex((row) => row.includes("sleep 30"))).toBeLessThan(
      screen.findIndex((row) => row.includes("Both are running.")),
    );

    press(app, "up");
    press(app, "right");
    expect(app.renderScreen().map(stripAnsi).join("\n")).toContain("tests done");

    app.handleEvent({ type: "task_exited", taskId: "task_2", exitCode: 0, status: "exited" });
    expect(shown()).toContain("      started sleep 30 · background");
    press(app, "escape");
    expect(shown().slice(0, 2)).toEqual([
      "      started sleep 30 · background",
      "      started sleep 40 · background",
    ]);
  });

  test("a check between commands stays inside their step", () => {
    const { app } = harness();
    for (const id of ["b1", "b2"]) {
      startCall(app, id, "bash", { command: `echo ${id}` });
      end(app, id, "bash", id, { exitCode: 0, durationMs: 5 });
    }
    startCall(app, "o1", "task_output", { taskId: "task_1" });
    end(app, "o1", "task_output", "x\n\n[exited (exit 0)]", {
      taskId: "task_1",
      status: "exited",
      exitCode: 0,
    });
    startCall(app, "b3", "bash", { command: "echo b3" });
    end(app, "b3", "bash", "b3", { exitCode: 0, durationMs: 5 });
    expect(rows(app)).toEqual(["    › Ran 3 commands"]);
    app.setAllExpanded(true);
    expect(rows(app).some((row) => row.includes("checked task_1 · exited 0"))).toBe(true);
  });

  test("shells whose short commands read alike are named in full", () => {
    const { app } = harness();
    app.setWidth(120);
    shell(app, "task_1", "bun test --filter parser");
    shell(app, "task_2", "bun test --filter session");
    startCall(app, "o1", "task_output", { taskId: "task_1", timeoutMs: 60_000 });
    startCall(app, "o2", "task_output", { taskId: "task_2", timeoutMs: 60_000 });
    const live = app.renderBottom().map(stripAnsi).join("\n");
    expect(live).toContain("$ bun test --filter parser");
    expect(live).toContain("$ bun test --filter session");
  });

  test("a replayed session names checked shells by the command that started them", () => {
    const { app } = harness();
    app.setWidth(100);
    const call = (id: string, name: string, args: unknown) => ({
      role: "assistant" as const,
      content: [{ type: "toolCall" as const, id, name, arguments: args }],
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      model: "fake/fake-1",
      stopReason: "toolUse" as const,
      timestamp: 1,
    });
    const result = (id: string, name: string, text: string, details: unknown) => ({
      role: "toolResult" as const,
      toolCallId: id,
      toolName: name,
      content: [{ type: "text" as const, text }],
      details,
      isError: false,
      timestamp: 1,
    });
    app.replaceTranscript([
      call("b1", "bash", { command: RELEASE, run_in_background: true }),
      result("b1", "bash", "Started task_2 in the background.", {
        taskId: "task_2",
        command: RELEASE,
        background: true,
      }),
      call("o1", "task_output", { taskId: "task_2" }),
      result("o1", "task_output", "done\n\n[exited (exit 0)]", {
        taskId: "task_2",
        status: "exited",
        exitCode: 0,
      }),
    ] as AgentMessage[]);
    expect(rows(app)).toContain("    › checked gh run watch 47415700277 … · exited 0");
  });

  test("a group summary of checks is not bold", () => {
    const { app } = harness({}, { depth: "ansi16" });
    for (const id of ["o1", "o2"]) {
      startCall(app, id, "task_output", { taskId: "task_1" });
      end(app, id, "task_output", "x\n\n[still running]", { taskId: "task_1", status: "running" });
    }
    expect(app.renderTranscript()[0]).not.toContain("\u001b[1m");
  });
});

describe("provider text and stalls", () => {
  test("a silent model call says how long it has produced nothing, and clears on output", () => {
    let now = 1_000_000;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    try {
      const { app } = harness();
      const runningRow = () =>
        stripAnsi(app.renderBottom().find((row) => row.includes("esc interrupt")) ?? "");
      app.handleEvent({ type: "agent_start" });
      app.handleEvent({ type: "turn_start" });
      now += 44_000;
      expect(runningRow()).not.toContain("no output");
      now += 1_000;
      expect(runningRow()).toContain("45s · no output for 45s · esc interrupt");
      now += 17_000;
      expect(runningRow()).toContain("no output for 1m 2s");

      app.handleEvent({
        type: "message_update",
        message: assistant(""),
        delta: { kind: "thinking_delta", contentIndex: 0, text: "Planning" },
      } as AgentEvent);
      expect(runningRow()).not.toContain("no output");

      app.handleEvent({ type: "message_end", message: assistant("Done.") });
      now += 120_000;
      // A tool or the idle gap after the call is not a silent model.
      expect(runningRow()).not.toContain("no output");
    } finally {
      clock.mockRestore();
    }
  });

  test("assistant text from an older session loses provider citation markup", () => {
    const { app } = harness();
    const markup = "Mercury 3. \ue200cite\ue202turn0view0\ue202turn0view2\ue201 Next.";
    app.replaceTranscript([assistant(markup)]);
    const rows = app.renderTranscript().map(stripAnsi);
    expect(rows).toContain("  Mercury 3. Next.");
    expect(rows.join("\n")).not.toContain("\ue200");

    app.handleEvent({ type: "message_start", message: assistant("") });
    app.handleEvent({
      type: "message_update",
      message: assistant(markup),
      delta: { kind: "text_delta", contentIndex: 0, text: markup },
    } as AgentEvent);
    expect(app.renderBottom().map(stripAnsi)).toContain("  Mercury 3. Next.");
  });

  test("the same code points elsewhere, such as font icons in output, are kept", () => {
    const { app } = harness();
    app.handleEvent({
      type: "tool_execution_start",
      toolCallId: "b1",
      toolName: "bash",
      args: { command: "ls" },
    });
    app.handleEvent({
      type: "tool_execution_end",
      toolCallId: "b1",
      result: {
        role: "toolResult",
        toolCallId: "b1",
        toolName: "bash",
        content: [{ type: "text", text: "\ue200cite\ue201 icon" }],
        details: { exitCode: 0 },
        isError: false,
        timestamp: 1,
      },
    });
    feed(app, "\u000f");
    press(app, "right");
    expect(app.renderScreen().join("\n")).toContain("\ue200cite\ue201 icon");
  });
});

describe("image attachments", () => {
  const image = (data: string) => ({ type: "image" as const, mimeType: "image/png", data });

  test("an attached image shows as a marker and goes with the message after it", () => {
    const sent: { text: string; content: unknown }[] = [];
    const { app } = harness({ onSubmit: (text, content) => void sent.push({ text, content }) });
    feed(app, "compare");
    app.attachImage(image("AAA"), { width: 1280, height: 720 });
    feed(app, "with this");
    expect(app.renderBottom().map(stripAnsi).join("\n")).toContain(
      "compare [image 1 · 1280×720] with this",
    );
    press(app, "return");
    expect(sent).toEqual([
      {
        text: "compare [image 1 · 1280×720] with this",
        content: [
          { type: "text", text: "compare [image 1 · 1280×720]" },
          image("AAA"),
          { type: "text", text: " with this" },
        ],
      },
    ]);
  });

  test("backspace removes a marker whole, and its image with it", () => {
    const sent: { text: string; content: unknown }[] = [];
    const { app } = harness({ onSubmit: (text, content) => void sent.push({ text, content }) });
    feed(app, "look");
    app.attachImage(image("AAA"), { width: 10, height: 20 });
    press(app, "backspace");
    press(app, "backspace");
    press(app, "return");
    expect(sent).toEqual([{ text: "look ", content: undefined }]);
  });

  test("a queued message and a sent-now message carry their images too", () => {
    const queued: unknown[] = [];
    const { app: queuing } = harness({
      onFollowUp: (_text, content) => {
        queued.push(content);
        return true;
      },
    });
    queuing.handleEvent({ type: "agent_start" });
    queuing.attachImage(image("AAA"), { width: 1, height: 1 });
    press(queuing, "return");
    expect(queued).toEqual([[{ type: "text", text: "[image 1 · 1×1] " }, image("AAA")]]);

    const steered: unknown[] = [];
    const { app } = harness({
      onSteer: (_text, content) => {
        steered.push(content);
        return true;
      },
    });
    app.handleEvent({ type: "agent_start" });
    app.attachImage(image("BBB"), { width: 1, height: 1 });
    press(app, "tab");
    expect(steered).toEqual([[{ type: "text", text: "[image 1 · 1×1] " }, image("BBB")]]);
  });

  test("the surface may take a paste; otherwise it is typed", () => {
    const pasted: string[] = [];
    const { app, submitted } = harness({
      onPaste: (text) => {
        pasted.push(text);
        return text.endsWith(".png");
      },
    });
    app.handleInput({ type: "paste", text: "/tmp/shot.png" });
    app.handleInput({ type: "paste", text: "hello" });
    press(app, "return");
    expect(pasted).toEqual(["/tmp/shot.png", "hello"]);
    expect(submitted).toEqual(["hello"]);
  });

  test("ctrl+v asks the surface for a clipboard image only when it can attach one", () => {
    let asked = 0;
    const { app } = harness({ onPasteImage: () => void asked++ });
    feed(app, "\u0016");
    expect(asked).toBe(1);
    const plain = harness();
    feed(plain.app, "\u0016x");
    press(plain.app, "return");
    expect(plain.submitted).toEqual(["x"]);
  });
});

describe("subagents and shells panel", () => {
  const progress = (event: Record<string, unknown>) => ({
    type: "subagent-progress",
    kind: "task",
    description: "port the parser",
    model: "fake/fake-1",
    thinkingLevel: "medium",
    event,
  });
  const callMessage = (id: string, path: string) => ({
    ...assistant(""),
    content: [{ type: "toolCall", id, name: "read", arguments: { path } }],
  });
  const startSubagent = (app: App, id = "task-1") => {
    app.handleEvent({ type: "agent_start" });
    app.handleEvent({
      type: "tool_execution_start",
      toolCallId: id,
      toolName: "task",
      args: { description: "port the parser", prompt: "Port the parser to the new API." },
      backgroundable: true,
    });
    app.handleEvent({
      type: "tool_execution_update",
      toolCallId: id,
      partial: [],
      details: progress({ type: "message", message: callMessage("r1", "parser.ts") }),
    });
  };
  const startShell = (app: App, taskId = "task_1", command = "bun dev") => {
    app.handleEvent({
      type: "tool_execution_start",
      toolCallId: `c-${taskId}`,
      toolName: "bash",
      args: { command, run_in_background: true },
    });
    app.handleEvent({ type: "task_started", taskId, command, background: true });
    app.handleEvent({
      type: "tool_execution_end",
      toolCallId: `c-${taskId}`,
      result: {
        role: "toolResult",
        toolCallId: `c-${taskId}`,
        toolName: "bash",
        content: [{ type: "text", text: "started" }],
        details: { taskId, command, background: true },
        isError: false,
        timestamp: 1,
      },
    });
  };
  const bottom = (app: App) => app.renderBottom().map(stripAnsi);
  const screen = (app: App) => app.renderScreen().map(stripAnsi).join("\n");

  test("↓ on an empty composer opens the panel only while something runs", () => {
    const { app } = harness();
    press(app, "down");
    expect(app.currentMode).toBe("composing");

    startSubagent(app);
    feed(app, "draft");
    press(app, "down");
    expect(app.currentMode).toBe("composing");
    for (let i = 0; i < 5; i++) press(app, "backspace");

    press(app, "down");
    expect(app.currentMode).toBe("tasks");
    const panel = bottom(app);
    expect(panel.some((line) => line.startsWith("  ── subagents ─"))).toBe(true);
    expect(panel.join("\n")).toContain("❯ ⠋ port the parser");
    expect(panel.join("\n")).toContain("read parser.ts · 1 action");
    expect(panel.join("\n")).not.toContain("←/→ tabs");

    press(app, "up");
    expect(app.currentMode).toBe("composing");
  });

  test("the panel's overflow line follows the scroll window", () => {
    const { app } = harness();
    for (let i = 1; i <= 8; i++) startSubagent(app, `task-${i}`);
    press(app, "down");
    expect(bottom(app).join("\n")).toContain("… 2 more");

    for (let i = 0; i < 4; i++) press(app, "down");
    expect(bottom(app).join("\n")).toContain("… 1 above · 1 more");

    for (let i = 0; i < 3; i++) press(app, "down");
    const panel = bottom(app).join("\n");
    expect(panel).toContain("… 2 above");
    expect(panel).not.toContain("more");
  });

  test("a tab shows only while it has something running", () => {
    const { app } = harness();
    startSubagent(app);
    startShell(app);
    press(app, "down");
    expect(bottom(app).join("\n")).toContain("subagents  shells");
    press(app, "right");
    expect(bottom(app).join("\n")).toContain("$ bun dev");

    app.handleEvent({ type: "task_exited", taskId: "task_1", exitCode: 0, status: "exited" });
    const panel = bottom(app);
    expect(panel.some((line) => line.startsWith("  ── subagents ─"))).toBe(true);
    expect(panel.join("\n")).toContain("port the parser");
  });

  test("a styled shell command fills the panel's label column", () => {
    const { app } = harness({}, { depth: "truecolor" });
    app.setWidth(110);
    startShell(app, "task_2", "gh run watch 47415700277 --exit-status --interval 20 --compact");
    press(app, "down");
    expect(bottom(app).join("\n")).toContain("$ gh run watch 47415700277 --exit-status --int…");
  });

  test("typing in the panel gives the composer back with the key", () => {
    const { app } = harness();
    startSubagent(app);
    press(app, "down");
    feed(app, "h");
    expect(app.currentMode).toBe("composing");
    expect(app.editor.text).toBe("h");
  });

  test("x twice stops the selected subagent by its call's id", () => {
    const stopped: string[] = [];
    const { app } = harness({ onStopBackground: (id) => void stopped.push(id) });
    startSubagent(app);
    press(app, "down");
    feed(app, "x");
    expect(bottom(app).join("\n")).toContain("x again to stop");
    feed(app, "x");
    expect(stopped).toEqual(["task-1"]);
  });

  test("a subagent's window replays its work and messages it", () => {
    const sent: { id: string; text: string }[] = [];
    const { app } = harness({ onMessageSubagent: (id, text) => sent.push({ id, text }) > 0 });
    startSubagent(app);
    press(app, "down");
    press(app, "return");

    expect(app.renderFrame().alternate).toBe(true);
    let view = screen(app);
    expect(view).toContain("brief from mu");
    expect(view).toContain("Port the parser to the new API.");
    expect(view).toContain("read parser.ts");
    expect(view).toContain("── port the parser · 1 of 1 running");
    expect(view).toContain("esc back");

    feed(app, "keep the old name\r");
    expect(sent).toEqual([{ id: "task-1", text: "keep the old name" }]);
    expect(screen(app)).toContain("▹ keep the old name · sending");

    const user = {
      role: "user",
      content: [{ type: "text", text: "keep the old name" }],
      timestamp: 1,
    };
    app.handleEvent({
      type: "tool_execution_update",
      toolCallId: "task-1",
      partial: [],
      details: progress({ type: "message", message: user, from: "user" }),
    });
    app.handleEvent({
      type: "tool_execution_update",
      toolCallId: "task-1",
      partial: [],
      details: progress({
        type: "message",
        message: { ...user, content: [{ type: "text", text: "also add a test" }] },
        from: "parent",
      }),
    });
    view = screen(app);
    expect(view).toContain("keep the old name · steered");
    expect(view).not.toContain("▹ keep the old name");
    expect(view).toContain("also add a test · from mu");

    feed(app, "draft");
    press(app, "escape");
    expect(app.editor.text).toBe("");
    press(app, "escape");
    expect(app.currentMode).toBe("tasks");
    expect(app.renderFrame().alternate).toBeUndefined();
  });

  test("a finished subagent's window stays open and takes no messages", () => {
    const { app } = harness({ onMessageSubagent: () => true });
    startSubagent(app);
    press(app, "down");
    press(app, "return");
    app.handleEvent({
      type: "tool_execution_end",
      toolCallId: "task-1",
      result: {
        role: "toolResult",
        toolCallId: "task-1",
        toolName: "task",
        content: [{ type: "text", text: "Ported." }],
        isError: false,
        timestamp: 1,
      },
    });
    const view = screen(app);
    expect(view).toContain("── port the parser · done");
    expect(view).toContain("takes no messages");
    press(app, "escape");
    expect(app.currentMode).toBe("composing");
  });

  test("a shell's window is a read-only log that scrolls and can stop the command", () => {
    const stopped: string[] = [];
    const { app } = harness({ onStopBackground: (id) => void stopped.push(id) });
    app.setSize(60, 12);
    startShell(app);
    app.handleEvent({
      type: "task_output",
      taskId: "task_1",
      chunk: Array.from({ length: 30 }, (_, i) => `line ${i}`)
        .join("\n")
        .concat("\n"),
    });
    press(app, "down");
    press(app, "return");

    let rows = app.renderFrame().transcript.map(stripAnsi);
    expect(rows[0]).toStartWith("  ── $ bun dev · running");
    expect(rows.at(-1)).toBe("  line 29");
    feed(app, "typed");
    expect(screen(app)).not.toContain("typed");

    app.handleInput({ type: "scroll", direction: "up", column: 1, row: 1 });
    rows = app.renderFrame().transcript.map(stripAnsi);
    expect(rows.at(-1)).toBe("  ↓ 3 newer lines");
    press(app, "end");
    expect(app.renderFrame().transcript.map(stripAnsi).at(-1)).toBe("  line 29");

    feed(app, "x");
    expect(screen(app)).toContain("x again to stop");
    feed(app, "x");
    expect(stopped).toEqual(["task_1"]);
    app.handleEvent({ type: "task_exited", taskId: "task_1", exitCode: null, status: "killed" });
    expect(app.renderFrame().transcript.map(stripAnsi)[0]).toStartWith("  ── $ bun dev · killed");
    press(app, "escape");
    expect(app.currentMode).toBe("composing");
  });

  test("a message sent now while subagents run says it waits for them", () => {
    const { app } = harness();
    app.setSize(100, 30);
    startSubagent(app);
    feed(app, "use the new API everywhere\t");
    expect(bottom(app).join("\n")).toContain(
      "▹ use the new API everywhere · sending · waits for 1 subagent",
    );
  });
});

describe("parallel calls ending out of order", () => {
  test("each committed row is drawn once", () => {
    const { app } = harness();
    app.handleEvent({ type: "agent_start" });
    for (const id of ["a", "b", "c"]) {
      app.handleEvent({
        type: "tool_execution_start",
        toolCallId: id,
        toolName: "task",
        args: { description: `count ${id}`, prompt: "x" },
      });
    }
    for (const id of ["b", "c", "a"]) {
      app.handleEvent({
        type: "tool_execution_end",
        toolCallId: id,
        result: {
          role: "toolResult",
          toolCallId: id,
          toolName: "task",
          content: [{ type: "text", text: id }],
          details: {
            type: "subagent",
            kind: "task",
            description: `count ${id}`,
            model: "fake/fake-1",
            thinkingLevel: "low",
            durationMs: 5,
            messages: [],
            usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
            reason: "done",
          },
          isError: false,
          timestamp: 1,
        },
      });
    }
    const rows = app.renderTranscript().map(stripAnsi).join("\n");
    for (const id of ["a", "b", "c"]) expect(rows.split(`count ${id}`).length - 1).toBe(1);
  });
});

describe("unfinished work in review", () => {
  const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  type Block = Extract<AgentMessage, { role: "assistant" }>["content"][number];
  const message = (content: Block[]): Extract<AgentMessage, { role: "assistant" }> => ({
    role: "assistant",
    content,
    model: "fake/fake-1",
    usage,
    stopReason: "toolUse",
    timestamp: 1,
  });
  const call = (id: string, name: string, args: unknown): Block =>
    ({ type: "toolCall", id, name, arguments: args }) as Block;
  const streamed = (content: Block[], index: number, done = false): AgentEvent => ({
    type: "message_update",
    message: message(content),
    delta: done
      ? { kind: "toolcall_end", contentIndex: index, toolCallId: "" }
      : { kind: "toolcall_delta", contentIndex: index, argsFragment: "" },
  });
  const screen = (app: App) => app.renderScreen().map(stripAnsi).join("\n");
  const lines = (count: number) =>
    Array.from({ length: count }, (_, index) => `line ${index + 1}`).join("\n");

  test("a write still being written opens to its newest numbered rows", () => {
    const { app } = harness();
    app.registry.setFileProbe({ occurrences: () => undefined, exists: () => false });
    app.handleEvent(streamed([call("write-1", "write", { path: "a.ts", content: lines(40) })], 0));
    feed(app, "\u000f");
    press(app, "right");

    const shown = screen(app);
    expect(shown).toContain("❯ write a.ts · +40 −0");
    expect(shown).toMatch(/ 40 \+ line 40$/m);
    expect(shown).toMatch(/… \d+ earlier lines/);
    expect(shown).not.toMatch(/ 1 \+ line 1$/m);
  });

  test("over an existing file the streamed rows are unmarked", () => {
    const { app } = harness();
    app.registry.setFileProbe({ occurrences: () => undefined, exists: () => true });
    app.handleEvent(streamed([call("write-1", "write", { path: "a.ts", content: lines(3) })], 0));
    feed(app, "\u000f");
    press(app, "right");

    const shown = screen(app);
    expect(shown).toMatch(/ 3 {3}line 3$/m);
    expect(shown).not.toContain("+ line 3");
  });

  test("an edit being written shows repeated rows as context, then old and new rows", () => {
    const { app } = harness();
    const edit = { path: "a.ts", edits: [{ oldString: "a\nb\nc", newString: "a\nB\nc2" }] };
    app.handleEvent(streamed([call("edit-1", "edit", edit)], 0, true));
    feed(app, "\u000f");
    press(app, "right");

    const body = screen(app)
      .split("\n")
      .filter((row) => /^ {10}[ +−] /.test(row))
      .map((row) => row.trim());
    expect(body).toEqual(["a", "− b", "− c", "+ B", "+ c2"]);
  });

  test("an edit's rows repeated at the end become context once its text is complete", () => {
    const { app } = harness();
    const edit = (newString: string) => ({
      path: "a.ts",
      edits: [{ oldString: "function hit() {\n  hp--;\n}", newString }],
    });
    const full = "let shake = 0;\n\nfunction hit() {\n  hp--;\n}";
    const body = () =>
      screen(app)
        .split("\n")
        .filter((row) => /^ {10}[ +−]( |$)/.test(row))
        .map((row) => row.trim());

    app.handleEvent(streamed([call("edit-1", "edit", edit(full))], 0));
    feed(app, "\u000f");
    press(app, "right");
    // Still streaming: more text could follow, so nothing at the end is matched yet.
    expect(body()).toContain("− function hit() {");

    app.handleEvent(streamed([call("edit-1", "edit", edit(full))], 0, true));
    expect(body()).toEqual(["+ let shake = 0;", "+", "function hit() {", "hp--;", "}"]);
  });

  test("an opened write stays open and selected when it commits into a group", () => {
    const { app } = harness();
    app.registry.setFileProbe({ occurrences: () => undefined, exists: () => false });
    const first = call("write-1", "write", { path: "a.ts", content: "one\ntwo" });
    const second = call("write-2", "write", { path: "b.ts", content: "three\nfour" });
    app.handleEvent(streamed([first, second], 1));
    feed(app, "\u000f");
    press(app, "right");
    expect(screen(app)).toMatch(/❯ write b\.ts · \+2 −0\n\s+1 \+ three/);

    app.handleEvent({ type: "message_end", message: message([first, second]) });
    for (const [id, path, text] of [
      ["write-1", "a.ts", ["one", "two"]],
      ["write-2", "b.ts", ["three", "four"]],
    ] as const) {
      app.handleEvent({
        type: "tool_execution_start",
        toolCallId: id,
        toolName: "write",
        args: { path, content: text.join("\n") },
      });
      const diff = {
        path,
        added: 2,
        removed: 0,
        hunks: ["@@ -0,0 +1,2 @@", ...text.map((t) => `+${t}`)],
      };
      app.handleEvent({
        type: "tool_execution_end",
        toolCallId: id,
        result: {
          role: "toolResult",
          toolCallId: id,
          toolName: "write",
          content: [{ type: "text", text: `Created ${path}` }],
          details: { path, created: true, diff },
          isError: false,
          timestamp: 1,
        },
      });
    }

    const shown = screen(app);
    expect(shown).toContain("⌄ Edited 2 files +4 −0");
    expect(shown).toMatch(/❯ created b\.ts \+2 −0\n\s+1 \+ three\n\s+2 \+ four/);
  });

  test("thinking opened while it streams stays open and selected once committed", () => {
    const { app } = harness();
    const thinking = "**Planning**\n\nFirst I read the registry.\n\nThen I write the change.";
    app.handleEvent({
      type: "message_update",
      message: message([{ type: "thinking", thinking } as Block]),
      delta: { kind: "thinking_delta", contentIndex: 0, text: "change." },
    });
    feed(app, "\u000f");
    press(app, "right");
    expect(screen(app)).toMatch(/❯ thinking\n[\s\S]*Then I write the change\./);

    app.handleEvent({
      type: "message_end",
      message: message([{ type: "thinking", thinking } as Block, { type: "text", text: "Done." }]),
    });
    expect(screen(app)).toMatch(/❯ thinking\n[\s\S]*Then I write the change\./);
    press(app, "left");
    expect(screen(app)).toContain("❯ thinking · Planning");
  });
});

describe("a write or edit that sends its path last", () => {
  const ctx = { width: 80, depth: "none" as const };
  const registry = new RendererRegistry();
  registry.registerAll(codingRenderers);
  // Only the whole path exists; any prefix of it does not, as on disk.
  registry.setFileProbe({
    occurrences: (path) => (path === "src/app.ts" ? 1 : undefined),
    exists: (path) => path === "src/app.ts",
  });
  const row = (toolName: string, args: unknown, argsStreaming = true) =>
    registry.render({ toolName, args, argsStreaming }, ctx).map(stripAnsi);
  const content = "x".repeat(2_000);

  test("shows the size received while the path has not arrived", () => {
    expect(row("write", { content })).toEqual(["    write · 2.0 KB so far"]);
    const edits = [
      { oldString: "a", newString: "b".repeat(500) },
      { oldString: "c", newString: "d" },
    ];
    expect(row("edit", { edits })).toEqual(["    edit · 2 edits · 503 B so far"]);
    expect(row("edit", { edits: [] })).toEqual(["    edit"]);
  });

  test("a half-written last path is neither shown nor probed", () => {
    // `src/a` does not exist, so a write would otherwise count as a new file.
    expect(row("write", { content, path: "src/a" })).toEqual(["    write · 2.0 KB so far"]);
    expect(
      liveLineCounts(
        { toolName: "write", args: { content, path: "src/a" }, argsStreaming: true },
        registry.fileProbe,
      ),
    ).toBeUndefined();
    // Whole once the arguments end: an existing file, so no counts are guessed.
    expect(row("write", { content, path: "src/app.ts" }, false)).toEqual(["    write src/app.ts"]);
  });

  test("a path followed by another key is whole", () => {
    const edit = { path: "src/app.ts", edits: [{ oldString: "a", newString: "a\nb" }] };
    expect(row("edit", edit)).toEqual(["    edit src/app.ts · +1 −0"]);
    expect(
      knownPath({ toolName: "edit", args: { path: "src/ap" }, argsStreaming: true }),
    ).toBeUndefined();
    expect(
      knownPath({ toolName: "edit", args: { path: "src/app.ts" }, argsStreaming: false }),
    ).toBe("src/app.ts");
  });
});
