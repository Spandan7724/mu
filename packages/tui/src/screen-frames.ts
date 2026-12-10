import { BLOCK_CURSOR_ON } from "./components.ts";
import type { InputEvent } from "./input.ts";
import type { RenderFrame } from "./renderer.ts";
import { clipboardSequence, type Frame, ScreenRenderer } from "./screen.ts";
import { sliceColumns } from "./screen-scroll.ts";
import { stripAnsi } from "./style.ts";
import type { Terminal } from "./terminal.ts";
import { stringWidth } from "./width.ts";

const WHEEL_ROWS = 3;

// Draws the frames the inline renderer takes on the fullscreen surface: the transcript
// scrolls in a pane, the managed rows (composer, footer) stay pinned at the bottom, the
// wheel scrolls back, and a drag selects transcript text and copies it (OSC 52), since
// mouse reporting takes the terminal's own selection away. An `alternate` frame fills
// the screen and gets the input itself.
export class FrameScreenRenderer {
  private screen: ScreenRenderer;
  private frame: RenderFrame | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private pending: (() => RenderFrame) | undefined;
  private started = false;
  // Rows hidden below the pane; 0 follows the newest output.
  private below = 0;
  private paneHeight = 0;
  private selection: { anchor: Point; head: Point } | undefined;
  private notice: { text: string; until: number } | undefined;

  constructor(
    private terminal: Terminal,
    private throttleMs = 16,
  ) {
    this.screen = new ScreenRenderer(terminal, throttleMs);
  }

  render(frame: RenderFrame): void {
    this.requestRender(() => frame);
  }

