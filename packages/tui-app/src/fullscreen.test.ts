import { afterEach, describe, expect, test } from "bun:test";
import type { AgentEvent } from "@mu-agent/core";
import {
  type ColorDepth,
  HeadlessTerminal,
  type InputEvent,
  rgb,
  setSoftWrapMarks,
  Terminal,
} from "@mu-agent/tui";
import { App } from "./app.ts";
import {
  type CopyResult,
  FullscreenSurface,
  type SurfaceHooks,
  timeAgo,
  webAddressAt,
} from "./fullscreen.ts";
import { KittyImages, setInlineImages } from "./images.ts";
import { codingRenderers, RendererRegistry, subagentRenderers } from "./index.ts";

const started: Terminal[] = [];
const surfaces: FullscreenSurface[] = [];
afterEach(() => {
  // A surface turns on view-wide state (wrap marks, rich blocks, its palette); finishing
  // it puts that back for the next test.
  for (const surface of surfaces.splice(0)) surface.finish();
  for (const terminal of started.splice(0)) terminal.restore();
  setSoftWrapMarks(false);
});

function setup(
  width = 80,
  height = 24,
  copy?: (text: string) => Promise<CopyResult>,
  hooks: SurfaceHooks = {},
  version?: string,
  foldTurns = true,
  extra: {
    depth?: ColorDepth;
    onMessageSubagent?: (id: string, text: string) => boolean;
  } = {},
) {
  const depth = extra.depth ?? "none";
  const written: string[] = [];
  const io = {
    write: (d: string) => void written.push(d),
    columns: width,
    rows: height,
    isTty: true,
  };
  const terminal = new Terminal(io);
  terminal.start();
  started.push(terminal);
  const registry = new RendererRegistry();
  registry.registerAll(codingRenderers);
  registry.registerAll(subagentRenderers);
  const commands: string[] = [];
  const replies: string[] = [];
  const app = new App({
    width,
    height,
    depth,
    model: "fake/fake-1",
    cwd: "~/code/mu",
    contextWindow: 272_000,
    ...(version ? { version } : {}),
    fullscreen: true,
    foldTurns,
    registry,
    callbacks: {
      onSubmit: () => {},
      onAbort: () => {},
      onExit: () => {},
      onCommand: (name: string) => void commands.push(name),
      onThinkingChange: (level: string) => app.setThinking(level),
      onApproval: (id: string, outcome: string) => void replies.push(`${id}:${outcome}`),
      onPermissionReply: (id: string, outcome: string, remember: unknown) =>
        void replies.push(`${id}:${outcome}:${remember}`),
      ...(extra.onMessageSubagent ? { onMessageSubagent: extra.onMessageSubagent } : {}),
    } as never,
  });
  app.setCommands([
    { label: "model", description: "Switch the model" },
    { label: "new", description: "Start a new chat" },
  ]);
  const ran: string[] = [];
  const surface = new FullscreenSurface(terminal, () => app, depth, 0, {
    runCommand: (text) => void ran.push(text),
    ...(copy ? { copy } : {}),
    ...hooks,
  });
  surfaces.push(surface);
  const screen = new HeadlessTerminal(width, height);
  const show = () => {
    surface.renderNow();
    screen.write(written.splice(0).join(""));
    return screen.lines().map((line) => line.trimEnd());
  };
  const send = (event: InputEvent) => {
    if (!surface.handleInput(event)) app.handleInput(event);
  };
  const type = (text: string) => {
    for (const ch of text)
      send({ type: "key", key: { name: ch, ctrl: false, alt: false, shift: false, text: ch } });
  };
  const key = (name: string) =>
    send({ type: "key", key: { name, ctrl: false, alt: false, shift: false } });
  const mouse = (
    action: "press" | "release" | "drag",
    x: number,
    y: number,
    mods: { ctrl?: boolean; alt?: boolean } = {},
  ) =>
    send({
      type: "mouse",
      action,
      button: "left",
      column: x + 1,
      row: y + 1,
      shift: false,
      alt: mods.alt === true,
      ctrl: mods.ctrl === true,
    } as InputEvent);
  return {
    app,
    surface,
    screen,
    written,
    show,
    send,
    type,
    key,
    mouse,
    commands,
    replies,
    ran,
    io,
  };
}

function converse(app: App, count: number): void {
  for (let i = 0; i < count; i++) {
    app.handleEvent({
      type: "message_end",
      message: {
        role: "user",
        content: [{ type: "text", text: `question ${i}` }],
        timestamp: i,
      },
    } as AgentEvent);
  }
}

const tool = (id: string): AgentEvent[] => [
  { type: "tool_execution_start", toolCallId: id, toolName: "bash", args: { command: "ls" } },
  {
    type: "tool_execution_end",
    toolCallId: id,
    result: {
      role: "toolResult",
      toolCallId: id,
      toolName: "bash",
      content: [{ type: "text", text: "alpha\nbeta\ngamma" }],
      details: { exitCode: 0 },
      isError: false,
      timestamp: 2,
    },
  } as AgentEvent,
];

type TestSubagentKind = "task" | "counsel" | "recall";

function startSubagent(
  app: App,
  kind: TestSubagentKind = "task",
  description = "Split app.ts input handling",
  prompt = "Move key handling into keys.ts.",
  id = "task-1",
): string {
  app.handleEvent({ type: "agent_start" } as AgentEvent);
  app.handleEvent({
    type: "tool_execution_start",
    toolCallId: id,
    toolName: kind,
    args: kind === "task" ? { description, prompt } : { query: prompt },
  } as AgentEvent);
  app.handleEvent({
    type: "tool_execution_update",
    toolCallId: id,
    partial: [],
    details: {
      type: "subagent-progress",
      kind,
      description,
      model: kind === "counsel" ? "openai-codex/gpt-6.2-sol" : "openai-codex/gpt-6-luna",
      thinkingLevel: kind === "counsel" ? "xhigh" : "high",
      event: { type: "assistant_start" },
    },
  } as AgentEvent);
  return id;
}

function subagentMessage(
  app: App,
  event: unknown,
  id = "task-1",
  kind: TestSubagentKind = "task",
  description = "Split app.ts input handling",
): void {
  app.handleEvent({
    type: "tool_execution_update",
    toolCallId: id,
    partial: [],
    details: {
      type: "subagent-progress",
      kind,
      description,
      model: "openai-codex/gpt-6-luna",
      thinkingLevel: "high",
      event,
    },
  } as AgentEvent);
}

function finishSubagent(
  app: App,
  id = "task-1",
  kind: TestSubagentKind = "task",
  description = "Split app.ts input handling",
): void {
  app.handleEvent({
    type: "tool_execution_end",
    toolCallId: id,
    result: {
      role: "toolResult",
      toolCallId: id,
      toolName: kind,
      content: [{ type: "text", text: `Finished: ${description}` }],
      details: {
        type: "subagent",
        kind,
        description,
        model: "openai-codex/gpt-6-luna",
        thinkingLevel: "high",
        durationMs: 1200,
        messages: [],
        usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
        reason: "done",
      },
      isError: false,
      timestamp: 3,
    },
  } as AgentEvent);
}

