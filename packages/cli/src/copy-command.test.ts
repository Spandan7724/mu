import { describe, expect, test } from "bun:test";
import { type AgentMessage, CommandRegistry, SessionTree } from "@mu-agent/agent";
import { type ClipboardDeps, copyToClipboard, osc52 } from "./clipboard.ts";
import { copyCommand, lastAnswer } from "./copy-command.ts";

const TABLE = "| a | b |\n| --- | --- |\n| 1 | 2 |";

function tree(...messages: AgentMessage[]): SessionTree {
  const session = new SessionTree({
    type: "session",
    version: 1,
    id: "session-1",
    createdAt: "2026-12-10T00:00:00.000Z",
    profile: "coding",
    environment: {},
  });
  for (const message of messages) session.appendMessage(message);
  return session;
}

const user = (text: string) =>
  ({ role: "user", content: [{ type: "text", text }], timestamp: 1 }) as AgentMessage;
const assistant = (...content: unknown[]) =>
  ({
    role: "assistant",
    content,
    model: "fake",
    usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
    stopReason: "end",
    timestamp: 2,
  }) as unknown as AgentMessage;
const context = () => ({
  inject: () => {},
  print: () => {},
  getModel: () => "fake/model",
  setModel: () => {},
});

describe("/copy", () => {
  test("copies the newest answer's Markdown, skipping thinking, tool calls and empty turns", async () => {
    const session = tree(
      user("first"),
      assistant({ type: "text", text: "old answer" }),
      user("second"),
      assistant(
        { type: "thinking", thinking: "hmm" },
        { type: "text", text: "Here it is:" },
        { type: "text", text: TABLE },
      ),
      assistant({ type: "toolCall", id: "c1", name: "read", arguments: {} }),
    );
    expect(lastAnswer(session)).toBe(`Here it is:\n\n${TABLE}`);

    const copied: string[] = [];
    const registry = new CommandRegistry();
    registry.register(
      copyCommand({
        getSession: () => session,
        copy: async (text) => {
          copied.push(text);
          return { ok: true, via: "system" };
        },
      }),
    );
    expect((await registry.execute("/copy", context())).message).toBe(
      "Copied the last answer (5 lines of Markdown).",
    );
    expect(copied).toEqual([`Here it is:\n\n${TABLE}`]);
  });

  test("says when there is nothing to copy and passes a failure on", async () => {
    const registry = new CommandRegistry();
    registry.register(
      copyCommand({
        getSession: () => tree(user("hi")),
        copy: async () => ({ ok: true, via: "system" }),
      }),
    );
    expect((await registry.execute("/copy", context())).message).toBe("No answer to copy yet.");

    registry.register(
      copyCommand({
        getSession: () => tree(assistant({ type: "text", text: "x" })),
        copy: async () => ({ ok: false, reason: "no tool", cause: "refused" }),
      }),
    );
    expect((await registry.execute("/copy", context())).message).toBe("no tool");
  });
});

describe("copyToClipboard", () => {
  function deps(env: Record<string, string>, codes: Record<string, number> = {}) {
    const runs: string[] = [];
    const writes: string[] = [];
    const value: ClipboardDeps = {
      env,
      platform: "linux",
      run: async (command) => {
        runs.push(command.join(" "));
        return codes[command[0] ?? ""];
      },
      writeTerminal: (data) => writes.push(data),
    };
    return { value, runs, writes };
  }

  test("uses the system tool locally and the terminal only when every tool fails", async () => {
    const wayland = deps({ WAYLAND_DISPLAY: "wayland-1", DISPLAY: ":1" }, { "wl-copy": 0 });
    expect(await copyToClipboard("hi", wayland.value)).toEqual({ ok: true, via: "system" });
    expect(wayland.runs).toEqual(["wl-copy"]);
    expect(wayland.writes).toEqual([]);

    const x11 = deps({ DISPLAY: ":1" }, { xclip: 1, xsel: 0 });
    expect(await copyToClipboard("hi", x11.value)).toEqual({ ok: true, via: "system" });
    expect(x11.runs).toEqual(["xclip -selection clipboard", "xsel --clipboard --input"]);

    const none = deps({});
    expect(await copyToClipboard("héllo", none.value)).toEqual({ ok: true, via: "terminal" });
    expect(none.writes).toEqual([`\u001b]52;c;${Buffer.from("héllo").toString("base64")}\u0007`]);
  });

  test("over SSH asks the terminal, never the remote machine's clipboard", async () => {
    const ssh = deps({ SSH_CONNECTION: "1 2 3 4", DISPLAY: ":1" }, { xclip: 0 });
    expect(await copyToClipboard("hi", ssh.value)).toEqual({ ok: true, via: "terminal" });
    expect(ssh.runs).toEqual([]);
    expect(ssh.writes).toEqual([osc52("hi")]);
  });

  test("inside tmux hands the text to tmux instead of writing OSC 52 to it", async () => {
    const local = deps({ TMUX: "/tmp/tmux", WAYLAND_DISPLAY: "w" }, { "wl-copy": 0, tmux: 0 });
    expect(await copyToClipboard("hi", local.value)).toEqual({ ok: true, via: "system" });
    expect(local.runs).toEqual(["wl-copy", "tmux load-buffer -w -"]);

    const remote = deps({ TMUX: "/tmp/tmux", SSH_TTY: "/dev/pts/1" }, { tmux: 1 });
    const result = await copyToClipboard("hi", remote.value);
    expect(result.ok === false && result.cause).toBe("refused");
    expect(remote.writes).toEqual([]);
  });

  test("refuses an OSC 52 payload too large for terminals to accept", async () => {
    const big = deps({});
    const result = await copyToClipboard("x".repeat(100_001), big.value);
    expect(result.ok === false && result.cause).toBe("too-large");
    expect(big.writes).toEqual([]);
  });
});
