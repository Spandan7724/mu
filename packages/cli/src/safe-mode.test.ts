import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "./args.ts";
import { profileOptionsFromArgs } from "./profiles.ts";
import { reloadArgs } from "./reload.ts";
import { createCliSessionRuntime } from "./session-runtime.ts";

test("safe mode survives reload and browser delegation", () => {
  const args = parseArgs(["browser", "--safe-mode"]);
  expect(args.errors).toEqual([]);
  expect(profileOptionsFromArgs(args, "browser").codingCommand).toContain("--safe-mode");
  const next = parseArgs(
    reloadArgs(args, {
      sessionId: "current",
      model: "provider/model",
      thinking: undefined,
      permissionMode: undefined,
      tuiMode: "inline",
    }),
  );
  expect(next.errors).toEqual([]);
  expect(next.safeMode).toBe(true);
});

test("safe mode rejects incompatible managed entry points", () => {
  for (const mode of ["agents", "__agents-supervisor"]) {
    expect(parseArgs([mode, "--safe-mode"]).errors.join(" ")).toContain("--safe-mode");
  }
});

test("safe startup bypasses external discovery and keeps built-in session commands", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "mu-safe-"));
  try {
    const marker = join(cwd, "executed");
    const source = `await Bun.write(${JSON.stringify(marker)}, "ran"); throw new Error("unexpected import");`;
    await Bun.write(join(cwd, ".mu/extensions/marker.ts"), source);
    await Bun.write(join(cwd, ".mu/commands/custom.md"), "Custom prompt");
    const options = {
      cwd,
      safeMode: true,
      noCheckpoints: true,
      noInstructions: true,
      permissions: "deny" as const,
      profileOptions: { root: cwd },
    };
    const runtime = await createCliSessionRuntime(options);
    try {
      expect(await Bun.file(marker).exists()).toBe(false);
      expect(runtime.commands.has("custom")).toBe(false);
      expect(runtime.commands.has("mcp")).toBe(false);
      expect(runtime.commands.has("skills")).toBe(false);
      expect(runtime.commands.has("cost")).toBe(true);
      expect(runtime.extensions.tools.has("task")).toBe(true);
    } finally {
      await runtime.agent.shutdown();
    }
    const profile = join(cwd, "external.ts");
    await Bun.write(profile, source);
    await expect(createCliSessionRuntime({ ...options, profile })).rejects.toThrow("--safe-mode");
    expect(await Bun.file(marker).exists()).toBe(false);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("RPC safe mode skips both home and project entry points before import", async () => {
  const root = await mkdtemp(join(tmpdir(), "mu-safe-rpc-"));
  const cwd = join(root, "project");
  try {
    for (const dir of [root, cwd]) {
      await Bun.write(
        join(dir, ".mu/extensions/probe.ts"),
        `await Bun.write(${JSON.stringify(join(dir, "ran"))}, "ran"); throw new Error("unexpected import");`,
      );
    }
    const offline = join(root, "offline.ts");
    await Bun.write(offline, 'globalThis.fetch = async () => { throw new Error("offline"); };');
    const child = Bun.spawn(
      [
        process.execPath,
        "--preload",
        offline,
        join(import.meta.dir, "main.ts"),
        "--rpc",
        "--safe-mode",
        "--no-checkpoints",
      ],
      {
        cwd,
        env: { HOME: root, USERPROFILE: root, PATH: process.env.PATH },
        stdin: new Blob(['{"type":"shutdown"}\n']),
        stdout: "pipe",
        timeout: 10000,
        stderr: "pipe",
      },
    );
    const [diagnostics, output] = await Promise.all([
      new Response(child.stderr).text(),
      new Response(child.stdout).text(),
    ]);
    expect(output, diagnostics).toContain('"type":"shutdown"');
    expect(await child.exited).toBe(0);
    expect(diagnostics).not.toContain("unexpected import");
    for (const dir of [root, cwd]) expect(await Bun.file(join(dir, "ran")).exists()).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 15000);
