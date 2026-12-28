import {
  type AgentMessage,
  type AnyTool,
  customMessage,
  type Profile,
  type ProfileRuntime,
} from "@mu-agent/core";
import { hostOf } from "./actions/navigate.ts";
import { Handoffs, handoffTool } from "./agent/handoff.ts";
import { recordingCommits } from "./agent/ledger.ts";
import { notesTool } from "./agent/notes.ts";
import {
  BROWSER_PERMISSION_DEFAULTS,
  browserPermissionModes,
  forgetRemembered,
  hostAllowed,
  hostRules,
  loadRememberedPermissions,
  rememberAllow,
  rememberedPermissionsPath,
  restrictsHosts,
} from "./agent/permissions.ts";
import { BROWSER_SIDE_BOUNDARY, BROWSER_TASK_PROMPT, browserPrompt } from "./agent/prompts.ts";
import {
  BrowserState,
  type CommitLedger,
  formatNotes,
  type NotesStore,
  STATE_TYPE,
} from "./agent/state.ts";
import { defaultLauncher } from "./browser/connect.ts";
import { BrowserManager } from "./browser/manager.ts";
import { browserCommands } from "./commands.ts";
import {
  type BrowserProfileOptions,
  type ResolvedBrowserOptions,
  resolveBrowserOptions,
  saveBackground,
} from "./config.ts";
import { visionEnabled } from "./page/screenshot.ts";
import type { SecretRegistry } from "./page/secrets.ts";
import { delegateTool } from "./tools/delegate.ts";
import { fileTools } from "./tools/files.ts";
import { interactionTools } from "./tools/interact.ts";
import { navigateTool } from "./tools/navigate.ts";
import { findTool, readPageTool, screenshotTool, snapshotTool } from "./tools/observe.ts";
import { pageOutcomes } from "./tools/outcome.ts";
import { tabsTool } from "./tools/tabs.ts";

export interface BrowserProfile extends Profile {
  browser: BrowserManager;
  config: ResolvedBrowserOptions;
  notes: NotesStore;
  ledger: CommitLedger;
}

