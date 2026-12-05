// A separate product built on mu's published layers rather than as a mu profile:
// its own tools, prompt, state folder, colours and terminal loop. Copy this folder
// anywhere, then:
//
//   bun install && bun index.ts [provider/model]
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { Agent, createCredentialResolver, FileSessionStore, tool } from "@mu-agent/mu";
import {
  detectColorDepth,
  renderMarkdown,
  Spinner,
  setPalette,
  stringWidth,
  styleText,
} from "@mu-agent/mu/tui";
import { z } from "zod";

const STATE = join(homedir(), ".notes-agent");
const NOTES = join(STATE, "notes");

const saveNote = tool({
  name: "save_note",
  description: "Save a note under a short kebab-case title, replacing any note with that title.",
  inputSchema: z.object({ title: z.string(), body: z.string() }),
  execute: async ({ title, body }) => {
    await mkdir(NOTES, { recursive: true });
    await writeFile(join(NOTES, `${title}.md`), body);
    return `saved ${title}`;
  },
});

const listNotes = tool({
  name: "list_notes",
  description: "List the titles of saved notes.",
  inputSchema: z.object({}),
  isConcurrencySafe: () => true,
  execute: async () => {
    const names = await readdir(NOTES).catch(() => []);
    return names.map((name) => name.replace(/\.md$/, "")).join("\n") || "(no notes)";
  },
});

const readNote = tool({
  name: "read_note",
  description: "Read one saved note by title.",
  inputSchema: z.object({ title: z.string() }),
  isConcurrencySafe: () => true,
  execute: async ({ title }) => readFile(join(NOTES, `${title}.md`), "utf8"),
});

const agent = new Agent({
  ...(process.argv[2] ? { model: process.argv[2] } : {}),
  systemPrompt:
    "You keep the user's notes. Save what they ask you to remember, find notes when asked, and answer briefly.",
  tools: [saveNote, listNotes, readNote],
  session: new FileSessionStore({ root: join(STATE, "sessions") }),
  // Reuses `mu login`; point authFile elsewhere to keep this agent's logins apart.
  getCredentials: createCredentialResolver({ authFile: join(homedir(), ".mu", "auth.json") }),
  budget: { maxCostUsd: 1 },
});

setPalette({ dark: { accent: { rgb: [244, 114, 182], ansi256: 211 } } });
const depth = detectColorDepth();
const spinner = new Spinner();
const input = createInterface({ input: process.stdin, output: process.stdout });
const label = styleText("notes", { accent: true, bold: true }, depth);

console.log(`${label} ${styleText(agent.modelInfo.id, { dim: true }, depth)} · empty line quits`);
const ask = () => process.stdout.write(styleText("› ", { accent: true }, depth));
ask();
for await (const line of input) {
  const prompt = line.trim();
  if (!prompt) break;
  const timer = process.stdout.isTTY
    ? setInterval(() => {
        spinner.tick();
        process.stdout.write(`\r${spinner.render(depth, "thinking")}`);
      }, 80)
    : undefined;
  try {
    const stream = agent.stream(prompt);
    for await (const event of stream) {
      if (event.type === "tool_execution_start") {
        process.stdout.write(`\r${styleText(`· ${event.toolName}`, { dim: true }, depth)}\n`);
      }
    }
    const result = await stream.result();
    if (timer) process.stdout.write(`\r${" ".repeat(stringWidth("⠁ thinking"))}\r`);
    const width = process.stdout.columns ?? 80;
    console.log(renderMarkdown(result.text || `(${result.reason})`, width - 2, depth).join("\n"));
  } finally {
    clearInterval(timer);
  }
  ask();
}
input.close();
await agent.shutdown();
