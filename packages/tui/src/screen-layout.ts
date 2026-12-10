import type { Rect } from "./screen-buffer.ts";

// One child of a row or column: a fixed size, or a flexible share of what is left.
export interface LayoutChild {
  size?: number;
  flex?: number;
  min?: number;
  max?: number;
  hidden?: boolean;
}

// Sizes along one axis. Fixed children first (cut down if they do not fit), then the rest
// shared by flex weight, honouring min and max.
export function distribute(total: number, children: readonly LayoutChild[]): number[] {
  const sizes = children.map(() => 0);
  let left = total;
  children.forEach((child, i) => {
    if (child.hidden || child.size === undefined) return;
    const size = Math.max(0, Math.min(left, clamp(child.size, child)));
    sizes[i] = size;
    left -= size;
  });
  let open = children
    .map((_, i) => i)
    .filter((i) => !children[i]?.hidden && children[i]?.size === undefined);
  // Clamp loop: a child that hits min or max is fixed there and the rest re-share.
  while (open.length > 0) {
    const weight = open.reduce((sum, i) => sum + (children[i]?.flex ?? 1), 0);
    let fixed = false;
    for (const i of open) {
      const child = children[i] ?? {};
      const share = (left * (child.flex ?? 1)) / weight;
      const clamped = clamp(share, child);
      if (clamped !== share) {
        sizes[i] = Math.min(left, Math.round(clamped));
        left -= sizes[i] ?? 0;
        open = open.filter((k) => k !== i);
        fixed = true;
        break;
      }
    }
    if (fixed) continue;
    // Whole cells, with the remainder going to the earliest children.
    let given = 0;
    open.forEach((i, n) => {
      const exact = (left * (children[i]?.flex ?? 1)) / weight;
      const size = n === open.length - 1 ? left - given : Math.floor(exact);
      sizes[i] = size;
      given += size;
    });
    break;
  }
  return sizes;
}

function clamp(value: number, child: LayoutChild): number {
  return Math.max(child.min ?? 0, Math.min(child.max ?? Number.POSITIVE_INFINITY, value));
}

export function splitRows(rect: Rect, children: readonly LayoutChild[]): Rect[] {
  let y = rect.y;
  return distribute(rect.height, children).map((height) => {
    const r = { x: rect.x, y, width: rect.width, height };
    y += height;
    return r;
  });
}

export function splitColumns(rect: Rect, children: readonly LayoutChild[]): Rect[] {
  let x = rect.x;
  return distribute(rect.width, children).map((width) => {
    const r = { x, y: rect.y, width, height: rect.height };
    x += width;
    return r;
  });
}

export function inset(rect: Rect, by: number | { x?: number; y?: number }): Rect {
  const dx = typeof by === "number" ? by : (by.x ?? 0);
  const dy = typeof by === "number" ? by : (by.y ?? 0);
  return {
    x: rect.x + dx,
    y: rect.y + dy,
    width: Math.max(0, rect.width - 2 * dx),
    height: Math.max(0, rect.height - 2 * dy),
  };
}
