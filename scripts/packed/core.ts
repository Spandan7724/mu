// Runs a loop with one tool on @mu-agent/core, with the provider registered through @mu-agent/ai.
import { getProvider, isAiError, registerProvider } from "@mu-agent/ai";
import { runAgent, type Tool, textResult, userMessage } from "@mu-agent/core";
import { FakeProvider, fakeModel } from "@mu-agent/core/testing";

const clock: Tool<{ timeZone: string }> = {
  name: "clock",
  description: "The current time in an IANA time zone.",
  inputSchema: {
    type: "object",
    properties: { timeZone: { type: "string" } },
    required: ["timeZone"],
  },
  isConcurrencySafe: () => true,
  execute: async (_id, { timeZone }) => textResult(`noon in ${timeZone}`),
};

registerProvider(
  new FakeProvider([
    {
      content: [
        { type: "toolCall", id: "c1", name: "clock", arguments: { timeZone: "Asia/Tokyo" } },
      ],
      stopReason: "toolUse",
    },
    { content: [{ type: "text", text: "It is noon in Tokyo." }] },
  ]),
);

const run = runAgent(
  [userMessage("What time is it in Tokyo?")],
  { messages: [], tools: [clock] },
  { provider: getProvider("fake"), model: fakeModel, maxTurns: 4 },
);
const seen: string[] = [];
for await (const event of run) if (event.type === "tool_execution_end") seen.push(event.toolCallId);
const { reason, messages } = await run.result();

const result = messages.find((m) => m.role === "toolResult");
if (reason !== "done") throw new Error(`loop ended with ${reason}`);
if (seen.join() !== "c1") throw new Error(`tool events: ${seen.join()}`);
if (
  result?.role !== "toolResult" ||
  JSON.stringify(result.content) !== '[{"type":"text","text":"noon in Asia/Tokyo"}]'
)
  throw new Error(`tool result: ${JSON.stringify(result)}`);
if (isAiError(new Error("plain"))) throw new Error("isAiError accepted a plain Error");
console.log("ok core: ran a loop with a tool on a provider registered through ai");