describe("fullscreen surface", () => {
  test("the welcome screen shows the mark, the composer box and the status line", () => {
    const { show, screen } = setup();
    const lines = show();
    expect(lines.some((line) => line.includes("█▀▄▀█ █ █"))).toBe(true);
    const box = lines.findIndex((line) => line.startsWith(" ╭"));
    expect(lines[box]).toContain("fake/fake-1 · ");
    expect(lines[box + 4]).toContain("╰─ ~/code/mu");
    expect(lines.at(-1)).toContain("ctx – of 272k");
    // The caret waits in the composer.
    expect(screen.cursor.y).toBe(box + 1);
  });

  test("the welcome screen shows the version until the first message", () => {
    // Short: the small mark between the hands, the version at the end of the keys.
    const small = setup(80, 24, undefined, {}, "1.2.3");
    expect(small.show().some((line) => /\/ commands.*v1\.2\.3/.test(line))).toBe(true);
    converse(small.app, 1);
    expect(small.show().join("\n")).not.toContain("v1.2.3");
    // Tall: the large mark, a blank row, the version.
    const lines = setup(120, 40, undefined, {}, "1.2.3").show();
    const mark = lines.findIndex((line) => line.includes("██      ██  ██████"));
    expect(lines[mark + 1]).toBe("");
    expect(lines[mark + 2]?.trim()).toBe("v1.2.3");
    // Too narrow or short for the hands: the mark alone.
    const bare = setup(50, 16, undefined, {}, "1.2.3").show();
    expect(bare.findIndex((line) => line.trim() === "v1.2.3")).toBe(
      bare.findIndex((line) => line.includes("█ ▀ █ █▄█")) + 2,
    );
  });

  test("the welcome picture plays once, any key finishes it and still acts", async () => {
    const { surface, show, type } = setup(120, 40, undefined, { animateWelcome: true }, "1.2.3");
    const hands = (lines: string[]) => lines.join("").match(/[@$Q]/g)?.length ?? 0;
    expect(hands(show())).toBeLessThan(5);
    // The hands slide in over the first seconds; how far by a given moment is the machine's.
    const started = Date.now();
    let drawn = hands(show());
    while (drawn <= 20 && Date.now() - started < 2_000) {
      await Bun.sleep(40);
      drawn = hands(show());
    }
    expect(drawn).toBeGreaterThan(20);
    expect(show().join("\n")).not.toContain("v1.2.3");
    type("h");
    const settled = show();
    expect(settled.join("\n")).toContain("v1.2.3");
    expect(settled.some((line) => line.includes("❯ h"))).toBe(true);
    await Bun.sleep(80);
    expect(show()).toEqual(settled);
    surface.finish();
  });

  test("tab chooses a recent session on the welcome screen, enter or a click resumes it", () => {
    const resumed: string[] = [];
    const { surface, show, key, type, mouse, app } = setup(120, 40, undefined, {
      resumeSession: (id) => void resumed.push(id),
    });
    expect(show().join("\n")).not.toContain("recent sessions");
    surface.setRecentSessions([
      { id: "a", title: "Retry deliveries", usedAt: Date.now() - 2 * 3_600_000 },
      { id: "b", title: "Move date parsing", usedAt: Date.now() - 3 * 86_400_000 },
    ]);
    let lines = show();
    expect(lines.find((line) => line.includes("Retry deliveries"))).toContain("2 hours ago");
    expect(lines.join("\n")).toContain("tab recent sessions");
    key("return");
    expect(resumed).toEqual([]);
    key("tab");
    key("down");
    expect(show().join("\n")).toContain("enter resume");
    key("return");
    expect(resumed).toEqual(["b"]);
    // Typing leaves the list and goes to the composer.
    key("tab");
    type("x");
    lines = show();
    expect(lines.join("\n")).not.toContain("enter resume");
    expect(app.editor.text).toBe("x");
    const row = lines.findIndex((line) => line.includes("Retry deliveries"));
    mouse("press", 40, row);
    mouse("release", 40, row);
    expect(resumed).toEqual(["b", "a"]);
    converse(app, 1);
    expect(show().join("\n")).not.toContain("Retry deliveries");
    key("tab");
    key("return");
    expect(resumed).toEqual(["b", "a"]);
  });

  test("session ages use the largest whole unit", () => {
    const day = 86_400_000;
    const ago = (ms: number) => timeAgo(0, ms);
    expect(
      [0, 60_000, 3_599_000, 3 * 3_600_000, day, 13 * day, 20 * day, 70 * day, 800 * day].map(ago),
    ).toEqual([
      "just now",
      "1 minute ago",
      "59 minutes ago",
      "3 hours ago",
      "1 day ago",
      "13 days ago",
      "2 weeks ago",
      "2 months ago",
      "2 years ago",
    ]);
  });

  test("a short conversation rests on the composer and grows upward", () => {
    const { app, show, surface, screen, written } = setup();
    converse(app, 1);
    let lines = show();
    const box = lines.findIndex((line) => line.startsWith(" ╭"));
    const first = lines.findIndex((line) => line.includes("question 0"));
    expect(box - first).toBeLessThanOrEqual(2);
    expect(lines.slice(0, first).every((line) => line === "")).toBe(true);
    converse(app, 1);
    surface.renderNow();
    // Rows already on screen are shifted by the terminal, not written again.
    const bytes = written.splice(0).join("");
    expect(bytes.split("\x1b[").some((part) => /^\d*S/.test(part))).toBe(true);
    screen.write(bytes);
    lines = screen.lines().map((line) => line.trimEnd());
    expect(lines.findIndex((line) => line.includes("question 0"))).toBeLessThan(first);
    // The diffed screen matches one drawn from scratch.
    surface.repaintAll();
    expect(show()).toEqual(lines);
  });

  test("short content: the space above takes no click, and a drag into it selects from the top", () => {
    const copied: string[] = [];
    const { app, show, mouse } = setup(80, 24, async (text) => {
      copied.push(text);
      return { ok: true, via: "system" };
    });
    for (const event of tool("t1")) app.handleEvent(event);
    const before = show();
    mouse("press", 6, 1);
    mouse("release", 6, 1);
    expect(show()).toEqual(before);
    const row = before.findIndex((line) => line.includes("ls"));
    mouse("press", 78, row);
    mouse("drag", 0, 1);
    mouse("release", 0, 1);
    expect(copied.join("")).toContain("ls");
  });

  test("find highlights matches where short content rests", () => {
    const { app, show, screen, send, type, key } = setup();
    converse(app, 2);
    show();
    send({ type: "key", key: { name: "f", ctrl: true, alt: false, shift: false } });
    type("question 1");
    key("enter");
    const lines = show();
    const y = lines.findIndex((line) => line.includes("question 1") && !line.includes("│"));
    const x = lines[y]?.indexOf("question 1") ?? -1;
    expect(screen.styleAt(x, y)).not.toEqual(screen.styleAt(x - 1, y));
  });

  test("scrolled up, a centered prompt leads back and says when new output arrives", () => {
    const { app, show, send } = setup();
    converse(app, 30);
    expect(show().join("\n")).toContain("question 29");
    send({ type: "scroll", direction: "up", column: 5, row: 5 });
    send({ type: "scroll", direction: "up", column: 5, row: 5 });
    let lines = show();
    expect(lines.join("\n")).not.toContain("question 29");
    const jump = lines.find((line) => line.includes("jump to latest ↓ · ctrl+end"));
    expect(jump).toBeDefined();
    const top = lines[0];
    converse(app, 1);
    lines = show();
    expect(lines[0]).toBe(top);
    expect(lines.join("\n")).toContain("new output ↓");
    send({ type: "key", key: { name: "end", ctrl: true, alt: false, shift: false } });
    lines = show();
    expect(lines.join("\n")).toContain("question 0");
    expect(lines.join("\n")).not.toContain("ctrl+end");
  });

  test("a redraw after the exit leaves the terminal alone", () => {
    const { surface, show, written } = setup();
    show();
    surface.finish();
    written.length = 0;
    surface.renderNow();
    expect(written).toEqual([]);
  });

  test("clicking the prompt to the latest output goes there, also during a search", () => {
    const { app, show, send, mouse } = setup();
    converse(app, 30);
    show();
    for (const find of [false, true]) {
      if (find) send({ type: "key", key: { name: "f", ctrl: true, alt: false, shift: false } });
      send({ type: "scroll", direction: "up", column: 5, row: 5 });
      send({ type: "scroll", direction: "up", column: 5, row: 5 });
      const lines = show();
      const y = lines.findIndex((line) => line.includes("jump to latest"));
      const x = lines[y]?.indexOf("jump to latest") ?? -1;
      const end = x + "jump to latest ↓ · ctrl+end".length;
      expect(Math.abs(x - (80 - end))).toBeLessThanOrEqual(2);
      mouse("press", x + 3, y);
      mouse("release", x + 3, y);
      expect(show().join("\n")).toContain("question 29");
      expect(show().join("\n")).not.toContain("jump to latest");
    }
  });

  test("a conversation that fits has nothing to jump to; a menu hides the prompt", () => {
    const { app, show, send } = setup();
    converse(app, 1);
    show();
    send({ type: "key", key: { name: "home", ctrl: true, alt: false, shift: false } });
    expect(show().join("\n")).not.toContain("jump to latest");
    converse(app, 30);
    show();
    send({ type: "scroll", direction: "up", column: 5, row: 5 });
    send({ type: "scroll", direction: "up", column: 5, row: 5 });
    expect(show().join("\n")).toContain("jump to latest");
    send({ type: "key", key: { name: "p", ctrl: true, alt: false, shift: false } });
    expect(show().join("\n")).not.toContain("jump to latest");
  });

  test("/ opens the palette as a float and narrows it as you type", () => {
    const { show, type } = setup();
    type("/");
    let lines = show();
    expect(lines.some((line) => line.includes("model") && line.includes("Switch the model"))).toBe(
      true,
    );
    const height = lines.filter((line) => line.includes("│")).length;
    type("ne");
    lines = show();
    expect(lines.join("\n")).toContain("1 command");
    expect(lines.join("\n")).not.toContain("Switch the model");
    // It keeps the size it opened with.
    expect(lines.filter((line) => line.includes("│")).length).toBe(height);
  });

  test("a click on a tool row expands it in place", () => {
    const { app, show, mouse } = setup();
    for (const event of tool("t1")) app.handleEvent(event);
    let lines = show();
    expect(lines.join("\n")).not.toContain("gamma");
    const row = lines.findIndex((line) => line.includes("ls"));
    mouse("press", 6, row);
    mouse("release", 6, row);
    lines = show();
    expect(lines.join("\n")).toContain("gamma");
  });

  test("an approval floats over a dimmed conversation", () => {
    const { app, show, screen } = setup();
    converse(app, 3);
    app.handleEvent({
      type: "permission_asked",
      request: {
        id: "p1",
        toolCallId: "c1",
        toolName: "bash",
        permission: "bash",
        pattern: "rm -rf build",
        description: "run bash",
      },
    } as AgentEvent);
    const lines = show();
    const title = lines.findIndex((line) => line.includes("run bash"));
    expect(title).toBeGreaterThan(0);
    expect(lines.join("\n")).toContain("allow once");
    const behind = lines.findIndex((line) => line.includes("question 2"));
    expect(screen.styleAt(4, behind).dim).toBe(true);
  });

  test("a drag copies the selection through OSC 52", () => {
    const { app, show, mouse, written } = setup();
    converse(app, 2);
    const lines = show();
    const row = lines.findIndex((line) => line.includes("question 1"));
    const col = (lines[row] ?? "").indexOf("question");
    mouse("press", col, row);
    mouse("drag", col + 7, row);
    mouse("release", col + 7, row);
    const out = written.join("");
    expect(out).toContain(`\u001b]52;c;${Buffer.from("question").toString("base64")}`);
    expect(show().join("\n")).toContain("sent 8 characters to the terminal's clipboard");
  });

  test("the copy notice says what the clipboard did with it", async () => {
    let answer: CopyResult = { ok: true, via: "system" };
    const copied: string[] = [];
    const { app, show, mouse, written } = setup(80, 24, async (text) => {
      copied.push(text);
      return answer;
    });
    converse(app, 2);
    const lines = show();
    const row = lines.findIndex((line) => line.includes("question 1"));
    const col = (lines[row] ?? "").indexOf("question");
    const drag = async () => {
      mouse("press", col, row);
      mouse("drag", col + 7, row);
      mouse("release", col + 7, row);
      await Promise.resolve();
      return show().join("\n");
    };
    expect(await drag()).toContain("copied 8 characters");
    expect(copied).toEqual(["question"]);
    // The callback owns the clipboard: no OSC 52 of the surface's own.
    expect(written.join("")).not.toContain("\u001b]52;");
    answer = { ok: true, via: "terminal" };
    expect(await drag()).toContain("sent 8 characters to the terminal's clipboard");
    answer = { ok: false, reason: "tmux could not take it" };
    const failed = await drag();
    expect(failed).toContain("not copied: tmux could not take it");
    expect(failed).not.toContain("copied 8");
  });

  test("a click on an approval option answers it; deny takes a second click", () => {
    const ask = (app: App, id: string) =>
      app.handleEvent({
        type: "permission_asked",
        request: {
          id,
          toolCallId: `c-${id}`,
          toolName: "bash",
          permission: "bash",
          pattern: "rm -rf build",
          description: "run bash",
        },
      } as AgentEvent);
    const opened: string[] = [];
    const { app, show, mouse, replies } = setup(80, 24, undefined, {
      openLink: (url) => {
        opened.push(url);
        return "opened";
      },
    });
    app.handleEvent({
      type: "message_end",
      message: {
        role: "user",
        content: [{ type: "text", text: "question 0 https://example.org" }],
        timestamp: 0,
      },
    } as AgentEvent);
    ask(app, "p1");
    let lines = show();
    const click = (label: string) => {
      const y = lines.findIndex((line) => line.includes(label));
      const x = (lines[y] ?? "").indexOf(label) + 1;
      mouse("press", x, y);
      mouse("release", x, y);
    };
    // Outside the options, and outside the float, nothing is answered.
    const row = lines.findIndex((line) => line.includes("example.org"));
    expect(row).toBeGreaterThanOrEqual(0);
    mouse("press", lines[row]?.indexOf("example.org") ?? 0, row, { ctrl: true });
    expect(opened).toEqual([]);
    click("question 0");
    click("run bash");
    expect(replies).toEqual([]);
    click("allow for session");
    expect(replies).toEqual(["p1:allow:session"]);
    app.handleEvent({ type: "permission_resolved", requestId: "p1" } as unknown as AgentEvent);
    ask(app, "p2");
    lines = show();
    click("deny");
    expect(replies).toEqual(["p1:allow:session"]);
    lines = show();
    expect(lines.join("\n")).toContain("type to tell mu");
    click("deny");
    expect(replies).toEqual(["p1:allow:session", "p2:deny:false"]);
  });

  test("webAddressAt finds the address under an index, without closing punctuation", () => {
    const text = "see (https://example.com/a_(b)) and https://x.org/p.";
    expect(webAddressAt(text, 10)).toBe("https://example.com/a_(b)");
    expect(webAddressAt(text, text.indexOf("x.org"))).toBe("https://x.org/p");
    expect(webAddressAt(text, 0)).toBeUndefined();
    expect(webAddressAt(text, -1)).toBeUndefined();
  });

  test("ctrl+click or alt+click opens a link; a plain click does not; over SSH it is copied", () => {
    const opened: string[] = [];
    let answer: "opened" | "remote" = "opened";
    const { app, show, mouse, written } = setup(40, 24, undefined, {
      openLink: (url) => {
        opened.push(url);
        return answer;
      },
    });
    const url = "https://example.com/a/very/long/path/that/wraps/over/rows";
    app.handleEvent({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: `Read it at ${url}.` }],
        model: "fake",
        usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
        stopReason: "end",
        timestamp: 1,
      },
    } as AgentEvent);
    const lines = show();
    // The address wraps; a click on its second row still finds all of it.
    const y = lines.findIndex((line) => line.includes("wraps"));
    const x = (lines[y] ?? "").indexOf("wraps");
    expect(lines[y]).not.toContain("https");
    mouse("press", x, y);
    mouse("release", x, y);
    expect(opened).toEqual([]);
    mouse("press", x, y, { ctrl: true });
    mouse("release", x, y, { ctrl: true });
    expect(opened).toEqual([url]);
    expect(show().join("\n")).toContain("opened https://example.com");
    answer = "remote";
    mouse("press", x, y, { alt: true });
    mouse("release", x, y, { alt: true });
    expect(written.join("")).toContain(`\u001b]52;c;${Buffer.from(url).toString("base64")}`);
    expect(show().join("\n")).toContain("sent the link to the");
    // Not on an address: a ctrl+click is a plain click.
    const word = lines.findIndex((line) => line.includes("Read it"));
    mouse("press", (lines[word] ?? "").indexOf("Read"), word, { ctrl: true });
    mouse("release", (lines[word] ?? "").indexOf("Read"), word, { ctrl: true });
    expect(opened).toHaveLength(2);
  });

  test("ctrl+c copies a selection and clears it; without one it keeps its meaning", () => {
    const { app, show, mouse, send, written } = setup();
    converse(app, 2);
    const lines = show();
    const row = lines.findIndex((line) => line.includes("question 1"));
    const col = (lines[row] ?? "").indexOf("question");
    mouse("press", col, row);
    mouse("drag", col + 7, row);
    mouse("release", col + 7, row);
    written.length = 0;
    const ctrlC = () =>
      send({ type: "key", key: { name: "c", ctrl: true, alt: false, shift: false } });
    ctrlC();
    expect(written.join("")).toContain(Buffer.from("question").toString("base64"));
    expect(app.ctrlCPending).toBe(false);
    ctrlC();
    expect(app.ctrlCPending).toBe(true);
  });

  test("a shell window finds in its log: / opens it, enter steps and scrolls to matches", () => {
    const { app, show, key, type } = setup(80, 24);
    app.handleEvent({
      type: "tool_execution_start",
      toolCallId: "c1",
      toolName: "bash",
      args: { command: "bun dev", run_in_background: true },
    } as AgentEvent);
    app.handleEvent({ type: "task_started", taskId: "t1", command: "bun dev", background: true });
    const log = Array.from({ length: 60 }, (_, i) => (i === 3 ? "needle early" : `line ${i}`));
    app.handleEvent({ type: "task_output", taskId: "t1", chunk: `${log.join("\n")}\n` });
    key("down");
    key("return");
    let lines = show();
    expect(lines.join("\n")).toContain("/ find");
    expect(lines.join("\n")).not.toContain("needle early");
    type("/");
    type("needle");
    lines = show();
    expect(lines.join("\n")).toContain("1 found");
    key("return");
    lines = show();
    expect(lines.join("\n")).toContain("needle early");
    expect(lines.join("\n")).toContain("1 of 1");
    key("escape");
    lines = show();
    expect(lines.join("\n")).toContain("/ find");
    expect(app.openWindowKind).toBe("shell");
  });

  test("a click places the caret on a wrapped row of the draft and on a later line", () => {
    const { app, show, type, mouse, send } = setup(40, 24);
    const first = "alpha beta gamma delta epsilon zeta eta theta iota kappa";
    type(first);
    send({ type: "key", key: { name: "return", ctrl: false, alt: true, shift: false } });
    type("second line");
    const lines = show();
    const at = (word: string) => {
      const y = lines.findIndex((line) => line.includes(word));
      return { x: (lines[y] ?? "").indexOf(word), y };
    };
    const kappa = at("kappa");
    expect(kappa.y).toBeGreaterThan(at("alpha").y);
    mouse("press", kappa.x + 1, kappa.y);
    mouse("release", kappa.x + 1, kappa.y);
    expect(app.editor.offset).toBe(first.indexOf("kappa") + 1);
    const line = at("line");
    mouse("press", line.x, line.y);
    mouse("release", line.x, line.y);
    expect(app.editor.offset).toBe(first.length + 1 + "second ".length);
  });

  for (const width of [24, 25, 26, 27]) {
    test(`click after a selection counts every space at a wrap (${width} columns)`, () => {
      const { app, show, type, mouse } = setup(width, 24);
      const draft = "alpha beta gamma     delta";
      type(draft);
      const before = show();
      const y = before.findIndex((row) => row.includes("alpha"));
      const x = before[y]?.indexOf("alpha") ?? -1;
      mouse("press", x, y);
      mouse("drag", x + 4, y);
      mouse("release", x + 4, y);
      expect(app.editor.selectedText).toBe("alpha");
      const after = show();
      const row = after.findIndex((line) => line.includes("delta"));
      const col = after[row]?.indexOf("delta") ?? -1;
      expect(row).toBeGreaterThan(y);
      mouse("press", col, row);
      mouse("release", col, row);
      expect(app.editor.offset).toBe(draft.indexOf("delta"));
      type("X");
      expect(app.editor.text).toBe(draft.replace("delta", "Xdelta"));
    });
  }

  test("a narrow message box wraps before its right border clips the draft", () => {
    const { show, type } = setup(25, 24);
    const draft = "abcdefghijklmnopqrstuvwxyz";
    type(draft);
    const rows = show().filter((row) => row.startsWith(" │"));
    expect(rows.map((row) => row.slice(5, -2).trimEnd()).join("")).toBe(draft);
  });

  test("a drag selects draft text without copying; ctrl+c copies, typing replaces", () => {
    const copied: string[] = [];
    const { app, show, type, mouse, send, screen } = setup(40, 24, async (text) => {
      copied.push(text);
      return { ok: true, via: "system" };
    });
    const ctrl = (name: string) =>
      send({ type: "key", key: { name, ctrl: true, alt: false, shift: false } });
    const draft = "alpha beta gamma delta epsilon zeta eta theta iota kappa";
    type(draft);
    let lines = show();
    const at = (word: string) => {
      const y = lines.findIndex((line) => line.includes(word));
      return { x: (lines[y] ?? "").indexOf(word), y };
    };
    const beta = at("beta");
    const kappa = at("kappa");
    expect(kappa.y).toBeGreaterThan(beta.y);
    const drag = () => {
      mouse("press", beta.x, beta.y);
      mouse("drag", kappa.x + 4, kappa.y);
      mouse("release", kappa.x + 4, kappa.y);
    };
    drag();
    lines = show();
    expect(app.editor.selectedText).toBe(draft.slice("alpha ".length));
    expect(screen.styleAt(beta.x, beta.y).inverse).toBe(true);
    expect(screen.styleAt(beta.x - 1, beta.y).inverse).toBeFalsy();
    expect(screen.styleAt(kappa.x + 4, kappa.y).inverse).toBe(true);
    expect(screen.styleAt(kappa.x + 5, kappa.y).inverse).toBeFalsy();
    expect(lines.join("\n")).toContain("ctrl+c copy");
    expect(copied).toEqual([]);
    // The wrapped rows copy as the one line they are; the draft stays.
    ctrl("c");
    expect(copied).toEqual([draft.slice("alpha ".length)]);
    expect(app.editor.text).toBe(draft);
    expect(app.editor.selection).toBeUndefined();
    // Backwards, then cut.
    mouse("press", beta.x + 3, beta.y);
    mouse("drag", beta.x, beta.y);
    mouse("release", beta.x, beta.y);
    ctrl("x");
    expect(copied.at(-1)).toBe("beta");
    expect(app.editor.text).toBe(draft.replace("beta", ""));
    app.editor.setText(draft);
    show();
    drag();
    type("z");
    expect(app.editor.text).toBe("alpha z");
  });

  test("shift+up and down adjust reasoning only in an empty composer", () => {
    const { app, show, send } = setup();
    app.setThinking("low", ["low", "high"]);
    show();
    const shift = (name: string) =>
      send({ type: "key", key: { name, ctrl: false, alt: false, shift: true } });
    shift("up");
    expect(app.thinking).toBe("high");
    shift("down");
    expect(app.thinking).toBe("low");

    app.editor.setText("one\ntwo");
    show();
    shift("up");
    expect(app.editor.selectedText).toBe("\ntwo");
    expect(app.thinking).toBe("low");
    app.editor.setOffset(0);
    shift("down");
    expect(app.editor.selectedText).toBe("one\n");
  });

  test("double and triple clicks and shift+arrows select in the draft; one selection at a time", () => {
    const { app, show, type, key, mouse, send } = setup();
    converse(app, 1);
    type("one two");
    send({ type: "key", key: { name: "return", ctrl: false, alt: true, shift: false } });
    type("three");
    const lines = show();
    const y = lines.findIndex((line) => line.includes("one two"));
    const x = lines[y]?.indexOf("two") ?? -1;
    const click = () => {
      mouse("press", x, y);
      mouse("release", x, y);
    };
    click();
    expect(app.editor.selection).toBeUndefined();
    click();
    expect(app.editor.selectedText).toBe("two");
    click();
    expect(app.editor.selectedText).toBe("one two");
    const shift = (name: string, ctrl = false) =>
      send({ type: "key", key: { name, ctrl, alt: false, shift: true } });
    app.editor.setOffset(app.editor.text.length);
    shift("left");
    shift("left", true);
    expect(app.editor.selectedText).toBe("three");
    shift("up");
    expect(app.editor.selectedText).toBe("one two\nthree");
    key("delete");
    expect(app.editor.text).toBe("");
    // Selecting in the conversation drops the draft's selection.
    type("again");
    shift("home");
    const now = show();
    const q = now.findIndex((line) => line.includes("question 0"));
    mouse("press", 3, q);
    mouse("drag", 8, q);
    expect(app.editor.selection).toBeUndefined();
  });

  test("dragging past the top of a tall draft scrolls it, and the rows stay put on a click", () => {
    const { app, show, mouse } = setup();
    const rows = Array.from({ length: 20 }, (_, i) => `line-${i}`);
    app.editor.setText(rows.join("\n"));
    const before = show();
    const y = before.findIndex((line) => line.includes("line-13"));
    mouse("press", 6, y);
    mouse("release", 6, y);
    expect(show().findIndex((line) => line.includes("line-13"))).toBe(y);
    mouse("press", 5, y);
    for (let i = 0; i < 30; i++) {
      mouse("drag", 3, 2);
      show();
    }
    mouse("release", 3, 2);
    expect(show().join("\n")).toContain("line-0");
    expect(app.editor.selection?.from).toBe(0);
  });

  test("the wheel scrolls a tall draft, not the conversation; typing returns to the caret", () => {
    const { app, show, send, type, mouse } = setup();
    converse(app, 30);
    app.editor.setText(Array.from({ length: 20 }, (_, i) => `line-${i}.`).join("\n"));
    const before = show();
    const y = before.findIndex((line) => line.includes("line-19."));
    expect(before.filter((line) => line.endsWith("┃")).length).toBeGreaterThan(0);
    const wheel = (direction: "up" | "down", row: number) =>
      send({ type: "scroll", direction, column: 10, row: row + 1 });
    for (let i = 0; i < 30; i++) wheel("up", y);
    let lines = show();
    expect(lines.join("\n")).toContain("line-0.");
    expect(lines.join("\n")).not.toContain("line-19.");
    const box = lines.findIndex((line) => line.startsWith(" ╭"));
    expect(lines.slice(0, box)).toEqual(before.slice(0, box));
    // A click lands on the row shown, without moving it.
    const row = lines.findIndex((line) => line.includes("line-2."));
    mouse("press", 5, row);
    mouse("release", 5, row);
    expect(show()[row]).toContain("line-2.");
    expect(app.editor.cursor.row).toBe(2);
    for (let i = 0; i < 30; i++) wheel("down", y);
    expect(show().join("\n")).toContain("line-19.");
    type("x");
    expect(show().join("\n")).toContain("xline-2.");
    // A draft that fits leaves the wheel to the conversation.
    app.editor.setText("short");
    lines = show();
    const at = lines.findIndex((line) => line.includes("short"));
    wheel("up", at);
    expect(show()[0]).not.toBe(lines[0]);
  });

  test("a shell draft selects without its hidden !", () => {
    const { app, show, type, mouse } = setup();
    (
      app as unknown as { options: { callbacks: { onShell: () => void } } }
    ).options.callbacks.onShell = () => {};
    type("!ls -la");
    const lines = show();
    const y = lines.findIndex((line) => line.includes("ls -la"));
    const x = lines[y]?.indexOf("ls") ?? -1;
    for (let i = 0; i < 3; i++) {
      mouse("press", x, y);
      mouse("release", x, y);
    }
    expect(app.editor.selectedText).toBe("ls -la");
  });

  test("tab in a picker that has another view calls it and names it in the keys", () => {
    const { app, show, key } = setup(100, 30);
    let tabs = 0;
    app.openPicker({
      title: "resume a session",
      items: [{ label: "one", value: "1" }],
      onChoose: () => {},
      onTab: () => void tabs++,
      tabLabel: "every folder",
    });
    expect(show().join("\n")).toContain("tab every folder");
    key("tab");
    expect(tabs).toBe(1);
    expect(app.currentMode).toBe("picker");
  });

  test("focus reports pause the surface's animation until focus or input returns", () => {
    const { surface, send, key } = setup();
    expect(surface.focused).toBe(true);
    send({ type: "focus", focused: false });
    expect(surface.focused).toBe(false);
    send({ type: "focus", focused: true });
    expect(surface.focused).toBe(true);
    send({ type: "focus", focused: false });
    key("a");
    expect(surface.focused).toBe(true);
  });

  // Drags across `text` on screen, from its first character to `last` of it.
  const dragOver = (
    lines: string[],
    mouse: ReturnType<typeof setup>["mouse"],
    from: string,
    to: string,
  ) => {
    const y0 = lines.findIndex((line) => line.includes(from));
    const y1 = lines.findIndex((line) => line.includes(to));
    const x0 = (lines[y0] ?? "").indexOf(from);
    const x1 = (lines[y1] ?? "").indexOf(to) + to.length - 1;
    mouse("press", x0, y0);
    mouse("drag", x1, y1);
    mouse("release", x1, y1);
  };
  const osc52 = (text: string) => `\u001b]52;c;${Buffer.from(text).toString("base64")}\u0007`;

  test("text in an info float selects and copies without its frame", () => {
    const { surface, show, mouse, written } = setup();
    surface.openInfo({
      title: "cost",
      render: () => ["  first row of it", "  second row of it"],
      keys: "esc close",
    });
    dragOver(show(), mouse, "row of it", "second row");
    expect(written.join("")).toContain(osc52("row of it\nsecond row"));
    // The float stays open, and the selection shows inverted.
    expect(show().join("\n")).toContain("first row");
  });

  test("a shell window's log selects across rows and copies them", () => {
    const { app, show, mouse, written, key } = setup(80, 24);
    app.handleEvent({
      type: "tool_execution_start",
      toolCallId: "c1",
      toolName: "bash",
      args: { command: "bun dev", run_in_background: true },
    } as AgentEvent);
    app.handleEvent({ type: "task_started", taskId: "t1", command: "bun dev", background: true });
    app.handleEvent({
      type: "task_output",
      taskId: "t1",
      chunk: "line alpha\nline beta\nline gamma\n",
    });
    key("down");
    key("return");
    const lines = show();
    expect(lines.join("\n")).toContain("line gamma");
    dragOver(lines, mouse, "alpha", "line beta");
    expect(written.join("")).toContain(osc52("alpha\nline beta"));
    // A double click takes a word.
    const y = lines.findIndex((line) => line.includes("line gamma"));
    const x = (lines[y] ?? "").indexOf("gamma") + 1;
    mouse("press", x, y);
    mouse("release", x, y);
    mouse("press", x, y);
    mouse("release", x, y);
    expect(written.join("")).toContain(osc52("gamma"));
  });

  test("the side conversation's rows select; a click in it clears the selection", () => {
    const { app, show, mouse, written } = setup(100, 30);
    app.openSideConversation("fake/fake-1", 100_000, ["off"]);
    app.handleEvent(
      {
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "the side answer is here" }],
          model: "fake",
          usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
          stopReason: "end",
          timestamp: 1,
        },
      } as AgentEvent,
      "side",
    );
    const lines = show();
    dragOver(lines, mouse, "side answer", "answer is");
    expect(written.join("")).toContain(osc52("side answer is"));
    const y = lines.findIndex((line) => line.includes("side answer"));
    const x = (lines[y] ?? "").indexOf("side answer");
    written.length = 0;
    mouse("press", x + 2, y);
    mouse("release", x + 2, y);
    show();
    expect(written.join("")).not.toContain("\u001b]52;");
  });

  test("a picker preview selects its reply without the list beside it", () => {
    const { app, show, mouse, written } = setup(120, 30);
    app.openPicker({
      title: "resume a session",
      items: [
        {
          label: "the session",
          value: "a",
          preview: [
            { who: "you", text: "what changed" },
            { who: "mu", text: "The parser moved to the new API." },
          ],
        },
      ],
      onSelect: () => {},
    } as never);
    dragOver(show(), mouse, "parser moved", "new API.");
    expect(written.join("")).toContain(osc52("parser moved to the new API."));
    expect(app.currentMode).toBe("picker");
  });

  test("exit leaves the alternate screen and prints only the hint", () => {
    const { show, surface, written } = setup();
    show();
    surface.finish("resume hint\n");
    const out = written.join("");
    expect(out).toContain("\u001b[?1049l");
    expect(out.endsWith("resume hint\n")).toBe(true);
  });

  test("a picker preview keeps the list on its side and renders the reply's Markdown", () => {
    const { app, show } = setup(120, 30);
    const long = "go through this project and explain in detail every difference from main";
    app.openPicker({
      title: "resume a session",
      items: [
        {
          label: long,
          value: "a",
          preview: [
            { who: "you", text: long },
            {
              who: "mu",
              text: "It adds a **fullscreen UI**.\n\n## History\n\n| a | b |\n| --- | --- |\n| x | y |",
            },
          ],
        },
        { label: "table", value: "b" },
      ],
      onChoose: () => {},
    });
    const lines = show();
    const divider = lines.find((line) => line.includes("│ you"))?.indexOf("│ you") ?? -1;
    expect(divider).toBeGreaterThan(0);
    // Every list row ends before the divider.
    for (const line of lines.filter((l) => l.includes("go through") || l.includes("table")))
      expect(line.indexOf("go through")).toBeLessThan(divider);
    const text = lines.join("\n");
    expect(text).toContain("fullscreen UI");
    expect(text).not.toContain("**");
    expect(text).not.toContain("## ");
    expect(text).not.toContain("| --- |");
  });

  test("the page keys scroll a long preview; another item's preview starts at the top", () => {
    const { app, show, key } = setup(120, 24);
    const reply = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join("\n\n");
    app.openPicker({
      title: "resume a session",
      items: [
        {
          label: "long",
          value: "a",
          preview: [
            { who: "you", text: "long" },
            { who: "mu", text: reply },
          ],
        },
        { label: "short", value: "b", preview: [{ who: "you", text: "short" }] },
      ],
      onChoose: () => {},
    });
    let text = show().join("\n");
    expect(text).toMatch(/line 1\b/);
    expect(text).toContain("pgup pgdn preview");
    key("pagedown");
    text = show().join("\n");
    expect(text).not.toMatch(/line 1\b/);
    expect(text).toMatch(/line \d+/);
    // The arrows still choose; the next preview is short and has no page keys.
    key("down");
    text = show().join("\n");
    expect(text).toContain("you  short");
    expect(text).not.toContain("pgup pgdn preview");
    key("up");
    expect(show().join("\n")).toMatch(/line 1\b/);
  });

  test("the status line counts changed files and a click on them runs /diff", () => {
    const { app, show, mouse, ran } = setup();
    app.setChangedFiles([
      { added: 3, removed: 1 },
      { added: 2, removed: 0 },
    ]);
    const lines = show();
    const status = lines.at(-1) ?? "";
    expect(status).toContain("2 files +5 −1");
    const x = status.indexOf("2 files");
    mouse("press", x + 1, lines.length - 1);
    expect(ran).toEqual(["/diff"]);
    // Files without lines (images, binaries) are counted without line counts.
    app.setChangedFiles([{ added: 0, removed: 0 }]);
    expect(show().at(-1)).toContain("1 file ");
    expect(show().at(-1)).not.toContain("+0");
  });

  test("an info float shows rows, takes its key and closes on esc", () => {
    const { surface, show, key, type } = setup();
    let compacted = false;
    surface.openInfo({
      title: "context",
      render: () => ["  first row", "  second row"],
      keys: "c compact now · esc close",
      onKey: (name) => {
        compacted = name === "c";
        return compacted;
      },
    });
    let lines = show();
    expect(lines.join("\n")).toContain("second row");
    expect(lines.join("\n")).toContain("c compact now");
    type("c");
    expect(compacted).toBe(true);
    lines = show();
    expect(lines.join("\n")).not.toContain("second row");
    surface.openInfo({ title: "context", render: () => ["  row"], keys: "esc close" });
    show();
    key("escape");
    expect(show().join("\n")).not.toContain("esc close");
  });

  test("the context gauge reads the usage fraction as a percentage", () => {
    const { app, show } = setup();
    app.handleEvent({
      type: "usage_updated",
      sessionTotals: {
        inputTokens: 1,
        outputTokens: 1,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
      },
      contextTokens: 7_900,
      contextPercent: 0.241,
    } as AgentEvent);
    expect(show().at(-1)).toContain("ctx 24%");
  });

  test("scrolling shifts the pane on the terminal instead of rewriting it", () => {
    const { app, show, send, written, screen, surface } = setup();
    converse(app, 40);
    show();
    send({ type: "scroll", direction: "up", column: 5, row: 5 });
    surface.renderNow();
    const frame = written.splice(0).join("");
    const bytes = frame.length;
    screen.write(frame);
    const lines = screen.lines();
    expect(frame).toContain("\u001b[2T");
    // The shift plus the rows that came in, not the whole pane (~2 KB at 80×24).
    expect(bytes).toBeLessThan(600);
    const numbers = lines
      .map((line) => /question (\d+)/.exec(line)?.[1])
      .filter((n): n is string => n !== undefined)
      .map(Number);
    expect(numbers.length).toBeGreaterThan(5);
    numbers.forEach((n, i) => {
      if (i > 0) expect(n).toBe((numbers[i - 1] as number) + 1);
    });
  });

  test("startup notices show on the welcome screen, then in the conversation", () => {
    const { app, show } = setup(60, 24);
    const long =
      "Only edits and writes can be undone outside a git repository; run git init first.";
    app.appendNotices([long]);
    app.appendNotices(["model discovery warning · offline"]);
    let lines = show();
    const mark = lines.findIndex((line) => line.includes("█▀▄▀█ █ █"));
    const notice = lines.findIndex((line) => line.startsWith("   Only edits"));
    const box = lines.findIndex((line) => line.startsWith(" ╭"));
    expect(mark).toBeGreaterThanOrEqual(0);
    expect(notice).toBeGreaterThan(mark);
    expect(lines[box - 1]).toBe("   model discovery warning · offline");
    expect(lines[notice + 1]?.startsWith("   ")).toBe(true);
    converse(app, 1);
    lines = show();
    expect(lines.some((line) => line.includes("█▀▄▀█ █ █"))).toBe(false);
    const said = lines.findIndex((line) => line.startsWith("  Only edits"));
    expect(said).toBeGreaterThanOrEqual(0);
    expect(lines.findIndex((line) => line.includes("question 0"))).toBeGreaterThan(said);
  });

  test("many startup notices leave room for the welcome screen and say how many are hidden", () => {
    const { app, show } = setup(80, 24);
    app.appendNotices(Array.from({ length: 20 }, (_, i) => `notice ${i}`));
    const text = show().join("\n");
    expect(text).toContain("█▀▄▀█ █ █");
    expect(text).toContain("notice 0");
    expect(text).toMatch(/… 1[5-9] more lines, shown with your first message/);
    converse(app, 1);
    expect(show().join("\n")).toContain("notice 19");
  });

  test("command output ends the welcome screen at once; no banner in the transcript", () => {
    const { app, show } = setup();
    expect(app.banner()).toEqual([]);
    expect(show().some((line) => line.includes("█▀▄▀█ █ █"))).toBe(true);
    app.appendTranscript(["  Keybindings", "    ctrl+c  exit"]);
    const lines = show();
    expect(lines.some((line) => line.includes("█▀▄▀█ █ █"))).toBe(false);
    expect(lines.some((line) => line.includes("Keybindings"))).toBe(true);
  });

  test("a typed command shows in the palette only, and esc drops it", () => {
    const { app, show, type, key } = setup();
    type("/mo");
    const lines = show();
    const composer = lines.findIndex((line) => line.includes("fake/fake-1"));
    expect(lines.slice(composer, composer + 3).some((line) => line.includes("/mo"))).toBe(false);
    expect(lines.some((line) => line.includes("/ mo"))).toBe(true);
    key("escape");
    show();
    expect(app.editor.text).toBe("");
  });

  test("a click opens a group as a list, then one call at a time", () => {
    const { app, show, mouse } = setup(80, 30);
    app.handleEvent({ type: "agent_start" } as AgentEvent);
    const ran = (id: string, command: string, output: string) => {
      app.handleEvent({
        type: "tool_execution_start",
        toolCallId: id,
        toolName: "bash",
        args: { command },
      } as AgentEvent);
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
      } as AgentEvent);
    };
    ran("c1", "echo one", "first-output");
    ran("c2", "echo two", "second-output");
    app.handleEvent({ type: "agent_end", messages: [] } as unknown as AgentEvent);
    // Rows move up as calls open, so the next one can land under the last click; another
    // column keeps two quick clicks from counting as a double click.
    let x = 6;
    const click = (text: string) => {
      const y = show().findIndex((line) => line.includes(text));
      expect(y).toBeGreaterThanOrEqual(0);
      x += 2;
      mouse("press", x, y);
      mouse("release", x, y);
      return show();
    };
    let lines = click("Ran 2 commands");
    expect(lines.some((line) => line.includes("echo one"))).toBe(true);
    expect(lines.some((line) => line.includes("first-output"))).toBe(false);
    lines = click("echo two");
    expect(lines.some((line) => line.includes("second-output"))).toBe(true);
    expect(lines.some((line) => line.includes("first-output"))).toBe(false);
    lines = click("Ran 2 commands");
    expect(lines.some((line) => line.includes("echo one"))).toBe(false);
    // Opening the group again shows the list with every call closed.
    lines = click("Ran 2 commands");
    expect(lines.some((line) => line.includes("second-output"))).toBe(false);
  });

  test("find counts matches in closed calls, enter opens them and lands on one", () => {
    const { app, show, send, type, key } = setup(80, 30);
    for (const event of tool("t1")) app.handleEvent(event);
    show();
    send({ type: "key", key: { name: "f", ctrl: true, alt: false, shift: false } });
    type("gamma");
    let lines = show();
    expect(lines.some((line) => line.includes("1 closed item match"))).toBe(true);
    key("return");
    lines = show();
    expect(lines.some((line) => line.trim() === "gamma")).toBe(true);
    expect(lines.some((line) => line.includes("1 of 1"))).toBe(true);
    key("escape");
    lines = show();
    expect(lines.some((line) => line.includes("find"))).toBe(false);
    // What find opened closes with it.
    expect(lines.some((line) => line.trim() === "gamma")).toBe(false);
  });

  test("editing or clearing find immediately restores calls, even before the next step", () => {
    const { app, show, send, type, key } = setup();
    for (const event of tool("t1")) app.handleEvent(event);
    show();
    const ctrl = (name: string) =>
      send({ type: "key", key: { name, ctrl: true, alt: false, shift: false } });
    ctrl("f");
    type("gamma");
    key("return");
    expect(show().join("\n")).toContain("alpha");
    type("x");
    expect(show().join("\n")).not.toContain("alpha");
    key("backspace");
    expect(show().join("\n")).toContain("1 closed item match");
    key("return");
    expect(show().join("\n")).toContain("alpha");
    ctrl("u");
    expect(show().join("\n")).not.toContain("alpha");
  });

  test("a large find can be edited, stepped, and cancelled between batches", () => {
    const { app, show, send, type, key } = setup(100, 24);
    converse(app, 2200);
    show();
    send({ type: "key", key: { name: "f", ctrl: true, alt: false, shift: false } });
    type("question");
    key("return");
    expect(show().join("\n")).toContain("searching…");
    type(" 219");
    key("return");
    key("up");
    // A new turn arrives during the scan. Both queued steps apply to the new query.
    converse(app, 1);
    let lines = show();
    for (let i = 0; i < 200 && lines.join("\n").includes("searching…"); i++) lines = show();
    expect(lines.join("\n")).toContain("10 of 11");
    key("backspace");
    expect(show().join("\n")).toContain("searching…");
    key("escape");
    expect(show().join("\n")).not.toContain("searching…");
  });

  test("appending a turn during find keeps earlier items indexed", () => {
    const { app, show, send, type } = setup();
    converse(app, 50);
    show();
    send({ type: "key", key: { name: "f", ctrl: true, alt: false, shift: false } });
    type("question");
    expect(show().join("\n")).toContain("50 shown");
    const first = app.conversation()?.transcript[0];
    if (first?.kind !== "user") throw new Error("missing user turn");
    let reads = 0;
    Object.defineProperty(first, "text", {
      get() {
        reads++;
        return "question 0";
      },
    });
    converse(app, 1);
    expect(show().join("\n")).toContain("51 shown");
    expect(reads).toBe(0);
  });

  test("a call the user opens or closes during find stays as the user left it", () => {
    const { app, show, send, type, key, mouse } = setup(80, 30);
    for (const event of tool("t1")) app.handleEvent(event);
    for (const event of tool("t2")) app.handleEvent(event);
    show();
    send({ type: "key", key: { name: "f", ctrl: true, alt: false, shift: false } });
    type("gamma");
    key("return");
    let lines = show();
    expect(lines.filter((line) => line.trim() === "gamma")).toHaveLength(2);
    // Close the first call by hand, then reopen it: it is the user's now.
    const header = lines.findIndex((line) => line.includes("ls"));
    mouse("press", 6, header);
    mouse("release", 6, header);
    show();
    mouse("press", 6, header);
    mouse("release", 6, header);
    key("escape");
    lines = show();
    expect(lines.filter((line) => line.trim() === "gamma")).toHaveLength(1);
  });

  test("ctrl+o opens every call and closes them again", () => {
    const { app, show, send } = setup(80, 30);
    for (const event of tool("t1")) app.handleEvent(event);
    const ctrlO = () =>
      send({ type: "key", key: { name: "o", ctrl: true, alt: false, shift: false } });
    expect(show().some((line) => line.trim() === "beta")).toBe(false);
    ctrlO();
    expect(show().some((line) => line.trim() === "beta")).toBe(true);
    expect((app as unknown as { mode: string }).mode).toBe("composing");
    ctrlO();
    expect(show().some((line) => line.trim() === "beta")).toBe(false);
  });

  test("thinking streams in place, opens whole and stays readable once committed", () => {
    const { app, show, mouse } = setup(80, 30);
    const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    const message = (thinking: string, text?: string) => ({
      role: "assistant" as const,
      content: [
        { type: "thinking" as const, thinking },
        ...(text ? [{ type: "text" as const, text }] : []),
      ],
      model: "fake/fake-1",
      usage,
      stopReason: "end" as const,
      timestamp: 1,
    });
    const stream = (text: string) =>
      app.handleEvent({
        type: "message_update",
        message: message(text),
        delta: { kind: "thinking_delta", contentIndex: 0, text },
      } as AgentEvent);
    converse(app, 1);
    app.handleEvent({ type: "message_start", message: message("") } as AgentEvent);
    stream("Weighing the cache. It is warm.");
    let lines = show();
    // Streaming shows the whole thought in the fullscreen transcript by default.
    expect(lines.join("\n")).toContain("⌄ thinking");
    expect(lines.join("\n")).toContain("Weighing the cache. It is warm.");
    const header = lines.findIndex((line) => line.includes("⌄ thinking"));
    mouse("press", 6, header);
    mouse("release", 6, header);
    stream("Weighing the cache. It is warm.\n\nChecking the key.");
    lines = show();
    // Collapsed while streaming, the row follows the latest sentence.
    expect(lines.join("\n")).toContain("› thinking · Checking the key.");
    expect(lines.join("\n")).not.toContain("Weighing the cache.");
    const collapsed = lines.findIndex((line) => line.includes("› thinking"));
    mouse("press", 6, collapsed);
    mouse("release", 6, collapsed);
    lines = show();
    // Opened again: the whole text so far, not just its latest sentence.
    expect(lines.join("\n")).toContain("Weighing the cache. It is warm.");
    expect(lines.join("\n")).toContain("Checking the key.");
    app.handleEvent({
      type: "message_end",
      message: message("Weighing the cache. It is warm.\n\nChecking the key.", "Cached."),
    } as AgentEvent);
    lines = show();
    // Still open after committing, and now a transcript block of its own.
    expect(lines.join("\n")).toContain("Checking the key.");
    expect(lines.join("\n")).toContain("Cached.");
    const committed = lines.findIndex((line) => line.includes("⌄ thinking"));
    expect(committed).toBeGreaterThanOrEqual(0);
    mouse("press", 6, committed);
    mouse("release", 6, committed);
    lines = show();
    // Collapsed it keeps its row instead of disappearing.
    expect(lines.join("\n")).toContain("› thinking · Weighing the cache. It is warm.");
    expect(lines.join("\n")).not.toContain("Checking the key.");
    mouse(
      "press",
      6,
      lines.findIndex((line) => line.includes("› thinking")),
    );
    mouse(
      "release",
      6,
      lines.findIndex((line) => line.includes("› thinking")),
    );
    expect(show().join("\n")).toContain("Checking the key.");
  });

  test("ctrl+o opens committed thinking in fullscreen and closes it again", () => {
    const { app, show, send } = setup(80, 30);
    app.handleEvent({
      type: "message_end",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "**Weighing it**\n\nThe cache is warm." },
          { type: "text", text: "Because it is cached." },
        ],
        model: "fake/fake-1",
        usage: {
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
        stopReason: "end",
        timestamp: 1,
      },
    } as AgentEvent);
    let lines = show();
    expect(lines.join("\n")).toContain("› thinking · Weighing it");
    expect(lines.join("\n")).not.toContain("The cache is warm.");
    const ctrlO = () =>
      send({ type: "key", key: { name: "o", ctrl: true, alt: false, shift: false } });
    ctrlO();
    lines = show();
    expect(lines.join("\n")).toContain("The cache is warm.");
    ctrlO();
    expect(show().join("\n")).not.toContain("The cache is warm.");
  });

  test("scrolling and resizing leave distant history unrendered until it comes into view", () => {
    const { app, show, send, io } = setup(100, 24);
    converse(app, 500);
    const first = app.conversation()?.transcript[0];
    if (first?.kind !== "user") throw new Error("expected a user turn");
    const text = first.text;
    let reads = 0;
    Object.defineProperty(first, "text", {
      get() {
        reads++;
        return text;
      },
    });
    expect(show().join("\n")).toContain("question 499");
    send({ type: "scroll", direction: "up", column: 5, row: 5 });
    const before = show()[0]?.match(/question \d+/)?.[0];
    expect(before).toBeDefined();
    io.columns = 60;
    const resized = show();
    expect(resized[0]?.match(/question \d+/)?.[0]).toBe(before);
    expect(resized.join("\n")).not.toContain("new output");
    expect(reads).toBe(0);
    send({ type: "key", key: { name: "home", ctrl: true, alt: false, shift: false } });
    expect(show()[0]).toContain(text);
    expect(reads).toBeGreaterThan(0);
  });

  test("a narrower window keeps the same line of a long reply at the top", () => {
    const { app, show, send, io } = setup(120, 20);
    const text = Array.from({ length: 30 }, (_, i) => `Line ${i} ${"word ".repeat(18)}`).join(
      "\n\n",
    );
    app.handleEvent({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text }],
        api: "x",
        provider: "x",
        model: "x",
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: 1,
      },
    } as unknown as AgentEvent);
    show();
    for (let i = 0; i < 8; i++)
      send({ type: "scroll", direction: "up", column: 5, row: 5 } as InputEvent);
    const top = (lines: string[]) =>
      lines.map((line) => /Line (\d+)/.exec(line)?.[1]).find(Boolean);
    const before = top(show());
    io.columns = 60;
    const after = top(show());
    expect(after).toBe(before);
  });

  test("the status line shows the context window's size beside its use", () => {
    const { app, show } = setup(100, 24);
    // Nothing is measured before the first request: only the window is known.
    expect(show().at(-1)).toContain("ctx – of 272k");
    app.handleEvent({
      type: "usage_updated",
      sessionTotals: { inputTokens: 0, outputTokens: 0 },
      contextTokens: 27_200,
      contextPercent: 0.1,
    } as unknown as AgentEvent);
    expect(show().at(-1)).toContain("ctx 10% of 272k");
  });

  test("the user's words are in the terminal's own colour, on a band to the row's end", () => {
    const { app, show, screen } = setup(60, 20);
    (app as unknown as { options: { depth: string } }).options.depth = "truecolor";
    app.handleEvent({
      type: "message_end",
      message: { role: "user", content: [{ type: "text", text: "hi there" }], timestamp: 1 },
    } as AgentEvent);
    const lines = show();
    const y = lines.findIndex((line) => line.includes("hi there"));
    expect(y).toBeGreaterThanOrEqual(0);
    const x = (lines[y] ?? "").indexOf("hi there");
    expect(screen.styleAt(x, y).fg).toBeUndefined();
    // The band runs past the text, to the end of the page.
    expect(screen.styleAt(50, y).bg).toBeDefined();
  });

  test("an attached image draws as image cells where the terminal shows them", () => {
    // A 64×32 PNG header: enough for its size.
    const bytes = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0);
    bytes.write("IHDR", 12, "latin1");
    bytes.writeUInt32BE(64, 16);
    bytes.writeUInt32BE(32, 20);
    const image = { type: "image", mimeType: "image/png", data: bytes.toString("base64") };
    const message = {
      type: "message_end",
      message: {
        role: "user",
        content: [{ type: "text", text: "look [image 1 · 64×32]" }, image],
        timestamp: 1,
      },
    } as unknown as AgentEvent;

    const plain = setup(60, 20);
    plain.app.handleEvent(message);
    expect(plain.show().join("\n")).toContain("look [image 1 · 64×32]");
    expect(plain.show().join("\n")).not.toContain("\u{10EEEE}");

    const images = new KittyImages();
    setInlineImages(images);
    try {
      const { app, show } = setup(60, 20);
      app.handleEvent(message);
      const lines = show();
      const cells = lines.filter((line) => line.includes("\u{10EEEE}"));
      // 64 pixels at about 9 a column is 8 columns; half as many rows as its shape.
      expect(cells.length).toBe(2);
      expect(images.takeTransmissions()).toContain("c=8,r=2");
    } finally {
      setInlineImages(undefined);
    }
  });

  test("a tool's image result shows when its call is open", () => {
    const bytes = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0);
    bytes.writeUInt32BE(90, 16);
    bytes.writeUInt32BE(36, 20);
    const events = tool("shot");
    const end = events[1] as unknown as { result: { content: unknown[] } };
    end.result.content.push({
      type: "image",
      mimeType: "image/png",
      data: bytes.toString("base64"),
    });
    setInlineImages(new KittyImages());
    try {
      const { app, show } = setup(60, 20);
      for (const event of events) app.handleEvent(event);
      const count = () => show().filter((line) => line.includes("\u{10EEEE}")).length;
      expect(count()).toBe(0);
      app.setAllExpanded(true);
      expect(count()).toBe(2);
    } finally {
      setInlineImages(undefined);
    }
  });
});

