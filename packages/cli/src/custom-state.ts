import { realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { withFileLock, writeFileAtomic } from "@mu-agent/agent/internal";
import { z } from "zod";
import { digest, identifier, readBounded } from "./customizations.ts";
import { muHome } from "./identity.ts";

export type Scope = "global" | "project" | "session";
const record = z
  .object({
    version: z.literal(1),
    schema: z.number().int().positive(),
    revision: z.number().int().nonnegative(),
    value: z.json(),
  })
  .strict();
type RecordValue = z.infer<typeof record>;
const max = 65536;
function check(value: unknown, seen = new Set<object>(), depth = 0) {
  if (depth > 32) throw Error("State nesting too deep");
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  )
    return;
  if (
    typeof value !== "object" ||
    seen.has(value) ||
    (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype)
  )
    throw Error("Expected JSON state");
  seen.add(value);
  if (Array.isArray(value) && value.length !== Object.keys(value).length)
    throw Error("Expected dense array");
  for (const [key, child] of Object.entries(value)) {
    if (
      ["__proto__", "constructor", "prototype"].includes(key) ||
      !key ||
      key.length > 180 ||
      /[\p{Cc}]/u.test(key)
    )
      throw Error("Invalid state key");
    check(child, seen, depth + 1);
  }
  seen.delete(value);
}
function parse(text: string): RecordValue {
  const raw = JSON.parse(text);
  if (raw?.version > 1) throw Error("Newer state version; read only");
  check(raw);
  return record.parse(raw);
}
export class CustomState {
  readonly root: string;
  readonly project: string;
  constructor(
    home: string,
    cwd: string,
    profile: string,
    private readonly write = writeFileAtomic,
  ) {
    this.root = join(muHome(home), "state", "customization", digest(profile));
    this.project = join(this.root, digest(realpathSync(cwd)));
  }
  private session(id: string) {
    if (!id) throw Error("Session required");
    return join(this.project, "sessions", digest(id));
  }
  deleteSession(id: string) {
    return rm(this.session(id), { recursive: true, force: true });
  }
  path(owner: string, scope: Scope, session = "") {
    if (owner !== "mu.layout") identifier.parse(owner);
    const dir =
      scope === "global"
        ? this.root
        : scope === "project"
          ? this.project
          : scope === "session"
            ? this.session(session)
            : undefined;
    if (!dir) throw Error("Invalid scope");
    return join(dir, `${owner}.json`);
  }
  async read(owner: string, scope: Scope, session = "") {
    const text = await readBounded(this.path(owner, scope, session), max);
    return text === undefined
      ? { version: 1 as const, schema: 1, revision: 0, value: null }
      : parse(text);
  }
  async save(
    owner: string,
    scope: Scope,
    session: string,
    revision: number,
    value: unknown,
    schema = 1,
  ) {
    const file = this.path(owner, scope, session);
    check(value);
    const next = record.parse({ version: 1, schema, revision: revision + 1, value });
    const text = JSON.stringify(next);
    if (Buffer.byteLength(text) > max) throw Error("State exceeds 64 KiB");
    return withFileLock(file, async () => {
      const old = await this.read(owner, scope, session);
      if (old.revision !== revision) throw Error("State changed; reload before saving");
      if (old.schema > schema) throw Error("Newer schema; read only");
      if (revision) await this.write(`${file}.bak`, JSON.stringify(old), { mode: 0o600 });
      await this.write(file, text, { mode: 0o600 });
      return next;
    });
  }
  async migrate(
    owner: string,
    scope: Scope,
    session: string,
    schema: number,
    convert: (old: RecordValue) => unknown,
  ) {
    const old = await this.read(owner, scope, session);
    if (old.schema === schema) return old;
    if (old.schema > schema) throw Error("Newer schema; read only");
    return this.save(owner, scope, session, old.revision, convert(structuredClone(old)), schema);
  }
  async recover(owner: string, scope: Scope, session: string, purge = false) {
    const file = this.path(owner, scope, session);
    await withFileLock(file, async () => {
      if (purge) {
        await rm(file, { force: true });
        await rm(`${file}.bak`, { force: true });
        return;
      }
      const backup = parse((await readBounded(`${file}.bak`, max)) ?? "null");
      const current = await readBounded(file, max);
      if (current) {
        let raw: { version: number; revision: number } | undefined;
        try {
          raw = JSON.parse(current);
        } catch {}
        if (raw && raw.version > 1) throw Error("Newer state version; read only");
        if (raw && Number.isSafeInteger(raw.revision))
          backup.revision = Math.max(backup.revision, raw.revision);
      }
      backup.revision++;
      await this.write(file, JSON.stringify(record.parse(backup)), { mode: 0o600 });
    });
  }
}
