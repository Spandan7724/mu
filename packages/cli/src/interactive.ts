import { homedir } from "node:os";
import { basename, join, relative } from "node:path";
import { bashTool, resolveRipgrepExecutable } from "@mu/profile-coding";
import {
  App,
  type ColorDepth,
  type ConversationSource,
  CTRL_C_EXIT_WINDOW_MS,
  checkpointCell,
  detectTerminalBackground,
  diffCell,
  diffLinesFromHunks,
  FULLSCREEN_KEYBINDING_GROUPS,
  FullScreenRenderer,
  FullscreenSurface,
  formatCwdForFooter,
  formatKeybindings,
  hyperlink,
  InputDecoder,
  type InputEvent,
  nodeBackgroundProbeIo,
  type PickerRequest,
  type RenderFrame,
  renderKeybindings,
  type SelectItem,
  type Style,
  setTerminalBackground,
  styleText,
  Terminal,
  terminalRows,
  wrapText,
} from "@mu/tui-app";
import {
  type Agent,
  type AgentOptions,
  type AgentRunOptions,
  type CheckpointActionData,
  type CommandResult,
  customMessage,
  type DiffCommandData,
  defaultModelId,
  defaultThinkingLevel,
  FileSessionStore,
  type ForkedCommandData,
  type ForkPointsCommandData,
  type LoadedImage,
  loadImageFile,
  type MarkdownCommandRun,
  type McpAction,
  type McpCommandData,
  type ModelInfo,
  type PermissionMode,
  type ProfileSideAccess,
  readAuthFile,
  removeStoredCredential,
  type SideConversation,
  type SkillsCommandData,
  type SubagentKind,
  type SubagentRoute,
  type SubagentsCommandData,
  saveApiKey,
  startSideConversation,
  supportedThinkingLevels,
  type ThinkingLevel,
  thinkingLevelForModel,
  type UndoPointsCommandData,
  type UserContent,
} from "@mu-agent/agent";
import {
  formatSubagentRoutes,
  prepareImage,
  providerConfig,
  subagentRoleHelp,
  subagentThinking,
  thinkingEffort,
  usageDelta,
} from "@mu-agent/agent/internal";
import cliPackage from "../package.json";
import { currentExecutableCommand } from "./agent-supervisor.ts";
import { SessionBusyError } from "./agent-view-store.ts";
import type { ParsedArgs } from "./args.ts";
import { copyToClipboard, runWithInput } from "./clipboard.ts";
import {
  applySavedThinking,
  loadUserConfig,
  type PinnableSubagent,
  readSubagentPins,
  resolveTuiMode,
  type SubagentPin,
  saveDefaultModel,
  savePermissionMode,
  saveShowThinking,
  saveSkillState,
  saveSubagentPin,
  saveThinkingLevel,
  showThinkingChoice,
  thinkingCommandChoice,
  userConfigPath,
} from "./config.ts";
import { copyCommand } from "./copy-command.ts";
import { isCostReport, renderContextCommand, renderCostCommand } from "./cost-command.ts";
import { Author } from "./custom-author.ts";
import { CustomState } from "./custom-state.ts";
import { Customizations } from "./customizations.ts";
import { transcriptExportCommand } from "./export-command.ts";
import { FileMentions } from "./file-mentions.ts";
import { forkedNotice, forkPickerItems, isForkedCommandData } from "./fork-picker.ts";
import { observeGitBranch } from "./git-branch.ts";
import {
  MU_FATAL_LABEL,
  MU_SUBAGENTS_HEADING,
  muAuthFile,
  muAuthStore,
  muBackgroundOverride,
  muColorDepth,
  muSessionsRoot,
} from "./identity.ts";
import { clipboardToolHint, pastedImagePaths, readClipboardImage } from "./image-input.ts";
import {
  type AccountLoginProvider,
  accountLoginProviders,
  apiKeyLoginProviders,
  loginMethods,
  logoutProviders,
} from "./login.ts";
import type { ModelCatalog } from "./model-catalog.ts";
import {
  availableModels,
  currentFirst,
  type ModelPickerItem,
  modelListRow,
  modelPickerDescription,
  modelPickerItem,
  pickerLevel,
  sortPickerModels,
  thinkingLevelRows,
} from "./model-picker.ts";
import { openLink } from "./open-link.ts";
import { nextPermissionMode } from "./permissions.ts";
import { createRendererRegistry, profileTagline } from "./presentation.ts";
import { browserFlags, folderSessionStores } from "./profiles.ts";
import { reloadArgs } from "./reload.ts";
import { SessionLeases, type SessionOwnerState, sessionOwnerState } from "./session-lease.ts";
import {
  allFolderResumeItems,
  normalizeSessionTitle,
  recentSessions,
  resumePickerItems,
  SESSION_TITLE_MAX_LENGTH,
  shellQuote,
} from "./session-picker.ts";
import { createCliSessionRuntime, SESSION_RULES } from "./session-runtime.ts";
import {
  nextSkillState,
  skillPickerItems,
  skillPickerSummary,
  skillPickerTitle,
} from "./skills-picker.ts";
import { pinnableModels, unavailableSubagentPins } from "./subagent-routes.ts";
import { saveTranscriptMarkdown } from "./transcript-file.ts";
import { formatUserShellRecord, runUserShellCommand } from "./user-shell.ts";

const SPINNER_INTERVAL_MS = 120;

// The fullscreen palette's sections (DESIGN.md §4.2), in order. Built-in commands are
// placed here; a command may name its own group, and the rest go under "more".
const COMMAND_GROUP_ORDER = [
  "agent",
  "session",
  "changes",
  "project",
  "view",
  "mu",
  "more",
  "skills",
];
const COMMAND_GROUPS: Record<string, string> = {
  model: "agent",
  thinking: "agent",
  permissions: "agent",
  subagents: "agent",
  skills: "agent",
  mcp: "agent",
  "shell-hooks": "agent",
  compact: "agent",
  context: "agent",
  cost: "agent",
  new: "session",
  resume: "session",
  fork: "session",
  rename: "session",
  export: "session",
  copy: "session",
  btw: "session",
  diff: "changes",
  undo: "changes",
  redo: "changes",
  track: "changes",
  untrack: "changes",
  "add-dir": "project",
  folders: "project",
  instructions: "project",
  reload: "project",
  "reload-extensions": "project",
  extensions: "project",
  browser: "project",
  tabs: "project",
  signin: "project",
  "show-thinking": "view",
  keybindings: "view",
  help: "mu",
  login: "mu",
  logout: "mu",
};
// Keys that do what a command does.
const COMMAND_KEYS: Record<string, string> = { permissions: "shift+tab" };

export function formatTerminalTitle(cwd: string): string {
  return `mu - ${basename(cwd) || cwd}`;
}

export function renderDiffCommand(
  data: DiffCommandData,
  width: number,
  depth: ColorDepth,
): string[] {
  return data.files.flatMap((file, index) => [
    ...(index > 0 ? [""] : []),
    ...diffCell(
      {
        path: file.path,
        added: file.added,
        removed: file.removed,
        lines: diffLinesFromHunks(file.hunks),
      },
      { width, depth },
    ),
  ]);
}

export function renderCheckpointCommand(
  data: CheckpointActionData,
  width: number,
  depth: ColorDepth,
): string[] {
  return checkpointCell(
    {
      action: data.action,
      files: data.files,
      turnCount: data.turnCount ?? 1,
      messageCount: data.messageCount,
      promptRestored: data.action === "undo" && data.prompt !== undefined,
    },
    { width, depth },
  );
}

// The authorization URL is far wider than any terminal, so it always wraps.
// An OSC 8 hyperlink keeps every wrapped row part of one clickable link;
// terminals without OSC 8 still show the complete URL as plain text.
export function formatAuthUrl(
  url: string,
  opened: boolean,
  provider: string,
  depth: ColorDepth,
  platform: string = process.platform,
): string[] {
  const modifier = platform === "darwin" ? "cmd" : "ctrl";
  return [
    opened
      ? `  Complete the ${provider} sign-in in your browser, or open this URL:`
      : `  Could not open a browser. Open this URL to continue:`,
    `  ${styleText(hyperlink(url), { link: true }, depth)}`,
    `  ${styleText(hyperlink(url, `${modifier}+click to open`), { dim: true }, depth)}`,
  ];
}

export function formatResumeHint(sessionId: string, depth: ColorDepth): string {
  const label = styleText("To resume this session:", { resumeHint: true }, depth);
  return `  ${label} mu --resume ${sessionId}`;
}

export function formatInstructionsOutput(message: string): string[] {
  return ["", `  ${message}`, ""];
}

const SUBAGENT_NAME_STYLES: Record<SubagentKind, Style> = {
  task: { task: true },
  counsel: { counsel: true },
  recall: { toolRead: true },
};

export function stoppedBackgroundNotice(stopped: string[]): string {
  return `stopped background work ${stopped.join(", ")}; its result is kept in the previous session`;
}

export function formatSubagentsOutput(data: SubagentsCommandData, depth: ColorDepth): string[] {
  return [
    ...(data.custom?.map((c) => `  @${c.id} · ${c.summary}`) ?? []),
    ...formatSubagentRoutes(data.routes, {
      heading: MU_SUBAGENTS_HEADING,
      name: (kind, text) => styleText(text, SUBAGENT_NAME_STYLES[kind], depth),
      route: (text) => styleText(text, { dim: true }, depth),
    }).map((line) => (line ? `  ${line}` : "")),
    "",
  ];
}

const SAVED_RULES = "\u0000saved-rules";

// Where a saved rule lives, in the words the user would use for it.
function ruleSource(source: string): string {
  if (source === SESSION_RULES) return "this session";
  const home = homedir();
  if (source === join(process.cwd(), ".mu", "config.local.json")) return "local";
  if (source === join(process.cwd(), ".mu", "config.json")) return "project";
  if (source === join(home, ".mu", "config.json")) return "user";
  return source.startsWith(`${home}/`) ? `~/${relative(home, source)}` : source;
}

function ownerConflict(
  state: SessionOwnerState,
  messages: { agentView: string },
): string | undefined {
  switch (state.kind) {
    case "free":
      return undefined;
    case "process":
      return `  ${new SessionBusyError(state.ownership).message}`;
    case "agent-view":
      return messages.agentView;
    case "agent-view-stale":
      return `  ${state.ownership.sessionId} has a stale runtime owner · open mu agents to recover it safely`;
  }
}

