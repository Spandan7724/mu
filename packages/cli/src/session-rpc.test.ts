import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemorySessionStore } from "@mu-agent/agent";
import { FakeProvider, fakeModel } from "@mu-agent/core/testing";
import { runRpc } from "./rpc.ts";
import { sessionRpcDeps } from "./session-rpc.ts";
import { createCliSessionRuntime } from "./session-runtime.ts";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("RPC ops served for a session runtime", () => {
  test("shell, snapshot, permission modes and command output all answer", async () => {
    const root = await mkdtemp(join(tmpdir(), "mu-session-rpc-"));
    roots.push(root);
    const runtime = await createCliSessionRuntime({
      cwd: root,
      permissions: "forward",
      agentOptions: {
        provider: new FakeProvider([]),
        model: fakeModel,
        session: new MemorySessionStore(),
      },
    });
    const session = await sessionRpcDeps(runtime, () => {});
    const out: Record<string, unknown>[] = [];
    let shellEnded!: () => void;
    const ended = new Promise<void>((resolve) => {
      shellEnded = resolve;
    });
    async function* lines() {
      for (const op of [
        { type: "snapshot" },
        { type: "cycle_permission_mode" },
        { type: "permission_mode", id: "default" },
        { type: "command", text: "/help" },
        { type: "shell", command: "echo hi-from-shell" },
      ]) {
        yield JSON.stringify({ ...op, operationId: op.type });
      }
      await ended;
    }
    try {
      await runRpc(
        {
          write: (line) => {
            const message = JSON.parse(line) as Record<string, unknown>;
            out.push(message);
            const event = message.event as { type?: string } | undefined;
            if (event?.type === "agent_end") shellEnded();
          },
          lines: lines(),
        },
        session.deps,
      );
    } finally {
      session.dispose();
      runtime.cancelPermissions();
      await runtime.agent.shutdown();
    }

    const results = out.filter((message) => message.type === "op_result");
    expect(results.map((result) => [result.operationId, result.ok])).toEqual([
      ["snapshot", true],
      ["cycle_permission_mode", true],
      ["permission_mode", true],
      ["command", true],
      ["shell", true],
    ]);
    const snapshot = out.find((message) => message.type === "snapshot")?.snapshot as {
      permissionModes: { id: string }[];
      permissionMode: string;
      commands: { label: string }[];
    };
    expect(snapshot.permissionModes.length).toBeGreaterThan(1);
    expect(snapshot.permissionMode).toBe("default");
    expect(snapshot.commands.map((command) => command.label)).toContain("help");
    const messages = out
      .filter((message) => message.type === "command_result")
      .map((message) => String(message.message));
    expect(messages[0]).toStartWith("Permissions set to");
    expect(messages[1]).toBe("Permissions set to default.");
    expect(messages[2]).toContain("/compact");
    expect(JSON.stringify(out)).toContain("hi-from-shell");
  });
});
