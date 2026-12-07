import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { muDocsFolder } from "./docs.ts";

const scratch = () => mkdtemp(join(tmpdir(), "mu-docs-"));

describe("muDocsFolder", () => {
  test("uses the packaged folder when it has an index", async () => {
    const packaged = await scratch();
    await writeFile(join(packaged, "README.md"), "# Index\n");
    expect(await muDocsFolder({ packaged, home: await scratch() })).toBe(packaged);
  });

  test("the source checkout's docs are the packaged folder", async () => {
    const folder = await muDocsFolder({ home: await scratch() });
    expect(folder).toBe(join(import.meta.dir, "..", "docs"));
  });

  test("without a packaged folder, writes the embedded pages once per version", async () => {
    const home = await scratch();
    const missing = join(await scratch(), "docs");
    const pages = { "README.md": "# Index\n", "mcp.md": "# MCP\n" };
    const folder = await muDocsFolder({ packaged: missing, home, version: "9.9.9", pages });
    expect(folder).toBe(join(home, ".mu", "docs", "9.9.9"));
    expect(await readFile(join(folder as string, "mcp.md"), "utf8")).toBe("# MCP\n");

    await writeFile(join(folder as string, "mcp.md"), "kept");
    const again = await muDocsFolder({ packaged: missing, home, version: "9.9.9", pages });
    expect(again).toBe(folder);
    expect(await readFile(join(folder as string, "mcp.md"), "utf8")).toBe("kept");
  });

  test("concurrent first runs agree on one folder", async () => {
    const home = await scratch();
    const missing = join(await scratch(), "docs");
    const pages = { "README.md": "# Index\n" };
    const folders = await Promise.all(
      Array.from({ length: 4 }, () =>
        muDocsFolder({ packaged: missing, home, version: "1.0.0", pages }),
      ),
    );
    expect(new Set(folders)).toEqual(new Set([join(home, ".mu", "docs", "1.0.0")]));
  });

  test("the embedded copy has every page of the docs folder", async () => {
    const home = await scratch();
    const missing = join(await scratch(), "docs");
    const folder = await muDocsFolder({ packaged: missing, home, version: "0.0.0-test" });
    const index = await readFile(join(folder as string, "README.md"), "utf8");
    expect(index).toContain("# Mu documentation");
    expect(await readFile(join(folder as string, "permissions.md"), "utf8")).toContain(
      "# Permissions",
    );
  });
});
