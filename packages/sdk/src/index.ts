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
} from "@mu/ai";
export {
  builtinProviderConfigs,
  defaultModelId,
  defaultModelRef,
  defaultThinkingLevel,
  discoverModels,
  findModel,
  listModels,
  MODEL_DEFAULT_THINKING,
  providerConfig,
  providerEnvVars,
  providerHasCredentials,
  refreshModels,
  registerModels,
  registerProvider,
  supportedThinkingLevels,
  thinkingEffort,
  thinkingLevelForModel,
} from "@mu/ai";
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
  StreamDelta,
  Tool,
  ToolCallContext,
  ToolRenderer,
  UserContent,
  WireAgentEvent,
} from "@mu/core";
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
} from "@mu/core";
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
export type { AuthPageOptions, LoginApp } from "./auth-page.ts";
export { authErrorPage, authSuccessPage, renderAuthPage } from "./auth-page.ts";
export type { Budget, BudgetBreach } from "./budget.ts";
export { checkBudget, totalTokens } from "./budget.ts";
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
export { usageDelta } from "./cost-report.ts";
export type { LoadOptions, LoadReport } from "./extension-loader.ts";
export { loadExtensions, resolveExtensionFiles } from "./extension-loader.ts";
export type { AtomicWriteOptions, FileLockOptions } from "./file-lock.ts";
export { updateFile, withFileLock, writeFileAtomic } from "./file-lock.ts";
export type { FileSessionStoreOptions } from "./file-store.ts";
export { FileSessionStore } from "./file-store.ts";
export type { ImageCheck, ImageInfo, LoadedImage } from "./images.ts";
export {
  formatBytes,
  hasImageExtension,
  imageMarker,
  jpegOrientation,
  loadImageFile,
  MAX_IMAGE_BASE64,
  MAX_IMAGE_SIDE,
  MAX_SOURCE_IMAGE_BYTES,
  prepareImage,
  sniffImage,
  userContentWithImages,
} from "./images.ts";
export type {
  MarkdownCommand,
  MarkdownCommandOptions,
  MarkdownCommandRun,
} from "./markdown-commands.ts";
export {
  loadMarkdownCommands,
  parseFrontmatter,
  parseMarkdownCommand,
  substituteArguments,
  toCommand,
} from "./markdown-commands.ts";
export type { McpExtensionOptions } from "./mcp.ts";
export { MCP_CONTEXT_TYPE, mcpExtension } from "./mcp.ts";
export type { CatalogTool, ServerCatalog } from "./mcp-catalog.ts";
export { describeText, openText, signature, validateArgs } from "./mcp-catalog.ts";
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
export { loadMcpApprovals, loadMcpConfig, updateUserServerEntry } from "./mcp-config.ts";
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
  applySkillState,
  defaultSkillState,
  describeSkillCatalog,
  discoverSkills,
  loadSkill,
  projectDirectories,
  SKILLS_CONTEXT_TYPE,
  skillListing,
  skillRoots,
  skillsExtension,
} from "./skills.ts";
export {
  STRUCTURED_OUTPUT_TOOL,
  StructuredOutputError,
  structuredOutputPrompt,
  structuredOutputTool,
} from "./structured-output.ts";
export type {
  BackgroundSubagentDetails,
  SubagentDetails,
  SubagentExtensionOptions,
  SubagentKind,
  SubagentProgressUpdate,
  SubagentRoute,
  SubagentRouteOverride,
  SubagentRoutesStyle,
  SubagentsCommandData,
} from "./subagents.ts";
export { formatSubagentRoutes, subagentsExtension, subagentThinking } from "./subagents.ts";
export type { ToolDefinition, ToolResult } from "./tool.ts";
export { tool } from "./tool.ts";
export type {
  MarkdownTranscript,
  TranscriptMarkdownOptions,
} from "./transcript-markdown.ts";
export { sessionToMarkdown } from "./transcript-markdown.ts";
export { VERSION } from "./version.ts";
