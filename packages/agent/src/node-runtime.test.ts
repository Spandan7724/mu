import { describe, expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The SDK runs on Node as well as Bun: these paths once called Bun.spawn, Bun.sleep,
// Bun.YAML and Bun.TOML. The entry is bundled for Node and run by a real `node`.
const ENTRY = `
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { FakeProvider } from ${JSON.stringify(join(import.meta.dir, "../../core/src/testing/fake-provider.ts"))};
import { withFileLock } from ${JSON.stringify(join(import.meta.dir, "file-lock.ts"))};
import { loadMcpConfig } from ${JSON.stringify(join(import.meta.dir, "mcp-config.ts"))};
import { runHookCommand } from ${JSON.stringify(join(import.meta.dir, "shell-hooks.ts"))};
import { discoverSkills, skillRoots } from ${JSON.stringify(join(import.meta.dir, "skills.ts"))};

const root = process.argv[2];
const out = { runtime: typeof Bun === "undefined" ? "node" : "bun" };

out.hook = await runHookCommand("cat; echo oops >&2; exit 3", "payload", 5_000);
out.killed = (await runHookCommand("sleep 5", "", 100)).exitCode;
out.unread = (await runHookCommand("exit 0", "x".repeat(1_000_000), 5_000)).exitCode;

const lock = join(root, "state.json.lock");
await mkdir(lock);
setTimeout(() => void rm(lock, { recursive: true }), 80);
const started = Date.now();
await withFileLock(join(root, "state.json"), async () => {});
out.waitedMs = Date.now() - started;

const home = join(root, "home");
await mkdir(join(home, ".app", "skills", "deploy"), { recursive: true });
await writeFile(
  join(home, ".app", "skills", "deploy", "SKILL.md"),
  "---\\nname: deploy\\ndescription: 'Ship it: carefully'\\nallowed-tools:\\n  - bash\\n  - read\\n---\\nSteps.\\n",
);
const catalog = await discoverSkills(skillRoots({ home, folder: ".app" }));
out.skill = catalog.skills.map((s) => ({ name: s.name, description: s.description, tools: s.allowedTools }));

await mkdir(join(home, ".codex"), { recursive: true });
await writeFile(join(home, ".codex", "config.toml"), '[mcp_servers.linear]\\nurl = "https://mcp.linear.app/mcp"\\n');
const mcp = await loadMcpConfig({ home, folder: ".app" });
out.mcp = mcp.servers.map((s) => [s.name, s.source, s.transport]);

const provider = new FakeProvider([{ content: [{ type: "text", text: "late" }], delayMs: 30 }]);
const t0 = Date.now();
const stream = provider.stream({ id: "fake", provider: "fake" }, { messages: [] }, {});
for await (const _ of stream) {}
out.fakeDelayMs = Date.now() - t0;
console.log(JSON.stringify(out));
`;

describe("the SDK on Node", () => {
  test.skipIf(!Bun.which("node"))(
    "hooks, file locks, skill YAML, Codex TOML and the fake provider run under node",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "sdk-node-"));
      await writeFile(join(dir, "entry.ts"), ENTRY);
      const built = await Bun.build({
        entrypoints: [join(dir, "entry.ts")],
        target: "node",
        outdir: join(dir, "out"),
      });
      expect(built.success).toBe(true);
      const proc = Bun.spawn(["node", join(dir, "out", "entry.js"), dir], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect(stderr).toBe("");
      expect(code).toBe(0);
      const out = JSON.parse(stdout);
      expect(out.runtime).toBe("node");
      expect(out.hook).toEqual({ exitCode: 3, stdout: "payload", stderr: "oops\n" });
      expect(out.killed).toBe(143);
      expect(out.unread).toBe(0);
      expect(out.waitedMs).toBeGreaterThanOrEqual(60);
      expect(out.skill).toEqual([
        { name: "deploy", description: "Ship it: carefully", tools: ["bash", "read"] },
      ]);
      expect(out.mcp).toEqual([
        ["linear", "codex", { type: "http", url: "https://mcp.linear.app/mcp" }],
      ]);
      expect(out.fakeDelayMs).toBeGreaterThanOrEqual(25);
    },
    30_000,
  );
});