  requestRender(produce: () => RenderFrame): void {
    this.pending = produce;
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const next = this.pending;
      this.pending = undefined;
      if (next) this.paint(next());
    }, this.throttleMs);
  }

  renderNow(frame: RenderFrame): void {
    this.cancel();
    this.paint(frame);
  }

  clear(): void {
    this.cancel();
    this.frame = undefined;
    this.below = 0;
    this.selection = undefined;
    this.screen.invalidate();
  }

  get lineCount(): number {
    return this.frame ? this.frame.transcript.length + this.frame.managed.length : 0;
  }

  stop(): void {
    this.cancel();
  }

  // Leaves the alternate screen; `after` (the resume hint) lands on the main screen.
  finish(after = ""): void {
    this.cancel();
    if (this.started) this.screen.stop(after);
    else if (after) this.terminal.write(after);
    this.started = false;
  }

  // True when the event was the surface's own (wheel, selection, focus).
  handleInput(event: InputEvent): boolean {
    if (event.type === "focus") return true;
    if (this.frame?.alternate) return event.type === "mouse";
    if (event.type === "scroll") {
      this.scroll(event.direction === "up" ? WHEEL_ROWS : -WHEEL_ROWS);
      return true;
    }
    if (event.type !== "mouse") return false;
    const x = event.column - 1;
    const y = event.row - 1;
    if (event.button === "left" && event.action === "press") {
      const point = this.pointAt(x, y);
      this.selection = point ? { anchor: point, head: point } : undefined;
    } else if (event.action === "drag" && this.selection) {
      // Dragging past the pane's edge scrolls it.
      if (y < 0 || y >= this.paneHeight) this.scroll(y < 0 ? 1 : -1);
      const point = this.pointAt(x, Math.max(0, Math.min(this.paneHeight - 1, y)));
      if (point) this.selection = { anchor: this.selection.anchor, head: point };
    } else if (event.action === "release" && this.selection) {
      const text = this.selectedText();
      if (text) {
        this.terminal.write(clipboardSequence(text));
        this.notice = {
          text: `copied ${text.length.toLocaleString()} characters`,
          until: Date.now() + 2_000,
        };
        setTimeout(() => this.repaint(), 2_050);
      }
      this.selection = undefined;
    }
    this.repaint();
    return true;
  }

  private scroll(rows: number): void {
    const total = this.frame?.transcript.length ?? 0;
    this.below = Math.max(0, Math.min(Math.max(0, total - this.paneHeight), this.below + rows));
    this.repaint();
  }

  private repaint(): void {
    if (this.frame) this.requestRender(() => this.frame as RenderFrame);
  }

  private paint(frame: RenderFrame): void {
    const previous = this.frame;
    // Output arriving while the user reads history must not move what they read.
    if (previous && this.below > 0 && frame.transcript.length > previous.transcript.length)
      this.below += frame.transcript.length - previous.transcript.length;
    this.frame = frame;
    if (!this.started) {
      this.started = true;
      this.screen.start();
    }
    this.screen.paint((f) => this.draw(f, frame));
  }

  private top(frame: RenderFrame): number {
    return Math.max(0, frame.transcript.length - this.paneHeight - this.below);
  }

  private draw(f: Frame, frame: RenderFrame): void {
    const width = f.buffer.width;
    const height = f.buffer.height;
    const ansi = this.screen.ansi;
    if (frame.alternate) {
      const rows = [...frame.transcript, ...frame.managed].slice(0, height);
      for (const [y, row] of rows.entries()) f.buffer.spans(0, y, ansi.get(row));
      f.cursor = caret(rows, 0);
      return;
    }
    const managed = frame.managed.slice(-Math.max(0, height - 1));
    this.paneHeight = height - managed.length;
    this.below = Math.min(this.below, Math.max(0, frame.transcript.length - this.paneHeight));
    const top = this.top(frame);
    const visible = frame.transcript.slice(top, top + this.paneHeight);
    for (const [y, row] of visible.entries()) f.buffer.spans(0, y, ansi.get(row));
    const managedTop = this.paneHeight;
    for (const [y, row] of managed.entries()) f.buffer.spans(0, managedTop + y, ansi.get(row));
    f.cursor = caret(managed, managedTop);

    if (this.selection) {
      const [from, to] = ordered(this.selection.anchor, this.selection.head);
      for (let y = 0; y < visible.length; y++) {
        const row = top + y;
        if (row < from.row || row > to.row) continue;
        const x0 = row === from.row ? from.col : 0;
        const x1 = row === to.row ? to.col + 1 : width;
        f.buffer.restyle({ x: x0, y, width: Math.max(0, x1 - x0), height: 1 }, (id) =>
          f.buffer.table.with(id, { inverse: !f.buffer.table.get(id).inverse }),
        );
      }
    }

    const badge =
      this.notice && this.notice.until > Date.now()
        ? ` ${this.notice.text} `
        : this.below > 0
          ? ` ↓ ${this.below.toLocaleString()} more row${this.below === 1 ? "" : "s"} · scroll down `
          : "";
    if (badge && this.paneHeight > 0) {
      const w = stringWidth(badge);
      const rect = {
        x: Math.max(0, width - w - 1),
        y: this.paneHeight - 1,
        width: Math.min(w, width),
        height: 1,
      };
      const style = this.screen.style({ inverse: true });
      f.float({ rect, z: 1, paint: (buffer, r) => void buffer.text(r.x, r.y, badge, style) });
    }
  }

  private pointAt(x: number, y: number): Point | undefined {
    if (!this.frame || y < 0 || y >= this.paneHeight) return undefined;
    const row = this.top(this.frame) + y;
    if (row >= this.frame.transcript.length) return undefined;
    return { row, col: Math.max(0, x) };
  }

  private selectedText(): string {
    if (!this.selection || !this.frame) return "";
    const [from, to] = ordered(this.selection.anchor, this.selection.head);
    if (from.row === to.row && from.col === to.col) return "";
    const out: string[] = [];
    for (let row = from.row; row <= to.row; row++) {
      const plain = stripAnsi(this.frame.transcript[row] ?? "");
      const start = row === from.row ? from.col : 0;
      const end = row === to.row ? to.col + 1 : Number.POSITIVE_INFINITY;
      out.push(sliceColumns(plain, start, end).trimEnd());
    }
    return out.join("\n");
  }

  private cancel(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.pending = undefined;
  }
}

interface Point {
  row: number;
  col: number;
}

function ordered(a: Point, b: Point): [Point, Point] {
  return a.row < b.row || (a.row === b.row && a.col <= b.col) ? [a, b] : [b, a];
}

// The hidden cursor waits at the software caret, where input methods open.
function caret(rows: readonly string[], offset: number): { x: number; y: number } | undefined {
  const index = rows.findLastIndex((row) => row.includes(BLOCK_CURSOR_ON));
  if (index < 0) return undefined;
  const row = rows[index] ?? "";
  return { x: stringWidth(row.slice(0, row.indexOf(BLOCK_CURSOR_ON))), y: offset + index };
}
