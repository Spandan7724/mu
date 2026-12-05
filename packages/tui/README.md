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

`setPalette` replaces the base colours (`setPalette({ dark: { accent: { rgb: [244, 114,
182], ansi256: 211 } } })`), `renderMarkdown(text, width, depth)` returns styled lines, and
`Terminal` with `FullScreenRenderer` draws whole frames, writing only the rows that
changed. `detectColorDepth` honours `NO_COLOR`; pass your own override as its third
argument.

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
