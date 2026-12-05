// Canonical keybinding reference for /keybindings — kept beside app.ts's
// actual key-handling so the two are easy to keep in sync by inspection.

export interface Keybinding {
  keys: string;
  description: string;
}

export interface KeybindingGroup {
  title: string;
  bindings: Keybinding[];
}

export const KEYBINDING_GROUPS: KeybindingGroup[] = [
  {
    title: "Global",
    bindings: [
      { keys: "ctrl+c", description: "exit mu" },
      {
        keys: "ctrl+o",
        description: "review activity and search the transcript with /",
      },
      { keys: "alt+t", description: "collapse all expanded tool activity" },
      {
        keys: "shift+tab",
        description: "cycle permission modes",
      },
      { keys: "ctrl+b", description: "switch between the main and side conversations" },
      { keys: "ctrl+j", description: "insert a newline in the composer" },
    ],
  },
  {
    title: "Transcript review",
    bindings: [{ keys: "x twice", description: "stop the selected background subagent" }],
  },
  {
    title: "Composer",
    bindings: [
      {
        keys: "enter",
        description: "submit — while the agent is running, queues the message for after the run",
      },
      {
        keys: "shift+enter · ctrl+enter · alt+enter",
        description: "insert a newline, on terminals that report the modifier",
      },
      { keys: "\\ then enter", description: "insert a newline — works on every terminal" },
      {
        keys: "tab",
        description:
          "complete the highlighted command or file; while the agent is running, sends the draft now (or the newest queued message when the draft is empty)",
      },
      { keys: "alt+up", description: "edit the most recently queued message" },
      {
        keys: "escape",
        description:
          "abort a running turn (queued messages return to the composer), clear a started !shell line, or close an idle side conversation",
      },
      { keys: "/ at the start of an empty line", description: "open the command menu" },
      { keys: "@", description: "open the file-mention popup" },
      {
        keys: "ctrl+v · alt+v",
        description:
          "attach the clipboard's image; pasting or dropping an image file's path attaches it too",
      },
      { keys: "backspace after [image N]", description: "remove that image" },
      {
        keys: "! at the start of an empty line",
        description: "enter shell mode — a direct local command, no model call",
      },
    ],
  },
];

export function formatKeybindings(): string {
  const groups = KEYBINDING_GROUPS.map((group) => {
    const keyWidth = Math.max(...group.bindings.map((binding) => binding.keys.length));
    const rows = group.bindings.map(
      (binding) => `    ${binding.keys.padEnd(keyWidth)}  ${binding.description}`,
    );
    return [`  ${group.title}`, ...rows].join("\n");
  });
  return ["Keybindings", ...groups].join("\n\n");
}
