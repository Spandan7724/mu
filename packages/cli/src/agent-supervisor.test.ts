import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentSupervisor, dispatchEnvironment, parseWorkerOutput } from "./agent-supervisor.ts";
import { AgentViewClient } from "./agent-view-client.ts";
import { createManagedSessionRecord, type ManagedSessionRecord } from "./agent-view-state.ts";
import {
  AgentViewRosterStore,
  acquireSessionOwnership,
  agentViewPaths,
  isProcessAlive,
  readSessionOwnership,
  updateSessionOwnershipWorker,
} from "./agent-view-store.ts";

const roots: string[] = [];
const fixture = join(import.meta.dir, "../testing/agent-worker-fixture.ts");
const closeFixture = join(import.meta.dir, "../testing/agent-supervisor-close-fixture.ts");
const dispatchClientFixture = join(
  import.meta.dir,
  "../testing/agent-view-dispatch-client-fixture.ts",
);

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const waitFor = async (predicate: () => boolean | Promise<boolean>, timeout = 2_000) => {
  const deadline = Date.now() + timeout;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error("timed out waiting for supervisor state");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

const dispatchFromSeparateClient = async (
  root: string,
  prompt: string,
  profile: string,
): Promise<{ dispatchError: string; record?: ManagedSessionRecord }> => {
  const client = Bun.spawn([process.execPath, dispatchClientFixture, root, prompt, profile], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  const stdoutPromise = new Response(client.stdout).text();
  const stderrPromise = new Response(client.stderr).text();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const exitCode = await Promise.race([
      client.exited,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error("isolated dispatch client timed out")), 6_000);
      }),
    ]);
    const stdout = await stdoutPromise;
    const stderr = await stderrPromise;
    if (exitCode !== 0 || stderr) {
      throw new Error(`isolated dispatch client exited with code ${exitCode}: ${stderr}`);
    }
    return JSON.parse(stdout) as { dispatchError: string; record?: ManagedSessionRecord };
  } finally {
    if (timeout) clearTimeout(timeout);
    if (client.exitCode === null) client.kill("SIGKILL");
    await client.exited;
  }
};

