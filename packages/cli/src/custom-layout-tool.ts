import { tool } from "@mu-agent/agent";
import { z } from "zod";
import { qualified, slot } from "./custom-layout.ts";
import type { Views } from "./custom-views.ts";
import { identifier } from "./customizations.ts";

export function layoutTool(views: Views) {
  return tool({
    name: "mu_layout",
    description:
      "Inspect or change the live Mu layout for this project. Changes persist across restarts. List widgets and themes with list. Use widget for move, order, hide, show, collapse or expand; move requires slot and order requires order. Use theme with a loaded theme ID. Undo reverses the last layout change; reset clears project overrides.",
    promptGuidelines: [
      'When the user asks to change Mu’s interface, apply supported changes with mu_layout, not source searches or instructions to type commands. For a context progress bar above the input, call {"action":"move","widget":"mu.status/context","slot":"editor.above"} directly. Use list for unknown IDs. Only change preferences at the user’s request; never claim success after an error.',
    ],
    inputSchema: z
      .object({
        action: z.enum([
          "list",
          "move",
          "order",
          "hide",
          "show",
          "collapse",
          "expand",
          "theme",
          "undo",
          "reset",
        ]),
        widget: qualified.optional(),
        slot: slot.optional(),
        order: z.number().int().min(-999).max(999).optional(),
        theme: identifier.optional(),
      })
      .strict(),
    executionMode: "sequential",
    changesState: ({ action }) => action !== "list",
    permissionPattern: ({ action }) => action,
    async execute({ action, widget, slot, order, theme }, { signal }) {
      signal.throwIfAborted();
      if (action === "list") {
        const layout = views.layouts.effective;
        return `${await views.command("list")}\nTheme: ${layout.theme ?? "default"}. Available: ${[...views.layouts.themes.keys()].join(", ") || "none"}.`;
      }
      let command: string = action;
      if (action === "theme") {
        if (!theme || !views.layouts.themes.has(theme))
          throw Error("Choose a loaded theme from list");
        command += ` ${theme}`;
      } else if (action !== "undo" && action !== "reset") {
        if (!widget || !views.hasWidget(widget)) throw Error("Choose an existing widget from list");
        command += ` ${widget}`;
        if (action === "move") {
          if (!slot) throw Error("Move requires a slot");
          command += ` ${slot}`;
        } else if (action === "order") {
          if (order === undefined) throw Error("Order requires a number");
          command += ` ${order}`;
        }
      }
      await views.command(command);
      return `Applied and saved for this project: ${command}.`;
    },
  });
}
