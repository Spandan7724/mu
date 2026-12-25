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
      { keys: "ctrl+u · ctrl+k", description: "delete to the start · end of the line" },
      { keys: "ctrl+w · alt+backspace", description: "delete the word before the cursor" },
      { keys: "ctrl+a · ctrl+e", description: "move to the start · end of the line" },
      { keys: "alt+← · alt+→", description: "move a word back · forward (ctrl+← → too)" },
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
      { keys: "/ in an empty composer", description: "open the command menu" },
      { keys: "ctrl+p", description: "open the command menu while keeping your draft" },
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

// The fullscreen view: the composer keys are the same; the conversation is a pane of
// its own, with the mouse, find and open-all in place of transcript review.
export const FULLSCREEN_KEYBINDING_GROUPS: KeybindingGroup[] = [
  {
    title: "Conversation",
    bindings: [
      { keys: "tab", description: "on the welcome screen: choose a recent session" },
      { keys: "wheel · pgup · pgdn", description: "scroll" },
      { keys: "ctrl+home · ctrl+end", description: "the start · the newest output" },
      { keys: "ctrl+↑ · ctrl+↓", description: "the previous · next prompt" },
      {
        keys: "click",
        description: "open or close a call, a group (then each call in it) or thinking",
      },
      { keys: "ctrl+o", description: "open every call and thinking block; again to close them" },
      { keys: "alt+t", description: "close everything that is open" },
      {
        keys: "ctrl+f",
        description:
          "find in the conversation — enter or ↑ older, ↓ newer; opens calls whose output matches",
      },
      {
        keys: "drag",
        description: "copy the selection (wrapped lines are joined again), in windows too",
      },
      { keys: "double · triple click", description: "copy a word · a whole line" },
      { keys: "ctrl+c", description: "with a selection: copy it again and clear it" },
      {
        keys: "ctrl+click · alt+click",
        description: "open a link (over SSH: copy it); alt where ctrl+click is the terminal's",
      },
      {
        keys: "drag · shift+arrows",
        description:
          "in the composer: select draft text (ctrl+shift+←→ by word) — ctrl+c copies, ctrl+x cuts, typing replaces it",
      },
      { keys: "shift+drag", description: "the terminal's own selection" },
    ],
  },
  {
    title: "Composer",
    bindings: [
      { keys: "enter", description: "send — while mu works, queue it for after the run" },
      { keys: "tab", description: "while mu works, send the draft now (or the newest queued one)" },
      {
        keys: "shift+enter",
        description: "a new line (ctrl+enter and alt+enter too, where the terminal reports them)",
      },
      { keys: "\\ enter", description: "a new line on every terminal" },
      { keys: "ctrl+u · ctrl+k", description: "cut to the line's start · to its end" },
      { keys: "ctrl+w · alt+⌫", description: "cut the word before the cursor" },
      { keys: "ctrl+a · ctrl+e", description: "the line's start · its end" },
      { keys: "alt+← alt+→", description: "a word back · forward (ctrl too)" },
      { keys: "alt+↑", description: "edit the most recently queued message" },
      { keys: "/", description: "the command palette, at the start of a line" },
      { keys: "@", description: "mention a file" },
      {
        keys: "!",
        description: "shell mode, at the start of a line: runs a command, no model call",
      },
      {
        keys: "ctrl+v · alt+v",
        description: "attach the clipboard's image (or paste an image path)",
      },
    ],
  },
  {
    title: "Anywhere",
    bindings: [
      {
        keys: "esc",
        description: "stop a run (queued messages return to the composer), or close what is open",
      },
      { keys: "ctrl+c twice", description: "exit mu" },
      { keys: "shift+tab", description: "cycle permission modes" },
      {
        keys: "↓ on an empty composer",
        description: "the running subagents and shells (clicking `N running` does too)",
      },
      { keys: "ctrl+b", description: "switch between the main and side conversations" },
    ],
  },
  {
    title: "/diff",
    bindings: [
      { keys: "type", description: "write to mu about the marked lines" },
      {
        keys: "enter",
        description: "send the message and every one kept (while mu works, queue them)",
      },
      { keys: "tab", description: "in a message: keep it, send later; else session · last prompt" },
      { keys: "backspace", description: "edit the kept message on these lines" },
      {
        keys: "ctrl+↑↓ · alt+↑↓",
        description: "the previous · next change (alt where macOS takes ctrl)",
      },
      { keys: "ctrl+f", description: "filter files by path; ↑↓ choose, enter apply, esc clear" },
      { keys: "←→", description: "the previous · next file" },
      { keys: "space", description: "select the file's whole diff (clicking its name does too)" },
      { keys: "shift+↑↓ · drag", description: "select lines; ctrl+c copies them" },
      { keys: "ctrl+l", description: "before and after side by side, on a wide terminal" },
      { keys: "del twice", description: "put the file back as it was before the session" },
    ],
  },
  {
    title: "Menus and windows",
    bindings: [
      { keys: "↑↓ · click", description: "select · choose" },
      { keys: "enter · tab", description: "choose · complete a command to add arguments" },
      { keys: "←→", description: "the thinking level, in /model" },
      { keys: "esc · click outside", description: "close" },
      {
        keys: "click an approval option",
        description: "answer with it; deny takes a second click, so a reason can be typed",
      },
    ],
  },
];

// Keys in a column of their own; descriptions wrap under themselves.
export function renderKeybindings(
  groups: readonly KeybindingGroup[],
  width: number,
  paint: { title: (text: string) => string; key: (text: string) => string },
  wrap: (text: string, width: number) => string[],
): string[] {
  const keyWidth = Math.min(
    24,
    Math.max(...groups.flatMap((group) => group.bindings.map((binding) => binding.keys.length))),
  );
  const out: string[] = [];
  for (const group of groups) {
    if (out.length > 0) out.push("");
    out.push(`  ${paint.title(group.title)}`);
    for (const binding of group.bindings) {
      const lines = wrap(binding.description, Math.max(10, width - keyWidth - 6));
      if (binding.keys.length > keyWidth) {
        out.push(`    ${paint.key(binding.keys)}`);
        for (const line of lines) out.push(`    ${" ".repeat(keyWidth)}  ${line}`);
        continue;
      }
      lines.forEach((line, i) => {
        const keys = i === 0 ? paint.key(binding.keys.padEnd(keyWidth)) : " ".repeat(keyWidth);
        out.push(`    ${keys}  ${line}`);
      });
    }
  }
  return out;
}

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
