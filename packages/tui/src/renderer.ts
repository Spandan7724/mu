import { BLOCK_CURSOR_ON } from "./components.ts";
import { CURSOR, type Terminal } from "./terminal.ts";
import { stringWidth } from "./width.ts";

const CLEAR_SCREEN_AND_SCROLLBACK = "\u001b[2J\u001b[H\u001b[3J";

export interface RenderFrame {
  readonly transcript: readonly string[];
  readonly managed: readonly string[];
  // Conservative flattened row at which changes may begin. The renderer
  // ignores this hint when the transcript segment identity changed.
  readonly dirtyFrom: number;
  // Exactly one screen, drawn on the alternate screen. The main screen's frame
  // and scrollback stay as they were and resume diffing once this ends.
  readonly alternate?: boolean;
}

// Retains the complete physical screen as immutable segments. Ordinary tail changes
// are differential; a change above the visible viewport rebuilds the screen
// and terminal scrollback from the retained transcript.
export class FullScreenRenderer {
  private previous: RenderFrame | undefined;
  private viewportTop = 0;
  private frameTimer: ReturnType<typeof setTimeout> | undefined;
  private pending: (() => RenderFrame) | undefined;
  private lastWidth: number;
  private lastHeight: number;
  private alternateRows: readonly string[] | undefined;
  private alternateSize = "";

  constructor(
    private terminal: Terminal,
    private throttleMs = 24,
  ) {
    this.lastWidth = terminal.columns;
    this.lastHeight = terminal.rows;
  }

  render(frame: RenderFrame): void {
    this.requestRender(() => frame);
  }

  // Defers both component layout and terminal painting until the next frame.
  // Streaming providers can emit many deltas inside one frame interval; doing
  // the expensive layout before coalescing would still parse and wrap every
  // intermediate state even though none of them can reach the terminal.
  requestRender(produceFrame: () => RenderFrame): void {
    this.pending = produceFrame;
    if (this.frameTimer) return;
    this.frameTimer = setTimeout(() => {
      this.frameTimer = undefined;
      const produceNext = this.pending;
      this.pending = undefined;
      if (produceNext) this.paint(produceNext());
    }, this.throttleMs);
  }

  renderNow(frame: RenderFrame): void {
    this.cancelPending();
    this.paint(frame);
  }

  private paint(frame: RenderFrame): void {
    if (frame.alternate) {
      this.paintAlternate(frame);
      return;
    }
    if (this.terminal.isAlternateScreen) this.leaveAlternate();
    const widthChanged = this.terminal.columns !== this.lastWidth;
    const heightChanged = this.terminal.rows !== this.lastHeight;
    this.lastWidth = this.terminal.columns;
    this.lastHeight = this.terminal.rows;
    const previous = this.previous;
    const rowCount = frameRowCount(frame);

    if (!previous || widthChanged || heightChanged) {
      this.fullRender(frame);
      return;
    }

    const dirtyFrom =
      frame.transcript === previous.transcript
        ? Math.max(frame.transcript.length, frame.dirtyFrom)
        : 0;
    let firstChanged = firstChangedRow(previous, frame, dirtyFrom);
    if (firstChanged < 0) return;
    const previousCount = frameRowCount(previous);
    // Only removed rows changed: repaint the new last row so the clear below
    // starts right after it.
    if (firstChanged >= rowCount) firstChanged = rowCount - 1;

    // Cursor movement cannot reach rows that scrolled into scrollback, and
    // clearing more rows than the screen holds would leave stale ones above it.
    if (
      rowCount === 0 ||
      firstChanged < this.viewportTop ||
      previousCount - rowCount > this.terminal.rows
    ) {
      this.fullRender(frame);
      return;
    }

    // Differential paints start from the frame's last row.
    let body = CURSOR.down(this.terminal.parkedRows);
    if (previousCount === rowCount) {
      // Same height: nothing moved, so only the rows that differ are rewritten.
      body += `\r${CURSOR.up(rowCount - 1 - firstChanged)}`;
      let at = firstChanged;
      for (let index = firstChanged; index < rowCount; index++) {
        const row = frameRow(frame, index);
        if (index !== firstChanged && row === frameRow(previous, index)) continue;
        body += `${CURSOR.down(index - at)}\r${CURSOR.clearLine}${row ?? ""}`;
        at = index;
      }
      body += CURSOR.down(rowCount - 1 - at);
    } else if (firstChanged === previousCount) {
      body += `\r\n${drawFrom(frame, firstChanged)}`;
    } else {
      const moveUp = previousCount - 1 - firstChanged;
      body += `\r${CURSOR.up(moveUp)}${CURSOR.clearBelow}${drawFrom(frame, firstChanged)}`;
    }
    this.previous = frame;
    // A shrink leaves blank screen rows below the frame rather than scrolling
    // history back down, so the top only moves once the frame outgrows them.
    this.viewportTop = Math.max(this.viewportTop, rowCount - this.terminal.rows);
    this.terminal.frame(body + this.park(frame));
  }

