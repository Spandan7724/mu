import { afterEach, describe, expect, test } from "bun:test";
import type { AgentEvent } from "@mu-agent/core";
import { HeadlessTerminal, type InputEvent, setSoftWrapMarks, Terminal } from "@mu-agent/tui";
import { App } from "./app.ts";
import { FullscreenSurface } from "./fullscreen.ts";
import { codingRenderers, RendererRegistry, subagentRenderers } from "./index.ts";

const started: Terminal[] = [];
afterEach(() => {
  for (const terminal of started.splice(0)) terminal.restore();
  setSoftWrapMarks(false);
});

function setup(width = 80, height = 24) {
  const written: string[] = [];
  const terminal = new Terminal({
    write: (d) => void written.push(d),
    columns: width,
    rows: height,
    isTty: true,
  });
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
    depth: "none",
    model: "fake/fake-1",
    cwd: "~/code/mu",
    contextWindow: 272_000,
    registry,
    callbacks: {
      onSubmit: () => {},
      onAbort: () => {},
      onExit: () => {},
      onCommand: (name: string) => void commands.push(name),
      onApproval: (id: string, outcome: string) => void replies.push(`${id}:${outcome}`),
    } as never,
  });
  app.setCommands([
    { label: "model", description: "Switch the model" },
    { label: "new", description: "Start a new chat" },
  ]);
  const ran: string[] = [];
  const surface = new FullscreenSurface(
    terminal,
    () => app,
    "none",
    0,
    (text) => void ran.push(text),
  );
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
  const mouse = (action: "press" | "release" | "drag", x: number, y: number) =>
    send({
      type: "mouse",
      action,
      button: "left",
      column: x + 1,
      row: y + 1,
      shift: false,
      alt: false,
      ctrl: false,
    } as InputEvent);
  return { app, surface, screen, written, show, send, type, key, mouse, commands, replies, ran };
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

describe("fullscreen surface", () => {
  test("the welcome screen shows the mark, the composer box and the status line", () => {
    const { show, screen } = setup();
    const lines = show();
    expect(lines.some((line) => line.includes("█▀▄▀█ █ █"))).toBe(true);
    const box = lines.findIndex((line) => line.startsWith(" ╭"));
    expect(lines[box]).toContain("fake/fake-1 · ");
    expect(lines[box + 4]).toContain("╰─ ~/code/mu");
    expect(lines.at(-1)).toContain("ctx 0%");
    // The caret waits in the composer.
    expect(screen.cursor.y).toBe(box + 1);
  });

  test("the wheel scrolls back; the badge appears only when new output arrives", () => {
    const { app, show, send } = setup();
    converse(app, 30);
    expect(show().join("\n")).toContain("question 29");
    send({ type: "scroll", direction: "up", column: 5, row: 5 });
    send({ type: "scroll", direction: "up", column: 5, row: 5 });
    let lines = show();
    expect(lines.join("\n")).not.toContain("question 29");
    expect(lines.join("\n")).not.toContain("new output");
    const top = lines[0];
    converse(app, 1);
    lines = show();
    expect(lines[0]).toBe(top);
    expect(lines.join("\n")).toContain("new output ↓");
    send({ type: "key", key: { name: "end", ctrl: true, alt: false, shift: false } });
    lines = show();
    expect(lines.join("\n")).toContain("question 0");
    expect(lines.join("\n")).not.toContain("new output");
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
    const behind = lines.findIndex((line) => line.includes("question 0"));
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
    expect(show().join("\n")).toContain("copied 8 characters");
  });

  test("exit leaves the alternate screen and prints only the hint", () => {
    const { show, surface, written } = setup();
    show();
    surface.finish("resume hint\n");
    const out = written.join("");
    expect(out).toContain("\u001b[?1049l");
    expect(out.endsWith("resume hint\n")).toBe(true);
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
    expect(frame).toContain("\u001b[3T");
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
});
