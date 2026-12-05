// Runs an Agent with a file session store under a temporary folder on @mu-agent/agent.
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, FileSessionStore, tool } from "@mu-agent/agent";
import { FakeProvider, fakeModel } from "@mu-agent/core/testing";
import { z } from "zod";

const notes = new Map<string, string>();
const saveNote = tool({
  name: "save_note",
  description: "Save a note under a title.",
  inputSchema: z.object({ title: z.string(), body: z.string() }),
  execute: async ({ title, body }) => {
    notes.set(title, body);
    return `saved ${title}`;
  },
});

const root = mkdtempSync(join(tmpdir(), "notes-agent-"));
const agent = new Agent({
  provider: new FakeProvider([
    {
      content: [
        {
          type: "toolCall",
          id: "1",
          name: "save_note",
          arguments: { title: "wifi", body: "hunter2" },
        },
      ],
    },
    { content: [{ type: "text", text: "Saved." }] },
  ]),
  model: fakeModel,
  systemPrompt: "You keep notes.",
  tools: [saveNote],
  session: new FileSessionStore({ root }),
});
const result = await agent.run("Remember the wifi password: hunter2");
await agent.shutdown();

if (result.text !== "Saved." || result.reason !== "done") throw new Error(JSON.stringify(result));
if (notes.get("wifi") !== "hunter2") throw new Error("the tool did not run");
const files = readdirSync(root, { recursive: true })
  .map(String)
  .filter((f) => f.endsWith(".jsonl"));
if (files.length !== 1) throw new Error(`session files under ${root}: ${files.join()}`);
if (!readFileSync(join(root, files[0] as string), "utf8").includes("hunter2"))
  throw new Error("the session file does not hold the conversation");
console.log("ok agent: ran an Agent whose session was written under the caller's folder");