  // Input methods open their candidate window at the real cursor, so the hidden
  // cursor waits at the caret the software cursor draws. Returns the move there.
  private park(frame: RenderFrame): string {
    const index = frame.managed.findIndex((row) => row.includes(BLOCK_CURSOR_ON));
    const up = index < 0 ? 0 : frame.managed.length - 1 - index;
    if (index < 0 || up >= this.terminal.rows) {
      this.terminal.parkedRows = 0;
      return "";
    }
    const row = frame.managed[index] as string;
    const column = stringWidth(row.slice(0, row.indexOf(BLOCK_CURSOR_ON)));
    this.terminal.parkedRows = up;
    this.terminal.parkedReturnColumn = stringWidth(frame.managed.at(-1) as string);
    return `\r${CURSOR.up(up)}${CURSOR.toColumn(column + 1)}`;
  }

  // Repaints only changed rows, each at an absolute position: this screen has no
  // scrollback, so nothing above it can go stale.
  private paintAlternate(frame: RenderFrame): void {
    const height = this.terminal.rows;
    const rows = [...frame.transcript, ...frame.managed].slice(0, height);
    const size = `${this.terminal.columns}x${height}`;
    const previous = this.alternateRows;
    this.terminal.setAlternateScreen(true);
    this.alternateRows = rows;
    const caret = rows.findLastIndex((row) => row.includes(BLOCK_CURSOR_ON));
    const park =
      caret < 0
        ? ""
        : `\u001b[${caret + 1};${stringWidth((rows[caret] as string).slice(0, (rows[caret] as string).indexOf(BLOCK_CURSOR_ON))) + 1}H`;
    if (!previous || size !== this.alternateSize) {
      this.alternateSize = size;
      this.terminal.frame(`\u001b[H\u001b[2J${rows.join("\r\n")}${park}`);
      return;
    }
    let body = "";
    for (let index = 0; index < Math.max(rows.length, previous.length); index++) {
      const row = rows[index];
      if (row === previous[index]) continue;
      body += `\u001b[${index + 1};1H${CURSOR.clearLine}${row ?? ""}`;
    }
    if (body) this.terminal.frame(body + park);
  }

  private leaveAlternate(): void {
    this.alternateRows = undefined;
    this.terminal.setAlternateScreen(false);
  }

  private fullRender(frame: RenderFrame): void {
    this.previous = frame;
    this.viewportTop = Math.max(0, frameRowCount(frame) - this.terminal.rows);
    this.terminal.frame(CLEAR_SCREEN_AND_SCROLLBACK + drawFrom(frame, 0) + this.park(frame));
  }

  private cancelPending(): void {
    if (this.frameTimer) {
      clearTimeout(this.frameTimer);
      this.frameTimer = undefined;
    }
    this.pending = undefined;
  }

  clear(): void {
    this.cancelPending();
    if (this.terminal.isAlternateScreen) this.leaveAlternate();
    this.previous = undefined;
    this.viewportTop = 0;
    this.terminal.parkedRows = 0;
    this.terminal.frame(CLEAR_SCREEN_AND_SCROLLBACK);
  }

  get lineCount(): number {
    return this.previous ? frameRowCount(this.previous) : 0;
  }

  stop(): void {
    this.cancelPending();
  }
}

function frameRowCount(frame: RenderFrame): number {
  return frame.transcript.length + frame.managed.length;
}

function frameRow(frame: RenderFrame, index: number): string | undefined {
  return index < frame.transcript.length
    ? frame.transcript[index]
    : frame.managed[index - frame.transcript.length];
}

function drawFrom(frame: RenderFrame, start: number): string {
  if (start < frame.transcript.length) {
    return [...frame.transcript.slice(start), ...frame.managed].join("\r\n");
  }
  return frame.managed.slice(start - frame.transcript.length).join("\r\n");
}

function firstChangedRow(previous: RenderFrame, next: RenderFrame, start: number): number {
  const length = Math.max(frameRowCount(previous), frameRowCount(next));
  for (let index = start; index < length; index++) {
    if (frameRow(previous, index) !== frameRow(next, index)) return index;
  }
  return -1;
}
