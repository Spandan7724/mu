import { describe, expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Agent,
  ExtensionHost,
  parseMarkdownCommand,
  registryWithCoreCommands,
  toCommand,
  WireEventDecoder,
} from "@mu-agent/agent";
import { CommandRegistry } from "@mu-agent/core";
import { FakeProvider, fakeModel } from "@mu-agent/core/testing";
import { parseAgentViewRequest } from "./agent-view-protocol.ts";
import { managedOutput } from "./agent-worker.ts";
import { withManagedImages } from "./managed-images.ts";
import { linesFrom, parseOp, type RpcOut, runRpc } from "./rpc.ts";

// Drives the RPC surface exactly as an external script would: ops in, NDJSON out.
function harness(ops: string[], gap = 0) {
  const written: string[] = [];
  const io = {
    write: (line: string) => written.push(line),
    lines: (async function* () {
      for (const op of ops) {
        if (gap) await Bun.sleep(gap);
        yield op;
      }
    })(),
  };
  return { io, written };
}

function parsed(written: string[]): RpcOut[] {
  return written.map((line) => JSON.parse(line) as RpcOut);
}

describe("parseOp", () => {
  test("parses a valid op", () => {
    expect(parseOp('{"type":"input","text":"hi"}')).toEqual({ type: "input", text: "hi" });
    expect(parseOp('{"type":"input","text":"hi","operationId":"op-1"}')).toEqual({
      type: "input",
      text: "hi",
      operationId: "op-1",
    });
  });

  test("malformed JSON reports a parse error rather than throwing", () => {
    expect(parseOp("{not json").type).toBe("parse_error");
    expect(parseOp('"a string"').type).toBe("parse_error");
  });

  test("rejects missing, mistyped, and unknown operation fields", () => {
    expect(parseOp('{"type":"input"}').type).toBe("parse_error");
    expect(parseOp('{"type":"permission_reply","requestId":"p","outcome":"maybe"}').type).toBe(
      "parse_error",
    );
    expect(parseOp('{"type":"abort","extra":true}').type).toBe("parse_error");
    expect(parseOp('{"type":"abort","by":"robot"}').type).toBe("parse_error");
    expect(parseOp('{"type":"abort","by":"user","via":"esc"}').type).toBe("abort");
    expect(parseOp("x".repeat(2_000_001)).type).toBe("parse_error");
  });
});

describe("linesFrom", () => {
  test("splits a chunked stream into lines", async () => {
    const stream = (async function* () {
      yield '{"a":';
      yield '1}\n{"b":2}\n';
      yield "trailing";
    })() as unknown as NodeJS.ReadableStream;

    const lines: string[] = [];
    for await (const line of linesFrom(stream)) lines.push(line);
    expect(lines).toEqual(['{"a":1}', '{"b":2}', "trailing"]);
  });

  test("preserves UTF-8 code points split across binary chunks", async () => {
    const encoded = new TextEncoder().encode('{"text":"🙂"}\n');
    const emojiStart = new TextEncoder().encode('{"text":"').length;
    const stream = (async function* () {
      yield encoded.subarray(0, emojiStart + 1);
      yield encoded.subarray(emojiStart + 1, emojiStart + 3);
      yield encoded.subarray(emojiStart + 3);
    })() as unknown as NodeJS.ReadableStream;

    const lines: string[] = [];
    for await (const line of linesFrom(stream)) lines.push(line);
    expect(lines).toEqual(['{"text":"🙂"}']);
  });
});

