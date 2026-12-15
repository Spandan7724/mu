import { createHash, randomUUID } from "node:crypto";
import {
  appendFile,
  chmod,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { parseEntry, type SessionStore, SessionTree, serializeEntry } from "@mu-agent/core";

export interface FileSessionStoreOptions {
  // Root directory for sessions.
  root: string;
  // Sub-directory grouping sessions (profiles derive this from their environment).
  scope?: string;
  // Runs before each write to a session's file; a rejection fails the save and
  // leaves the file untouched. Surfaces use it to hold one writer per session.
  claim?: (sessionId: string) => Promise<void>;
}

const HEADER_CHUNK_BYTES = 64 * 1024;
const START_BYTES = 256 * 1024;
const OUTPUT_FOLDER = "output";
export const OUTPUT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

function lineHash(line: string): string {
  return createHash("sha1").update(line).digest("base64");
}

async function fileSize(path: string): Promise<number | undefined> {
  try {
    return (await stat(path)).size;
  } catch {
    return undefined;
  }
}

// The header is line 1; listing sessions must not read every transcript whole.
async function firstLine(path: string): Promise<string> {
  const file = await open(path, "r");
  try {
    const buffer = Buffer.alloc(HEADER_CHUNK_BYTES);
    const { bytesRead } = await file.read(buffer, 0, HEADER_CHUNK_BYTES, 0);
    const end = buffer.subarray(0, bytesRead).indexOf(0x0a);
    if (end !== -1) return buffer.toString("utf8", 0, end);
    if (bytesRead < HEADER_CHUNK_BYTES) return buffer.toString("utf8", 0, bytesRead);
  } finally {
    await file.close();
  }
  const text = await readFile(path, "utf8");
  const end = text.indexOf("\n");
  return end === -1 ? text : text.slice(0, end);
}

// The complete lines in a file's first chunk; at least the header.
async function fileStart(path: string): Promise<string> {
  const file = await open(path, "r");
  try {
    const buffer = Buffer.alloc(START_BYTES);
    const { bytesRead } = await file.read(buffer, 0, START_BYTES, 0);
    const end = buffer.subarray(0, bytesRead).lastIndexOf(0x0a);
    if (end !== -1) return buffer.toString("utf8", 0, end + 1);
  } finally {
    await file.close();
  }
  return `${await firstLine(path)}\n`;
}

export class FileSessionStore implements SessionStore {
  private readonly root: string;
  private readonly dir: string;
  // What this store last left in each file, to tell an append from a rewrite.
  private readonly written = new Map<string, { hashes: string[]; size: number }>();
  private readonly queue = new Map<string, Promise<void>>();
  private readonly claim: ((sessionId: string) => Promise<void>) | undefined;

  constructor(options: FileSessionStoreOptions) {
    this.root = options.root;
    this.dir = options.scope ? join(this.root, options.scope) : this.root;
    this.claim = options.claim;
  }

  private encoded(sessionId: string): string {
    return Buffer.from(sessionId, "utf8").toString("base64url");
  }

  private path(sessionId: string): string {
    return join(this.dir, `${this.encoded(sessionId)}.jsonl`);
  }

  // Files a session keeps beside its transcript (command output too long for a
  // tool result), one folder per session under this scope's output folder.
  outputFolder(sessionId?: string): string {
    const scoped = join(this.dir, OUTPUT_FOLDER);
    return sessionId === undefined ? scoped : join(scoped, this.encoded(sessionId));
  }

  // Removes every scope's session output folders untouched for `maxAgeMs`.
  async pruneOutput(maxAgeMs = OUTPUT_MAX_AGE_MS, now = Date.now()): Promise<void> {
    const scopes = await readdir(this.root).catch(() => [] as string[]);
    const folders = [this.root, ...scopes.map((scope) => join(this.root, scope))].map((dir) =>
      join(dir, OUTPUT_FOLDER),
    );
    for (const folder of folders) {
      const sessions = await readdir(folder).catch(() => [] as string[]);
      for (const session of sessions) {
        const path = join(folder, session);
        const info = await stat(path).catch(() => undefined);
        if (info?.isDirectory() && now - info.mtimeMs > maxAgeMs) {
          await rm(path, { recursive: true, force: true }).catch(() => {});
        }
      }
    }
  }

  private fallbackId(name: string): string {
    const stem = name.slice(0, -".jsonl".length);
    try {
      const decoded = Buffer.from(stem, "base64url").toString("utf8");
      return this.path(decoded).endsWith(name) ? decoded : stem;
    } catch {
      return stem;
    }
  }

  async load(sessionId: string): Promise<SessionTree | undefined> {
    const path = this.path(sessionId);
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    // An append cut short by a crash leaves a last line without its newline;
    // everything before it is intact.
    const complete = text.endsWith("\n") ? text : text.slice(0, text.lastIndexOf("\n") + 1);
    const tree = SessionTree.fromJsonl(complete);
    if (complete === text) {
      this.written.set(path, {
        hashes: complete.split("\n").slice(0, -1).map(lineHash),
        size: Buffer.byteLength(complete),
      });
    } else this.written.delete(path);
    return tree;
  }

  // Saves for one session run in order, so an append never interleaves with a rewrite.
  save(sessionId: string, tree: SessionTree): Promise<void> {
    const path = this.path(sessionId);
    const lines = tree.all().map(serializeEntry);
    const next = (this.queue.get(path) ?? Promise.resolve())
      .catch(() => {})
      .then(async () => {
        await this.claim?.(sessionId);
        await this.write(path, lines);
      });
    this.queue.set(path, next);
    void next
      .catch(() => {})
      .finally(() => {
        if (this.queue.get(path) === next) this.queue.delete(path);
      });
    return next;
  }

  // A session only grows at its end, so a save appends the lines the file lacks.
  // Anything else (a first save, an edited header, another branch of history, a
  // file this store did not leave as it is) replaces the file atomically.
  private async write(path: string, lines: string[]): Promise<void> {
    const hashes = lines.map(lineHash);
    const known = this.written.get(path);
    if (
      known &&
      known.hashes.length <= hashes.length &&
      known.hashes.every((hash, index) => hash === hashes[index]) &&
      (await fileSize(path)) === known.size
    ) {
      if (known.hashes.length === hashes.length) return;
      const suffix = `${lines.slice(known.hashes.length).join("\n")}\n`;
      try {
        await appendFile(path, suffix, "utf8");
      } catch (error) {
        this.written.delete(path);
        throw error;
      }
      this.written.set(path, { hashes, size: known.size + Buffer.byteLength(suffix) });
      return;
    }

    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") await chmod(this.dir, 0o700);
    const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
    const text = lines.length > 0 ? `${lines.join("\n")}\n` : "";
    try {
      await writeFile(temporary, text, { encoding: "utf8", mode: 0o600, flag: "wx" });
      await rename(temporary, path);
      if (process.platform !== "win32") await chmod(path, 0o600);
    } catch (error) {
      this.written.delete(path);
      await rm(temporary, { force: true }).catch(() => {});
      throw error;
    }
    this.written.set(path, { hashes, size: Buffer.byteLength(text) });
  }

  async list(): Promise<string[]> {
    try {
      const names = await readdir(this.dir);
      const ids = await Promise.all(
        names
          .filter((name) => name.endsWith(".jsonl"))
          .map(async (name) => {
            try {
              const header = parseEntry(await firstLine(join(this.dir, name)));
              return header.type === "session" ? header.id : this.fallbackId(name);
            } catch {
              return this.fallbackId(name);
            }
          }),
      );
      return [...new Set(ids)];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  // Sessions by when their file was last written, newest first, each with only its start
  // read: enough for its header and first prompt, however long it grew.
  async *recent(): AsyncGenerator<{ sessionId: string; usedAt: number; start: SessionTree }> {
    const names = await readdir(this.dir).catch(() => [] as string[]);
    const files = await Promise.all(
      names
        .filter((name) => name.endsWith(".jsonl"))
        .map(async (name) => {
          const info = await stat(join(this.dir, name)).catch(() => undefined);
          return info?.isFile() ? { name, usedAt: info.mtimeMs } : undefined;
        }),
    );
    const newest = files
      .filter((file) => file !== undefined)
      .sort((a, b) => b.usedAt - a.usedAt || a.name.localeCompare(b.name));
    for (const { name, usedAt } of newest) {
      try {
        const start = SessionTree.fromJsonl(await fileStart(join(this.dir, name)));
        yield { sessionId: start.header?.id ?? this.fallbackId(name), usedAt, start };
      } catch {
        // Unreadable, or deleted since it was listed.
      }
    }
  }

  async delete(sessionId: string): Promise<boolean> {
    this.written.delete(this.path(sessionId));
    await rm(this.outputFolder(sessionId), { recursive: true, force: true }).catch(() => {});
    try {
      await rm(this.path(sessionId));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }
}
