import { describe, expect, test } from "bun:test";
import { InputDecoder } from "./input.ts";
import { Frame, ScreenRenderer } from "./screen.ts";
import { AnsiCache, parseAnsi } from "./screen-ansi.ts";
import { rgb, ScreenBuffer, StyleTable } from "./screen-buffer.ts";
import { HeadlessTerminal } from "./screen-headless.ts";
import { distribute, splitRows } from "./screen-layout.ts";
import { type ScrollItem, ScrollView, scrollbarThumb } from "./screen-scroll.ts";
import { diffScreens } from "./screen-writer.ts";
import { Terminal } from "./terminal.ts";

const ESC = "\u001b";

function seeded(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    return s / 0x7fffffff;
  };
}

// The terminal must show exactly what the buffer holds.
function expectShows(term: HeadlessTerminal, buffer: ScreenBuffer): void {
  expect(term.lines()).toEqual(buffer.lines());
  for (let y = 0; y < buffer.height; y++)
    for (let x = 0; x < buffer.width; x++) {
      if (buffer.char(x, y) === "") continue;
      expect([x, y, term.styleAt(x, y)]).toEqual([x, y, buffer.table.get(buffer.style(x, y))]);
    }
}

describe("screen buffer", () => {
  test("a wide grapheme never splits at the clip edge", () => {
    const buffer = new ScreenBuffer(6, 1);
    buffer.pushClip({ x: 0, y: 0, width: 3, height: 1 });
    buffer.text(0, 0, "a界界");
    buffer.popClip();
    expect(buffer.lines()).toEqual(["a界   "]);
    buffer.pushClip({ x: 0, y: 0, width: 2, height: 1 });
    buffer.text(0, 0, "a界");
    buffer.popClip();
    expect(buffer.lines()[0]?.startsWith("a ")).toBe(true);
  });

  test("overwriting half of a wide grapheme blanks the other half", () => {
    const buffer = new ScreenBuffer(4, 1);
    buffer.text(0, 0, "界界");
    buffer.text(1, 0, "x");
    expect(buffer.lines()).toEqual([" x界"]);
  });
});

describe("ansi parsing", () => {
  test("SGR colours, attributes, resets and links", () => {
    const table = new StyleTable();
    const spans = parseAnsi(
      `a${ESC}[1;38;2;10;20;30mb${ESC}[22;4mc${ESC}[0m${ESC}]8;;https://x${ESC}\\d${ESC}]8;;${ESC}\\e`,
      table,
    );
    expect(spans.map((s) => [s.text, table.get(s.style)])).toEqual([
      ["a", {}],
      ["b", { bold: true, fg: rgb(10, 20, 30) }],
      ["c", { underline: true, fg: rgb(10, 20, 30) }],
      ["d", { link: "https://x" }],
      ["e", {}],
    ]);
  });

  test("reset returns to the base style, so a pane background survives", () => {
    const table = new StyleTable();
    const base = table.id({ bg: rgb(1, 2, 3) });
    const spans = parseAnsi(`${ESC}[31mx${ESC}[0my`, table, base);
    expect(table.get(spans[1]?.style ?? -1)).toEqual({ bg: rgb(1, 2, 3) });
  });

  test("erase characters fills cells in the pen's background (a band to the row's end)", () => {
    const table = new StyleTable();
    const spans = parseAnsi(`${ESC}[48;2;1;2;3m hi${ESC}[4X${ESC}[0m`, table);
    expect(spans.map((s) => [s.text, table.get(s.style)])).toEqual([
      [" hi    ", { bg: rgb(1, 2, 3) }],
    ]);
  });
});

