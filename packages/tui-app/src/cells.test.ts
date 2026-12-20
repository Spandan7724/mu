import { afterEach, describe, expect, test } from "bun:test";
import { setRichMarkdown, stringWidth, terminalRows } from "@mu-agent/tui";
import {
  agentCell,
  type CompactionProgressState,
  compactionCell,
  compactionProgressRow,
  compactionTargetPercent,
  diffCell,
  diffLinesFromHunks,
  errorCell,
  latestThought,
  type PlanItem,
  planCell,
  type RenderContext,
  taskCell,
  thinkingCell,
  toolCell,
  userCell,
} from "./cells.ts";
import {
  APPROVAL_OPTIONS,
  approvalOverlay,
  composerBox,
  composerContentWidth,
  Editor,
  footer,
  formatCwdForFooter,
  formatTokens,
  renderMarkdown,
  SelectList,
  Spinner,
} from "./components.ts";
import {
  type ColorDepth,
  eaterSpinner,
  type Style,
  setTerminalBackground,
  stripAnsi,
  styleText,
} from "./style.ts";

// Golden lines are asserted on the *visible* text; colour is left to the eye.
const plain: RenderContext = { width: 60, depth: "none" };
const colored: RenderContext = { width: 60, depth: "truecolor" };
const footerData = {
  cwd: "~/code/mu",
  model: "claude-opus-5",
  contextPercent: 0.004,
  contextWindow: 272_000,
  inputTokens: 1_100,
  outputTokens: 11,
  costUsd: 0.14,
};

const visible = (lines: string[]) => lines.map(stripAnsi);

