import {
  Agent,
  createAgent,
  ExtensionHost,
  findModel,
  MemorySessionStore,
  registerModels,
  tool,
} from "@mu-agent/mu";
import * as ai from "@mu-agent/mu/ai";
import * as core from "@mu-agent/mu/core";
import { SelectList, stringWidth, styleText } from "@mu-agent/mu/tui";
import { z } from "zod";

const echo = tool({
  name: "echo",
  description: "Return the supplied text",
  inputSchema: z.object({ text: z.string() }),
  execute: async ({ text }) => ({ content: [{ type: "text", text }] }),
});

const agent = new Agent({
  session: new MemorySessionStore(),
  tools: [echo],
});

if (!(agent instanceof Agent)) throw new Error("SDK package export did not construct Agent");

const codingAgent = await createAgent({
  profile: "coding",
  profileOptions: {
    root: process.cwd(),
    home: process.cwd(),
    instructions: { enabled: false },
  },
});
if (!(codingAgent instanceof Agent)) throw new Error("SDK package did not create coding Agent");
await codingAgent.shutdown();

const browserAgent = await createAgent({
  profile: "browser",
  profileOptions: { home: process.cwd(), headless: true, keepOpen: false },
});
if (!(browserAgent instanceof Agent)) throw new Error("SDK package did not create browser Agent");
await browserAgent.shutdown();

// The subpaths load the same modules as the root, not copies of them.
if (core.ExtensionHost !== ExtensionHost) throw new Error("/core loaded a second kernel");
if (typeof core.runLoop !== "function") throw new Error("/core does not export runLoop");
ai.registerModels([
  {
    ...(ai.listModels()[0] as ai.ModelInfo),
    provider: "subpath-check",
    id: "probe",
  },
]);
if (!findModel("subpath-check/probe")) throw new Error("/ai uses a separate model registry");
if (registerModels !== ai.registerModels) throw new Error("/ai loaded a second provider layer");

const list = new SelectList([{ label: "one" }, { label: "two" }]);
if (list.render(20, "none").length !== 2) throw new Error("/tui SelectList did not render");
if (stringWidth(styleText("界", { accent: true }, "truecolor")) !== 2)
  throw new Error("/tui width ignores escape codes");