describe("diff writer", () => {
  test("random frames replay exactly on a terminal", () => {
    const random = seeded(7);
    const width = 30;
    const height = 8;
    const table = new StyleTable();
    const term = new HeadlessTerminal(width, height);
    const styles = [
      {},
      { bold: true },
      { fg: 1 },
      { fg: rgb(200, 100, 50), bg: 236 },
      { inverse: true, italic: true },
      { link: "https://example.com", underline: true },
    ].map((s) => table.id(s));
    const glyphs = ["a", "b", " ", "界", "─", "é", "🙂"];
    let previous: ScreenBuffer | undefined;
    for (let frame = 0; frame < 60; frame++) {
      const next = new ScreenBuffer(width, height, table);
      if (previous)
        for (let i = 0; i < previous.chars.length; i++) {
          next.chars[i] = previous.chars[i] ?? " ";
          next.styles[i] = previous.styles[i] ?? 0;
        }
      const edits = Math.floor(random() * 12);
      for (let e = 0; e < edits; e++) {
        const x = Math.floor(random() * width);
        const y = Math.floor(random() * height);
        let text = "";
        for (let k = 0; k < 1 + random() * 6; k++)
          text += glyphs[Math.floor(random() * glyphs.length)];
        next.text(x, y, text, styles[Math.floor(random() * styles.length)]);
      }
      term.write(diffScreens(previous, next));
      expectShows(term, next);
      previous = next;
    }
  });

  test("scroll hints shift the region and the screen still replays exactly", () => {
    const random = seeded(11);
    const width = 24;
    const height = 10;
    const written: string[] = [];
    const terminal = new Terminal({
      write: (d) => void written.push(d),
      columns: width,
      rows: height,
      isTty: true,
    });
    terminal.start();
    const renderer = new ScreenRenderer(terminal, 0);
    renderer.start();
    const term = new HeadlessTerminal(width, height);
    let content = Array.from({ length: 40 }, (_, i) => `line ${i} ${"界".repeat(i % 3)}`);
    let top = 0;
    try {
      for (let frame = 0; frame < 80; frame++) {
        // Some frames truly scroll, some hint a shift that is wrong; both must end exact.
        const move = Math.floor(random() * 7) - 3;
        top = Math.max(0, Math.min(content.length - 8, top + move));
        if (random() < 0.2) content = content.map((line) => `${line}!`);
        const truthful = random() < 0.7;
        const shown = renderer.paint((f) => {
          for (let y = 0; y < 8; y++) f.buffer.text(0, y, content[top + y] ?? "");
          f.buffer.text(0, 9, `status ${frame}`);
          const delta = truthful ? move : Math.floor(random() * 5) - 2;
          if (delta !== 0) f.scroll = { top: 0, bottom: 7, delta };
        });
        term.write(written.splice(0).join(""));
        expectShows(term, shown.buffer);
      }
    } finally {
      terminal.restore();
    }
  });

  test("an unchanged screen writes nothing, one cell writes a few bytes", () => {
    const a = new ScreenBuffer(80, 24);
    a.text(0, 0, "hello");
    const b = new ScreenBuffer(80, 24, a.table);
    b.text(0, 0, "hello");
    expect(diffScreens(a, b)).toBe("");
    const c = new ScreenBuffer(80, 24, a.table);
    c.text(0, 0, "hellO");
    expect(diffScreens(b, c)).toBe(`${ESC}[1;5HO`);
  });
});

describe("layout", () => {
  test("fixed sizes first, flex shares the rest within min and max", () => {
    expect(distribute(20, [{ size: 5 }, { flex: 1 }, { size: 1 }])).toEqual([5, 14, 1]);
    expect(distribute(10, [{ flex: 1 }, { flex: 1, max: 2 }])).toEqual([8, 2]);
    expect(distribute(10, [{ flex: 1 }, { hidden: true, size: 4 }, { flex: 2 }])).toEqual([
      3, 0, 7,
    ]);
    expect(distribute(3, [{ size: 5 }, { flex: 1 }])).toEqual([3, 0]);
    expect(
      splitRows({ x: 0, y: 2, width: 9, height: 10 }, [{ flex: 1 }, { size: 3 }]).map((r) => r.y),
    ).toEqual([2, 9]);
  });
});

function items(counts: number[], prefix = "i"): ScrollItem[] {
  return counts.map((rows, n) => ({
    id: `${prefix}${n}`,
    version: rows,
    render: () => Array.from({ length: rows }, (_, r) => `${prefix}${n}.${r}`),
  }));
}

