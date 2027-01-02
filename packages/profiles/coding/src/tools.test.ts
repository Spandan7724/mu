import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AnyTool } from "@mu-agent/core";
import { OutputFiles, OutputSpill } from "./output-file.ts";
import { FileState } from "./state.ts";
import { bashTool } from "./tools/bash.ts";
import {
  checkpointResources,
  editPreviewProbe,
  editTool,
  lsTool,
  readTool,
  resolveInRoot,
  writeTool,
} from "./tools/files.ts";
import { truncateOutput } from "./truncate.ts";

async function scratch(): Promise<string> {
  return mkdtemp(join(tmpdir(), "mu-coding-"));
}

async function outputFiles(): Promise<{ outputs: OutputFiles; dir: string }> {
  const dir = join(await scratch(), "output", "session");
  return { outputs: new OutputFiles(() => ({ write: dir, read: dirname(dir) })), dir };
}

async function noisy(
  _command: string,
  _cwd: string,
  _signal: AbortSignal,
  _timeoutMs: number,
  onOutput?: (text: string, stream: "stdout" | "stderr") => void,
) {
  const text = `${Array.from({ length: 2_000 }, (_, index) => `line ${index + 1}`).join("\n")}\n`;
  onOutput?.(text, "stdout");
  return { stdout: text, stderr: "", exitCode: 0, timedOut: false };
}

const signal = new AbortController().signal;

// Tools are typed by their zod schema; tests drive them through the erased
// AnyTool surface the loop uses.
function run(tool: unknown, args: Record<string, unknown>) {
  return (tool as AnyTool).execute("t1", args, signal);
}

function permissionDetails(tool: unknown, args: Record<string, unknown>) {
  return (tool as AnyTool).permissionDetails?.(args);
}

function textOf(result: { content: { type: string; text?: string }[] }): string {
  return result.content
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join("\n");
}

