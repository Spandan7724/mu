import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, optionsFromProfile } from "@mu-agent/agent";
import { type AnyTool, exitNotification, ProcessManager } from "@mu-agent/core";
import { FakeProvider, fakeModel } from "@mu-agent/core/testing";
import { codingProfile } from "./index.ts";
import { shellSpawner } from "./tools/tasks.ts";

async function scratch(): Promise<string> {
  return mkdtemp(join(tmpdir(), "mu-tasks-"));
}

const signal = new AbortController().signal;

function run(tool: unknown, args: Record<string, unknown>) {
  return (tool as AnyTool).execute("t1", args, signal);
}

function textOf(result: { content: { type: string; text?: string }[] }): string {
  return result.content
    .filter((b) => b.type === "text")
    .map((b) => b.text ?? "")
    .join("\n");
}

function toolsOf(profile: Awaited<ReturnType<typeof codingProfile>>) {
  return new Map(profile.toolset.map((t) => [t.name, t]));
}

describe("task tools", () => {
  test("the profile ships the background-task toolset", async () => {
    const profile = await codingProfile({ root: await scratch() });
    const names = profile.toolset.map((t) => t.name);
    for (const name of [
      "task_output",
      "task_write_stdin",
      "task_kill",
      "task_detach",
      "task_list",
    ]) {
      expect(names).toContain(name);
    }
  });

  test("bash run_in_background returns a task id immediately", async () => {
    const root = await scratch();
    const profile = await codingProfile({ root });
    const bash = toolsOf(profile).get("bash");

    const result = await run(bash, { command: "sleep 5", run_in_background: true });
    const details = result.details as { taskId: string; background: boolean };
    expect(details.background).toBe(true);
    expect(details.taskId).toStartWith("task_");
    expect(textOf(result)).toContain("background");

    await profile.processes.killAll();
  });

  test("task_list reports started tasks", async () => {
    const profile = await codingProfile({ root: await scratch() });
    const tools = toolsOf(profile);
    await run(tools.get("bash"), { command: "sleep 5", run_in_background: true });

    const listed = await run(tools.get("task_list"), {});
    expect(textOf(listed)).toContain("sleep 5");
    expect(textOf(listed)).toContain("running");

    await profile.processes.killAll();
  });

  test("task_output and task_kill operate on a real process", async () => {
    const profile = await codingProfile({ root: await scratch() });
    const tools = toolsOf(profile);

    const started = await run(tools.get("bash"), {
      command: "echo hello-from-background; sleep 5",
      run_in_background: true,
    });
    const taskId = (started.details as { taskId: string }).taskId;

    await Bun.sleep(300);
    const output = await run(tools.get("task_output"), { taskId, timeoutMs: 0 });
    expect(textOf(output)).toContain("hello-from-background");

    const killed = await run(tools.get("task_kill"), { taskId });
    expect(textOf(killed)).toContain("Killed");
    await profile.processes.wait(taskId);
  });

  test("task_write_stdin drives an interactive process", async () => {
    const profile = await codingProfile({ root: await scratch() });
    const tools = toolsOf(profile);

    // `cat` echoes whatever is written to its stdin — a stand-in for a REPL.
    const started = await run(tools.get("bash"), { command: "cat", run_in_background: true });
    const taskId = (started.details as { taskId: string }).taskId;

    await run(tools.get("task_write_stdin"), { taskId, data: "ping\n" });
    await Bun.sleep(300);

    const output = await run(tools.get("task_output"), { taskId, timeoutMs: 0 });
    expect(textOf(output)).toContain("ping");

    await run(tools.get("task_kill"), { taskId });
    await profile.processes.wait(taskId);
  });

  test("a task that exits reports its status and code", async () => {
    const profile = await codingProfile({ root: await scratch() });
    const tools = toolsOf(profile);

    const started = await run(tools.get("bash"), {
      command: "echo done; exit 3",
      run_in_background: true,
    });
    const taskId = (started.details as { taskId: string }).taskId;

    await Bun.sleep(400);
    const output = await run(tools.get("task_output"), { taskId, timeoutMs: 0 });
    expect(textOf(output)).toContain("done");
    expect(textOf(output)).toContain("exit 3");
  });

  test("unknown task ids are errors, not crashes", async () => {
    const profile = await codingProfile({ root: await scratch() });
    const tools = toolsOf(profile);
    for (const name of ["task_output", "task_kill"]) {
      const result = await run(tools.get(name), { taskId: "task_999" });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("No such task");
    }
  });

  test("session exit kills owned processes by default", async () => {
    const profile = await codingProfile({ root: await scratch() });
    const tools = toolsOf(profile);
    await run(tools.get("bash"), { command: "sleep 30", run_in_background: true });
    expect(profile.processes.runningCount).toBe(1);

    // What a surface calls when the session ends.
    await profile.processes.killAll();
    expect(profile.processes.runningCount).toBe(0);
  });

  test("task_detach is the explicit session-cleanup escape hatch", async () => {
    const root = await scratch();
    const marker = join(root, "detached.txt");
    const profile = await codingProfile({ root });
    const tools = toolsOf(profile);
    const started = await run(tools.get("bash"), {
      command: `sleep 0.2; echo survived > ${marker}`,
      run_in_background: true,
    });
    const taskId = (started.details as { taskId: string }).taskId;

    const detached = await run(tools.get("task_detach"), { taskId });
    expect(textOf(detached)).toContain("Detached");
    await profile.processes.killAll();
    expect(profile.processes.get(taskId)?.status).toBe("running");

    await profile.processes.wait(taskId);
    expect(await readFile(marker, "utf8")).toContain("survived");
  });
});

