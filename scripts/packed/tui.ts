// Renders a picker, Markdown with highlighted code and styled text with @mu-agent/tui.
import { renderMarkdown, SelectList, setPalette, stringWidth, styleText } from "@mu-agent/tui";

setPalette({ dark: { accent: { rgb: [244, 114, 182], ansi256: 211 } } });
const list = new SelectList([
  { label: "Anthropic", description: "Claude", value: "anthropic" },
  { label: "OpenAI", description: "GPT", value: "openai" },
]);
list.move("down");
const rows = list.render(40, "none");
if (rows.length !== 2 || !rows[1]?.includes("❯ OpenAI")) throw new Error(rows.join("\n"));
if (list.selected?.value !== "openai") throw new Error("selection did not move");

const lines = renderMarkdown("```ts\nconst x = 1;\n```", 40, "truecolor");
const code = lines.find((line) => line.includes("const"));
if (!code?.includes("\u001b[38;2;"))
  throw new Error(`code was not highlighted: ${JSON.stringify(lines)}`);
if (stringWidth(styleText("界", { accent: true }, "truecolor")) !== 2)
  throw new Error("width counts escape codes");
console.log("ok tui: rendered a picker and highlighted Markdown");