describe("scroll view", () => {
  test("follows the bottom as items grow", () => {
    const view = new ScrollView();
    view.setSize(10, 3);
    view.setItems(items([2, 2]));
    expect(view.layout().map((r) => r.line)).toEqual(["i0.1", "i1.0", "i1.1"]);
    view.setItems(items([2, 4]));
    expect(view.layout().map((r) => r.line)).toEqual(["i1.1", "i1.2", "i1.3"]);
  });

  test("short content can rest at the bottom until the view is full", () => {
    const view = new ScrollView({ rest: "bottom" });
    const table = new StyleTable();
    const buffer = new ScreenBuffer(10, 4, table);
    const rect = { x: 0, y: 0, width: 10, height: 4 };
    view.setItems(items([2]));
    view.paint(buffer, rect, new AnsiCache(table));
    expect(buffer.lines().map((line) => line.trimEnd())).toEqual(["", "", "i0.0", "i0.1"]);
    expect(view.paintedTop).toBe(2);
    expect(view.pointAt(1, 1)).toBeUndefined();
    expect(view.pointAt(1, 3)).toEqual({ id: "i0", row: 1, col: 1 });
    view.setItems(items([2, 4]));
    view.paint(buffer, rect, new AnsiCache(table));
    expect(buffer.lines()[0]?.trimEnd()).toBe("i1.0");
    expect(view.paintedTop).toBe(0);
  });

  test("growth above the anchor does not move what is on screen", () => {
    const view = new ScrollView();
    view.setSize(10, 2);
    view.setItems(items([3, 3, 3]));
    view.scrollBy(-4);
    const before = view.layout().map((r) => r.line);
    expect(view.atBottom).toBe(false);
    view.setItems(items([9, 3, 3]));
    expect(view.layout().map((r) => r.line)).toEqual(before);
  });

  test("scrolling past the end rests on the bottom and follows again", () => {
    const view = new ScrollView();
    view.setSize(10, 2);
    view.setItems(items([3, 3]));
    view.scrollToTop();
    expect(view.layout()[0]?.line).toBe("i0.0");
    view.scrollBy(100);
    expect(view.atBottom).toBe(true);
    expect(view.layout().map((r) => r.line)).toEqual(["i1.1", "i1.2"]);
  });

  test("only items in view are laid out", () => {
    let rendered = 0;
    const many: ScrollItem[] = Array.from({ length: 10_000 }, (_, n) => ({
      id: `m${n}`,
      version: 0,
      render: () => {
        rendered++;
        return [`row ${n}`];
      },
    }));
    const view = new ScrollView();
    view.setSize(20, 10);
    view.setItems(many);
    view.layout();
    expect(rendered).toBe(10);
  });

  test("scrollbar metrics track measured heights, replacements and new widths", () => {
    const view = new ScrollView();
    view.setSize(20, 2);
    view.setItems(items([3, 0, 4, 2]));
    view.layout();
    expect(view.metrics()).toEqual({ total: 5, top: 3, height: 2 });
    view.rows(0);
    view.rows(1);
    expect(view.metrics()).toEqual({ total: 6, top: 4, height: 2 });
    view.scrollBy(-1);
    expect(view.metrics()).toEqual({ total: 9, top: 6, height: 2 });
    view.setItems(items([6, 0, 4, 2]));
    expect(view.metrics()).toEqual({ total: 7, top: 4, height: 2 });
    view.setSize(30, 2);
    view.layout();
    expect(view.metrics()).toEqual({ total: 8, top: 5, height: 2 });
  });

  test("replacing the live tail preserves earlier corrections across tree boundaries", () => {
    const view = new ScrollView();
    view.setSize(40, 2);
    view.setItems(items([3, 0, 6, 2]));
    for (let i = 0; i < 4; i++) view.rows(i);
    view.scrollTo("i2");
    const before = view.layout();
    view.replaceTail(3, items([2, 4, 0, 3, 1], "new"));
    expect(view.layout()).toEqual(before);
    expect(view.metrics()).toEqual({ total: 14, top: 3, height: 2 });
    for (let i = 3; i < 8; i++) view.rows(i);
    expect(view.metrics()).toEqual({ total: 19, top: 3, height: 2 });
    view.replaceTail(4, []);
    expect(view.metrics()).toEqual({ total: 11, top: 3, height: 2 });
    view.replaceTail(4, items([5], "other"));
    view.scrollToBottom();
    expect(view.layout()[0]?.line).toBe("other0.3");
    expect(view.metrics()).toEqual({ total: 16, top: 14, height: 2 });
  });

  test("scrollbar queries do not read estimates across the whole list", () => {
    const view = new ScrollView();
    let reads = 0;
    view.setItems(
      items(Array(1000).fill(1)).map((item) => ({
        ...item,
        get estimate() {
          reads++;
          return 2;
        },
      })),
    );
    reads = 0;
    view.setSize(10, 3);
    view.layout();
    expect(view.metrics().total).toBe(1997);
    expect(reads).toBeLessThan(10);
  });

  test("selection copies text across items in content coordinates", () => {
    const view = new ScrollView();
    const table = new StyleTable();
    const buffer = new ScreenBuffer(10, 4, table);
    view.setItems(items([2, 2]));
    view.paint(buffer, { x: 0, y: 0, width: 10, height: 4 }, new AnsiCache(table));
    const anchor = view.pointAt(2, 1);
    const head = view.pointAt(1, 2);
    if (!anchor || !head) throw new Error("no content under the points");
    view.selection = { anchor, head };
    expect(view.selectedText()).toBe(".1\ni1");
    view.paint(buffer, { x: 0, y: 0, width: 10, height: 4 }, new AnsiCache(table));
    expect(table.get(buffer.style(2, 1)).inverse).toBe(true);
    expect(table.get(buffer.style(1, 1)).inverse).toBeUndefined();
  });

  test("scrollbar thumb spans the visible share", () => {
    expect(scrollbarThumb(100, 0, 10, 10)).toEqual({ start: 0, size: 1 });
    expect(scrollbarThumb(100, 90, 10, 10)).toEqual({ start: 9, size: 1 });
    expect(scrollbarThumb(5, 0, 10, 10)).toEqual({ start: 0, size: 10 });
  });
});

