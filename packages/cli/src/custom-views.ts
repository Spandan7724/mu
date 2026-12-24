import { type WidgetRows, type WidgetSurface, widgetRows } from "@mu/tui-app";
import type {
  Extension,
  ViewNode,
  WidgetDefinition,
  WidgetInstance,
  WidgetSlot,
} from "@mu-agent/agent";
import { Layouts, qualified, slot } from "./custom-layout.ts";
import type { Customizations, Source } from "./customizations.ts";

export class Views implements WidgetSurface {
  readonly layouts: Layouts;
  private definitions = new Map<string, WidgetDefinition>();
  private messages = new Map<string, (text: string, columns: number) => ViewNode>();
  message(id: string, text: string, columns: number) {
    const render = this.messages.get(id);
    if (!render) return;
    this.painting = true;
    try {
      return widgetRows(render(text.slice(0, 8192), columns), columns, 8);
    } catch {
      this.messages.delete(id);
      this.catalog.warnings.push(`${id}: message renderer failed`);
      return widgetRows(text, columns, 1);
    } finally {
      this.painting = false;
    }
  }
  private mounted = new Map<string, WidgetInstance>();
  private failed = new Set<string>();
  private visible = new Map<WidgetSlot, string>();
  private focused = "";
  private focusable: string[] = [];
  private painting = false;
  private pending = new Set<Promise<void>>();
  private saveFailure: Error | undefined;
  session = "";
  findings: readonly string[] = [];
  result(details: unknown, reset = false) {
    if (reset) this.findings = [];
    if (!details || typeof details !== "object") return;
    const d = details as { type?: string; result?: unknown; definition?: { findings?: unknown } };
    const role = d.type === "subagent-background-result" ? (d.result as typeof d) : d;
    if (role?.type !== "subagent") return;
    const lines = role.definition?.findings;
    if (Array.isArray(lines))
      this.findings = lines
        .slice(0, 32)
        .filter((line): line is string => typeof line === "string")
        .map((line) => line.slice(0, 256).replace(/[\p{Cc}\p{Cf}]/gu, " "));
  }
  paint = () => {};
  constructor(readonly catalog: Customizations) {
    this.layouts = new Layouts(catalog);
  }
  switchSession(id: string) {
    if (this.session === id) return;
    for (const key of this.mounted.keys()) this.unmount(key);
    this.session = id;
    this.focused = "";
    this.findings = [];
    this.failed.clear();
  }
  private unmount(key: string) {
    const view = this.mounted.get(key);
    this.mounted.delete(key);
    try {
      view?.dispose?.();
    } catch {
      this.catalog.warnings.push(`${key}: disposal failed`);
    }
  }
  async flush() {
    while (this.pending.size) await Promise.allSettled(this.pending);
    const failure = this.saveFailure;
    this.saveFailure = undefined;
    if (failure) throw failure;
  }
  wrap = (entry: Source, extension: Extension): Extension => ({
    name: entry.id,
    activate: async (api) => {
      let alive = true;
      let registering = true;
      const owned = new Set<string>();
      const remove = (key: string) => {
        this.unmount(key);
        this.definitions.delete(key);
        owned.delete(key);
      };
      api.onDispose(() => {
        alive = false;
        for (const key of owned) remove(key);
      });
      const check = () => {
        if (!alive || this.painting)
          throw Error("State unavailable during paint or after disposal");
      };
      try {
        await extension.activate({
          ...api,
          state: {
            read: (scope) => {
              check();
              return this.layouts.store.read(entry.id, scope, this.session);
            },
            save: (scope, revision, value, schema) => {
              check();
              const task = this.layouts.store
                .save(entry.id, scope, this.session, revision, value, schema)
                .then(() => {});
              this.pending.add(task);
              void task.then(
                () => this.pending.delete(task),
                (error) => {
                  this.pending.delete(task);
                  this.saveFailure ??= new Error(`${entry.id}: state save failed`, {
                    cause: error,
                  });
                },
              );
              return task;
            },
          },
          ui: {
            available: this.catalog.interactive,
            invalidate: () => {
              if (alive && !this.painting) this.paint();
            },
            registerMessage: (id, render) => {
              if (!registering || !alive) throw Error("Register messages during activation");
              if (!this.catalog.interactive) return () => {};
              const key = qualified.parse(`${entry.id}/${id}`);
              if (this.messages.has(key) || typeof render !== "function")
                throw Error("Invalid message registration");
              this.messages.set(key, render);
              const dispose = () => {
                if (this.messages.get(key) === render) this.messages.delete(key);
              };
              api.onDispose(dispose);
              return dispose;
            },
            registerWidget: (definition) => {
              if (!registering || !alive) throw Error("Register widgets during activation");
              if (!this.catalog.interactive) return () => {};
              const key = qualified.parse(`${entry.id}/${definition.id}`);
              slot.parse(definition.slot);
              if (this.definitions.has(key) || typeof definition.create !== "function")
                throw Error(`Invalid or duplicate widget ${key}`);
              this.definitions.set(key, { ...definition });
              owned.add(key);
              return () => remove(key);
            },
          },
        });
      } finally {
        registering = false;
      }
    },
    deactivate: () => extension.deactivate?.(),
  });
  private fail(key: string) {
    this.failed.add(key);
    this.unmount(key);
    this.catalog.warnings.push(`${key}: widget failed; /layout hide ${key}`);
  }
  input(key: string, region?: WidgetSlot, index?: number) {
    if (region) this.focused = this.visible.get(region) ?? "";
    if (!this.focused) return false;
    if ((key === "tab" || key === "backtab") && this.focusable.length) {
      const n = this.focusable.length;
      this.focused =
        this.focusable[(this.focusable.indexOf(this.focused) + (key === "tab" ? 1 : -1) + n) % n] ??
        "";
      return true;
    }
    if (key === "escape") {
      this.focused = "";
      return true;
    }
    try {
      this.mounted.get(this.focused)?.input?.(key, index);
    } catch {
      this.fail(this.focused);
      this.focused = "";
    }
    return true;
  }
  render(data: Parameters<WidgetSurface["render"]>[0]) {
    const out: WidgetRows = {};
    this.visible.clear();
    this.focusable = [];
    if (data.rows < 10 || data.columns < 16) {
      this.focused = "";
      return out;
    }
    const layout = this.layouts.effective;
    const context = layout.items["mu.status/context"];
    if (context && !context.hidden) {
      this.definitions.set("mu.status/context", {
        id: "context",
        slot: "footer.right",
        create: () => ({
          render: (s) => ({
            type: "meter",
            label: "ctx",
            value: s.tokens,
            limit: s.tokens ? s.limit : 0,
          }),
        }),
      });
    } else this.definitions.delete("mu.status/context");
    if (context?.hidden) out.hideContext = true;
    if (!this.definitions.size) return out;
    const accent = layout.theme ? this.layouts.themes.get(layout.theme)?.accent : undefined;
    if (accent) out.accent = accent;
    const colors = Object.freeze({
      accent: "#69bfff",
      muted: "#888888",
      ...(layout.theme ? this.layouts.themes.get(layout.theme) : {}),
    });
    let budget = Math.min(6, data.rows - 9);
    const replaced = new Set<WidgetSlot>();
    const entries = [...this.definitions].sort(
      ([a], [b]) =>
        (layout.items[a]?.order ?? 0) - (layout.items[b]?.order ?? 0) || a.localeCompare(b),
    );
    for (const [key, def] of entries) {
      const prefs = layout.items[key];
      if (prefs?.hidden || this.failed.has(key)) continue;
      const place = slot.parse(prefs?.slot ?? def.slot);
      const focused = this.focused === key;
      if (place === "overlay" && !focused) continue;
      const wide =
        data.fullscreen &&
        data.columns >= 97 &&
        place.startsWith("sidebar") &&
        !(place === "sidebar.left" ? out["sidebar.right"] : out["sidebar.left"]);
      const footer = place.startsWith("footer");
      const target =
        (place.startsWith("sidebar") && !wide) || place === "overlay" ? "editor.above" : place;
      if (replaced.has(target)) continue;
      const columns = wide ? 32 : footer ? Math.floor(data.columns / 3) : data.columns - 2;
      const rows = wide
        ? Math.max(1, data.rows - 10)
        : footer
          ? 1
          : Math.min(budget, focused ? 6 : place.startsWith("sidebar") ? 1 : 3);
      if (rows < 1) continue;
      try {
        let view = this.mounted.get(key);
        if (!view) {
          view = def.create();
          this.mounted.set(key, view);
        }
        this.painting = true;
        const collapsed = prefs?.collapsed ?? false;
        const start = performance.now();
        const node = view.render(
          Object.freeze({
            ...data,
            slot: place,
            columns,
            rows,
            sessionId: this.session,
            colors,
            collapsed,
            focused,
            findings: Object.freeze([...this.findings]),
          }),
        );
        const lines = widgetRows(node, columns, rows, collapsed || footer);
        if (performance.now() - start > 50) throw Error("Slow widget");
        if (!lines.length) continue;
        if (prefs?.replace) {
          out[target] = [];
          replaced.add(target);
        }
        if (key === "mu.status/context" || (prefs?.replace && place === "footer.right"))
          out.hideContext = true;
        if (view.input) {
          this.focusable.push(key);
          if (wide || footer) this.visible.set(target, key);
        }
        out[target] ??= [];
        out[target].push(...lines);
        if (!wide && !footer) budget -= lines.length;
      } catch {
        this.fail(key);
      } finally {
        this.painting = false;
      }
    }
    if (this.focused && !this.focusable.includes(this.focused)) this.focused = "";
    return out;
  }
  hasWidget(id: string) {
    return id === "mu.status/context" || this.definitions.has(id);
  }
  async command(args: string) {
    const [action, key, value] = args.trim().split(/\s+/);
    if (!action || action === "list")
      return [...new Set(["mu.status/context", ...this.definitions.keys()])]
        .map(
          (id) =>
            `${id} · ${JSON.stringify({ slot: this.definitions.get(id)?.slot ?? "footer.right", ...this.layouts.effective.items[id] })}`,
        )
        .join("\n");
    if (action === "open") {
      if (!key || !this.definitions.has(key) || this.layouts.effective.items[key]?.hidden)
        throw Error("Unknown or hidden widget");
      this.focused = key;
      return "Esc returns to the composer.";
    }
    if (action === "reset" || action === "undo") await this.layouts.change(action);
    else if (action === "theme" && key && this.layouts.themes.has(key))
      await this.layouts.change({ version: 1, theme: key, items: {} });
    else {
      const patch =
        action === "move"
          ? { slot: slot.parse(value), hidden: false }
          : action === "order"
            ? { order: Number(value) }
            : action === "hide" || action === "show"
              ? { hidden: action === "hide" }
              : action === "collapse" || action === "expand"
                ? { collapsed: action === "collapse" }
                : action === "replace" || action === "append"
                  ? { replace: action === "replace" }
                  : undefined;
      if (!patch)
        throw Error(
          "Use /layout move|order|hide|show|collapse|expand|replace|append|open <id> [value], theme <id>, reset or undo",
        );
      await this.layouts.change({ version: 1, items: { [qualified.parse(key)]: patch } });
    }
    this.focused = "";
    this.paint();
    return "Layout saved.";
  }
}