describe("PTY-backed task sessions", () => {
  test("stdin, stdout, and stderr are attached to a terminal", async () => {
    const manager = new ProcessManager(shellSpawner(await scratch()));
    const task = manager.start(
      "if [ -t 0 ]; then input=tty; else input=pipe; fi; " +
        "if [ -t 1 ]; then output=tty; else output=pipe; fi; " +
        "if [ -t 2 ]; then error=tty; else error=pipe; fi; " +
        'printf "stdin=%s stdout=%s stderr=%s\\n" "$input" "$output" "$error"',
    );

    await manager.wait(task.id);
    expect(manager.output(task.id, "start")?.text).toContain("stdin=tty stdout=tty stderr=tty");
  });

  test("drives an interactive prompt through terminal input", async () => {
    const manager = new ProcessManager(shellSpawner(await scratch()));
    const task = manager.start('printf "name? "; read name; printf "hello:%s\\n" "$name"');
    manager.writeStdin(task.id, "mu\n");

    await manager.wait(task.id);
    const output = manager.output(task.id, "start")?.text ?? "";
    expect(output).toContain("name?");
    expect(output).toContain("hello:mu");
  });

  test("resizes the child terminal", async () => {
    const manager = new ProcessManager(shellSpawner(await scratch()));
    const task = manager.start("stty size; read line; stty size", { cols: 93, rows: 31 });
    await Bun.sleep(100);
    expect(manager.resize(task.id, 120, 40)).toBe(true);
    manager.writeStdin(task.id, "continue\n");

    await manager.wait(task.id);
    const output = manager.output(task.id, "start")?.text ?? "";
    expect(output).toContain("31 93");
    expect(output).toContain("40 120");
  });

  test("preserves ANSI output and split UTF-8 sequences", async () => {
    const manager = new ProcessManager(shellSpawner(await scratch()));
    const task = manager.start(
      "printf '\\033[31mred\\033[0m '; printf '\\360\\237'; sleep 0.1; printf '\\230\\200\\n'",
    );

    await manager.wait(task.id);
    const output = manager.output(task.id, "start")?.text ?? "";
    expect(output).toContain("\u001b[31mred\u001b[0m");
    expect(output).toContain("😀");
    expect(output).not.toContain("�");
    expect(manager.get(task.id)?.outputBytes).toBe(new TextEncoder().encode(output).length);
  });
});

