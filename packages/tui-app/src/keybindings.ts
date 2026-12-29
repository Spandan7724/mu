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

const sharedGlobal: Keybinding[] = [
  {
    keys: "ctrl+c",
    description: "stop a run or clear the draft; press twice on an empty composer to exit",
  },
  { keys: "ctrl+z", description: "move eligible running tools to the background" },
  { keys: "alt+t", description: "collapse all expanded tool activity" },
  {
    keys: "shift+tab",
    description: "cycle permission modes",
  },
  { keys: "ctrl+b", description: "switch between the main and side conversations" },
];

const composer: KeybindingGroup = {
  title: "Composer",
  bindings: [
    { keys: "/ in an empty composer", description: "open the command menu" },
    { keys: "ctrl+p", description: "open the command menu while keeping your draft" },
    {
      keys: "shift+↑ · shift+↓",
      description: "increase · decrease the model's reasoning level when no draft text is selected",
    },
    {
      keys: "↑ · ↓",
      description:
        "press ↑ in an empty composer to recall history, then browse older · newer messages",
    },
    {
      keys: "enter",
      description: "submit — while the agent is running, queues the message for after the run",
    },
    { keys: "ctrl+j", description: "insert a newline in the composer" },
    {
      keys: "shift+enter · ctrl+enter · alt+enter",
      description: "insert a newline, on terminals that report the modifier",
    },
    { keys: "\\ then enter", description: "insert a newline — works on every terminal" },
    { keys: "ctrl+u · ctrl+k", description: "delete to the start · end of the line" },
    { keys: "ctrl+w · alt+backspace", description: "delete the word before the cursor" },
    { keys: "ctrl+backspace", description: "delete the word before the cursor" },
    { keys: "ctrl+a · ctrl+e", description: "move to the start · end of the line (home · end)" },
    {
      keys: "alt+← · alt+→",
      description: "move a word back · forward (also ctrl+← · ctrl+→ or alt+b · alt+f)",
    },
    {
      keys: "tab",
      description:
        "complete the highlighted command or file; while the agent is running, send the draft now (or the newest queued message when the draft is empty)",
    },
    { keys: "alt+up", description: "edit the most recently queued message" },
    {
      keys: "escape",
      description:
        "abort a running turn (queued messages return to the composer), clear a started !shell line, or close an idle side conversation",
    },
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
};

const tasks: KeybindingGroup = {
  title: "Subagents and shells",
  bindings: [
    { keys: "↓ in an empty composer", description: "list running work and completed subagents" },
    { keys: "←→ · ↑↓ · enter", description: "switch tabs · select an item · open it" },
    {
      keys: "x twice",
      description: "stop the selected running task or the command in a shell window",
    },
    {
      keys: "ctrl+← · ctrl+→",
      description: "in a subagent window, switch between running subagents",
    },
    { keys: "enter", description: "send a message to a subagent or resume a completed one" },
    { keys: "esc", description: "clear the draft or close the window" },
  ],
};

const menuKeys: Keybinding[] = [
  { keys: "↑↓ · enter · esc", description: "select · choose · close" },
  { keys: "tab in /resume", description: "switch between this folder and all folders" },
  {
    keys: "delete twice",
    description: "remove a saved permission rule or a session in this folder in /resume",
  },
  { keys: "space · enter", description: "cycle the selected skill's state in /skills" },
];

export const KEYBINDING_GROUPS: KeybindingGroup[] = [
  {
    title: "Global",
    bindings: [
      ...sharedGlobal,
      {
        keys: "ctrl+o",
        description: "review activity and search the transcript with /",
      },
    ],
  },
  {
    title: "Transcript review",
    bindings: [
      { keys: "↑↓ · pgup · pgdn", description: "move by row or page" },
      { keys: "enter · → · ←", description: "enter or → expands the row; ← collapses it" },
      { keys: "/ then enter", description: "search the transcript" },
      { keys: "n · N", description: "next · previous match" },
      { keys: "b", description: "move the selected eligible tool to the background" },
      { keys: "x twice", description: "stop the selected background subagent" },
      { keys: "esc", description: "close search or transcript review" },
    ],
  },
  composer,
  tasks,
  { title: "Menus", bindings: menuKeys },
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
      {
        keys: "ctrl+f",
        description:
          "find in the conversation — enter or ↑ older, ↓ newer; opens calls whose output matches",
      },
      { keys: "ctrl+u · esc", description: "clear the search query · close search" },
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
        keys: "drag · shift+←→",
        description:
          "select draft text (shift+↑↓ extends a selection, shift+home/end to line boundaries, ctrl+shift+←→ by word) — ctrl+c copies, ctrl+x cuts, typing replaces it",
      },
      { keys: "shift+drag", description: "the terminal's own selection" },
    ],
  },
  composer,
  tasks,
  { title: "Anywhere", bindings: sharedGlobal },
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
      {
        keys: "↑↓ · pgup · pgdn",
        description: "move by line or page; home · end jump to the start · end",
      },
      { keys: "esc", description: "discard the draft, clear the selection or close the diff" },
      { keys: "space", description: "select the file's whole diff (clicking its name does too)" },
      { keys: "shift+↑↓ · drag", description: "select lines; ctrl+c copies them" },
      { keys: "ctrl+l", description: "before and after side by side, on a wide terminal" },
      { keys: "del twice", description: "put the file back as it was before the session" },
    ],
  },
  {
    title: "Menus and windows",
    bindings: [
      ...menuKeys,
      {
        keys: "ctrl+f",
        description: "search a subagent or shell window (/ also works in a shell)",
      },
      { keys: "←→", description: "change the thinking level in /model or /subagents" },
      { keys: "click · click outside", description: "choose · close" },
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
