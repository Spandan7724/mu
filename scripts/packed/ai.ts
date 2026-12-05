// Streams a reply from a replayed Anthropic exchange through the published @mu-agent/ai.
import { readFileSync } from "node:fs";
import { type Cassette, findModel, getProvider, replayFetch } from "@mu-agent/ai";

const cassette = JSON.parse(readFileSync("anthropic-text.json", "utf8")) as Cassette;
const model = findModel("anthropic/claude-opus-5");
if (!model) throw new Error("the bundled catalog has no anthropic/claude-opus-5");

const replay = replayFetch(cassette);
const stream = getProvider(model.provider).stream(
  model,
  { messages: [{ role: "user", content: [{ type: "text", text: "Say hello" }], timestamp: 0 }] },
  { apiKey: "test", fetch: replay.fetch },
);
let text = "";
for await (const event of stream) if (event.type === "text_delta") text += event.delta;
const message = await stream.result();
replay.assertExhausted();

if (text !== "Hello world") throw new Error(`streamed ${JSON.stringify(text)}`);
if (message.stopReason !== "end") throw new Error(`stopped with ${message.stopReason}`);
if (message.usage.outputTokens !== 12 || !((message.usage.costUsd ?? 0) > 0))
  throw new Error(`usage not computed: ${JSON.stringify(message.usage)}`);
console.log("ok ai: streamed a replayed reply with usage and cost");