describe("runRpc", () => {
  test("announces ready, streams events for an input op, then shuts down", async () => {
    const provider = new FakeProvider([{ content: [{ type: "text", text: "hello rpc" }] }]);
    const agent = new Agent({ provider, model: fakeModel });
    const { io, written } = harness([
      JSON.stringify({ type: "input", text: "hi" }),
      JSON.stringify({ type: "shutdown" }),
    ]);

    await runRpc(io, { agent });
    const out = parsed(written);

    expect(out[0]).toEqual({ type: "ready" });
    expect(out[out.length - 1]).toEqual({ type: "shutdown" });

    const events = out.filter((o) => o.type === "event");
    expect(events.length).toBeGreaterThan(0);
    expect(events[0]?.type === "event" && events[0].event.type).toBe("agent_start");
    // Every line is independently parseable — that is the wire contract.
    for (const line of written) expect(() => JSON.parse(line)).not.toThrow();
  });

  test("managed images survive RPC in order and staging ends on acknowledgement", async () => {
    const png = new Uint8Array(33);
    png.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
    new DataView(png.buffer).setUint32(16, 64);
    new DataView(png.buffer).setUint32(20, 32);
    const image = {
      type: "image" as const,
      mimeType: "image/png",
      data: Buffer.from(png).toString("base64"),
    };
    const prefix = "inspect [image 4 · 64×32]";
    const content = [
      { type: "text" as const, text: prefix },
      image,
      { type: "text" as const, text: " here" },
    ];
    let path = "";
    await withManagedImages(content, async (images) => {
      path = images?.[0]?.path ?? "";
      const op = { type: "input", text: `${prefix} here`, images };
      expect(
        parseAgentViewRequest(JSON.stringify({ type: "session_op", sessionId: "s", id: "a", op })),
      ).toMatchObject({ op });
      const agent = new Agent({
        provider: new FakeProvider([{ content: [{ type: "text", text: "ok" }] }]),
        model: fakeModel,
      });
      const { io, written } = harness([JSON.stringify(op), JSON.stringify({ type: "shutdown" })]);
      await runRpc(io, { agent });
      expect(parsed(written)).toContainEqual(
        expect.objectContaining({
          event: expect.objectContaining({
            type: "message_end",
            message: expect.objectContaining({ role: "user", content }),
          }),
        }),
      );
    });
    expect(await Bun.file(path).exists()).toBe(false);
    const line = JSON.stringify({ content: [{ ...image, data: "x".repeat(2100000) }] });
    expect(JSON.parse(managedOutput(line)).content[0].text).toContain("preview omitted");
  });

  test("input attaches image files by path and refuses ones it cannot send", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mu-rpc-image-"));
    const png = new Uint8Array(33);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
    new DataView(png.buffer).setUint32(16, 64);
    new DataView(png.buffer).setUint32(20, 32);
    await writeFile(join(dir, "shot.png"), png);
    const provider = new FakeProvider([{ content: [{ type: "text", text: "seen" }] }]);
    const agent = new Agent({ provider, model: fakeModel });
    const { io, written } = harness([
      JSON.stringify({
        type: "input",
        text: "what",
        images: [join(dir, "missing.png")],
        operationId: "a",
      }),
      JSON.stringify({
        type: "input",
        text: "what",
        images: [join(dir, "shot.png")],
        operationId: "b",
      }),
      JSON.stringify({ type: "shutdown" }),
    ]);

    await runRpc(io, { agent });
    const results = parsed(written).filter((out) => out.type === "op_result");
    expect(results.map((out) => out.ok)).toEqual([false, true]);
    const user = parsed(written).find(
      (out) =>
        out.type === "event" &&
        out.event.type === "message_end" &&
        out.event.message.role === "user",
    );
    expect(
      user?.type === "event" && user.event.type === "message_end" && user.event.message,
    ).toMatchObject({
      role: "user",
      content: [
        { type: "text", text: "what\n[image 1 · 64×32]" },
        { type: "image", mimeType: "image/png", data: Buffer.from(png).toString("base64") },
      ],
    });
  });

  test("streamed updates carry the delta alone and rebuild into the final message", async () => {
    const provider = new FakeProvider([
      {
        content: [
          { type: "text", text: "Reading." },
          { type: "toolCall", id: "c1", name: "missing", arguments: { path: "a.ts" } },
        ],
      },
      { content: [{ type: "text", text: "done" }] },
    ]);
    const agent = new Agent({ provider, model: fakeModel });
    const { io, written } = harness([
      JSON.stringify({ type: "input", text: "hi" }),
      JSON.stringify({ type: "shutdown" }),
    ]);

    await runRpc(io, { agent });
    const decoder = new WireEventDecoder();
    let lastPartial: unknown;
    let firstFinal: unknown;
    let updates = 0;
    for (const out of parsed(written)) {
      if (out.type !== "event") continue;
      if (out.event.type === "message_update") {
        updates++;
        expect("message" in out.event).toBe(false);
      }
      const event = decoder.decode(out.event);
      if (event.type === "message_update" && firstFinal === undefined) {
        lastPartial = event.message.content;
      }
      if (event.type === "message_end" && event.message.role === "assistant") {
        firstFinal ??= event.message.content;
      }
    }
    expect(updates).toBeGreaterThan(3);
    expect(lastPartial).toEqual(firstFinal);
  });

  test("a thinking op changes the level and reports the change", async () => {
    const agent = new Agent({ provider: new FakeProvider([]), model: fakeModel });
    const { io } = harness([
      JSON.stringify({ type: "thinking", level: "high" }),
      JSON.stringify({ type: "shutdown" }),
    ]);
    const changed: string[] = [];

    await runRpc(io, { agent, onThinkingChange: () => changed.push(agent.thinking) });

    expect(changed).toEqual(["high"]);
  });

  test("a full session: input, steering, permission reply and abort", async () => {
    const provider = new FakeProvider([
      { content: [{ type: "toolCall", id: "c1", name: "gated", arguments: {} }], delayMs: 15 },
      { content: [{ type: "text", text: "done" }] },
    ]);

    let resolvePermission: ((outcome: "allow" | "deny") => void) | undefined;
    const agent = new Agent({
      provider,
      model: fakeModel,
      permissions: [{ permission: "*", pattern: "*", action: "ask" }],
      onPermission: () =>
        new Promise<"allow" | "deny">((resolve) => {
          resolvePermission = resolve;
        }),
      tools: [
        {
          name: "gated",
          description: "needs approval",
          inputSchema: { type: "object" },
          execute: async () => ({ content: [{ type: "text", text: "ran" }] }),
        },
      ],
    });

    const pending = new Map<string, (outcome: "allow" | "deny") => void>();
    const { io, written } = harness(
      [
        JSON.stringify({ type: "input", text: "go" }),
        JSON.stringify({ type: "steer", text: "and also this" }),
        JSON.stringify({ type: "permission_reply", requestId: "PENDING", outcome: "allow" }),
        JSON.stringify({ type: "shutdown" }),
      ],
      25,
    );

    await runRpc(io, {
      agent,
      resolvePermission: (requestId, outcome) => {
        // The harness sends a placeholder id; resolve whatever ask is open.
        if (requestId === "PENDING" && resolvePermission) {
          resolvePermission(outcome);
          return true;
        }
        return pending.has(requestId);
      },
    });

    const out = parsed(written);
    const eventTypes = out
      .filter((o) => o.type === "event")
      .map((o) => (o.type === "event" ? o.event.type : ""));
    expect(eventTypes).toContain("permission_asked");
    expect(eventTypes).toContain("permission_resolved");
    expect(out[out.length - 1]?.type).toBe("shutdown");
  });

  test("an unknown permission id is reported as an error", async () => {
    const provider = new FakeProvider([{ content: [{ type: "text", text: "x" }] }]);
    const agent = new Agent({ provider, model: fakeModel });
    const { io, written } = harness([
      JSON.stringify({ type: "permission_reply", requestId: "nope", outcome: "allow" }),
      JSON.stringify({ type: "shutdown" }),
    ]);
    await runRpc(io, { agent, resolvePermission: () => false });

    const errors = parsed(written).filter((o) => o.type === "error");
    expect(errors.length).toBe(1);
    expect(errors[0]?.type === "error" && errors[0].message).toContain("unknown permission");
  });

  test("permission mode changes report the new mode for attached footers", async () => {
    const agent = new Agent({ provider: new FakeProvider([]), model: fakeModel });
    const { io, written } = harness([
      JSON.stringify({ type: "cycle_permission_mode" }),
      JSON.stringify({ type: "permission_mode", id: "yolo" }),
      JSON.stringify({ type: "shutdown" }),
    ]);
    await runRpc(io, {
      agent,
      cyclePermissionMode: () => "accept edits",
      setPermissionMode: () => "full access",
    });

    const results = parsed(written).filter((out) => out.type === "command_result");
    expect(results.map((out) => out.type === "command_result" && out.data)).toEqual([
      { kind: "permission-mode", label: "accept edits" },
      { kind: "permission-mode", label: "full access" },
    ]);
  });

  test("stop_subagent stops the named background work and rejects an unknown id", async () => {
    const agent = new Agent({ provider: new FakeProvider([]), model: fakeModel });
    const stops: string[] = [];
    let finish: () => void = () => {};
    agent.trackBackground({
      label: "sa-abc123",
      done: new Promise<void>((resolve) => {
        finish = resolve;
      }),
      stop: (reason) => {
        stops.push(reason);
        finish();
      },
    });
    const { io, written } = harness([
      JSON.stringify({ type: "stop_subagent", subagentId: "sa-abc123", operationId: "op-1" }),
      JSON.stringify({ type: "stop_subagent", subagentId: "sa-none", operationId: "op-2" }),
      JSON.stringify({ type: "shutdown" }),
    ]);
    await runRpc(io, { agent });

    expect(stops).toEqual(["user"]);
    expect(parsed(written).filter((out) => out.type === "op_result")).toEqual([
      { type: "op_result", operationId: "op-1", ok: true },
      {
        type: "op_result",
        operationId: "op-2",
        ok: false,
        message: "no running background subagent or task sa-none",
      },
    ]);
  });

  test("a correlated operation receives one explicit rejection instead of an ambient error", async () => {
    const provider = new FakeProvider([{ content: [{ type: "text", text: "x" }] }]);
    const agent = new Agent({ provider, model: fakeModel });
    const { io, written } = harness([
      JSON.stringify({
        type: "permission_reply",
        requestId: "nope",
        outcome: "allow",
        operationId: "operation-1",
      }),
      JSON.stringify({ type: "shutdown" }),
    ]);
    await runRpc(io, { agent, resolvePermission: () => false });

    expect(parsed(written).filter((out) => out.type === "op_result")).toEqual([
      {
        type: "op_result",
        operationId: "operation-1",
        ok: false,
        message: "unknown permission request: nope",
      },
    ]);
    expect(parsed(written).some((out) => out.type === "error")).toBe(false);
  });

  test("malformed input lines produce an error but keep the session alive", async () => {
    const provider = new FakeProvider([{ content: [{ type: "text", text: "still here" }] }]);
    const agent = new Agent({ provider, model: fakeModel });
    const { io, written } = harness([
      "{ this is not json",
      JSON.stringify({ type: "input", text: "hi" }),
      JSON.stringify({ type: "shutdown" }),
    ]);
    await runRpc(io, { agent });

    const out = parsed(written);
    expect(out.some((o) => o.type === "error")).toBe(true);
    expect(out.some((o) => o.type === "event")).toBe(true);
    expect(out[out.length - 1]?.type).toBe("shutdown");
  });

  test("commands are invocable over RPC", async () => {
    const provider = new FakeProvider([{ content: [{ type: "text", text: "x" }] }]);
    const agent = new Agent({ provider, model: fakeModel });
    const { io, written } = harness([
      JSON.stringify({ type: "command", text: "/model" }),
      JSON.stringify({ type: "shutdown" }),
    ]);
    await runRpc(io, {
      agent,
      runCommand: async (text) => ({
        handled: true,
        message: `ran ${text}`,
        data: { echoed: text },
      }),
    });

    const results = parsed(written).filter((o) => o.type === "command_result");
    expect(results[0]?.type === "command_result" && results[0].message).toBe("ran /model");
    expect(
      results[0]?.type === "command_result" &&
        (results[0].data as { echoed?: string } | undefined)?.echoed,
    ).toBe("/model");
  });

  test("a model switch returns the managed runtime's updated model metadata", async () => {
    const extensions = new ExtensionHost();
    await extensions.register({
      name: "second-model",
      activate: (api) => api.registerModels([{ ...fakeModel, id: "fake-2" }]),
    });
    const agent = new Agent({
      provider: new FakeProvider([]),
      model: fakeModel,
      extensions,
    });
    const commands = registryWithCoreCommands();
    const { io, written } = harness([
      JSON.stringify({ type: "command", text: "/model fake/fake-2" }),
      JSON.stringify({ type: "shutdown" }),
    ]);

    await runRpc(io, {
      agent,
      runCommand: (text) =>
        commands.execute(text, {
          inject: () => {},
          print: () => {},
          getModel: () => agent.modelRef,
          setModel: (ref) => agent.setModel(ref),
        }),
      snapshot: () => ({
        sessionId: agent.sessionId,
        messages: agent.session.messagesAt(),
        model: agent.modelRef,
        contextWindow: agent.contextWindow,
        thinking: agent.thinking,
        thinkingLevels: [...agent.thinkingLevels],
        usage: agent.usage,
        contextPercent: agent.contextPercent,
        isRunning: agent.isRunning,
      }),
    });

    const result = parsed(written).find((out) => out.type === "command_result");
    expect(result).toMatchObject({
      type: "command_result",
      message: "Model set to fake/fake-2",
      runtime: { model: "fake/fake-2" },
    });
    expect(agent.modelRef).toBe("fake/fake-2");
  });

  test("send_now moves a queued follow-up into the running turn, or reports it gone", async () => {
    const agent = new Agent({ provider: new FakeProvider([]), model: fakeModel });
    const { io, written } = harness([
      JSON.stringify({ type: "send_now", operationId: "op-1", text: "not queued" }),
      JSON.stringify({ type: "shutdown" }),
    ]);
    await runRpc(io, { agent });
    expect(parsed(written).find((out) => out.type === "op_result")).toEqual({
      type: "op_result",
      operationId: "op-1",
      ok: false,
      message: "queued follow-up is no longer available",
    });
  });

  test("hosted conversation operations cover shell, queued edits, and permission cycling", async () => {
    const agent = new Agent({ provider: new FakeProvider([]), model: fakeModel });
    agent.send("queued steer");
    const calls: string[] = [];
    const { io, written } = harness([
      JSON.stringify({ type: "remove_queued", kind: "steer", text: "queued steer" }),
      JSON.stringify({ type: "cycle_permission_mode" }),
      JSON.stringify({ type: "shell", command: "pwd" }),
      JSON.stringify({ type: "shutdown" }),
    ]);
    await runRpc(io, {
      agent,
      cyclePermissionMode: () => "Accept edits",
      runShell: async (command, emit) => {
        calls.push(command);
        emit({ type: "agent_start" });
        emit({ type: "agent_end", messages: [], reason: "done" });
      },
    });

    expect(agent.removeQueuedMessage("steer", "queued steer")).toBe(false);
    expect(calls).toEqual(["pwd"]);
    const out = parsed(written);
    expect(
      out.some((item) => item.type === "command_result" && item.message?.includes("Accept edits")),
    ).toBe(true);
    expect(
      out
        .filter((item) => item.type === "event")
        .map((item) => item.type === "event" && item.event.type),
    ).toEqual(["agent_start", "agent_end"]);
  });

  test("resumes a stored session through the RPC protocol while idle", async () => {
    const agent = new Agent({ provider: new FakeProvider([]), model: fakeModel });
    const { io, written } = harness([
      JSON.stringify({ type: "resume", sessionId: "stored" }),
      JSON.stringify({ type: "shutdown" }),
    ]);
    const resumed: string[] = [];
    await runRpc(io, {
      agent,
      resumeSession: async (sessionId) => {
        resumed.push(sessionId);
      },
    });

    expect(resumed).toEqual(["stored"]);
    expect(parsed(written).some((item) => item.type === "command_result")).toBe(true);
  });

  test("a second input is rejected instead of overlapping the active run", async () => {
    const provider = new FakeProvider([
      { content: [{ type: "text", text: "only answer" }], delayMs: 40 },
      { content: [{ type: "text", text: "must not run" }] },
    ]);
    const agent = new Agent({ provider, model: fakeModel });
    const { io, written } = harness([
      JSON.stringify({ type: "input", text: "first" }),
      JSON.stringify({ type: "input", text: "second" }),
      JSON.stringify({ type: "shutdown" }),
    ]);
    await runRpc(io, { agent });

    expect(provider.callCount).toBe(1);
    const errors = parsed(written).filter((out) => out.type === "error");
    expect(
      errors.some((out) => out.type === "error" && out.message.includes("already active")),
    ).toBe(true);
    expect(JSON.stringify(provider.requests[0])).toContain("first");
    expect(JSON.stringify(provider.requests[0])).not.toContain("second");
  });

  test("markdown commands stream through the managed run with model and tool restrictions", async () => {
    const provider = new FakeProvider([{ content: [{ type: "text", text: "reviewed" }] }]);
    const agent = new Agent({
      provider,
      model: fakeModel,
      tools: [
        {
          name: "read",
          description: "read",
          inputSchema: { type: "object" },
          execute: async () => ({ content: [{ type: "text" as const, text: "read" }] }),
        },
        {
          name: "write",
          description: "write",
          inputSchema: { type: "object" },
          execute: async () => ({ content: [{ type: "text" as const, text: "write" }] }),
        },
      ],
    });
    const commands = new CommandRegistry();
    commands.register(
      toCommand(
        parseMarkdownCommand(
          "review",
          [
            "---",
            "model: openai/gpt-5.1",
            "allowed-tools: [read]",
            "---",
            "Review $ARGUMENTS carefully.",
          ].join("\n"),
        ),
      ),
    );
    const { io, written } = harness([
      JSON.stringify({ type: "command", text: "/review src/a.ts" }),
      JSON.stringify({ type: "shutdown" }),
    ]);
    await runRpc(io, {
      agent,
      runCommand: (text) =>
        commands.execute(text, {
          inject: () => {},
          print: () => {},
          getModel: () => agent.modelRef,
          setModel: (ref) => agent.setModel(ref),
        }),
    });

    expect(provider.callCount).toBe(1);
    expect(JSON.stringify(provider.requests[0])).toContain("Review src/a.ts carefully.");
    expect(provider.requests[0]?.tools?.map((tool) => tool.name)).toEqual(["read"]);
    const assistant = parsed(written).find(
      (out) =>
        out.type === "event" &&
        out.event.type === "message_end" &&
        out.event.message.role === "assistant",
    );
    expect(
      assistant?.type === "event" &&
        assistant.event.type === "message_end" &&
        assistant.event.message.role === "assistant" &&
        assistant.event.message.model,
    ).toBe("openai/gpt-5.1");
    expect(agent.modelRef).toBe("fake/fake-1");
    const commandResult = parsed(written).find((out) => out.type === "command_result");
    expect(commandResult).toEqual({ type: "command_result" });
  });

  test("abort stops an in-flight run", async () => {
    const provider = new FakeProvider([{ content: [{ type: "text", text: "slow" }], delayMs: 80 }]);
    const agent = new Agent({ provider, model: fakeModel });
    const { io, written } = harness(
      [
        JSON.stringify({ type: "input", text: "go" }),
        JSON.stringify({ type: "abort", via: "esc" }),
        JSON.stringify({ type: "shutdown" }),
      ],
      20,
    );
    await runRpc(io, { agent });

    const end = parsed(written).find((o) => o.type === "event" && o.event.type === "agent_end");
    expect(end?.type === "event" && end.event).toMatchObject({
      reason: "aborted",
      interruption: { by: "user", via: "esc" },
    });
  });
});

