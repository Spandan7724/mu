import { afterEach, describe, expect, test } from "bun:test";
import type { CheckpointDiffFile } from "@mu-agent/core";
import {
  HeadlessTerminal,
  type InputEvent,
  type Key,
  setSoftWrapMarks,
  setTerminalBackground,
  Terminal,
} from "@mu-agent/tui";
import { App } from "./app.ts";
import { changeBlocks, type ReviewScope } from "./diff-review.ts";
import { FullscreenSurface } from "./fullscreen.ts";
import { codingRenderers, RendererRegistry } from "./index.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  setSoftWrapMarks(false);
  setTerminalBackground(undefined);
});

// A file of `count` lines with edits: [line, removed, added] replaces lines at `line`.
function changed(
  path: string,
  count: number,
  edits: [number, string[], string[]][],
  context = 3,
  head: string[] = [],
): CheckpointDiffFile {
  const rows: { text: string; old?: number; now?: number; changed: boolean }[] = [];
  let [old, now] = [1, 1];
  for (let i = 1; i <= count; ) {
    const edit = edits.find(([line]) => line === i);
    if (edit) {
      for (const text of edit[1]) rows.push({ text: `-${text}`, old: old++, changed: true });
      for (const text of edit[2]) rows.push({ text: `+${text}`, now: now++, changed: true });
      i += Math.max(1, edit[1].length);
      if (edit[1].length > 0) continue;
    } else i++;
    rows.push({ text: ` line ${old}`, old: old++, now: now++, changed: false });
  }
  const keep = rows.map(
    (_, i) =>
      context >= rows.length ||
      rows.slice(Math.max(0, i - context), i + context + 1).some((row) => row.changed),
  );
  const hunks = [`diff --git a/${path} b/${path}`, ...head];
  rows.forEach((row, i) => {
    if (!keep[i]) return;
    if (i === 0 || !keep[i - 1]) {
      const at = rows.slice(i);
      hunks.push(
        `@@ -${at.find((r) => r.old)?.old ?? 0},1 +${at.find((r) => r.now)?.now ?? 0},1 @@`,
      );
    }
    hunks.push(row.text);
  });
  return {
    path,
    added: edits.reduce((sum, edit) => sum + edit[2].length, 0),
    removed: edits.reduce((sum, edit) => sum + edit[1].length, 0),
    hunks,
  };
}

type Edits = [number, string[], string[]][];
const A: Edits = [
  [10, ["line 10"], ["ten"]],
  [80, ["line 80"], ["eighty"]],
];
const B: Edits = [[5, [], ["five a", "five b"]]];