// app.setModel zeroes the footer's context, so the session's restored usage is handed over
// after it: the agent's own usage event for a resume may already have been delivered.
export function showSessionInFooter(
  agent: Pick<
    Agent,
    | "modelRef"
    | "contextWindow"
    | "thinking"
    | "thinkingLevels"
    | "usage"
    | "contextTokens"
    | "contextPercent"
  >,
  app: Pick<App, "setModel" | "setThinking" | "handleEvent">,
): void {
  app.setModel(agent.modelRef, agent.contextWindow);
  app.setThinking(agent.thinking, agent.thinkingLevels);
  app.handleEvent({
    type: "usage_updated",
    sessionTotals: agent.usage,
    contextTokens: agent.contextTokens,
    contextPercent: agent.contextPercent,
  });
}

export async function initializeInteractiveSession(
  agent: Pick<Agent, "sessionStore" | "resume">,
  sessionId: string | undefined,
): Promise<boolean> {
  if (!sessionId) return false;
  const session = await agent.sessionStore.load(sessionId);
  if (!session) throw new Error(`no such session: ${sessionId}`);
  agent.resume(session);
  return true;
}

export function startNewInteractiveSession(
  agent: Pick<
    Agent,
    "newSession" | "sessionId" | "modelRef" | "contextWindow" | "thinking" | "thinkingLevels"
  >,
  app: Pick<
    App,
    "setModel" | "setThinking" | "handleEvent" | "replaceTranscript" | "banner" | "renderFrame"
  >,
  renderer: { clear(): void; renderNow(frame: RenderFrame): void },
): string {
  agent.newSession();
  app.setModel(agent.modelRef, agent.contextWindow);
  app.setThinking(agent.thinking, agent.thinkingLevels);
  app.handleEvent({
    type: "usage_updated",
    sessionTotals: {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
    },
    contextTokens: 0,
    contextPercent: 0,
  });
  app.replaceTranscript([], app.banner(), (width) => app.banner(width));
  renderer.clear();
  renderer.renderNow(app.renderFrame());
  return agent.sessionId;
}

export { availableModels, modelPickerDescription } from "./model-picker.ts";

// Post-login selection resolves the same default as startup. Keeping a second
// table here let the two drift: providers listed only in the catalog's table
// were picked by refreshed-catalog order after login, which models.dev owns.
export function preferredProviderModel(
  provider: string,
  models: readonly ModelInfo[],
): ModelInfo | undefined {
  const providerModels = models.filter((model) => model.provider === provider);
  const preferred = defaultModelId(provider);
  return (
    (preferred ? providerModels.find((model) => model.id === preferred) : undefined) ??
    providerModels[0]
  );
}

function isMarkdownCommandRun(data: unknown): data is MarkdownCommandRun {
  return (
    typeof data === "object" &&
    data !== null &&
    (data as { kind?: unknown }).kind === "markdown-command" &&
    typeof (data as { prompt?: unknown }).prompt === "string"
  );
}

export { thinkingCommandChoice } from "./config.ts";
export { registerDeclaredRenderers } from "./presentation.ts";

