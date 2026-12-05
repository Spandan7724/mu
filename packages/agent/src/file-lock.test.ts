import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { updateFile, withFileLock, writeFileAtomic } from "./file-lock.ts";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "mu-lock-"));
  roots.push(root);
  return root;
}

const increment = (text: string | undefined) => `${Number(text ?? "0") + 1}`;

async function deadPid(): Promise<number> {
  const child = Bun.spawn([process.execPath, "-e", ""]);
  await child.exited;
  return child.pid;
}

describe("file lock", () => {
  test("serializes concurrent updates in one process", async () => {
    const file = join(await tempRoot(), "counter");
    await Promise.all(Array.from({ length: 40 }, () => updateFile(file, increment)));
    expect(await readFile(file, "utf8")).toBe("40");
    expect(await readdir(join(file, ".."))).toEqual(["counter"]);
  });

  test("serializes updates across processes", async () => {
    const root = await tempRoot();
    const file = join(root, "counter");
    const script = join(root, "worker.ts");
    await writeFile(
      script,
      `import { updateFile } from ${JSON.stringify(join(import.meta.dir, "file-lock.ts"))};
for (let i = 0; i < 25; i++) {
  await updateFile(process.argv[2], async (text) => {
    await Bun.sleep(1);
    return String(Number(text ?? "0") + 1);
  });
}
`,
    );
    const workers = Array.from({ length: 4 }, () =>
      Bun.spawn([process.execPath, script, file], { stderr: "pipe" }),
    );
    const codes = await Promise.all(workers.map((worker) => worker.exited));
    expect(codes).toEqual([0, 0, 0, 0]);
    expect(await readFile(file, "utf8")).toBe("100");
  }, 30_000);

  test("takes over a lock left by a process that died", async () => {
    const file = join(await tempRoot(), "counter");
    await mkdir(`${file}.lock`);
    await writeFile(
      join(`${file}.lock`, "owner"),
      JSON.stringify({ pid: await deadPid(), host: hostname(), token: "gone" }),
    );
    const started = Date.now();
    await updateFile(file, increment, { timeoutMs: 2_000 });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(await readFile(file, "utf8")).toBe("1");
  });

  test("takes over a lock nobody has touched within the stale window", async () => {
    const file = join(await tempRoot(), "counter");
    await mkdir(`${file}.lock`);
    const old = new Date(Date.now() - 60_000);
    await utimes(`${file}.lock`, old, old);
    await updateFile(file, increment, { timeoutMs: 2_000 });
    expect(await readFile(file, "utf8")).toBe("1");
  });

  test("waits for a live holder and times out with a clear error", async () => {
    const file = join(await tempRoot(), "counter");
    await mkdir(`${file}.lock`);
    await writeFile(
      join(`${file}.lock`, "owner"),
      JSON.stringify({ pid: process.pid, host: hostname(), token: "other" }),
    );
    await expect(updateFile(file, increment, { timeoutMs: 300 })).rejects.toThrow(
      /Timed out waiting/,
    );
    expect(await stat(`${file}.lock`)).toBeDefined();
  });

  test("keeps a long hold fresh so waiters do not take it over", async () => {
    const file = join(await tempRoot(), "counter");
    const hold = withFileLock(file, () => Bun.sleep(4_500));
    await Bun.sleep(4_200);
    expect(Date.now() - (await stat(`${file}.lock`)).mtimeMs).toBeLessThan(2_500);
    await hold;
  }, 10_000);

  test("does not remove a lock that another holder took over", async () => {
    const file = join(await tempRoot(), "counter");
    await withFileLock(file, async () => {
      await rm(`${file}.lock`, { recursive: true });
      await mkdir(`${file}.lock`);
      await writeFile(
        join(`${file}.lock`, "owner"),
        JSON.stringify({ pid: process.pid, host: hostname(), token: "new-holder" }),
      );
    });
    expect(JSON.parse(await readFile(join(`${file}.lock`, "owner"), "utf8")).token).toBe(
      "new-holder",
    );
  });

  test("leaves the file alone when the change returns undefined", async () => {
    const file = join(await tempRoot(), "config.json");
    await writeFile(file, "kept");
    expect(await updateFile(file, () => undefined)).toBe(false);
    expect(await readFile(file, "utf8")).toBe("kept");
  });

  test("writes atomically with the requested mode", async () => {
    const file = join(await tempRoot(), "nested", "auth.json");
    await writeFileAtomic(file, "{}\n", { mode: 0o600 });
    expect(await readFile(file, "utf8")).toBe("{}\n");
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
  });
});
