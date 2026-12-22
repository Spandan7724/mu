import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CustomState } from "./custom-state.ts";

const homes: string[] = [];
afterEach(async () => {
  for (const h of homes.splice(0)) await rm(h, { recursive: true, force: true });
});
async function setup() {
  const h = await mkdtemp(join(tmpdir(), "mu-custom-"));
  homes.push(h);
  await mkdir(join(h, "p"));
  return { h, s: new CustomState(h, h, "coding") };
}
test("storage isolates scopes and validates writes", async () => {
  const { h, s } = await setup();
  const p = new CustomState(h, join(h, "p"), "coding");
  for (const scope of ["global", "project", "session"] as const) {
    await s.save("demo", scope, "one", 0, scope);
    expect((await p.read("demo", scope, "one")).value).toBe(scope === "global" ? scope : null);
  }
  expect((await s.read("demo", "session", "two")).value).toBeNull();
  await s.deleteSession("one");
  expect((await s.read("demo", "session", "one")).value).toBeNull();
  expect(() => s.path("../bad", "project")).toThrow();
  for (const value of [NaN, undefined, new Date(), { bad: () => {} }, "x".repeat(65536)])
    await expect(s.save("bad", "project", "", 0, value)).rejects.toThrow();
});
test("competing writers, interrupted migration, idempotence and rollback", async () => {
  const { h, s } = await setup();
  const args = ["demo", "project", ""] as const;
  const writes = await Promise.allSettled([1, 2].map((n) => s.save(...args, 0, n)));
  expect(writes.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  const old = await s.read(...args);
  const broken = new CustomState(h, h, "coding", async () => {
    throw Error("disk full");
  });
  await expect(broken.migrate(...args, 2, () => true)).rejects.toThrow("disk full");
  expect(await s.read(...args)).toEqual(old);
  await s.migrate(...args, 2, () => true);
  expect((await s.migrate(...args, 2, () => false)).value).toBe(true);
  const file = s.path(...args);
  await Bun.write(file, "{");
  await expect(s.read(...args)).rejects.toThrow();
  await s.recover(...args);
  expect((await s.read(...args)).value).toEqual(old.value);
  await Bun.write(file, '{"version":99}');
  await expect(s.save(...args, 0, null)).rejects.toThrow("read only");
  await expect(s.recover(...args)).rejects.toThrow("read only");
});