describe("transcript cells (golden lines)", () => {
  afterEach(() => setTerminalBackground(undefined));

  test("user turn", () => {
    expect(visible(userCell("add retry logic to the api client", plain))).toEqual([
      "   add retry logic to the api client",
    ]);
  });

  test("a user turn is a band with no glyph, so copying it yields only its text", () => {
    const [row] = userCell("add retries", { ...plain, width: 80, depth: "truecolor" });
    expect(row).toContain("\u001b[48;2;44;44;47m");
    // Margin, padding and text (14 cells) plus 64 erased cells end at column 78,
    // where the composer's rules end.
    expect(row).toEndWith("\u001b[64X\u001b[0m");
    expect(composerBox([], 80, "none")[0]).toHaveLength(78);
    expect(visible([row ?? ""])).toEqual(["   add retries"]);
    expect(userCell("add retries", { ...plain, depth: "ansi16" })[0]).not.toContain("\u001b[48");
  });

  test("on a light terminal the band darkens the background and the text turns deep teal", () => {
    setTerminalBackground([250, 250, 250]);
    const [row] = userCell("add retries", { ...plain, width: 80, depth: "truecolor" });
    expect(row).toContain("\u001b[48;2;235;235;235m");
    expect(row).toContain("\u001b[38;2;17;94;89m");
    const [row256] = userCell("add retries", { ...plain, width: 80, depth: "ansi256" });
    expect(row256).toContain("\u001b[48;5;255m");
    expect(row256).toContain("\u001b[38;5;24m");
    expect(userCell("add retries", { ...plain, depth: "ansi16" })[0]).toContain("\u001b[36m");
  });

  test("a light terminal swaps the whole palette; ANSI-16 keeps the theme's own slots", () => {
    const sample = (depth: ColorDepth) =>
      [
        styleText("mu", { accent: true }, depth),
        styleText("x = 1", { code: true }, depth),
        styleText("if", { syntax: "keyword" }, depth),
        styleText("Edited", { toolMutate: true }, depth),
        eaterSpinner(47, depth),
      ].join("");
    const dark = sample("truecolor");
    expect(styleText("x", { syntax: "comment" }, "truecolor")).toContain("38;2;161;171;192");
    expect(styleText("x", { syntax: "comment" }, "ansi256")).toContain("38;5;248");
    expect(dark).toContain("\u001b[38;2;45;212;191m");
    expect(dark).toContain("\u001b[38;2;212;212;212m");
    setTerminalBackground([250, 250, 250]);
    const light = sample("truecolor");
    expect(light).toContain("\u001b[38;2;15;118;110m");
    expect(light).toContain("\u001b[38;2;64;64;64m");
    expect(light).toContain("\u001b[38;2;128;56;220m");
    expect(light).toContain("\u001b[38;2;180;83;9m");
    expect(sample("ansi256")).toContain("\u001b[38;5;23m");
    // Rendered markdown is cached; the light palette must not reuse dark rows.
    setTerminalBackground(undefined);
    expect(agentCell("run `bun test`", { ...plain, depth: "truecolor" }).join("")).toContain(
      "\u001b[38;2;165;200;240m",
    );
    setTerminalBackground([250, 250, 250]);
    expect(agentCell("run `bun test`", { ...plain, depth: "truecolor" }).join("")).toContain(
      "\u001b[38;2;40;80;130m",
    );
    const ansi16 = sample("ansi16");
    setTerminalBackground(undefined);
    expect(ansi16).toBe(sample("ansi16"));
    expect(sample("truecolor")).toBe(dark);
  });

  test("on a light terminal dim text takes a readable muted colour, never the faint attribute", () => {
    expect(styleText("12s", { dim: true }, "truecolor")).toBe("\u001b[2m12s\u001b[0m");
    setTerminalBackground([250, 250, 250]);
    expect(styleText("12s", { dim: true }, "truecolor")).toBe(
      "\u001b[38;2;95;101;114m12s\u001b[0m",
    );
    expect(styleText("12s", { dim: true }, "ansi256")).toBe("\u001b[38;5;242m12s\u001b[0m");
    expect(styleText("12s", { dim: true }, "ansi16")).toBe("\u001b[90m12s\u001b[0m");
    // A dimmed hue becomes the muted colour too: it is listed last, so it wins.
    const url = styleText("(docs/CONTRACTS.md)", { dim: true, link: true }, "truecolor");
    expect(url).not.toContain("\u001b[2");
    expect(url).toMatch(/38;2;95;101;114m\(docs/);
  });

  test("a dark terminal's band is its own background lifted slightly", () => {
    setTerminalBackground([30, 30, 46]);
    const [row] = userCell("add retries", { ...plain, width: 80, depth: "truecolor" });
    expect(row).toContain("\u001b[48;2;49;49;64m");
    expect(row).toContain("\u001b[38;2;255;255;255m");
  });

  test("wrapped rows and rows after a newline share the user turn's column", () => {
    expect(
      visible(
        userCell("fix the jitter and add a regression test\ndon't touch the api", {
          ...plain,
          width: 30,
        }),
      ),
    ).toEqual(["   fix the jitter and add a", "   regression test", "   don't touch the api"]);
  });

  test("agent turn hangs continuation lines under the label", () => {
    const lines = visible(
      agentCell("I'll add exponential backoff to the fetch wrapper now.", {
        width: 40,
        depth: "none",
      }),
    );
    expect(lines[0]).toBe("  mu  I'll add exponential backoff to");
    expect(lines[1]).toBe("      the fetch wrapper now.");
  });

  test("tool cell collapses to a one-line summary", () => {
    expect(
      visible(
        toolCell({ name: "read", primaryArg: "src/api/client.ts", summary: "142 lines" }, plain),
      ),
    ).toEqual(["    read src/api/client.ts · 142 lines"]);
  });

  test("failed tool cell carries the error glyph", () => {
    const line = visible(
      toolCell({ name: "bash", primaryArg: "bun test", isError: true, summary: "exit 1" }, plain),
    )[0];
    expect(line).toContain("✗");
    expect(line).toContain("bash");
  });

  test("tool summaries preserve status and fit narrow terminals", () => {
    const line = toolCell(
      {
        name: "running",
        primaryArg: "a very long command with more arguments",
        primaryRole: "code",
        isError: true,
        summary: "exit 123456",
      },
      { width: 20, depth: "truecolor" },
    )[0];
    expect(stringWidth(line ?? "")).toBeLessThanOrEqual(20);
    expect(stripAnsi(line ?? "")).toContain("✗");
  });

  test("a running tool cell shows a bounded output tail", () => {
    const lines = visible(
      toolCell({ name: "bash", primaryArg: "bun test", tail: ["ok 1", "ok 2"] }, plain),
    );
    expect(lines.length).toBe(3);
    expect(lines[1]).toBe("    ok 1");
  });

  test("multiline tool arguments occupy separately tracked rows", () => {
    const lines = visible(
      toolCell(
        {
          name: "running",
          primaryArg: "set -e\nPORT=18080 cargo run &\npid=$!",
          primaryRole: "code",
        },
        plain,
      ),
    );

    expect(lines).toEqual(["    running set -e", "    PORT=18080 cargo run &", "    pid=$!"]);
    expect(lines.every((line) => !line.includes("\n"))).toBe(true);
  });

  test("a background task has a live tail and a compact exit outcome", () => {
    expect(
      visible(
        taskCell(
          {
            taskId: "task_1",
            command: "bun test",
            status: "running",
            tail: ["test output"],
          },
          plain,
        ),
      ),
    ).toEqual(["    task_1 · bun test", "    test output"]);

    expect(
      visible(
        taskCell(
          {
            taskId: "task_1",
            command: "bun test",
            status: "exited",
            exitCode: 0,
            durationMs: 340,
          },
          plain,
        ),
      ),
    ).toEqual(["    task_1 · bun test · ✓ · 340ms"]);
  });

  test("background task failures and kills are explicit", () => {
    expect(
      visible(
        taskCell(
          {
            taskId: "task_2",
            command: "bun test",
            status: "exited",
            exitCode: 3,
            durationMs: 1_200,
          },
          plain,
        ),
      )[0],
    ).toBe("    task_2 · bun test · ✗ · exit 3 · 1.2s");
    expect(
      visible(
        taskCell(
          {
            taskId: "task_3",
            command: "bun dev",
            status: "killed",
            durationMs: 60_000,
          },
          plain,
        ),
      )[0],
    ).toBe("    task_3 · bun dev · ✗ · killed · 1m");
  });

  test("background task summaries fit narrow terminals", () => {
    const narrow = taskCell(
      {
        taskId: "task_123456789",
        command: "a very long background command that keeps going",
        status: "exited",
        exitCode: 3,
        durationMs: 12_000,
      },
      { width: 40, depth: "none" },
    );
    expect(stringWidth(narrow[0] ?? "")).toBeLessThanOrEqual(40);
  });

  test("thinking collapses to one dim line by default", () => {
    const lines = visible(thinkingCell("First I should check the client.\nThen the tests.", plain));
    expect(lines).toEqual(["  › thinking · First I should check the client."]);
  });

  test("thinking that fits its row has no marker and does not open", () => {
    expect(visible(thinkingCell("Running the tests", plain))).toEqual([
      "    thinking · Running the tests",
    ]);
    expect(visible(thinkingCell("Running the tests", plain, { expanded: true }))).toEqual([
      "    thinking · Running the tests",
    ]);
  });

  test("thinking summary drops markdown markers from the heading", () => {
    const lines = visible(thinkingCell("**Checking `arithmetic`**\n\nThe user asked…", plain));
    expect(lines).toEqual(["  › thinking · Checking arithmetic"]);
    expect(visible(thinkingCell("## Planning reply", plain))[0]).toBe(
      "    thinking · Planning reply",
    );
  });

  test("a first line cut to the width is expandable", () => {
    const narrow = { width: 40, depth: "none" as const };
    const lines = visible(
      thinkingCell("a long first line that cannot fit in forty columns", narrow),
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]?.startsWith("  › thinking · a long")).toBe(true);
    expect(lines[0]?.endsWith("…")).toBe(true);
  });

  test("open thinking shows the whole text stepped in under its header", () => {
    const text = "**Reading the code**\n\nFirst the client.\nThen the tests.\n\n\n**Planning**";
    expect(visible(thinkingCell(text, plain, { expanded: true }))).toEqual([
      "  ⌄ thinking",
      "    Reading the code",
      "",
      "    First the client.",
      "    Then the tests.",
      "",
      "    Planning",
    ]);
  });

  test("selected thinking takes the review marker; inert thinking takes none", () => {
    expect(visible(thinkingCell("one\ntwo", plain, { selected: true }))[0]).toBe(
      "  ❯ thinking · one",
    );
    expect(visible(thinkingCell("one\ntwo", plain, { inert: true }))[0]).toBe("    thinking · one");
  });

  test("live thinking shows its newest finished sentence or title", () => {
    expect(latestThought("Weighing the cach")).toBe("Weighing the cach");
    expect(latestThought("Weighing the cache. It is war")).toBe("Weighing the cache.");
    expect(latestThought("One. Two? Three!")).toBe("Three!");
    expect(latestThought("**Planning**\n\nFirst I read the regis")).toBe("Planning");
    expect(latestThought("A line it moved past\nand the next one st")).toBe("A line it moved past");
    expect(latestThought("Steps:\n1. Clamp the delay to 12.5 s. Then ad")).toBe(
      "1. Clamp the delay to 12.5 s.",
    );
    expect(latestThought("Read `cells.ts` and **fix** it. Now")).toBe("Read cells.ts and fix it.");
    expect(visible(thinkingCell("Weighing it. Then the tests", plain, { latest: true }))).toEqual([
      "  › thinking · Weighing it.",
    ]);
    expect(visible(thinkingCell("Weighing it", plain, { latest: true }))).toEqual([
      "    thinking · Weighing it",
    ]);
  });

  test("thinking is dim and italic, its titles dim and bold", () => {
    const [summary] = thinkingCell("one", { width: 40, depth: "ansi256" });
    expect(summary).toContain("\u001b[2;3m");
    const open = thinkingCell(
      "**Title**\nbody",
      { width: 40, depth: "ansi256" },
      { expanded: true },
    );
    expect(open[1]).toContain("\u001b[1;2m");
    expect(open[2]).toContain("\u001b[2;3m");
  });

  test("error cell", () => {
    expect(visible(errorCell("could not reach the api", plain))[0]).toBe(
      "  ✗ could not reach the api",
    );
  });

  test("compaction boundary is visible and honest", () => {
    const line = visible(compactionCell(12345, plain))[0];
    expect(line).toContain("• Context compacted");
    expect(line).toContain("12,345 tokens freed");
  });

  test("compaction boundary includes rich checkpoint accounting", () => {
    const rendered = visible(
      compactionCell(64000, plain, {
        contextTokensBefore: 92000,
        contextTokensAfter: 28000,
        keptTokens: 20000,
        toolResultsCleared: 7,
      }),
    )
      .join(" ")
      .replace(/\s+/g, " ");
    expect(rendered).toContain("• Context compacted");
    expect(rendered).toContain("92,000 → 28,000");
    expect(rendered).toContain("64,000 freed");
    expect(rendered).toContain("7 tool outputs cleared");
  });

  test("compaction progress creeps while reading and fills as the summary streams", () => {
    const facts = {
      sourceTokens: 182_804,
      sourceChars: 700_000,
      summarizedChars: 0,
      request: 1,
      requestChars: 700_000,
      outputChars: 0,
      expectedOutputChars: 7_000,
    };
    const at = (state: Partial<CompactionProgressState>) =>
      compactionTargetPercent({ stage: "summarizing", waitingMs: 0, ...state });

    expect(compactionTargetPercent({ stage: "clearing-tool-output", waitingMs: 0 })).toBeLessThan(
      5,
    );
    const reading = [0, 2_000, 10_000, 600_000].map((waitingMs) =>
      at({ progress: facts, waitingMs }),
    );
    expect(reading).toEqual([...reading].sort((a, b) => a - b));
    expect(reading[0]).toBe(5);
    expect(reading.at(-1)).toBeLessThanOrEqual(20);

    const streamed = [1, 3_500, 7_000, 70_000].map((outputChars) =>
      at({ progress: { ...facts, outputChars } }),
    );
    expect(streamed).toEqual([...streamed].sort((a, b) => a - b));
    expect(streamed[0]).toBeGreaterThanOrEqual(20);
    expect(streamed.at(-1)).toBeLessThan(92);

    const secondPart = at({
      progress: { ...facts, request: 2, summarizedChars: 350_000, requestChars: 350_000 },
    });
    expect(secondPart).toBeGreaterThan(55);
    expect(compactionTargetPercent({ stage: "installing", waitingMs: 0 })).toBeGreaterThan(92);
  });

  test("compaction progress row names the phase and shortens the bar before the stage", () => {
    const progress = {
      sourceTokens: 182_804,
      sourceChars: 700_000,
      summarizedChars: 0,
      request: 1,
      requestChars: 700_000,
      outputChars: 0,
      expectedOutputChars: 7_000,
    };
    const wide = { width: 100, depth: "none" } as const;
    expect(
      stripAnsi(
        compactionProgressRow({ stage: "summarizing", progress, waitingMs: 0 }, 40, 0, wide),
      ),
    ).toBe("  • Compacting context ━━━━━━━━╺━━━━━━━━━━━ 40% · reading 183k tokens");
    expect(
      stripAnsi(
        compactionProgressRow(
          {
            stage: "summarizing",
            progress: { ...progress, request: 2, outputChars: 9 },
            waitingMs: 0,
          },
          60,
          0,
          wide,
        ),
      ),
    ).toContain("60% · summarizing part 2");

    const narrow = stripAnsi(
      compactionProgressRow({ stage: "installing", waitingMs: 0 }, 96, 0, plain),
    );
    expect(narrow).toContain("96% · installing checkpoint");
    expect(stringWidth(narrow)).toBeLessThanOrEqual(plain.width);
    const tiny = stripAnsi(
      compactionProgressRow({ stage: "installing", waitingMs: 0 }, 96, 0, {
        width: 40,
        depth: "none",
      }),
    );
    expect(tiny).not.toContain("installing");
    expect(stringWidth(tiny)).toBeLessThanOrEqual(40);
  });

  test("compaction shimmer colours each glowing cell only at truecolor", () => {
    const state = { stage: "installing", waitingMs: 0 } as const;
    const truecolor = compactionProgressRow(state, 50, 4, { width: 100, depth: "truecolor" });
    const ansi256 = compactionProgressRow(state, 50, 4, { width: 100, depth: "ansi256" });
    expect(new Set(truecolor.match(/38;2;\d+;\d+;\d+/g)).size).toBeGreaterThan(2);
    expect(ansi256).not.toContain("38;2;");
    expect(stripAnsi(truecolor)).toBe(stripAnsi(ansi256));
  });

  test("compaction shimmer stays compact after wrapping for the terminal", () => {
    const state = { stage: "installing", waitingMs: 0 } as const;
    for (const tick of [0, 5, 12, 20]) {
      const row = compactionProgressRow(state, 100, tick, { width: 100, depth: "truecolor" });
      const [wrapped = ""] = terminalRows([row], 100);
      expect(stripAnsi(wrapped)).toBe(stripAnsi(row));
      expect(wrapped.length).toBeLessThan(800);
    }
  });

  test("a no-op compaction says so instead of reporting a boundary", () => {
    const line = visible(compactionCell(0, plain, { status: "noop" }))[0];
    expect(line).toBe("  • Context already compact");
  });
});

