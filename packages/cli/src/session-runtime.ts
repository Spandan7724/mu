import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  Agent,
  type AgentOptions,
  type CommandRegistry,
  ExtensionHost,
  findModel,
  loadMarkdownCommands,
  optionsFromProfile,
  type PermissionMode,
  type PermissionReply,
  type PermissionRequest,
  type PermissionRule,
  type Profile,
  registryWithCoreCommands,
  type SavedPermissionRule,
  subagentsExtension,
  toCommand,
} from "@mu-agent/agent";
import { withStoredCredentials } from "./auth.ts";
import {
  loadUserConfig,
  readSubagentPins,
  resolveCliModel,
  savedThinkingRequest,
  thinkingCommandChoice,
} from "./config.ts";
import { layoutTool } from "./custom-layout-tool.ts";
import { restrictRead } from "./custom-roles.ts";
import { muDocsFolder } from "./docs.ts";
import { loadBuiltInExtensions } from "./extensions.ts";
import { resolveFolder, type SessionFolders, sessionFolders } from "./folders.ts";
import { MU_FOLDER, MU_SUBAGENTS_HEADING } from "./identity.ts";
import {
  nextPermissionMode,
  permissionModeFor,
  rulesForPermissionMode,
  savedPermissionMode,
} from "./permissions.ts";
import {
  type BrowserFlags,
  DEFAULT_PROFILE,
  profileOptionsFromArgs,
  resolveProfile,
  sessionStoreForProfile,
} from "./profiles.ts";
import type { SessionLeases } from "./session-lease.ts";
import { sessionOutputFolder } from "./session-output.ts";
import { subagentRouteOverride, usableModels } from "./subagent-routes.ts";

export interface SessionRuntimeOptions {
  cwd: string;
  profile?: string | undefined;
  model?: string | undefined;
  // A reasoning level for this session only; unknown levels fail startup.
  thinking?: string | undefined;
  permissionMode?: string | undefined;
  allowAll?: boolean | undefined;
  // Start in the permission mode last chosen in the app when none is given.
  savedPermissionMode?: boolean | undefined;
  safeMode?: boolean | undefined;
  interactive?: boolean;
  noInstructions?: boolean | undefined;
  noCheckpoints?: boolean | undefined;
  // Leaves out /fork where the surface cannot open the new session.
  noFork?: boolean | undefined;
  reviewLastTurn?: boolean;
  browser?: BrowserFlags | undefined;
  // --add-dir folders, as typed; the file tools reach them for this process (D92).
  addDirs?: string[] | undefined;
  // --system-prompt and --append-system-prompt files, as typed.
  systemPromptFile?: string | undefined;
  appendSystemPromptFile?: string | undefined;
  // Merged over the options derived from flags (tests and embedders).
  profileOptions?: Record<string, unknown> | undefined;
  resumeSessionId?: string | undefined;
  sessionId?: string | undefined;
  // Leases every session this process writes (only for the store the runtime creates).
  leases?: SessionLeases | undefined;
  maxTurns?: number | undefined;
  maxCostUsd?: number | undefined;
  agentOptions?: AgentOptions | undefined;
  onDiagnostic?: ((message: string) => void) | undefined;
  permissions: "forward" | "deny";
}

export interface CliSessionRuntime {
  agent: Agent;
  profile: Profile | undefined;
  extensions: ExtensionHost;
  views: import("./custom-views.ts").Views | undefined;
  customizations: import("./customizations.ts").Customizations | undefined;
  commands: CommandRegistry;
  agentOptions: AgentOptions;
  basePermissions: PermissionRule[];
  permissionMode: PermissionMode | undefined;
  permissionModes: readonly PermissionMode[];
  warnings: string[];
  pendingPermissions: ReadonlyMap<string, PermissionRequest>;
  // `true` saves the allow rules through the profile; "session" keeps them
  // until the process exits. A message reaches the model with a denial.
  resolvePermission(
    requestId: string,
    outcome: "allow" | "deny",
    remember?: PermissionRemember,
    message?: string,
  ): boolean;
  // Saved rules followed by this session's, whose source is SESSION_RULES.
  permissionRules(): Promise<SavedPermissionRule[]>;
  forgetPermissionRule(rule: SavedPermissionRule): Promise<void>;
  cyclePermissionMode(): string | undefined;
  setPermissionMode(id: string): string | undefined;
  cancelPermissions(): void;
}

export type PermissionRemember = boolean | "session";

export const SESSION_RULES = "session";