describe("exit wakes an idle agent", () => {
  test("an exit produces a follow-up notification naming the task", async () => {
    const notifications: string[] = [];
    const manager = new ProcessManager(shellSpawner(await scratch()), {
      onExited: (task) => notifications.push(exitNotification(task)),
    });

    manager.start("exit 0");
    await Bun.sleep(400);

    expect(notifications.length).toBe(1);
    expect(notifications[0]).toContain("finished successfully");
    expect(notifications[0]).toContain("task_output");
  });

  test("the coding profile publishes task events and resumes an idle Agent", async () => {
    const profile = await codingProfile({ root: await scratch(), home: await scratch() });
    const provider = new FakeProvider([
      {
        content: [
          {
            type: "toolCall",
            id: "c1",
            name: "bash",
            arguments: {
              command: "sleep 0.15; echo background-done",
              run_in_background: true,
            },
          },
        ],
      },
      { content: [{ type: "text", text: "waiting for the task" }] },
      { content: [{ type: "text", text: "the task finished" }] },
    ]);
    const agent = new Agent(
      await optionsFromProfile(profile, "fake/fake-1", {
        model: fakeModel,
        provider,
        permissions: [{ permission: "*", pattern: "*", action: "allow" }],
      }),
    );
    const eventTypes: string[] = [];
    agent.subscribe((event) => {
      eventTypes.push(event.type);
    });

    await agent.run("start a background command");
    const task = profile.processes.list()[0];
    expect(task).toBeDefined();
    await profile.processes.wait(task?.id ?? "");
    await agent.waitForIdle();

    expect(provider.callCount).toBe(3);
    expect(eventTypes).toContain("task_started");
    expect(eventTypes).toContain("task_output");
    expect(eventTypes).toContain("task_exited");
    expect(JSON.stringify(provider.requests[2]?.messages)).toContain("Background task task_1");

    // The notification is written for the model, so it is tagged context in the
    // session rather than a turn the user appears to have typed. The transcript
    // already reports the exit through the task's own row.
    const notice = agent.session
      .messagesAt()
      .find((message) =>
        message.content.some(
          (block) => block.type === "text" && block.text.includes("Background task task_1"),
        ),
      );
    expect(notice?.role).toBe("custom");
    expect(JSON.stringify(provider.requests[2]?.messages)).toContain("<background_task>");
    await agent.shutdown();
  });
});

describe("killing a task terminates its descendants", () => {
  test("a grandchild process does not survive task_kill", async () => {
    const root = await scratch();
    const marker = join(root, "alive.txt");
    const manager = new ProcessManager(shellSpawner(root));

    // The shell starts a background loop that keeps touching a file. If the
    // descendant survives the kill, the file keeps changing afterwards.
    const task = manager.start(
      `bash -c 'while true; do date +%s%N > ${marker}; sleep 0.05; done' & wait`,
    );
    await Bun.sleep(400);
    expect(manager.get(task.id)?.status).toBe("running");

    manager.kill(task.id);
    await manager.wait(task.id);

    const first = await readFile(marker, "utf8").catch(() => "");
    await Bun.sleep(400);
    const second = await readFile(marker, "utf8").catch(() => "");

    // No further writes means the whole tree is gone.
    expect(second).toBe(first);
  });

  test("killAll also takes descendants with it", async () => {
    const root = await scratch();
    const marker = join(root, "alive2.txt");
    const manager = new ProcessManager(shellSpawner(root));
    manager.start(`bash -c 'while true; do date +%s%N > ${marker}; sleep 0.05; done' & wait`);
    await Bun.sleep(400);

    await manager.killAll();

    const first = await readFile(marker, "utf8").catch(() => "");
    await Bun.sleep(400);
    expect(await readFile(marker, "utf8").catch(() => "")).toBe(first);
  });
});

