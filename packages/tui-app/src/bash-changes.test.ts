import { describe, expect, test } from "bun:test";
import type { ToolResultMessage } from "@mu-agent/core";
import { stringWidth } from "@mu-agent/tui";
import { codingRenderers, RendererRegistry, type ToolRenderInfo } from "./registry.ts";
import { stripAnsi } from "./style.ts";

const registry = new RendererRegistry();
registry.registerAll(codingRenderers);
const ctx = { width: 80, depth: "none" as const };

const SCRIPT = `python3 - <<'EOF'
import pathlib
p = pathlib.Path("src/a.ts"); p.write_text(p.read_text().replace("old", "new"))
EOF`;

const changedFiles = [
  {
    path: "src/a.ts",
    added: 1,
    removed: 1,
    hunks: [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -3 +3 @@",
      "-const value = old;",
      "+const value = new;",
    ],
  },
  { path: "src/b.ts", added: 2, removed: 0, hunks: [], hunksOmitted: true },
];

function bash(
  command: string,
  output: string,
  details: Record<string, unknown>,
  expanded = false,
): ToolRenderInfo {
  const result: ToolResultMessage = {
    role: "toolResult",
    toolCallId: "b1",
    toolName: "bash",
    content: [{ type: "text", text: output }],
    details: { command, durationMs: 120, ...details },
    isError: details.exitCode !== 0,
    timestamp: 1,
  };
  return { toolName: "bash", args: { command }, result, expanded };
}

const render = (info: ToolRenderInfo) => registry.render(info, ctx).map(stripAnsi);
const note = "\n\n[changed 2 files: src/a.ts (+1 -1), src/b.ts (+2 -0)]";

describe("a bash command that changed files", () => {
  test("measured changes take precedence over the command prefix", () => {
    const info = bash(`rg old src && ${SCRIPT}`, `done${note}`, { exitCode: 0, changedFiles });
    expect(registry.work([info])).toMatchObject([{ did: "edited" }]);
    expect(render(info)).toEqual(["    Edited 2 files +3 −1"]);
  });

  test("user shell commands keep the command and totals on the row", () => {
    const command = `bunx biome format --write ${"packages/very/long/path/".repeat(4)}`;
    const info = bash(command, `ok${note}`, { exitCode: 0, changedFiles });
    info.args = { command, userShell: true };
    expect(registry.activityKind(info)).toBeUndefined();
    const [header = ""] = render(info);
    expect(header).toEndWith("· 2 files +3 −1");
    expect(stringWidth(header)).toBeLessThanOrEqual(ctx.width);
  });

  test("a failed command still shows what it changed", () => {
    const [header] = render(bash(SCRIPT, `AssertionError${note}`, { exitCode: 1, changedFiles }));
    expect(header).toBe("    Edited 2 files +3 −1, 1 failed");
  });

  test("expanded, it shows the script and its output before the file diffs", () => {
    const lines = render(bash(SCRIPT, `done${note}`, { exitCode: 0, changedFiles }, true));
    expect(lines[0]?.trim()).toBe("Edited 2 files +3 −1");
    const command = lines.findIndex((line) => line.includes("ran python3"));
    const output = lines.findIndex((line) => line.trim() === "done");
    const firstDiff = lines.findIndex((line) => line.trim() === "src/a.ts · +1 −1");
    expect(command).toBeGreaterThan(0);
    expect(output).toBeGreaterThan(command);
    expect(firstDiff).toBeGreaterThan(output);
    expect(lines.slice(firstDiff).map((line) => line.trim())).toEqual([
      "src/a.ts · +1 −1",
      "3 − const value = old;",
      "3 + const value = new;",
      "src/b.ts · +2 −0",
      "diff too large to keep in the session",
    ]);
    expect(lines.join("\n")).not.toContain("[changed");
  });

  test("collapsed output leaves out the model's note", () => {
    const lines = render(bash("make", `built${note}`, { exitCode: 0, changedFiles }));
    expect(lines.join("\n")).not.toContain("[changed");
  });

  test("a command that changed nothing renders as before", () => {
    const lines = render(bash("bun test", "1 pass", { exitCode: 0 }));
    expect(lines[0]).toBe("    ran bun test · ✓ 120ms");
  });

  test("edit groups count distinct files including changes left by failed commands", () => {
    const summary = registry.activitySummary(
      [
        bash(SCRIPT, `done${note}`, { exitCode: 1, changedFiles }),
        bash("fmt", "ok", {
          exitCode: 0,
          changedFiles: [{ path: "src/a.ts", added: 1, removed: 1, hunks: [] }],
        }),
      ],
      "none",
    );
    expect(stripAnsi(summary)).toBe("Edited 2 files +4 −2, 1 failed");
  });
});

describe("a bash command whose full output was saved", () => {
  const file = "/tmp/mu-output-1000/bash-20261204-171102-9468bc41.log";
  const output = `line 1\n\n… [2001 lines omitted] …\n\nline 4001\n\n[output truncated: the middle was dropped. The full output (4001 lines) is saved at ${file}; search it with rg -n or read the line ranges you need rather than rerunning the command.]`;
  const details = { exitCode: 0, outputFile: file, outputLines: 4001, outputBytes: 52_000 };

  test("expanded, it ends with where the output is, and the model's note is gone", () => {
    const lines = render(bash("bun test", output, details, true));
    expect(lines.join("\n")).not.toContain("the middle was dropped");
    expect(lines.slice(-2)).toEqual([
      "    … full output (4,001 lines · 51 KB) saved to",
      `    ${file}`,
    ]);
  });

  test("the path shares the row when it fits", () => {
    const lines = registry
      .render(bash("bun test", output, details, true), { ...ctx, width: 160 })
      .map(stripAnsi);
    expect(lines.at(-1)).toBe(`    … full output (4,001 lines · 51 KB) saved to ${file}`);
  });

  test("collapsed, it shows neither", () => {
    const text = render(bash("bun test", output, details)).join("\n");
    expect(text).not.toContain("saved to");
    expect(text).not.toContain("the middle was dropped");
  });
});

describe("expanded output", () => {
  test("a blank line stays blank; only empty output says so", () => {
    const lines = render(bash("make", "built\n\n[exit code 2]", { exitCode: 2 }, true));
    expect(lines.slice(1)).toEqual(["    built", "", "    [exit code 2]"]);
    expect(render(bash("true", "", { exitCode: 0 }, true)).slice(1)).toEqual(["    (no output)"]);
  });
});