describe("agent supervisor", () => {
  test("forwards canonical and namespaced profile environment only", () => {
    expect(
      dispatchEnvironment({
        HOME: "/private",
        PATH: "/bin",
        MU_PROFILE_CUSTOM_TOKEN: "profile-value",
        UNRELATED: "drop-me",
      }),
    ).toEqual({ PATH: "/bin", MU_PROFILE_CUSTOM_TOKEN: "profile-value" });
  });

  test("shuts down after its last client disconnects with no worker runtimes", async () => {
    const root = await mkdtemp(join(tmpdir(), "mu-supervisor-test-"));
    roots.push(root);
    const paths = agentViewPaths(root);
    const supervisor = new AgentSupervisor({ paths, supervisorIdleMs: 20 });
    await supervisor.start();
    const client = new AgentViewClient({ paths, scope: "project", cwd: root });
    await client.connect(false);
    client.close();
    await supervisor.wait();
  });

  test("an explicit client request gracefully stops the supervisor", async () => {
    const root = await mkdtemp(join(tmpdir(), "mu-supervisor-test-"));
    roots.push(root);
    const paths = agentViewPaths(root);
    const supervisor = new AgentSupervisor({ paths, supervisorIdleMs: -1 });
    await supervisor.start();
    const client = new AgentViewClient({ paths, scope: "project", cwd: root });
    await client.connect(false);
    await client.shutdownSupervisor();
    await supervisor.wait();
    client.close();
  });

  test("client stop falls back to the handshake PID for an older supervisor", async () => {
    const root = await mkdtemp(join(tmpdir(), "mu-supervisor-test-"));
    roots.push(root);
    const paths = agentViewPaths(root);
    const server = createServer((socket) => {
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => {
        for (const line of chunk.trim().split("\n")) {
          const request = JSON.parse(line) as { type: string };
          if (request.type === "hello") {
            socket.write(`${JSON.stringify({ type: "hello", version: 1, pid: 4242 })}\n`);
            socket.write(`${JSON.stringify({ type: "snapshot", records: [] })}\n`);
          } else {
            socket.write(`${JSON.stringify({ type: "error", message: "invalid request: old" })}\n`);
          }
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(paths.endpoint, resolve));
    const client = new AgentViewClient({ paths, scope: "project", cwd: root });
    try {
      await client.connect(false);
      let target: { pid: number; signal: string | number | undefined } | undefined;
      await client.shutdownSupervisor((pid, signal) => {
        target = { pid, signal };
        return true;
      });
      expect(target).toEqual({ pid: 4242, signal: "SIGTERM" });
    } finally {
      client.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("an older supervisor's refusal of a newer field fails that request at once", async () => {
    const root = await mkdtemp(join(tmpdir(), "mu-supervisor-test-"));
    roots.push(root);
    const paths = agentViewPaths(root);
    const refusal =
      'invalid request: [{"code":"unrecognized_keys","keys":["images"],"message":"Unrecognized key"}]';
    const server = createServer((socket) => {
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => {
        for (const line of chunk.trim().split("\n")) {
          const request = JSON.parse(line);
          if (request.type === "hello") {
            socket.write(`${JSON.stringify({ type: "hello", version: 1, pid: 4242 })}\n`);
            socket.write(`${JSON.stringify({ type: "snapshot", records: [] })}\n`);
          } else if (request.images || request.browser || request.allowAll || request.op?.images) {
            socket.write(`${JSON.stringify({ type: "error", message: refusal })}\n`);
          } else {
            setTimeout(
              () => socket.write(`${JSON.stringify({ type: "ok", id: request.id })}\n`),
              50,
            );
          }
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(paths.endpoint, resolve));
    const client = new AgentViewClient({ paths, scope: "project", cwd: root });
    const task = { prompt: "look", cwd: root, profile: "coding" };
    const images = [{ path: "/tmp/a", offset: 4 }];
    try {
      await client.connect(false);
      const plain = client.dispatch(task);
      for (const refused of [
        () => client.dispatch({ ...task, images }),
        () => client.dispatch({ ...task, profile: "browser", browser: { headless: true } }),
        () => client.dispatch({ ...task, allowAll: true }),
        () => client.sessionOp("s1", { type: "input", text: "look", images }),
      ])
        await expect(refused()).rejects.toThrow("mu agents stop");
      await plain;
    } finally {
      client.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("the supervisor names the request it refuses", async () => {
    const root = await mkdtemp(join(tmpdir(), "mu-supervisor-test-"));
    roots.push(root);
    const paths = agentViewPaths(root);
    const supervisor = new AgentSupervisor({ paths });
    await supervisor.start();
    const client = new AgentViewClient({ paths, scope: "project", cwd: root });
    try {
      await client.connect(false);
      const task = { prompt: "look", cwd: root, profile: "browser" };
      const future = { headless: true, fromTheFuture: true };
      await expect(client.dispatch({ ...task, browser: future })).rejects.toThrow("mu agents stop");
      await expect(client.dispatch({ ...task, prompt: "" })).rejects.toThrow("invalid request");
      expect(client.records).toEqual([]);
    } finally {
      client.close();
      await supervisor.close();
    }
  });

  test("--allow-all reaches the worker and yields to a mode chosen later", async () => {
    const root = await mkdtemp(join(tmpdir(), "mu-supervisor-test-"));
    roots.push(root);
    const paths = agentViewPaths(root);
    const spawned: string[][] = [];
    const supervisor = new AgentSupervisor({
      paths,
      completedIdleMs: 20,
      command: (args) => {
        spawned.push(args);
        return [process.execPath, fixture, ...args];
      },
    });
    await supervisor.start();
    const client = new AgentViewClient({ paths, scope: "project", cwd: root });
    const idle = (id: string) =>
      waitFor(async () => (await readSessionOwnership(paths, id)) === undefined);
    try {
      await client.connect(false);
      await client.dispatch({
        prompt: "finish then idle",
        cwd: root,
        profile: "coding",
        permissionMode: "plan-readonly",
        allowAll: true,
      });
      await waitFor(() => client.records[0]?.state === "completed");
      const id = client.records[0]?.sessionId ?? "";
      await idle(id);
      await client.sessionOp(id, { type: "input", text: "continue" });
      await client.attach(id);
      await client.sessionOp(id, { type: "permission_mode", id: "accept-edits" });
      await client.detach(id);
      await idle(id);
      await client.sessionOp(id, { type: "input", text: "continue again" });
      await waitFor(() => spawned.length === 3);
      const permission = (args: string[]) =>
        args.filter((arg, index) => /allow|permission/.test(arg + (args[index - 1] ?? "")));
      expect(spawned.map(permission)).toEqual([
        ["--allow-all"],
        ["--allow-all"],
        ["--permission-mode", "accept-edits"],
      ]);
    } finally {
      client.close();
      await supervisor.close();
    }
  });

  test("idle shutdown does not stop a worker after the viewer disconnects", async () => {
    const root = await mkdtemp(join(tmpdir(), "mu-supervisor-test-"));
    roots.push(root);
    const paths = agentViewPaths(root);
    const supervisor = new AgentSupervisor({
      paths,
      supervisorIdleMs: 20,
      command: (args) => [process.execPath, fixture, ...args],
    });
    await supervisor.start();
    const first = new AgentViewClient({ paths, scope: "project", cwd: root });
    await first.connect(false);
    await first.dispatch({ prompt: "slow work", cwd: root, profile: "coding" });
    first.close();
    await Bun.sleep(50);
    const second = new AgentViewClient({ paths, scope: "project", cwd: root });
    try {
      await second.connect(false);
      await waitFor(() => second.records[0]?.state === "completed");
    } finally {
      second.close();
      await supervisor.close();
    }
  });

  test("hosts independent workers after a viewer disconnect and supports attach/remove semantics", async () => {
    const root = await mkdtemp(join(tmpdir(), "mu-supervisor-test-"));
    roots.push(root);
    const paths = agentViewPaths(root);
    const supervisor = new AgentSupervisor({
      paths,
      forceStopMs: 500,
      command: (args) => [process.execPath, fixture, ...args],
    });
    await supervisor.start();
    const first = new AgentViewClient({ paths, scope: "project", cwd: root });
    try {
      await first.connect(false);
      await first.dispatch({ prompt: "slow one", cwd: root, profile: "coding" });
      await first.dispatch({ prompt: "fast two", cwd: root, profile: "coding" });
      expect(first.records).toHaveLength(2);
      first.close();

      const second = new AgentViewClient({ paths, scope: "project", cwd: root });
      await second.connect(false);
      expect(second.records).toHaveLength(2);
      await waitFor(
        () =>
          second.records.length === 2 &&
          second.records.every((record) => record.state === "completed"),
      );
      const target = second.records[0];
      expect(target).toBeDefined();
      const attachment = await second.attach(target?.sessionId ?? "");
      expect(attachment.messages.length).toBeGreaterThan(0);
      expect(attachment.commands?.[0]?.label).toBe("cost");
      await second.detach(target?.sessionId ?? "");
      await second.stop(target?.sessionId ?? "");
      await waitFor(
        () =>
          second.records.find((record) => record.sessionId === target?.sessionId)?.state ===
          "stopped",
      );
      await second.remove(target?.sessionId ?? "");
      await waitFor(() => second.records.length === 1);
      second.close();
    } finally {
      await supervisor.close();
    }
  });

  test("one session can wait for permission while another completes", async () => {
    const root = await mkdtemp(join(tmpdir(), "mu-supervisor-test-"));
    roots.push(root);
    const paths = agentViewPaths(root);
    const supervisor = new AgentSupervisor({
      paths,
      command: (args) => [process.execPath, fixture, ...args],
    });
    await supervisor.start();
    const client = new AgentViewClient({ paths, scope: "project", cwd: root });
    try {
      await client.connect(false);
      await client.dispatch({ prompt: "needs permission", cwd: root, profile: "coding" });
      await client.dispatch({ prompt: "independent", cwd: root, profile: "coding" });
      await waitFor(
        () =>
          client.records.some((record) => record.state === "needs_input") &&
          client.records.some((record) => record.state === "completed"),
      );
      const waiting = client.records.find((record) => record.state === "needs_input");
      expect(waiting?.pendingRequest?.description).toBe("Run bun test");
      await client.sessionOp(waiting?.sessionId ?? "", {
        type: "permission_reply",
        requestId: waiting?.pendingRequest?.id ?? "",
        outcome: "allow",
        remember: true,
      });
      await waitFor(() => client.records.every((record) => record.state === "completed"));
    } finally {
      client.close();
      await supervisor.close();
    }
  });

  test("forwards streamed subagent progress without terminating the worker", async () => {
    const root = await mkdtemp(join(tmpdir(), "mu-supervisor-test-"));
    roots.push(root);
    const paths = agentViewPaths(root);
    const supervisor = new AgentSupervisor({
      paths,
      command: (args) => [process.execPath, fixture, ...args],
    });
    await supervisor.start();
    const client = new AgentViewClient({ paths, scope: "project", cwd: root });
    let details: unknown;
    const unsubscribe = client.subscribe((response) => {
      if (response.type === "event" && response.event.type === "tool_execution_update") {
        details = response.event.details;
      }
    });
    try {
      await client.connect(false);
      await client.dispatch({ prompt: "subagent progress", cwd: root, profile: "coding" });
      await waitFor(() => client.records[0]?.state === "completed");
      expect(details).toEqual({
        type: "subagent-progress",
        kind: "task",
        description: "inspect the repository",
      });
    } finally {
      unsubscribe();
      client.close();
      await supervisor.close();
    }
  });

  test("a second supervisor cannot reconcile or rewrite a live supervisor's roster", async () => {
    const root = await mkdtemp(join(tmpdir(), "mu-supervisor-test-"));
    roots.push(root);
    const paths = agentViewPaths(root);
    const first = new AgentSupervisor({
      paths,
      forceStopMs: 500,
      command: (args) => [process.execPath, fixture, ...args],
    });
    await first.start();
    const client = new AgentViewClient({ paths, scope: "project", cwd: root });
    try {
      await client.connect(false);
      await client.dispatch({ prompt: "slow one", cwd: root, profile: "coding" });
      const second = new AgentSupervisor({ paths });
      await expect(second.start()).rejects.toThrow("already running");
      expect(client.records[0]?.state).not.toBe("failed");
    } finally {
      client.close();
      await first.close();
    }
  });

  test("a failed worker spawn becomes a failed row and releases session ownership", async () => {
    const root = await mkdtemp(join(tmpdir(), "mu-supervisor-test-"));
    roots.push(root);
    const paths = agentViewPaths(root);
    const supervisor = new AgentSupervisor({
      paths,
      spawn: (() => {
        throw new Error("spawn boom");
      }) as typeof Bun.spawn,
    });
    await supervisor.start();
    const client = new AgentViewClient({ paths, scope: "project", cwd: root });
    try {
      await client.connect(false);
      // This case verifies durable failure state and ownership cleanup. Request
      // rejection propagation is covered separately below.
      void client
        .dispatch({ prompt: "cannot start", cwd: root, profile: "coding" })
        .catch(() => {});
      await waitFor(() => client.records[0]?.state === "failed");
      expect(client.records).toHaveLength(1);
      expect(client.records[0]?.state).toBe("failed");
      expect(client.records[0]?.lastError).toContain("spawn boom");
      expect(await readSessionOwnership(paths, client.records[0]?.sessionId ?? "")).toBeUndefined();
    } finally {
      client.close();
      await supervisor.close();
    }
  });

  test("close does not depend on a client socket close event", async () => {
    const root = await mkdtemp(join(tmpdir(), "mu-supervisor-test-"));
    roots.push(root);
    const paths = agentViewPaths(root);
    const supervisor = new AgentSupervisor({ paths });
    await supervisor.start();
    let destroyed = false;
    const internals = supervisor as unknown as {
      clients: Set<{
        id: string;
        socket: { destroy(): void };
        scope: string | undefined;
        attachment: string | undefined;
      }>;
    };
    internals.clients.add({
      id: "client-without-close-event",
      socket: {
        destroy: () => {
          destroyed = true;
        },
      },
      scope: undefined,
      attachment: undefined,
    });

    await supervisor.close();

    expect(destroyed).toBe(true);
  });

  test("close is bounded when the server omits its close callback", async () => {
    const root = await mkdtemp(join(tmpdir(), "mu-supervisor-test-"));
    roots.push(root);
    const supervisor = new AgentSupervisor({ paths: agentViewPaths(root) });
    await supervisor.start();
    const internals = supervisor as unknown as {
      server: { close(callback?: () => void): unknown };
    };
    const closeServer = internals.server.close.bind(internals.server);
    internals.server.close = () => closeServer();
    const startedAt = Date.now();

    await supervisor.close();

    expect(Date.now() - startedAt).toBeLessThan(2_000);
  });

  test("close waits for exit cleanup after a worker leaves the runtime roster", async () => {
    const root = await mkdtemp(join(tmpdir(), "mu-supervisor-test-"));
    roots.push(root);
    const supervisor = new AgentSupervisor({ paths: agentViewPaths(root) });
    await supervisor.start();
    let finishExitCleanup = () => {};
    const exitCleanup = new Promise<void>((resolve) => {
      finishExitCleanup = resolve;
    });
    const internals = supervisor as unknown as {
      exitHandlers: Set<Promise<void>>;
    };
    internals.exitHandlers.add(exitCleanup);
    void exitCleanup.then(() => internals.exitHandlers.delete(exitCleanup));
    let closed = false;
    const close = supervisor.close().then(() => {
      closed = true;
    });
    await Bun.sleep(10);
    expect(closed).toBe(false);

    finishExitCleanup();
    await close;
    expect(closed).toBe(true);
  });

  test("close finalizes a dead worker when its exit notification is delayed", async () => {
    const root = await mkdtemp(join(tmpdir(), "mu-supervisor-test-"));
    roots.push(root);
    const paths = agentViewPaths(root);
    const neverExits = new Promise<number>(() => {});
    let spawned: Bun.Subprocess<"pipe", "pipe", "pipe"> | undefined;
    const supervisor = new AgentSupervisor({
      paths,
      forceStopMs: 30,
      command: (args) => [process.execPath, fixture, ...args],
      spawn: ((command, options) => {
        const child = Bun.spawn(command, options) as Bun.Subprocess<"pipe", "pipe", "pipe">;
        spawned = child;
        return new Proxy(child, {
          get(target, property) {
            if (property === "exited") return neverExits;
            return Reflect.get(target, property, target);
          },
        });
      }) as typeof Bun.spawn,
    });
    await supervisor.start();
    const client = new AgentViewClient({ paths, scope: "project", cwd: root });
    try {
      await client.connect(false);
      await client.dispatch({ prompt: "ordinary", cwd: root, profile: "coding" });
      const sessionId = client.records[0]?.sessionId ?? "";
      client.close();

      await supervisor.close();

      expect(await readSessionOwnership(paths, sessionId)).toBeUndefined();
    } finally {
      client.close();
      await supervisor.close().catch(() => {});
      if (spawned?.exitCode === null) spawned.kill("SIGKILL");
      if (spawned) await spawned.exited;
    }
  }, 5_000);

  test("close tolerates worker stdin closing before its exit is observed", async () => {
    const root = await mkdtemp(join(tmpdir(), "mu-supervisor-test-"));
    roots.push(root);
    const paths = agentViewPaths(root);
    const supervisor = new AgentSupervisor({
      paths,
      forceStopMs: 30,
      command: (args) => [process.execPath, fixture, ...args],
    });
    await supervisor.start();
    const client = new AgentViewClient({ paths, scope: "project", cwd: root });
    try {
      await client.connect(false);
      await client.dispatch({ prompt: "ordinary", cwd: root, profile: "coding" });
      const internals = supervisor as unknown as {
        runtimes: Map<string, { process: Bun.Subprocess<"pipe", "pipe", "pipe"> }>;
      };
      const runtime = [...internals.runtimes.values()][0];
      expect(runtime).toBeDefined();
      if (runtime) {
        const child = runtime.process;
        runtime.process = new Proxy(child, {
          get(target, property) {
            if (property === "stdin") {
              return {
                write: () => {
                  throw Object.assign(new Error("broken pipe"), { code: "EPIPE" });
                },
                flush: () => {},
              };
            }
            return Reflect.get(target, property, target);
          },
        });
      }
      client.close();

      await expect(supervisor.close()).resolves.toBeUndefined();
    } finally {
      client.close();
      await supervisor.close();
    }
  });

  test("close clears its force-stop deadline after a graceful worker exit", async () => {
    const child = Bun.spawn([process.execPath, closeFixture], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
    });
    let timedOut = false;
    const exitCode = await Promise.race([
      child.exited,
      Bun.sleep(10_000).then(async () => {
        timedOut = true;
        child.kill("SIGKILL");
        return child.exited;
      }),
    ]);
    const stderr = await new Response(child.stderr).text();

    expect({ timedOut, exitCode, stderr }).toEqual({ timedOut: false, exitCode: 0, stderr: "" });
  }, 20_000);

  test("evicts an idle completed worker without changing completion or losing restartability", async () => {
    const root = await mkdtemp(join(tmpdir(), "mu-supervisor-test-"));
    roots.push(root);
    const paths = agentViewPaths(root);
    const supervisor = new AgentSupervisor({
      paths,
      completedIdleMs: 20,
      command: (args) => [process.execPath, fixture, ...args],
    });
    await supervisor.start();
    const client = new AgentViewClient({ paths, scope: "project", cwd: root });
    try {
      await client.connect(false);
      await client.dispatch({ prompt: "finish then idle", cwd: root, profile: "coding" });
      await waitFor(() => client.records[0]?.state === "completed");
      const sessionId = client.records[0]?.sessionId ?? "";
      await waitFor(async () => (await readSessionOwnership(paths, sessionId)) === undefined);
      expect(client.records[0]?.state).toBe("completed");
      await client.sessionOp(sessionId, { type: "input", text: "continue after eviction" });
      await waitFor(() => client.records[0]?.summary.includes("continue after eviction") === true);
      expect(client.records[0]?.summary).toContain("finished continue after eviction");
    } finally {
      client.close();
      await supervisor.close();
    }
  });

  test("a worker restarted after idle eviction keeps its permission mode and startup flags", async () => {
    const root = await mkdtemp(join(tmpdir(), "mu-supervisor-test-"));
    roots.push(root);
    const paths = agentViewPaths(root);
    const spawned: string[][] = [];
    const supervisor = new AgentSupervisor({
      paths,
      completedIdleMs: 20,
      command: (args) => {
        spawned.push(args);
        return [process.execPath, fixture, ...args];
      },
    });
    await supervisor.start();
    const client = new AgentViewClient({ paths, scope: "project", cwd: root });
    try {
      await client.connect(false);
      await client.dispatch({
        prompt: "finish then idle",
        cwd: root,
        profile: "browser",
        browser: { headless: true, cdpUrl: "http://localhost:9222", browserProfile: "work" },
        permissionMode: "plan-readonly",
        noInstructions: true,
        noCheckpoints: true,
      });
      await waitFor(() => client.records[0]?.state === "completed");
      const sessionId = client.records[0]?.sessionId ?? "";
      await client.attach(sessionId);
      await client.sessionOp(sessionId, { type: "permission_mode", id: "accept-edits" });
      await client.detach(sessionId);
      await waitFor(async () => (await readSessionOwnership(paths, sessionId)) === undefined);
      await client.sessionOp(sessionId, { type: "input", text: "continue after eviction" });
      await waitFor(() => spawned.length === 2);
      for (const args of spawned) {
        expect(args).toContain("--headless");
        expect(args[args.indexOf("--browser-profile") + 1]).toBe("work");
        expect(args[args.indexOf("--cdp") + 1]).toBe("http://localhost:9222");
      }
      expect(JSON.stringify(client.records)).not.toContain("localhost:9222");
      const flags = (args: string[] | undefined) => ({
        mode: args?.[(args?.indexOf("--permission-mode") ?? -2) + 1],
        noInstructions: args?.includes("--no-instructions"),
        noCheckpoints: args?.includes("--no-checkpoints"),
      });
      expect(flags(spawned[0])).toEqual({
        mode: "plan-readonly",
        noInstructions: true,
        noCheckpoints: true,
      });
      expect(spawned[1]).toContain("--resume");
      expect(flags(spawned[1])).toEqual({
        mode: "accept-edits",
        noInstructions: true,
        noCheckpoints: true,
      });
    } finally {
      client.close();
      await supervisor.close();
    }
  });

  test("an operation that starts no run still lets an idle worker be evicted", async () => {
    const root = await mkdtemp(join(tmpdir(), "mu-supervisor-test-"));
    roots.push(root);
    const paths = agentViewPaths(root);
    const supervisor = new AgentSupervisor({
      paths,
      completedIdleMs: 50,
      command: (args) => [process.execPath, fixture, ...args],
    });
    await supervisor.start();
    const client = new AgentViewClient({ paths, scope: "project", cwd: root });
    try {
      await client.connect(false);
      await client.dispatch({ prompt: "finish then idle", cwd: root, profile: "coding" });
      await waitFor(() => client.records[0]?.state === "completed");
      const sessionId = client.records[0]?.sessionId ?? "";
      await client.sessionOp(sessionId, { type: "permission_mode", id: "accept-edits" });
      await waitFor(async () => (await readSessionOwnership(paths, sessionId)) === undefined);
    } finally {
      client.close();
      await supervisor.close();
    }
  });

  test("a reply to an idle worker is not evicted while it runs", async () => {
    const root = await mkdtemp(join(tmpdir(), "mu-supervisor-test-"));
    roots.push(root);
    const paths = agentViewPaths(root);
    let spawns = 0;
    const supervisor = new AgentSupervisor({
      paths,
      completedIdleMs: 20,
      command: (args) => {
        spawns += 1;
        return [process.execPath, fixture, ...args];
      },
    });
    await supervisor.start();
    const client = new AgentViewClient({ paths, scope: "project", cwd: root });
    try {
      await client.connect(false);
      await client.dispatch({ prompt: "finish quickly", cwd: root, profile: "coding" });
      await waitFor(() => client.records[0]?.state === "completed");
      const sessionId = client.records[0]?.sessionId ?? "";
      await client.sessionOp(sessionId, { type: "input", text: "slow follow-up" });
      await waitFor(() => client.records[0]?.summary.includes("finished slow follow-up") === true);
      expect(spawns).toBe(1);
    } finally {
      client.close();
      await supervisor.close();
    }
  });

  test("waits for an evicting worker to exit before accepting work on its replacement", async () => {
    const root = await mkdtemp(join(tmpdir(), "mu-supervisor-test-"));
    roots.push(root);
    const paths = agentViewPaths(root);
    const supervisor = new AgentSupervisor({
      paths,
      completedIdleMs: 10,
      command: (args) => [process.execPath, fixture, ...args],
    });
    await supervisor.start();
    const client = new AgentViewClient({ paths, scope: "project", cwd: root });
    try {
      await client.connect(false);
      await client.dispatch({
        prompt: "finish before eviction",
        cwd: root,
        profile: "slow-shutdown",
      });
      await waitFor(() => client.records[0]?.state === "completed");
      const sessionId = client.records[0]?.sessionId ?? "";
      await Bun.sleep(35);
      await client.sessionOp(sessionId, { type: "input", text: "accepted after eviction" });
      await waitFor(
        () =>
          client.records[0]?.state === "completed" &&
          client.records[0]?.summary.includes("finished accepted after eviction") === true,
      );
      expect(client.records[0]?.state).toBe("completed");
    } finally {
      client.close();
      await supervisor.close();
    }
  });

  test("propagates a worker rejection to the originating client request", async () => {
    const root = await mkdtemp(join(tmpdir(), "mu-supervisor-test-"));
    roots.push(root);
    const paths = agentViewPaths(root);
    const supervisor = new AgentSupervisor({
      paths,
      command: (args) => [process.execPath, fixture, ...args],
    });
    await supervisor.start();
    const client = new AgentViewClient({ paths, scope: "project", cwd: root });
    try {
      await client.connect(false);
      await client.dispatch({ prompt: "ordinary", cwd: root, profile: "coding" });
      await waitFor(() => client.records[0]?.state === "completed");
      const sessionId = client.records[0]?.sessionId ?? "";
      await expect(
        client.sessionOp(sessionId, {
          type: "permission_reply",
          requestId: "not-open",
          outcome: "allow",
        }),
      ).rejects.toThrow("unknown permission request");
      expect(client.records[0]?.lastError).toBeUndefined();
    } finally {
      client.close();
      await supervisor.close();
    }
  });

  test("terminates a stale live worker before fencing and starting its replacement", async () => {
    const root = await mkdtemp(join(tmpdir(), "mu-supervisor-test-"));
    roots.push(root);
    const paths = agentViewPaths(root);
    const store = new AgentViewRosterStore(paths);
    await store.initialize();
    const sessionId = "session-stale-worker";
    const record = {
      ...createManagedSessionRecord({
        sessionId,
        scope: "project",
        prompt: "recover me",
        cwd: root,
        profile: "coding",
      }),
      state: "completed" as const,
    };
    await store.save([record]);
    const staleSupervisorPid = 2_000_000_000;
    expect(isProcessAlive(staleSupervisorPid)).toBe(false);
    let ownership = await acquireSessionOwnership(paths, sessionId, {
      supervisorPid: staleSupervisorPid,
    });
    const orphan = Bun.spawn(
      [
        process.execPath,
        fixture,
        "__agents-worker",
        "--session-id",
        sessionId,
        "--ownership-token",
        ownership.token,
        "--profile",
        "hang",
      ],
      {
        cwd: root,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        detached: process.platform !== "win32",
      },
    );
    ownership = await updateSessionOwnershipWorker(paths, ownership, orphan.pid);
    expect(isProcessAlive(orphan.pid)).toBe(true);

    const supervisor = new AgentSupervisor({
      paths,
      forceStopMs: 100,
      command: (args) => [process.execPath, fixture, ...args],
    });
    await supervisor.start();
    const client = new AgentViewClient({ paths, scope: "project", cwd: root });
    try {
      await client.connect(false);
      const attachment = await client.attach(sessionId);
      expect(attachment.sessionId).toBe(sessionId);
      await Promise.race([
        orphan.exited,
        Bun.sleep(2_000).then(() => {
          throw new Error("stale worker was not terminated");
        }),
      ]);
      const recovered = await readSessionOwnership(paths, sessionId);
      expect(recovered?.token).not.toBe(ownership.token);
      expect(recovered?.workerPid).not.toBe(orphan.pid);
    } finally {
      client.close();
      await supervisor.close();
      if (orphan.exitCode === null) orphan.kill("SIGKILL");
      await orphan.exited;
    }
  });

  test("malformed output and worker crashes become failed rows", async () => {
    const root = await mkdtemp(join(tmpdir(), "mu-supervisor-test-"));
    roots.push(root);
    const paths = agentViewPaths(root);
    const supervisor = new AgentSupervisor({
      paths,
      forceStopMs: 30,
      command: (args) => [process.execPath, fixture, ...args],
    });
    await supervisor.start();
    const client = new AgentViewClient({ paths, scope: "project", cwd: root });
    try {
      await client.connect(false);
      await client.dispatch({ prompt: "malformed output", cwd: root, profile: "coding" });
      await client.dispatch({ prompt: "crash now", cwd: root, profile: "coding" });
      await waitFor(
        () => client.records.length === 2 && client.records.every((row) => row.state === "failed"),
        4_000,
      );
      expect(client.records.map((row) => row.lastError ?? "")).toEqual(
        expect.arrayContaining([
          expect.stringContaining("exited with code 7"),
          expect.stringContaining("could not read: event.taskId"),
        ]),
      );
    } finally {
      client.close();
      await supervisor.close();
    }
  }, 10_000);

  test("rejects stale worker output ownership generations", () => {
    const expectedToken = "10000000-0000-4000-8000-000000000000";
    const staleToken = "20000000-0000-4000-8000-000000000000";
    const output = JSON.stringify({
      type: "ready",
      ownershipToken: staleToken,
      sessionId: "session-1",
      model: "fake/fake-1",
      contextWindow: 10_000,
      thinking: "off",
      thinkingLevels: ["off"],
    });

    expect(() => parseWorkerOutput(output, expectedToken)).toThrow("stale ownership generation");
  });

  test("reports stale worker output to a separate client process", async () => {
    const root = await mkdtemp(join(tmpdir(), "mu-supervisor-test-"));
    roots.push(root);
    const paths = agentViewPaths(root);
    const supervisor = new AgentSupervisor({
      paths,
      forceStopMs: 500,
      command: (args) => [process.execPath, fixture, ...args],
    });
    await supervisor.start();
    try {
      const result = await dispatchFromSeparateClient(root, "stale generation", "stale-output");

      expect(result.dispatchError).toContain("stale ownership generation");
      expect(result.record?.state).toBe("failed");
      expect(result.record?.lastError).toContain("stale ownership generation");
    } finally {
      await supervisor.close();
    }
  }, 15_000);

  test("coalesces duplicate worker termination and performs one force escalation", async () => {
    const terminations: NodeJS.Signals[] = [];
    let releaseGraceful = () => {};
    const gracefulPending = new Promise<void>((resolve) => {
      releaseGraceful = resolve;
    });
    const supervisor = new AgentSupervisor({
      terminateProcess: async (_process, signal) => {
        terminations.push(signal);
        if (signal === "SIGTERM") await gracefulPending;
      },
    });
    const runtime = {
      process: { pid: process.pid, exitCode: null, kill: () => {} },
    };
    const internals = supervisor as unknown as {
      terminateRuntime(candidate: typeof runtime, signal: NodeJS.Signals): Promise<void>;
    };

    const graceful = internals.terminateRuntime(runtime, "SIGTERM");
    const duplicateGraceful = internals.terminateRuntime(runtime, "SIGTERM");
    const force = internals.terminateRuntime(runtime, "SIGKILL");
    const duplicateForce = internals.terminateRuntime(runtime, "SIGKILL");
    releaseGraceful();
    await Promise.all([graceful, duplicateGraceful, force, duplicateForce]);

    expect(duplicateGraceful).toBe(graceful);
    expect(duplicateForce).toBe(force);
    expect(terminations).toEqual(["SIGTERM", "SIGKILL"]);
  });

  test("worker startup timeouts become failed rows", async () => {
    const root = await mkdtemp(join(tmpdir(), "mu-supervisor-test-"));
    roots.push(root);
    const paths = agentViewPaths(root);
    const supervisor = new AgentSupervisor({
      paths,
      workerStartupMs: 500,
      forceStopMs: 30,
      command: (args) => [process.execPath, fixture, ...args],
    });
    await supervisor.start();
    try {
      const result = await dispatchFromSeparateClient(root, "never ready", "hang");

      expect(result.dispatchError).toContain("did not become ready");
      expect(result.record?.state).toBe("failed");
      expect(result.record?.lastError).toContain("did not become ready");
    } finally {
      await supervisor.close();
    }
  }, 10_000);
});
