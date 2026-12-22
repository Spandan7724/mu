import { realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import type { AnyTool } from "@mu-agent/agent";
import { z } from "zod";
import type { Customizations, Source } from "./customizations.ts";
export const identifier = z
  .string()
  .max(80)
  .regex(/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/)
  .refine(
    (id) =>
      !id.startsWith("mu.") &&
      !["task", "recall", "counsel", "constructor", "prototype", "search"].includes(id),
  );
const resource = z
  .string()
  .max(512)
  .regex(/^[a-zA-Z0-9_. -]+(?:\/[a-zA-Z0-9_. -]+)*$/)
  .refine((s) => s.split("/").every((part) => part.trim() === part && ![".", ".."].includes(part)));
export const roleSchema = z
  .object({
    id: identifier,
    description: z
      .string()
      .max(240)
      .regex(/^[^\p{Cc}\p{Cf}]+$/u),
    context: z.literal("isolated").default("isolated"),
    tools: z.array(z.literal("read")).max(1).default([]),
    files: z.array(resource).max(32).default([]),
    prompt: z.string().trim().min(1).max(16384),
    model: z
      .string()
      .regex(/^(inherit|[\w.-]+\/[\w./:-]+)$/)
      .default("inherit"),
    maxTurns: z.number().int().min(1).max(32).default(8),
    maxCostUsd: z.number().positive().max(100).optional(),
    automatic: z.boolean().default(false),
  })
  .strict()
  .refine((v) => !!v.files.length === !!v.tools.length, "read requires named files");
export function parseRole(source: string) {
  const front = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(source.replaceAll("\r\n", "\n"));
  if (!front) throw Error("Expected role front matter");
  const raw: Record<string, unknown> = { prompt: front[2] };
  for (const line of front[1]?.split("\n") ?? []) {
    const pair = /^([a-zA-Z]+):\s*(.+)$/.exec(line);
    const key = pair?.[1];
    const value = pair?.[2]?.trim();
    if (!key || !value || key in raw) throw Error("Invalid or duplicate role field");
    raw[key] =
      value.startsWith("[") && value.endsWith("]")
        ? value
            .slice(1, -1)
            .split(",")
            .map((x) => x.trim())
            .filter(Boolean)
        : ["maxCostUsd", "maxTurns"].includes(key)
          ? Number(value)
          : key === "automatic"
            ? JSON.parse(value)
            : value;
  }
  return roleSchema.parse(raw);
}
export class Roles {
  readonly entries = new Map<
    string,
    z.infer<typeof roleSchema> & { revision: string; scope: string }
  >();
  constructor(private catalog: Customizations) {
    for (const entry of catalog.sources) {
      if (entry.kind === "agents" && entry.status === "approved") {
        this.register(entry, parseRole(entry.source));
        entry.status = "active";
      }
    }
  }
  register(entry: Source, input: unknown) {
    const role = roleSchema.parse(input);
    if (
      this.catalog.profile !== "coding" ||
      this.entries.has(role.id) ||
      this.catalog.sources.some((other) => other !== entry && other.id === role.id)
    )
      throw Error("Ineligible or duplicate role");
    const stored = { ...role, revision: entry.fingerprint, scope: entry.scope };
    this.entries.set(role.id, stored);
    return () => {
      if (this.entries.get(role.id) === stored) this.entries.delete(role.id);
    };
  }
}

export function restrictRead(root: string, read: AnyTool, files: readonly string[]): AnyTool {
  const allowed = new Set(files);
  return {
    ...read,
    execute: async (id, args, signal, ...rest) => {
      signal.throwIfAborted();
      if (!allowed.has(args.path)) throw Error("Outside approved inputs");
      const absolute = join(await realpath(root), args.path);
      if ((await realpath(absolute)) !== absolute || !(await stat(absolute)).isFile())
        throw Error("Expected a regular approved file");
      signal.throwIfAborted();
      return read.execute(id, { ...args, path: absolute }, signal, ...rest);
    },
  };
}