describe("layers", () => {
  test("floats clip to their rect, backdrops dim the base, hits find the top layer", () => {
    const buffer = new ScreenBuffer(10, 3);
    const frame = new Frame(buffer);
    buffer.text(0, 1, "base base!");
    frame.region({ x: 0, y: 0, width: 10, height: 3 }, "pane");
    frame.float({
      rect: { x: 2, y: 1, width: 4, height: 1 },
      backdrop: true,
      paint: (b, r) => {
        b.text(r.x, r.y, "floating");
        frame.region(r, "menu");
      },
    });
    frame.compose();
    expect(buffer.lines()[1]).toBe("bafloaase!");
    expect(buffer.table.get(buffer.style(0, 1)).dim).toBe(true);
    expect(buffer.table.get(buffer.style(2, 1)).dim).toBeUndefined();
    expect(frame.hitTest(3, 1)).toBe("menu");
    expect(frame.hitTest(0, 1)).toBe("pane");
  });
});

describe("mouse input", () => {
  test("clicks, drags and focus decode only when asked for", () => {
    const raw = `${ESC}[<0;4;2M${ESC}[<32;5;2M${ESC}[<0;5;2m${ESC}[<20;1;1M${ESC}[I`;
    const events = new InputDecoder({ mouse: true }).push(raw);
    expect(events).toEqual([
      {
        type: "mouse",
        action: "press",
        button: "left",
        column: 4,
        row: 2,
        shift: false,
        alt: false,
        ctrl: false,
      },
      {
        type: "mouse",
        action: "drag",
        button: "left",
        column: 5,
        row: 2,
        shift: false,
        alt: false,
        ctrl: false,
      },
      {
        type: "mouse",
        action: "release",
        button: "left",
        column: 5,
        row: 2,
        shift: false,
        alt: false,
        ctrl: false,
      },
      {
        type: "mouse",
        action: "press",
        button: "left",
        column: 1,
        row: 1,
        shift: true,
        alt: false,
        ctrl: true,
      },
      { type: "focus", focused: true },
    ]);
    expect(new InputDecoder().push(`${ESC}[<0;4;2M`)[0]?.type).toBe("unknown");
  });
});

function fakeTerminal(width = 20, height = 4) {
  const written: string[] = [];
  const terminal = new Terminal({
    write: (d) => void written.push(d),
    columns: width,
    rows: height,
    isTty: true,
  });
  return { terminal, written };
}

