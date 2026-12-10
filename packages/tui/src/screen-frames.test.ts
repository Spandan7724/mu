import { afterEach, describe, expect, test } from "bun:test";
import { BLOCK_CURSOR_ON } from "./components.ts";
import type { RenderFrame } from "./renderer.ts";
import { FrameScreenRenderer } from "./screen-frames.ts";
import { HeadlessTerminal } from "./screen-headless.ts";
import { Terminal } from "./terminal.ts";

const ESC = "\u001b";
const started: Terminal[] = [];
afterEach(() => {
  for (const terminal of started.splice(0)) terminal.restore();
});

function setup(width = 30, height = 6) {
  const written: string[] = [];
  const terminal = new Terminal({
    write: (d) => void written.push(d),
    columns: width,
    rows: height,
    isTty: true,
  });
  terminal.start();
  started.push(terminal);
  const renderer = new FrameScreenRenderer(terminal, 0);
  const screen = new HeadlessTerminal(width, height);
  const show = (frame: RenderFrame) => {
    renderer.renderNow(frame);
    screen.write(written.splice(0).join(""));
    return screen.lines().map((line) => line.trimEnd());
  };
  return { renderer, written, screen, show };
}

const frame = (count: number, managed = ["> composer"]): RenderFrame => ({
  transcript: Array.from({ length: count }, (_, n) => `row ${n}`),
  managed,
  dirtyFrom: 0,
});

const wheel = (direction: "up" | "down") => ({
  type: "scroll" as const,
  direction,
  column: 1,
  row: 1,
});

describe("frame screen renderer", () => {
  test("the composer stays at the bottom and the caret waits in it", () => {
    const { show, screen } = setup();
    const lines = show(frame(2, ["> hi", `> ${BLOCK_CURSOR_ON} ${ESC}[27m`]));
    expect(lines).toEqual(["row 0", "row 1", "", "", "> hi", ">"]);
    expect(screen.cursor).toEqual({ x: 2, y: 5 });
  });

  test("the wheel scrolls back and new output does not move what is read", () => {
    const { show, renderer } = setup();
    expect(show(frame(10)).slice(0, 5)).toEqual(["row 5", "row 6", "row 7", "row 8", "row 9"]);
    expect(renderer.handleInput(wheel("up"))).toBe(true);
    const scrolled = show(frame(10));
    expect(scrolled[0]).toBe("row 2");
    expect(scrolled[4]).toContain("3 more rows");
    expect(show(frame(14))[0]).toBe("row 2");
    renderer.handleInput(wheel("down"));
    renderer.handleInput(wheel("down"));
    renderer.handleInput(wheel("down"));
    expect(show(frame(14)).slice(0, 5)).toEqual(["row 9", "row 10", "row 11", "row 12", "row 13"]);
  });

  test("a drag copies the selected transcript text", () => {
    const { show, renderer, written } = setup();
    show(frame(3));
    const mouse = (action: "press" | "drag" | "release", column: number, row: number) =>
      renderer.handleInput({
        type: "mouse",
        action,
        button: "left",
        column,
        row,
        shift: false,
        alt: false,
        ctrl: false,
      });
    mouse("press", 3, 1);
    mouse("drag", 2, 2);
    mouse("release", 2, 2);
    const out = written.join("");
    const start = out.indexOf(`${ESC}]52;c;`) + `${ESC}]52;c;`.length;
    const copy = out.slice(start, out.indexOf("\u0007", start));
    expect(Buffer.from(copy, "base64").toString()).toBe("w 0\nro");
  });

  test("a full-screen frame takes the wheel itself", () => {
    const { show, renderer } = setup();
    show({ ...frame(3), alternate: true });
    expect(renderer.handleInput(wheel("up"))).toBe(false);
  });

  test("finishing leaves the alternate screen and prints only the hint", () => {
    const { show, renderer, written } = setup();
    show(frame(3));
    expect(written.length).toBe(0);
    renderer.finish("mu --resume abc\n");
    const out = written.join("");
    expect(out.indexOf(`${ESC}[?1049l`)).toBeGreaterThanOrEqual(0);
    expect(out.endsWith("mu --resume abc\n")).toBe(true);
    expect(out).not.toContain("row 0");
  });
});