describe("moving a running bash command to the background", () => {
  test("the process becomes a task with its output so far and outlives the call", async () => {
    const root = await scratch();
    const exited: number[] = [];
    const profile = await codingProfile({
      root,
      home: await scratch(),
      processEvents: { onExited: (task) => exited.push(task.exitCode ?? -1) },
    });
    const bash = toolsOf(profile).get("bash") as AnyTool;
    const background = new AbortController();
    let printed = "";

    const pending = bash.execute(
      "t1",
      { command: "echo first; sleep 1; echo second", timeoutMs: 600 },
      signal,
      (partial) => {
        printed += partial.map((block) => (block.type === "text" ? block.text : "")).join("");
        if (printed.includes("first")) background.abort();
      },
      background.signal,
    );
    const result = await pending;
    const details = result.details as { taskId: string; background: boolean };
    expect(details.background).toBe(true);
    expect(textOf(result)).toContain(`moved this command to the background as ${details.taskId}`);
    expect(textOf(result)).toContain("first");

    const task = await profile.processes.wait(details.taskId);
    expect(task?.status).toBe("exited");
    expect(task?.exitCode).toBe(0);
    expect(task?.acceptsInput).toBe(false);
    const output = profile.processes.output(details.taskId)?.text ?? "";
    expect(output).toContain("first");
    expect(output).toContain("second");
    expect(exited).toEqual([0]);
  }, 60_000);

  test("only foreground calls can move", async () => {
    const profile = await codingProfile({ root: await scratch(), home: await scratch() });
    const bash = toolsOf(profile).get("bash") as AnyTool;
    expect(bash.canBackground?.({ command: "sleep 5" })).toBe(true);
    expect(bash.canBackground?.({ command: "sleep 5", run_in_background: true })).toBe(false);
  });
});

describe("the user stopping a background task", () => {
  test("the task is killed and recorded for the model without waking a turn", async () => {
    const profile = await codingProfile({ root: await scratch(), home: await scratch() });
    const provider = new FakeProvider([
      {
        content: [
          {
            type: "toolCall",
            id: "c1",
            name: "bash",
            arguments: { command: "sleep 30", run_in_background: true },
          },
        ],
      },
      { content: [{ type: "text", text: "started it" }] },
    ]);
    const agent = new Agent(
      await optionsFromProfile(profile, "fake/fake-1", {
        model: fakeModel,
        provider,
        permissions: [{ permission: "*", pattern: "*", action: "allow" }],
      }),
    );

    await agent.run("start a background command");
    expect(agent.stopBackgroundWork("task_1")).toBe(true);
    const task = await profile.processes.wait("task_1");
    await agent.waitForSettled();

    expect(task?.status).toBe("killed");
    expect(provider.callCount).toBe(2);
    const notice = agent.session
      .messagesAt()
      .find((message) => message.role === "custom" && message.customType === "background_task");
    expect(JSON.stringify(notice?.content)).toContain(
      "The user you are working with stopped background task task_1",
    );
    expect(agent.stopBackgroundWork("task_1")).toBe(false);
    await agent.shutdown();
  }, 60_000);
});

