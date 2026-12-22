import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSubagentPins, saveSubagentPin } from "./config.ts";
import { parseRole, Roles } from "./custom-roles.ts";
import { Customizations } from "./customizations.ts";

const source = await Bun.file(
  join(import.meta.dir, "../testing/customization-v1/reviewer.md"),
).text();
test("strict role validation reserves privileged identities and rejects broad authority", () => {
  expect(parseRole(source).id).toBe("team.reviewer");
  for (const [from, to] of [
    ["team.reviewer", "recall"],
    ["[read]", "[bash]"],
    ["parser.ts", "../parser.ts"],
    ["4", "-1"],
    ["isolated", "inherit"],
  ] as const)
    expect(() => parseRole(source.replace(from, to))).toThrow();
});
test("only reviewed roles enter the catalog; custom pins preserve built-ins", async () => {
  const h = await mkdtemp(join(tmpdir(), "mu-role-"));
  try {
    const path = join(h, ".mu/agents/review.md");
    await Bun.write(path, source);
    const catalog = new Customizations(h, "coding", h, true);
    expect(new Roles(await catalog.discover()).entries.size).toBe(0);
    await catalog.manage(
      `approve team.reviewer ${(await catalog.manage("review team.reviewer")).split(" ").at(-1)}`,
    );
    expect(new Roles(await catalog.discover()).entries.has("team.reviewer")).toBe(true);
    const file = join(h, ".mu/config.json");
    await saveSubagentPin("coding", "task", { thinking: "low" }, file);
    await saveSubagentPin("coding", "custom:team.reviewer", { model: "provider/id" }, file);
    expect(readSubagentPins("coding", file)).toEqual({
      task: { thinking: "low" },
      "custom:team.reviewer": { model: "provider/id" },
    });
    expect(readSubagentPins("other", file)).toEqual({});
    await catalog.manage("disable team.reviewer");
    expect(new Roles(await catalog.discover()).entries.size).toBe(0);
  } finally {
    await rm(h, { recursive: true, force: true });
  }
});