async function promptFile(cwd: string, flag: string, file: string): Promise<string> {
  let text: string;
  try {
    text = await readFile(resolve(cwd, file), "utf8");
  } catch (error) {
    throw new Error(`${flag}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!text.trim()) throw new Error(`${flag}: ${file} is empty`);
  return text.trim();
}

// The replacement stands in for the profile's default prompt, so subagents still add
// their role to it; the addition follows every prompt except recall's, which reads
// only session history.
async function documentationOption(): Promise<{ documentation?: string }> {
  const folder = await muDocsFolder();
  return folder ? { documentation: folder } : {};
}

export async function promptOptionsFromFiles(
  cwd: string,
  files: { replace?: string | undefined; append?: string | undefined },
): Promise<Pick<AgentOptions, "promptFor" | "systemPrompt">> {
  const replacement = files.replace
    ? await promptFile(cwd, "--system-prompt", files.replace)
    : undefined;
  const addition = files.append
    ? await promptFile(cwd, "--append-system-prompt", files.append)
    : undefined;
  return {
    ...(replacement ? { promptFor: () => [{ text: replacement }] } : {}),
    ...(addition
      ? {
          systemPrompt: (defaults, { agent }) =>
            agent === "recall" ? defaults : [...defaults, { text: addition }],
        }
      : {}),
  };
}

export async function createCliSessionRuntime(
  options: SessionRuntimeOptions,
): Promise<CliSessionRuntime> {
  const given = options.agentOptions ?? {};
  const overrides: AgentOptions =
    given.systemPrompt === undefined && given.promptFor === undefined
      ? {
          ...given,
          ...(await promptOptionsFromFiles(options.cwd, {
            replace: options.systemPromptFile,
            append: options.appendSystemPromptFile,
          })),
        }
      : given;
  const useBuiltIns = !overrides.tools;
  const model =
    useBuiltIns || options.model ? await resolveCliModel(options.model) : overrides.model;
  let profile: Profile | undefined;
  let resolved = overrides;
  const flaggedFolders = (options.addDirs ?? []).map((dir) => {
    try {
      return resolveFolder(dir, options.cwd);
    } catch (error) {
      throw new Error(`--add-dir: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
  let folders: SessionFolders | undefined;
  let leases: SessionLeases | undefined;
  let outputFolder: (() => { write: string; read: string } | undefined) | undefined;
  if (useBuiltIns) {
    const profileName = options.profile ?? DEFAULT_PROFILE;
    profile = await resolveProfile(
      profileName,
      {
        ...profileOptionsFromArgs(
          {
            safeMode: options.safeMode,
            noInstructions: options.noInstructions === true,
            noCheckpoints: options.noCheckpoints === true,
            browser: options.browser,
          },
          profileName,
        ),
        folders: () => folders?.reach() ?? flaggedFolders,
        outputFolder: () => outputFolder?.(),
        ...(profileName === "coding" ? await documentationOption() : {}),
        ...(options.profileOptions ?? {}),
      },
      options.safeMode,
    );
    for (const diagnostic of profile.diagnostics ?? [])
      options.onDiagnostic?.(`instruction warning: ${diagnostic}`);
    if (typeof model !== "string") throw new Error("profile loading requires a model reference");
    resolved = await optionsFromProfile(profile, model, overrides);
    if (!resolved.session) {
      const claimer = options.leases;
      leases = claimer;
      resolved = {
        ...resolved,
        session: await sessionStoreForProfile(
          profile,
          undefined,
          claimer && ((id) => claimer.claim(id)),
        ),
      };
    }
  }

  const basePermissions: PermissionRule[] = [...(resolved.permissions ?? [])];
  const sessionRules: PermissionRule[] = [];
  let activePermissionMode: PermissionMode | undefined;
  // Rebuilt rather than appended to, so a mode's final rules (configured denies
  // among them) stay last when an approval adds an allow.
  const currentRules = (): PermissionRule[] =>
    options.allowAll && !activePermissionMode
      ? [...basePermissions, { permission: "*", pattern: "*", action: "allow" }]
      : rulesForPermissionMode(basePermissions, activePermissionMode);
  if (profile) {
    activePermissionMode = options.allowAll
      ? profile.permissionModes?.find((candidate) => candidate.tone === "unrestricted")
      : permissionModeFor(
          profile,
          options.permissionMode ??
            (options.savedPermissionMode
              ? savedPermissionMode(profile, await loadUserConfig(undefined, () => {}))
              : undefined),
        );
    resolved = { ...resolved, permissions: currentRules() };
  } else if (options.permissionMode) {
    throw new Error("--permission-mode requires a profile with permission modes");
  }

  resolved = withStoredCredentials(resolved);
  const loaded =
    useBuiltIns && !options.safeMode
      ? await loadBuiltInExtensions(
          options.cwd,
          resolved.extensions,
          {},
          {},
          {
            project: profile?.name !== "browser",
            profile: profile?.name ?? DEFAULT_PROFILE,
            interactive: options.interactive === true,
          },
        )
      : {
          host: resolved.extensions ?? new ExtensionHost(),
          warnings: options.safeMode
            ? ["Safe mode: extensions, skills, Markdown commands and MCP servers are disabled."]
            : [],
        };
  for (const warning of loaded.warnings) options.onDiagnostic?.(warning);

  const layout =
    options.interactive && profile?.name === "coding" && "views" in loaded
      ? layoutTool(loaded.views)
      : undefined;
  if (layout)
    await loaded.host.register({
      name: "mu.layout",
      activate(api) {
        api.registerTool(layout);
      },
    });

  const pending = new Map<
    string,
    { request: PermissionRequest; resolve: (reply: PermissionReply) => void }
  >();
  const modelInfo = typeof model === "string" ? findModel(model) : model;
  const thinkingLevel =
    resolved.thinkingLevel ??
    (useBuiltIns && modelInfo
      ? savedThinkingRequest(await loadUserConfig(undefined, () => {}), modelInfo)
      : undefined);
  const agent = new Agent({
    ...resolved,
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(model ? { model } : {}),
    extensions: loaded.host,
    ...(options.maxTurns !== undefined || options.maxCostUsd !== undefined
      ? {
          budget: {
            ...(options.maxTurns !== undefined ? { maxTurns: options.maxTurns } : {}),
            ...(options.maxCostUsd !== undefined ? { maxCostUsd: options.maxCostUsd } : {}),
          },
        }
      : {}),
    ...(options.permissions === "forward"
      ? {
          onPermission: (request: PermissionRequest) =>
            new Promise<PermissionReply>((resolve) =>
              pending.set(request.id, { request, resolve }),
            ),
        }
      : {}),
  });
  outputFolder = sessionOutputFolder(agent);
  if (useBuiltIns) {
    const workspace = (profile as { config?: { workspace?: unknown } } | undefined)?.config
      ?.workspace;
    folders = sessionFolders({
      cwd: options.cwd,
      ...(typeof workspace === "string" ? { startFolder: workspace } : {}),
      flagged: flaggedFolders,
      ...("skillFolders" in loaded ? { skillFolders: loaded.skillFolders } : {}),
      session: () => ({ id: agent.sessionId, messages: () => agent.session.messagesAt() }),
    });
    await loaded.host.register(folders.extension);
  }
  const restrictiveMode = profile?.permissionModes?.find((mode) => mode.tone === "restrictive");
  const existingTools = [
    ...(resolved.tools?.map((candidate) => candidate.name) ?? []),
    ...loaded.host.tools.keys(),
  ];
  await loaded.host.register(
    subagentsExtension({
      parent: () => agent,
      routesHeading: MU_SUBAGENTS_HEADING,
      ...("roles" in loaded
        ? {
            roles: loaded.roles.entries,
            rolePin: (id: string) =>
              readSubagentPins(profile?.name ?? DEFAULT_PROFILE)[`custom:${id}`],
            restrictRead: (read, files) => restrictRead(options.cwd, read, files),
          }
        : {}),
      ...(profile?.subagents?.taskSession ? { taskSession: profile.subagents.taskSession } : {}),
      ...(profile?.name === "coding" && profile.subagents ? { coding: profile.subagents } : {}),
      inspectionPermissions: rulesForPermissionMode(basePermissions, restrictiveMode),
      excludeTools: existingTools,
      ...(layout ? { parentOnlyTools: [layout.name] } : {}),
      modelChoices: () => usableModels({ extensions: loaded.host }),
      ...(profile?.name === "coding"
        ? {
            routeOverride: subagentRouteOverride({
              profile: profile.name,
              extensions: loaded.host,
            }),
          }
        : {}),
    }),
  );

  if (options.resumeSessionId) {
    await leases?.claim(options.resumeSessionId);
    const tree = await agent.sessionStore.load(options.resumeSessionId);
    if (!tree) throw new Error(`Session not found: ${options.resumeSessionId}`);
    agent.resume(tree);
  } else if (options.sessionId) {
    agent.newSession(options.sessionId);
    // Establish the scoped session and its profile/environment header before
    // the first operation so a worker crash during startup is still visible
    // and resumable through the same profile scope.
    await agent.sessionStore.save(agent.sessionId, agent.session);
  }

  if (options.thinking) {
    const choice = thinkingCommandChoice(
      agent.modelInfo.id,
      agent.thinkingLevels,
      options.thinking,
    );
    if ("message" in choice) throw new Error(choice.message);
    if (choice.level) agent.setThinking(choice.level);
  }

  const commands = registryWithCoreCommands({
    requestCompaction: (focus) => agent.compactNow(focus),
    costReport: () => agent.costReport(),
    undo: (turnCount) => agent.undo(turnCount),
    undoPoints: () => agent.undoPoints(),
    redo: () => agent.redo(),
    ...(options.noFork
      ? {}
      : {
          fork: (beforeEntryId?: string) => agent.createFork(beforeEntryId),
          forkPoints: () => agent.forkPoints(),
        }),
    diff: () => agent.sessionDiff(),
    ...(options.reviewLastTurn ? { lastTurnDiff: () => agent.lastTurnDiff() } : {}),
    ...(agent.checkpointUnavailable ? { checkpointUnavailable: agent.checkpointUnavailable } : {}),
  });
  for (const command of profile?.commands ?? []) commands.register(command);
  for (const command of loaded.host.commands.all()) commands.register(command);
  if (!options.safeMode) {
    for (const markdown of await loadMarkdownCommands({
      projectDir: options.cwd,
      folder: MU_FOLDER,
    })) {
      commands.register(toCommand(markdown));
    }
  }

  if ("views" in loaded) loaded.views.switchSession(agent.sessionId);
  return {
    agent,
    profile,
    extensions: loaded.host,
    views: "views" in loaded ? loaded.views : undefined,
    customizations: "customizations" in loaded ? loaded.customizations : undefined,
    commands,
    agentOptions: { ...resolved, extensions: loaded.host },
    basePermissions,
    get permissionMode() {
      return activePermissionMode;
    },
    permissionModes: profile?.permissionModes ?? [],
    warnings: loaded.warnings,
    get pendingPermissions() {
      return new Map([...pending].map(([id, value]) => [id, value.request]));
    },
    resolvePermission: (requestId, outcome, remember, message) => {
      const item = pending.get(requestId);
      if (!item) return false;
      pending.delete(requestId);
      if (outcome === "allow" && remember) {
        const rules = (
          item.request.allowRules ?? [
            { permission: item.request.permission, pattern: item.request.pattern },
          ]
        ).map((rule) => ({ ...rule, action: "allow" as const }));
        basePermissions.push(...rules);
        if (remember === "session") sessionRules.push(...rules);
        agent.setPermissions(currentRules());
        if (remember === true) {
          void (async () => {
            for (const rule of rules) {
              await profile?.rememberPermission?.(rule.permission, rule.pattern);
            }
          })().catch((error) =>
            options.onDiagnostic?.(
              `could not remember permission: ${error instanceof Error ? error.message : String(error)}`,
            ),
          );
        }
      }
      item.resolve(message && outcome === "deny" ? { outcome, message } : outcome);
      return true;
    },
    permissionRules: async () => [
      ...((await profile?.savedPermissions?.()) ?? []),
      ...sessionRules.map((rule) => ({ ...rule, source: SESSION_RULES })),
    ],
    forgetPermissionRule: async (rule) => {
      const same = (candidate: PermissionRule) =>
        candidate.permission === rule.permission &&
        candidate.pattern === rule.pattern &&
        candidate.action === rule.action;
      if (rule.source === SESSION_RULES) {
        const index = sessionRules.findLastIndex(same);
        if (index !== -1) sessionRules.splice(index, 1);
      } else {
        await profile?.forgetPermission?.(rule);
      }
      const index = basePermissions.findLastIndex(same);
      if (index !== -1) basePermissions.splice(index, 1);
      agent.setPermissions(currentRules());
    },
    cyclePermissionMode: () => {
      if (!profile) return undefined;
      const next = nextPermissionMode(profile.permissionModes ?? [], activePermissionMode);
      if (!next) return undefined;
      activePermissionMode = next;
      agent.setPermissions(currentRules());
      return next.label;
    },
    setPermissionMode: (id) => {
      if (!profile) return undefined;
      const next = (profile.permissionModes ?? []).find((mode) => mode.id === id);
      if (!next) return undefined;
      activePermissionMode = next;
      agent.setPermissions(currentRules());
      return next.label;
    },
    cancelPermissions: () => {
      for (const [id, item] of pending) {
        pending.delete(id);
        item.resolve("deny");
      }
    },
  };
}