describe("waiting on background tasks", () => {
  const start = async (tools: Map<string, AnyTool>, command: string) => {
    const started = await run(tools.get("bash"), { command, run_in_background: true });
    return (started.details as { taskId: string }).taskId;
  };

  test("task_output returns the moment the task exits", async () => {
    const profile = await codingProfile({ root: await scratch() });
    const tools = toolsOf(profile);
    const taskId = await start(tools, "sleep 0.3; echo done-now");
    const began = Date.now();
    const output = await run(tools.get("task_output"), { taskId, timeoutMs: 10_000 });
    expect(Date.now() - began).toBeLessThan(3_000);
    expect(textOf(output)).toContain("done-now");
    expect(textOf(output)).toContain("[exited (exit 0)]");
    await profile.processes.killAll();
  });

  test("a wait that runs out says so, and Esc ends a wait early", async () => {
    const profile = await codingProfile({ root: await scratch() });
    const tools = toolsOf(profile);
    const taskId = await start(tools, "sleep 5");
    const output = await run(tools.get("task_output"), { taskId, timeoutMs: 200 });
    expect(textOf(output)).toContain("[still running after waiting 200ms]");
    expect(output.details).toMatchObject({ status: "running", waitedMs: 200 });

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const began = Date.now();
    const cancelled = await (tools.get("task_output") as AnyTool).execute(
      "t2",
      { taskId, timeoutMs: 60_000 },
      controller.signal,
    );
    expect(Date.now() - began).toBeLessThan(2_000);
    expect(textOf(cancelled)).toContain("[still running; the wait was cancelled]");
    expect(cancelled.details).toMatchObject({ status: "running", waitCancelled: true });
    await profile.processes.killAll();
  });

  test("a waiting call streams the task's new output into its row", async () => {
    const profile = await codingProfile({ root: await scratch() });
    const tools = toolsOf(profile);
    const taskId = await start(tools, "echo first-line; sleep 1.5; echo second-line");
    const updates: string[] = [];
    await (tools.get("task_output") as AnyTool).execute(
      "t3",
      { taskId, timeoutMs: 10_000 },
      signal,
      (partial) => {
        for (const block of partial) if (block.type === "text") updates.push(block.text);
      },
    );
    expect(updates.some((text) => text.includes("first-line"))).toBe(true);
    await profile.processes.killAll();
  });

  test("the model reads task and command output without terminal control sequences", async () => {
    const profile = await codingProfile({ root: await scratch() });
    const tools = toolsOf(profile);
    const command = "printf '\\033[32m✓\\033[0m passed\\n'; printf '10%%\\r50%%\\r100%%\\n'";
    const taskId = await start(tools, command);
    const background = textOf(await run(tools.get("task_output"), { taskId, timeoutMs: 5_000 }));
    const foreground = textOf(await run(tools.get("bash"), { command }));
    for (const text of [background, foreground]) {
      expect(text).toContain("✓ passed");
      expect(text).toContain("100%");
      expect(text).not.toContain("\u001b");
      expect(text).not.toContain("50%");
    }
    await profile.processes.killAll();
  });

  const agentFor = async (turns: ConstructorParameters<typeof FakeProvider>[0]) => {
    const profile = await codingProfile({ root: await scratch(), home: await scratch() });
    const provider = new FakeProvider(turns);
    const agent = new Agent(
      await optionsFromProfile(profile, "fake/fake-1", {
        model: fakeModel,
        provider,
        permissions: [{ permission: "*", pattern: "*", action: "allow" }],
      }),
    );
    return { profile, provider, agent };
  };

  test("an exit during a run reaches the model in that run, without waking another", async () => {
    const { profile, provider, agent } = await agentFor([
      {
        content: [
          {
            type: "toolCall",
            id: "c1",
            name: "bash",
            arguments: { command: "sleep 0.1", run_in_background: true },
          },
        ],
      },
      {
        content: [
          { type: "toolCall", id: "c2", name: "bash", arguments: { command: "sleep 0.6" } },
        ],
      },
      { content: [{ type: "text", text: "saw the exit" }] },
    ]);
    await agent.run("start it and keep working");
    await agent.waitForIdle();
    await Bun.sleep(100);

    expect(provider.callCount).toBe(3);
    expect(JSON.stringify(provider.requests[2]?.messages)).toContain("Background task task_1");
    await agent.shutdown();
    await profile.processes.killAll();
  });

  test("an exit a waiting task_output reports is not announced again", async () => {
    const { profile, provider, agent } = await agentFor([
      {
        content: [
          {
            type: "toolCall",
            id: "c1",
            name: "bash",
            arguments: { command: "sleep 0.2", run_in_background: true },
          },
        ],
      },
      {
        content: [
          {
            type: "toolCall",
            id: "c2",
            name: "task_output",
            arguments: { taskId: "task_1", timeoutMs: 5_000 },
          },
        ],
      },
      { content: [{ type: "text", text: "done" }] },
    ]);
    await agent.run("start it and wait");
    await agent.waitForIdle();
    await Bun.sleep(100);

    expect(provider.callCount).toBe(3);
    const third = JSON.stringify(provider.requests[2]?.messages);
    expect(third).toContain("exited (exit 0)");
    expect(third).not.toContain("Background task task_1");
    await agent.shutdown();
    await profile.processes.killAll();
  });
});