function setup(
  options: { width?: number; height?: number; running?: boolean; color?: boolean | "ansi256" } = {},
) {
  const { width = 120, height = 30 } = options;
  const depth = options.color === "ansi256" ? "ansi256" : options.color ? "truecolor" : "none";
  const written: string[] = [];
  const terminal = new Terminal({
    write: (data) => void written.push(data),
    columns: width,
    rows: height,
    isTty: true,
  });
  terminal.start();
  const registry = new RendererRegistry();
  registry.registerAll(codingRenderers);
  const submitted: string[] = [];
  const queued: string[] = [];
  const copied: string[] = [];
  const reverted: string[] = [];
  const reads: string[] = [];
  const app = new App({
    width,
    height,
    depth,
    model: "fake/fake-1",
    cwd: "~/code/mu",
    contextWindow: 272_000,
    fullscreen: true,
    registry,
    callbacks: {
      onSubmit: (text: string) => void submitted.push(text),
      onFollowUp: (text: string) => {
        queued.push(text);
        return true;
      },
      onAbort: () => {},
      onExit: () => {},
      onPermissionReply: () => {},
    } as never,
  });
  const surface = new FullscreenSurface(terminal, () => app, depth, 0, {
    copy: async (text) => {
      copied.push(text);
      return { ok: true, via: "system" };
    },
  });
  cleanups.push(() => {
    surface.finish();
    terminal.restore();
  });
  let session: CheckpointDiffFile[] = [
    changed("src/a.ts", 100, A),
    changed("src/b.ts", 20, B, 3, ["new file mode 100644"]),
    {
      path: "src/logo.png",
      added: 0,
      removed: 0,
      hunks: ["diff --git a/x b/x", "Binary files a/x and b/x differ", ""],
    },
  ];
  const whole: Record<string, CheckpointDiffFile> = {
    "src/a.ts": changed("src/a.ts", 100, A, 1000),
    "src/b.ts": changed("src/b.ts", 20, B, 1000),
  };
  const source = {
    session: "s1",
    files: async (scope: ReviewScope) => (scope === "session" ? session : session.slice(1, 2)),
    whole: async (path: string) => {
      reads.push(path);
      return whole[path];
    },
    lastPrompt: () => "add the five lines",
    revert: async (path: string) => {
      reverted.push(path);
      session = session.filter((file) => file.path !== path);
      return undefined;
    },
    send: (text: string) => app.sendMessage(text),
    busy: () => app.isRunning,
  };
  const screen = new HeadlessTerminal(width, height);
  const show = () => {
    surface.renderNow();
    screen.write(written.splice(0).join(""));
    return screen.lines().map((line) => line.trimEnd());
  };
  const send = (event: InputEvent) => {
    if (!surface.handleInput(event)) app.handleInput(event);
  };
  const key = (name: string, mods: Partial<Key> = {}) =>
    send({ type: "key", key: { name, ctrl: false, alt: false, shift: false, ...mods } });
  const type = (text: string) => {
    for (const ch of text) key(ch === " " ? "space" : ch, { text: ch });
  };
  const mouse = (action: "press" | "release" | "drag", x: number, y: number) =>
    send({
      type: "mouse",
      action,
      button: "left",
      column: x + 1,
      row: y + 1,
      shift: false,
      alt: false,
      ctrl: false,
    });
  const open = async (files = session) => {
    surface.openReview(source, files);
    // The file in view and the next one are read in turn.
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };
  const settle = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };
  return {
    app,
    surface,
    source,
    screen,
    show,
    key,
    type,
    mouse,
    send,
    open,
    settle,
    submitted,
    queued,
    copied,
    reverted,
    reads,
  };
}
const text = (lines: string[]) => lines.join("\n");
// The rows the marker says a message would be about.
const marked = (lines: string[]) => lines.filter((line) => /│ [❯▎] /.test(line));

