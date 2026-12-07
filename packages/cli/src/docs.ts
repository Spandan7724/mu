import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import cliPackage from "../package.json";
import { embeddedDocs } from "./docs-macro.ts" with { type: "macro" };
import { muHome } from "./identity.ts";

const INDEX = "README.md";

export interface DocsLocation {
  // The folder beside the code: packages/cli/docs from source, the package's docs/ from npm.
  packaged?: string;
  home?: string;
  version?: string;
  pages?: Record<string, string>;
}

// The folder holding mu's own documentation. Source and npm installs have it beside the
// code; a compiled binary has none, so its embedded copy is written once per version to
// ~/.mu/docs/<version>. Undefined when neither is possible: the agent then runs without it.
export async function muDocsFolder(location: DocsLocation = {}): Promise<string | undefined> {
  const packaged = location.packaged ?? join(import.meta.dir, "..", "docs");
  if (existsSync(join(packaged, INDEX))) return packaged;

  const pages = location.pages ?? embeddedDocs();
  if (!pages[INDEX]) return undefined;
  const root = join(muHome(location.home), "docs");
  const target = join(root, location.version ?? cliPackage.version);
  if (existsSync(join(target, INDEX))) return target;

  try {
    await mkdir(root, { recursive: true });
    const staging = await mkdtemp(join(root, ".staging-"));
    await Promise.all(
      Object.entries(pages).map(([name, text]) => writeFile(join(staging, name), text, "utf8")),
    );
    try {
      await rename(staging, target);
    } catch (error) {
      await rm(staging, { recursive: true, force: true });
      // Another process extracted the same version first.
      if (!existsSync(join(target, INDEX))) throw error;
    }
    return target;
  } catch {
    return existsSync(join(target, INDEX)) ? target : undefined;
  }
}
