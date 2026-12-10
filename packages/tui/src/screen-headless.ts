import { applySgr } from "./screen-ansi.ts";
import { type CellStyle, ScreenBuffer, StyleTable } from "./screen-buffer.ts";
import { graphemes, graphemeWidth } from "./width.ts";

// A minimal terminal for tests: applies what the screen writer emits (cursor position,
// SGR, OSC 8, erase display, synchronized output, mode switches) to a grid, so tests can
// assert the screen a byte stream produces.
export class HeadlessTerminal {
  readonly table = new StyleTable();
  readonly screen: ScreenBuffer;
  cursor = { x: 0, y: 0 };
  cursorVisible = true;
  readonly modes = new Set<string>();
  private pen: CellStyle = {};
  private margins = { top: 0, bottom: 0 };

  constructor(
    readonly width: number,
    readonly height: number,
  ) {
    this.screen = new ScreenBuffer(width, height, this.table);
    this.margins = { top: 0, bottom: height - 1 };
  }

  write(data: string): void {
    let i = 0;
    while (i < data.length) {
      const ch = data[i];
      if (ch === "\u001b") {
        i = this.escape(data, i);
        continue;
      }
      if (ch === "\r") {
        this.cursor.x = 0;
        i++;
        continue;
      }
      if (ch === "\n") {
        this.cursor.y = Math.min(this.height - 1, this.cursor.y + 1);
        i++;
        continue;
      }
      const next = data.indexOf("\u001b", i);
      const end = next < 0 ? data.length : next;
      for (const g of graphemes(data.slice(i, end).replace(/[\r\n]/g, ""))) this.print(g);
      i = end;
    }
  }

  private print(g: string): void {
    const w = graphemeWidth(g);
    if (w === 0) return;
    if (this.cursor.x + w > this.width) {
      this.cursor.x = 0;
      this.cursor.y = Math.min(this.height - 1, this.cursor.y + 1);
    }
    this.screen.text(this.cursor.x, this.cursor.y, g, this.table.id(this.pen));
    this.cursor.x += w;
    // Past the last column the cursor waits to wrap; it stays in range here.
    if (this.cursor.x >= this.width) this.cursor.x = this.width;
  }

  private escape(data: string, i: number): number {
    const kind = data[i + 1];
    if (kind === "[") {
      let j = i + 2;
      while (j < data.length && !/[@-~]/.test(data[j] ?? "")) j++;
      const params = data.slice(i + 2, j);
      const final = data[j];
      if (final === "m") this.pen = applySgr(this.pen, params, {});
      else if (final === "H") {
        const [row, col] = params.split(";").map((p) => Number(p) || 1);
        this.cursor = { x: (col ?? 1) - 1, y: (row ?? 1) - 1 };
      } else if (final === "J" && params === "2")
        this.screen.fill({ x: 0, y: 0, width: this.width, height: this.height });
      else if (final === "r") {
        // Scroll margins; setting them moves the cursor home.
        const [top, bottom] = params.split(";").map((p) => Number(p) || 0);
        this.margins = {
          top: top ? top - 1 : 0,
          bottom: bottom ? bottom - 1 : this.height - 1,
        };
        this.cursor = { x: 0, y: 0 };
      } else if (final === "S" || final === "T") {
        const n = Number(params) || 1;
        this.screen.shiftRows(this.margins.top, this.margins.bottom, final === "S" ? n : -n);
      } else if (final === "h" || final === "l") {
        if (params === "?25") this.cursorVisible = final === "h";
        else if (params.startsWith("?"))
          for (const mode of params.slice(1).split(";")) {
            if (final === "h") this.modes.add(mode);
            else this.modes.delete(mode);
          }
      }
      return j + 1;
    }
    if (kind === "]") {
      let j = i + 2;
      while (j < data.length) {
        if (data[j] === "\u0007") return j + 1;
        if (data[j] === "\u001b" && data[j + 1] === "\\") {
          const body = data.slice(i + 2, j);
          if (body.startsWith("8;"))
            this.pen = { ...this.pen, link: body.slice(body.indexOf(";", 2) + 1) || undefined };
          return j + 2;
        }
        j++;
      }
      return data.length;
    }
    return i + 2;
  }

  lines(): string[] {
    return this.screen.lines();
  }

  styleAt(x: number, y: number): CellStyle {
    return this.table.get(this.screen.style(x, y));
  }
}
