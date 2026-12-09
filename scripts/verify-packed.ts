// Packs all five packages, installs the tarballs together in projects outside the workspace,
// and checks what a user of the published packages gets: declarations that typecheck under
// Node and bundler resolution, one consumer per layer on Node and Bun, one kernel shared with
// @mu-agent/mu, nothing written to ~/.mu, and a warning when two copies of a layer load.
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const cli = join(root, "packages", "cli");
const consumers = join(root, "scripts", "packed");
const tsc = join(root, "node_modules", "typescript", "bin", "tsc");
const layers = ["ai", "core", "tui", "agent"] as const;
const layerConsumers = ["ai", "core", "agent", "tui"];
const work = await mkdtemp(join(tmpdir(), "mu-packed-"));
const home = join(work, "home");

interface Output {
  stdout: string;
  stderr: string;
  code: number;
}

async function exec(
  cmd: string[],
  cwd: string,
  options: { stdin?: string; env?: Record<string, string> } = {},
): Promise<Output> {
  const proc = Bun.spawn(cmd, {
    cwd,
    stdin: options.stdin === undefined ? "ignore" : new TextEncoder().encode(options.stdin),
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...options.env },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
}

async function run(
  cmd: string[],
  cwd: string,
  options: { stdin?: string; env?: Record<string, string> } = {},
): Promise<Output> {
  const out = await exec(cmd, cwd, options);
  if (out.code !== 0) {
    process.stderr.write(out.stdout + out.stderr);
    throw new Error(`${cmd.join(" ")} failed in ${cwd}`);
  }
  return out;
}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

async function pack(dir: string, name: string): Promise<string> {
  const file = join(work, `${name}.tgz`);
  await run(["bun", "pm", "pack", "--ignore-scripts", "--filename", file, "--quiet"], dir);
  return file;
}

async function installedCopies(dir: string, layer: string): Promise<number> {
  const ls = await exec(["npm", "ls", "--all", "--parseable"], dir);
  return ls.stdout
    .split("\n")
    .filter((line) => line.replaceAll("\\", "/").endsWith(`/node_modules/@mu-agent/${layer}`))
    .length;
}

// The layers' copies record themselves on load; a second copy must not show up anywhere.
function assertNoDuplicate(out: Output, label: string): void {
  check(!out.stderr.includes("is loaded twice"), `${label} loaded a layer twice:\n${out.stderr}`);
}

async function consumerProject(tarballs: Record<string, string>): Promise<string> {
  const dir = join(work, "consumer");
  await mkdir(dir);
  await writeJson(join(dir, "package.json"), {
    name: "mu-packed-consumer",
    private: true,
    type: "module",
    dependencies: {
      ...tarballs,
      "@mu-agent/mu": `file:${join(work, "mu.tgz")}`,
      // Not @mu-agent/agent's own dev pin: agent must use the project's zod (a peer).
      zod: "4.6.7",
      "@types/node": "26.1.1",
    },
    overrides: tarballs,
  });
  for (const name of layerConsumers)
    await cp(join(consumers, `${name}.ts`), join(dir, `${name}.ts`));
  await cp(
    join(root, "packages", "ai", "src", "fixtures", "anthropic-text.json"),
    join(dir, "anthropic-text.json"),
  );
  await cp(join(cli, "testing", "sdk-consumer.ts"), join(dir, "sdk-consumer.ts"));
  await cp(
    join(root, "examples", "standalone-agent", "index.ts"),
    join(dir, "standalone-agent.ts"),
  );
  const files = [...layerConsumers.map((name) => `${name}.ts`), "standalone-agent.ts"];
  const strict = { strict: true, target: "ES2023", types: ["node"], skipLibCheck: false };
  await writeJson(join(dir, "tsconfig.node.json"), {
    compilerOptions: { ...strict, module: "nodenext", moduleResolution: "nodenext", outDir: "out" },
    files,
  });
  await writeJson(join(dir, "tsconfig.bundler.json"), {
    compilerOptions: { ...strict, module: "esnext", moduleResolution: "bundler", noEmit: true },
    files,
  });
  return dir;
}

async function verifyConsumers(dir: string): Promise<void> {
  await run(["bun", "install", "--ignore-scripts"], dir);
  await run(["bun", tsc, "-p", "tsconfig.node.json"], dir);
  await run(["bun", tsc, "-p", "tsconfig.bundler.json"], dir);
  console.log("declarations typecheck under nodenext and bundler resolution");

  const docs = join(dir, "node_modules", "@mu-agent", "mu", "docs");
  check(
    existsSync(join(docs, "README.md")) && existsSync(join(docs, "permissions.md")),
    "@mu-agent/mu does not ship its docs folder",
  );
  console.log("@mu-agent/mu ships its docs");

  const env = { HOME: home, USERPROFILE: home };
  for (const name of layerConsumers) {
    for (const [runtime, cmd] of [
      ["node", ["node", join("out", `${name}.js`)]],
      ["bun", ["bun", `${name}.ts`]],
    ] as const) {
      const out = await run([...cmd], dir, { env });
      check(out.stdout.includes(`ok ${name}`), `${name} on ${runtime} printed:\n${out.stdout}`);
      assertNoDuplicate(out, `${name} on ${runtime}`);
      console.log(`${runtime}: ${out.stdout.trim()}`);
    }
  }

  for (const [runtime, cmd] of [
    ["node", ["node", join("out", "standalone-agent.js")]],
    ["bun", ["bun", "standalone-agent.ts"]],
  ] as const) {
    const out = await run([...cmd], dir, { env, stdin: "\n" });
    check(out.stdout.includes("empty line quits"), `example on ${runtime} printed:\n${out.stdout}`);
    assertNoDuplicate(out, `example on ${runtime}`);
    console.log(`${runtime}: the standalone example starts and quits`);
  }

  await run(
    [
      "bun",
      tsc,
      "--noEmit",
      "--strict",
      "--target",
      "ESNext",
      "--module",
      "ESNext",
      "--moduleResolution",
      "bundler",
      "--typeRoots",
      join(root, "node_modules", "@types"),
      "--types",
      "bun",
      "sdk-consumer.ts",
    ],
    dir,
  );
  const sdk = await run(["bun", "sdk-consumer.ts"], dir, { env });
  assertNoDuplicate(sdk, "the @mu-agent/mu consumer");
  console.log("bun: @mu-agent/mu shares ExtensionHost and the model registry with the layers");

  for (const layer of layers) {
    const copies = await installedCopies(dir, layer);
    check(copies === 1, `npm ls shows ${copies} copies of @mu-agent/${layer}`);
  }
  console.log("npm ls: one copy of each layer");
  check(
    !existsSync(join(dir, "node_modules", "@mu-agent", "agent", "node_modules", "zod")),
    "@mu-agent/agent installed its own zod instead of using the project's",
  );
  console.log("@mu-agent/agent uses the project's zod");

  check(!existsSync(join(home, ".mu")), `${join(home, ".mu")} was created`);
  console.log("nothing written to ~/.mu");
}

// An extension that brings its own copy of core at another version, next to the app's copy.
async function verifyMismatch(tarballs: Record<string, string>, version: string): Promise<void> {
  const other = join(work, "core-other");
  await mkdir(other);
  await run(["tar", "-xzf", join(work, "core.tgz"), "-C", other], work);
  const manifestPath = join(other, "package", "package.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const otherVersion = `${version}-other`;
  await writeJson(manifestPath, { ...manifest, version: otherVersion });
  const versionFile = join(other, "package", "dist", "version.js");
  const versionSource = await readFile(versionFile, "utf8");
  check(
    versionSource.includes(`"${version}"`),
    "dist/version.js does not hold the package version",
  );
  await writeFile(versionFile, versionSource.replace(`"${version}"`, `"${otherVersion}"`));
  await run(["tar", "-czf", join(work, "core-other.tgz"), "-C", other, "package"], work);

  const ext = join(work, "mismatch-ext");
  await mkdir(ext);
  await writeJson(join(ext, "package.json"), {
    name: "mismatch-ext",
    version: "1.0.0",
    type: "module",
    exports: "./index.js",
    dependencies: { "@mu-agent/core": `file:${join(work, "core-other.tgz")}` },
  });
  await writeFile(join(ext, "index.js"), 'export { ExtensionHost } from "@mu-agent/core";\n');
  await pack(ext, "mismatch-ext");

  const dir = join(work, "mismatch");
  await mkdir(dir);
  const ai = { "@mu-agent/ai": tarballs["@mu-agent/ai"] as string };
  await writeJson(join(dir, "package.json"), {
    name: "mu-mismatched-install",
    private: true,
    type: "module",
    dependencies: {
      ...ai,
      "@mu-agent/core": tarballs["@mu-agent/core"],
      "mismatch-ext": `file:${join(work, "mismatch-ext.tgz")}`,
    },
    overrides: ai,
  });
  await cp(join(consumers, "mismatch.mjs"), join(dir, "mismatch.mjs"));
  await run(["bun", "install", "--ignore-scripts"], dir);
  const copies = await installedCopies(dir, "core");
  check(copies === 2, `npm ls shows ${copies} copies of @mu-agent/core in the mismatched install`);

  for (const runtime of ["node", "bun"]) {
    const out = await run([runtime, "mismatch.mjs"], dir, { env: { HOME: home } });
    const warnings = out.stderr.split("\n").filter((line) => line.includes("is loaded twice"));
    check(warnings.length === 1, `${runtime} printed ${warnings.length} warnings:\n${out.stderr}`);
    const warning = warnings[0] as string;
    check(
      warning.startsWith("@mu-agent/core is loaded twice") &&
        warning.includes(version) &&
        warning.includes(otherVersion) &&
        warning.includes("npm dedupe"),
      `${runtime} warned: ${warning}`,
    );
    console.log(`${runtime}: a mismatched install warns: ${warning.slice(0, 80)}…`);
  }
}

try {
  await mkdir(home);
  const tarballs: Record<string, string> = {};
  for (const layer of layers) {
    const dir = join(root, "packages", layer);
    await run(["bun", "run", "build"], dir);
    tarballs[`@mu-agent/${layer}`] = `file:${await pack(dir, layer)}`;
  }
  await pack(cli, "mu");
  const { version } = JSON.parse(
    await readFile(join(root, "packages", "core", "package.json"), "utf8"),
  ) as { version: string };

  await verifyConsumers(await consumerProject(tarballs));
  await verifyMismatch(tarballs, version);
  console.log("packed packages verified outside the workspace");
} finally {
  await rm(work, { recursive: true, force: true });
}
