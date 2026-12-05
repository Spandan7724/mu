// Cross-process locking for small shared files (credentials, config). A lock is a
// `<file>.lock` directory: mkdir is atomic on every platform and filesystem mu targets.
import { randomUUID } from "node:crypto";
import {
  chmod,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { hostname } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export interface FileLockOptions {
  // How long to wait for another holder before failing.
  timeoutMs?: number;
  // A lock whose holder has not touched it for this long is taken over.
  staleMs?: number;
}

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_STALE_MS = 10_000;
const HEARTBEAT_MS = 2_000;
const OWNER_FILE = "owner";

interface LockOwner {
  pid: number;
  host: string;
  token: string;
}

const turns = new Map<string, Promise<void>>();

export async function withFileLock<T>(
  path: string,
  fn: () => Promise<T>,
  options: FileLockOptions = {},
): Promise<T> {
  const key = resolve(path);
  const previous = turns.get(key) ?? Promise.resolve();
  let finish = () => {};
  const done = new Promise<void>((resolveTurn) => {
    finish = resolveTurn;
  });
  const turn = previous.then(() => done);
  turns.set(key, turn);
  await previous;
  try {
    return await holdLock(key, fn, options);
  } finally {
    finish();
    if (turns.get(key) === turn) turns.delete(key);
  }
}

async function holdLock<T>(
  path: string,
  fn: () => Promise<T>,
  options: FileLockOptions,
): Promise<T> {
  const lock = `${path}.lock`;
  await mkdir(dirname(path), { recursive: true });
  const token = await acquire(lock, options);
  const heartbeat = setInterval(() => {
    const now = new Date();
    void utimes(lock, now, now).catch(() => {});
  }, HEARTBEAT_MS);
  heartbeat.unref?.();
  try {
    return await fn();
  } finally {
    clearInterval(heartbeat);
    // Taken over as stale while this process was stalled: the lock is someone else's now.
    if ((await readOwner(lock))?.token === token) await rm(lock, { recursive: true, force: true });
  }
}

async function acquire(lock: string, options: FileLockOptions): Promise<string> {
  const deadline = Date.now() + (options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const staleMs = options.staleMs ?? DEFAULT_STALE_MS;
  let delay = 10;
  for (;;) {
    try {
      await mkdir(lock);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (await isStale(lock, staleMs)) {
        await rm(lock, { recursive: true, force: true });
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for ${lock} (another process holds it)`);
      }
      await sleep(delay);
      delay = Math.min(delay * 2, 200);
      continue;
    }
    const owner: LockOwner = { pid: process.pid, host: hostname(), token: randomUUID() };
    try {
      await writeFile(join(lock, OWNER_FILE), JSON.stringify(owner), "utf8");
    } catch (error) {
      await rm(lock, { recursive: true, force: true });
      throw error;
    }
    return owner.token;
  }
}

async function readOwner(lock: string): Promise<LockOwner | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(lock, OWNER_FILE), "utf8"));
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      typeof (parsed as LockOwner).pid === "number" &&
      typeof (parsed as LockOwner).host === "string" &&
      typeof (parsed as LockOwner).token === "string"
    ) {
      return parsed as LockOwner;
    }
  } catch {}
  return undefined;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function isStale(lock: string, staleMs: number): Promise<boolean> {
  let modified: number;
  try {
    modified = (await stat(lock)).mtimeMs;
  } catch {
    return false;
  }
  const owner = await readOwner(lock);
  if (owner && owner.host === hostname() && !processAlive(owner.pid)) return true;
  return Date.now() - modified > staleMs;
}

export interface AtomicWriteOptions {
  mode?: number;
}

// Readers never see a partial file: the text goes to a sibling temp file renamed over `path`.
export async function writeFileAtomic(
  path: string,
  text: string,
  options: AtomicWriteOptions = {},
): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, text, {
      encoding: "utf8",
      flag: "wx",
      ...(options.mode !== undefined ? { mode: options.mode } : {}),
    });
    await rename(temporary, path);
    if (options.mode !== undefined && process.platform !== "win32") {
      await chmod(path, options.mode);
    }
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

// Read-modify-write under the lock. `change` gets the current text (undefined when the file
// does not exist) and returns the new text, or undefined to leave the file as it is.
export async function updateFile(
  path: string,
  change: (current: string | undefined) => string | undefined | Promise<string | undefined>,
  options: AtomicWriteOptions & FileLockOptions = {},
): Promise<boolean> {
  return withFileLock(
    path,
    async () => {
      let current: string | undefined;
      try {
        current = await readFile(path, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      const next = await change(current);
      if (next === undefined) return false;
      await writeFileAtomic(path, next, options);
      return true;
    },
    options,
  );
}
