import { recordCopy } from "./copies.ts";
import { VERSION } from "./version.ts";

recordCopy("@mu-agent/agent", VERSION);

export type {
  Credential,
  ImageContent,
  ModelDiscoveryOptions,
  ModelInfo,
  PromptSection,
  Provider,
  ProviderModelDiscoveryOptions,
  PublicCatalog,
  ThinkingLevel,
  Usage,
  WebSearchAction,
  WebSearchCitation,
  WebSearchContent,
} from "@mu-agent/ai";
export {
  builtinProviderConfigs,
  defaultModelId,
  defaultModelRef,
  defaultThinkingLevel,
  discoverModels,
  findModel,
  listModels,
  providerEnvVars,
  providerHasCredentials,
  refreshModels,
  registerModels,
  registerProvider,
  supportedThinkingLevels,
  thinkingLevelForModel,
} from "@mu-agent/ai";
// Re-exported so SDK users never need to reach into the kernel packages.
export type {
  AgentEvent,
  AgentMessage,
  AnyTool,
  Command,
  CommandContext,
  CommandResult,
  CustomMessage,
  Extension,
  ExtensionAPI,
  ExtensionEvent,
  ExtensionEventFor,
  ExtensionEventType,
  ExtensionState,
  ExtensionUI,
  Interruption,
  LifecycleEvent,
  LifecycleNotification,
  PermissionMode,
  PermissionModeTone,
  PermissionReply,
  PermissionRequest,
  PermissionRule,
  PermissionTarget,
  ProfileRuntime,
  ProfileRuntimeHost,
  ProfileSideAccess,
  SavedPermissionRule,
  SessionStore,
  StateScope,
  StreamDelta,
  Tool,
  ToolCallContext,
  ToolRenderer,
  UserContent,
  ViewNode,
  ViewSnapshot,
  WidgetDefinition,
  WidgetInstance,
  WidgetSlot,
  WireAgentEvent,
} from "@mu-agent/core";
export {
  CommandRegistry,
  customMessage,
  ExtensionHost,
  errorResult,
  INTERRUPTED_TYPE,
  MemorySessionStore,
  SessionTree,
  textResult,
  toWireEvent,
  userMessage,
  WireEventDecoder,
} from "@mu-agent/core";
export type {
  AgentOptions,
  AgentRunOptions,
  BackgroundWork,
  CheckpointActionData,
  CheckpointActionResult,
  ChildAgentOptions,
  ChildControl,
  ForkResult,
  HaltReason,
  ManualCompactionResult,
  PromptAgent,
  RunResult,
  SystemPromptBuilder,
  SystemPromptContext,
  UndoPoint,
} from "./agent.ts";
export { Agent } from "./agent.ts";
export type {
  AuthFile,
  AuthStoreOptions,
  OpenAiCallbackServer,
  OpenAiLoginOptions,
  OpenAiLoginResult,
  PlanLoginCallbackServer,
  PlanLoginOptions,
  PlanLoginResult,
  StoredApiKey,
  StoredCredential,
  StoredOpenAiOAuth,
  StoredPlanOAuth,
} from "./auth.ts";
export {
  createCredentialResolver,
  loginGitHubCopilot,
  loginKimiCoding,
  loginOpenAI,
  loginOpenRouter,
  loginXai,
  preferredAuthProvider,
  readAuthFile,
  removeStoredCredential,
  saveApiKey,
  storedAuthProviders,
} from "./auth.ts";
export type { LoginApp } from "./auth-page.ts";
export type { Budget } from "./budget.ts";
export type {
  DiffCommandData,
  ForkedCommandData,
  ForkPoint,
  ForkPointsCommandData,
  UndoPointsCommandData,
} from "./commands.ts";
export { coreCommands, registryWithCoreCommands } from "./commands.ts";
export type {
  ContextBreakdown,
  ContextPart,
  CostReport,
  ExternalUsageData,
  UsageLine,
  UsageSource,
} from "./cost-report.ts";
export type { LoadOptions, LoadReport } from "./extension-loader.ts";
export { loadExtensions, resolveExtensionFiles } from "./extension-loader.ts";
export type { FileSessionStoreOptions } from "./file-store.ts";
export { FileSessionStore } from "./file-store.ts";
export type { LoadedImage } from "./images.ts";
export { loadImageFile, userContentWithImages } from "./images.ts";
export type {
  MarkdownCommand,
  MarkdownCommandOptions,
  MarkdownCommandRun,
} from "./markdown-commands.ts";
export { loadMarkdownCommands, parseMarkdownCommand, toCommand } from "./markdown-commands.ts";
export type { McpAction, McpCommandData, McpExtensionOptions } from "./mcp.ts";
export { mcpExtension } from "./mcp.ts";
export type {
  LoadMcpConfigOptions,
  McpApprovals,
  McpConfigReport,
  McpExposure,
  McpScope,
  McpServerSpec,
  McpSource,
  McpTransport,
} from "./mcp-config.ts";
export { loadMcpApprovals, loadMcpConfig } from "./mcp-config.ts";
export type { Profile, ProfileImporter } from "./profile.ts";
export { loadProfile, optionsFromProfile } from "./profile.ts";
export type { HookEvent, HookRunner, HookSpec } from "./shell-hooks.ts";
export { shellHooksExtension } from "./shell-hooks.ts";
export type { SideConversation, SideConversationInput } from "./side.ts";
export { startSideConversation } from "./side.ts";
export type {
  Skill,
  SkillCatalog,
  SkillEntry,
  SkillRoot,
  SkillRootOptions,
  SkillScope,
  SkillSource,
  SkillState,
  SkillStates,
  SkillsCommandData,
  SkillsExtensionOptions,
} from "./skills.ts";
export {
  discoverSkills,
  loadSkill,
  projectDirectories,
  skillRoots,
  skillsExtension,
} from "./skills.ts";
export { StructuredOutputError } from "./structured-output.ts";
export type {
  BackgroundSubagentDetails,
  SubagentDetails,
  SubagentExtensionOptions,
  SubagentKind,
  SubagentProgressUpdate,
  SubagentRoute,
  SubagentRouteOverride,
  SubagentsCommandData,
} from "./subagents.ts";
export { subagentsExtension } from "./subagents.ts";
export type { ToolDefinition, ToolResult } from "./tool.ts";
export { tool } from "./tool.ts";
export type {
  MarkdownTranscript,
  TranscriptMarkdownOptions,
} from "./transcript-markdown.ts";
export { sessionToMarkdown } from "./transcript-markdown.ts";
export { VERSION } from "./version.ts";