describe("plan rendering", () => {
  const plan: PlanItem[] = [
    { content: "read the renderer registry", status: "completed" },
    { content: "add the plan cell", status: "completed" },
    { content: "wire the coding renderer", status: "completed" },
    { content: "update the docs", status: "in_progress" },
    { content: "add golden-line tests", status: "pending" },
    { content: "run the full ci pass", status: "pending" },
  ];

  test("tasks step in under the plan header, one row each", () => {
    expect(visible(planCell({ items: plan }, plain))).toEqual([
      "    plan · 3/6 done",
      "    ✓ read the renderer registry",
      "    ✓ add the plan cell",
      "    ✓ wire the coding renderer",
      "    ❯ update the docs",
      "    ▹ add golden-line tests",
      "    ▹ run the full ci pass",
    ]);
  });

  test("an empty plan is only its header", () => {
    expect(visible(planCell({ items: [] }, plain))).toEqual(["    plan · no tasks"]);
  });

  test("completed work is struck through and dim, the live task is neither", () => {
    const lines = planCell({ items: plan }, colored);
    expect(lines[1]).toContain("[2;9mread the renderer registry");
    expect(stripAnsi(lines[4] ?? "")).toContain("❯ update the docs");
    // Pending recedes without the strike: it is unstarted, not finished.
    expect(lines[5]).toContain("[2madd golden-line tests");
    expect(lines[5]).not.toContain("[2;9m");
  });

  test("the three marks differ in shape, so NO_COLOR loses nothing", () => {
    const marks = visible(planCell({ items: plan }, plain))
      .slice(1)
      .map((line) => line.slice(4, 5));
    expect(marks).toEqual(["✓", "✓", "✓", "❯", "▹", "▹"]);
  });

  test("an overlong plan folds its finished head and keeps what is left", () => {
    const long: PlanItem[] = [
      ...Array.from({ length: 8 }, (_, i) => ({
        content: `finished step ${i + 1}`,
        status: "completed" as const,
      })),
      { content: "update the docs", status: "in_progress" as const },
      ...Array.from({ length: 5 }, (_, i) => ({
        content: `remaining step ${i + 1}`,
        status: "pending" as const,
      })),
    ];
    const lines = visible(planCell({ items: long }, plain));
    expect(lines).toEqual([
      "    plan · 8/14 done",
      "    … 7 done",
      "    ✓ finished step 8",
      "    ❯ update the docs",
      "    ▹ remaining step 1",
      "    ▹ remaining step 2",
      "    ▹ remaining step 3",
      "    ▹ remaining step 4",
      "    ▹ remaining step 5",
    ]);
    // Expanding restores every task, and the bracket still closes last.
    const expanded = visible(planCell({ items: long, expanded: true }, plain));
    expect(expanded).toHaveLength(long.length + 1);
    expect(expanded.at(-1)).toBe("    ▹ remaining step 5");
  });

  test("a plan with nothing finished truncates its tail instead", () => {
    const pending: PlanItem[] = Array.from({ length: 12 }, (_, i) => ({
      content: `step ${i + 1}`,
      status: "pending" as const,
    }));
    const lines = visible(planCell({ items: pending }, plain));
    expect(lines).toHaveLength(9);
    expect(lines.at(-1)).toBe("    … 5 more · ctrl+o to expand");
  });

  test("compact rows never wrap; expanded ones hang under the task text", () => {
    const long: PlanItem[] = [
      { content: "wire the renderer into the registry and close the bracket", status: "pending" },
    ];
    const narrow: RenderContext = { width: 40, depth: "none" };
    expect(visible(planCell({ items: long }, narrow))).toEqual([
      "    plan · 0/1 done",
      "    ▹ wire the renderer into the regist…",
    ]);
    expect(visible(planCell({ items: long, expanded: true }, narrow))).toEqual([
      "    plan · 0/1 done",
      "    ▹ wire the renderer into the",
      "      registry and close the bracket",
    ]);
  });

  test("every row fits the terminal", () => {
    const narrow: RenderContext = { width: 28, depth: "truecolor" };
    for (const line of planCell({ items: plan }, narrow)) {
      expect(stringWidth(line)).toBeLessThanOrEqual(28);
    }
  });
});

