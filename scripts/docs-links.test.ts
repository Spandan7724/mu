import { expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { anchors, brokenLinks, githubSlug } from "./docs-links.ts";

test("slugs follow GitHub's anchor rules", () => {
  expect(githubSlug("Fork a conversation")).toBe("fork-a-conversation");
  expect(githubSlug("`task`")).toBe("task");
  expect(githubSlug("Inception Labs")).toBe("inception-labs");
  expect(githubSlug("1. Install Mu")).toBe("1-install-mu");
  expect(githubSlug("OpenAI with an API key or a ChatGPT plan")).toBe(
    "openai-with-an-api-key-or-a-chatgpt-plan",
  );
  expect([...anchors("# A\n## Setup\n## Setup\n```md\n# Not a heading\n```\n")]).toEqual([
    "a",
    "setup",
    "setup-1",
  ]);
});

test("reports missing files and anchors, not external links or code", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mu-links-"));
  await writeFile(join(dir, "target.md"), "# Target\n\n## Write rules\n");
  await writeFile(
    join(dir, "page.md"),
    [
      "[ok](target.md#write-rules) [web](https://example.com) [self](#page)",
      "[gone](missing.md) [bad](target.md#nope)",
      "`[code](nowhere.md)`",
      "```md",
      "[fenced](nowhere.md)",
      "```",
      "# Page",
    ].join("\n"),
  );
  expect(brokenLinks(join(dir, "page.md"))).toEqual([
    "missing.md: no such file",
    "target.md#nope: no heading with that anchor",
  ]);
});
