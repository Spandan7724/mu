import type { SelectItem } from "@mu/tui-app";
import {
  defaultModelId,
  defaultThinkingLevel,
  type ExtensionHost,
  listModels,
  type ModelInfo,
  supportedThinkingLevels,
} from "@mu-agent/agent";
import { MODEL_DEFAULT_THINKING, providerConfig } from "@mu-agent/agent/internal";
import { accountLoginProviders } from "./login.ts";

export type ModelCredentialSource = "apiKey" | "oauth" | "extension" | "local";

export interface ModelPickerItem {
  label: string;
  description?: string;
  // Only for a model with more than one reasoning level.
  thinkingLevels?: string[];
  defaultThinking?: string;
}

export function availableModels(
  extensions: ExtensionHost,
  authenticatedProviders?: ReadonlySet<string>,
): ModelInfo[] {
  const models = new Map<string, ModelInfo>(
    listModels()
      .filter(
        (model) =>
          !authenticatedProviders ||
          authenticatedProviders.has(model.provider) ||
          providerConfig(model.provider)?.auth === "none",
      )
      .map((model) => [`${model.provider}/${model.id}`, model] as const),
  );
  for (const [ref, model] of extensions.models) models.set(ref, model);
  return [...models.values()];
}

// Providers alphabetically, each provider's default model first, the rest by name.
export function sortPickerModels(models: readonly ModelInfo[]): ModelInfo[] {
  const rank = (model: ModelInfo) => (defaultModelId(model.provider) === model.id ? 0 : 1);
  return [...models].sort(
    (a, b) =>
      a.provider.localeCompare(b.provider) ||
      rank(a) - rank(b) ||
      (a.name ?? a.id).localeCompare(b.name ?? b.id) ||
      a.id.localeCompare(b.id),
  );
}

export function currentFirst<T extends { label: string }>(
  items: readonly T[],
  current: string,
): T[] {
  const index = items.findIndex((item) => item.label === current);
  if (index <= 0) return [...items];
  return [items[index] as T, ...items.slice(0, index), ...items.slice(index + 1)];
}

export function modelPickerDescription(model: ModelInfo, source: ModelCredentialSource): string {
  const authentication =
    source === "oauth"
      ? (accountLoginProviders.find((provider) => provider.id === model.provider)?.description ??
        "account")
      : source === "apiKey"
        ? "API key"
        : source === "local"
          ? "local server"
          : "extension";
  return model.name ? `${model.name} · ${authentication}` : authentication;
}

export function modelPickerItem(model: ModelInfo, description: string): ModelPickerItem {
  const levels = supportedThinkingLevels(model);
  return {
    label: `${model.provider}/${model.id}`,
    description,
    ...(levels.length > 1
      ? { thinkingLevels: levels, defaultThinking: defaultThinkingLevel(model) }
      : {}),
  };
}

export function modelPickerItems(
  extensions: ExtensionHost,
  credentials: Readonly<Record<string, { type: "apiKey" | "oauth" }>>,
): ModelPickerItem[] {
  return sortPickerModels(availableModels(extensions, new Set(Object.keys(credentials)))).map(
    (model) => {
      const label = `${model.provider}/${model.id}`;
      const credential = credentials[model.provider];
      const source: ModelCredentialSource = extensions.models.has(label)
        ? "extension"
        : (credential?.type ??
          (providerConfig(model.provider)?.auth === "none" ? "local" : "apiKey"));
      return modelPickerItem(model, modelPickerDescription(model, source));
    },
  );
}

// The level a model would switch to: its saved one if still offered, else its default.
export function pickerLevel(item: ModelPickerItem, saved: string | undefined): string | undefined {
  if (!item.thinkingLevels) return undefined;
  return saved && item.thinkingLevels.includes(saved) ? saved : item.defaultThinking;
}

// A row of the /model list: the level the model would run at, dim after its ref.
export function modelListRow(
  item: ModelPickerItem,
  level: string | undefined,
  current: boolean,
): SelectItem {
  return {
    label: item.label,
    value: item.label,
    ...(level && item.thinkingLevels ? { tag: { text: level, style: { dim: true } } } : {}),
    ...(item.description || current
      ? {
          description: [item.description, current ? "current" : ""].filter(Boolean).join(" · "),
        }
      : {}),
  };
}

// The /model reasoning list. `active` is the level the model runs at now (current) or
// would switch to (saved, or its default when nothing is saved).
export function thinkingLevelRows(
  levels: readonly string[],
  active: string,
  activeMark: "current" | "saved" | undefined,
  defaultLevel: string | undefined,
): SelectItem[] {
  return levels.map((level) => {
    const marks = [
      level === active ? activeMark : undefined,
      level === defaultLevel && level !== MODEL_DEFAULT_THINKING ? "default" : undefined,
    ].filter(Boolean);
    return {
      label: level,
      value: level,
      ...(marks.length > 0 ? { description: marks.join(" · ") } : {}),
    };
  });
}