describe("diff rendering", () => {
  const file = {
    path: "src/api/client.ts",
    added: 2,
    removed: 1,
    lines: [
      { kind: "context" as const, lineNumber: 41, text: "async function fetchJson(url) {" },
      { kind: "del" as const, lineNumber: 42, text: "  return fetch(url);" },
      { kind: "add" as const, lineNumber: 42, text: "  return withRetry(() => fetch(url));" },
    ],
  };

  test("header and gutters match the spec", () => {
    const lines = visible(diffCell(file, plain));
    expect(lines[0]).toBe("    src/api/client.ts · +2 −1");
    expect(lines[1]).toBe("       41   async function fetchJson(url) {");
    expect(lines[2]).toBe("       42 −   return fetch(url);");
    expect(lines[3]).toBe("       42 +   return withRetry(() => fetch(url));");
  });

  test("changed text uses foreground colour without a background band", () => {
    const [, context = "", removed = "", added = ""] = diffCell(file, colored);
    expect(removed).toContain(styleText("  return fetch(url);", { red: true }, "truecolor"));
    expect(added).toContain(
      styleText("  return withRetry(() => fetch(url));", { green: true }, "truecolor"),
    );
    expect(removed).not.toContain("[48;");
    expect(added).not.toContain("[48;");
    expect(stringWidth(removed)).toBeLessThan(colored.width);
    expect(stringWidth(added)).toBeLessThan(colored.width);

    // Line numbers remain uniformly dim; only the sign and changed text carry outcome color.
    for (const [line, number] of [
      [context, "   41"],
      [removed, "   42"],
      [added, "   42"],
    ] as const) {
      expect(line).toContain(styleText(number, { dim: true }, "truecolor"));
    }
  });

  test("tabs become four spaces and long lines wrap", () => {
    const wide = diffCell(
      {
        path: "x.ts",
        added: 1,
        removed: 0,
        lines: [{ kind: "add", lineNumber: 1, text: `\t${"y".repeat(120)}` }],
      },
      { width: 40, depth: "none" },
    );
    expect(wide.length).toBeGreaterThan(2);
    for (const line of wide) expect(stringWidth(line)).toBeLessThanOrEqual(40);
  });

  test("unified hunks become numbered diff-cell lines", () => {
    expect(
      diffLinesFromHunks([
        "diff --git a/a.ts b/a.ts",
        "--- a/a.ts",
        "+++ b/a.ts",
        "@@ -4,2 +4,3 @@",
        " same",
        "-old",
        "+new",
        "+extra",
      ]),
    ).toEqual([
      { kind: "context", lineNumber: 4, oldLineNumber: 4, text: "same" },
      { kind: "del", lineNumber: 5, text: "old" },
      { kind: "add", lineNumber: 5, text: "new" },
      { kind: "add", lineNumber: 6, text: "extra" },
    ]);
  });
});