describe("the /diff window", () => {
  test("lists the files and shows the first one whole, at its first change", async () => {
    const { open, show, reads } = setup();
    await open();
    const lines = show();
    expect(lines[1]).toContain("/diff  whole session │ last prompt");
    expect(lines[1]).toEndWith("3 files +4 −2 │");
    expect(text(lines)).toMatch(/M a\.ts +\+2 −2/);
    expect(text(lines)).toMatch(/A b\.ts +\+2 /);
    expect(text(lines)).toMatch(/M logo\.png +binary/);
    expect(text(lines)).toContain("src/a.ts  edited  +2 −2");
    expect(text(lines)).toContain("change 1 of 2");
    // Far from any change, so only the whole file has it.
    expect(text(lines)).toContain("line 20");
    expect(text(lines)).not.toContain("⋮");
    expect(marked(lines)).toHaveLength(2);
    expect(marked(lines)[0]).toContain("10 − line 10");
    expect(reads).toEqual(["src/a.ts", "src/b.ts"]);
  });

  test("syntax colors keep the change markers and never enter a review message", async () => {
    const { open, key, type, show, submitted, screen } = setup({ color: true });
    const before = 'const name = "old";';
    const after = 'const name = "new";';
    await open([changed("sample.ts", 1, [[1, [before], [after]]])]);
    for (const split of [false, true]) {
      if (split) key("l", { ctrl: true });
      const lines = show();
      const color = (part: string, offset: number) => {
        const y = lines.findIndex((line) => line.includes(part));
        const x = lines[y]?.indexOf(part) ?? -1;
        expect(x).toBeGreaterThanOrEqual(0);
        return screen.styleAt(x + offset, y).fg;
      };
      expect(color(before, 0)).toBeDefined();
      expect(color(before, 0)).not.toEqual(color(before, before.indexOf('"')));
      expect(color(after, 0)).toEqual(color(before, 0));
      expect(color(`− ${before}`, 0)).not.toEqual(color(`+ ${after}`, 0));
    }
    type("rename");
    key("return");
    expect(submitted[0]).toContain(`-${before}\n+${after}`);
    expect(submitted[0]).not.toContain("\u001b");
  });

  for (const [color, background, expectedAdd, expectedDel] of [
    ["ansi256", undefined, 22, 52],
    ["ansi256", [0, 0, 0], 22, 52],
    ["ansi256", [255, 255, 255], 157, 217],
    [true, undefined, 0x10e5b2d, 0x1691421],
    [true, [0, 0, 0], 0x1004d1d, 0x15c0712],
    [true, [255, 255, 255], 0x1b3fbd1, 0x1ffc1c6],
  ] as const) {
    test(`diff tints in both layouts at ${color === true ? "truecolor" : color} on ${background ?? "default"}`, async () => {
      setTerminalBackground(background);
      const { open, show, screen, key } = setup({ color });
      const before = 'const name = "old";';
      const after = 'const name = "new";';
      await open([changed("sample.ts", 3, [[2, [before], [after]]])]);
      for (const split of [false, true]) {
        if (split) key("l", { ctrl: true });
        const lines = show();
        const row = (part: string) => {
          const y = lines.findIndex((line) => line.includes(part));
          expect(y).toBeGreaterThanOrEqual(0);
          return y;
        };
        const bg = (part: string) => {
          const y = row(part);
          return screen.styleAt(lines[y]?.indexOf(part) ?? 0, y).bg;
        };
        const del = bg(`− ${before}`);
        const add = bg(`+ ${after}`);
        expect(del).toBe(expectedDel);
        expect(add).toBe(expectedAdd);
        expect(bg("line 1")).toBeUndefined();
        // The tint reaches the end of the row, past the text.
        expect(screen.styleAt(100, row(`+ ${after}`)).bg).toEqual(add);
      }
    });
  }
  test("the two revisions carry independent multiline scopes through unchanged lines", async () => {
    const { open, show, screen, key } = setup({ color: true });
    await open([
      {
        path: "sample.ts",
        added: 2,
        removed: 2,
        hunks: [
          "@@ -1,5 +1,5 @@",
          "-/* old",
          "+const x = 1;",
          " const shared = 2;",
          "-*/",
          "+const y = 3;",
          " const s = `first",
          " const inside = 4;`;",
        ],
      },
    ]);
    for (const split of [false, true]) {
      if (split) key("l", { ctrl: true });
      const lines = show();
      const color = (token: string, right = false) => {
        const y = lines.findIndex((line) => line.includes(token));
        const row = lines[y] ?? "";
        const x = right ? row.lastIndexOf(token) : row.indexOf(token);
        expect(x).toBeGreaterThanOrEqual(0);
        return screen.styleAt(x, y).fg;
      };
      expect(color("const shared", true)).toEqual(color("const x"));
      expect(color("const inside")).toEqual(color("first"));
      expect(color("const inside")).not.toEqual(color("const x"));
      if (split) expect(color("const shared")).toEqual(color("/* old"));
    }
  });

  test("a comment that crosses a highlighting batch ends only at its closing marker", async () => {
    const { open, show, screen, key } = setup({ color: true });
    const added = ["/*", ...Array(130).fill("note"), "const hidden = 1;", "*/", "const live = 2;"];
    await open([changed("long.ts", 1, [[1, ["old"], added]])]);
    key("end");
    const lines = show();
    const color = (token: string) => {
      const y = lines.findIndex((line) => line.includes(token));
      const x = lines[y]?.indexOf(token) ?? -1;
      expect(x).toBeGreaterThanOrEqual(0);
      return screen.styleAt(x, y).fg;
    };
    expect(color("const hidden")).toEqual(color("*/"));
    expect(color("const hidden")).not.toEqual(color("const live"));
  });

  test("ctrl or alt with the arrows goes to the next change, with code around it", async () => {
    for (const mods of [{ ctrl: true }, { alt: true }]) {
      const { open, show, key } = setup();
      await open();
      key("down", mods);
      const lines = show();
      expect(text(lines)).toContain("change 2 of 2");
      const at = lines.findIndex((line) => line.includes("80 − line 80"));
      expect(at).toBeGreaterThan(8);
      expect(text(lines)).toContain("line 75");
      expect(text(lines)).toContain("line 88");
      key("up", mods);
      expect(text(show())).toContain("change 1 of 2");
    }
  });

  test("typing opens a box under the change; enter sends it with the lines", async () => {
    const { open, show, key, type, submitted, surface } = setup();
    await open();
    type("not this");
    const lines = show();
    const box = lines.findIndex((line) => line.includes("to mu · src/a.ts:10"));
    expect(lines[box - 1]).toContain("10 + ten");
    expect(lines[box + 1]).toContain("❯ not this");
    key("return");
    expect(submitted).toEqual(["not this\n\nsrc/a.ts:10\n```diff\n-line 10\n+ten\n```"]);
    const after = text(show());
    expect(after).not.toContain("/diff");
    expect(after).toContain("+ ten");
    expect(after).toContain("not this");
    void surface;
  });

  test("kept messages are sent together, and wait when the window is closed", async () => {
    const { open, show, key, type, submitted } = setup();
    await open();
    type("one");
    key("tab");
    expect(text(show())).toContain("change 2 of 2");
    expect(text(show())).toContain("1 message to send");
    key("escape");
    expect(text(show())).toContain("1 message not sent · /diff");
    await open();
    // Back at the place it was left, with the message still under its lines.
    expect(text(show())).toContain("change 2 of 2");
    key("up", { ctrl: true });
    expect(text(show())).toMatch(/↳ +one/);
    key("down", { ctrl: true });
    type("two");
    expect(text(show())).toContain("enter send all 2");
    key("return");
    expect(submitted).toHaveLength(1);
    expect(submitted[0]).toContain("one\n\nsrc/a.ts:10\n");
    expect(submitted[0]).toContain("two\n\nsrc/a.ts:80\n");
  });

  test("backspace takes a kept message back; emptied, it is dropped", async () => {
    const { open, show, key, type } = setup();
    await open();
    type("ab");
    key("tab");
    key("up", { ctrl: true });
    key("backspace");
    expect(text(show())).toContain("❯ ab");
    key("backspace");
    key("backspace");
    key("backspace");
    expect(text(show())).not.toContain("to send");
  });

  test("during a run the message is queued", async () => {
    const { app, open, show, key, type, queued, submitted } = setup();
    app.handleEvent({ type: "agent_start" });
    await open();
    type("wait");
    expect(text(show())).toContain("enter queue");
    key("return");
    expect(submitted).toEqual([]);
    expect(queued).toHaveLength(1);
    expect(text(show())).toContain("wait (src/a.ts:10)");
  });

  test("space selects the whole file and keeps the view; spaces still type", async () => {
    const { open, show, key, type, submitted } = setup();
    await open();
    key("down", { ctrl: true });
    key("space", { text: " " });
    expect(text(show())).toContain("whole file selected");
    type("split this up");
    const lines = show();
    expect(text(lines)).toContain("to mu · src/a.ts (whole file)");
    expect(text(lines)).toContain("80 − line 80");
    key("return");
    expect(submitted[0]).toStartWith("split this up\n\nsrc/a.ts (whole file)\n");
    // Both changes with a few lines around them, not the file's hundred lines.
    expect(submitted[0]).toContain("@@ line 7 @@");
    expect(submitted[0]).toContain("@@ line 77 @@");
    expect(submitted[0]).not.toContain("line 40");
  });

  test("shift+arrows take the cursor's line, then extend; ctrl+c copies them", async () => {
    const { open, show, key, type, copied } = setup();
    await open();
    key("down", { shift: true });
    expect(marked(show())).toHaveLength(1);
    key("down", { shift: true });
    key("down", { shift: true });
    expect(marked(show())).toHaveLength(3);
    key("c", { ctrl: true });
    expect(copied).toEqual(["ten\nline 11"]);
    type("x");
    expect(text(show())).toContain("to mu · src/a.ts:10–11");
    // Esc drops the box, then the selection, then closes.
    key("escape");
    key("escape");
    expect(text(show())).toContain("/diff");
    key("escape");
    expect(text(show())).not.toContain("/diff");
  });

  test("ctrl+f filters paths live and enter applies without sending kept notes", async () => {
    const { open, key, type, show, submitted, reverted } = setup();
    await open();
    type("first");
    key("tab");
    key("delete");
    key("f", { ctrl: true });
    type("SRC/B");
    expect(text(show())).toContain("filter 1/3  SRC/B");
    expect(text(show())).toContain("src/b.ts  new");
    expect(text(show())).not.toContain("a.ts");
    key("return");
    expect(submitted).toEqual([]);
    key("delete");
    expect(reverted).toEqual([]);
    key("right");
    type("second");
    key("return");
    expect(submitted[0]).toContain("src/a.ts:10");
    expect(submitted[0]).toContain("src/b.ts:5");
  });

  test("editing and clearing a filter keeps the chosen file in either layout", async () => {
    for (const split of [false, true]) {
      const { open, key, send, show } = setup();
      await open();
      if (split) key("l", { ctrl: true });
      key("f", { ctrl: true });
      send({ type: "paste", text: ".tsx" });
      expect(text(show())).toContain("No matching files.");
      key("backspace");
      expect(text(show())).toContain("filter 2/3  .ts");
      key("down");
      key("return");
      key("escape");
      const lines = text(show());
      expect(lines).toContain("3 files");
      expect(lines).toContain("src/b.ts  new");
      expect(lines).not.toContain("filter 2/3");
    }
  });

  test("a path filter follows scope changes and refreshes, not a new review", async () => {
    const { open, key, type, surface, show, settle } = setup({ width: 75 });
    await open();
    key("f", { ctrl: true });
    type("a.ts");
    key("return");
    key("tab");
    await settle();
    expect(text(show())).toContain("No matching files.");
    key("tab");
    surface.refreshReview([changed("lib/a.ts", 20, B), changed("lib/b.ts", 20, B)]);
    expect(text(show())).toContain("filter 1/2  a.ts");
    expect(text(show())).toContain("lib/a.ts");
    key("escape");
    key("escape");
    await open();
    expect(text(show())).toContain("3 files");
  });

  test("tab shows what the last prompt changed, and back", async () => {
    const { open, show, key, settle } = setup();
    await open();
    key("tab");
    await settle();
    const lines = text(show());
    expect(lines).toContain("1 file +2");
    expect(lines).toContain("“add the five lines”");
    expect(lines).not.toContain("revert file");
    key("delete");
    expect(text(show())).not.toContain("del again");
    key("tab");
    expect(text(show())).toContain("3 files");
  });

  test("del twice puts the file back, once does not", async () => {
    const { open, show, key, settle, reverted } = setup();
    await open();
    key("delete");
    expect(text(show())).toContain("del again puts a.ts back");
    key("down");
    key("delete");
    expect(reverted).toEqual([]);
    key("delete");
    await settle();
    expect(reverted).toEqual(["src/a.ts"]);
    expect(text(show())).toContain("2 files");
  });

  test("side by side pairs the lines, and needs a wide terminal", async () => {
    const wide = setup();
    await wide.open();
    wide.key("l", { ctrl: true });
    expect(text(wide.show())).toMatch(/10 − line 10 +│ +10 \+ ten/);
    wide.type("why");
    wide.key("return");
    expect(wide.submitted[0]).toContain("-line 10\n+ten");
    const narrow = setup({ width: 90 });
    await narrow.open();
    expect(text(narrow.show())).toContain("file 1 of 3");
    narrow.key("l", { ctrl: true });
    expect(text(narrow.show())).toContain("side by side needs a terminal 110 columns wide");
  });

  test("a binary file says so, and a message is about the file", async () => {
    const { open, show, key, type, submitted } = setup();
    await open();
    key("right");
    key("right");
    expect(text(show())).toContain("A binary file");
    type("too big");
    expect(text(show())).toContain("to mu · src/logo.png (whole file)");
    key("return");
    expect(submitted[0]).toContain("(no lines to show: a binary or empty file)");
  });

  test("the mouse chooses files and lines, drags a selection and edits the message", async () => {
    const { open, show, mouse, type, key } = setup();
    await open();
    let lines = show();
    const b = lines.findIndex((line) => line.includes("A b.ts"));
    mouse("press", 6, b);
    mouse("release", 6, b);
    lines = show();
    expect(text(lines)).toContain("src/b.ts  new  +2");
    const from = lines.findIndex((line) => line.includes("five a"));
    mouse("press", 60, from);
    mouse("drag", 60, from + 1);
    mouse("release", 60, from + 1);
    expect(marked(show())).toHaveLength(2);
    type("ac");
    lines = show();
    const box = lines.findIndex((line) => line.includes("❯ ac"));
    mouse("press", (lines[box] ?? "").indexOf("ac") + 1, box);
    mouse("release", (lines[box] ?? "").indexOf("ac") + 1, box);
    key("b", { text: "b" });
    expect(text(show())).toContain("❯ abc");
  });

  test("refresh disarms Delete even when the same path stays selected", async () => {
    for (const path of ["src/a.ts", "src/b.ts"]) {
      const { open, key, surface, reverted } = setup();
      await open();
      key("delete");
      surface.refreshReview([changed(path, 20, B)]);
      key("delete");
      expect(reverted).toEqual([]);
      key("delete");
      expect(reverted).toEqual([path]);
    }
  });

  test("refresh cannot retarget or discard a message being written", async () => {
    for (const files of [[], [changed("src/b.ts", 20, B)]]) {
      const { open, key, type, surface, submitted, show } = setup();
      await open();
      type("fix this");
      surface.refreshReview(files);
      expect(text(show())).toContain("fix this");
      key("return");
      expect(submitted[0]).toContain("src/a.ts:10");
      expect(submitted[0]).toContain("+ten");
      expect(submitted[0]).not.toContain("src/b.ts");
    }
  });

  test("keeping a draft applies the newest refresh without changing its quote", async () => {
    const { open, key, type, surface, submitted, show } = setup();
    await open();
    type("fix this");
    surface.refreshReview([]);
    surface.refreshReview([changed("src/b.ts", 20, B)]);
    key("tab");
    expect(text(show())).toContain("src/b.ts");
    key("return");
    expect(submitted[0]).toContain("src/a.ts:10");
  });

  test("discarding a draft cannot cancel a newer last-prompt refresh", async () => {
    const { open, source, surface, show, key, type, settle } = setup();
    let files = [changed("src/a.ts", 100, A)];
    source.files = async () => files;
    await open();
    key("tab");
    await settle();
    type("discard me");
    surface.refreshReview([]);
    await settle();
    files = [changed("src/b.ts", 20, B)];
    surface.refreshReview([]);
    key("escape");
    await settle();
    expect(text(show())).toContain("src/b.ts");
    expect(text(show())).not.toContain("discard me");
  });

  test("opens on the last prompt when it cancels all session changes", async () => {
    const { surface, source, show, key, settle } = setup();
    surface.openReview(source, [], [changed("src/b.ts", 20, B)]);
    await settle();
    expect(text(show())).toContain("src/b.ts");
    key("delete");
    expect(text(show())).not.toContain("del again");
    key("tab");
    expect(text(show())).toContain("No changes yet.");
  });

  test("a run ending refreshes the files and keeps the place and messages", async () => {
    const { open, show, surface, key, type } = setup();
    await open();
    key("down", { ctrl: true });
    type("keep me");
    key("tab");
    key("up", { ctrl: true });
    key("down", { ctrl: true });
    surface.refreshReview([
      changed("src/0.ts", 5, [[2, [], ["new"]]]),
      changed("src/a.ts", 100, [...A, [20, [], ["twenty"]]] as Edits),
    ]);
    const lines = text(show());
    expect(lines).toContain("src/a.ts  edited");
    expect(lines).toContain("change 3 of 3");
    expect(lines).toContain("1 message to send");
  });

  test("an approval takes the keys while the window is open", async () => {
    const { app, open, show, key } = setup();
    await open();
    app.handleEvent({
      type: "permission_asked",
      request: {
        id: "p1",
        toolCallId: "c1",
        toolName: "bash",
        permission: "bash",
        pattern: "ls",
        description: "run bash",
      },
    } as never);
    expect(text(show())).toContain("allow once");
    key("down");
    app.handleEvent({ type: "permission_resolved", requestId: "p1" } as never);
    // The arrow moved the approval's choice, not the cursor behind it.
    expect(marked(show())[0]).toContain("❯    10 − line 10");
  });

  test("another session starts without the messages kept for this one", async () => {
    const { open, show, key, type, surface, source } = setup();
    await open();
    type("one");
    key("tab");
    surface.openReview({ ...source, session: "s2" }, await source.files("session"));
    expect(text(show())).not.toContain("to send");
  });

  test("nearby edits are one change; far ones and other hunks are not", () => {
    const kinds = (code: string) =>
      [...code].map((ch) => ({
        kind: ({ "+": "add", "-": "del", " ": "context", "~": "gap" } as const)[ch] as "add",
        text: "",
      }));
    expect(changeBlocks(kinds("-+   +"))).toEqual([0, 0, 0, 0, 0, 0]);
    expect(changeBlocks(kinds("+    +"))).toEqual([0, -1, -1, -1, -1, 1]);
    expect(changeBlocks(kinds("+~+"))).toEqual([0, -1, 1]);
  });

  test("a huge file costs a frame no more than a small one", async () => {
    const { source, surface, show, key, settle } = setup({ color: true });
    const huge = changed("src/huge.ts", 60_000, [[50_000, ["line 50000"], ["x"]]], 1e9);
    surface.openReview({ ...source, session: "big", whole: async () => huge }, [huge]);
    await settle();
    show();
    const start = performance.now();
    for (let i = 0; i < 50; i++) {
      key("down");
      show();
    }
    key("end");
    expect(text(show())).toContain("line 60000");
    expect((performance.now() - start) / 51).toBeLessThan(25);
  });
});
