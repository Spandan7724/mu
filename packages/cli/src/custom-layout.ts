import { z } from "zod";
import { CustomState } from "./custom-state.ts";
import { type Customizations, identifier } from "./customizations.ts";
export const slot = z.enum([
  "header",
  "editor.above",
  "editor.below",
  "footer.left",
  "footer.right",
  "sidebar.left",
  "sidebar.right",
  "overlay",
]);
export const qualified = z
  .string()
  .max(161)
  .regex(/^[a-z][a-z0-9.-]*\/[a-z][a-z0-9-]*$/);
const placement = z
  .object({
    slot: z.union([slot, z.literal("composer.above")]).optional(),
    order: z.number().int().min(-999).max(999).optional(),
    hidden: z.boolean().optional(),
    collapsed: z.boolean().optional(),
    replace: z.boolean().optional(),
  })
  .strict();
const layout = z
  .object({
    version: z.literal(1),
    items: z.record(qualified, placement),
    theme: identifier.optional(),
  })
  .strict();
const preferences = z.object({ current: layout, previous: layout.optional() }).strict();
const theme = z
  .object({
    version: z.literal(1),
    tokens: z.record(z.string().regex(/^[a-z][a-zA-Z]*$/), z.string().regex(/^#[0-9a-fA-F]{6}$/)),
  })
  .strict();
export type Layout = z.infer<typeof layout>;
export class Layouts {
  readonly store: CustomState;
  readonly themes = new Map<string, Record<string, string>>();
  private base: Layout = { version: 1, items: {} };
  private local: z.infer<typeof preferences> = { current: { version: 1, items: {} } };
  private revision = 0;
  constructor(private catalog: Customizations) {
    this.store = new CustomState(catalog.home, catalog.cwd, catalog.profile);
  }
  async load() {
    for (const entry of this.catalog.sources) {
      if (entry.status !== "approved" || !["themes", "layouts"].includes(entry.kind)) continue;
      try {
        const value = JSON.parse(entry.source);
        if (entry.kind === "themes") this.themes.set(entry.id, theme.parse(value).tokens);
        else {
          const data = layout.parse(value);
          if (Object.values(data.items).some((v) => v.slot === "composer.above"))
            this.catalog.warnings.push(
              `${entry.id}: composer.above is deprecated; use editor.above`,
            );
          this.base = merge(this.base, data);
        }
        entry.status = "active";
      } catch (error) {
        entry.status = "failed";
        entry.reason = String(error);
      }
    }
    try {
      const data = await this.store.read("mu.layout", "project");
      if (data.revision) {
        if (data.schema !== 1) throw Error("Unsupported preference schema");
        this.local = preferences.parse(data.value);
        this.revision = data.revision;
      }
    } catch {
      this.catalog.warnings.push(
        "Invalid layout preferences; /extensions restore mu.layout project",
      );
    }
    return this;
  }
  private cached: Layout | undefined;
  get effective() {
    this.cached ??= merge(this.base, this.local.current);
    return this.cached;
  }
  async change(next: Layout | "undo" | "reset") {
    const current =
      next === "undo"
        ? this.local.previous
        : next === "reset"
          ? { version: 1, items: {} }
          : merge(this.local.current, layout.parse(next));
    if (!current) throw Error("Nothing to undo");
    const value = preferences.parse({ current, previous: this.local.current });
    const saved = await this.store.save("mu.layout", "project", "", this.revision, value);
    this.revision = saved.revision;
    this.local = value;
    this.cached = undefined;
  }
}
function merge(base: Layout, patch: Layout): Layout {
  const items = { ...base.items };
  for (const [key, value] of Object.entries(patch.items))
    items[key] = {
      ...items[key],
      ...value,
      ...(value.slot === "composer.above" ? { slot: "editor.above" as const } : {}),
    };
  return { ...base, ...patch, items };
}