describe("components", () => {
  test("footer shows cwd, full context window, and separate token totals", () => {
    const lines = visible(footer(footerData, 60, "none"));
    expect(lines).toEqual(["  ~/code/mu", "  claude-opus-5 · 0.4%/272k · ↑1.1k ↓11 · $0.14"]);
  });

  test("footer shows running subagents and shells when present", () => {
    const lines = visible(
      footer({ ...footerData, running: { subagents: 3, shells: 1 } }, 80, "none"),
    );
    expect(lines.at(-1)).toContain("↓ 3 subagents · 1 shell");
  });

  test("footer shows live status in parentheses beside the directory", () => {
    const lines = visible(footer({ ...footerData, status: "feature/branch" }, 60, "none"));
    expect(lines[0]).toBe("  ~/code/mu (feature/branch)");
    expect(lines[1]).toBe("  claude-opus-5 · 0.4%/272k · ↑1.1k ↓11 · $0.14");
  });

  test("a narrow stats row sheds tokens, then cost, then hint segments, keeping the mode", () => {
    const data = {
      ...footerData,
      hint: "ctrl+o · think low",
      permissionMode: { label: "read-only", tone: "restrictive" as const },
    };
    const row = (width: number) => visible(footer(data, width, "none"))[1];
    expect(row(90)).toBe(
      "  claude-opus-5 · 0.4%/272k · ↑1.1k ↓11 · $0.14 · ctrl+o · think low · read-only",
    );
    expect(row(70)).toBe("  claude-opus-5 · 0.4%/272k · $0.14 · ctrl+o · think low · read-only");
    expect(row(60)).toBe("  claude-opus-5 · 0.4%/272k · ctrl+o · think low · read-only");
    expect(row(52)).toBe("  claude-opus-5 · 0.4%/272k · ctrl+o · read-only");
    expect(row(40)).toBe("  claude-opus-5 · 0.4%/272k · read-only");
  });

  test("side notes follow the location and drop from the end when narrow", () => {
    const data = {
      ...footerData,
      status: "main",
      side: ["main running", "ctrl+b main", "esc close"],
    };
    expect(visible(footer(data, 80, "none"))[0]).toBe(
      "  ~/code/mu (main) · main running · ctrl+b main · esc close",
    );
    expect(visible(footer(data, 50, "none"))[0]).toBe(
      "  ~/code/mu (main) · main running · ctrl+b main",
    );
  });

  test("footer preserves status when the terminal is narrow", () => {
    const line = visible(footer({ ...footerData, status: "main" }, 14, "none"))[0] ?? "";
    expect(line).toEndWith("(main)");
    expect(line.length).toBeLessThanOrEqual(14);
  });

  test("footer helpers match compact values and home paths", () => {
    expect(formatTokens(999)).toBe("999");
    expect(formatTokens(1_100)).toBe("1.1k");
    expect(formatTokens(272_000)).toBe("272k");
    expect(formatCwdForFooter("/home/test/code/mu", "/home/test")).toBe("~/code/mu");
    expect(formatCwdForFooter("/srv/mu", "/home/test")).toBe("/srv/mu");
  });

  test("composer content sits between width-safe rules and shares no row with them", () => {
    const width = 20;
    const rule = "  ────────────────";
    expect(composerContentWidth(width)).toBe(18);
    expect(composerBox(["  ❯ draft"], width, "none")).toEqual([rule, "  ❯ draft", rule]);
    expect(composerBox(["  ❯ draft"], width, "truecolor")).toEqual([rule, "  ❯ draft", rule]);
    expect(composerBox(["  $ test"], width, "none", "shell")).toEqual([
      "  ── shell ───────",
      "  $ test",
      rule,
    ]);
    const multiline = composerBox(["  first\nsecond"], width, "none");
    expect(multiline).toEqual([rule, "  first second", rule]);
    for (const line of multiline) {
      expect(line).not.toContain("\n");
      expect(stringWidth(line)).toBeLessThanOrEqual(width);
    }
  });

  test("spinner is a one-cell braille eater whose tail grows every half lap", () => {
    const spinner = new Spinner();
    const frames: string[] = [];
    for (let i = 0; i < 48; i++) {
      frames.push(stripAnsi(spinner.render("none")));
      spinner.tick();
    }
    expect(frames.slice(0, 4)).toEqual(["⠃", "⠉", "⠘", "⠰"]);
    expect(frames[24]).toBe("⣷");
    expect(frames.every((frame) => stringWidth(frame) === 1)).toBe(true);
    expect(stripAnsi(spinner.render("none"))).toBe(frames[0] ?? "");
  });

  test("queued input is a dim pending user row, wrapped in full and sanitized", () => {
    expect(
      visible(userCell("run tests when done", plain, { queued: true, note: "follow-up" })),
    ).toEqual(["  ▹ run tests when done · follow-up"]);

    const long = userCell(
      "word ".repeat(40).trim(),
      { ...plain, width: 30 },
      {
        queued: true,
        note: "steer · alt+up edit",
      },
    );
    expect(visible(long).length).toBeGreaterThan(3);
    expect(visible(long).at(-1)).toContain("steer · alt+up edit");
    for (const line of long) expect(stringWidth(line)).toBeLessThanOrEqual(30);

    const dimmed = userCell("one\ntwo", colored, { queued: true });
    for (const line of dimmed) expect(line).toContain("\u001b[2m");

    expect(visible(userCell("safe\u001b[2J text", plain, { queued: true })).join("")).toContain(
      "safe text",
    );
  });

  test("a delivered steer keeps the user edge and a dim note", () => {
    expect(visible(userCell("check jitter first", plain, { note: "steered" }))).toEqual([
      "   check jitter first · steered",
    ]);
  });

  test("approval overlay lists the three options without a box", () => {
    const lines = visible(
      approvalOverlay(
        { title: "run bash", preview: ["rm -rf build"], selectedIndex: 0 },
        60,
        "none",
      ),
    );
    expect(lines[0]).toBe("  run bash");
    expect(lines[1]).toBe("  rm -rf build");
    expect(lines[2]).toBe(`  ${APPROVAL_OPTIONS.join(" · ")}`);
    for (const line of lines) expect(line).not.toContain("┌");
  });

  test("approval overlay splits multiline commands into bounded physical rows", () => {
    const lines = visible(
      approvalOverlay(
        {
          title: "run bash",
          preview: ["python3 - <<'PY'\nprint('a very long value that must truncate')\nPY"],
          selectedIndex: 0,
        },
        24,
        "none",
      ),
    );
    expect(lines.slice(1, 4)).toEqual(["  python3 - <<'PY'", "  print('a very long va…", "  PY"]);
    for (const line of lines.slice(0, 4)) {
      expect(line).not.toContain("\n");
      expect(stringWidth(line)).toBeLessThanOrEqual(24);
    }
  });

  test("approval overlay aligns labelled fields in sections", () => {
    const lines = visible(
      approvalOverlay(
        {
          title: "Consequential browser action on mail.google.com",
          sections: [
            {
              fields: [
                { label: "page", value: "Standup — mail.google.com" },
                { label: "action", value: 'click button "Send"' },
              ],
            },
            {
              title: "sends",
              fields: [
                { label: "To", value: "alex@example.com" },
                { label: "Message Body", value: "Hi\nAlex, a long message that cannot fit here" },
                { label: "", value: "continued" },
              ],
            },
            { fields: [] },
          ],
          selectedIndex: 0,
        },
        48,
        "none",
      ),
    );
    expect(lines).toEqual([
      "  Consequential browser action on mail.google.com",
      "",
      "  page          Standup — mail.google.com",
      '  action        click button "Send"',
      "",
      "  sends",
      "  To            alex@example.com",
      "  Message Body  Hi Alex, a long message that ca…",
      "                continued",
      `  ${APPROVAL_OPTIONS.join(" · ")}`,
    ]);
  });

  test("select list marks the selection with the accent glyph", () => {
    const list = new SelectList([
      { label: "claude-opus-5", description: "most capable" },
      { label: "gpt-5.1" },
    ]);
    const lines = visible(list.render(60, "none"));
    expect(lines[0]).toBe("  ❯ claude-opus-5 · most capable");
    expect(lines[1]).toBe("    gpt-5.1");
    list.move("down");
    expect(visible(list.render(60, "none"))[1]).toBe("  ❯ gpt-5.1");
  });

  test("select list items can carry a mark, a tag and a detail row under the selection", () => {
    const list = new SelectList([
      {
        label: "pdf",
        description: "user .agents",
        mark: { glyph: "●", style: { accent: true } },
        detail: "Read and edit PDF files",
      },
      {
        label: "docx",
        description: "user .agents",
        mark: { glyph: "◐", style: { toolMutate: true } },
        tag: { text: "manual", style: { toolMutate: true } },
        detail: "Word documents",
      },
      { label: "xlsx", mark: { glyph: "○", style: { dim: true } }, muted: true },
    ]);
    expect(visible(list.render(60, "none"))).toEqual([
      "  ❯ ● pdf · user .agents",
      "      Read and edit PDF files",
      "    ◐ docx · manual · user .agents",
      "    ○ xlsx",
    ]);
  });

  test("select list truncates long session titles to the terminal width", () => {
    const list = new SelectList([
      { label: "implement a much longer first user prompt that cannot fit on one row" },
    ]);
    const [line] = visible(list.render(24, "none"));
    expect(line).toBe("  ❯ implement a much lo…");
    expect(stringWidth(line ?? "")).toBeLessThanOrEqual(24);
  });

  test("markdown renders headings, bullets and code", () => {
    const lines = visible(renderMarkdown("# Title\n- one\n- two\n```\ncode\n```", 40, "none"));
    expect(lines[0]).toBe("Title");
    expect(lines[1]).toBe("• one");
    expect(lines[3]).toBe("  code");
  });

  test("markdown renders inline emphasis, links, quotes, tasks, and tables", () => {
    const lines = visible(
      renderMarkdown(
        [
          "Use **bold**, *italic*, ~~old~~, and `code` with [docs](https://example.com).",
          "",
          "> quoted text",
          "- [x] shipped",
          "",
          "| name | value |",
          "| --- | --- |",
          "| alpha | beta |",
        ].join("\n"),
        80,
        "truecolor",
      ),
    );
    expect(lines).toContain("  quoted text");
    expect(lines).toContain("✓ shipped");
    expect(lines.slice(-5)).toEqual([
      "╭───────┬───────╮",
      "│ name  │ value │",
      "├───────┼───────┤",
      "│ alpha │ beta  │",
      "╰───────┴───────╯",
    ]);
    expect(lines.join("\n")).toContain("docs (https://example.com)");
  });

  test("markdown sizes tables arithmetically even with an enormous cell", () => {
    const huge = "x".repeat(100_000);
    const lines = renderMarkdown(
      `| huge | small | medium |\n| --- | --- | --- |\n| ${huge} | ok | value |`,
      40,
      "none",
    );

    expect(lines.every((line) => stringWidth(line) <= 40)).toBe(true);
    expect(lines.join("").replace(/[^x]/g, "")).toHaveLength(100_000);
  });

  test("markdown wraps long table cells instead of truncating them", () => {
    const description =
      "The agent loop, message conversion, permission evaluation, session tree, compaction, and extension contracts.";
    const rows = visible(
      renderMarkdown(
        `| Package | What it owns |\n| --- | --- |\n| packages/core | ${description} |\n| packages/ai | Providers. |`,
        50,
        "truecolor",
      ),
    );

    expect(rows.every((row) => stringWidth(row) === 50)).toBe(true);
    expect(rows.some((row) => row.includes("…"))).toBe(false);
    expect(rows[1]).toBe(`│ Package       │ What it owns${" ".repeat(19)}│`);
    expect(rows[3]?.startsWith("│ packages/core │ The agent loop")).toBe(true);
    expect(rows[4]?.startsWith("│               │ ")).toBe(true);
    const wrapped = rows.slice(3, -3).map((row) => row.slice(18, -1).trim());
    expect(wrapped.join(" ")).toBe(description);
    expect(rows.at(-3)).toBe(`├${"─".repeat(15)}┼${"─".repeat(32)}┤`);
    expect(rows.at(-2)).toBe(`│ packages/ai   │ Providers.${" ".repeat(21)}│`);
  });

  test("assistant rows stop one margin short of the edge, so a copied table keeps its rows", () => {
    const rows = agentCell(
      `| a | b |\n| --- | --- |\n| one | ${"word ".repeat(40)} |\n\n---\n\n${"prose ".repeat(40)}`,
      { ...plain, width: 60 },
    );
    expect(rows.some((row) => row.includes("╮"))).toBe(true);
    expect(Math.max(...rows.map((row) => stringWidth(row)))).toBe(58);
  });

  test("markdown moves a paragraph's closing citations to a dim row, grouped per file", () => {
    const source = [
      "1. **Gate.** The loop checks a tool. `core/loop.ts:645`, `core/loop.ts:700`, `agent/gate.ts:12`",
      "2. Rules are evaluated last match wins (`core/permission.ts:120`).",
      "",
      "See `core/session.ts:419` for the tree and run `bun test`. `agent/store.ts:139`",
    ].join("\n");
    const rendered = renderMarkdown(source, 80, "truecolor");

    expect(visible(rendered)).toEqual([
      "1. Gate. The loop checks a tool.",
      "   ↳ core/loop.ts:645, :700 · agent/gate.ts:12",
      "2. Rules are evaluated last match wins.",
      "   ↳ core/permission.ts:120",
      "",
      "See core/session.ts:419 for the tree and run bun test.",
      "↳ agent/store.ts:139",
    ]);
    expect(rendered[1]).toBe("   \u001b[2m↳ core/loop.ts:645, :700 · agent/gate.ts:12\u001b[0m");
    expect(rendered[5]).toContain("\u001b[2mcore/session.ts:419\u001b[0m");
    expect(rendered[5]).toContain("\u001b[38;2;165;200;240mbun test\u001b[0m");
  });

  test("markdown puts a table cell's closing citations on their own line in the cell", () => {
    const rows = visible(
      renderMarkdown(
        "| Package | Owns |\n| --- | --- |\n| core | The loop. `core/loop.ts:350`, `core/loop.ts:400` |",
        60,
        "none",
      ),
    );

    expect(rows.slice(3, 5)).toEqual([
      "│ core    │ The loop.                │",
      "│         │ ↳ core/loop.ts:350, :400 │",
    ]);
  });

  test("markdown takes the whole closing citation list whatever separates it", () => {
    const moved = (text: string) => visible(renderMarkdown(text, 80, "none"));
    for (const separator of [", ", " · ", "; ", " | ", " — ", " and ", " "]) {
      expect(moved(`Claim. \`a/x.ts:1\`${separator}\`b/y.ts:2\`${separator}\`a/x.ts:9\``)).toEqual([
        "Claim.",
        "↳ a/x.ts:1, :9 · b/y.ts:2",
      ]);
    }
    expect(moved("Claim (`a/x.ts:1` · `b/y.ts:2`).")).toEqual(["Claim.", "↳ a/x.ts:1 · b/y.ts:2"]);
    expect(moved("Run `bun test` · `a/x.ts:1`")).toEqual(["Run bun test", "↳ a/x.ts:1"]);
    expect(moved("`a/x.ts:1` · `b/y.ts:2`")).toEqual(["a/x.ts:1 · b/y.ts:2"]);
  });

  test("markdown leaves code that only ends a paragraph alone", () => {
    expect(visible(renderMarkdown("Install it with `bun add zod`", 80, "none"))).toEqual([
      "Install it with bun add zod",
    ]);
    expect(visible(renderMarkdown("`src/a.ts:1`", 80, "none"))).toEqual(["src/a.ts:1"]);
  });

  test("markdown stacks a table too narrow for its columns under its headers", () => {
    const lines = visible(
      renderMarkdown(
        "| one | two | three | four |\n| --- | --- | --- | --- |\n| alpha beta | gamma | delta | epsilon |\n| a | b | c | d |",
        24,
        "none",
      ),
    );

    expect(lines).toEqual([
      "one: alpha beta",
      "two: gamma",
      "three: delta",
      "four: epsilon",
      "",
      "one: a",
      "two: b",
      "three: c",
      "four: d",
    ]);
  });

  test("markdown styling applies text attributes and agent cells render it", () => {
    const rendered = renderMarkdown(
      "# Heading\n\n**bold** *italic* ~~old~~ `code` [link](https://example.com)\n\n> quote\n\n```ts\nconst value = 1;\n```",
      80,
      "truecolor",
    ).join("\n");
    expect(rendered).toContain("\u001b[1m");
    expect(rendered).toContain("\u001b[3m");
    expect(rendered).toContain("\u001b[9m");
    expect(rendered).toContain("\u001b[2;3;");
    expect(stripAnsi(rendered)).toContain("const value = 1;");

    const agent = agentCell("## Result\n\n- **done**", colored);
    expect(visible(agent)).toEqual(["  mu  Result", "", "      • done"]);
    expect(agent.join("\n")).toContain("\u001b[1m");
  });

  test("recognized fenced languages preserve their source text", () => {
    const lines = renderMarkdown(
      [
        "```ts",
        "// greeting",
        "const answer: number = 42;",
        `function hello(name: string) { return \`hi \${name}\`; }`,
        "```",
      ].join("\n"),
      100,
      "truecolor",
    );
    const rendered = lines.join("\n");

    expect(visible(lines)).toEqual([
      "ts",
      "  // greeting",
      "  const answer: number = 42;",
      `  function hello(name: string) { return \`hi \${name}\`; }`,
    ]);
    expect(rendered).not.toBe(stripAnsi(rendered));
  });

  test("multiline syntax scopes reopen their color on every terminal row", () => {
    const rendered = renderMarkdown("```ts\n/* first\nsecond */\n```", 80, "truecolor");
    expect(visible(rendered)).toEqual(["ts", "  /* first", "  second */"]);
    // Every physical row reopens the scope rather than leaning on the row above.
    const opensStyle = (row: string, text: string) => {
      const prefix = row.slice(0, row.indexOf(text));
      return prefix.includes("\u001b[") && prefix.endsWith("m");
    };
    expect(opensStyle(rendered[1] ?? "", "/* first")).toBe(true);
    expect(opensStyle(rendered[2] ?? "", "second */")).toBe(true);
  });

  test("a fence still being written looks the same as the finished one", () => {
    const body = (n: number) => `  const value${n} = load("item", ${n}); // note`;
    const source = [
      "export function first() {",
      ...Array.from({ length: 70 }, (_, n) => body(n)),
      "}",
      "/* a comment longer than the part that is checked",
      ...Array.from({ length: 70 }, (_, n) => body(n)),
      "*/",
      ...Array.from({ length: 70 }, (_, n) => body(n)),
    ];
    for (const rich of [false, true]) {
      setRichMarkdown(rich);
      try {
        for (let end = 1; end <= source.length; end++) {
          const text = `\`\`\`ts\n${source.slice(0, end).join("\n")}`;
          const growing = renderMarkdown(text, 80, "truecolor");
          if (end % 20 === 0 || end === source.length)
            expect(growing).toEqual(renderMarkdown(`${text}\n\`\`\``, 80, "truecolor"));
        }
      } finally {
        setRichMarkdown(false);
      }
    }
  });

  test("unknown and language-less fences stay plain instead of being auto-detected", () => {
    const unknown = renderMarkdown("```not-a-language\nconst value = 1;\n```", 80, "truecolor");
    const languageLess = renderMarkdown("```\nconst value = 1;\n```", 80, "truecolor");

    expect(visible(unknown)).toEqual(["not-a-language", "  const value = 1;"]);
    expect(visible(languageLess)).toEqual(["  const value = 1;"]);
    // A highlighted fence splits its line into many styled spans; a plain one does not.
    const spans = (rows: string[]) => rows.join("\n").split("\u001b[").length - 1;
    const highlighted = renderMarkdown("```ts\nconst value = 1;\n```", 80, "truecolor");
    expect(spans(unknown)).toBeLessThan(spans(highlighted));
    expect(spans(languageLess)).toBeLessThan(spans(highlighted));
  });

  test("syntax highlighting degrades by color depth and preserves source text", () => {
    const source = '```html\n<div title="a&b">text</div>\n```';
    const ansi256 = renderMarkdown("```ts\nconst value = 1;\n```", 80, "ansi256").join("\n");
    const ansi16 = renderMarkdown("```ts\nconst value = 1;\n```", 80, "ansi16").join("\n");
    const noColor = renderMarkdown(source, 80, "none");

    expect(ansi256).not.toBe(stripAnsi(ansi256));
    expect(ansi16).not.toBe(stripAnsi(ansi16));
    expect(noColor.join("\n")).not.toContain("\u001b");
    expect(noColor).toEqual(["html", '  <div title="a&b">text</div>']);
  });

  test("tokens take the color of what they are, not of the scope around them", () => {
    const roleOf = (language: string, code: string, token: string) => {
      const row = renderMarkdown(`\`\`\`${language}\n${code}\n\`\`\``, 80, "truecolor").join("\n");
      const open = row.lastIndexOf("\u001b[", row.indexOf(token));
      const style = row.slice(open, row.indexOf("m", open) + 1);
      const roles: [string, Style][] = [
        ["base", { syntax: "variable" }],
        ...(
          ["keyword", "function", "string", "number", "type", "property", "comment"] as const
        ).map((syntax): [string, Style] => [syntax, { syntax }]),
        ["green", { green: true }],
        ["red", { red: true }],
      ];
      return roles.find(([, look]) => styleText("x", look, "truecolor").startsWith(style))?.[0];
    };
    const cases: [language: string, code: string, token: string, role: string][] = [
      ["ts", "class Foo extends Bar {}", "Foo", "type"],
      ["ts", "class Foo extends Bar {}", "Bar", "type"],
      ["ts", "new Foo(a)", "Foo", "type"],
      ["ts", "a.load(b)", "load", "function"],
      ["ts", "let n: string = x", "string", "type"],
      ["ts", "interface A { key: B }", "key", "property"],
      ["ts", "a.items.b", "items", "base"],
      ["ts", `f(\`id-\${name}\`)`, "id-", "string"],
      ["ts", `f(\`id-\${name}\`)`, "name", "base"],
      ["ts", "a.map((i) => i)", "=", "base"],
      ["csharp", "class Foo { void Go(int x) {} }", "Foo", "type"],
      ["csharp", "class Foo { void Go(int x) {} }", "Go", "function"],
      ["php", "<?php class Foo {}", "Foo", "type"],
      ["go", "func main() {}", "main", "function"],
      ["python", "print(len(a))", "print", "function"],
      ["python", "print  (x)", "print", "function"],
      ["python", "len\t(args)", "len", "function"],
      ["python", "n: int = 3", "int", "type"],
      ["python", "@dataclass", "@dataclass", "function"],
      ["json", '{"key": true}', '"key"', "property"],
      ["json", '{"key": true}', "true", "number"],
      ["c", "#include <stdio.h>", "include", "function"],
      ["bash", "cd /x", "cd", "function"],
      ["shell", "$ cd /x", "$", "comment"],
      ["shell", "$ cd /x", "cd", "function"],
      ["css", ".box { color: red; }", ".box", "type"],
      ["css", ".box { color: red; }", "color", "property"],
      ["diff", "-old\n+new", "-old", "red"],
      ["diff", "-old\n+new", "+new", "green"],
    ];
    for (const [language, code, token, role] of cases)
      expect([language, token, roleOf(language, code, token)]).toEqual([language, token, role]);
  });

  test("highlighted fences strip model-authored terminal controls", () => {
    const rendered = renderMarkdown('```ts\nconst attack = "\u001b[2J";\n```', 80, "truecolor");
    expect(rendered.join("\n")).not.toContain("\u001b[2J");
    expect(visible(rendered).join("\n")).toContain('const attack = ""');
  });

  test("highlighted code remains terminal-width safe", () => {
    const lines = renderMarkdown(
      '```python\nresult = build_value_with_a_very_long_name(123, "hello")\n```',
      24,
      "truecolor",
    );
    for (const line of lines) expect(stringWidth(line)).toBeLessThanOrEqual(24);
    const code = visible(lines)
      .slice(1)
      .map((line) => line.replace(/^ {2}/, ""))
      .join("");
    expect(code).toContain("build_value_with_a_very_long_name");
  });

  test("markdown respects terminal width for rich content", () => {
    const lines = renderMarkdown(
      "| a very long heading | another long heading |\n| --- | --- |\n| alpha beta gamma | delta epsilon zeta |",
      32,
      "truecolor",
    );
    for (const line of lines) expect(stringWidth(line)).toBeLessThanOrEqual(32);
  });
});

