// Unstable: what mu's own packages need beyond the public API. Anything here may change or
// go away in any release; depend on the package's main entry instead.
export type { CompactionPlan, ContextState } from "./compaction.ts";
export {
  AUTO_COMPACT_THRESHOLD,
  applyCompaction,
  compactionSummaryMessage,
  contextState,
  DEFAULT_KEEP_RECENT_TOKENS,
  formatCarryover,
  planCompaction,
  SUMMARY_PROMPT,
  serializeCompactionMessages,
} from "./compaction.ts";
export {
  IMAGE_TOMBSTONE,
  MICROCOMPACT_THRESHOLD,
  SUPERSEDE_WITHIN_TURNS,
  TOMBSTONE,
} from "./microcompaction.ts";
export { permissionOutcome } from "./permission.ts";
export { migrateSession, SESSION_MIGRATIONS, type SessionMigration } from "./session.ts";
