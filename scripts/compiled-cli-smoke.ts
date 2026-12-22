import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import cli from "../packages/cli/package.json";

const requested = process.argv[2];
if (!requested) throw new Error("usage: bun scripts/compiled-cli-smoke.ts <mu executable>");
const executable = resolve(requested);
const home = await mkdtemp(join(tmpdir(), "mu-compiled-"));
try {
  const cwd = join(home, "project");
  const extensions = join(cwd, ".mu", "extensions");
  await mkdir(extensions, { recursive: true });
  await writeFile(
    join(extensions, "probe.ts"),
    `import { writeFileSync } from "node:fs";
const marker: string = "loaded";
export default { name: "probe", activate() { writeFileSync("extension.txt", marker); } };`,
  );
  const child = Bun.spawn([executable, "--rpc", "--no-checkpoints"], {
    cwd,
    env: { ...process.env, HOME: home, USERPROFILE: home },
    stdin: Buffer.from('{"type":"shutdown"}\n'),
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
  });
  const [code, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (code !== 0 || !out.includes('"type":"ready"')) {
    throw new Error(`Compiled RPC startup failed: ${err}`);
  }
  if ((await readFile(join(cwd, "extension.txt"), "utf8")) !== "loaded") {
    throw new Error("Compiled CLI did not load the project extension");
  }
  const docs = await readFile(join(home, ".mu", "docs", cli.version, "README.md"), "utf8");
  if (docs !== (await readFile("packages/cli/docs/README.md", "utf8"))) {
    throw new Error("Embedded docs differ from the source");
  }
  console.log("Compiled RPC, extension and embedded docs checks passed");
} finally {
  await rm(home, { recursive: true, force: true, maxRetries: 3 });
}