describe("editor", () => {
  test("typing and backspace", () => {
    const editor = new Editor();
    editor.insert("hello");
    expect(editor.text).toBe("hello");
    editor.backspace();
    expect(editor.text).toBe("hell");
  });

  test("a pasted multi-line string becomes multiple lines, not a submit", () => {
    const editor = new Editor();
    editor.insert("line one\nline two");
    expect(editor.text).toBe("line one\nline two");
    expect(editor.render(40, "none").length).toBe(2);
  });

  test("normalizes CRLF and bare CR line endings before rendering", () => {
    const editor = new Editor();
    editor.insert("one\r\ntwo\rthree");
    expect(editor.text).toBe("one\ntwo\nthree");
    expect(editor.render(40, "none").map(stripAnsi)).toEqual(["  ❯ one", "    two", "    three "]);
  });

  test("backspace removes a whole grapheme", () => {
    const editor = new Editor();
    for (const grapheme of ["é", "👨‍👩‍👧‍👦", "👍🏽", "1️⃣", "🇺🇸"]) {
      editor.insert(grapheme);
      editor.backspace();
      expect(editor.text).toBe("");
    }
  });

  test("left and right move only across grapheme boundaries", () => {
    const editor = new Editor();
    const family = "👨‍👩‍👧‍👦";
    editor.insert(`${family}x`);

    editor.move("left");
    expect(editor.textBeforeCursor).toBe(family);
    editor.move("left");
    expect(editor.textBeforeCursor).toBe("");
    editor.move("right");
    expect(editor.textBeforeCursor).toBe(family);
  });

  test("backspace at the start of a line joins it to the previous one", () => {
    const editor = new Editor();
    editor.insert("ab\ncd");
    editor.move("home");
    editor.backspace();
    expect(editor.text).toBe("abcd");
  });

  test("submit clears the editor and records history", () => {
    const editor = new Editor();
    editor.insert("first");
    expect(editor.submit()).toBe("first");
    expect(editor.text).toBe("");

    editor.insert("second");
    editor.submit();
    editor.recallHistory("up");
    expect(editor.text).toBe("second");
    editor.recallHistory("up");
    expect(editor.text).toBe("first");
  });

  test("replacing history discards another session's prompts", () => {
    const editor = new Editor();
    editor.insert("old session prompt");
    editor.submit();

    editor.replaceHistory(["resumed first", "resumed second"]);

    expect(editor.recallHistory("up")).toBe(true);
    expect(editor.text).toBe("resumed second");
    expect(editor.recallHistory("up")).toBe(true);
    expect(editor.text).toBe("resumed first");
    expect(editor.recallHistory("up")).toBe(false);
  });

  test("renders with the input marker and wraps long input", () => {
    const editor = new Editor();
    editor.insert("x".repeat(100));
    const lines = editor.render(40, "none");
    expect(stripAnsi(lines[0] ?? "")).toStartWith("  ❯ ");
    for (const line of lines) expect(stringWidth(line)).toBeLessThanOrEqual(40);
  });

  test("renders an inverse-video block cursor at the insertion point", () => {
    const editor = new Editor();
    editor.insert("abc");
    editor.setOffset(1);
    const rendered = editor.render(40, "none").join("\n");
    expect(rendered).toContain("a\u001b[7mb\u001b[0mc");

    editor.setOffset(3);
    expect(editor.render(40, "none").join("\n")).toContain("abc\u001b[7m \u001b[0m");
  });

  test("preserves the block cursor when it wraps onto a new row", () => {
    const editor = new Editor();
    editor.insert("x".repeat(36));
    const lines = editor.render(40, "none");
    expect(lines).toHaveLength(2);
    expect(lines.at(-1)).toContain("\u001b[7m \u001b[0m");
    for (const line of lines) expect(stringWidth(line)).toBeLessThanOrEqual(40);
  });

  test("CJK input does not break the layout", () => {
    const editor = new Editor();
    editor.insert("你好世界".repeat(10));
    for (const line of editor.render(30, "none")) {
      expect(stringWidth(line)).toBeLessThanOrEqual(30);
    }
  });
});

