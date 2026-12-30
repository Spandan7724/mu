import type { ModelInfo, ThinkingLevel } from "./types.ts";

// A level whose request carries no effort, so the model reasons at its own default. For
// providers that report a model's levels but not which one it uses by default.
export const MODEL_DEFAULT_THINKING: ThinkingLevel = "default";

// Tokens for hosts that take a budget rather than an effort.
export const THINKING_BUDGETS: Readonly<Record<string, number>> = {
  low: 4096,
  medium: 8192,
  high: 16384,
};

export interface ReasoningControls {
  efforts: string[];
  toggle: boolean;
  budget: boolean;
  defaultEffort?: string;
}

// Levels for a model whose own default is known or offered as "default". Only some requests
// can also switch thinking off or give it a token budget.
export function reasoningLevels(
  { efforts, toggle, budget, defaultEffort }: ReasoningControls,
  switchable: boolean,
): Pick<ModelInfo, "thinkingLevels" | "defaultThinkingLevel" | "thinkingMode"> {
  const budgeted = switchable && budget && efforts.length === 0;
  const levels: ThinkingLevel[] = [
    ...(switchable && toggle && !efforts.includes("none") ? ["off"] : []),
    ...(budgeted ? Object.keys(THINKING_BUDGETS) : efforts),
  ];
  if (defaultEffort && levels.includes(defaultEffort)) {
    return { thinkingLevels: levels, defaultThinkingLevel: defaultEffort };
  }
  return {
    thinkingLevels:
      levels.length === 1 && levels[0] !== "off" ? levels : [MODEL_DEFAULT_THINKING, ...levels],
    ...(budgeted ? { thinkingMode: "budget" } : {}),
  };
}

const LEGACY_THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "low", "medium", "high"];

export function supportedThinkingLevels(model: ModelInfo): ThinkingLevel[] {
  if (!model.thinking) return ["off"];
  if (model.thinkingLevels && model.thinkingLevels.length > 0) {
    return [...new Set(model.thinkingLevels)];
  }
  return [...LEGACY_THINKING_LEVELS];
}

export function defaultThinkingLevel(model: ModelInfo): ThinkingLevel {
  const levels = supportedThinkingLevels(model);
  if (model.defaultThinkingLevel && levels.includes(model.defaultThinkingLevel)) {
    return model.defaultThinkingLevel;
  }
  return levels[0] ?? "off";
}

const EFFORT_RANK: Readonly<Record<string, number>> = {
  off: 0,
  none: 0,
  instant: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
  ultra: 7,
};

export const THINKING_EFFORTS: readonly ThinkingLevel[] = Object.keys(EFFORT_RANK);

// Ordinal effort of a level; undefined for a provider-specific level outside this scale.
export function thinkingEffort(level: ThinkingLevel): number | undefined {
  return EFFORT_RANK[level];
}

// An unsupported selection falls back to the model's default, except that a
// request for reasoning never lands on "off": it takes the closest effort.
export function thinkingLevelForModel(
  model: ModelInfo,
  requested: ThinkingLevel | undefined,
): ThinkingLevel {
  const levels = supportedThinkingLevels(model);
  if (requested && levels.includes(requested)) return requested;
  const fallback = defaultThinkingLevel(model);
  const wanted = requested === undefined ? undefined : EFFORT_RANK[requested];
  if (!wanted || EFFORT_RANK[fallback] !== 0) return fallback;
  let best: ThinkingLevel | undefined;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const level of levels) {
    const rank = EFFORT_RANK[level];
    if (!rank) continue;
    const distance = Math.abs(rank - wanted);
    if (distance < bestDistance || (distance === bestDistance && rank > wanted)) {
      best = level;
      bestDistance = distance;
    }
  }
  return best ?? fallback;
}
