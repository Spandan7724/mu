import { AnsiCache } from "./screen-ansi.ts";
import { type CellStyle, type Rect, ScreenBuffer, StyleTable } from "./screen-buffer.ts";
import { diffScreens } from "./screen-writer.ts";
import type { Terminal } from "./terminal.ts";

export type Painter = (buffer: ScreenBuffer, rect: Rect) => void;

export interface FloatLayer {
  rect: Rect;
  paint: Painter;
  // Higher draws later; equal z keeps insertion order.
  z?: number;
  // Dims everything beneath it (modal windows).
  backdrop?: boolean;
}

export interface HitRegion {
  rect: Rect;
  id: string;
}

// One frame of the fullscreen surface: a base layer, floating windows over it, and an
// overlay on top. Hit regions registered while painting answer which node a cell shows.
export class Frame {
  private floats: FloatLayer[] = [];
  private overlays: Painter[] = [];
  private regions: { region: HitRegion; layer: number }[] = [];
  private layer = 0;
  cursor: { x: number; y: number } | undefined;
  // Rows top..bottom moved up by `delta` since the last frame (down when negative):
  // the renderer shifts them on the terminal and writes only what then differs.
  scroll: { top: number; bottom: number; delta: number } | undefined;

  constructor(readonly buffer: ScreenBuffer) {}

  get rect(): Rect {
    return { x: 0, y: 0, width: this.buffer.width, height: this.buffer.height };
  }

  float(layer: FloatLayer): void {
    this.floats.push(layer);
  }

  overlay(paint: Painter): void {
    this.overlays.push(paint);
  }

  region(rect: Rect, id: string): void {
    this.regions.push({ region: { rect, id }, layer: this.layer });
  }

  // Paints floats and overlays over the base already in the buffer.
  compose(): void {
    const floats = this.floats.map((layer, order) => ({ layer, order }));
    floats.sort((a, b) => (a.layer.z ?? 0) - (b.layer.z ?? 0) || a.order - b.order);
    const table = this.buffer.table;
    for (const { layer } of floats) {
      this.layer++;
      if (layer.backdrop)
        this.buffer.restyle(this.rect, (id) => {
          const style = table.get(id);
          return table.id({ ...style, dim: true, bold: false });
        });
      // A float hides what is under it from hit testing.
      this.region(layer.rect, "");
      this.buffer.pushClip(layer.rect);
      this.buffer.fill(layer.rect);
      layer.paint(this.buffer, layer.rect);
      this.buffer.popClip();
    }
    this.layer++;
    for (const paint of this.overlays) paint(this.buffer, this.rect);
  }

  // The topmost region at a cell; "" when a float covers it without naming a region.
  hitTest(x: number, y: number): string | undefined {
    let best: { id: string; layer: number; index: number } | undefined;
    this.regions.forEach(({ region, layer }, index) => {
      const r = region.rect;
      if (x < r.x || x >= r.x + r.width || y < r.y || y >= r.y + r.height) return;
      if (!best || layer > best.layer || (layer === best.layer && index > best.index))
        best = { id: region.id, layer, index };
    });
    return best?.id;
  }
}

// Paints frames onto the alternate screen of a terminal, writing only what changed.
// Frames are coalesced to one per interval; idle frames write nothing.
export class ScreenRenderer {
  readonly table = new StyleTable();
  readonly ansi = new AnsiCache(this.table);
  private previous: ScreenBuffer | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private pending: ((frame: Frame) => void) | undefined;
  private last: Frame | undefined;
  private active = false;
  bytesWritten = 0;

  constructor(
    private terminal: Terminal,
    private throttleMs = 16,
  ) {}

  start(): void {
    if (this.active) return;
    this.active = true;
    this.terminal.start();
    this.terminal.setAlternateScreen(true, true);
    this.previous = undefined;
  }

  // Leaves the alternate screen and writes `after` (the resume hint) on the main one.
  stop(after = ""): void {
    this.cancel();
    if (!this.active) return;
    this.active = false;
    this.terminal.restore();
    if (after) this.terminal.write(after);
  }

  // Forces a full repaint on the next frame (resize, resume from suspend).
  invalidate(): void {
    this.previous = undefined;
  }

  style(style: CellStyle): number {
    return this.table.id(style);
  }

  request(draw: (frame: Frame) => void): void {
    this.pending = draw;
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const next = this.pending;
      this.pending = undefined;
      if (next) this.paint(next);
    }, this.throttleMs);
  }

  paint(draw: (frame: Frame) => void): Frame {
    const buffer = new ScreenBuffer(this.terminal.columns, this.terminal.rows, this.table);
    const frame = new Frame(buffer);
    draw(frame);
    frame.compose();
    let body = "";
    const shift = frame.scroll;
    const previous = this.previous;
    if (
      shift &&
      previous &&
      previous.width === buffer.width &&
      previous.height === buffer.height &&
      shift.delta !== 0 &&
      shift.top >= 0 &&
      shift.bottom < buffer.height &&
      Math.abs(shift.delta) <= shift.bottom - shift.top
    ) {
      // Scroll the region on the terminal (blank rows come in with the default pen),
      // then reset the margins; the diff repaints only rows that differ after it.
      const n = Math.abs(shift.delta);
      body += `\u001b[0m\u001b[${shift.top + 1};${shift.bottom + 1}r\u001b[${n}${shift.delta > 0 ? "S" : "T"}\u001b[r`;
      previous.shiftRows(shift.top, shift.bottom, shift.delta);
    }
    body += diffScreens(this.previous, buffer);
    this.previous = buffer;
    this.last = frame;
    // The hidden cursor waits at the caret, where input methods open their window.
    if (frame.cursor) body += `\u001b[${frame.cursor.y + 1};${frame.cursor.x + 1}H`;
    if (body) {
      this.bytesWritten += body.length;
      this.terminal.frame(body);
    }
    return frame;
  }

  hitTest(x: number, y: number): string | undefined {
    return this.last?.hitTest(x, y);
  }

  // The OSC 8 target of the cell at (x, y) in the last frame.
  linkAt(x: number, y: number): string | undefined {
    const b = this.last?.buffer;
    if (!b || x < 0 || y < 0 || x >= b.width || y >= b.height) return undefined;
    return b.table.get(b.styles[y * b.width + x] ?? 0).link;
  }

  private cancel(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.pending = undefined;
  }
}

// OSC 52: asks the terminal to put text on the clipboard. Whether it did cannot be known.
export function clipboardSequence(text: string): string {
  return `\u001b]52;c;${Buffer.from(text, "utf8").toString("base64")}\u0007`;
}
