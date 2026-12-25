import { describe, expect, test } from "bun:test";
import { codingRenderers, RendererRegistry, type ToolRenderInfo } from "./registry.ts";
import { describeWork, type StepWork } from "./step-work.ts";
import { stripAnsi, styleUncolored } from "./style.ts";

const say = (...work: StepWork[]) => stripAnsi(describeWork(work, "truecolor"));
const file = (did: string, ...names: string[]): StepWork => ({ did, what: "file", names });
const search: StepWork = { did: "explored", alone: "made", what: "search", plural: "searches" };
const command: StepWork = { did: "ran", what: "command" };

describe("what a step did, in words", () => {
  test("reads in one order whatever order the calls ran in", () => {
    const edit = { ...file("edited", "a.ts"), lines: { added: 27, removed: 12 } };
    expect(say(command, search, file("explored", "b.ts"), edit)).toBe(
      "edited 1 file +27 −12, explored 1 file, 1 search, ran 1 command",
    );
  });

  test("a named file counts once, unnamed ones each count", () => {
    expect(say(file("explored", "a.ts"), file("explored", "a.ts", "b.ts"))).toBe(
      "explored 2 files",
    );
    expect(say(file("explored", ""), file("explored", ""))).toBe("explored 2 files");
  });

  test("searches alone are made, not explored", () => {
    expect(say(search, search)).toBe("made 2 searches");
    expect(say(search, file("explored", "a.ts"))).toBe("explored 1 file, 1 search");
  });

  test("work the order does not list follows it", () => {
    expect(say({ did: "ran", what: "subagent" }, command, { did: "visited", what: "page" })).toBe(
      "ran 1 command, 1 subagent, visited 1 page",
    );
  });
});

describe("coding calls in a step", () => {
  const call = (toolName: string, args: unknown, details: unknown = {}, isError = false) =>
    ({
      toolName,
      args,
      result: {
        role: "toolResult",
        toolCallId: "c",
        toolName,
        content: [],
        details,
        isError,
        timestamp: 1,
      },
    }) as ToolRenderInfo;
  const registry = new RendererRegistry();
  registry.registerAll(codingRenderers);
  registry.setCommandReader((source) =>
    source.startsWith("cat ") ? { files: source.slice(4).split(" "), search: false } : undefined,
  );
  const summary = (...infos: ToolRenderInfo[]) =>
    stripAnsi(registry.activitySummary(infos, "truecolor", 200));

  test("a shell read of a file is the same file the read tool opened", () => {
    expect(
      summary(
        call("read", { path: "a.ts" }),
        call("bash", { command: "cat a.ts b.ts" }),
        call("bash", { command: "bun test" }, { exitCode: 1 }, true),
      ),
    ).toBe("Explored 2 files, ran 1 command, 1 failed");
  });

  test("a check adds nothing beside other work, and speaks for itself alone", () => {
    const check = call("task_output", { taskId: "t1" }, { status: "running" });
    expect(summary(call("bash", { command: "make" }), check)).toBe("Ran 1 command");
    expect(summary(check, check)).toStartWith("checked t1 ×2");
  });

  test("background work keeps a row of its own", () => {
    const done = call("bash", { command: "make" }, { background: true, taskId: "t1", exitCode: 0 });
    expect(registry.activityGroup(done)).toBe("t1");
    expect(registry.activityGroup(call("bash", { command: "make" }))).toBeUndefined();
  });
});

test("a quiet row keeps its own colours, its indent, and loses bold", () => {
  const row = "    \u001b[1mEdited\u001b[0m 2 files \u001b[32m+3\u001b[0m, more";
  const quiet = styleUncolored(row, { dim: true }, "truecolor");
  expect(stripAnsi(quiet)).toBe("    Edited 2 files +3, more");
  expect(quiet).toStartWith("    \u001b[");
  expect(quiet).toContain("\u001b[32m+3\u001b[0m");
  expect(quiet).not.toContain("\u001b[1m");
});