describe("read", () => {
  test("returns numbered lines and records the read", async () => {
    const root = await scratch();
    await writeFile(join(root, "a.txt"), "first\nsecond\n");
    const state = new FileState();
    const result = await run(readTool({ root, state }), { path: "a.txt" });

    expect(textOf(result)).toContain("1  first");
    expect(textOf(result)).toContain("2  second");
    expect(state.hasRead(join(root, "a.txt"))).toBe(true);
  });

  test("a trailing newline ends the last line instead of adding one", async () => {
    const root = await scratch();
    const read = (path: string) => run(readTool({ root, state: new FileState() }), { path });
    await writeFile(join(root, "ends.txt"), "one\ntwo\n");
    await writeFile(join(root, "open.txt"), "one\ntwo");
    await writeFile(join(root, "blank.txt"), "one\n\n");
    await writeFile(join(root, "crlf.txt"), "one\r\ntwo\r\n");
    await writeFile(join(root, "empty.txt"), "");

    const ends = await read("ends.txt");
    expect(ends.details).toMatchObject({ lines: 2 });
    expect(textOf(ends)).not.toContain("    3");
    expect((await read("open.txt")).details).toMatchObject({ lines: 2 });
    // A blank last line is a real line.
    expect((await read("blank.txt")).details).toMatchObject({ lines: 2 });
    expect((await read("crlf.txt")).details).toMatchObject({ lines: 2 });
    const empty = await read("empty.txt");
    expect(empty.details).toMatchObject({ lines: 0 });
    expect(textOf(empty)).toBe("(empty file)");

    const written = await run(writeTool({ root, state: new FileState() }), {
      path: "new.txt",
      content: "a\nb\n",
    });
    expect(textOf(written)).toContain("(2 lines)");
    await rm(root, { recursive: true, force: true });
  });

  test("offset and limit window the file", async () => {
    const root = await scratch();
    await writeFile(join(root, "a.txt"), "l1\nl2\nl3\nl4\n");
    const result = await run(readTool({ root, state: new FileState() }), {
      path: "a.txt",
      offset: 2,
      limit: 2,
    });
    const text = textOf(result);
    expect(text).toContain("2  l2");
    expect(text).toContain("3  l3");
    expect(text).not.toContain("l4");
    expect(result.details).toMatchObject({
      lines: 4,
      startLine: 2,
      endLine: 3,
      returnedLines: 2,
      truncated: false,
    });
  });

  test("an image comes back as an image the model can see", async () => {
    const root = await scratch();
    const png = new Uint8Array(40);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
    new DataView(png.buffer).setUint32(16, 1280);
    new DataView(png.buffer).setUint32(20, 720);
    await writeFile(join(root, "slide.png"), png);
    const tool = readTool({ root, state: new FileState() }) as AnyTool;
    const read = (acceptsImages: boolean) =>
      tool.execute("t1", { path: "slide.png" }, signal, undefined, undefined, {
        model: "test/model",
        acceptsImages,
      });

    const seen = await read(true);
    expect(seen.isError).toBeUndefined();
    expect(seen.content[1]).toEqual({
      type: "image",
      mimeType: "image/png",
      data: Buffer.from(png).toString("base64"),
    });
    expect(textOf(seen)).toBe("slide.png (PNG · 1280×720 · 40 B)");
    expect(seen.details).toMatchObject({ image: { width: 1280, height: 720, bytes: 40 } });

    const blind = await read(false);
    expect(blind.isError).toBe(true);
    expect(blind.content.some((block) => block.type === "image")).toBe(false);
    expect(textOf(blind)).toContain("cannot see images");
    await rm(root, { recursive: true, force: true });
  });

  test("a large image is scaled down and the model is told the original size", async () => {
    const root = await scratch();
    const raw = new Uint8Array(54 + 3000 * 3 * 1500);
    const view = new DataView(raw.buffer);
    raw.set([0x42, 0x4d]);
    view.setUint32(2, raw.length, true);
    view.setUint32(10, 54, true);
    view.setUint32(14, 40, true);
    view.setInt32(18, 3000, true);
    view.setInt32(22, 1500, true);
    view.setUint16(26, 1, true);
    view.setUint16(28, 24, true);
    await writeFile(join(root, "wide.png"), await new Bun.Image(raw).png().bytes());

    const result = await run(readTool({ root, state: new FileState() }), { path: "wide.png" });
    expect(textOf(result)).toMatch(
      /^wide\.png \(3000×1500 · .+; you see a copy at PNG · 2000×1000 · /,
    );
    expect(result.details).toMatchObject({
      image: { width: 2000, height: 1000, source: { width: 3000, height: 1500 } },
    });
    await rm(root, { recursive: true, force: true });
  });

  test("binary files and PDFs are refused instead of decoded as text", async () => {
    const root = await scratch();
    await writeFile(join(root, "deck.pdf"), "%PDF-1.7\n1 0 obj\n<< >>\nendobj\n");
    await writeFile(join(root, "blob.bin"), new Uint8Array([1, 2, 0, 3]));
    for (const path of ["deck.pdf", "blob.bin"]) {
      const result = await run(readTool({ root, state: new FileState() }), { path });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("render the pages to PNG");
    }
    await rm(root, { recursive: true, force: true });
  });

  test("a missing file is a helpful error, not a throw", async () => {
    const root = await scratch();
    const result = await run(readTool({ root, state: new FileState() }), { path: "nope.txt" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("File not found");
  });

  test("paths outside the session root are rejected", async () => {
    const root = await scratch();
    await expect(
      run(readTool({ root, state: new FileState() }), { path: "../../../etc/passwd" }),
    ).rejects.toThrow("outside the folders this session can reach");
  });

  test("canonical paths cannot escape through a symlink", async () => {
    const root = await scratch();
    const outside = await scratch();
    await writeFile(join(outside, "secret.txt"), "outside secret");
    await symlink(join(outside, "secret.txt"), join(root, "secret.txt"));

    await expect(
      run(readTool({ root, state: new FileState() }), { path: "secret.txt" }),
    ).rejects.toThrow("symbolic link");
  });

  test("an in-root name beginning with two dots remains valid", async () => {
    const root = await scratch();
    await writeFile(join(root, "..notes"), "valid");
    const result = await run(readTool({ root, state: new FileState() }), { path: "..notes" });
    expect(textOf(result)).toContain("valid");
  });
});

describe("folders besides the root", () => {
  test("read, ls, write and edit reach an added folder; anything else stays refused", async () => {
    const root = await scratch();
    const added = await scratch();
    const elsewhere = await scratch();
    await writeFile(join(added, "notes.md"), "one\n");
    await writeFile(join(elsewhere, "private.md"), "no");
    const deps = { root, folders: () => [added], state: new FileState() };

    expect(textOf(await run(readTool(deps), { path: join(added, "notes.md") }))).toContain("one");
    expect(textOf(await run(lsTool(deps), { path: added }))).toContain("notes.md");
    await run(editTool(deps), {
      path: join(added, "notes.md"),
      edits: [{ oldString: "one", newString: "two" }],
    });
    await run(writeTool(deps), { path: join(added, "new", "file.md"), content: "made" });
    expect(await readFile(join(added, "notes.md"), "utf8")).toBe("two\n");
    expect(await readFile(join(added, "new", "file.md"), "utf8")).toBe("made");

    await expect(run(readTool(deps), { path: join(elsewhere, "private.md") })).rejects.toThrow(
      "outside the folders",
    );
    await expect(
      run(writeTool(deps), { path: join(elsewhere, "x.md"), content: "x" }),
    ).rejects.toThrow("outside the folders");
  });

  test("a folder that does not exist yet can be written into", async () => {
    const root = await scratch();
    const parent = await scratch();
    const skills = join(parent, "skills");
    const deps = { root, folders: () => [skills], state: new FileState() };
    await run(writeTool(deps), { path: join(skills, "new-skill", "SKILL.md"), content: "x" });
    expect(await readFile(join(skills, "new-skill", "SKILL.md"), "utf8")).toBe("x");
    await expect(
      run(writeTool(deps), { path: join(parent, "beside.md"), content: "x" }),
    ).rejects.toThrow("outside the folders");
  });

  test("a symlinked folder is followed; a link out of an added folder is not", async () => {
    const root = await scratch();
    const skills = await scratch();
    const real = await scratch();
    const elsewhere = await scratch();
    await writeFile(join(real, "SKILL.md"), "skill body");
    await writeFile(join(elsewhere, "secret.txt"), "secret");
    await symlink(real, join(skills, "linked"));
    await symlink(join(elsewhere, "secret.txt"), join(skills, "secret.txt"));
    const deps = { root, folders: () => [skills, join(skills, "linked")], state: new FileState() };

    expect(
      textOf(await run(readTool(deps), { path: join(skills, "linked", "SKILL.md") })),
    ).toContain("skill body");
    await expect(run(readTool(deps), { path: join(skills, "secret.txt") })).rejects.toThrow(
      "symbolic link",
    );
  });

  test("files in another folder are no checkpoint resource; root files are", async () => {
    const root = await scratch();
    const added = await scratch();
    const reach = { root, folders: () => [added] };
    expect(checkpointResources(reach, "src/a.ts")).toEqual(["src/a.ts"]);
    expect(checkpointResources(reach, join(added, "a.md"))).toEqual([]);
  });
});

describe("write", () => {
  test("write and edit are judged by their root-relative path", async () => {
    const root = await scratch();
    const state = new FileState();
    const write = writeTool({ root, state });
    const edit = editTool({ root, state });
    const edits = [{ oldString: "a", newString: "b" }];
    expect(write.permissionPattern?.({ path: "src/a.ts", content: "" })).toBe("src/a.ts");
    expect(write.permissionPattern?.({ path: join(root, "src", "b.ts"), content: "" })).toBe(
      "src/b.ts",
    );
    expect(edit.permissionPattern?.({ path: "./src/../src/c.ts", edits })).toBe("src/c.ts");
  });

  test("permission preview shows a new file as additions", async () => {
    const root = await scratch();
    const details = await permissionDetails(writeTool({ root, state: new FileState() }), {
      path: "new.txt",
      content: "first\nsecond\n",
    });

    expect(details?.description).toBe("Create new.txt");
    expect(details?.preview?.kind).toBe("diff");
    if (details?.preview?.kind === "diff") {
      expect(details.preview.file.added).toBe(2);
      expect(details.preview.file.removed).toBe(0);
      expect(details.preview.file.hunks).toContain("+first");
      expect(details.preview.file.hunks).toContain("+second");
    }
  });

  test("creates a new file without needing a prior read", async () => {
    const root = await scratch();
    const state = new FileState();
    const result = await run(writeTool({ root, state }), {
      path: "new.txt",
      content: "hello",
    });
    expect(result.isError).toBeFalsy();
    expect(await readFile(join(root, "new.txt"), "utf8")).toBe("hello");
    expect(textOf(result)).toContain("Created");
  });

  test("refuses to overwrite a file that was never read", async () => {
    const root = await scratch();
    await writeFile(join(root, "existing.txt"), "precious");
    const result = await run(writeTool({ root, state: new FileState() }), {
      path: "existing.txt",
      content: "clobbered",
    });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("has not been read");
    expect(await readFile(join(root, "existing.txt"), "utf8")).toBe("precious");
  });

  test("allows the overwrite once the file has been read", async () => {
    const root = await scratch();
    await writeFile(join(root, "existing.txt"), "old");
    const state = new FileState();
    await run(readTool({ root, state }), { path: "existing.txt" });
    const result = await run(writeTool({ root, state }), {
      path: "existing.txt",
      content: "new",
    });
    expect(result.isError).toBeFalsy();
    expect(await readFile(join(root, "existing.txt"), "utf8")).toBe("new");
  });

  test("creates missing parent directories", async () => {
    const root = await scratch();
    await run(writeTool({ root, state: new FileState() }), {
      path: "deep/nested/file.txt",
      content: "x",
    });
    expect(await readFile(join(root, "deep/nested/file.txt"), "utf8")).toBe("x");
  });

  test("refuses a changed file even when its mtime is forced backwards", async () => {
    const root = await scratch();
    const path = join(root, "existing.txt");
    await writeFile(path, "original");
    const state = new FileState();
    await run(readTool({ root, state }), { path: "existing.txt" });
    const before = await stat(path);
    await writeFile(path, "external");
    await utimes(path, before.atime, new Date(before.mtimeMs - 60_000));

    const result = await run(writeTool({ root, state }), {
      path: "existing.txt",
      content: "agent overwrite",
    });
    expect(result.isError).toBe(true);
    expect(await readFile(path, "utf8")).toBe("external");
  });

  test("refuses to recreate a file deleted after it was read", async () => {
    const root = await scratch();
    const path = join(root, "existing.txt");
    await writeFile(path, "original");
    const state = new FileState();
    await run(readTool({ root, state }), { path: "existing.txt" });
    await rm(path);

    const result = await run(writeTool({ root, state }), {
      path: "existing.txt",
      content: "replacement",
    });
    expect(result.isError).toBe(true);
    await expect(readFile(path, "utf8")).rejects.toThrow();
  });
});

describe("edit", () => {
  async function prepared(content: string) {
    const root = await scratch();
    await writeFile(join(root, "code.ts"), content);
    const state = new FileState();
    await run(readTool({ root, state }), { path: "code.ts" });
    return { root, state };
  }

  test("a missed oldString names where it nearly matched, and still changes nothing", async () => {
    const source = [
      "function f() {",
      "    if (ready) {",
      "        start();",
      "    }",
      "}",
      "",
    ].join("\n");
    const miss = async (oldString: string) => {
      const { root, state } = await prepared(source);
      const result = await run(editTool({ root, state }), {
        path: "code.ts",
        edits: [
          { oldString: "function f() {", newString: "function g() {" },
          { oldString, newString: "x" },
        ],
      });
      expect(result.isError).toBe(true);
      expect(await readFile(join(root, "code.ts"), "utf8")).toBe(source);
      return textOf(result);
    };

    expect(await miss("      if (ready) {\n        start();")).toBe(
      "edits[1]: oldString was not found in code.ts. The text must match exactly, including whitespace and indentation. Line 2 matches except for indentation (4 spaces in the file, 6 spaces in oldString).",
    );
    expect(await miss("    if (ready) {\n        begin();")).toContain(
      'At line 2 it matches until line 3, where the file has "start();".',
    );
    expect(await miss("    if  (ready) {")).toContain(
      "Line 2 matches except for spacing within the line.",
    );
    expect(await miss("    if (done) {")).toContain(
      'Its first line, "if (done) {", does not appear in the file even ignoring whitespace.',
    );
    const twice = await miss("}\n}\n}");
    expect(twice).toContain(
      "Line 4 matches except for indentation (4 spaces in the file, no indentation in oldString).",
    );
    expect(twice).toContain("At line 5 the file ends before oldString does.");
  });

  test("replaces a unique string", async () => {
    const { root, state } = await prepared("const a = 1;\nconst b = 2;\n");
    const result = await run(editTool({ root, state }), {
      path: "code.ts",
      oldString: "const a = 1;",
      newString: "const a = 42;",
    });
    expect(result.isError).toBeFalsy();
    expect(await readFile(join(root, "code.ts"), "utf8")).toContain("const a = 42;");
  });

  test("permission preview shows the proposed replacement before execution", async () => {
    const { root, state } = await prepared("const a = 1;\nconst b = 2;\n");
    const details = await permissionDetails(editTool({ root, state }), {
      path: "code.ts",
      oldString: "const a = 1;",
      newString: "const a = 42;",
    });

    expect(details?.description).toBe("Edit code.ts");
    expect(details?.preview?.kind).toBe("diff");
    if (details?.preview?.kind === "diff") {
      expect(details.preview.file.hunks).toContain("-const a = 1;");
      expect(details.preview.file.hunks).toContain("+const a = 42;");
      expect(await readFile(join(root, "code.ts"), "utf8")).toContain("const a = 1;");
    }
  });

  test("refuses an ambiguous match and says how many there were", async () => {
    const { root, state } = await prepared("x();\nx();\n");
    const result = await run(editTool({ root, state }), {
      path: "code.ts",
      oldString: "x();",
      newString: "y();",
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("appears 2 times");
    expect(await readFile(join(root, "code.ts"), "utf8")).toBe("x();\nx();\n");
  });

  test("replaceAll edits every occurrence", async () => {
    const { root, state } = await prepared("x();\nx();\n");
    const result = await run(editTool({ root, state }), {
      path: "code.ts",
      oldString: "x();",
      newString: "y();",
      replaceAll: true,
    });
    expect(result.isError).toBeFalsy();
    expect(await readFile(join(root, "code.ts"), "utf8")).toBe("y();\ny();\n");
  });

  test("writes $-sequences in newString literally instead of expanding them", async () => {
    const { root, state } = await prepared("const price = compute();\n");
    const result = await run(editTool({ root, state }), {
      path: "code.ts",
      oldString: "compute()",
      newString: "compute($&, $`, $', $$, $1)",
    });
    expect(result.isError).toBeFalsy();
    expect(await readFile(join(root, "code.ts"), "utf8")).toBe(
      "const price = compute($&, $`, $', $$, $1);\n",
    );
  });

  test("permission preview keeps $-sequences literal too", async () => {
    const { root, state } = await prepared("const price = compute();\n");
    const details = await permissionDetails(editTool({ root, state }), {
      path: "code.ts",
      oldString: "compute()",
      newString: "compute($&)",
    });
    expect(details?.preview?.kind).toBe("diff");
    if (details?.preview?.kind === "diff") {
      expect(details.preview.file.hunks).toContain("+const price = compute($&);");
    }
  });

  test("replaceAll keeps $-sequences literal in every occurrence", async () => {
    const { root, state } = await prepared("a();\na();\n");
    const result = await run(editTool({ root, state }), {
      path: "code.ts",
      oldString: "a()",
      newString: "b($&)",
      replaceAll: true,
    });
    expect(result.isError).toBeFalsy();
    expect(await readFile(join(root, "code.ts"), "utf8")).toBe("b($&);\nb($&);\n");
  });

  test("a missing oldString explains the exact-match requirement", async () => {
    const { root, state } = await prepared("const a = 1;\n");
    const result = await run(editTool({ root, state }), {
      path: "code.ts",
      oldString: "const  a = 1;",
      newString: "z",
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("must match exactly");
  });

  test("unique edits without read do not authorize overwrites or replaceAll", async () => {
    const root = await scratch();
    const path = "code.ts";
    const state = new FileState();
    await writeFile(join(root, path), "a b b");
    const edit = editTool({ root, state });
    expect((await run(edit, { path, oldString: "b", newString: "x" })).isError).toBe(true);
    expect((await run(edit, { path, oldString: "a", newString: "x" })).isError).toBeFalsy();
    expect((await run(writeTool({ root, state }), { path, content: "overwrite" })).isError).toBe(
      true,
    );
    expect(
      (await run(edit, { path, oldString: "b", newString: "x", replaceAll: true })).isError,
    ).toBe(true);
    expect(await readFile(join(root, path), "utf8")).toBe("x b b");
    expect(state.hasRead(join(root, path))).toBe(false);
  });

  test("overlapping matches are ambiguous even when only one replacement fits", async () => {
    const root = await scratch();
    await writeFile(join(root, "code.ts"), "ababa");
    const result = await run(editTool({ root, state: new FileState() }), {
      path: "code.ts",
      oldString: "aba",
      newString: "x",
    });
    expect(result.isError).toBe(true);
    expect(await readFile(join(root, "code.ts"), "utf8")).toBe("ababa");
  });

  test("editing binary content without a read is refused", async () => {
    const root = await scratch();
    await writeFile(join(root, "code.ts"), "a\0");
    const result = await run(editTool({ root, state: new FileState() }), {
      path: "code.ts",
      oldString: "a",
      newString: "b",
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("UTF-8 text");
  });

  test("identical old and new strings are rejected", async () => {
    const { root, state } = await prepared("a");
    const result = await run(editTool({ root, state }), {
      path: "code.ts",
      oldString: "a",
      newString: "a",
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("identical");
  });

  test("a file changed behind the agent's back must be re-read", async () => {
    const { root, state } = await prepared("original\n");
    await Bun.sleep(10);
    await writeFile(join(root, "code.ts"), "changed by someone else\n");

    const result = await run(editTool({ root, state }), {
      path: "code.ts",
      oldString: "changed",
      newString: "x",
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("changed on disk");
  });

  test("applies several edits in one call", async () => {
    const { root, state } = await prepared("const a = 1;\nconst b = 2;\nconst c = 3;\n");
    const result = await run(editTool({ root, state }), {
      path: "code.ts",
      edits: [
        { oldString: "const a = 1;", newString: "const a = 10;" },
        { oldString: "const c = 3;", newString: "const c = 30;" },
      ],
    });
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain("2 replacements");
    expect(await readFile(join(root, "code.ts"), "utf8")).toBe(
      "const a = 10;\nconst b = 2;\nconst c = 30;\n",
    );
  });

  test("reports where each replacement landed, in file order and in both versions", async () => {
    // The second edit grows by a line, so later old and new numbers diverge.
    const { root, state } = await prepared("one\ntwo\nthree\nfour\nfive\n");
    const result = await run(editTool({ root, state }), {
      path: "code.ts",
      edits: [
        { oldString: "four", newString: "FOUR" },
        { oldString: "two", newString: "TWO\nEXTRA" },
      ],
    });
    expect(result.isError).toBeFalsy();
    expect((result.details as { hunks: unknown }).hunks).toEqual([
      { edit: 1, oldLine: 2, newLine: 2 },
      { edit: 0, oldLine: 4, newLine: 5 },
    ]);
  });

  test("replaceAll reports a position per occurrence, not per edit", async () => {
    const { root, state } = await prepared("x();\nkeep\nx();\n");
    const result = await run(editTool({ root, state }), {
      path: "code.ts",
      oldString: "x();",
      newString: "y();",
      replaceAll: true,
    });
    expect(result.isError).toBeFalsy();
    expect((result.details as { hunks: unknown }).hunks).toEqual([
      { edit: 0, oldLine: 1, newLine: 1 },
      { edit: 0, oldLine: 3, newLine: 3 },
    ]);
  });

  test("matches every edit against the original file, not against earlier edits", async () => {
    // Applied incrementally, the first edit would make "b" ambiguous for the second.
    const { root, state } = await prepared("a\nb\n");
    const result = await run(editTool({ root, state }), {
      path: "code.ts",
      edits: [
        { oldString: "a", newString: "b" },
        { oldString: "b", newString: "c" },
      ],
    });
    expect(result.isError).toBeFalsy();
    expect(await readFile(join(root, "code.ts"), "utf8")).toBe("b\nc\n");
  });

  test("rejects overlapping edits and names both", async () => {
    const { root, state } = await prepared("hello world\n");
    const result = await run(editTool({ root, state }), {
      path: "code.ts",
      edits: [
        { oldString: "hello world", newString: "x" },
        { oldString: "world", newString: "y" },
      ],
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("edits[0] and edits[1] overlap");
    expect(await readFile(join(root, "code.ts"), "utf8")).toBe("hello world\n");
  });

  test("one failing edit aborts the whole call and names the index", async () => {
    const { root, state } = await prepared("a\nb\n");
    const result = await run(editTool({ root, state }), {
      path: "code.ts",
      edits: [
        { oldString: "a", newString: "z" },
        { oldString: "not present", newString: "y" },
      ],
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("edits[1]");
    expect(await readFile(join(root, "code.ts"), "utf8")).toBe("a\nb\n");
  });

  test("replaceAll applies per edit", async () => {
    const { root, state } = await prepared("x();\nx();\nkeep\n");
    const result = await run(editTool({ root, state }), {
      path: "code.ts",
      edits: [
        { oldString: "x()", newString: "y()", replaceAll: true },
        { oldString: "keep", newString: "kept" },
      ],
    });
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain("3 replacements");
    expect(await readFile(join(root, "code.ts"), "utf8")).toBe("y();\ny();\nkept\n");
  });

  test("the preview shows every edit in one diff", async () => {
    const { root, state } = await prepared("const a = 1;\nconst b = 2;\n");
    const details = await permissionDetails(editTool({ root, state }), {
      path: "code.ts",
      edits: [
        { oldString: "const a = 1;", newString: "const a = 10;" },
        { oldString: "const b = 2;", newString: "const b = 20;" },
      ],
    });
    expect(details?.preview?.kind).toBe("diff");
    if (details?.preview?.kind === "diff") {
      expect(details.preview.file.hunks).toContain("+const a = 10;");
      expect(details.preview.file.hunks).toContain("+const b = 20;");
    }
  });

  test("accepts a single flat edit, the shape most models reach for", async () => {
    const { root, state } = await prepared("const a = 1;\n");
    const result = await run(editTool({ root, state }), {
      path: "code.ts",
      oldString: "const a = 1;",
      newString: "const a = 2;",
    });
    expect(result.isError).toBeFalsy();
    expect(await readFile(join(root, "code.ts"), "utf8")).toBe("const a = 2;\n");
  });

  test("accepts edits sent as a JSON string", async () => {
    const { root, state } = await prepared("const a = 1;\n");
    const result = await run(editTool({ root, state }), {
      path: "code.ts",
      edits: JSON.stringify([{ oldString: "const a = 1;", newString: "const a = 3;" }]),
    });
    expect(result.isError).toBeFalsy();
    expect(await readFile(join(root, "code.ts"), "utf8")).toBe("const a = 3;\n");
  });

  test("a flat edit sent alongside edits[] is an extra edit, not a discarded one", async () => {
    const { root, state } = await prepared("p\nq\n");
    const result = await run(editTool({ root, state }), {
      path: "code.ts",
      edits: [{ oldString: "p", newString: "P" }],
      oldString: "q",
      newString: "Q",
    });
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain("2 replacements");
    expect(await readFile(join(root, "code.ts"), "utf8")).toBe("P\nQ\n");
  });

  test("an incomplete flat edit is reported against the shape the tool documents", async () => {
    const { root, state } = await prepared("p\n");
    const result = await run(editTool({ root, state }), { path: "code.ts", oldString: "p" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("edits");
    expect(textOf(result)).not.toContain("edits.0.newString");
  });

  test("duplicate edits are named as duplicates rather than as an overlap", async () => {
    const { root, state } = await prepared("foo\n");
    const result = await run(editTool({ root, state }), {
      path: "code.ts",
      edits: [
        { oldString: "foo", newString: "a" },
        { oldString: "foo", newString: "b" },
      ],
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("match the same text");
    expect(await readFile(join(root, "code.ts"), "utf8")).toBe("foo\n");
  });

  test("edits a CRLF file when oldString comes back with bare newlines", async () => {
    const { root, state } = await prepared("line1\r\nline2\r\nline3\r\n");
    const result = await run(editTool({ root, state }), {
      path: "code.ts",
      edits: [{ oldString: "line1\nline2", newString: "changed1\nchanged2" }],
    });
    expect(result.isError).toBeFalsy();
    expect(await readFile(join(root, "code.ts"), "utf8")).toBe("changed1\r\nchanged2\r\nline3\r\n");
  });

  test("leaves an LF file alone when oldString arrives with CRLF", async () => {
    const { root, state } = await prepared("line1\nline2\nline3\n");
    const result = await run(editTool({ root, state }), {
      path: "code.ts",
      edits: [{ oldString: "line1\r\nline2", newString: "changed1\r\nchanged2" }],
    });
    expect(result.isError).toBeFalsy();
    expect(await readFile(join(root, "code.ts"), "utf8")).toBe("changed1\nchanged2\nline3\n");
  });

  test("inserted lines follow the file's line endings", async () => {
    const { root, state } = await prepared("a\r\nb\r\n");
    const result = await run(editTool({ root, state }), {
      path: "code.ts",
      edits: [{ oldString: "a", newString: "one\ntwo" }],
    });
    expect(result.isError).toBeFalsy();
    expect(await readFile(join(root, "code.ts"), "utf8")).toBe("one\r\ntwo\r\nb\r\n");
  });

  test("edits a file that starts with a byte order mark and keeps it", async () => {
    const { root, state } = await prepared("\uFEFFconst a = 1;\n");
    const result = await run(editTool({ root, state }), {
      path: "code.ts",
      edits: [{ oldString: "const a = 1;", newString: "const a = 2;" }],
    });
    expect(result.isError).toBeFalsy();
    expect(await readFile(join(root, "code.ts"), "utf8")).toBe("\uFEFFconst a = 2;\n");
  });
});

describe("edit preview probe", () => {
  test("counts matches the way edit does and follows file changes", async () => {
    const root = await scratch();
    await writeFile(join(root, "crlf.ts"), "one\r\ntwo\r\none\r\n");
    const probe = editPreviewProbe(root);

    expect(probe.exists("crlf.ts")).toBe(true);
    expect(probe.exists("missing.ts")).toBe(false);
    expect(probe.occurrences("crlf.ts", "one")).toBe(2);
    // A model usually sends LF for a CRLF file; edit adapts, so the probe does too.
    expect(probe.occurrences("crlf.ts", "one\ntwo")).toBe(1);
    expect(probe.occurrences("crlf.ts", "three")).toBe(0);
    expect(probe.occurrences("missing.ts", "one")).toBeUndefined();
    expect(probe.occurrences("../outside.ts", "one")).toBeUndefined();

    await writeFile(join(root, "crlf.ts"), "one\r\n");
    const later = new Date(Date.now() + 5_000);
    await utimes(join(root, "crlf.ts"), later, later);
    expect(probe.occurrences("crlf.ts", "one")).toBe(1);
    await rm(root, { recursive: true, force: true });
  });

  test("the edit preview probe reads a file once per version, whatever the edit text", async () => {
    const root = await scratch();
    const path = join(root, "a.ts");
    await writeFile(path, "alpha beta");
    const stamp = new Date(Date.now() - 60_000);
    await utimes(path, stamp, stamp);
    const probe = editPreviewProbe(root);
    expect(probe.occurrences("a.ts", "alpha")).toBe(1);

    // Same size and mtime: the probe answers from the text it already holds.
    await writeFile(path, "gamma beta");
    await utimes(path, stamp, stamp);
    expect(probe.occurrences("a.ts", "beta")).toBe(1);
    expect(probe.occurrences("a.ts", "gamma")).toBe(0);
    await rm(root, { recursive: true, force: true });
  });
});

describe("ls", () => {
  async function tree() {
    const root = await scratch();
    await mkdir(join(root, "src"), { recursive: true });
    await mkdir(join(root, "node_modules/pkg"), { recursive: true });
    await writeFile(join(root, "src/index.ts"), "export const answer = 42;\n");
    await writeFile(join(root, "src/util.ts"), "export function help() {}\n");
    await writeFile(join(root, "readme.md"), "# hi\n");
    await writeFile(join(root, "node_modules/pkg/index.ts"), "export const answer = 0;\n");
    return root;
  }

  test("ls marks directories", async () => {
    const root = await tree();
    const result = await run(lsTool({ root, state: new FileState() }), {});
    const text = textOf(result);
    expect(text).toContain("src/");
    expect(text).toContain("readme.md");
  });

  test("does not follow a directory symlink outside the root", async () => {
    const root = await tree();
    const outside = await scratch();
    await writeFile(join(outside, "secret.ts"), "export const externalSecret = 1;\n");
    await symlink(outside, join(root, "linked"));

    await expect(run(lsTool({ root, state: new FileState() }), { path: "linked" })).rejects.toThrow(
      "symbolic link",
    );
  });
});

describe("bash", () => {
  function fakeSpawn(
    result: Partial<{ stdout: string; stderr: string; exitCode: number | null; timedOut: boolean }>,
  ) {
    return async () => ({
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      exitCode: result.exitCode ?? 0,
      timedOut: result.timedOut ?? false,
    });
  }

  test("returns stdout on success", async () => {
    const tool = bashTool({ root: "/tmp", spawn: fakeSpawn({ stdout: "hello\n" }) });
    const result = await run(tool, { command: "echo hello" });
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain("hello");
  });

  test("streams stdout and stderr before returning the final result", async () => {
    const updates: string[] = [];
    const tool = bashTool({
      root: "/tmp",
      spawn: async (_command, _cwd, _signal, _timeoutMs, onOutput) => {
        onOutput?.("first\n", "stdout");
        await Bun.sleep(1);
        onOutput?.("warning\n", "stderr");
        return {
          stdout: "first\n",
          stderr: "warning\n",
          exitCode: 0,
          timedOut: false,
        };
      },
    }) as AnyTool;

    const result = await tool.execute("t1", { command: "stream" }, signal, (partial) => {
      updates.push(
        partial
          .filter((block) => block.type === "text")
          .map((block) => block.text)
          .join(""),
      );
    });

    expect(updates.join("")).toContain("first");
    expect(updates.join("")).toContain("[stderr]\nwarning");
    expect(textOf(result)).toContain("warning");
    expect((result.details as { durationMs?: number }).durationMs).toBeNumber();
  });

  test("a non-zero exit is an error result carrying the code", async () => {
    const tool = bashTool({
      root: "/tmp",
      spawn: fakeSpawn({ stderr: "boom", exitCode: 2 }),
    });
    const result = await run(tool, { command: "false" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("exit code 2");
    expect(textOf(result)).toContain("boom");
  });

  test("ripgrep exit code 1 is a successful no-match result", async () => {
    const tool = bashTool({ root: "/tmp", spawn: fakeSpawn({ exitCode: 1 }) });
    const result = await run(tool, { command: "rg -n -e 'grepTool' packages" });
    expect(result.isError).toBe(false);
    expect(textOf(result)).toBe("No matches");
    expect(result.details).toMatchObject({ exitCode: 1, noMatches: true });
  });

  test("compound commands keep ordinary exit-code semantics", async () => {
    const tool = bashTool({ root: "/tmp", spawn: fakeSpawn({ exitCode: 1 }) });
    const result = await run(tool, { command: "rg missing packages; false" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("exit code 1");
  });

  test("a timeout is reported as such", async () => {
    const tool = bashTool({
      root: "/tmp",
      spawn: fakeSpawn({ stdout: "partial", timedOut: true, exitCode: null }),
    });
    const result = await run(tool, { command: "sleep 999" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("timed out");
  });

  test("really runs a command against the shell", async () => {
    const root = await scratch();
    const result = await run(bashTool({ root }), { command: "echo integration && pwd" });
    expect(textOf(result)).toContain("integration");
  });

  test("bounds foreground output before the process exits", async () => {
    if (process.platform === "win32") return;
    const root = await scratch();
    const result = await run(bashTool({ root }), {
      command: "printf 'x%.0s' {1..100000}",
    });
    expect(textOf(result)).toContain("bytes omitted");
    expect(textOf(result).length).toBeLessThan(40_000);
  });

  test("saves the full output to a file when the middle is dropped", async () => {
    if (process.platform === "win32") return;
    const root = await scratch();
    const { outputs, dir } = await outputFiles();
    try {
      const result = await run(bashTool({ root, outputs }), {
        command:
          "for i in $(seq 1 3000); do echo \"line $i\"; if [ $i = 1500 ]; then echo 'error: middle'; fi; done",
      });
      const text = textOf(result);
      expect(result.isError).toBe(false);
      expect(text).not.toContain("error: middle");
      const file = (result.details as { outputFile?: string }).outputFile ?? "";
      expect(text).toContain(file);
      expect(text).toContain("3001 lines");
      const saved = await readFile(file, "utf8");
      expect(saved.includes("line 1500\nerror: middle\nline 1501")).toBe(true);
      expect(saved.split("\n")).toHaveLength(3002);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("short output saves no file", async () => {
    const root = await scratch();
    const { outputs, dir } = await outputFiles();
    const result = await run(bashTool({ root, outputs }), { command: "echo small" });
    expect(result.details).not.toHaveProperty("outputFile");
    expect(await stat(dir).catch(() => undefined)).toBeUndefined();
  });

  test("output dropped from one stream only still saves the file", async () => {
    const { outputs, dir } = await outputFiles();
    try {
      const tool = bashTool({
        root: "/tmp",
        outputs,
        spawn: async (_command, _cwd, _signal, _timeoutMs, onOutput) => {
          onOutput?.(`${"x".repeat(20_000)}\n`, "stdout");
          return {
            stdout: "x… [4000 bytes omitted] …x",
            stderr: "",
            exitCode: 0,
            timedOut: false,
            truncated: true,
          };
        },
      });
      const result = await run(tool, { command: "noisy" });
      const file = (result.details as { outputFile?: string }).outputFile ?? "";
      expect(textOf(result)).toContain(file);
      expect((await readFile(file, "utf8")).length).toBe(20_001);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("saved output is plain text", async () => {
    const { outputs, dir } = await outputFiles();
    const spill = new OutputSpill(outputs);
    try {
      spill.append("\u001b[31mred");
      spill.append("\u001b[0m\nprogress 10%\rprogress 100%\n");
      expect(await spill.finish(true).then((file) => readFile(file ?? "", "utf8"))).toBe(
        "red\nprogress 100%\n",
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("the session's output folder is created private; without one no file is kept", async () => {
    const { outputs, dir } = await outputFiles();
    const file = await outputs.create();
    expect(file).toStartWith(dir);
    if (process.platform !== "win32") expect((await stat(dir)).mode & 0o777).toBe(0o700);

    const result = await run(bashTool({ root: "/tmp", outputs: new OutputFiles(), spawn: noisy }), {
      command: "noisy",
    });
    expect(result.details).not.toHaveProperty("outputFile");
    expect(textOf(result)).toContain("Narrow the request");
  });

  test("escalates timeout termination when a process ignores SIGTERM", async () => {
    if (process.platform === "win32") return;
    const root = await scratch();
    const started = Date.now();
    const result = await run(bashTool({ root }), {
      command: "trap '' TERM; while :; do sleep 1; done",
      timeoutMs: 50,
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("timed out");
    expect(Date.now() - started).toBeLessThan(3_000);
  });
});

describe("truncation", () => {
  test("short output is untouched", () => {
    expect(truncateOutput("small").truncated).toBe(false);
  });

  test("long output keeps head and tail and says what was dropped", () => {
    const lines = Array.from({ length: 5000 }, (_, i) => `line ${i}`).join("\n");
    const result = truncateOutput(lines);
    expect(result.truncated).toBe(true);
    expect(result.text).toContain("line 0");
    expect(result.text).toContain("line 4999");
    expect(result.text).toContain("lines omitted");
  });

  test("a single enormous line is truncated by characters", () => {
    const result = truncateOutput("x".repeat(100_000));
    expect(result.truncated).toBe(true);
    expect(result.text).toContain("characters omitted");
  });

  test("read applies truncation with a notice", async () => {
    const root = await scratch();
    await writeFile(
      join(root, "big.txt"),
      Array.from({ length: 4000 }, (_, i) => `line ${i}`).join("\n"),
    );
    const result = await run(readTool({ root, state: new FileState() }), { path: "big.txt" });
    expect(textOf(result)).toContain("output truncated");
    expect(result.details).toMatchObject({ lines: 4000, truncated: true });
  });
});

describe("resolveInRoot", () => {
  test("keeps relative paths inside the root", () => {
    expect(resolveInRoot("/base", "sub/file.ts")).toBe("/base/sub/file.ts");
  });

  test("rejects traversal", () => {
    expect(() => resolveInRoot("/base", "../outside")).toThrow("escapes");
  });
});
