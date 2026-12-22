import * as ai from "@mu-agent/ai";
import * as core from "@mu-agent/core";
import {
  Agent,
  createAgent,
  ExtensionHost,
  findModel,
  MemorySessionStore,
  registerModels,
  tool,
} from "@mu-agent/mu";
import { SelectList, stringWidth, styleText } from "@mu-agent/tui";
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

// The layer packages are the modules mu itself runs on, not copies of them.
if (core.ExtensionHost !== ExtensionHost) throw new Error("@mu-agent/core is a second kernel");
if (typeof core.runLoop !== "function") throw new Error("@mu-agent/core does not export runLoop");
ai.registerModels([
  {
    ...(ai.listModels()[0] as ai.ModelInfo),
    provider: "subpath-check",
    id: "probe",
  },
]);
if (!findModel("subpath-check/probe"))
  throw new Error("@mu-agent/ai uses a separate model registry");
if (registerModels !== ai.registerModels)
  throw new Error("@mu-agent/ai is a second provider layer");

const list = new SelectList([{ label: "one" }, { label: "two" }]);
if (list.render(20, "none").length !== 2)
  throw new Error("@mu-agent/tui SelectList did not render");
if (stringWidth(styleText("界", { accent: true }, "truecolor")) !== 2)
  throw new Error("@mu-agent/tui width ignores escape codes");

const customization: import("@mu-agent/mu").Extension = {
  name: "external",
  activate(api) {
    api.ui?.registerWidget({
      id: "meter",
      slot: "editor.above",
      create: () => ({
        render: (snapshot: import("@mu-agent/mu").ViewSnapshot) => ({
          type: "meter",
          label: "Context",
          value: snapshot.tokens,
          limit: snapshot.limit,
        }),
      }),
    });
    api.registerSubagent?.({ id: "external.review", description: "Review", prompt: "review" });
  },
};
const viewHost = new ExtensionHost();
await viewHost.register(customization);
await viewHost.shutdown();