describe("fullscreen subagent screen", () => {
  test("a subagent replaces the conversation and Esc returns to main", () => {
    const { app, show, key } = setup(100, 28);
    startSubagent(
      app,
      "task",
      "Split app.ts input handling",
      "Move key handling into keys.ts.",
      "task-1",
    );
    startSubagent(app, "task", "Move review mode", "Move review into review.ts.", "task-2");
    key("down");
    key("return");
    const lines = show();
    const text = lines.join("\n");
    expect(text).toContain("brief from mu");
    expect(text).toContain("Move key handling into keys.ts.");
    expect(lines.at(-1)).toContain("subagent · task");
    expect(lines.at(-1)).not.toContain("ctx");
    expect(lines.at(-1)).not.toContain("$0.00");
    const frame = app.fullscreenFrame({ floatWidth: 80, windowWidth: 80, windowHeight: 24 });
    expect(frame.subagent).toEqual({ id: "task-1", kind: "task" });
    expect(frame.window).toBeUndefined();
    expect(frame.composer.title).toBe("Split app.ts input handling");
    expect(frame.composer.titleMeta).toBe("· 1 of 2 running");
    expect(frame.composer.titleTone).toBe("accent");
    key("escape");
    const back = show();
    expect(app.openWindowKind).toBeUndefined();
    expect(app.currentMode).toBe("composing");
    expect(back.at(-1)).toContain("ctx – of 272k");
    expect(back.join("\n")).toContain("Split app.ts input handling");
  });

  test("Esc clears a draft before returning to the conversation", () => {
    const { app, show, key, type } = setup(100, 28, undefined, {}, undefined, true, {
      onMessageSubagent: () => true,
    });
    startSubagent(app);
    key("down");
    key("return");
    type("keep the old name");
    key("escape");
    expect(app.openWindowKind).toBe("subagent");
    expect(app.editor.text).toBe("");
    key("escape");
    expect(app.openWindowKind).toBeUndefined();
    expect(app.currentMode).toBe("composing");
    expect(show().at(-1)).toContain("ctx – of 272k");
  });

  test("typing messages the subagent and a finished one takes no messages", () => {
    const sent: { id: string; text: string }[] = [];
    const { app, show, key, type } = setup(100, 28, undefined, {}, undefined, true, {
      onMessageSubagent: (id, text) => {
        sent.push({ id, text });
        return true;
      },
    });
    startSubagent(app);
    key("down");
    key("return");
    type("keep the old name");
    key("return");
    expect(sent).toEqual([{ id: "task-1", text: "keep the old name" }]);
    let text = show().join("\n");
    expect(text).toContain("keep the old name");
    expect(text).toContain("sending");
    finishSubagent(app);
    const finished = show();
    text = finished.join("\n");
    expect(text).toContain("✓ done");
    expect(text).toContain("takes no messages");
    expect(finished.at(-1)).toContain("subagent · task");
    expect(finished.at(-1)).toContain("✓ done");
  });

  function startParserTask(app: App) {
    startSubagent(app, "task", "Investigate parser", "Find the parser owner.");
    subagentMessage(
      app,
      {
        type: "message",
        message: {
          role: "assistant",
          model: "fake/fake-1",
          timestamp: 1,
          stopReason: "toolUse",
          usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
          content: [
            { type: "toolCall", id: "r1", name: "read", arguments: { path: "src/secret.ts" } },
          ],
        },
      },
      "task-1",
      "task",
      "Investigate parser",
    );
    subagentMessage(
      app,
      {
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "r1",
          toolName: "read",
          content: [{ type: "text", text: "1\tunique_treasure_42" }],
          details: {},
          isError: false,
          timestamp: 2,
        },
      },
      "task-1",
      "task",
      "Investigate parser",
    );
  }

  test("ctrl+o remembers the main pane and starts fresh for each subagent window", () => {
    const { app, show, key, send } = setup(100, 32);
    for (const event of tool("main-read")) app.handleEvent(event);
    startParserTask(app);
    const toggle = () =>
      send({ type: "key", key: { name: "o", ctrl: true, alt: false, shift: false } });
    show();
    toggle();
    expect(show().some((line) => line.trim() === "beta")).toBe(true);
    for (let visit = 0; visit < 2; visit++) {
      key("down");
      key("return");
      if (visit === 0) expect(show().join("\n")).not.toContain("unique_treasure_42");
      toggle();
      expect(show().join("\n")).toContain("unique_treasure_42");
      if (visit === 1) {
        toggle();
        expect(show().join("\n")).not.toContain("unique_treasure_42");
      }
      key("escape");
      expect(show().some((line) => line.trim() === "beta")).toBe(true);
    }
    toggle();
    expect(show().some((line) => line.trim() === "beta")).toBe(false);
  });

  test("switching siblings follows the new answer and preserves the main scroll position", () => {
    const { app, show, key, send } = setup(80, 20);
    const ctrl = (name: string) =>
      send({ type: "key", key: { name, ctrl: true, alt: false, shift: false } });
    converse(app, 30);
    for (const id of ["task-1", "task-2"]) {
      startSubagent(app, "task", id, "Write the answer.", id);
      const text = Array.from({ length: 60 }, (_, i) => `${id} line ${i}\n\n`).join("");
      subagentMessage(app, { type: "text_delta", text }, id, "task", id);
    }
    show();
    ctrl("home");
    expect(show().join("\n")).toContain("question 0");
    key("down");
    key("return");
    expect(show().join("\n")).toContain("task-1 line 59");
    ctrl("home");
    expect(show().join("\n")).toContain("task-1 line 0");
    ctrl("right");
    expect(show().join("\n")).toContain("task-2 line 59");
    subagentMessage(
      app,
      { type: "text_delta", text: "more output\n\n" },
      "task-2",
      "task",
      "task-2",
    );
    expect(show().join("\n")).toContain("more output");
    key("escape");
    expect(show().join("\n")).toContain("question 0");
  });

  test("ctrl+f finds and opens a closed call inside the subagent", () => {
    const { app, show, key, type, send } = setup(100, 28);
    startParserTask(app);
    key("down");
    key("return");
    let text = show().join("\n");
    expect(text).toContain("Investigate parser");
    expect(text).not.toContain("unique_treasure_42");
    send({ type: "key", key: { name: "f", ctrl: true, alt: false, shift: false } });
    type("unique_treasure_42");
    text = show().join("\n");
    expect(text).toContain("closed item");
    send({ type: "key", key: { name: "return", ctrl: false, alt: false, shift: false } });
    text = show().join("\n");
    expect(text).toContain("unique_treasure_42");
    key("escape");
    show();
    send({ type: "key", key: { name: "o", ctrl: true, alt: false, shift: false } });
    expect(show().join("\n")).toContain("unique_treasure_42");
    send({ type: "key", key: { name: "o", ctrl: true, alt: false, shift: false } });
    expect(show().join("\n")).not.toContain("unique_treasure_42");
    key("escape");
    expect(app.openWindowKind).toBeUndefined();
  });

  test("an approval still answers over a subagent screen", () => {
    const { app, show, key } = setup(100, 28, undefined, {}, undefined, true, {
      onMessageSubagent: () => true,
    });
    startSubagent(app);
    key("down");
    key("return");
    app.handleEvent({
      type: "permission_asked",
      request: {
        id: "p1",
        toolCallId: "c1",
        toolName: "bash",
        permission: "bash",
        pattern: "rm -rf build",
        description: "run bash",
      },
    } as AgentEvent);
    let text = show().join("\n");
    expect(text).toContain("run bash");
    expect(text).toContain("allow once");
    expect(text).toContain("subagent · task");
    key("return");
    app.handleEvent({
      type: "permission_resolved",
      requestId: "p1",
      outcome: "allow",
    } as AgentEvent);
    text = show().join("\n");
    expect(text).not.toContain("allow once");
    expect(text).toContain("Split app.ts input handling");
    expect(app.openWindowKind).toBe("subagent");
  });

  test("up and end scroll a long subagent answer", () => {
    const { app, show, key } = setup(80, 20);
    startSubagent(app, "task", "Long work", "Write the answer.");
    const lines = Array.from({ length: 60 }, (_, i) => `answer line ${i}\n\n`).join("");
    subagentMessage(app, { type: "text_delta", text: lines });
    key("down");
    key("return");
    expect(show().join("\n")).toContain("answer line 59");
    key("up");
    expect(show().join("\n")).toContain("jump to latest ↓ · ctrl+end");
    key("end");
    const back = show();
    expect(back.join("\n")).toContain("answer line 59");
    expect(back.join("\n")).not.toContain("jump to latest");
  });

  test("task, recall and counsel colour the composer title and badge", () => {
    const expected = {
      task: rgb(67, 217, 190),
      counsel: rgb(230, 195, 132),
      recall: rgb(196, 172, 255),
    };
    for (const kind of ["task", "counsel", "recall"] as const) {
      const { app, show, key, screen } = setup(100, 28, undefined, {}, undefined, true, {
        depth: "truecolor",
      });
      const description = `Colour check ${kind}`;
      startSubagent(app, kind, description, "Check the colour.");
      key("down");
      key("return");
      const lines = show();
      const titleY = lines.findIndex((line) => line.includes(description));
      expect(titleY).toBeGreaterThanOrEqual(0);
      const titleX = (lines[titleY] ?? "").indexOf(description);
      expect(screen.styleAt(titleX, titleY).fg).toBe(expected[kind]);
      const statusY = lines.length - 1;
      const badgeX = (lines[statusY] ?? "").indexOf("subagent");
      expect(badgeX).toBeGreaterThanOrEqual(0);
      expect(screen.styleAt(badgeX, statusY).fg).toBe(expected[kind]);
    }
  });
});