describe("a background task's full output is saved beside the session", () => {
  const start = async (tools: Map<string, AnyTool>, command: string) => {
    const started = await run(tools.get("bash"), { command, run_in_background: true });
    return (started.details as { taskId: string }).taskId;
  };

  test("output past the in-memory buffer is all in the file task_output points to", async () => {
    const output = await scratch();
    const notices: string[] = [];
    const profile = await codingProfile({ root: await scratch(), outputFolder: output });
    profile.processes.setEvents({
      onExited: (task) => notices.push(exitNotification(task)),
    });
    const tools = toolsOf(profile);
    const taskId = await start(tools, "seq 1 20000");

    const result = await run(tools.get("task_output"), { taskId, timeoutMs: 30_000 });
    const text = textOf(result);
    expect(text).toContain("[exited (exit 0)]");
    const file = (result.details as { outputFile?: string }).outputFile as string;
    expect(file.startsWith(output)).toBe(true);
    expect(text).toContain(`The full output is saved at ${file};`);
    expect(text).not.toContain("grows as the task runs");
    const lines = (await readFile(file, "utf8")).trimEnd().split(/\r?\n/);
    expect(lines.length).toBe(20000);
    expect(lines[9999]).toBe("10000");
    expect(notices[0]).toContain(`full output is saved at ${file}`);
  }, 60_000);

  test("a running task's file is readable while it runs", async () => {
    const profile = await codingProfile({ root: await scratch(), outputFolder: await scratch() });
    const tools = toolsOf(profile);
    const taskId = await start(tools, "seq 1 5000; sleep 5");
    let text = "";
    for (let i = 0; i < 50 && !text.includes("saved at"); i++) {
      text = textOf(await run(tools.get("task_output"), { taskId, full: true, timeoutMs: 200 }));
    }
    expect(text).toContain("grows as the task runs");
    const file = profile.processes.get(taskId)?.outputLog as string;
    expect((await readFile(file, "utf8")).split(/\r?\n/)).toContain("5000");
    await profile.processes.killAll();
  }, 60_000);

  test("short output needs no pointer, and no folder means no file", async () => {
    const profile = await codingProfile({ root: await scratch() });
    const tools = toolsOf(profile);
    const taskId = await start(tools, "seq 1 20000");
    const result = await run(tools.get("task_output"), { taskId, timeoutMs: 30_000 });
    expect(profile.processes.get(taskId)?.outputLog).toBeUndefined();
    expect(textOf(result)).not.toContain("saved at");

    const kept = await codingProfile({ root: await scratch(), outputFolder: await scratch() });
    const keptTools = toolsOf(kept);
    const short = await start(keptTools, "echo hi");
    const read = await run(keptTools.get("task_output"), { taskId: short, timeoutMs: 10_000 });
    expect(textOf(read)).toContain("hi");
    expect(textOf(read)).not.toContain("saved at");
  }, 60_000);

  test("a command moved to the background keeps what it printed before the move", async () => {
    const profile = await codingProfile({
      root: await scratch(),
      home: await scratch(),
      outputFolder: await scratch(),
    });
    const bash = toolsOf(profile).get("bash") as AnyTool;
    const background = new AbortController();
    let printed = "";
    const result = await bash.execute(
      "t1",
      { command: "seq 1 8000; sleep 1; seq 8001 16000" },
      signal,
      (partial) => {
        printed += partial.map((block) => (block.type === "text" ? block.text : "")).join("");
        if (printed.includes("8000")) background.abort();
      },
      background.signal,
    );
    const taskId = (result.details as { taskId: string }).taskId;
    const task = await profile.processes.wait(taskId);
    const lines = (await readFile(task?.outputLog as string, "utf8")).trimEnd().split(/\r?\n/);
    expect(lines.length).toBe(16000);
    expect(lines[0]).toBe("1");
    expect(lines.at(-1)).toBe("16000");
  }, 60_000);
});
