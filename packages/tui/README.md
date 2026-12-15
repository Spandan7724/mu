# @mu-agent/tui

A terminal UI library for agents and other interactive programs: terminal setup and
restore, key and paste decoding, Unicode-aware width, wrapping and truncation, a
differential full-screen renderer, Markdown with syntax-highlighted code, a multi-line
editor, a picker and a spinner. Colours follow a replaceable palette with light and dark
variants, and your application can define its own style roles. It has no dependency on the
rest of mu.

It is one of the layers the [mu](https://github.com/Spandan7724/mu) agent is built on,
published for other programs.

## Install

```sh
npm install @mu-agent/tui
```

Runs on Node.js 22 or later and Bun 1.3 or later, as ES modules with TypeScript
declarations. Keep every `@mu-agent/*` package you install on the same version.

## A picker

```ts
import { detectColorDepth, InputDecoder, SelectList } from "@mu-agent/tui";

const depth = detectColorDepth();
const list = new SelectList([
  { label: "Anthropic", description: "Claude", value: "anthropic" },
  { label: "OpenAI", description: "GPT", value: "openai" },
  { label: "Google", description: "Gemini", value: "google" },
]);
const decoder = new InputDecoder();
let drawn = 0;

function draw() {
  const lines = list.render(process.stdout.columns ?? 80, depth);
  // Back to the first row drawn last time, clear below, redraw.
  process.stdout.write(`${drawn ? `\x1b[${drawn}F` : ""}\x1b[J${lines.join("\n")}\n`);
  drawn = lines.length;
}

process.stdin.setRawMode(true);
draw();
process.stdin.on("data", (chunk) => {
  for (const event of decoder.push(chunk.toString())) {
    if (event.type !== "key") continue;
    const { name, ctrl } = event.key;
    if (name === "up" || name === "down") list.move(name);
    else if (name === "return" || name === "escape" || (ctrl && name === "c")) {
      process.stdin.setRawMode(false);
      process.stdin.pause();
      console.log(name === "return" ? `picked ${list.selected?.value}` : "cancelled");
      return;
    }
    draw();
  }
});
```

`SelectList.render` and the other components return an array of styled lines for a given
width and colour depth, and leave writing them to you. `detectColorDepth` honours
`NO_COLOR`; pass your own override as its third argument.

## Markdown and text width

```ts
import { detectColorDepth, renderMarkdown, stringWidth, truncateToWidth, wrapText } from "@mu-agent/tui";

const depth = detectColorDepth();
const width = Math.min(process.stdout.columns ?? 80, 80);

const notes = "## Release\n\n- Ship **0.4**\n- Update `CHANGELOG.md`\n\n```ts\nconst done = true;\n```";
for (const line of renderMarkdown(notes, width, depth)) console.log(line);

console.log(stringWidth("日本語")); // 6: each character takes two columns
console.log(truncateToWidth("a very long file name.ts", 12)); // "a very long…"
console.log(wrapText("one two three four five", 9)); // ["one two", "three", "four five"]
```

`renderMarkdown` handles headings, lists, quotes, tables, links and fenced code with
syntax highlighting, and strips control sequences from the text it is given, so it is safe
for model output. Tables are drawn boxed and wrap long cells. Inline `path:line` code spans
are dimmed, and a run of them ending a paragraph moves to a dim `↳` line beneath it. Widths follow Unicode's East Asian Width table and count emoji and
combining marks the way terminals draw them.

## Colours and styles

`styleText(text, style, depth)` applies a `Style` such as `{ accent: true, bold: true }`
in the current palette. `setPalette` replaces the base colours
(`setPalette({ dark: { accent: { rgb: [244, 114, 182], ansi256: 211 } } })`), and
`setTerminalBackground` picks the light or dark variant. To add a colour of your own,
declare it on `Style` and give it values:

```ts
import { defineStyleRoles, detectColorDepth, styleText } from "@mu-agent/tui";

declare module "@mu-agent/tui" {
  interface Style {
    warning?: boolean;
  }
}

defineStyleRoles({
  warning: {
    dark: { rgb: [250, 204, 21], ansi256: 220 },
    light: { rgb: [161, 98, 7], ansi256: 136 },
  },
});
console.log(styleText("disk almost full", { warning: true, bold: true }, detectColorDepth()));
```

## A live display

`Terminal` sets the terminal up, hides the cursor and turns on raw mode, and restores
everything on `restore()`, on exit, on Ctrl+C and on a crash. `FullScreenRenderer` draws
frames on it. A frame has `transcript` rows, which scroll into the terminal's scrollback
like normal output, and `managed` rows below them, which are redrawn in place. Only rows
that changed are written:

```ts
import { detectColorDepth, FullScreenRenderer, Spinner, Terminal } from "@mu-agent/tui";

const depth = detectColorDepth();
const terminal = new Terminal();
const renderer = new FullScreenRenderer(terminal);
const spinner = new Spinner();
let log: readonly string[] = [];

const frame = () => ({
  transcript: log,
  managed: [spinner.render(depth, `building, ${log.length} steps done`)],
  dirtyFrom: 0,
});

terminal.start();
const timer = setInterval(() => {
  spinner.tick();
  renderer.requestRender(frame);
}, 80);
for (const step of ["install", "compile", "test"]) {
  await new Promise((resolve) => setTimeout(resolve, 600));
  log = [...log, `✓ ${step}`]; // a new array, so the renderer sees the change
}
clearInterval(timer);
renderer.renderNow({ ...frame(), managed: ["done"] });
terminal.restore();
```

`requestRender` limits repaints to one every 24 ms by default. Give `transcript` a new
array whenever its rows change: the renderer treats the array it drew last time as
unchanged. Set `alternate: true` on a frame to draw a full-screen view on the terminal's
alternate screen.

`Editor` is a multi-line text input with a cursor and history: feed it
keys from `InputDecoder` (`insert`, `move`, `backspace`, `newline`), call `render` for its
lines, and `submit` to take the text.

## Fullscreen rendering

Use `ScreenRenderer` when your app owns the terminal viewport. Pass it a `Terminal` and
call `start()` to enter the alternate screen and enable mouse and focus reports. To
decode those events, use `new InputDecoder({ mouse: true })`. Call `stop()` on exit
to restore the terminal.

Pass a drawing function to `request()` to schedule a frame or `paint()` to draw it
immediately. Draw the base layer into `frame.buffer`, add windows with `frame.float()`
and draw highlights with `frame.overlay()`. The renderer compares the composed grid
with the last frame and writes the changed cells. Set `frame.cursor` to the caret
position so input methods can place their windows.

Register clickable rectangles with `frame.region(rect, id)`. The renderer's
`hitTest(x, y)` returns the topmost region's ID. Grid coordinates start at zero.
Subtract one from each mouse event's column and row before hit testing.

`ScrollView` keeps a position in a list of variable-height items. Content shorter than
the view sits at its top, or at its bottom with `new ScrollView({ rest: "bottom" })`. For tests, feed
the renderer's output to `HeadlessTerminal.write()` and check `lines()` and `cursor`.

## Stability

0.x: a breaking change comes in a minor release and is listed in the changelog.

## The other layers

- [`@mu-agent/ai`](https://www.npmjs.com/package/@mu-agent/ai): provider clients, models,
  retries, usage and cost.
- [`@mu-agent/core`](https://www.npmjs.com/package/@mu-agent/core): the agent loop, events,
  tools, permissions, sessions and compaction.
- [`@mu-agent/agent`](https://www.npmjs.com/package/@mu-agent/agent): a ready `Agent` with
  session stores, budgets, structured output, MCP, skills and subagents.

Apache-2.0.
