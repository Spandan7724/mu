import { createHash } from "node:crypto";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { Extension, ExtensionHost } from "@mu-agent/agent";
import { updateFile } from "@mu-agent/agent/internal";
import { z } from "zod";
import { identifier, parseRole } from "./custom-roles.ts";
import { muHome } from "./identity.ts";
export { identifier };
const manifest = z
  .object({
    id: identifier,
    apiVersion: z.number().int().positive(),
    profiles: z.array(z.string()).optional(),
    uiOnly: z.boolean().optional(),
  })
  .strict();
const approvals = z.record(z.string(), z.string());
export function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}
export type SourceKind = "extensions" | "agents" | "layouts" | "themes";
export interface Source {
  id: string;
  kind: SourceKind;
  scope: "home" | "project";
  path: string;
  key: string;
  fingerprint: string;
  source: string;
  metadata: string;
  uiOnly?: boolean;
  status: "pending" | "disabled" | "approved" | "incompatible" | "failed" | "active";
  reason?: string;
}
export async function readBounded(path: string, max = 262144): Promise<string | undefined> {
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size > max)
      throw new Error(`Expected a regular file of at most ${max} bytes`);
    const file = await open(path, "r");
    try {
      const buffer = Buffer.alloc(max + 1);
      let n = 0;
      while (n <= max) {
        const { bytesRead } = await file.read(buffer, n, buffer.length - n, null);
        if (!bytesRead) break;
        n += bytesRead;
      }
      if (n > max) throw new Error("File too large");
      return new TextDecoder("utf8", { fatal: true }).decode(buffer.subarray(0, n));
    } finally {
      await file.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
const clean = (text: string) => text.replace(/[\p{Cc}\p{Cf}]/gu, "?");
const errorText = (error: unknown) => clean(error instanceof Error ? error.message : String(error));
const suffix = { extensions: /\.(js|ts)$/, agents: /\.md$/, layouts: /\.json$/, themes: /\.json$/ };
export class Customizations {
  readonly sources: Source[] = [];
  readonly warnings: string[] = [];
  readonly trustFile: string;
  private readonly reviewed = new Map<string, string>();
  constructor(
    readonly cwd: string,
    readonly profile: string,
    readonly home = homedir(),
    readonly interactive = false,
  ) {
    this.trustFile = join(muHome(home), "state", "customization", "trust.json");
  }
  async discover(userDir = true) {
    const entries: Source[] = [];
    this.warnings.length = 0;
    let trusted: Record<string, string> = {};
    try {
      trusted = approvals.parse(JSON.parse((await readBounded(this.trustFile, 1048576)) ?? "{}"));
    } catch (error) {
      this.warnings.push(`No approvals loaded: ${errorText(error)}`);
    }
    const roots = new Set<string>();
    for (const scope of ["home", "project"] as const) {
      if (!userDir && scope === "home") continue;
      const root = await realpath(scope === "home" ? this.home : this.cwd).catch(() => undefined);
      if (!root || roots.has(root)) continue;
      roots.add(root);
      for (const kind of Object.keys(suffix) as SourceKind[]) {
        const dir = join(muHome(root), kind);
        let names: string[];
        try {
          if ((await realpath(dir)) !== dir)
            throw new Error("linked customization directories are not allowed");
          names = (await readdir(dir)).filter((name) => suffix[kind].test(name)).sort();
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT")
            this.warnings.push(clean(`${dir}: ${errorText(error)}`));
          continue;
        }
        for (const name of names) {
          const path = join(dir, name);
          const key = digest(JSON.stringify([scope, this.profile, path]));
          const item: Source = {
            kind,
            scope,
            path,
            key,
            id: basename(path).replace(suffix[kind], ""),
            fingerprint: "",
            source: "",
            metadata: "",
            status: "pending",
          };
          entries.push(item);
          try {
            if ((await realpath(path)) !== resolve(path))
              throw new Error("linked entries are not allowed");
            item.source = (await readBounded(path)) ?? "";
            item.metadata = (await readBounded(`${path}.mu.json`, 8192)) ?? "";
            if (item.metadata) {
              const meta = manifest.parse(JSON.parse(item.metadata));
              item.id = meta.id;
              item.uiOnly = meta.uiOnly === true;
              if (
                meta.apiVersion !== 1 ||
                (meta.profiles && !meta.profiles.includes(this.profile)) ||
                (meta.uiOnly && !this.interactive)
              ) {
                item.status = "incompatible";
                item.reason = "unsupported API, profile or surface";
                continue;
              }
            }
            if (kind === "agents") {
              const role = parseRole(item.source);
              if (item.metadata && item.id !== role.id) throw Error("Role ID mismatch");
              item.id = role.id;
              if (this.profile !== "coding") {
                item.status = "incompatible";
                item.reason = "Requires coding profile";
                continue;
              }
            }
            identifier.parse(item.id);
            item.fingerprint = digest(JSON.stringify([key, item.metadata, item.source]));
            item.status =
              trusted[key] === item.fingerprint
                ? "approved"
                : trusted[key] === "disabled"
                  ? "disabled"
                  : "pending";
          } catch (error) {
            item.status = "failed";
            item.reason = errorText(error);
          }
        }
      }
    }
    const groups = new Map<string, Source[]>();
    for (const item of entries) {
      if (!item.fingerprint) continue;
      const group = groups.get(item.id) ?? [];
      group.push(item);
      groups.set(item.id, group);
    }
    for (const group of groups.values())
      if (group.length > 1)
        for (const item of group) {
          item.status = "failed";
          item.reason = "duplicate ID; give each entry a unique ID";
        }
    this.sources.splice(0, this.sources.length, ...entries);
    return this;
  }
  async activate(
    host: ExtensionHost,
    wrap: (entry: Source, extension: Extension) => Extension = (_, ext) => ext,
    presentationOnly = false,
  ) {
    for (const item of this.sources) {
      if (
        item.status !== "approved" ||
        item.kind !== "extensions" ||
        (presentationOnly && !item.uiOnly)
      )
        continue;
      try {
        const transpiler = new Bun.Transpiler({
          loader: item.path.endsWith(".ts") ? "ts" : "js",
          target: "bun",
        });
        const js = transpiler.transformSync(item.source);
        if (
          transpiler
            .scanImports(js)
            .some((imp) => !imp.path.startsWith("node:") && imp.path !== "bun")
        )
          throw new Error("Bundle runtime dependencies into a single file before approval");
        // Never reopen a mutable source path between approval and execution.
        const module = await import(
          `data:text/javascript;base64,${Buffer.from(`// ${item.fingerprint}\n${js}`).toString("base64")}`
        );
        const extension = module.default ?? module.extension;
        if (typeof extension?.name !== "string" || typeof extension.activate !== "function")
          throw new Error("Expected an extension with name and activate");
        const wrapped = wrap(item, extension);
        await host.register({
          name: item.id,
          activate: (api) => wrapped.activate(api),
          deactivate: () => wrapped.deactivate?.(),
        });
        item.status = "active";
      } catch (error) {
        item.status = "failed";
        item.reason = errorText(error);
      }
    }
  }
  diagnostics() {
    return [
      ...this.warnings,
      ...this.sources
        .filter((e) => !["active", "approved", "disabled"].includes(e.status))
        .map((e) =>
          clean(`${e.kind} ${e.id}: ${e.reason ?? "not approved"} · /extensions review ${e.id}`),
        ),
    ];
  }
  async manage(args: string) {
    const [action, id, token] = args.trim().split(/\s+/);
    const fresh = await new Customizations(
      this.cwd,
      this.profile,
      this.home,
      this.interactive,
    ).discover();
    if (!action || action === "list")
      return [
        ...new Set([...fresh.warnings, ...this.warnings]),
        ...fresh.sources.map((e) => {
          const active = this.sources.find(
            (x) => x.key === e.key && x.fingerprint === e.fingerprint,
          );
          return clean(
            `${e.id} · ${e.kind} · ${e.status === "approved" ? (active?.status ?? "approved") : e.status} · ${e.path} ${e.reason ?? active?.reason ?? ""}`,
          );
        }),
        "/extensions review <id> · disable <id> · /reload-extensions",
      ].join("\n");
    const entry = fresh.sources.find((e) => e.id === id);
    if (!entry || entry.status === "failed" || entry.status === "incompatible")
      throw new Error(entry?.reason ?? "Unknown customization. Run /extensions.");
    const code = entry.fingerprint.slice(0, 12);
    if (action === "review") {
      this.reviewed.set(entry.key, entry.fingerprint);
      return [
        clean(entry.path),
        clean(entry.metadata),
        ...entry.source.split("\n").map(clean),
        entry.kind === "extensions"
          ? "This code runs with your OS permissions. Only approve code you trust."
          : "Check the source and scope before enabling.",
        `/extensions approve ${entry.id} ${code}`,
      ].join("\n");
    }
    if (action !== "disable" && action !== "approve")
      throw new Error("Use /extensions review or disable <id>.");
    if (
      action === "approve" &&
      (this.reviewed.get(entry.key) !== entry.fingerprint || token !== code)
    )
      throw new Error("Review this exact revision first with /extensions review <id>.");
    await updateFile(
      this.trustFile,
      (old) => {
        const data = approvals.parse(JSON.parse(old ?? "{}"));
        data[entry.key] = action === "approve" ? entry.fingerprint : "disabled";
        return JSON.stringify(data, null, 2);
      },
      { mode: 0o600 },
    );
    this.reviewed.delete(entry.key);
    return `${entry.id} ${action === "approve" ? "approved" : "disabled"}. Run /reload-extensions to apply.`;
  }
}