describe("a finished turn", () => {
  const says = (text: string, calls = false) => ({
    role: "assistant",
    content: [
      { type: "text", text },
      ...(calls ? [{ type: "toolCall", id: "x", name: "bash", arguments: {} }] : []),
    ],
    model: "fake/fake-1",
    stopReason: calls ? "toolUse" : "stop",
    timestamp: 1,
  });
  const asks = (text: string) => ({
    role: "user",
    content: [{ type: "text", text }],
    timestamp: 1,
  });
  const ended = (text: string) =>
    ({ type: "message_end", message: says(text) }) as unknown as AgentEvent;

  function working({ height = 30, foldTurns = true } = {}) {
    const kit = setup(80, height, undefined, {}, undefined, foldTurns);
    const { app } = kit;
    const emit = (event: unknown) => app.handleEvent(event as AgentEvent);
    const ask = (text: string) => emit({ type: "message_end", message: asks(text) });
    const say = (text: string) => emit({ type: "message_end", message: says(text, true) });
    let id = 0;
    const ran = (command: string, output = "ok") => {
      const toolCallId = `c${++id}`;
      emit({ type: "tool_execution_start", toolCallId, toolName: "bash", args: { command } });
      emit({
        type: "tool_execution_end",
        toolCallId,
        result: {
          role: "toolResult",
          toolCallId,
          toolName: "bash",
          content: [{ type: "text", text: output }],
          details: { exitCode: 0 },
          isError: false,
          timestamp: 1,
        },
      });
    };
    const end = (reason = "done") => emit({ type: "agent_end", messages: [], reason });
    const pane = () => {
      const lines = kit.show();
      return lines
        .slice(
          0,
          lines.findIndex((line) => line.includes("╭")),
        )
        .filter(Boolean);
    };
    return { ...kit, emit, ask, say, ran, end, pane };
  }

  const turn = (kit: ReturnType<typeof working>) => {
    kit.ask("fix it");
    kit.emit({ type: "agent_start" });
    kit.say("Looking.");
    kit.ran("make", "needle in output");
    kit.ran("make test");
    kit.say("Trying again.");
    kit.ran("make all");
    kit.emit({ type: "message_end", message: says("Fixed.") });
  };

  test("folds into one row above its answer, which opens to its steps", () => {
    const kit = working();
    turn(kit);
    expect(kit.pane().some((line) => line.includes("Looking."))).toBe(true);
    kit.end();
    const folded = kit.pane();
    expect(folded).toHaveLength(3);
    expect(folded[0]).toContain("fix it");
    expect(folded[1]).toMatch(/^ {2}› worked for \S+ · ran 3 commands$/);
    expect(folded[2]).toBe("  Fixed.");

    const y = kit.show().findIndex((line) => line.includes("worked for"));
    kit.mouse("press", 6, y);
    kit.mouse("release", 6, y);
    expect(kit.pane().slice(1)).toEqual([
      expect.stringMatching(/^ {2}⌄ worked for/),
      "    Looking.",
      "      › Ran 2 commands",
      "    Trying again.",
      "      › ran make all · ✓",
      "  Fixed.",
    ]);
  });

  test("a click that opens more than fits keeps the clicked row in view", () => {
    const kit = working({ height: 16 });
    kit.ask("fix it");
    kit.emit({ type: "agent_start" });
    for (let i = 0; i < 12; i++) {
      kit.say(`Step ${i}.`);
      kit.ran(`make ${i}`);
    }
    kit.emit({ type: "message_end", message: says("All fixed.") });
    kit.end();
    const y = kit.show().findIndex((line) => line.includes("worked for"));
    kit.mouse("press", 6, y);
    kit.mouse("release", 6, y);
    const opened = kit.pane();
    expect(opened.some((line) => line.includes("worked for"))).toBe(true);
    expect(opened.some((line) => line.includes("Step 0."))).toBe(true);
    expect(opened.some((line) => line.includes("All fixed."))).toBe(false);
  });

  test("nothing moves while the reader is scrolled up; it folds on the way back", () => {
    const kit = working({ height: 14 });
    turn(kit);
    for (let i = 0; i < 6; i++) {
      kit.say(`Step ${i}.`);
      kit.ran(`make ${i}`);
    }
    kit.emit({ type: "message_end", message: says("All fixed.") });
    kit.show();
    kit.key("pageup");
    // The scrollbar and the way-back badge may change; the words may not.
    const words = () => kit.pane().map((line) => line.replace(/ {3,}.*$/, ""));
    const before = words();
    expect(before.join("\n")).toContain("Step 3.");
    kit.end();
    expect(words()).toEqual(before);
    kit.send({ type: "key", key: { name: "end", ctrl: true, alt: false, shift: false } });
    kit.show();
    const after = kit.pane();
    expect(after.some((line) => line.includes("worked for"))).toBe(true);
    expect(after.some((line) => line.includes("Step 5."))).toBe(false);
  });

  test("find reaches inside it, opens it on enter and folds it again on escape", () => {
    const kit = working();
    turn(kit);
    kit.end();
    kit.show();
    kit.send({ type: "key", key: { name: "f", ctrl: true, alt: false, shift: false } });
    kit.type("needle");
    expect(kit.show().join("\n")).toContain("1 closed item match");
    kit.key("return");
    kit.show();
    expect(kit.show().join("\n")).toContain("needle in output");
    kit.key("escape");
    expect(kit.pane()).toHaveLength(3);
  });

  test("ctrl+o opens it with every call, and closes it again", () => {
    const kit = working();
    turn(kit);
    kit.end();
    kit.show();
    const all = { type: "key", key: { name: "o", ctrl: true, alt: false, shift: false } } as const;
    kit.send(all);
    expect(kit.show().join("\n")).toContain("needle in output");
    kit.send(all);
    expect(kit.show().join("\n")).not.toContain("Looking.");
  });

  test("a message sent while it worked stays in view", () => {
    const kit = working();
    kit.ask("fix it");
    kit.emit({ type: "agent_start" });
    kit.say("Looking.");
    kit.ran("make");
    kit.ask("and the docs");
    kit.say("Docs too.");
    kit.ran("make docs");
    kit.app.handleEvent(ended("Fixed."));
    kit.end();
    const rows = kit.pane();
    expect(rows).toHaveLength(4);
    expect(rows[1]).toContain("ran 2 commands");
    expect(rows[2]).toContain("and the docs");
  });

  test("a queued follow-up is a turn of its own; the run's row keeps the time", () => {
    const kit = working();
    turn(kit);
    kit.ask("now the docs");
    kit.say("Writing.");
    kit.ran("make docs");
    kit.app.handleEvent(ended("Written."));
    kit.end();
    expect(kit.pane().map((line) => line.trim().replace(/^▎ */, ""))).toEqual([
      "fix it",
      "› ran 3 commands",
      "Fixed.",
      "now the docs",
      "› ran 1 command",
      "Written.",
      expect.stringMatching(/^worked for/),
    ]);
  });

  test("an answer without calls, an interrupted run and foldTurns false stay as they are", () => {
    const plain = working();
    plain.ask("hi");
    plain.emit({ type: "agent_start" });
    plain.app.handleEvent(ended("Hello."));
    plain.end();
    expect(plain.pane().some((line) => line.startsWith("  worked for"))).toBe(true);

    for (const [kit, reason] of [
      [working(), "aborted"],
      [working({ foldTurns: false }), "done"],
    ] as const) {
      turn(kit);
      kit.end(reason);
      expect(kit.pane().some((line) => line.includes("Trying again."))).toBe(true);
    }
  });

  test("a turn with something open in it stays open", () => {
    const kit = working();
    turn(kit);
    kit.app.setAllExpanded(true);
    kit.end();
    expect(kit.pane().join("\n")).toContain("needle in output");
  });

  test("a resumed session folds its finished turns without claiming a time", () => {
    const { app, show } = setup(80, 30);
    const result = (toolCallId: string) => ({
      role: "toolResult",
      toolCallId,
      toolName: "bash",
      content: [{ type: "text", text: "ok" }],
      details: { exitCode: 0 },
      isError: false,
      timestamp: 1,
    });
    const failed = { ...says("Broke."), stopReason: "error" };
    app.replaceTranscript([
      asks("one"),
      says("Looking.", true),
      result("x"),
      says("Done."),
      asks("two"),
      says("Trying.", true),
      result("x"),
      failed,
      asks("three"),
      says("Again.", true),
      result("x"),
      says("Finished."),
    ] as never);
    const rows = show().map((line) => line.trim());
    expect(rows).not.toContain("Looking.");
    expect(rows).toContain("Trying.");
    expect(rows).not.toContain("Again.");
    expect(rows.filter((row) => row === "› ran 1 command")).toHaveLength(2);
  });
});
