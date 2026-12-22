import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

const args = process.argv.slice(2);
const jit = args.includes("--jit");
const [output = "dist/mu", ...target] = args.filter((arg) => arg !== "--jit");
const entry = "packages/cli/src/main.ts";

function build(input: string, outfile: string, ...flags: string[]): void {
  const result = Bun.spawnSync([process.execPath, "build", input, ...flags, "--outfile", outfile], {
    stdout: "inherit",
    stderr: "inherit",
  });
  if (!result.success) throw new Error(`Failed to build ${outfile}`);
}

await mkdir(dirname(output), { recursive: true });
if (jit) {
  build(entry, output, "--compile", "--minify", ...target);
} else {
  // The AOT compiler disables macros. Expand the embedded docs in the first pass.
  const staging = await mkdtemp(join(dirname(output), ".mu-build-"));
  try {
    const bundle = join(staging, "mu.js");
    build(entry, bundle, "--target=bun");
    build(
      bundle,
      output,
      "--compile",
      "--aot",
      "--aot-allow-code-from-disk",
      "--compile-autoload-dotenv",
      "--compile-autoload-bunfig",
      ...target,
    );
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
