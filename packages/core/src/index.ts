import { recordCopy } from "./copies.ts";
import { VERSION } from "./version.ts";

recordCopy("@mu-agent/core", VERSION);

export type {
  CheckpointDiffFile,
  CheckpointEntry,
  CheckpointProvider,
} from "./checkpoint.ts";
export { CheckpointHistory } from "./checkpoint.ts";
export type { Command, CommandContext, CommandResult } from "./commands.ts";
export { CommandRegistry } from "./commands.ts";
export type {
  CompactionPlan,
  CompactionRequest,
  CompactionResult,
  CompactorOptions,
  ContextState,
} from "./compaction.ts";
export {
  AUTO_COMPACT_THRESHOLD,
  applyCompaction,
  CompactionError,
  compact,
  compactionSummaryMessage,
  contextState,
  DEFAULT_KEEP_RECENT_TOKENS,
  estimateTextTokens,
  estimateTokens,
  formatCarryover,
  planCompaction,
  SUMMARY_PROMPT,
  serializeCompactionMessages,
  shouldCompact,
} from "./compaction.ts";
export type {
  AgentEndReason,
  AgentEvent,
  AgentEventType,
  CompactionProgress,
  CompactionStage,
  CompactionTrigger,
  EventSink,
  StreamDelta,
} from "./events.ts";
export type {
  ContextProvider,
  Extension,
  ExtensionAPI,
  ExtensionEvent,
  ExtensionEventFor,
  ExtensionEventType,
  InputDirective,
  LifecycleEvent,
  LifecycleNotification,
  ToolCallDirective,
  ToolCallHookInfo,
  ToolRenderer,
  ToolResultDirective,
  ToolResultHookInfo,
} from "./extensions.ts";
export { ExtensionHost } from "./extensions.ts";
export type {
  AfterToolCallInfo,
  AgentContext,
  AgentRunResult,
  BeforeToolCallInfo,
  ContextPreparation,
  LoopConfig,
  NextTurnDirective,
  TurnInfo,
} from "./loop.ts";
export { AgentEventStream, runAgent, runLoop } from "./loop.ts";
export type { AgentMessage, CustomMessage } from "./messages.ts";
export * from "./messages.ts";
export {
  customMessage,
  isCustomMessage,
  renderCustomMessage,
  toAiMessages,
  userMessage,
} from "./messages.ts";
export type { MicrocompactionOptions, MicrocompactionResult } from "./microcompaction.ts";
export {
  IMAGE_TOMBSTONE,
  MICROCOMPACT_THRESHOLD,
  microcompact,
  SUPERSEDE_WITHIN_TURNS,
  TOMBSTONE,
} from "./microcompaction.ts";
export type {
  PermissionAction,
  PermissionField,
  PermissionPreview,
  PermissionReply,
  PermissionRequest,
  PermissionRule,
  PermissionSection,
  PermissionTarget,
  SavedPermissionRule,
  ToolPermissionDetails,
} from "./permission.ts";
export {
  evaluate,
  evaluateTargets,
  permissionOutcome,
  permissionPreviewLines,
} from "./permission.ts";
export type {
  ManagedProcessHandle,
  ProcessEvents,
  Spawner,
  SpawnRequest,
  TaskInfo,
  TaskStatus,
} from "./process.ts";
export { exitNotification, OutputBuffer, ProcessManager } from "./process.ts";
export type {
  PermissionMode,
  PermissionModeTone,
  Profile,
  ProfileFactory,
  ProfileRuntime,
  ProfileRuntimeHost,
  ProfileSideAccess,
  ProfileSubagents,
  TaskSubagentSession,
} from "./profile.ts";
export type { RecoveryAttempt } from "./recovery.ts";
export {
  isContextTooLongError,
  isContextTooLongResult,
  withContextRecovery,
} from "./recovery.ts";
export type { NewTreeEntry, SessionEntry, SessionStore, TreeEntry } from "./session.ts";
export {
  isTreeEntry,
  MemorySessionStore,
  migrateSession,
  newEntryId,
  parseEntry,
  parseSession,
  SESSION_MIGRATIONS,
  SESSION_VERSION,
  type SessionMigration,
  SessionTree,
  serializeEntry,
  serializeSession,
} from "./session.ts";
export type { AnyTool, Tool, ToolCallContext, ToolResult } from "./tools.ts";
export { canBackground, concurrencySafe, errorResult, textResult } from "./tools.ts";
export { VERSION } from "./version.ts";
export { toWireEvent, type WireAgentEvent, WireEventDecoder } from "./wire.ts";