export async function runInteractive(
  args: ParsedArgs,
  options: AgentOptions = {},
  modelCatalog?: ModelCatalog,
): Promise<number> {
  const terminal = new Terminal();
  terminal.fatalLabel = MU_FATAL_LABEL;
  if (!terminal.isTty) {
    process.stderr.write("mu: not a terminal — use -p for headless mode\n");
    return 2;
  }

  const userConfig = await loadUserConfig(undefined, () => {});
  const fullscreen = resolveTuiMode(args.tuiMode, userConfig) === "fullscreen";
  const leases = new SessionLeases("tui");
  let runtime: Awaited<ReturnType<typeof createCliSessionRuntime>>;
  try {
    runtime = await createCliSessionRuntime({
      cwd: process.cwd(),
      profile: args.profile,
      model: args.model,
      thinking: args.thinking,
      permissionMode: args.permissionMode,
      allowAll: args.allowAll,
      savedPermissionMode: true,
      reviewLastTurn: fullscreen,
      safeMode: args.safeMode,
      interactive: true,
      noInstructions: args.noInstructions,
      noCheckpoints: args.noCheckpoints,
      addDirs: args.addDirs,
      systemPromptFile: args.systemPromptFile,
      appendSystemPromptFile: args.appendSystemPromptFile,
      browser: browserFlags(args),
      resumeSessionId: args.resumeSessionId,
      leases,
      agentOptions: options,
      permissions: "forward",
      onDiagnostic: (message) => process.stderr.write(`mu: ${message}\n`),
    });
  } catch (error) {
    await leases.releaseAll();
    process.stderr.write(
      `mu: could not start interactive session: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 2;
  }
  const { agent, profile, extensions, commands } = runtime;
  const modelRef = agent.modelRef;
  const resolved = runtime.agentOptions;
  let activePermissionMode: PermissionMode | undefined = runtime.permissionMode;
  let sessionResumable = Boolean(args.resumeSessionId);

  const registry = createRendererRegistry(profile, extensions.renderers, process.cwd());
  const depth = muColorDepth();
  let app: App;
  const remote = Boolean(process.env.SSH_TTY || process.env.SSH_CONNECTION);
  // Fullscreen draws from the app itself, so it ignores the inline frames passed to it.
  const surface = fullscreen
    ? new FullscreenSurface(terminal, () => app, depth, 16, {
        runCommand: (text) => void runCommand(text),
        animateWelcome: userConfig.welcomeAnimation ?? !remote,
        resumeSession: (sessionId) => void resumeSession(sessionId),
        openLink: (url) => {
          // A browser started over SSH would open on the remote machine.
          if (remote) return "remote";
          return openLink(url) ? "opened" : "failed";
        },
        copy: async (text) => {
          const result = await copyToClipboard(text, {
            env: process.env,
            platform: process.platform,
            run: runWithInput,
            writeTerminal: (data) => terminal.write(data),
          });
          if (result.ok) return result;
          return {
            ok: false,
            reason:
              result.cause === "too-large"
                ? "too large for the terminal's clipboard"
                : "tmux could not take it",
          };
        },
      })
    : undefined;
  const renderer = surface ?? new FullScreenRenderer(terminal);
  const renderNow = () => (surface ? surface.renderNow() : renderer.renderNow(app.renderFrame()));
  let stopGitBranch = () => {};
  let exiting = false;
  let reloadRequested = false;
  let activeRun: Promise<void> | undefined;
  let sideRun: Promise<void> | undefined;
  let sideConversation: SideConversation | undefined;
  let unsubscribeSide: (() => void) | undefined;
  let closingSide: Promise<void> | undefined;
  let activeShell: Promise<void> | undefined;
  let shellController: AbortController | undefined;
  let loginController: AbortController | undefined;
  const shellTool =
    resolved.tools?.find((candidate) => candidate.name === "bash") ??
    bashTool({ root: process.cwd() });

  // Leaving must not strand an in-flight run or a permission promise: abort the
  // run and deny anything still waiting, or the process lingers after the UI
  // is gone.
  const shutdown = () => {
    stopGitBranch();
    loginController?.abort();
    shellController?.abort();
    modelCatalog?.stop();
    agent.stop();
    sideConversation?.agent.stop();
    runtime.cancelPermissions();
  };

  const activeAgent = () =>
    app?.activeConversation === "side" && sideConversation ? sideConversation.agent : agent;
  const activeRunPromise = () => (app?.activeConversation === "side" ? sideRun : activeRun);

  const tagline = profileTagline(profile, resolved.sessionEnvironment);
  app = new App({
    ...(runtime.views ? { widgets: runtime.views } : {}),
    width: terminal.columns,
    height: terminal.rows,
    depth,
    model: modelRef,
    version: cliPackage.version,
    ...(tagline ? { tagline } : {}),
    cwd: formatCwdForFooter(process.cwd(), process.env.HOME ?? process.env.USERPROFILE),
    contextWindow: agent.contextWindow,
    thinkingLevels: agent.thinkingLevels,
    showThinking: userConfig.showThinking !== false,
    ...(surface ? { fullscreen: true } : {}),
    registry,
    callbacks: {
      onSubmit: (text, content) => {
        // A second concurrent run would share the Agent's abort controller,
        // session and usage totals. Mid-run input is steering, which is what
        // the loop's steering queue exists for.
        if (activeShell) {
          commitLines(["  A shell command is already running; press Esc to cancel it."]);
          paint();
          return false;
        }
        if (activeRunPromise() || activeAgent().isRunning) activeAgent().send(content ?? text);
        else beginRun(content ?? text);
        return true;
      },
      onSteer: (text, content) => {
        if (activeShell) {
          commitLines(["  A shell command is already running; press Esc to cancel it."]);
          paint();
          return false;
        }
        activeAgent().send(content ?? text);
        return true;
      },
      onFollowUp: (text, content) => {
        if (activeShell) {
          commitLines(["  A shell command is already running; press Esc to cancel it."]);
          paint();
          return false;
        }
        activeAgent().followUp(content ?? text);
        return true;
      },
      onPaste: (text) => {
        const paths = pastedImagePaths(text, process.cwd());
        if (!paths) return false;
        void (async () => {
          for (const path of paths) {
            try {
              attachImage(await loadImageFile(path));
            } catch (error) {
              commitLines([`  ${error instanceof Error ? error.message : String(error)}`]);
            }
          }
          paint();
        })();
        return true;
      },
      onPasteImage: () => {
        void (async () => {
          const bytes = await readClipboardImage();
          if (!bytes) {
            commitLines([
              bytes === null
                ? "  No image on the clipboard."
                : `  Could not read the clipboard: ${clipboardToolHint()}.`,
            ]);
          } else {
            const checked = await prepareImage(bytes);
            if (!checked) commitLines(["  The clipboard holds an image mu cannot read."]);
            else if (!checked.ok) commitLines([`  Clipboard image: ${checked.reason}`]);
            else attachImage(checked.loaded);
          }
          paint();
        })();
      },
      onEditQueued: (kind, text) => activeAgent().removeQueuedMessage(kind, text),
      onSendQueuedNow: (text) => activeAgent().sendQueuedNow(text),
      onShell: (command) => beginUserShell(command),
      onAbort: (via) => {
        if (shellController) shellController.abort();
        else activeAgent().abort({ by: "user", via });
      },
      onStopBackground: (id) => {
        agent.stopBackgroundWork(id);
      },
      onMessageSubagent: (id, text) => agent.messageChild(id, text),
      onBackgroundTools: (toolCallIds) => {
        agent.backgroundToolCalls(toolCallIds);
      },
      onExit: () => {
        exiting = true;
        shutdown();
      },
      onCommand: (text) => {
        if (activeShell) {
          commitLines(["  Wait for the shell command to finish, or press Esc to cancel it."]);
          paint();
          return;
        }
        void runCommand(text);
      },
      onMentionQuery: (query) => fileMentions.query(query),
      onCyclePermissionMode: () => cyclePermissionMode(),
      onPermissionReply: (id, outcome, remember, source, message) => {
        if (source === "side") return;
        const pending = runtime.pendingPermissions.get(id);
        if (!pending) return;
        runtime.resolvePermission(id, outcome, remember, message);
      },
      onCloseSide: () => void closeSideConversation(),
    },
  });
  // `/thinking high` sets the level directly; a bare `/thinking` opens the same reasoning
  // list as /model.
  const applyThinking = async (level: ThinkingLevel, source: ConversationSource) => {
    const target = activeAgent();
    const running = Boolean(activeRunPromise() || target.isRunning);
    target.setThinking(level);
    app.setThinking(target.thinking, target.thinkingLevels, source);
    const set = `  thinking set to ${target.thinking}${running ? " · from the next turn" : ""}`;
    try {
      await saveThinkingLevel(target.modelRef, target.thinking);
      commitLines([`${set} · saved for ${target.modelInfo.id}`], source);
    } catch (error) {
      commitLines(
        [
          set,
          `  could not save thinking level: ${error instanceof Error ? error.message : String(error)}`,
        ],
        source,
      );
    }
    paint();
  };
  const openCurrentThinking = (source: ConversationSource, onBack?: () => void) => {
    const target = activeAgent();
    const running = Boolean(activeRunPromise() || target.isRunning);
    app.openPicker({
      title: `thinking for ${target.modelInfo.id}${running ? " · model locked until the run ends" : ""}`,
      items: thinkingLevelRows(
        target.thinkingLevels,
        target.thinking,
        "current",
        defaultThinkingLevel(target.modelInfo),
      ),
      selected: target.thinking,
      onChoose: (level) => {
        if (level !== activeAgent().thinking) void applyThinking(level as ThinkingLevel, source);
      },
      ...(onBack ? { onBack } : {}),
    });
  };
  commands.register({
    name: "thinking",
    description: "Set the reasoning level for the active model",
    side: true,
    run: async (ctx) => {
      const source = app.activeConversation;
      const target = activeAgent();
      const choice = thinkingCommandChoice(target.modelInfo.id, target.thinkingLevels, ctx.args);
      if ("message" in choice) return { handled: true, message: choice.message };
      if (choice.level) {
        await applyThinking(choice.level, source);
        return { handled: true };
      }
      openCurrentThinking(source, () => app.openCommandMenu());
      return { handled: true };
    },
  });
  commands.register({
    name: "show-thinking",
    description: "Show or hide thinking blocks (display only)",
    side: true,
    run: async (ctx) => {
      const choice = showThinkingChoice(app.showThinking, ctx.args);
      if ("message" in choice) return { handled: true, message: choice.message };
      app.setShowThinking(choice.show);
      const state = choice.show ? "shown" : "hidden";
      try {
        await saveShowThinking(choice.show);
        return { handled: true, message: `thinking blocks ${state} · saved` };
      } catch (error) {
        return {
          handled: true,
          message: `thinking blocks ${state} · could not save: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    },
  });
  // /model lists the models, then the chosen model's reasoning levels; nothing changes
  // until a level is chosen. During a run only the level of the current model can change.
  commands.register({
    name: "model",
    description: "Switch the model and its reasoning level",
    side: true,
    run: async () => {
      const source = app.activeConversation;
      const target = activeAgent();
      if (activeRunPromise() || target.isRunning) {
        if (target.thinkingLevels.length < 2) {
          return { handled: true, message: "Cannot switch models during a run." };
        }
        openCurrentThinking(source);
        return { handled: true };
      }
      let auth: Awaited<ReturnType<typeof readAuthFile>>;
      try {
        auth = await readAuthFile({ authFile: muAuthFile() });
      } catch (error) {
        return {
          handled: true,
          message: `Could not read saved authentication: ${
            error instanceof Error ? error.message : String(error)
          }`,
        };
      }
      const config = await loadUserConfig(userConfigPath(), () => {});
      const authenticatedProviders = new Set(Object.keys(auth.providers));
      const pickerItems = () =>
        currentFirst(
          sortPickerModels(availableModels(extensions, authenticatedProviders)).map((model) => {
            const ref = `${model.provider}/${model.id}`;
            const credential = auth.providers[model.provider];
            return modelPickerItem(
              model,
              modelPickerDescription(
                model,
                credential?.type ??
                  (extensions.models.has(ref)
                    ? "extension"
                    : providerConfig(model.provider)?.auth === "none"
                      ? "local"
                      : "apiKey"),
              ),
            );
          }),
          target.modelRef,
        );
      // Fullscreen picks the level in the list (←→ over stops); inline asks after.
      const chosenLevels = new Map<string, string>();
      let listPicker: PickerRequest | undefined;
      const levelOf = (item: ModelPickerItem) =>
        chosenLevels.get(item.label) ??
        (item.label === target.modelRef
          ? target.thinking
          : pickerLevel(item, config.thinking?.[item.label]));
      const rows = (items: ModelPickerItem[]): SelectItem[] =>
        items.map((item) => {
          const row = modelListRow(item, levelOf(item), item.label === target.modelRef);
          const options = item.thinkingLevels ?? [];
          if (!surface || options.length < 2) return row;
          return {
            ...row,
            levels: {
              options,
              chosen: levelOf(item) ?? options[0] ?? "",
              choose: (level: string) => {
                chosenLevels.set(item.label, level);
                if (listPicker)
                  app.updatePicker(listPicker, { title: listPicker.title, items: rows(items) });
                paint();
              },
            },
          };
        });
      const title = (count: number, suffix: string) =>
        `select a model · ${count} available${suffix}`;

      const switchModel = async (label: string, level: string | undefined) => {
        target.setModel(label);
        if (level) target.setThinking(level as ThinkingLevel);
        else applySavedThinking(target);
        app.setModel(label, target.contextWindow, source);
        app.setThinking(target.thinking, target.thinkingLevels, source);
        const shown = target.thinkingLevels.length > 1 ? ` · ${target.thinking}` : "";
        const problems: string[] = [];
        if (level) {
          await saveThinkingLevel(label, target.thinking).catch((error: unknown) =>
            problems.push(
              `  could not save thinking level: ${error instanceof Error ? error.message : String(error)}`,
            ),
          );
        }
        if (source === "side") {
          commitLines([`  side model set to ${label}${shown}`, ...problems], source);
          paint();
          return;
        }
        try {
          await saveDefaultModel(label);
          commitLines([`  model set to ${label}${shown} · saved as default`, ...problems], source);
        } catch (error) {
          commitLines(
            [
              `  model set to ${label}${shown}`,
              `  could not save default: ${error instanceof Error ? error.message : String(error)}`,
              ...problems,
            ],
            source,
          );
        }
        paint();
      };

      let items = pickerItems();
      const openLevels = (item: ModelPickerItem) => {
        const levels = item.thinkingLevels ?? [];
        const isCurrent = item.label === target.modelRef;
        const saved = config.thinking?.[item.label];
        const active = isCurrent ? target.thinking : (pickerLevel(item, saved) ?? levels[0] ?? "");
        app.openPicker({
          title: `thinking for ${item.label.slice(item.label.indexOf("/") + 1)}`,
          items: thinkingLevelRows(
            levels,
            active,
            isCurrent ? "current" : saved === active ? "saved" : undefined,
            item.defaultThinking,
          ),
          selected: active,
          onChoose: (level) => {
            if (!isCurrent) void switchModel(item.label, level);
            else if (level !== target.thinking) void applyThinking(level as ThinkingLevel, source);
          },
          onBack: () => openList(item.label),
        });
        paint();
      };
      const choose = (label: string) => {
        const item = items.find((candidate) => candidate.label === label);
        const level = item && surface && item.thinkingLevels ? levelOf(item) : undefined;
        if (item && level) {
          if (label !== target.modelRef) void switchModel(label, level);
          else if (level !== target.thinking) void applyThinking(level as ThinkingLevel, source);
        } else if (item?.thinkingLevels) openLevels(item);
        else if (label !== target.modelRef) void switchModel(label, undefined);
      };
      const openList = (selected?: string): PickerRequest => {
        const picker: PickerRequest = {
          title: title(items.length, ""),
          filterable: true,
          items: rows(items),
          ...(selected ? { selected } : {}),
          onChoose: choose,
          onBack: () => app.openCommandMenu(),
        };
        app.openPicker(picker);
        listPicker = picker;
        return picker;
      };

      const refreshing = modelCatalog !== undefined && !modelCatalog.hasFreshModels;
      if (items.length === 0 && !refreshing) {
        return { handled: true, message: "No authenticated models. Run /login first." };
      }
      const picker = openList();
      if (refreshing) {
        picker.title = title(items.length, " · refreshing");
        void modelCatalog.ensureFresh().then((refresh) => {
          if (exiting) return;
          items = pickerItems();
          const suffix = refresh.ok ? "" : ` · ${refresh.fallback}`;
          const updated = app.updatePicker(picker, {
            title: title(items.length, suffix),
            items: rows(items),
          });
          let diagnosed = false;
          if (!refresh.ok) {
            commitLines(
              [
                `  model discovery failed · showing ${refresh.fallback} catalog`,
                `  ${refresh.error}`,
              ],
              source,
            );
            diagnosed = true;
          } else if (refresh.cacheWarning) {
            commitLines([`  ${refresh.cacheWarning}`], source);
            diagnosed = true;
          }
          if (updated || diagnosed) paint();
        });
      }
      return { handled: true };
    },
  });
  commands.register({
    name: "login",
    description: "Configure provider authentication",
    run: (ctx) => {
      if (ctx.args.trim()) {
        return { handled: true, message: "Run /login, then choose an authentication method." };
      }
      if (activeRun || agent.isRunning) {
        return { handled: true, message: "Cannot change authentication during a run." };
      }
      openLoginMethodPicker();
      return { handled: true };
    },
  });
  commands.register({
    name: "logout",
    description: "Remove provider authentication",
    run: async (ctx) => {
      if (ctx.args.trim()) {
        return { handled: true, message: "Run /logout, then choose a provider." };
      }
      if (activeRun || agent.isRunning) {
        return { handled: true, message: "Cannot change authentication during a run." };
      }
      let auth: Awaited<ReturnType<typeof readAuthFile>>;
      try {
        auth = await readAuthFile({ authFile: muAuthFile() });
      } catch (error) {
        return {
          handled: true,
          message: `Could not read saved authentication: ${
            error instanceof Error ? error.message : String(error)
          }`,
        };
      }
      const providers = logoutProviders(auth);
      if (providers.length === 0) {
        return {
          handled: true,
          message:
            "No stored credentials to remove. /logout only removes credentials saved by /login; environment variables are unchanged.",
        };
      }
      app.openPicker({
        title: "Select provider to log out:",
        filterable: true,
        items: providers.map((provider) => ({
          label: provider.name,
          description: provider.description,
          value: provider.id,
        })),
        onChoose: (provider) => void logoutProvider(provider, providers),
        onBack: () => app.openCommandMenu(),
      });
      return { handled: true };
    },
  });
  commands.register({
    name: "permissions",
    description: "Choose what mu is allowed to do",
    run: () => {
      const modes = profile?.permissionModes ?? [];
      if (modes.length === 0) {
        return { handled: true, message: "This profile does not define permission modes." };
      }
      const openModes = async (): Promise<void> => {
        const rules = await runtime.permissionRules();
        app.openPicker({
          title: "update permissions",
          items: [
            ...modes.map((mode) => ({
              label: mode.label,
              description: `${mode.description}${mode.id === activePermissionMode?.id ? " · current" : ""}`,
            })),
            ...(rules.length > 0
              ? [
                  {
                    label: "saved rules",
                    description: `${rules.length} ${rules.length === 1 ? "rule" : "rules"}`,
                    value: SAVED_RULES,
                  },
                ]
              : []),
          ],
          onChoose: (value) => {
            if (value === SAVED_RULES) {
              void openRules();
              return;
            }
            const mode = modes.find((candidate) => candidate.label === value);
            if (mode) applyPermissionMode(mode);
          },
          onBack: () => app.openCommandMenu(),
        });
        paint();
      };
      const openRules = async (): Promise<void> => {
        const rules = await runtime.permissionRules();
        if (rules.length === 0) {
          await openModes();
          return;
        }
        app.openPicker({
          title: "saved rules",
          items: rules.map((rule, index) => ({
            label: `${rule.permission}  ${rule.pattern}`,
            description: `${rule.action} · ${ruleSource(rule.source)}`,
            value: String(index),
          })),
          onChoose: () => {},
          onDelete: (value) => {
            const rule = rules[Number(value)];
            if (!rule) return;
            void (async () => {
              try {
                await runtime.forgetPermissionRule(rule);
                await openRules();
              } catch (error) {
                commitLines([
                  `  could not remove the rule: ${error instanceof Error ? error.message : String(error)}`,
                ]);
                paint();
              }
            })();
          },
          onBack: () => void openModes(),
        });
        paint();
      };
      void openModes();
      return { handled: true };
    },
  });
  commands.register({
    name: "rename",
    description: "Name the current conversation",
    run: async (ctx) => {
      if (activeRun || agent.isRunning) {
        return { handled: true, message: "Cannot rename during a run." };
      }
      const rename = async (input: string): Promise<string> => {
        if (activeRun || agent.isRunning) return "Cannot rename during a run.";
        const title = normalizeSessionTitle(input);
        if (!title) return "Conversation name cannot be empty.";
        if (title.length > SESSION_TITLE_MAX_LENGTH) {
          return `Conversation names can be at most ${SESSION_TITLE_MAX_LENGTH} characters.`;
        }
        const previousTitle = agent.session.header?.title;
        agent.session.setTitle(title);
        try {
          await agent.sessionStore.save(agent.sessionId, agent.session);
          sessionResumable = true;
          return `renamed conversation to ${title}`;
        } catch (error) {
          agent.session.setTitle(previousTitle);
          return `Could not rename conversation: ${
            error instanceof Error ? error.message : String(error)
          }`;
        }
      };
      if (ctx.args.trim()) return { handled: true, message: await rename(ctx.args) };
      app.openPrompt({
        title: "name this conversation",
        onSubmit: (value) => {
          void rename(value).then((message) => {
            commitLines([`  ${message}`]);
            paint();
          });
        },
      });
      return { handled: true };
    },
  });
  if (runtime.views)
    commands.register({
      name: "layout",
      description: "Inspect, move, collapse or open widgets",
      run: async ({ args }) => ({
        handled: true,
        message: (await runtime.views?.command(args)) ?? "",
      }),
    });
  const customizations =
    runtime.customizations ??
    (args.safeMode
      ? new Customizations(process.cwd(), profile?.name ?? "coding", homedir(), true)
      : undefined);
  if (runtime.customizations) {
    const author = new Author(runtime.customizations);
    commands.register({
      name: "customize",
      description: "Preview or undo a meter, reviewer or findings panel",
      run: async ({ args }) => ({ handled: true, message: await author.run(args) }),
    });
  }
  if (customizations)
    commands.register({
      name: "extensions",
      description: "Inspect, review, approve or disable customizations",
      run: async ({ args }) => {
        const [action, id, scope, confirm] = args.trim().split(/\s+/);
        if (action === "restore" || action === "purge") {
          if (!id || (scope !== "session" && scope !== "project" && scope !== "global"))
            throw Error("Specify owner and global, project or session");
          if (action === "purge" && confirm !== "confirm")
            throw Error(`Deletes state and backup. Type /extensions purge ${id} ${scope} confirm`);
          await new CustomState(
            customizations.home,
            customizations.cwd,
            customizations.profile,
          ).recover(id, scope, agent.sessionId, action === "purge");
          return { handled: true, message: "State updated. Restart Mu." };
        }
        if (!runtime.customizations && action && !["list", "disable", "review"].includes(action))
          throw Error("Restart normally to approve customizations");
        return { handled: true, message: await customizations.manage(args) };
      },
    });
  commands.register({
    name: "reload-extensions",
    description: "Reload extensions and reopen this session",
    run: () => {
      if (!process.execve || process.platform === "win32") {
        return { handled: true, message: "Restart Mu to reload extensions on this platform." };
      }
      if (
        activeRun ||
        agent.isRunning ||
        activeShell ||
        loginController ||
        agent.backgroundWork.length
      ) {
        return {
          handled: true,
          message: "Wait for active work to finish before reloading extensions.",
        };
      }
      if (sideConversation || sideRun || closingSide) {
        return {
          handled: true,
          message: "Close the side conversation before reloading extensions.",
        };
      }
      if (!app.editor.isEmpty) {
        return { handled: true, message: "Save or clear your draft before reloading extensions." };
      }
      reloadRequested = true;
      return { handled: true };
    },
  });
  commands.register({
    name: "resume",
    description: "Resume an earlier session",
    run: async () => {
      if (activeRun || agent.isRunning) {
        return { handled: true, message: "Cannot resume during a run." };
      }
      const deleteSession = agent.sessionStore.delete?.bind(agent.sessionStore);
      // Every folder's sessions (tab): one started elsewhere resumes in its own folder,
      // so choosing it copies the command that does that.
      const openResumePicker = async (everyFolder = false): Promise<boolean> => {
        const here = new Set(await agent.sessionStore.list());
        const across = everyFolder
          ? await allFolderResumeItems(
              await folderSessionStores(muSessionsRoot()),
              profile?.name ?? "coding",
              homedir(),
            )
          : undefined;
        const sessions = across?.items ?? (await resumePickerItems(agent.sessionStore));
        // In fullscreen an empty picker still offers Tab to browse other folders.
        if (!fullscreen && sessions.length === 0 && !everyFolder) return false;
        app.openPicker({
          title: everyFolder ? "resume · every folder" : "resume a session",
          filterable: true,
          items: sessions,
          onTab: () => void openResumePicker(!everyFolder).then(() => paint()),
          tabLabel: everyFolder ? "this folder" : "every folder",
          onChoose: (sessionId) => {
            const folder = across?.folders.get(sessionId);
            if (!here.has(sessionId)) {
              const command = `${folder ? `cd ${shellQuote(folder)} && ` : ""}mu --resume ${sessionId}`;
              void copyToClipboard(command, {
                env: process.env,
                platform: process.platform,
                run: runWithInput,
                writeTerminal: (data) => terminal.write(data),
              }).then((result) => {
                commitLines([
                  `  ${sessionId} was started in ${folder ?? "another folder"}; it resumes there:`,
                  `  ${command}${result.ok ? "  (copied)" : ""}`,
                ]);
                paint();
              });
              return;
            }
            void resumeSession(sessionId);
          },
          ...(deleteSession && !everyFolder
            ? {
                onDelete: (sessionId: string) => {
                  void (async () => {
                    try {
                      if (activeRun || agent.isRunning || sessionId === agent.sessionId) {
                        commitLines([
                          sessionId === agent.sessionId
                            ? "  Cannot delete the current session. Start a new chat first."
                            : "  Cannot delete a session during a run.",
                        ]);
                        paint();
                        return;
                      }
                      const conflict = ownerConflict(await sessionOwnerState(sessionId), {
                        agentView: `  Cannot delete ${sessionId} while it is live in agent view.`,
                      });
                      if (conflict) {
                        commitLines([conflict]);
                        paint();
                        return;
                      }
                      const deleted = await deleteSession(sessionId);
                      if (deleted) {
                        await new CustomState(
                          homedir(),
                          process.cwd(),
                          profile?.name ?? "coding",
                        ).deleteSession(sessionId);
                        await openResumePicker();
                      } else commitLines([`  no such session: ${sessionId}`]);
                    } catch (error) {
                      commitLines([
                        `  Could not delete ${sessionId}: ${
                          error instanceof Error ? error.message : String(error)
                        }`,
                      ]);
                    }
                    paint();
                  })();
                },
              }
            : {}),
          onBack: () => app.openCommandMenu(),
        });
        return true;
      };
      if (!(await openResumePicker())) {
        return { handled: true, message: "No saved sessions." };
      }
      return { handled: true };
    },
  });
  commands.register({
    name: "new",
    description: "Clear the terminal and start a new chat",
    run: () => {
      if (activeRun || agent.isRunning) {
        return { handled: true, message: "Cannot start a new chat during a run." };
      }
      const stopped = agent.backgroundWork;
      startNewInteractiveSession(agent, app, renderer);
      runtime.views?.switchSession(agent.sessionId);
      void leases.keepOnly(agent.sessionId);
      sessionResumable = false;
      loadRecentSessions();
      return stopped.length > 0
        ? { handled: true, message: stoppedBackgroundNotice(stopped) }
        : { handled: true };
    },
  });
  commands.register({
    name: "keybindings",
    description: "List every keybinding",
    side: true,
    run: (ctx) => {
      if (surface) {
        surface.openInfo({
          title: "keybindings",
          render: (width) =>
            renderKeybindings(
              FULLSCREEN_KEYBINDING_GROUPS,
              width,
              {
                title: (text) => styleText(text, { accent: true, bold: true }, depth),
                key: (text) => styleText(text, { bold: true }, depth),
              },
              (text, room) => wrapText(text, room),
            ),
          keys: "↑↓ scroll · esc close",
        });
        return { handled: true };
      }
      ctx.print(formatKeybindings());
      return { handled: true };
    },
  });
  commands.register(
    transcriptExportCommand({
      getSession: () => activeAgent().session,
      getSessionId: () => activeAgent().sessionId,
      getModel: () => activeAgent().modelRef,
      isRunning: () => Boolean(activeRunPromise() || activeAgent().isRunning),
      save: async (markdown, requestedPath, now) =>
        (
          await saveTranscriptMarkdown(markdown, {
            cwd: process.cwd(),
            requestedPath,
            now,
          })
        ).displayPath,
    }),
  );
  commands.register(
    copyCommand({
      getSession: () => activeAgent().session,
      copy: (text) =>
        copyToClipboard(text, {
          env: process.env,
          platform: process.platform,
          run: runWithInput,
          writeTerminal: (data) => terminal.write(data),
        }),
    }),
  );
  const sideAccess = profile?.sideAccess;
  if (sideAccess) {
    commands.register({
      name: "btw",
      description: "Start an ephemeral side conversation",
      run: (ctx) => {
        if (sideConversation || closingSide) {
          return { handled: true, message: "A side conversation is already open." };
        }
        openSideConversation(sideAccess, ctx.args.trim() || undefined);
        return { handled: true };
      },
    });
  }
  commands.register({
    name: "context",
    description: "Show what fills the context window",
    run: () => {
      const report = agent.costReport();
      const render = (width: number) => renderContextCommand(report, width, depth);
      if (surface)
        surface.openInfo({
          title: "context",
          // A resumed session never shows the welcome screen, so the version is here too.
          render: (width) => [
            ...render(width),
            `  ${styleText(`mu v${cliPackage.version}`, { dim: true }, depth)}`,
          ],
          keys: "c compact now · esc close",
          onKey: (name) => {
            if (name !== "c") return false;
            void runCommand("/compact");
            return true;
          },
        });
      else commitLines(render(terminal.columns));
      return { handled: true };
    },
  });
  commands.register({
    name: "help",
    description: "List available commands",
    side: true,
    run: (ctx) => {
      // Fullscreen, the palette is the list: grouped, filterable, with keys.
      if (surface) {
        app.openCommandMenu();
        return { handled: true };
      }
      const side = app.activeConversation === "side";
      const lines = commands
        .list()
        .filter((command) => !side || command.side)
        .map((command) => `  /${command.name.padEnd(12)} ${command.description}`);
      ctx.print(`Available commands:\n${lines.join("\n")}`);
      return { handled: true };
    },
  });

  // The fullscreen palette lists commands by group, with a key where one exists; the
  // inline menu keeps its plain list.
  const groupOf = (c: { name: string; group?: string; kind?: "skill" }) =>
    c.group ?? COMMAND_GROUPS[c.name] ?? (c.kind === "skill" ? "skills" : "more");
  const refreshCommandMenu = () => {
    const listed = commands.list().map((c) => ({
      label: c.name,
      // In the skills group the "Skill:" prefix only repeats the group.
      description:
        surface && c.kind === "skill" ? c.description.replace(/^Skill:\s*/, "") : c.description,
      ...(c.kind ? { kind: c.kind } : {}),
      ...(c.side ? { side: true } : {}),
      ...(surface ? { group: groupOf(c) } : {}),
      ...(surface && COMMAND_KEYS[c.name]
        ? { tag: { text: COMMAND_KEYS[c.name] as string, style: { dim: true } } }
        : {}),
    }));
    if (surface) {
      const rank = (group: string | undefined) => {
        const index = COMMAND_GROUP_ORDER.indexOf(group ?? "");
        return index === -1 ? COMMAND_GROUP_ORDER.length : index;
      };
      listed.sort((a, b) => rank(a.group) - rank(b.group));
    }
    app.setCommands(listed);
  };
  refreshCommandMenu();

  // Layout is intentionally deferred into the renderer's throttled frame.
  // Provider streams often deliver several deltas in one frame interval; an
  // eager app.renderScreen() here would parse and wrap every discarded state.
  const paint = () => renderer.requestRender(() => app.renderFrame());
  if (runtime.views) runtime.views.paint = paint;
  const paintInput = renderNow;
  // `render` draws the same rows at another width; pass it for output laid out to the width.
  const commitLines = (
    lines: string[],
    source: ConversationSource = app.activeConversation,
    render?: (width: number) => string[],
  ) => {
    app.appendTranscript(lines, source, render);
    paint();
  };
  // The fullscreen status line counts what the session has changed; it refreshes when
  // a run ends, and after /undo and /redo.
  const refreshChanges = () => {
    if (!surface) return;
    agent
      .sessionDiff()
      .then((files) => {
        app.setChangedFiles(files);
        surface.refreshReview(files);
        paint();
      })
      .catch(() => {});
  };
  const unsubscribe = agent.subscribe((event) => {
    app.handleEvent(event, "main");
    if (event.type === "agent_end") refreshChanges();
    paint();
  });

  const fileMentions = new FileMentions({
    root: process.cwd(),
    ripgrep: resolveRipgrepExecutable(),
    onReady: () => {
      app.refreshMentionList();
      paint();
    },
  });

  function applyPermissionMode(mode: PermissionMode): void {
    runtime.setPermissionMode(mode.id);
    activePermissionMode = mode;
    app.setPermissionMode(mode, "main");
    if (!profile) return;
    void savePermissionMode(profile.name, mode.id).catch((error: unknown) => {
      commitLines([
        `  could not save permission mode: ${error instanceof Error ? error.message : String(error)}`,
      ]);
      paint();
    });
  }

  function cyclePermissionMode(): void {
    if (app.activeConversation === "side") return;
    const next = nextPermissionMode(profile?.permissionModes ?? [], activePermissionMode);
    if (next) applyPermissionMode(next);
  }

  // The marker goes in the composer; a model that cannot see images gets a note in its place.
  function attachImage(loaded: LoadedImage): void {
    app.attachImage(loaded.image, loaded.info);
    if (!activeAgent().acceptsImages) {
      commitLines([`  ${activeAgent().modelRef} cannot see images; it will get a note instead.`]);
    }
  }

  function beginRun(text: string | UserContent[], options?: AgentRunOptions): void {
    const source = app.activeConversation;
    const target = activeAgent();
    if (activeShell) {
      commitLines(["  A shell command is already running; press Esc to cancel it."], source);
      paint();
      return;
    }
    const running = source === "side" ? sideRun : activeRun;
    if (running || target.isRunning) {
      commitLines(["  A run is already active; submit text to steer it."], source);
      paint();
      return;
    }
    const run = startRun(target, source, text, options).finally(() => {
      if (source === "side") sideRun = undefined;
      else activeRun = undefined;
    });
    if (source === "side") sideRun = run;
    else activeRun = run;
  }

  function openSideConversation(access: ProfileSideAccess, question?: string): void {
    try {
      const conversation = startSideConversation(
        {
          ...resolved,
          model: agent.modelRef,
          thinkingLevel: agent.thinking,
          extensions,
          permissions: access.permissions,
          onPermission: () => Promise.resolve("deny"),
        },
        {
          messages: agent.session.messagesAt(),
          ...(profile?.sideBoundary ? { boundary: profile.sideBoundary() } : {}),
          permissions: access.permissions,
          tools: access.tools,
        },
      );
      sideConversation = conversation;
      let sideCharged = conversation.agent.usage;
      let sideTurns = 0;
      unsubscribeSide = conversation.agent.subscribe((event) => {
        if (event.type === "turn_end" && event.message.stopReason !== "error") sideTurns++;
        if (event.type === "usage_updated") {
          const usage = usageDelta(event.sessionTotals, sideCharged);
          sideCharged = event.sessionTotals;
          if (
            usage.inputTokens +
              usage.outputTokens +
              usage.cacheReadTokens +
              usage.cacheWriteTokens >
            0
          ) {
            void agent
              .recordExternalUsage({
                source: "side",
                model: conversation.agent.modelRef,
                usage,
                turns: sideTurns,
              })
              .catch(() => {});
            sideTurns = 0;
          }
        }
        app.handleEvent(event, "side");
        paint();
      });
      app.openSideConversation(
        conversation.agent.modelRef,
        conversation.agent.contextWindow,
        conversation.agent.thinkingLevels,
      );
      app.setThinking(conversation.agent.thinking, conversation.agent.thinkingLevels, "side");
      app.setPermissionMode({ label: "read-only", tone: "restrictive" }, "side");
      paint();
      if (question) beginRun(question);
    } catch (error) {
      sideConversation = undefined;
      commitLines(
        [
          `  Could not start side conversation: ${error instanceof Error ? error.message : String(error)}`,
        ],
        "main",
      );
    }
  }

  async function closeSideConversation(): Promise<void> {
    if (closingSide) return closingSide;
    const conversation = sideConversation;
    if (!conversation) return;
    app.closeSideConversation();
    unsubscribeSide?.();
    unsubscribeSide = undefined;
    sideConversation = undefined;
    paint();
    closingSide = conversation.close().finally(() => {
      closingSide = undefined;
      paint();
    });
    return closingSide;
  }

  function beginUserShell(command: string): void {
    const source = app.activeConversation;
    const target = activeAgent();
    const running = source === "side" ? sideRun : activeRun;
    if (running || target.isRunning) {
      commitLines(["  Wait for the agent turn to finish before running a shell command."], source);
      paint();
      return;
    }
    if (activeShell) {
      commitLines(["  A shell command is already running; press Esc to cancel it."]);
      paint();
      return;
    }

    const controller = new AbortController();
    shellController = controller;
    activeShell = (async () => {
      const dispatch = (event: Parameters<App["handleEvent"]>[0]) => {
        app.handleEvent(event, source);
        paint();
      };

      dispatch({ type: "agent_start" });
      try {
        const result = await runUserShellCommand(shellTool, command, controller.signal, dispatch);
        target.session.appendMessage(
          customMessage("user_shell_command", formatUserShellRecord(command, result)),
        );
        try {
          await target.sessionStore.save(target.sessionId, target.session);
          if (source === "main") sessionResumable = true;
        } catch (error) {
          commitLines(
            [
              `  shell result could not be saved to the session: ${
                error instanceof Error ? error.message : String(error)
              }`,
            ],
            source,
          );
        }
      } finally {
        dispatch({ type: "agent_end", messages: [], reason: "done" });
      }
    })().finally(() => {
      if (shellController === controller) shellController = undefined;
      activeShell = undefined;
      paint();
    });
  }

  // Each choice is saved at once; skill lookups read the file, so it applies from the
  // next message. Closing prints what changed and refreshes the command menu.
  function openSkillStates(skills: SkillsCommandData["skills"], source: ConversationSource): void {
    const before = new Map(skills.map((skill) => [skill.name, skill.state]));
    const file = userConfigPath();
    const home = process.env.HOME ?? process.env.USERPROFILE;
    const shown = home && file.startsWith(home) ? `~${file.slice(home.length)}` : file;
    // Saves run in order so quick toggles can't overwrite each other's read of the file.
    let saving = Promise.resolve();
    const picker: PickerRequest = {
      title: skillPickerTitle(skills),
      filterable: true,
      items: skillPickerItems(skills),
      onChoose: () => {},
      onToggle: (name) => {
        const skill = skills.find((candidate) => candidate.name === name);
        if (!skill) return;
        skill.state = nextSkillState(skill.state);
        app.updatePicker(picker, {
          title: skillPickerTitle(skills),
          items: skillPickerItems(skills),
        });
        const saved = skill.state === skill.defaultState ? undefined : skill.state;
        saving = saving
          .then(() => saveSkillState(name, saved, file))
          .catch((error) => {
            commitLines(
              [
                `  could not save skill ${name}: ${error instanceof Error ? error.message : String(error)}`,
              ],
              source,
            );
            paint();
          });
      },
      onCancel: () => {
        refreshCommandMenu();
        const summary = skillPickerSummary(before, skills, shown);
        if (summary) commitLines([`  ${summary}`], source);
      },
    };
    app.openPicker(picker);
  }

  // Fullscreen /mcp: a server, then what to do with it; the outcome prints as /mcp's does.
  const MCP_ACTIONS: Record<McpAction, string> = {
    approve: "trust this project's server and let it start",
    reconnect: "connect now and fetch its tools",
    disable: "stop it and keep it off (saved in your config)",
    enable: "turn it back on (saved in your config)",
  };
  function openMcpServers(servers: McpCommandData["servers"], selected?: string): void {
    app.openPicker({
      title: "MCP servers · enter for actions",
      filterable: servers.length > 8,
      ...(selected ? { selected } : {}),
      items: servers.map((server) => ({
        label: server.name,
        value: server.name,
        description: `${server.status} · ${server.tools}`,
        detail: server.error ? `${server.where} · error: ${server.error}` : server.where,
        ...(server.status === "disabled" ? { muted: true } : {}),
      })),
      onChoose: (name) => {
        const server = servers.find((candidate) => candidate.name === name);
        if (!server || server.actions.length === 0) return;
        app.openPicker({
          title: `${name} · ${server.status}`,
          items: server.actions.map((action) => ({
            label: action,
            value: action,
            description: MCP_ACTIONS[action],
          })),
          onChoose: (action) => void runCommand(`/mcp ${action} ${name}`),
          onBack: () => openMcpServers(servers, name),
        });
        paint();
      },
    });
    paint();
  }

  // /subagents opens this under its listing: role, then model, then reasoning. Routing
  // reads the saved choice on every call, so nothing else needs to be told. Choices are
  // the coding profile's own; other profiles keep their default routing.
  const pinProfile = profile?.name === "coding" ? profile.name : undefined;
  function openSubagentRoles(
    routes: SubagentRoute[],
    source: ConversationSource,
    custom: SubagentsCommandData["custom"] = [],
  ): void {
    if (!pinProfile) return;
    const specialists = routes as (SubagentRoute & { kind: PinnableSubagent })[];
    if (specialists.length === 0) return;
    const anySet = Object.keys(readSubagentPins(pinProfile)).length > 0;
    const title = surface
      ? "subagents · ask mu for them in plain language · enter changes the model"
      : "change a subagent's model · esc close";
    // Fullscreen: ←→ sets a role's reasoning in place; its model stays as it is.
    const chooseLevel = async (
      route: SubagentRoute & { kind: PinnableSubagent },
      level: string,
    ) => {
      const kept = readSubagentPins(pinProfile)[route.kind]?.model;
      try {
        await saveSubagentPin(pinProfile, route.kind, {
          ...(kept ? { model: kept } : {}),
          thinking: level,
        });
      } catch (error) {
        commitLines(
          [`  could not save: ${error instanceof Error ? error.message : String(error)}`, ""],
          source,
        );
        return;
      }
      route.thinkingLevel = level as ThinkingLevel;
      route.pinned = true;
      app.updatePicker(request, { title, items: items() });
      paint();
    };
    const items = (): SelectItem[] => [
      ...custom.map((c) => ({
        label: `@${c.id}`,
        value: `custom:${c.id}`,
        description: c.summary,
      })),
      ...specialists.map((route) => {
        const model = agent.availableModel(route.model);
        const options = model?.thinking ? supportedThinkingLevels(model) : [];
        return {
          label: route.kind,
          value: route.kind,
          ...(surface ? { detail: subagentRoleHelp(route.kind).join(" ") } : {}),
          description: [
            route.model,
            route.thinkingLevel,
            route.unavailable
              ? `${route.unavailable} unavailable`
              : route.pinned
                ? "set"
                : "default",
          ]
            .filter(Boolean)
            .join(" · "),
          ...(surface && options.length > 1 && route.thinkingLevel && !route.unavailable
            ? {
                levels: {
                  options,
                  chosen: route.thinkingLevel,
                  choose: (level: string) => void chooseLevel(route, level),
                },
              }
            : {}),
        };
      }),
      ...(anySet
        ? [{ label: "reset all", value: "", description: "every subagent back to its default" }]
        : []),
    ];
    const request: PickerRequest = {
      title,
      items: items(),
      onChoose: (value) => {
        if (value.startsWith("custom:")) {
          const id = value.slice(7);
          app.openPicker({
            title: id,
            items: [
              { label: "Use this role", value: "use" },
              { label: "Set model", value: "model" },
            ],
            onChoose: (choice) => {
              if (choice === "use") app.restorePrompt(`@${id} `);
              else void openSubagentModels(`custom:${id}`, routes, source);
            },
          });
          return;
        }
        if (value) void openSubagentModels(value as PinnableSubagent, routes, source);
        else void saveSubagentChoice(undefined, undefined, source);
      },
    };
    app.openPicker(request);
    paint();
  }

  async function openSubagentModels(
    kind: PinnableSubagent | `custom:${string}`,
    routes: SubagentRoute[],
    source: ConversationSource,
  ): Promise<void> {
    const auth = await readAuthFile({ authFile: muAuthFile() }).catch(
      () => ({ providers: {} }) as const,
    );
    const current = pinProfile ? readSubagentPins(pinProfile)[kind]?.model : undefined;
    const main = agent.modelInfo;
    app.openPicker({
      title: `model for ${kind}`,
      filterable: true,
      items: [
        {
          label: "main model",
          value: "",
          description: ["follows /model", main.id, current ? "" : "current"]
            .filter(Boolean)
            .join(" · "),
        },
        ...pinnableModels(extensions, auth).map((model) => {
          const ref = `${model.provider}/${model.id}`;
          const credential = (auth.providers as Record<string, { type: "apiKey" | "oauth" }>)[
            model.provider
          ];
          const description = modelPickerDescription(
            model,
            credential?.type ??
              (extensions.models.has(ref)
                ? "extension"
                : providerConfig(model.provider)?.auth === "none"
                  ? "local"
                  : "apiKey"),
          );
          return {
            label: ref,
            value: ref,
            description: current === ref ? `${description} · current` : description,
          };
        }),
      ],
      onChoose: (value) => {
        const model = value ? agent.availableModel(value) : main;
        if (kind.startsWith("custom:") && pinProfile) {
          void saveSubagentPin(pinProfile, kind, value ? { model: value } : undefined)
            .then(() => {
              commitLines([`  ${kind} model saved`]);
              paint();
            })
            .catch((error) => commitLines([String(error)]));
          return;
        }
        if (model)
          openSubagentLevels(kind as PinnableSubagent, value || undefined, model, routes, source);
      },
      onBack: () => openSubagentRoles(routes, source),
    });
    paint();
  }

  function openSubagentLevels(
    kind: PinnableSubagent,
    modelRef: string | undefined,
    model: ModelInfo,
    routes: SubagentRoute[],
    source: ConversationSource,
  ): void {
    if (!model.thinking) {
      void saveSubagentChoice(kind, modelRef ? { model: modelRef } : undefined, source);
      return;
    }
    const roleDefault = thinkingLevelForModel(model, subagentThinking(kind, model, agent.thinking));
    const pinned = pinProfile ? readSubagentPins(pinProfile)[kind]?.thinking : undefined;
    app.openPicker({
      title: `reasoning for ${kind} on ${model.id}`,
      items: [
        {
          label: "role default",
          value: "",
          description:
            kind === "recall"
              ? roleDefault
              : kind === "task" ||
                  (thinkingEffort(agent.thinking) ?? 0) > (thinkingEffort("xhigh") ?? 5)
                ? `${roleDefault} · same as yours`
                : `${roleDefault} · one above yours, high to xhigh`,
        },
        ...supportedThinkingLevels(model).map((level) => ({
          label: level,
          value: level,
          ...(pinned === level ? { description: "current" } : {}),
        })),
      ],
      onChoose: (value) => {
        const pin: SubagentPin = {
          ...(modelRef ? { model: modelRef } : {}),
          ...(value ? { thinking: value } : {}),
        };
        void saveSubagentChoice(kind, pin.model || pin.thinking ? pin : undefined, source);
      },
      onBack: () => void openSubagentModels(kind, routes, source),
    });
    paint();
  }

  async function saveSubagentChoice(
    kind: PinnableSubagent | undefined,
    pin: SubagentPin | undefined,
    source: ConversationSource,
  ): Promise<void> {
    if (!pinProfile) return;
    try {
      await saveSubagentPin(pinProfile, kind, pin);
    } catch (error) {
      commitLines(
        [`  could not save: ${error instanceof Error ? error.message : String(error)}`, ""],
        source,
      );
      return;
    }
    if (!kind) {
      commitLines(["  subagents reset to their defaults · saved", ""], source);
      return;
    }
    const model = (pin?.model && agent.availableModel(pin.model)) || agent.modelInfo;
    const thinking = model.thinking
      ? thinkingLevelForModel(
          model,
          (pin?.thinking as ThinkingLevel | undefined) ??
            subagentThinking(kind, model, agent.thinking),
        )
      : undefined;
    const route = [model.id, thinking].filter(Boolean).join(" · ");
    commitLines(
      [
        pin
          ? `  ${kind} set to ${route} · saved`
          : `  ${kind} back to its default · ${route} · saved`,
        "",
      ],
      source,
    );
  }

  function openLoginMethodPicker(): void {
    app.openPicker({
      title: "Select authentication method:",
      items: loginMethods.map(({ label, description }) => ({ label, description })),
      onChoose: (label) => {
        const method = loginMethods.find((candidate) => candidate.label === label);
        if (method?.id === "account") openAccountProviderPicker();
        else if (method?.id === "apiKey") openApiKeyProviderPicker();
      },
      onBack: () => app.openCommandMenu(),
    });
  }

  function openAccountProviderPicker(): void {
    app.openPicker({
      title: "Select account provider:",
      items: accountLoginProviders.map((provider) => ({
        label: provider.name,
        description: provider.description,
      })),
      onChoose: (label) => {
        const provider = accountLoginProviders.find((candidate) => candidate.name === label);
        if (provider) void signInWithAccount(provider);
      },
      onBack: openLoginMethodPicker,
    });
  }

  function openApiKeyProviderPicker(): void {
    const providers = apiKeyLoginProviders();
    app.openPicker({
      title: "Select API key provider:",
      items: providers.map(({ name }) => ({ label: name })),
      filterable: true,
      onChoose: (label) => {
        const provider = providers.find((candidate) => candidate.name === label);
        if (!provider) return;
        app.openPrompt({
          title: `Enter API key for ${provider.name}:`,
          secret: true,
          onSubmit: (apiKey) => void storeApiKey(provider.id, provider.name, apiKey),
          onCancel: openApiKeyProviderPicker,
        });
      },
      onBack: openLoginMethodPicker,
    });
  }

  async function selectProviderModel(provider: string): Promise<void> {
    const model = preferredProviderModel(provider, availableModels(extensions));
    if (!model) return;
    const ref = `${model.provider}/${model.id}`;
    agent.setModel(ref);
    applySavedThinking(agent);
    app.setModel(ref, agent.contextWindow);
    app.setThinking(agent.thinking, agent.thinkingLevels);
    try {
      await saveDefaultModel(ref);
    } catch (error) {
      commitLines([
        `  could not save ${ref} as the default model: ${
          error instanceof Error ? error.message : String(error)
        }`,
      ]);
    }
  }

  async function storeApiKey(provider: string, label: string, apiKey: string): Promise<void> {
    try {
      await saveApiKey(provider, apiKey, { authFile: muAuthFile() });
      await refreshCatalogAfterLogin();
      await selectProviderModel(provider);
      commitLines([`  Saved API key for ${label}.`, `  model set to ${agent.modelRef}`]);
    } catch (error) {
      commitLines([
        `  Could not save API key for ${label}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      ]);
    }
    paint();
  }

  async function logoutProvider(
    providerId: string,
    providers: ReturnType<typeof logoutProviders>,
  ): Promise<void> {
    const provider = providers.find((candidate) => candidate.id === providerId);
    if (!provider) return;
    try {
      const removed = await removeStoredCredential(provider.id, { authFile: muAuthFile() });
      if (!removed) {
        commitLines([`  No stored credentials found for ${provider.name}.`]);
      } else if (provider.credentialType === "oauth") {
        commitLines([`  Logged out of ${provider.name}.`]);
      } else {
        commitLines([
          `  Removed stored API key for ${provider.name}. Environment variables are unchanged.`,
        ]);
      }
    } catch (error) {
      commitLines([
        `  Could not log out of ${provider.name}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      ]);
    }
    paint();
  }

  function openBrowser(url: string): boolean {
    const command =
      process.platform === "darwin"
        ? ["open", url]
        : process.platform === "win32"
          ? ["cmd", "/c", "start", "", url]
          : ["xdg-open", url];
    try {
      Bun.spawn(command, { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).unref();
      return true;
    } catch {
      return false;
    }
  }

  let loginInProgress = false;

  function adoptRefreshedModels(): void {
    const targets = [
      ["main", agent],
      ["side", sideConversation?.agent],
    ] as const;
    for (const [source, target] of targets) {
      if (!target?.refreshModelInfo()) continue;
      app.setModel(target.modelRef, target.contextWindow, source);
      app.setThinking(target.thinking, target.thinkingLevels, source);
    }
  }

  async function refreshCatalogAfterLogin(): Promise<void> {
    if (!modelCatalog) return;
    commitLines(["  refreshing model catalog…"]);
    paint();
    // If startup discovery is still running, let it finish before issuing the
    // credential-aware refresh. Otherwise refresh() would only join the stale
    // unauthenticated request.
    if (modelCatalog.isRefreshing) await modelCatalog.refresh();
    const result = await modelCatalog.refresh();
    if (!result.ok) {
      commitLines([
        `  model discovery failed · using ${result.fallback} catalog`,
        `  ${result.error}`,
      ]);
      return;
    }
    for (const warning of result.warnings ?? []) {
      commitLines([`  model discovery warning · ${warning}`]);
    }
    if (result.cacheWarning) commitLines([`  ${result.cacheWarning}`]);
    adoptRefreshedModels();
  }

  async function signInWithAccount(provider: AccountLoginProvider): Promise<void> {
    if (loginInProgress) {
      commitLines(["  A login is already in progress."]);
      paint();
      return;
    }
    loginInProgress = true;
    const controller = new AbortController();
    loginController = controller;
    try {
      await provider.login({
        ...muAuthStore(),
        signal: controller.signal,
        onDeviceCode: (_url, code) => {
          commitLines([`  device code · ${code}`]);
          paint();
        },
        onAuthUrl: (url) => {
          commitLines(formatAuthUrl(url, openBrowser(url), provider.name, depth));
          paint();
        },
      });
      await refreshCatalogAfterLogin();
      await selectProviderModel(provider.id);
      commitLines([`  ${provider.successMessage}`, `  model set to ${agent.modelRef}`]);
    } catch (error) {
      commitLines([
        `  ${provider.name} login failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      ]);
    } finally {
      if (loginController === controller) loginController = undefined;
      loginInProgress = false;
      paint();
    }
  }

  async function startRun(
    target: Agent,
    source: ConversationSource,
    text: string | UserContent[],
    options?: AgentRunOptions,
  ): Promise<void> {
    try {
      await target.run(text, options);
      if (source === "main") sessionResumable = true;
    } catch (error) {
      app.discardPendingSubmissions(source);
      commitLines([`  ${error instanceof Error ? error.message : String(error)}`], source);
    }
    paint();
  }

  async function openFork(data: ForkedCommandData): Promise<void> {
    try {
      const tree = await agent.sessionStore.load(data.sessionId);
      if (!tree) throw new Error("the new session was not saved");
      if (activeRun || agent.isRunning) throw new Error("a run started before the fork opened");
      agent.resume(tree);
      runtime.views?.switchSession(agent.sessionId);
      await leases.keepOnly(agent.sessionId);
      sessionResumable = true;
      showSessionInFooter(agent, app);
      app.replaceTranscript(tree.messagesAt(), app.banner(), (width) => app.banner(width));
      commitLines([`  ${forkedNotice(data)}`, ""]);
      if (data.prompt !== undefined) app.restorePrompt(data.prompt);
    } catch (error) {
      commitLines([
        `  Could not open fork ${data.sessionId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      ]);
    }
    paint();
  }

  // Continues a session of this folder in place of the current one.
  async function resumeSession(sessionId: string): Promise<void> {
    try {
      if (activeRun || agent.isRunning) {
        commitLines(["  Cannot resume during a run."]);
        paint();
        return;
      }
      const conflict = ownerConflict(await sessionOwnerState(sessionId), {
        agentView: `  ${sessionId} is live in agent view · exit and run mu --resume ${sessionId}`,
      });
      if (conflict) {
        commitLines([conflict]);
        paint();
        return;
      }
      await leases.claim(sessionId);
      const tree = await agent.sessionStore.load(sessionId);
      if (!tree) {
        await leases.keepOnly(agent.sessionId);
        commitLines([`  no such session: ${sessionId}`]);
        paint();
        return;
      }
      if (activeRun || agent.isRunning) {
        await leases.keepOnly(agent.sessionId);
        commitLines(["  Cannot resume during a run."]);
        paint();
        return;
      }
      const stopped = agent.backgroundWork;
      try {
        agent.resume(tree);
        runtime.views?.switchSession(agent.sessionId);
      } finally {
        await leases.keepOnly(agent.sessionId);
      }
      sessionResumable = true;
      showSessionInFooter(agent, app);
      app.replaceTranscript(tree.messagesAt(), app.banner(), (width) => app.banner(width));
      commitLines([
        `  resumed ${sessionId}`,
        ...(stopped.length > 0 ? [`  ${stoppedBackgroundNotice(stopped)}`] : []),
        "",
      ]);
    } catch (error) {
      commitLines([
        `  Could not resume ${sessionId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      ]);
    }
    paint();
  }

  // The welcome screen's recent sessions, read after the first paint.
  function loadRecentSessions(): void {
    const store = agent.sessionStore;
    if (!surface || !(store instanceof FileSessionStore)) return;
    recentSessions(store, agent.sessionId)
      .then((sessions) => surface.setRecentSessions(sessions))
      .catch(() => {});
  }

  async function runCommand(text: string): Promise<void> {
    const source = app.activeConversation;
    const target = activeAgent();
    const parsed = commands.parse(text);
    const command = parsed ? commands.get(parsed.name) : undefined;
    if (source === "side" && command && !command.side) {
      commitLines([`  /${parsed?.name} is not available in a side conversation.`], source);
      return;
    }
    let result: CommandResult;
    try {
      result = await commands.execute(text, {
        inject: (message) => {
          if (message.role === "custom" && message.content[0]?.type === "text") {
            target.followUp(message.content[0].text);
          }
        },
        print: (output) => commitLines([`  ${output}`], source),
        getModel: () => target.modelRef,
        setModel: () => {},
        isRunning: () => Boolean((source === "side" ? sideRun : activeRun) || target.isRunning),
      });
    } catch (error) {
      commitLines(
        [
          `  /${parsed?.name ?? "command"} failed: ${error instanceof Error ? error.message : String(error)}`,
        ],
        source,
      );
      paint();
      return;
    }
    const data = result.data as
      | CheckpointActionData
      | DiffCommandData
      | UndoPointsCommandData
      | ForkPointsCommandData
      | { kind: "compaction"; status: string }
      | MarkdownCommandRun
      | SubagentsCommandData
      | SkillsCommandData
      | McpCommandData
      | undefined;
    if (data?.kind === "checkpoint") {
      if (data.action === "undo" && data.prompt !== undefined) {
        app.restorePrompt(data.prompt);
      } else if (data.action === "redo") {
        app.dropRestoredPrompt();
      }
      // Fullscreen draws the conversation as the session now has it: an undone
      // exchange leaves the view, a redone one comes back.
      if (surface && source === "main")
        app.replaceTranscript(agent.session.messagesAt(), app.banner(), (width) =>
          app.banner(width),
        );
      const render = (width: number) => renderCheckpointCommand(data, width, depth);
      commitLines(render(terminal.columns), source, render);
      refreshChanges();
    } else if (data?.kind === "undo-points") {
      app.openPicker({
        title: "undo through prompt",
        items: data.points.map((point) => ({
          label: point.prompt.replace(/\s+/g, " ").trim() || "(empty prompt)",
          description: `undo ${point.steps} prompt${point.steps === 1 ? "" : "s"}`,
          value: String(point.steps),
        })),
        onChoose: (steps) => void runCommand(`/undo ${steps}`),
        onBack: () => app.openCommandMenu(),
      });
    } else if (data?.kind === "diff" && surface) {
      // Fullscreen reviews the changes in a window, and sends messages about them.
      app.setChangedFiles(data.files);
      surface.openReview(
        {
          session: agent.sessionId,
          files: (scope) => (scope === "session" ? agent.sessionDiff() : agent.lastTurnDiff()),
          whole: (path, scope) => agent.changedFile(path, scope),
          lastPrompt: () => agent.forkPoints()[0]?.prompt,
          revert: async (path) => {
            const problem = await agent.revertFile(path);
            if (problem) return problem;
            commitLines([`  reverted ${path}`], "main");
            refreshChanges();
            return undefined;
          },
          send: (text) => app.sendMessage(text),
          busy: () => agent.isRunning,
        },
        data.files,
        data.lastTurnFiles,
      );
    } else if (data?.kind === "diff") {
      const render = (width: number) => renderDiffCommand(data, width, depth);
      commitLines(render(terminal.columns), source, render);
    } else if (isCostReport(data)) {
      const render = (width: number) => renderCostCommand(data, width, depth);
      if (surface) surface.openInfo({ title: "cost", render, keys: "↑↓ scroll · esc close" });
      else commitLines(render(terminal.columns), source, render);
    } else if (data?.kind === "fork-points") {
      app.openPicker({
        title: "fork from",
        items: forkPickerItems(data.points),
        onChoose: (target) => void runCommand(`/fork ${target}`),
        onBack: () => app.openCommandMenu(),
      });
    } else if (isForkedCommandData(data)) {
      await openFork(data);
    } else if (isMarkdownCommandRun(data)) {
      beginRun(data.prompt, {
        ...(data.model ? { model: data.model } : {}),
        ...(data.allowedTools ? { allowedTools: data.allowedTools } : {}),
        ...(data.context ? { context: data.context } : {}),
      });
    } else if (data?.kind === "compaction" && data.status !== "queued") {
      // Standalone compaction reports its durable boundary through AgentEvent;
      // avoid printing the same outcome twice in the interactive transcript.
    } else if (data?.kind === "subagents") {
      // Fullscreen's picker carries each role's help; inline prints it above the picker.
      if (!surface) commitLines(formatSubagentsOutput(data, depth), source);
      openSubagentRoles(data.routes, source, data.custom);
    } else if (data?.kind === "mcp" && surface && data.servers.length > 0) {
      openMcpServers(data.servers);
    } else if (data?.kind === "skills" && data.skills.length > 0) {
      openSkillStates(data.skills, source);
    } else if (
      result.message &&
      surface &&
      (parsed?.name === "instructions" ||
        parsed?.name === "extensions" ||
        parsed?.name === "customize")
    ) {
      const lines =
        parsed?.name !== "instructions"
          ? result.message.split("\n")
          : formatInstructionsOutput(result.message);
      surface.openInfo({
        title: parsed.name,
        render: (width) =>
          parsed.name === "instructions" ? lines : lines.flatMap((line) => wrapText(line, width)),
        keys: "↑↓ scroll · esc close",
      });
    } else if (result.message) {
      commitLines(
        parsed?.name === "instructions"
          ? formatInstructionsOutput(result.message)
          : result.message.split("\n").map((line) => `  ${line}`),
        source,
      );
    }
    paint();
  }

  terminal.onExit = () => {
    shutdown();
    if (sessionResumable) {
      terminal.write(`\r\n${formatResumeHint(agent.sessionId, depth)}\r\n`);
    }
  };
  // Fullscreen draws its screen anew; inline repaints on its next frame as it always has.
  terminal.onResume = () => surface?.repaintAll();
  terminal.start();
  // Before the first paint: the user band and text follow the terminal's background.
  const backgroundProbe =
    depth === "none"
      ? undefined
      : await detectTerminalBackground(
          process.env,
          nodeBackgroundProbeIo(),
          undefined,
          muBackgroundOverride(),
        );
  setTerminalBackground(backgroundProbe?.background);
  terminal.setTitle(formatTerminalTitle(process.cwd()));
  stopGitBranch = await observeGitBranch(process.cwd(), (branch) => {
    app.setFooterStatus(branch);
    paint();
  });
  showSessionInFooter(agent, app);
  app.setPermissionMode(activePermissionMode, "main");
  if (args.resumeSessionId) {
    app.replaceTranscript(agent.session.messagesAt(), app.banner(), (width) => app.banner(width));
  } else {
    commitLines(app.banner(), app.activeConversation, (width) => app.banner(width));
  }
  const checkpointNotice = agent.checkpointUnavailable ?? agent.checkpointNotice;
  const startupNotices = [
    ...runtime.warnings,
    ...(checkpointNotice ? [checkpointNotice] : []),
    ...(profile?.name === "coding"
      ? await unavailableSubagentPins({ profile: profile.name, extensions })
      : []),
  ];
  // Fullscreen keeps its welcome screen and shows them on it.
  if (surface) app.appendNotices(startupNotices);
  else if (startupNotices.length > 0)
    commitLines([...startupNotices.map((line) => `  ${line}`), ""]);
  void modelCatalog?.ensureFresh().then((refresh) => {
    if (exiting || !refresh.ok) return;
    adoptRefreshedModels();
    paint();
    if (!refresh.warnings?.length) return;
    const warnings = refresh.warnings.map((warning) => `model discovery warning · ${warning}`);
    if (surface) app.appendNotices(warnings);
    else commitLines(warnings.map((warning) => `  ${warning}`));
    paint();
  });
  const stopResize = terminal.onResize(() => {
    app.setSize(terminal.columns, terminal.rows);
    agent.resize(terminal.columns, terminal.rows);
    renderNow();
  });
  agent.resize(terminal.columns, terminal.rows);

  const spinnerTimer = setInterval(() => {
    // An unfocused fullscreen terminal is not watched: nothing is drawn for the spinner.
    if (surface && !surface.focused) return;
    if (app.isRunning || app.hasRunningWork) {
      app.tickSpinner();
      paint();
    }
  }, SPINNER_INTERVAL_MS);

  const decoder = new InputDecoder({ mouse: fullscreen });
  // The fullscreen surface takes the wheel, drags and focus changes; the rest is the app's.
  const handleInput = (event: InputEvent) => {
    if (reloadRequested || surface?.handleInput(event)) return;
    app.handleInput(event);
  };
  process.stdin.setEncoding("utf8");

  // A lone ESC (or ESC [, ESC O) is held to disambiguate it from an escape
  // sequence; without an idle flush it would never become a key press, so Esc
  // could not abort a running turn.
  let escapeTimer: ReturnType<typeof setTimeout> | undefined;
  const scheduleEscapeFlush = () => {
    if (escapeTimer) clearTimeout(escapeTimer);
    escapeTimer = setTimeout(() => {
      const events = decoder.flushPending();
      for (const event of events) handleInput(event);
      if (events.length > 0) paintInput();
    }, 30);
  };

  // An idle Ctrl+C arms a "press again to exit" hint; without a follow-up
  // repaint the hint would stay on screen past the window if the user never
  // touches the keyboard again.
  let ctrlCHintTimer: ReturnType<typeof setTimeout> | undefined;
  const scheduleCtrlCHintClear = () => {
    if (ctrlCHintTimer) clearTimeout(ctrlCHintTimer);
    ctrlCHintTimer = setTimeout(paint, CTRL_C_EXIT_WINDOW_MS + 10);
  };

  for (const event of decoder.push(backgroundProbe?.leftover ?? "")) handleInput(event);
  paint();
  if (!args.resumeSessionId) loadRecentSessions();

  try {
    for await (const chunk of process.stdin) {
      for (const event of decoder.push(String(chunk))) handleInput(event);
      if (reloadRequested) {
        try {
          await runtime.views?.flush();
          await agent.sessionStore.save(agent.sessionId, agent.session);
          sessionResumable = true;
          break;
        } catch (error) {
          reloadRequested = false;
          commitLines([`  Could not save session for reload: ${String(error)}`]);
        }
      }
      if (decoder.pending.length > 0) scheduleEscapeFlush();
      if (app.ctrlCPending) scheduleCtrlCHintClear();
      paintInput();
      if (exiting) break;
    }
  } finally {
    exiting = true;
    if (escapeTimer) clearTimeout(escapeTimer);
    if (ctrlCHintTimer) clearTimeout(ctrlCHintTimer);
    shutdown();
    // Let the aborted run unwind before the terminal is handed back, so it
    // cannot repaint over a restored screen.
    await Promise.all([
      activeRun?.catch(() => {}),
      sideRun?.catch(() => {}),
      activeShell?.catch(() => {}),
    ]);
    await closeSideConversation();
    await closingSide;
    await agent.shutdown();
    await leases.releaseAll();
    unsubscribe();
    clearInterval(spinnerTimer);
    stopResize();
    if (surface) {
      // Fullscreen leaves the conversation on the alternate screen: only the hint stays.
      surface.finish(
        sessionResumable && !reloadRequested ? `${formatResumeHint(agent.sessionId, depth)}\n` : "",
      );
    } else {
      const transcript = app.renderTranscript("main");
      const finalFrame: RenderFrame = {
        transcript,
        managed:
          sessionResumable && !reloadRequested
            ? terminalRows(["", formatResumeHint(agent.sessionId, depth), ""], terminal.columns)
            : [],
        dirtyFrom: transcript.length,
      };
      renderer.renderNow(finalFrame);
      renderer.stop();
    }
    terminal.restore();
  }
  if (reloadRequested && process.execve) {
    const argv = reloadArgs(args, {
      sessionId: agent.sessionId,
      model: agent.modelRef,
      thinking: agent.thinkingLevels.length > 1 ? agent.thinking : undefined,
      permissionMode: activePermissionMode?.id,
      tuiMode: fullscreen ? "fullscreen" : "inline",
    });
    try {
      process.execve(process.execPath, currentExecutableCommand(argv), process.env);
    } catch (error) {
      process.stderr.write(
        `mu: reload failed: ${String(error)}\n${formatResumeHint(agent.sessionId, depth)}\n`,
      );
      return 1;
    }
  }
  return 0;
}
