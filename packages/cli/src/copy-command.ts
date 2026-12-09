import type { Command, SessionTree } from "@mu-agent/agent";
import { stripCitationMarkup } from "@mu-agent/tui";
import type { ClipboardResult } from "./clipboard.ts";

export interface CopyCommandOptions {
  getSession: () => SessionTree;
  copy: (text: string) => Promise<ClipboardResult>;
}

// The newest assistant reply on the active branch, as the Markdown the model wrote.
export function lastAnswer(session: SessionTree): string | undefined {
  const path = session.activePath();
  for (let index = path.length - 1; index >= 0; index--) {
    const entry = path[index];
    if (entry?.type !== "message" || entry.message.role !== "assistant") continue;
    const text = entry.message.content
      .flatMap((block) => (block.type === "text" && block.text.trim() ? [block.text] : []))
      .map(stripCitationMarkup)
      .join("\n\n")
      .trim();
    if (text) return text;
  }
  return undefined;
}

export function copyCommand(options: CopyCommandOptions): Command {
  return {
    name: "copy",
    description: "Copy the last answer to the clipboard as Markdown",
    side: true,
    run: async () => {
      const text = lastAnswer(options.getSession());
      if (!text) return { handled: true, message: "No answer to copy yet." };
      const result = await options.copy(text);
      if (!result.ok) return { handled: true, message: result.reason };
      const lines = text.split("\n").length;
      const size = `${lines} line${lines === 1 ? "" : "s"}`;
      return {
        handled: true,
        message:
          result.via === "system"
            ? `Copied the last answer (${size} of Markdown).`
            : `Sent the last answer (${size} of Markdown) to the terminal's clipboard. If nothing pastes, the terminal blocks clipboard writes (OSC 52).`,
      };
    },
  };
}