describe("screen renderer", () => {
  test("a suspend hands the screen back and a resume re-enters it and asks for a repaint", () => {
    const written: string[] = [];
    let raw = false;
    const terminal = new Terminal({
      write: (d) => void written.push(d),
      columns: 20,
      rows: 5,
      isTty: true,
      setRawMode: (on) => {
        raw = on;
      },
    });
    let stopped = 0;
    let resumed = 0;
    terminal.stop = () => void stopped++;
    terminal.onResume = () => void resumed++;
    terminal.start();
    terminal.setAlternateScreen(true, true);
    written.length = 0;
    process.emit("SIGTSTP");
    const out = written.join("");
    expect(out).toContain(`${ESC}[?1004l`);
    expect(out).toContain(`${ESC}[?1049l`);
    expect(out).toContain(`${ESC}[?25h`);
    expect(raw).toBe(false);
    expect(stopped).toBe(1);
    written.length = 0;
    process.emit("SIGCONT");
    expect(written.join("")).toContain(`${ESC}[?1049h`);
    expect(written.join("")).toContain(`${ESC}[?1004h`);
    expect(raw).toBe(true);
    expect(resumed).toBe(1);
    // A second SIGCONT without a suspend changes nothing.
    process.emit("SIGCONT");
    expect(resumed).toBe(1);
    terminal.restore();
  });

  test("an uncaught error turns the fullscreen modes off before reporting", () => {
    const written: string[] = [];
    const terminal = new Terminal({
      write: (d) => void written.push(d),
      columns: 20,
      rows: 5,
      isTty: true,
    });
    terminal.start();
    terminal.setAlternateScreen(true, true);
    written.length = 0;
    const exit = process.exit;
    const stderr = process.stderr.write;
    let code: number | undefined;
    process.exit = ((c?: number) => {
      code = c;
    }) as typeof process.exit;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      process.emit("uncaughtException", new Error("boom"), "uncaughtException");
    } finally {
      process.exit = exit;
      process.stderr.write = stderr;
    }
    const out = written.join("");
    for (const mode of ["1004", "1006", "1002", "1000", "1049"])
      expect(out).toContain(`${ESC}[?${mode}l`);
    expect(out).toContain(`${ESC}[?7h`);
    expect(code).toBe(1);
  });

  test("enters fullscreen modes, repaints only changes, restores and prints the hint", () => {
    const { terminal, written } = fakeTerminal();
    const renderer = new ScreenRenderer(terminal);
    renderer.start();
    expect(written.join("")).toContain(
      `${ESC}[?1049h${ESC}[?1000h${ESC}[?1002h${ESC}[?1006h${ESC}[?1004h${ESC}[?7l`,
    );
    const term = new HeadlessTerminal(20, 4);
    const draw = (text: string) => (frame: Frame) => {
      frame.buffer.text(0, 0, text);
      frame.cursor = { x: 3, y: 2 };
    };
    written.length = 0;
    renderer.paint(draw("hello"));
    term.write(written.join(""));
    expect(term.lines()[0]).toBe("hello               ");
    expect(term.cursor).toEqual({ x: 3, y: 2 });
    written.length = 0;
    renderer.paint(draw("hello"));
    // Only the cursor park: nothing on screen changed.
    expect(written.join("")).toBe(`${ESC}[?2026h${ESC}[3;4H${ESC}[?2026l`);
    renderer.stop("mu --resume abc\n");
    const restored = written.join("");
    expect(restored).toContain(`${ESC}[?7h`);
    expect(restored.indexOf(`${ESC}[?1002l`)).toBeLessThan(restored.indexOf(`${ESC}[?1049l`));
    expect(restored.endsWith("mu --resume abc\n")).toBe(true);
  });

  test("frame cost does not depend on how much content exists", () => {
    const { terminal } = fakeTerminal(120, 40);
    const renderer = new ScreenRenderer(terminal);
    const time = (count: number) => {
      const view = new ScrollView();
      view.setItems(
        Array.from({ length: count }, (_, n) => ({
          id: `${n}`,
          version: 0,
          render: () => [`line ${n} ${"x".repeat(80)}`],
        })),
      );
      renderer.invalidate();
      const start = performance.now();
      for (let k = 0; k < 20; k++)
        renderer.paint((f) => view.paint(f.buffer, f.rect, renderer.ansi));
      return performance.now() - start;
    };
    time(100);
    const small = time(100);
    const large = time(100_000);
    expect(large).toBeLessThan(small * 5 + 20);
  });
});
