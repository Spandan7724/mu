import type { ViewNode, WidgetSlot } from "@mu-agent/core";
import { truncateToWidth } from "@mu-agent/tui";
export type WidgetRows = Partial<Record<WidgetSlot, string[]>> & {
  hideContext?: boolean;
  accent?: string;
};
export interface WidgetSurface {
  message?(id: string, text: string, columns: number): string[] | undefined;
  result?(details: unknown, reset?: boolean): void;
  render(data: {
    columns: number;
    rows: number;
    model: string;
    tokens: number;
    limit: number;
    fullscreen: boolean;
  }): WidgetRows;
  input(key: string, slot?: WidgetSlot, index?: number): boolean;
}
export function widgetRows(node: ViewNode, width: number, height: number, compact = false) {
  let count = 0;
  const clip = (text: string) =>
    truncateToWidth(
      text.slice(0, 4096).replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, " "),
      width,
    );
  function visit(n: ViewNode, depth: number): string[] {
    if (++count > 128 || depth > 10) throw Error("Widget output too complex");
    if (typeof n === "string") return [clip(n)];
    if (n.type === "text") return [clip(n.text)];
    if (n.type === "meter") {
      const label = clip(n.label);
      if (!(n.limit > 0) || !Number.isFinite(n.value / n.limit))
        return [clip(`${label} unavailable`)];
      const ratio = Math.max(0, Math.min(1, n.value / n.limit));
      const ticks = Math.round(ratio * 12);
      const bar = compact || width < 30 ? "" : `[${"#".repeat(ticks)}${".".repeat(12 - ticks)}] `;
      return [clip(`${label} ${bar}${Math.round(ratio * 100)}%`)];
    }
    if (!Array.isArray(n.children) || n.children.length > 128) throw Error("Invalid children");
    const lines = n.children.flatMap((c) => visit(c, depth + 1));
    switch (n.type) {
      case "row":
        return [clip(lines.join(" "))];
      case "column":
        return lines;
      case "list":
        return lines.map((line) => clip(`• ${line}`));
      case "box":
        return lines.map((line) => clip(`│ ${line}`));
      default:
        throw Error("Unsupported widget node");
    }
  }
  return visit(node, 0).slice(0, height);
}