describe("shutdown semantics", () => {
  test("shutdown cancels a pending permission before waiting for the run", async () => {
    const provider = new FakeProvider([
      { content: [{ type: "toolCall", id: "c1", name: "gated", arguments: {} }] },
      { content: [{ type: "text", text: "permission denied cleanly" }] },
    ]);
    let resolvePending: ((outcome: "allow" | "deny") => void) | undefined;
    const agent = new Agent({
      provider,
      model: fakeModel,
      permissions: [{ permission: "*", pattern: "*", action: "ask" }],
      onPermission: () =>
        new Promise((resolve) => {
          resolvePending = resolve;
        }),
      tools: [
        {
          name: "gated",
          description: "gated",
          inputSchema: { type: "object" },
          execute: async () => ({ content: [{ type: "text", text: "ran" }] }),
        },
      ],
    });
    const { io, written } = harness(
      [JSON.stringify({ type: "input", text: "go" }), JSON.stringify({ type: "shutdown" })],
      10,
    );

    await Promise.race([
      runRpc(io, {
        agent,
        cancelPermissions: () => {
          resolvePending?.("deny");
          resolvePending = undefined;
        },
      }),
      Bun.sleep(500).then(() => {
        throw new Error("RPC shutdown hung on a permission request");
      }),
    ]);

    expect(parsed(written).at(-1)).toEqual({ type: "shutdown" });
    expect(resolvePending).toBeUndefined();
  });

  test("shutdown lets an in-flight run finish rather than cutting it off", async () => {
    const provider = new FakeProvider([
      { content: [{ type: "text", text: "completed answer" }], delayMs: 30 },
    ]);
    const agent = new Agent({ provider, model: fakeModel });
    // Both ops arrive at once, as a piping script would send them.
    const { io, written } = harness([
      JSON.stringify({ type: "input", text: "go" }),
      JSON.stringify({ type: "shutdown" }),
    ]);
    await runRpc(io, { agent });

    const end = parsed(written).find((o) => o.type === "event" && o.event.type === "agent_end");
    expect(end?.type === "event" && end.event.type === "agent_end" && end.event.reason).toBe(
      "done",
    );
    const assistant = parsed(written).find(
      (o) =>
        o.type === "event" &&
        o.event.type === "message_end" &&
        o.event.message.role === "assistant",
    );
    expect(assistant).toBeDefined();
  });

  test("abort before shutdown still cuts the run short", async () => {
    const provider = new FakeProvider([
      { content: [{ type: "text", text: "never finishes" }], delayMs: 80 },
    ]);
    const agent = new Agent({ provider, model: fakeModel });
    const { io, written } = harness(
      [
        JSON.stringify({ type: "input", text: "go" }),
        JSON.stringify({ type: "abort" }),
        JSON.stringify({ type: "shutdown" }),
      ],
      15,
    );
    await runRpc(io, { agent });

    const end = parsed(written).find((o) => o.type === "event" && o.event.type === "agent_end");
    expect(end?.type === "event" && end.event.type === "agent_end" && end.event.reason).toBe(
      "aborted",
    );
  });
});
