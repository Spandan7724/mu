import type { ModelInfo, PromptSection } from "@mu-agent/ai";
import type { CheckpointProvider } from "./checkpoint.ts";
import type { Command } from "./commands.ts";
import type { AgentEvent } from "./events.ts";
import type { ToolRenderer } from "./extensions.ts";
import type { AgentMessage, CustomMessage } from "./messages.ts";
import type { PermissionRule, SavedPermissionRule } from "./permission.ts";
import type { AnyTool } from "./tools.ts";

// Which way a mode moves the gate relative to the profile's defaults. A profile
// classifies its own modes; presentation layers decide what that looks like.
export type PermissionModeTone = "restrictive" | "permissive" | "unrestricted";

export interface PermissionMode {
  id: string;
  label: string;
  description: string;
  tone?: PermissionModeTone;
  // Applied after the profile/user/project layers, so a mode is a preset of
  // final overrides rather than a replacement for configured rules.
  rules: PermissionRule[];
}

export interface ProfileRuntimeHost {
  emit: (event: AgentEvent) => void;
  // A string wakes the run as user-authored text. Custom context reaches the
  // model without appearing in the transcript as something the user said.
  followUp: (message: string | CustomMessage) => void;
  // News for the model from outside the run: delivered before its next model
  // call while running, waking it when idle, held for the user's next message
  // after the user aborted. Hosts without it fall back to followUp.
  notify?: (message: CustomMessage) => void;
  // Adds context for the model's next turn without starting one.
  record?: (message: CustomMessage) => void;
}

// Session-owned resources supplied by a profile. The Agent binds their events
// and owns their lifecycle without knowing which domain produced them.
export interface ProfileRuntime {
  attach: (host: ProfileRuntimeHost) => void;
  resize?: (cols: number, rows: number) => void;
  // Stops one running task the user chose; false when there is no such task.
  stopTask?: (taskId: string) => boolean;
  // Something only the user can finish that will wake the agent when done.
  // One-shot surfaces wait on `done` rather than exit; it also settles if the
  // wait is cancelled.
  waitingOnUser?: () => { reason: string; done: Promise<void> } | undefined;
  stop?: () => void;
  shutdown?: () => void | Promise<void>;
}

// What a profile gives one task subagent: tools replacing the parent's tools of
// the same name (tools with new names are added), prompt appended to the task
// prompt, and a context refresh used instead of the parent's.
export interface TaskSubagentSession {
  tools: AnyTool[];
  prompt?: string;
  refreshContext?: Profile["refreshContext"];
  close: () => void | Promise<void>;
}

export interface ProfileSubagents {
  // Per-child resources for task subagents, for domains whose tools hold per-agent
  // state. May wait (until `signal` aborts) for capacity.
  taskSession?: (description: string, signal: AbortSignal) => Promise<TaskSubagentSession>;
  // Tools a read-only investigator may use. Their permission rules remain the
  // enforcement boundary; this list only limits the child's visible toolset.
  inspectionTools: string[];
  counselPrompt?: string;
  // Exact header environment fields identifying the history scope. Without
  // these, recall is limited to the invoking session.
  recallScope?: Record<string, string>;
}

export interface ProfileSideAccess {
  tools: string[];
  permissions: PermissionRule[];
}

// A profile bundles everything that makes the kernel behave as a particular
// kind of agent. The kernel knows nothing about what is inside — coding,
// computer-use and automation profiles are all just this shape.
export interface Profile {
  name: string;
  toolset: AnyTool[];
  // Per-model prompt variants: one prompt does not fit every model family.
  promptFor: (modelRef: string, model: ModelInfo) => PromptSection[];
  permissionDefaults: PermissionRule[];
  permissionModes?: PermissionMode[];
  defaultPermissionMode?: string;
  rememberPermission?: (permission: string, pattern: string) => void | Promise<void>;
  // Rules the profile keeps in its configuration, and their removal.
  savedPermissions?: () => SavedPermissionRule[] | Promise<SavedPermissionRule[]>;
  forgetPermission?: (rule: SavedPermissionRule) => void | Promise<void>;
  renderers?: Record<string, ToolRenderer>;
  commands?: Command[];
  // Opaque per-domain environment (coding fills in directory/repo facts;
  // computer-use would fill in display/OS). The kernel only forwards it.
  environment?: () => Promise<Record<string, string>> | Record<string, string>;
  // Domain context injected per session as typed messages, never as a
  // system-prompt edit (cache hygiene).
  contextMessages?: () => Promise<AgentMessage[]> | AgentMessage[];
  // Domain-specific constraints appended to the neutral side-conversation boundary.
  sideBoundary?: () => string;
  // A side conversation's fixed access: only these tools are visible, and these
  // rules are final (a side never asks, so anything they do not allow is denied).
  sideAccess?: ProfileSideAccess;
  // Names the /cost context group for this profile's own custom message types.
  contextLabel?: (customType: string) => string | undefined;
  // Optional domain contribution to the profile-independent subagent extension.
  subagents?: ProfileSubagents;
  // Re-evaluates domain context against the active transcript before a run.
  // The profile returns only new typed messages that should be appended.
  refreshContext?: (
    messages: AgentMessage[],
    context: { sessionId: string },
  ) => Promise<AgentMessage[]> | AgentMessage[];
  // Looks at a run between two model calls, once every tool call has its result. What it
  // returns joins the context before the next call. Subagents and side conversations go
  // without it.
  betweenTurns?: (messages: readonly AgentMessage[]) => AgentMessage[];
  // Actionable startup diagnostics from profile-owned resource discovery.
  diagnostics?: string[];
  // Compaction carryover: what this domain must not forget when summarizing.
  carryoverExtractor?: (messages: AgentMessage[]) => unknown;
  // Snapshot/restore for this domain (coding: a shadow repository).
  checkpointProvider?: CheckpointProvider;
  // Why checkpoints are off in this context; surfaces show it instead of undo.
  checkpointUnavailable?: string;
  // Why checkpoints here record only part of what the agent can change;
  // surfaces show it once at startup.
  checkpointNotice?: string;
  runtime?: ProfileRuntime;
  // Session scope key, used by file-backed stores to group sessions.
  scope?: () => Promise<string> | string;
}

export type ProfileFactory = (options?: Record<string, unknown>) => Profile | Promise<Profile>;
