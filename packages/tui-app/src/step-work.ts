// What tool calls came to, in words: "edited 2 files +27 −12, explored 1 file, ran 4 commands".
// Renderers say what each call adds; nothing here knows a tool.

import { type ColorDepth, styleText } from "./style.ts";

export interface StepWork {
  // The verb. Work with the same one shares it: "explored 3 files, 2 searches".
  did: string;
  what: string;
  plural?: string;
  // The verb when nothing else shares it: "made 2 searches".
  alone?: string;
  // What was worked on, by name; a name counts once however often it comes up.
  names?: readonly string[];
  lines?: { added: number; removed: number; approximate?: boolean | undefined };
}

// Summaries read in this order whatever order the calls ran in.
const VERBS = ["edited", "explored", "ran"];
const UNITS = ["file", "folder", "search", "web search", "command"];
const rank = (order: readonly string[], word: string) =>
  order.includes(word) ? order.indexOf(word) : order.length;

// `≈` marks counts that cover one changed region rather than a minimal line diff.
export function diffLineCounts(
  diff: { added: number; removed: number; approximate?: boolean | undefined },
  depth: ColorDepth,
): string {
  const added = styleText(`+${diff.added}`, { green: true }, depth);
  const removed = styleText(`−${diff.removed}`, { red: true }, depth);
  return `${diff.approximate ? styleText("≈ ", { dim: true }, depth) : ""}${added} ${removed}`;
}

interface Tally {
  work: StepWork;
  names: Set<string>;
  unnamed: number;
  lines?: { added: number; removed: number; approximate: boolean };
}

export function describeWork(all: readonly StepWork[], depth: ColorDepth): string {
  const verbs = new Map<string, Map<string, Tally>>();
  for (const work of all) {
    const units = verbs.get(work.did) ?? new Map<string, Tally>();
    verbs.set(work.did, units);
    const tally = units.get(work.what) ?? { work, names: new Set(), unnamed: 0 };
    units.set(work.what, tally);
    for (const name of work.names ?? [""]) {
      if (name) tally.names.add(name);
      else tally.unnamed++;
    }
    if (work.lines) {
      tally.lines = {
        added: (tally.lines?.added ?? 0) + work.lines.added,
        removed: (tally.lines?.removed ?? 0) + work.lines.removed,
        approximate: tally.lines?.approximate === true || work.lines.approximate === true,
      };
    }
  }
  return [...verbs]
    .sort(([a], [b]) => rank(VERBS, a) - rank(VERBS, b))
    .map(([did, units]) => {
      const tallies = [...units.values()].sort(
        (a, b) => rank(UNITS, a.work.what) - rank(UNITS, b.work.what),
      );
      const alone = tallies.every(({ work }) => work.alone) ? tallies[0]?.work.alone : undefined;
      const counts = tallies.map(({ work, names, unnamed, lines }) => {
        const count = names.size + unnamed;
        const unit = count === 1 ? work.what : (work.plural ?? `${work.what}s`);
        return `${count} ${unit}${lines ? ` ${diffLineCounts(lines, depth)}` : ""}`;
      });
      return `${alone ?? did} ${counts.join(", ")}`;
    })
    .join(", ");
}
