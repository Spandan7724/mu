import { homedir } from "node:os";
import { join } from "node:path";
import {
  discoverSkills,
  ExtensionHost,
  type LoadMcpConfigOptions,
  type LoadOptions,
  loadMcpApprovals,
  loadMcpConfig,
  mcpExtension,
  projectDirectories,
  type SkillCatalog,
  skillRoots,
  skillsExtension,
} from "@mu-agent/agent";
import cliPackage from "../package.json";
import { readSkillStates } from "./config.ts";
import { Roles } from "./custom-roles.ts";
import { Views } from "./custom-views.ts";
import { Customizations } from "./customizations.ts";
import { MU_FOLDER, MU_MCP_SETUP_HINT, MU_NAME, muHome, muMcpCacheDir } from "./identity.ts";

export interface BuiltInExtensions {
  host: ExtensionHost;
  customizations: Customizations;
  views: Views;
  roles: Roles;
  warnings: string[];
  // Skill roots and every discovered skill's directory, current as of the last scan.
  skillFolders: () => string[];
}

export interface BuiltInOptions {
  home?: string;
  profile?: string;
  interactive?: boolean;
  // Project skill folders and project-defined MCP servers (off for profiles without a project).
  project?: boolean;
  // Start mu-configured MCP servers in the background (tests turn this off).
  warmMcp?: boolean;
  mcpCacheDir?: string | false;
}

// Built-ins are ordinary extensions registered on the same host user code can
// supply. Keeping this in the CLI means filesystem discovery and subprocess
// connections never leak into the kernel.
export async function loadBuiltInExtensions(
  cwd: string,
  host: ExtensionHost = new ExtensionHost(),
  configOptions: Omit<LoadMcpConfigOptions, "projectDir" | "folder"> = {},
  extensionOptions: Omit<LoadOptions, "projectDir" | "folder"> = {},
  options: BuiltInOptions = {},
): Promise<BuiltInExtensions> {
  const warnings: string[] = [];
  const home = options.home ?? configOptions.home ?? homedir();
  const project = options.project !== false;
  const projectDirs = project ? await projectDirectories(cwd, { home }) : [];
  const projectDir = projectDirs.at(-1);

  const userFile = configOptions.userFile ?? join(muHome(home), "config.json");
  const roots = skillRoots({ home, projectDirs, folder: MU_FOLDER });
  const catalog = await discoverSkills(roots);
  warnings.push(...catalog.warnings.map((warning) => `skill ${warning}`));
  let skillDirectories: string[] = [];
  const onCatalog = (scanned: SkillCatalog) => {
    skillDirectories = [...scanned.skills, ...scanned.shadowed].map((skill) => skill.directory);
  };
  onCatalog(catalog);
  await host.register(
    skillsExtension({ roots, catalog, states: () => readSkillStates(userFile), onCatalog }),
  );
  const skillFolders = () => [
    ...new Set([...roots.map((root) => root.directory), ...skillDirectories]),
  ];

  const config = await loadMcpConfig({
    ...configOptions,
    folder: MU_FOLDER,
    label: MU_NAME,
    home,
    ...(projectDir ? { projectDir } : {}),
  });
  // Problems in other agents' configs are listed by /mcp rather than at every startup.
  const muFiles = new Set([
    userFile,
    ...(projectDir ? [join(projectDir, ".mu", "config.json")] : []),
  ]);
  warnings.push(
    ...config.errors
      .filter((error) => muFiles.has(error.file))
      .map((error) => `${error.file}: ${error.message}`),
  );
  const logStart = host.logs.length;
  await host.register(
    mcpExtension({
      client: { name: MU_NAME, version: cliPackage.version },
      servers: config.servers,
      shadowed: config.shadowed,
      errors: config.errors,
      ...(projectDir ? { projectDir } : {}),
      approvals: await loadMcpApprovals(join(home, ".mu", "mcp", "approvals.json")),
      userFile,
      home,
      setupHint: MU_MCP_SETUP_HINT,
      cacheDir: options.mcpCacheDir ?? muMcpCacheDir(home),
      ...(options.warmMcp !== undefined ? { warm: options.warmMcp } : {}),
    }),
  );
  warnings.push(...host.logs.slice(logStart));

  const customizations = await new Customizations(
    cwd,
    options.profile ?? "coding",
    home,
    options.interactive,
  ).discover(extensionOptions.userDir !== false);
  const views = new Views(customizations);
  if (options.interactive) await views.layouts.load();
  const roles = new Roles(customizations);
  await customizations.activate(host, (entry, extension) =>
    views.wrap(entry, {
      name: entry.id,
      activate: async (api) => {
        let open = true;
        try {
          await extension.activate({
            ...api,
            registerSubagent: (input) => {
              if (!open) throw Error("Register roles during activation");
              const remove = roles.register(entry, input);
              api.onDispose(remove);
              return remove;
            },
          });
        } finally {
          open = false;
        }
      },
      deactivate: () => extension.deactivate?.(),
    }),
  );
  warnings.push(...customizations.diagnostics());
  return { host, warnings, skillFolders, customizations, views, roles };
}