export async function browserEnvironment(
  config: ResolvedBrowserOptions,
): Promise<Record<string, string>> {
  const env: Record<string, string> = {
    platform: process.platform,
    date: new Date().toISOString().slice(0, 10),
    browserProfile: config.browserProfile,
    connection:
      config.connect === "cdp" ? `cdp endpoint ${config.cdpUrl}` : "managed persistent profile",
    headless: String(config.headless),
    maxLanes: config.maxLanes === undefined ? "unlimited" : String(config.maxLanes),
    vision: config.vision,
    workspace: config.workspace,
    userHome: config.home,
  };
  if (config.connect === "managed") {
    try {
      const found = await (config.launcher ?? defaultLauncher).discover({
        executable: config.executable,
        channel: config.channel,
      });
      env.browser = `${found.product} ${found.version}`;
      env.executable = found.path;
    } catch (error) {
      env.browser = `unavailable: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  return env;
}

export function environmentMessage(env: Record<string, string>): AgentMessage {
  const lines = Object.entries(env).map(([key, value]) => `${key}: ${value}`);
  return {
    ...customMessage("environment", `Browser session environment:\n${lines.join("\n")}`),
    retention: { key: "environment" },
  };
}

const PAGE_CONTENT = /<page_content untrusted="true">([\s\S]*?)<\/page_content>/g;

// Records which site each piece of page text the model sees came from, and the
// links it saw, so cross-site data flows can be recognised.
function observingDataFlow(tool: AnyTool, browser: BrowserManager): AnyTool {
  return {
    ...tool,
    execute: async (...args) => {
      const result = await tool.execute(...args);
      const tab = browser.currentTab();
      if (!tab) return result;
      for (const link of tab.links) browser.dataflow.link(link);
      tab.links.clear();
      const host = hostOf(tab.url);
      for (const block of result.content) {
        if (block.type !== "text") continue;
        for (const match of block.text.matchAll(PAGE_CONTENT))
          browser.dataflow.observe(host, match[1] ?? "");
      }
      return result;
    },
  };
}

function resumingHandoff(tool: AnyTool, handoffs: Handoffs): AnyTool {
  return {
    ...tool,
    execute: (...args) => {
      handoffs.cancel();
      return tool.execute(...args);
    },
  };
}

// Scrubs known secret values from everything a browser tool hands back.
function redacting(tool: AnyTool, secrets: SecretRegistry): AnyTool {
  const { permissionDetails } = tool;
  return {
    ...tool,
    execute: async (...args) => {
      const result = await tool.execute(...args);
      if (secrets.size === 0) return result;
      return {
        ...result,
        content: result.content.map((block) =>
          block.type === "text" ? { ...block, text: secrets.redact(block.text) } : block,
        ),
        ...(result.details !== undefined ? { details: secrets.redactDeep(result.details) } : {}),
        ...(result.retention
          ? {
              retention: { ...result.retention, summary: secrets.redact(result.retention.summary) },
            }
          : {}),
      };
    },
    ...(permissionDetails
      ? {
          permissionDetails: async (args: unknown) =>
            secrets.redactDeep(await permissionDetails(args)),
        }
      : {}),
  };
}

const SHOWS_PAGE = new Set(["screenshot", "evaluate", "click_xy"]);

function refsIn(args: unknown): string[] {
  if (Array.isArray(args)) return args.flatMap(refsIn);
  if (!args || typeof args !== "object") return [];
  return Object.entries(args).flatMap(([key, value]) =>
    typeof value === "string" ? (/ref$|^(from|to)$/i.test(key) ? [value] : []) : refsIn(value),
  );
}

// Fields the host filled privately are off limits to the agent: it cannot change them,
// and nothing it can do shows them unmasked.
function guardingPrivate(tool: AnyTool, browser: BrowserManager): AnyTool {
  const refuse = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });
  return {
    ...tool,
    execute: async (...args) => {
      const tab = browser.currentTab();
      if (tab?.privateFields.active) {
        if (SHOWS_PAGE.has(tool.name))
          return refuse(
            `${tool.name} is off: this form holds private answers that were filled for you. Use snapshot, read_page or find, and act by ref.`,
          );
        const ref = refsIn(args[1]).find((candidate) => tab.refs.meta(candidate)?.private);
        if (ref)
          return refuse(
            `${tab.refs.label(ref)} was filled privately and is done. Leave it as it is and continue with the other fields.`,
          );
      }
      return tool.execute(...args);
    },
  };
}

export async function browserProfile(options: BrowserProfileOptions = {}): Promise<BrowserProfile> {
  const diagnostics: string[] = [];
  const config = resolveBrowserOptions(options, (message) => diagnostics.push(message));
  const browser = new BrowserManager({
    connect: config.connect,
    profileName: config.browserProfile,
    userDataDir: config.userDataDir,
    cdpUrl: config.cdpUrl,
    executable: config.executable,
    channel: config.channel,
    headless: config.headless,
    background: config.background,
    maxLanes: config.maxLanes,
    args: config.args,
    viewport: config.viewport,
    keepOpen: config.keepOpen,
    launcher: config.launcher,
    downloadsDir: config.downloadsDir,
    ...(restrictsHosts(config) ? { hostAllowed: (url: string) => hostAllowed(url, config) } : {}),
  });
  const state = new BrowserState();
  const hosts = hostRules(config.allowedHosts, config.blockedHosts);
  // One agent's tools over one lane of the browser: the main agent's, or a sub-task's.
  const handoffs = new Handoffs();
  const toolsFor = (lane: BrowserManager, laneState: BrowserState) => {
    const deps = {
      browser: lane,
      config,
      vision: (acceptsImages: boolean) =>
        visionEnabled(config.vision, acceptsImages) && !lane.currentTab()?.privateFields.active,
      notes: () => formatNotes(laneState.notes.entries()),
    };
    const interaction = interactionTools(deps);
    const pageTools: AnyTool[] = [
      navigateTool(deps),
      interaction.click,
      interaction.type,
      interaction.fill,
      interaction.select,
      interaction.press,
      interaction.scroll,
      interaction.hover,
      interaction.drag,
      interaction.upload,
      interaction.dialog,
      tabsTool(deps),
      snapshotTool(deps),
      screenshotTool(deps),
      readPageTool(deps),
      findTool(deps),
      interaction.wait,
      interaction.evaluate,
      interaction.clickXy,
      interaction.downloads,
    ] as AnyTool[];
    const rawTools: AnyTool[] = [
      ...pageTools.map((candidate) => pageOutcomes(candidate, lane)),
      notesTool(laneState),
      ...fileTools({ root: config.workspace, folders: config.folders }),
      delegateTool({
        command: config.codingCommand,
        workspace: config.workspace,
        folders: config.folders,
        pageText: (text) => lane.dataflow.leak(text, "")?.from,
      }),
    ] as AnyTool[];
    const tools = rawTools.map((candidate) =>
      observingDataFlow(
        guardingPrivate(
          redacting(recordingCommits(candidate, lane, laneState), lane.secrets),
          lane,
        ),
        lane,
      ),
    );
    // Only the main agent hands the window to the user; a sub-task reports the
    // blocker instead. Any other tool call means the agent resumed on its own.
    return lane === browser
      ? [
          ...tools.map((candidate) => resumingHandoff(candidate, handoffs)),
          handoffTool(browser, handoffs),
        ]
      : tools;
  };
  const toolset = toolsFor(browser, state);
  const runtime: ProfileRuntime = {
    attach: (host) => handoffs.attach(host),
    waitingOnUser: () => handoffs.pending,
    stop: () => {
      handoffs.cancel();
      browser.stop();
    },
    shutdown: () => {
      handoffs.cancel();
      return browser.shutdown();
    },
  };
  let environmentPromise: Promise<Record<string, string>> | undefined;
  const environment = () => {
    environmentPromise ??= browserEnvironment(config);
    return environmentPromise;
  };

  return {
    name: "browser",
    toolset,
    contextLabel: (customType) => (customType === STATE_TYPE ? "page state" : undefined),
    promptFor: (modelRef, model) => browserPrompt(modelRef, model, config.maxLanes),
    refreshContext: (messages, context) => {
      // A new run means the user replied or the hand-off already woke the agent.
      handoffs.cancel();
      browser.dataflow.userSaid(
        messages
          .filter((message) => message.role === "user")
          .map((message) =>
            typeof message.content === "string"
              ? message.content
              : message.content.map((block) => (block.type === "text" ? block.text : "")).join(""),
          )
          .join("\n"),
      );
      // In-process state is authoritative; the transcript is read back only when a
      // different session (a resume) starts using this profile.
      if (state.sessionId !== context.sessionId) {
        state.rebuild(messages);
        state.sessionId = context.sessionId;
      }
      return state.snapshotIfChanged(messages);
    },
    permissionDefaults: [
      ...BROWSER_PERMISSION_DEFAULTS,
      ...loadRememberedPermissions(config.home, (message) => diagnostics.push(message)),
      ...hosts,
    ],
    permissionModes: browserPermissionModes(hosts),
    defaultPermissionMode: "default",
    rememberPermission: (permission, pattern) => {
      rememberAllow(config.home, permission, pattern);
    },
    savedPermissions: () =>
      loadRememberedPermissions(config.home).map((rule) => ({
        ...rule,
        source: rememberedPermissionsPath(config.home),
      })),
    forgetPermission: (rule) => forgetRemembered(config.home, rule.permission, rule.pattern),
    environment,
    contextMessages: async () => [environmentMessage(await environment())],
    sideBoundary: () => BROWSER_SIDE_BOUNDARY,
    // Each task subagent works in a lane of its own: its own tabs and notes,
    // with the session's ledger, secrets and data-flow record.
    subagents: {
      inspectionTools: [],
      taskSession: async (description, signal) => {
        const lane = await browser.openLane(description, signal);
        const laneState = new BrowserState(state.ledger);
        return {
          tools: toolsFor(lane, laneState),
          prompt: BROWSER_TASK_PROMPT,
          // The brief is written by the main agent, possibly from page text, so it
          // never counts as the user's own words for the data-flow check.
          refreshContext: async (messages) => [
            ...(messages.some(
              (message) => message.role === "custom" && message.customType === "environment",
            )
              ? []
              : [environmentMessage({ ...(await environment()), subTask: description })]),
            ...laneState.snapshotIfChanged(messages),
          ],
          close: () => lane.release(),
        };
      },
    },
    commands: browserCommands(browser, state.ledger, (background) =>
      saveBackground(config.home, background),
    ),
    // What compaction must not lose: where the browser is, the plan, collected data, and
    // every consequential action already performed.
    carryoverExtractor: () => {
      const active = browser.tabs().find((tab) => tab.active);
      return {
        browser: {
          ...(active ? { url: active.url, title: active.title } : {}),
          tabs: browser.tabs().map((tab) => ({
            tabId: tab.tabId,
            url: tab.url,
            title: tab.title,
            active: tab.active,
          })),
        },
        notes: state.notes.entries(),
        commitsAlreadyPerformed: state.ledger.records().map((record) => ({
          at: new Date(record.at).toISOString(),
          host: record.host,
          action: record.action,
          target: record.target,
        })),
      };
    },
    diagnostics,
    runtime,
    scope: () => `browser-${config.browserProfile}`,
    browser,
    config,
    notes: state.notes,
    ledger: state.ledger,
  };
}

export type { BrowserProfileOptions, ResolvedBrowserOptions };
export { BrowserManager };
export { closeManaged, managedState } from "./browser/connect.ts";
export { discoverBrowser } from "./browser/discover.ts";
export { launchForSignIn } from "./browser/launch.ts";
export {
  type LeaseHolder,
  liveHolder,
  ProfileInUseError,
  profileInUseMessage,
} from "./browser/lease.ts";
export {
  capture,
  type HostContext,
  type HostFill,
  hostFill,
  screenshot,
  uploadFile,
} from "./host.ts";
export type { FieldDetails, PageModel, PageNode } from "./page/model.ts";
export { pageMarkdown } from "./page/text.ts";
export default browserProfile;