describe("style conformance", () => {
  const everything = [
    ...userCell("hi", colored),
    ...agentCell("hello", colored),
    ...toolCell({ name: "read", primaryArg: "a.ts", summary: "1 line" }, colored),
    ...thinkingCell("thought", colored),
    ...errorCell("bad", colored),
    ...footer({ ...footerData, model: "m", contextPercent: 0.5, costUsd: 1 }, 60, "truecolor"),
  ].join("\n");

  test("a tool verb stays bold, and plain without colour", () => {
    const verbs = [
      toolCell({ name: "read", tone: "read" }, colored)[0] ?? "",
      toolCell({ name: "edited", tone: "mutate" }, colored)[0] ?? "",
      toolCell({ name: "ran", tone: "exec" }, colored)[0] ?? "",
    ];
    for (const line of verbs) expect(line).toContain("\u001b[1;");
    expect(toolCell({ name: "read", tone: "read" }, plain)[0]).toBe("    read");
  });

  test("an ordinary summary is dim", () => {
    const ok = toolCell({ name: "ran", summary: "340ms" }, colored)[0] ?? "";
    expect(ok).toContain("\u001b[2m340ms");
  });

  test("composer markup does not disturb what the user typed", () => {
    const editor = new Editor();
    editor.setText("/model @src/a.ts");
    expect(stripAnsi(editor.render(60, "truecolor")[0] ?? "").trimEnd()).toBe(
      "  ❯ /model @src/a.ts",
    );

    const shell = new Editor();
    shell.setText("!rg --files @src");
    expect(stripAnsi(shell.render(60, "truecolor")[0] ?? "").trimEnd()).toBe(
      "  ❯ !rg --files @src",
    );
  });

  test("highlighting survives the cursor and only applies to the first line", () => {
    const editor = new Editor();
    editor.setText("/model x\n/notacommand");
    editor.setOffset(3);
    const lines = editor.render(60, "truecolor");
    expect(stripAnsi(lines.join("\n"))).toBe("  ❯ /model x\n    /notacommand");
    expect(lines[0]).toContain("\u001b[7m");
    expect(lines[1]).not.toContain("\u001b[");
  });

  test("no borders or box drawing in the transcript", () => {
    for (const glyph of ["│", "┌", "┐", "└", "┘", "├", "┤", "═"]) {
      expect(everything).not.toContain(glyph);
    }
  });

  test("every cell starts with the two-space page margin", () => {
    for (const line of stripAnsi(everything).split("\n")) {
      if (line.trim().length > 0) expect(line.startsWith("  ")).toBe(true);
    }
  });

  test("chrome text is lowercase", () => {
    const chrome = stripAnsi(
      [
        ...toolCell({ name: "read", summary: "142 lines" }, colored),
        ...footer({ ...footerData, model: "m", contextPercent: 0.1, costUsd: 0 }, 60, "truecolor"),
      ].join("\n"),
    );
    expect(chrome).toBe(chrome.toLowerCase());
  });
});
