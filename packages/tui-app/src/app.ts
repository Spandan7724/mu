// The mu integration layer: an AgentEvent consumer that retains transcript
// cells and keeps the live region (composer / approval / footer) up to date. It
// holds no agent logic — everything arrives as events.

import type { ImageContent } from "@mu-agent/agent";
import { imageMarker } from "@mu-agent/agent/internal";
import type {
  AgentEvent,
  AgentMessage,
  AssistantMessage,
  CheckpointDiffFile,
  PermissionModeTone,
  PermissionRequest,
  ToolResultMessage,
  UserContent,
} from "@mu-agent/core";
import { INTERRUPTED_TYPE, isInterruption } from "@mu-agent/core";
import type { InputEvent, Key, RenderFrame } from "@mu-agent/tui";
import {
  graphemes,
  sanitizeUntrusted,
  stringWidth,
  stripCitationMarkup,
  terminalRows,
  truncateToWidth,
  wrapText,
} from "@mu-agent/tui";
import {
  agentCell,
  type CompactionProgressState,
  compactionCell,
  compactionProgressRow,
  compactionTargetPercent,
  diffLinesFromHunks,
  errorCell,
  fixedTailCell,
  formatDuration,
  type RenderContext,
  runEndRow,
  thinkingCell,
  thinkingExpandable,
  toolOutputCell,
  turnRow,
  userCell,
} from "./cells.ts";
import {
  APPROVAL_OPTIONS,
  approvalOverlay,
  BLOCK_CURSOR_ON,
  composerBox,
  composerBoxBottom,
  composerContentWidth,
  Editor,
  type FooterData,
  footer,
  type QueuedInputKind,
  type SelectItem,
  SelectList,
  Spinner,
} from "./components.ts";
import {
  type ActivityTool,
  appendTaskOutput,
  backgroundSubagentDetails,
  backgroundTaskDetails,
  type ConversationState,
  conversationState,
  firstStringArg,
  hasAssistantDisplay,
  hasAssistantText,
  isAnswer,
  isSubagentTool,
  LIVE_TOOL_OUTPUT_LINES,
  LIVE_TOOL_TAIL_LINES,
  type LiveSubagent,
  type LiveTask,
  LiveToolOutput,
  type PendingInput,
  type PendingTool,
  SUBAGENT_TOOL_NAMES,
  type TranscriptItem,
  type TurnItem,
} from "./conversation.ts";
import { inlineImageRows } from "./images.ts";
import { providerErrorText } from "./provider-error.ts";
import {
  EXPANDED_OUTPUT_LINES,
  newestRows,
  RendererRegistry,
  type SubagentProgressState,
  type ToolRenderInfo,
  updateSubagentProgress,
  WEB_SEARCH_TOOL,
} from "./registry.ts";
import { describeWork, diffLineCounts } from "./step-work.ts";
import { settledStreamingText } from "./streaming-text.ts";
import {
  AGENT_LABEL,
  type ColorDepth,
  GLYPHS,
  INDENT,
  MARGIN,
  stripAnsi,
  styleText,
  styleUncolored,
  userBandOpen,
} from "./style.ts";
import {
  briefRows,
  panelBox,
  panelEntries,
  type RunningShell,
  type RunningSubagent,
  shellLogRows,
  shellWindowTitle,
  type TasksTab,
} from "./tasks.ts";

const COLLAPSE_COMMAND: MenuCommand = {
  label: "collapse",
  description: "Collapse all expanded tool activity and thinking",
  tag: { text: "alt+t", style: { dim: true } },
  side: true,
};

type MenuCommand = Pick<SelectItem, "label" | "description" | "tag" | "group"> & { side?: boolean };

export type AppMode =
  | "composing"
  | "activity"
  | "approval"
  | "select"
  | "mention"
  | "picker"
  | "prompt"
  // The running subagents and shells panel, in the composer's place.
  | "tasks";
export type ConversationSource = "main" | "side";
export type TranscriptSource = ConversationSource | "subagent";

// What the fullscreen view draws: the app's state in parts rather than rows, so it can
// lay out the conversation, composer, status line and floating windows itself.
export interface FullscreenFrame {
  mode: AppMode;
  source: ConversationSource;
  // No conversation yet: the welcome screen.
  welcome: boolean;
  // Startup notices the welcome screen shows; afterwards they are rows of the transcript.
  notices: readonly string[];
  // mu's version, shown on the welcome screen.
  version?: string;
  // The main pane measures individual items at the current width as they come into view.
  transcript: {
    render(index: number): readonly string[];
    // Text available by opening a call, group or thinking block.
    revealed(index: number): string;
    ids: readonly string[];
    // Indexes of the user's turns, for jumping between prompts.
    users: readonly number[];
  };
  live: string[];
  // Rows of the streaming thinking blocks within `live`, for clicks.
  liveThinking?: { index: number; start: number; end: number }[];
  composer: {
    // Editor rows without the margin; the caret is the software cursor in them.
    rows: string[];
    title?: string;
    // Colour of a subagent title: task follows the accent, recall violet, counsel gold.
    titleTone?: "accent" | "recall" | "counsel";
    titleMeta?: string;
    empty: boolean;
    focused: boolean;
  };
  // Run state, notices and key hints for the status line's left end.
  status: string;
  facts: {
    model: string;
    thinking: string;
    cwd: string;
    branch?: string | undefined;
    // Files this session has changed, once known.
    changes?: { files: number; added: number; removed: number } | undefined;
    // A fraction of the window (0–1), as usage events report it.
    contextPercent: number | undefined;
    contextWindow: number;
    costUsd: number;
    running: { subagents: number; shells: number };
    permissionMode?: { label: string; tone?: PermissionModeTone | undefined } | undefined;
    side: boolean;
  };
  menu?: {
    kind: "commands" | "mentions" | "picker";
    title?: string;
    query: string;
    items: readonly SelectItem[];
    selected: number;
    keys: string[];
    // Typing filters it, so its size stays put while the list changes.
    filterable: boolean;
  };
  prompt?: { title: string; rows: string[] };
  approval?: { rows: string[] };
  tasks?: { rows: string[] };
  // A subagent's screen: the parts above describe it instead of the main conversation.
  subagent?: { id: string; kind: SubagentProgressState["kind"] };
  // A shell's floating window: its rows, how far it is scrolled up from the end, and
  // its keys.
  window?: {
    kind: "shell";
    title: string;
    state?: string;
    rows: string[];
    scroll: number;
    editor?: string[];
    note?: string;
    keys: string;
  };
  // The side conversation (/btw) while it is the active one: its rows at window width.
  side?: { rows: string[] };
  held?: string;
}

// Sizes the fullscreen view gives the parts it floats.
export interface FullscreenSizes {
  composerWidth?: number;
  floatWidth: number;
  windowWidth: number;
  windowHeight: number;
}

export interface PickerRequest {
  title: string;
  items: SelectItem[];
  onChoose: (value: string) => void;
  onDelete?: (value: string) => void;
  onBack?: () => void;
  // Tab: another view of the same list (/resume: this folder or every folder).
  onTab?: () => void;
  tabLabel?: string;
  onCancel?: () => void;
  // Space and Enter call this and keep the picker open; Escape closes it through onCancel.
  onToggle?: (value: string) => void;
  filterable?: boolean;
  // The item highlighted when the picker opens; the first one otherwise.
  selected?: string;
}

export interface InputPromptRequest {
  title: string;
  secret?: boolean;
  onSubmit: (value: string) => void;
  onCancel?: () => void;
}

export interface AppCallbacks {
  // `content` is present when the text carries image markers: the text with
  // each attached image following its marker.
  // biome-ignore lint/suspicious/noConfusingVoidType: false rejects; no return accepts.
  onSubmit: (text: string, content?: UserContent[]) => boolean | void;
  onSteer?: (text: string, content?: UserContent[]) => boolean;
  onFollowUp?: (text: string, content?: UserContent[]) => boolean;
  // A composer paste; true when the surface took it (image paths it attaches).
  onPaste?: (text: string) => boolean;
  // Ctrl+V / Alt+V: the surface reads an image from the clipboard.
  onPasteImage?: () => void;
  onEditQueued?: (kind: QueuedInputKind, text: string) => boolean;
  // Delivers a queued follow-up into the running turn, like onSteer.
  onSendQueuedNow?: (text: string) => boolean;
  // Explicit user shell escape. The leading `!` stays in editor history, but
  // only the command text is passed to the surface.
  onShell?: (command: string) => void;
  // Supplies file paths for the `@` mention popup.
  onMentionQuery?: (query: string) => { label: string; description?: string }[];
  // `via` names the key that interrupted the run.
  onAbort: (via: "esc" | "ctrl+c") => void;
  // Stops a subagent or background task by its id (x twice in review or the panel).
  onStopBackground?: (id: string) => void;
  // A message for one running subagent, by the id the panel lists it under. False
  // when it was not delivered; absent where subagents cannot be reached.
  onMessageSubagent?: (id: string, text: string) => boolean;
  // Moves running foreground calls to the background (ctrl+z, or b in review).
  onBackgroundTools?: (toolCallIds: string[]) => void;
  onExit: () => void;
  // Present only for a conversation attached from agent view. Plain mu omits
  // it, so Left remains ordinary editor navigation there.
  onDetach?: () => void;
  // `remember`: true keeps the allow across sessions, "session" until exit.
  // A message tells the model why it was denied.
  onPermissionReply?: (
    requestId: string,
    outcome: "allow" | "deny",
    remember: boolean | "session",
    source: ConversationSource,
    message?: string,
  ) => void;
  onCommand?: (text: string) => void;
  onCloseSide?: () => void;
  // Shift+Tab. The surface owns the mode list (profile-defined), so this is
  // just a "cycle to the next one" signal, same shape as onAbort/onExit.
  onCyclePermissionMode?: () => void;
  onThinkingChange?: (level: string) => void;
}

export interface AppOptions {
  width: number;
  height?: number;
  depth: ColorDepth;
  model: string;
  version?: string;
  tagline?: string;
  cwd?: string;
  contextWindow?: number;
  thinkingLevels?: readonly string[];
  // Thinking blocks are shown unless this is false; it changes display only.
  showThinking?: boolean;
  // The fullscreen surface draws the app: no banner (the welcome screen and status line
  // carry it), and rows it lays out itself (tables, user turns) take their fullscreen form.
  fullscreen?: boolean;
  callbacks: AppCallbacks;
  // Folds a finished turn into one row above its answer (fullscreen only: the inline view
  // would have to rewrite scrollback). On unless false.
  foldTurns?: boolean;
  registry?: RendererRegistry;
}

function taskOutputLines(task: LiveTask): string[] {
  const lines = [...task.tail, ...(task.partial.length > 0 ? [task.partial] : [])];
  if (task.omittedLines === 0 && task.omittedChars === 0) return lines;
  const omitted = [
    task.omittedLines > 0
      ? `${task.omittedLines.toLocaleString()} earlier line${task.omittedLines === 1 ? "" : "s"}`
      : "",
    task.omittedChars > 0
      ? `${task.omittedChars.toLocaleString()} character${task.omittedChars === 1 ? "" : "s"}`
      : "",
  ].filter(Boolean);
  return [
    `… ${omitted.join(" and ")}`,
    "omitted from TUI log",
    "task_output uses a separate bounded model-facing buffer",
    ...lines,
  ];
}

function taskOutputText(task: LiveTask): string {
  return taskOutputLines(task).join("\n");
}

function expandedTaskOutputLines(task: LiveTask): string[] {
  const lines = taskOutputLines(task);
  if (lines.length <= EXPANDED_OUTPUT_LINES) return lines;
  const visible = EXPANDED_OUTPUT_LINES - 1;
  const head = Math.ceil(visible / 2);
  const tail = Math.floor(visible / 2);
  return [
    ...lines.slice(0, head),
    `… ${lines.length - head - tail} lines omitted from expanded view`,
    ...lines.slice(-tail),
  ];
}

// A subagent's or a background shell's own screen, opened from the panel.
interface ItemWindow {
  kind: "subagent" | "shell";
  id: string;
  // A subagent's conversation, replayed from its progress; absent for a shell.
  view?: ConversationView;
  synced: number;
  // Rows hidden below the bottom of the window.
  scroll: number;
  description: string;
  progress?: SubagentProgressState;
  ended: boolean;
  outcome?: "done" | "stopped" | "failed";
}

const IMAGE_MARKER = /\[image \d+ · \d+×\d+\]/g;
const REVIEW_WHEEL_ROWS = 3;
// An opened unfinished item in review leaves this many rows of the screen to
// the rows above it, so its header stays in view as it grows.
const REVIEW_LIVE_BODY_MARGIN = 6;
// How long a backgroundable call runs before its row offers ctrl+z.
export const BACKGROUND_HINT_MS = 5_000;
const PENDING_INPUT_ROWS = 3;
const STALL_HINT_MS = 45_000;

const MIN_STREAMING_PREVIEW_CHARS = 8_000;
const MAX_STREAMING_PREVIEW_CHARS = 16_000;
const STREAMING_VIEWPORTS = 2;
// Idle Ctrl+C arms a "press again to exit" window instead of exiting on the
// first press, so one stray keystroke can't kill the session.
export const CTRL_C_EXIT_WINDOW_MS = 2_000;

interface MarkdownFence {
  marker: string;
  language?: string;
}

// A completed response is always rendered in full. While it is still growing,
// cap the expensive Markdown/syntax-highlight pass to a few viewports. If the
// retained suffix is inside a fence, recreate that fence so live code keeps
// its language-aware highlighting.
function streamingMarkdownPreview(
  text: string,
  maxChars: number,
): { text: string; omittedChars: number } {
  if (text.length <= maxChars) return { text, omittedChars: 0 };

  let start = text.length - maxChars;
  const nextLine = text.indexOf("\n", start);
  if (nextLine !== -1) start = nextLine + 1;

  const prefix = text.slice(0, start);
  const tail = text.slice(start);
  const fence = openFenceAtEnd(prefix);
  const context = fence ? `${fence.marker}${fence.language ? fence.language : ""}\n${tail}` : tail;
  return {
    text: `… ${start.toLocaleString()} earlier characters retained while streaming\n\n${context}`,
    omittedChars: start,
  };
}

function openFenceAtEnd(text: string): MarkdownFence | undefined {
  let open: MarkdownFence | undefined;
  for (const line of text.split("\n")) {
    if (!open) {
      const match = /^\s*(`{3,}|~{3,})\s*([^ ]*)?.*$/.exec(line);
      if (match?.[1]) {
        open = {
          marker: match[1],
          ...(match[2]?.trim() ? { language: match[2].trim() } : {}),
        };
      }
      continue;
    }
    const close = new RegExp(`^\\s*${open.marker[0]}{${open.marker.length},}\\s*$`);
    if (close.test(line)) open = undefined;
  }
  return open;
}

type ActivityNode =
  | { id: string; item: TranscriptItem; tool?: ActivityTool; thinking?: number }
  | { id: string; pending: PendingTool }
  | { id: string; liveThinking: number };

// Thinking of the message still streaming, by content index; on commit the id
// becomes the committed block's.
const LIVE_THINKING_ID = "live-thinking:";

interface ActivitySearchMatch {
  row: number;
  start: number;
  length: number;
}

interface ActivitySearch {
  editor: Editor;
  editing: boolean;
  showing: boolean;
  query: string;
  rows: string[];
  matches: ActivitySearchMatch[];
  matchIndex: number;
  transcriptVersion: number;
  width: number;
}

interface PaneLayout {
  width: number;
  transcript: FullscreenFrame["transcript"];
  tail(): Spacing | undefined;
}

// One spacing rule for history, the live region and the seam between them, so a
// block that commits keeps the blank rows it had while live and nothing moves.
type SpacingKind = "user" | "speech" | "thinking" | "tool" | "status";

interface Spacing {
  first: SpacingKind;
  last: SpacingKind;
  rows: number;
  // A user `!` command stands alone rather than running on into tool rows.
  standalone?: boolean;
  subagent?: boolean;
}

function gapBetween(previous: Spacing, next: Spacing): number {
  if (previous.last === "thinking") {
    return next.first === "speech" || next.first === "tool" || next.first === "thinking" ? 0 : 1;
  }
  if (previous.last === "tool" && next.first === "tool") {
    if (previous.standalone || next.standalone || previous.subagent !== next.subagent) {
      return 1;
    }
    return previous.rows > 1 ? 1 : 0;
  }
  // What the agent does next steps in right under what it says.
  if (previous.last === "speech" && next.first === "tool" && !next.standalone) return 0;
  return 1;
}

const indented = (rows: readonly string[], steps: number) =>
  rows.map((row) => (row ? INDENT.repeat(steps) + row : row));

// What the agent did, which steps in under its words. A user's `!` command does not.
function stepsIn(item: TranscriptItem, registry: RendererRegistry): boolean {
  if (item.kind === "lines") return item.tool === true;
  if (item.kind === "tool") return !registry.expandedByDefault(item.info);
  return item.kind === "activity";
}

// An open thinking block ends like a multi-row tool block: one blank after it.
function assistantSpacing(
  message: AssistantMessage,
  rows: number,
  showThinking = true,
  open?: ReadonlySet<number>,
): Spacing {
  const kinds = message.content.flatMap((block, index): SpacingKind[] =>
    block.type === "thinking" && block.thinking.trim()
      ? showThinking
        ? [open?.has(index) ? "status" : "thinking"]
        : []
      : block.type === "text" && block.text.trim()
        ? ["speech"]
        : [],
  );
  const first = kinds[0] === "status" ? "thinking" : (kinds[0] ?? "speech");
  return { first, last: kinds.at(-1) ?? "speech", rows };
}

function webSearchDetail(event: Extract<AgentEvent, { type: "web_search_end" }>): string {
  const action = event.search.action;
  if (action?.type === "search") return action.query ?? action.queries?.join(", ") ?? "web";
  if (action?.type === "openPage") return action.url ?? "page";
  if (action?.type === "findInPage") {
    return [action.pattern ? `“${action.pattern}”` : undefined, action.url]
      .filter(Boolean)
      .join(" in ");
  }
  return "web";
}

// The inline view's per-conversation state: the model plus the editor and the
// caches its row layout keeps.
interface ConversationView extends ConversationState {
  editor: Editor;
  // Eased on spinner ticks so repaints for other reasons do not speed it up.
  compactionPercent: number;
  transcriptCache:
    | {
        version: number;
        width: number;
        rows: string[];
        // Per item: the row its blank and lines start at, and the spacing tail
        // after it, so an append rebuilds only from the first changed item.
        entries: { start: number; tail: Spacing | undefined }[];
        newest: Map<string, number>;
      }
    | undefined;
  // The first item changed since the cache was built, when every change was
  // local to the end; otherwise the cache is dropped instead.
  transcriptDirtyFrom: number | undefined;
  // Laid-out rows per item for views that mark a selection or reveal every
  // disclosure, which the plain cache cannot serve. Moving the selection lays
  // out only the items that lose or gain it.
  selectableCache:
    | {
        version: number;
        width: number;
        revealAll: boolean;
        selectedId: string | undefined;
        newest: Map<string, number>;
        // Spacing of the last laid-out block, so live rows space from it in review.
        tail?: Spacing | undefined;
        blocks: (
          | { rows: string[]; spacing: Spacing | undefined; selected: boolean; owned?: boolean }
          | undefined
        )[];
      }
    | undefined;
  selectableDirtyFrom: number | undefined;
  // How many rows an opened unfinished item may show in review.
  reviewBodyRows: number;
  streamingCache:
    | {
        text: string;
        width: number;
        height: number;
        rows: string[];
      }
    | undefined;
  activitySelection: string | undefined;
  activitySearch: ActivitySearch | undefined;
}

function conversationView(
  footerData: FooterData,
  thinkingLevels: readonly string[],
): ConversationView {
  return {
    ...conversationState(footerData, thinkingLevels),
    editor: new Editor(),
    compactionPercent: 0,
    transcriptCache: undefined,
    transcriptDirtyFrom: undefined,
    selectableCache: undefined,
    selectableDirtyFrom: undefined,
    reviewBodyRows: 0,
    streamingCache: undefined,
    activitySelection: undefined,
    activitySearch: undefined,
  };
}

export class ComposerImages {
  // Attached images by marker, kept for the session so recalled history still resolves.
  private images = new Map<string, ImageContent>();
  private imageCount = 0;

  // Inserts the image's marker at the cursor; the image goes with the message
  // only while its marker is still in the text.
  attach(editor: Editor, image: ImageContent, size: { width: number; height: number }): void {
    this.imageCount++;
    const marker = imageMarker(this.imageCount, size);
    this.images.set(marker, image);
    const before = editor.textBeforeCursor;
    editor.insert(`${before.length > 0 && !before.endsWith(" ") ? " " : ""}${marker} `);
  }

  contentWithImages(text: string): UserContent[] | undefined {
    const content: UserContent[] = [];
    let from = 0;
    for (const match of text.matchAll(IMAGE_MARKER)) {
      const image = this.images.get(match[0]);
      if (!image) continue;
      const end = match.index + match[0].length;
      content.push({ type: "text", text: text.slice(from, end) }, image);
      from = end;
    }
    if (content.length === 0) return undefined;
    const rest = text.slice(from);
    // Providers refuse a whitespace-only text block; the joined text stays the same.
    const last = content.at(-2);
    if (rest.trim().length === 0 && last?.type === "text") last.text += rest;
    else if (rest) content.push({ type: "text", text: rest });
    return content;
  }

  backspace(editor: Editor) {
    const before = editor.textBeforeCursor;
    const marker = [...this.images.keys()].find((known) => before.endsWith(known));
    if (marker && !editor.selection) editor.spliceBeforeCursor(editor.offset - marker.length, "");
    else editor.backspace();
  }
}

export class App {
  readonly registry: RendererRegistry;
  private spinner = new Spinner();
  private commandEditor: Editor | undefined;
  private restoredPrompt: string | undefined;
  private commandList = new SelectList([]);
  private mode: AppMode = "composing";
  // Review's first visible row. The wheel moves it alone; a key press brings the
  // selection back into view, and a view resting on the bottom follows new rows.
  private reviewTop = 0;
  private reviewAtBottom = true;
  private reviewReveal = false;
  // A parallel-safe tool batch can raise several asks at once, so they queue
  // rather than overwriting each other. One is shown; resolving removes only
  // the matching id and advances to the next.
  private approvals: { request: PermissionRequest; source: ConversationSource }[] = [];
  private approvalIndex = 0;
  // Reason for denying the front approval, typed with deny selected.
  private denyReason: string | undefined;
  private main: ConversationView;
  private side: ConversationView | undefined;
  private activeSource: ConversationSource = "main";
  private eventView: ConversationView | undefined;
  private eventSource: ConversationSource = "main";
  private mainStatus:
    | "working"
    | "needs approval"
    | "interrupted"
    | "failed"
    | "finished"
    | undefined;
  private backgroundTasks = new Map<string, LiveTask>();
  // Every background command this transcript started, by task id, so checks on a task
  // can name it after it exits and when a session is replayed.
  private taskCommands = new Map<string, string>();
  private exitRowsShown = new Set<string>();
  private webSearches = 0;
  private backgroundSubagents = new Map<string, LiveSubagent>();
  private readonly workerHistory = new Map<string, RunningSubagent>();
  // A first `x` on a running subagent or task arms its stop; the second sends it.
  private stopArmedFor: string | undefined;
  private tasksTab: TasksTab = "subagents";
  private tasksSelected = 0;
  private itemWindow: ItemWindow | undefined;
  // A shell window's task, kept once its process exits and leaves the task map.
  private windowTask: LiveTask | undefined;
  private ctrlCArmedAt = 0;
  private commands: MenuCommand[] = [COLLAPSE_COMMAND];
  private showThinkingBlocks: boolean;
  private assistantIds = new WeakMap<TranscriptItem, string>();
  private nextAssistantId = 0;
  private picker: PickerRequest | undefined;
  private pickerQuery = "";
  private pickerDeleteValue: string | undefined;
  private prompt: InputPromptRequest | undefined;
  private promptEditor = new Editor();
  private mentionStart = -1;

  constructor(private options: AppOptions) {
    this.registry = options.registry ?? new RendererRegistry();
    this.showThinkingBlocks = options.showThinking ?? true;
    const thinkingLevels = [
      ...new Set(options.thinkingLevels ?? ["off", "low", "medium", "high"]),
    ] as string[];
    this.main = conversationView(
      {
        cwd: options.cwd ?? ".",
        model: options.model,
        contextPercent: 0,
        contextWindow: options.contextWindow ?? 0,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
      },
      thinkingLevels,
    );
  }

  private get view(): ConversationView {
    return (
      this.eventView ??
      this.itemWindow?.view ??
      (this.activeSource === "side" && this.side ? this.side : this.main)
    );
  }

  private readonly attachments = new ComposerImages();
  attachImage(image: ImageContent, size: { width: number; height: number }): void {
    this.attachments.attach(this.editor, image, size);
  }

  get editor(): Editor {
    if (this.itemWindow?.view) return this.itemWindow.view.editor;
    return this.activeSource === "side" && this.side ? this.side.editor : this.main.editor;
  }

  private get running(): boolean {
    return this.view.running;
  }
  private set running(value: boolean) {
    this.view.running = value;
  }
  private get runStartedAt(): number {
    return this.view.runStartedAt;
  }
  private set runStartedAt(value: number) {
    this.view.runStartedAt = value;
  }
  private get compacting(): boolean {
    return this.view.compacting;
  }
  private set compacting(value: boolean) {
    this.view.compacting = value;
  }
  private get compactionStage(): ConversationView["compactionStage"] {
    return this.view.compactionStage;
  }
  private set compactionStage(value: ConversationView["compactionStage"]) {
    this.view.compactionStage = value;
  }
  private get pendingTools(): Map<string, PendingTool> {
    return this.view.pendingTools;
  }
  private get pendingInputs(): PendingInput[] {
    return this.view.pendingInputs;
  }
  private set pendingInputs(value: PendingInput[]) {
    this.view.pendingInputs = value;
  }
  private get transcript(): TranscriptItem[] {
    return this.view.transcript;
  }
  private set transcript(value: TranscriptItem[]) {
    this.view.transcript = value;
  }
  private get transcriptVersion(): number {
    return this.view.transcriptVersion;
  }
  private set transcriptVersion(value: number) {
    this.view.transcriptVersion = value;
  }
  private get transcriptCache(): ConversationView["transcriptCache"] {
    return this.view.transcriptCache;
  }
  private set transcriptCache(value: ConversationView["transcriptCache"]) {
    this.view.transcriptCache = value;
    if (value === undefined) this.view.selectableCache = undefined;
  }
  private get activitySelection(): string | undefined {
    return this.view.activitySelection;
  }
  private set activitySelection(value: string | undefined) {
    this.view.activitySelection = value;
  }
  private get activitySearch(): ActivitySearch | undefined {
    return this.view.activitySearch;
  }
  private set activitySearch(value: ActivitySearch | undefined) {
    this.view.activitySearch = value;
  }
  private get streaming(): string | undefined {
    return this.view.streaming;
  }
  private set streaming(value: string | undefined) {
    this.view.streaming = value;
  }
  private get streamingCache(): ConversationView["streamingCache"] {
    return this.view.streamingCache;
  }
  private set streamingCache(value: ConversationView["streamingCache"]) {
    this.view.streamingCache = value;
  }
  private get lastError(): string | undefined {
    return this.view.lastError;
  }
  private set lastError(value: string | undefined) {
    this.view.lastError = value;
  }
  private get footerData(): FooterData {
    return this.view.footerData;
  }
  private set footerData(value: FooterData) {
    this.view.footerData = value;
  }
  private get thinkingLevel(): string {
    return this.view.thinkingLevel;
  }
  private set thinkingLevel(value: string) {
    this.view.thinkingLevel = value;
  }
  private get thinkingLevels(): string[] {
    return this.view.thinkingLevels;
  }
  private set thinkingLevels(value: string[]) {
    this.view.thinkingLevels = value;
  }

  private get ctx(): RenderContext {
    return {
      width: this.options.width,
      depth: this.options.depth,
      spinner: this.spinner.glyph,
      spinnerFrame: this.spinner.frameIndex,
    };
  }

  setWidth(width: number): void {
    this.options.width = width;
  }

  setSize(width: number, height: number): void {
    if (width !== this.options.width) this.reviewReveal = true;
    this.options.width = width;
    this.options.height = height;
  }

  setCommands(
    commands: {
      label: string;
      description?: string;
      kind?: "skill";
      side?: boolean;
      group?: string;
      tag?: NonNullable<SelectItem["tag"]>;
    }[],
  ): void {
    const listed = commands.filter((command) => command.label !== COLLAPSE_COMMAND.label);
    // Grouped commands (the fullscreen palette) keep collapse with the other view commands.
    const lastView = listed.findLastIndex((command) => command.group === "view");
    if (lastView >= 0) {
      this.commands = [
        ...listed.slice(0, lastView + 1),
        { ...COLLAPSE_COMMAND, group: "view" },
        ...listed.slice(lastView + 1),
      ];
      return;
    }
    this.commands = [
      ...listed.filter((command) => command.kind !== "skill"),
      COLLAPSE_COMMAND,
      ...listed.filter((command) => command.kind === "skill"),
    ];
  }

  private get menuCommands(): MenuCommand[] {
    return this.activeSource === "side"
      ? this.commands.filter((command) => command.side)
      : this.commands;
  }

  // The model behind a conversation, for views other than the inline one. Read only:
  // `transcriptVersion` changes whenever the transcript does.
  conversation(
    source: TranscriptSource = this.activeSource,
  ): Readonly<ConversationState> | undefined {
    return this.viewForSource(source);
  }

  get activeConversation(): ConversationSource {
    return this.activeSource;
  }

  get hasSideConversation(): boolean {
    return this.side !== undefined;
  }

  openSideConversation(
    model: string,
    contextWindow: number,
    thinkingLevels: readonly string[],
  ): void {
    const footerData: FooterData = {
      cwd: this.main.footerData.cwd,
      model,
      contextPercent: 0,
      contextTokens: 0,
      contextWindow,
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      ...(this.main.footerData.status ? { status: this.main.footerData.status } : {}),
    };
    this.side = conversationView(footerData, thinkingLevels);
    this.activeSource = "side";
    this.syncSideFooter();
    this.replaceTranscript([]);
  }

  toggleSideConversation(): void {
    if (!this.side) return;
    this.activeSource = this.activeSource === "side" ? "main" : "side";
    this.mode = this.approvals.length > 0 ? "approval" : "composing";
  }

  closeSideConversation(): void {
    if (!this.side) return;
    this.side = undefined;
    this.activeSource = "main";
    this.approvals = this.approvals.filter((item) => item.source !== "side");
    this.mode = this.approvals.length > 0 ? "approval" : "composing";
  }

  private syncSideFooter(): void {
    if (!this.side) return;
    this.side.footerData = {
      ...this.side.footerData,
      side: [...(this.mainStatus ? [`main ${this.mainStatus}`] : []), "ctrl+b main", "esc close"],
    };
  }

  setModel(
    model: string,
    contextWindow?: number,
    source: ConversationSource = this.activeSource,
  ): void {
    const previous = this.eventView;
    this.eventView = source === "side" ? this.side : this.main;
    if (!this.eventView) {
      this.eventView = previous;
      return;
    }
    this.footerData = {
      ...this.footerData,
      model,
      contextPercent: 0,
      contextTokens: 0,
      ...(contextWindow !== undefined ? { contextWindow } : {}),
    };
    this.eventView = previous;
  }

  setFooterStatus(status: string | undefined): void {
    const update = (view: ConversationView) => {
      const { status: _previous, ...footerData } = view.footerData;
      view.footerData = { ...footerData, ...(status ? { status } : {}) };
    };
    update(this.main);
    if (this.side) update(this.side);
  }

  // Shown in place of the thinking shortcut so the footer names what mu may do.
  setPermissionMode(
    mode: { label: string; tone?: PermissionModeTone | undefined } | undefined,
    source: ConversationSource = this.activeSource,
  ): void {
    const view = source === "side" ? this.side : this.main;
    if (view) view.permissionMode = mode;
  }

  setThinking(
    level: string,
    levels?: readonly string[],
    source: ConversationSource = this.activeSource,
  ): void {
    const previous = this.eventView;
    this.eventView = source === "side" ? this.side : this.main;
    if (!this.eventView) {
      this.eventView = previous;
      return;
    }
    if (levels && levels.length > 0) this.thinkingLevels = [...new Set(levels)];
    this.thinkingLevel = this.thinkingLevels.includes(level)
      ? level
      : (this.thinkingLevels[0] ?? "off");
    this.eventView = previous;
  }

  get thinking(): string {
    return this.thinkingLevel;
  }

  get areToolOutputsExpanded(): boolean {
    return (
      [...this.pendingTools.values()].some((pending) => pending.expanded) ||
      this.transcript.some(
        (item) =>
          (item.kind === "tool" && item.expanded) ||
          (item.kind === "activity" && (item.expanded || item.tools.some((tool) => tool.expanded))),
      )
    );
  }

  get isShellMode(): boolean {
    return this.options.callbacks.onShell !== undefined && this.inputEditor.text.startsWith("!");
  }

  // Opens a selection list (used by /model and /resume).
  openPicker(request: PickerRequest): void {
    this.picker = request;
    this.pickerQuery = "";
    this.pickerDeleteValue = undefined;
    this.commandList.setItems(request.items, request.selected);
    this.mode = "picker";
  }

  updatePicker(request: PickerRequest, update: Pick<PickerRequest, "title" | "items">): boolean {
    if (this.mode !== "picker" || this.picker !== request) return false;
    const selected = this.commandList.selected;
    request.title = update.title;
    request.items = update.items;
    this.pickerDeleteValue = undefined;
    this.refreshPicker(selected ? (selected.value ?? selected.label) : undefined);
    return true;
  }

  private get inputEditor(): Editor {
    return this.mode === "select" && this.commandEditor ? this.commandEditor : this.editor;
  }

  // A prompt taken back out of the conversation goes ahead of any draft, and replaces
  // the one restored before it.
  restorePrompt(prompt: string): void {
    this.dropRestoredPrompt();
    this.editor.setText(
      [prompt, this.editor.text].filter((part) => part.trim().length > 0).join("\n\n"),
    );
    this.restoredPrompt = prompt;
  }

  // The restored prompt is in the conversation again. Text the user wrote or edited stays.
  dropRestoredPrompt(): void {
    const prompt = this.restoredPrompt;
    this.restoredPrompt = undefined;
    if (prompt === undefined) return;
    const text = this.editor.text;
    if (text === prompt) this.editor.setText("");
    else if (text.startsWith(`${prompt}\n\n`)) this.editor.setText(text.slice(prompt.length + 2));
  }

  openCommandMenu(): void {
    this.commandEditor = this.editor.isEmpty ? undefined : new Editor();
    (this.commandEditor ?? this.editor).setText("/");
    this.commandList.setItems(this.menuCommands);
    this.mode = "select";
  }

  openPrompt(request: InputPromptRequest): void {
    this.prompt = request;
    this.promptEditor.setText("");
    this.mode = "prompt";
  }

  get isRunning(): boolean {
    return this.running;
  }

  get currentMode(): AppMode {
    return this.mode;
  }

  // True while a first idle Ctrl+C is armed, waiting for a confirming second
  // press within CTRL_C_EXIT_WINDOW_MS.
  get ctrlCPending(): boolean {
    return this.ctrlCArmedAt !== 0 && Date.now() - this.ctrlCArmedAt < CTRL_C_EXIT_WINDOW_MS;
  }

  // Events that produce transcript output return their rendered lines for
  // callers that inspect events directly; all durable output is also retained
  // as semantic transcript cells for whole-screen rendering.
  handleEvent(event: AgentEvent, source: ConversationSource = "main"): string[] {
    const target = source === "side" ? this.side : this.main;
    if (!target) return [];
    this.eventView = target;
    this.eventSource = source;
    try {
      return this.handleConversationEvent(event);
    } finally {
      this.eventView = undefined;
      this.eventSource = this.activeSource;
    }
  }

  private handleConversationEvent(event: AgentEvent): string[] {
    switch (event.type) {
      case "agent_start":
        this.running = true;
        this.view.lastTool = undefined;
        this.view.awaitingUser = undefined;
        this.view.runAfter = this.transcript.at(-1);
        this.runStartedAt = Date.now();
        if (this.eventSource === "main") {
          this.mainStatus = "working";
          this.syncSideFooter();
        }
        return [];

      case "turn_start":
        this.view.modelQuietSince = Date.now();
        return this.commitSettledTools(true);

      case "agent_end": {
        this.commitSettledTools(true);
        this.view.modelQuietSince = undefined;
        this.clearPendingSubmissions();
        this.running = false;
        this.compacting = false;
        this.compactionStage = undefined;
        const lastTool = this.view.lastTool;
        this.view.awaitingUser =
          event.reason === "done" && lastTool ? this.registry.awaitsUser(lastTool) : undefined;
        if (this.eventSource === "main") {
          this.mainStatus =
            event.reason === "error"
              ? "failed"
              : event.reason === "aborted"
                ? "interrupted"
                : "finished";
          this.syncSideFooter();
        }
        const ended = {
          durationMs: Date.now() - this.runStartedAt,
          interrupted: event.reason === "aborted",
          ...(event.interruption ? { interruption: event.interruption } : {}),
        };
        if (event.reason !== "error") {
          const rows = this.drawn((ctx) => [runEndRow(ended, ctx), ""]);
          this.appendTranscript(rows.lines, this.activeSource, rows.render);
          // A run that hands over to the user keeps the row that says what to do.
          const folds = event.reason === "done" && this.view.awaitingUser === undefined;
          if (folds && this.eventSource === "main" && this.foldsTurns) {
            this.view.finishedRuns.push({
              after: this.view.runAfter,
              end: this.transcript.at(-1),
              durationMs: ended.durationMs,
            });
          }
          return rows.lines;
        }
        // Show *why* it failed. "run ended with an error" tells the user
        // nothing and hides actionable messages like a missing API key.
        const detail = this.lastError ?? "the provider returned an error";
        this.lastError = undefined;
        const rows = this.drawn((ctx) => [...errorCell(detail, ctx), runEndRow(ended, ctx), ""]);
        this.appendTranscript(rows.lines, this.activeSource, rows.render);
        return rows.lines;
      }

      case "message_start":
        if (event.message.role === "assistant") {
          if (this.view.modelQuietSince !== undefined) this.view.modelQuietSince = Date.now();
          this.streaming = "";
          this.view.streamingThinking = [];
          this.view.openLiveThinking.clear();
          this.view.closedLiveThinking.clear();
          this.streamingCache = undefined;
        }
        return [];

      case "message_update":
        if (this.view.modelQuietSince !== undefined) this.view.modelQuietSince = Date.now();
        if (event.delta.kind === "text_delta") {
          this.streaming = (this.streaming ?? "") + event.delta.text;
          this.streamingCache = undefined;
        } else if (event.delta.kind === "thinking_delta") {
          this.view.streamingThinking = event.message.content.flatMap((block, index) =>
            block.type === "thinking" && block.thinking.trim()
              ? [{ index, text: block.thinking }]
              : [],
          );
        } else if (
          event.delta.kind === "toolcall_start" ||
          event.delta.kind === "toolcall_delta" ||
          event.delta.kind === "toolcall_end"
        ) {
          const block = event.message.content[event.delta.contentIndex];
          if (block?.type === "toolCall" && block.id) {
            const existing = this.pendingTools.get(block.id);
            this.pendingTools.set(block.id, {
              id: block.id,
              toolName: block.name,
              args: block.arguments,
              argsStreaming: event.delta.kind !== "toolcall_end",
              running: existing?.running ?? false,
              expanded: existing?.expanded ?? false,
              output: existing?.output ?? new LiveToolOutput(),
              ...(existing?.progress !== undefined ? { progress: existing.progress } : {}),
              ...(existing?.startedAt !== undefined ? { startedAt: existing.startedAt } : {}),
            });
          }
        }
        return [];

      case "tool_execution_update": {
        const pending = this.pendingTools.get(event.toolCallId);
        if (pending) {
          for (const block of event.partial) {
            if (block.type === "text") pending.output.append(block.text);
          }
          const progress = updateSubagentProgress(pending.progress, event.details);
          if (progress) pending.progress = progress;
        }
        return [];
      }

      case "message_end": {
        const message = event.message;
        if (message.role === "user") {
          const text = message.content
            .filter((block) => block.type === "text")
            .map((block) => block.text)
            .join("");
          if (!text) return [];
          const pendingIndex = this.pendingInputs.findIndex(
            (pending) => pending.kind === "steer" && pending.text === text,
          );
          const deliveredIndex =
            pendingIndex === -1
              ? this.pendingInputs.findIndex(
                  (pending) => pending.kind === "follow-up" && pending.text === text,
                )
              : pendingIndex;
          if (deliveredIndex !== -1) this.pendingInputs.splice(deliveredIndex, 1);
          const steered = pendingIndex !== -1;
          const submitted = this.transcript.find(
            (item): item is Extract<TranscriptItem, { kind: "user" }> =>
              item.kind === "user" && item.pending === true,
          );
          const images = imagesOf(message.content);
          if (submitted) {
            submitted.text = text;
            submitted.pending = false;
            if (images) submitted.images = images;
            this.transcriptChangedFrom(this.transcript.indexOf(submitted));
          } else {
            this.pushTranscript({
              kind: "user",
              text,
              ...(steered ? { steered } : {}),
              ...(images ? { images } : {}),
            });
          }
          return [...userCell(text, this.ctx, steered ? { note: "steered" } : {}), ""];
        }
        if (message.role === "assistant") {
          this.view.modelQuietSince = undefined;
          this.streaming = undefined;
          this.view.streamingThinking = [];
          this.streamingCache = undefined;
          if (message.stopReason === "error" && message.errorMessage) {
            this.lastError = sanitizeUntrusted(providerErrorText(message.errorMessage));
          }
          // Calls in a reply that ended aborted or failed never run, so nothing would settle their rows.
          if (message.stopReason === "aborted" || message.stopReason === "error") {
            for (const block of message.content) {
              if (block.type !== "toolCall") continue;
              const pending = this.pendingTools.get(block.id);
              if (pending && !pending.running && !pending.settled)
                this.pendingTools.delete(block.id);
            }
          }
          if (hasAssistantDisplay(message)) {
            const item: Extract<TranscriptItem, { kind: "assistant" }> = {
              kind: "assistant",
              message,
            };
            this.adoptLiveThinking(item);
            this.pushTranscript(item);
          }
          this.view.openLiveThinking.clear();
          this.view.closedLiveThinking.clear();
          return [];
        }
        return [];
      }

      case "tool_execution_start":
        {
          const existing = this.pendingTools.get(event.toolCallId);
          this.pendingTools.set(event.toolCallId, {
            id: event.toolCallId,
            toolName: event.toolName,
            args: event.args,
            running: true,
            expanded: existing?.expanded ?? false,
            output: existing?.output ?? new LiveToolOutput(),
            ...(existing?.progress !== undefined ? { progress: existing.progress } : {}),
            startedAt: existing?.startedAt ?? Date.now(),
            ...(event.backgroundable ? { backgroundable: true } : {}),
          });
        }
        return [];

      case "tool_execution_end": {
        const pending = this.pendingTools.get(event.toolCallId);
        const started = backgroundTaskDetails(event.result.details);
        if (pending && started) {
          pending.result = event.result;
          pending.taskId = started.taskId;
          pending.running = true;
          this.pushBackgroundRow(pending);
          return this.completeBackgroundTask(started.taskId) ?? [];
        }
        const delegated = backgroundSubagentDetails(event.result.details);
        if (pending && delegated) {
          pending.result = event.result;
          pending.subagentId = delegated.subagentId;
          pending.running = true;
          const live = this.backgroundSubagents.get(delegated.subagentId);
          // A call moved mid-run already shows its activity; background progress continues it.
          if (live?.progress) pending.progress = live.progress;
          else if (live && pending.progress)
            live.progress = pending.progress as SubagentProgressState;
          if (live && pending.startedAt !== undefined) live.startedAt = pending.startedAt;
          // An open window follows the subagent under its new id.
          if (this.itemWindow?.id === event.toolCallId) this.itemWindow.id = delegated.subagentId;
          this.pushBackgroundRow(pending);
          return this.completeBackgroundSubagent(delegated.subagentId) ?? [];
        }
        if (this.itemWindow?.kind === "subagent" && this.itemWindow.id === event.toolCallId) {
          const reason = (event.result.details as { reason?: unknown } | undefined)?.reason;
          this.endItemWindow(
            pending?.progress as SubagentProgressState | undefined,
            !event.result.isError ? "done" : reason === "aborted" ? "stopped" : "failed",
          );
        }
        // Parallel calls end in the order they settle. One that settles ahead of
        // an earlier call shows its result in place and joins the transcript after
        // it, so the transcript reads in call order however the calls raced.
        if (pending && this.hasRunningCallBefore(event.toolCallId)) {
          pending.settled = event.result;
          pending.running = false;
          return [];
        }
        // A copy: commitTool's lines are also the committed row's cached rendering.
        return [
          ...this.commitTool(event.toolCallId, pending, event.result),
          ...this.commitSettledTools(),
        ];
      }

      case "web_search_start":
        return [];

      case "web_search_end": {
        const info: ToolRenderInfo = {
          toolName: WEB_SEARCH_TOOL,
          args: { query: webSearchDetail(event) },
        };
        const lines = this.registry.render(info, this.ctx);
        this.pushTool(`web-search:${++this.webSearches}`, info, lines);
        return lines;
      }

      case "permission_asked":
        this.approvals.push({ request: event.request, source: this.eventSource });
        if (this.eventSource === "main") {
          this.mainStatus = "needs approval";
          this.syncSideFooter();
        }
        // A later ask waits its turn without disturbing the answer in progress.
        if (this.approvals.length === 1) {
          this.approvalIndex = 0;
          this.denyReason = undefined;
        }
        this.mode = "approval";
        return [];

      case "permission_resolved": {
        const before = this.approvals.length;
        this.approvals = this.approvals.filter(
          (item) => item.request.id !== event.requestId || item.source !== this.eventSource,
        );
        // A resolution for an id we never showed must not close another ask.
        if (this.approvals.length === before) return [];
        this.approvalIndex = 0;
        this.denyReason = undefined;
        if (this.approvals.length === 0) this.mode = "composing";
        if (this.eventSource === "main" && this.mainStatus === "needs approval") {
          this.mainStatus = this.approvals.some((item) => item.source === "main")
            ? "needs approval"
            : this.main.running
              ? "working"
              : undefined;
          this.syncSideFooter();
        }
        return [];
      }

      case "compaction_start":
        this.compacting = event.layer !== 1;
        this.compactionStage = this.compacting ? "summarizing" : undefined;
        this.view.compactionProgress = undefined;
        this.view.compactionWaitingSince = Date.now();
        this.view.compactionPercent = 0;
        return [];

      case "compaction_update": {
        const view = this.view;
        if (!this.compacting) {
          view.compactionProgress = undefined;
          view.compactionPercent = 0;
        }
        if (
          (event.stage === "summarizing" && this.compactionStage !== "summarizing") ||
          (event.progress && event.progress.request !== view.compactionProgress?.request)
        ) {
          view.compactionWaitingSince = Date.now();
        }
        this.compacting = true;
        this.compactionStage = event.stage;
        if (event.progress) view.compactionProgress = event.progress;
        return [];
      }

      case "compaction_end": {
        this.compacting = false;
        this.compactionStage = undefined;
        // Layer 1 is per-turn housekeeping without a model call (expired tool output,
        // superseded results); the footer's context gauge already shows its effect.
        if (event.layer === 1 && event.status !== "failed" && event.status !== "cancelled") {
          return [];
        }
        const rows = this.drawn((ctx) =>
          event.status === "failed" || event.status === "cancelled"
            ? [
                ...errorCell(
                  event.errorMessage ?? "Compaction failed; original context preserved.",
                  ctx,
                ),
                "",
              ]
            : [
                ...compactionCell(event.tokensFreed, ctx, {
                  ...(event.status ? { status: event.status } : {}),
                  ...(event.contextTokensBefore !== undefined
                    ? { contextTokensBefore: event.contextTokensBefore }
                    : {}),
                  ...(event.contextTokensAfter !== undefined
                    ? { contextTokensAfter: event.contextTokensAfter }
                    : {}),
                  ...(event.toolResultsCleared !== undefined
                    ? { toolResultsCleared: event.toolResultsCleared }
                    : {}),
                  ...(event.keptTokens !== undefined ? { keptTokens: event.keptTokens } : {}),
                }),
                "",
              ],
        );
        this.appendTranscript(rows.lines, this.activeSource, rows.render);
        return rows.lines;
      }

      case "usage_updated":
        this.footerData = {
          ...this.footerData,
          contextPercent: event.contextPercent,
          contextTokens: event.contextTokens,
          inputTokens: event.sessionTotals.inputTokens,
          outputTokens: event.sessionTotals.outputTokens,
          costUsd: event.sessionTotals.costUsd ?? 0,
        };
        return [];

      case "task_started": {
        this.taskCommands.set(event.taskId, event.command);
        const task: LiveTask = {
          taskId: event.taskId,
          command: event.command,
          startedAt: event.startedAt ?? Date.now(),
          tail: [],
          partial: "",
          retainedChars: 0,
          omittedLines: 0,
          omittedChars: 0,
        };
        this.backgroundTasks.set(event.taskId, task);
        this.adoptRestoredBackgroundOwner(event.taskId, event.command);
        return [];
      }

      case "notices_held":
        this.view.heldNotices = event.count;
        return [];

      case "provider_retry": {
        const what = event.scope === "request" ? "retrying request" : "retrying";
        const text = `${what} · ${sanitizeUntrusted(providerErrorText(event.errorMessage))} · next attempt in ${formatDuration(event.delayMs)} (${event.attempt} of ${event.maxAttempts})`;
        const rows = this.drawn((ctx) =>
          wrapText(text, Math.max(20, ctx.width - MARGIN.length)).map(
            (line) => MARGIN + styleText(line, { dim: true }, ctx.depth),
          ),
        );
        this.appendTranscript(rows.lines, this.activeSource, rows.render);
        return rows.lines;
      }

      case "thinking_adjusted": {
        const reason = event.inferredModel ? " (not in mu's model catalog)" : "";
        const rows = this.drawn((ctx) => [
          MARGIN +
            styleText(
              `thinking · ${event.model} does not offer ${event.requested}${reason}; using ${event.level}`,
              { dim: true },
              ctx.depth,
            ),
        ]);
        this.appendTranscript(rows.lines, this.activeSource, rows.render);
        return rows.lines;
      }

      case "task_output": {
        const task = this.backgroundTasks.get(event.taskId);
        if (!task) return [];
        appendTaskOutput(task, event.chunk);
        return [];
      }

      case "task_exited": {
        const task = this.backgroundTasks.get(event.taskId);
        if (!task) return [];
        task.exit = event;
        return this.completeBackgroundTask(event.taskId) ?? [];
      }

      case "subagent_started": {
        const previous = this.workerHistory.get(event.subagentId);
        this.workerHistory.delete(event.subagentId);
        this.backgroundSubagents.set(event.subagentId, {
          startedAt: Date.now(),
          ...(previous?.progress ? { progress: previous.progress } : {}),
          ...(previous ? { resumed: previous } : {}),
          description: event.description,
        });
        if (this.itemWindow?.id === event.subagentId) {
          this.itemWindow.ended = false;
          delete this.itemWindow.outcome;
        }
        this.adoptRestoredSubagentOwner(event.subagentId);
        return [];
      }

      case "subagent_progress": {
        const live = this.backgroundSubagents.get(event.subagentId);
        if (!live) return [];
        const progress = updateSubagentProgress(live.progress, event.details);
        if (!progress) return [];
        live.progress = progress;
        const owner = this.subagentOwner(event.subagentId);
        if (owner) owner.progress = progress;
        return [];
      }

      case "subagent_ended": {
        const live = this.backgroundSubagents.get(event.subagentId);
        if (!live) return [];
        if (
          event.status === "done" &&
          live.progress &&
          live.progress.kind !== "recall" &&
          this.options.callbacks.onMessageSubagent
        ) {
          const item = this.runningSubagents().find(
            (candidate) => candidate.id === event.subagentId,
          );
          if (item) this.workerHistory.set(item.id, item);
        }
        live.ended = event;
        if (this.itemWindow?.kind === "subagent" && this.itemWindow.id === event.subagentId) {
          this.endItemWindow(live.progress, event.status === "error" ? "failed" : event.status);
        }
        return this.completeBackgroundSubagent(event.subagentId) ?? [];
      }

      default:
        return [];
    }
  }

  // Shown once at startup: an empty screen with a bare prompt gives the user
  // nothing to orient against.
  banner(width = this.options.width): string[] {
    if (this.options.fullscreen) return [];
    const { depth } = this.ctx;
    const shell = this.options.callbacks.onShell ? ` ${GLYPHS.separator} ! for shell` : "";
    const version = this.options.version
      ? ` ${styleText(`v${this.options.version}`, { dim: true }, depth)}`
      : "";
    const affordances = styleText(
      `${this.footerData.model} ${GLYPHS.separator} / for commands ${GLYPHS.separator} @ for files${shell} ${GLYPHS.separator} ctrl+o review ${GLYPHS.separator} ctrl+c to exit`,
      { dim: true },
      depth,
    );
    return [
      "",
      `${MARGIN}${styleText(AGENT_LABEL, { accent: true, bold: true }, depth)}${version}  ${styleText(
        this.options.tagline ?? "a general-purpose, extensible agent",
        { dim: true },
        depth,
      )}`,
      ...wrapText(affordances, width - MARGIN.length).map((line) => MARGIN + line),
      "",
    ];
  }

  // Subagent rows animate and count elapsed time while the main agent is idle.
  get hasRunningSubagents(): boolean {
    return [...this.backgroundSubagents.values()].some((live) => !live.ended);
  }

  tickSpinner(): void {
    this.spinner.tick();
    const view = this.view;
    if (!view.compacting || !view.compactionStage) return;
    const gap = compactionTargetPercent(this.compactionState()) - view.compactionPercent;
    if (gap > 0)
      view.compactionPercent = Math.min(
        99,
        view.compactionPercent + Math.max(gap * 0.35, Math.min(gap, 0.1)),
      );
  }

  private compactionState(): CompactionProgressState {
    const view = this.view;
    return {
      stage: view.compactionStage ?? "summarizing",
      ...(view.compactionProgress ? { progress: view.compactionProgress } : {}),
      waitingMs: Math.max(0, Date.now() - view.compactionWaitingSince),
    };
  }

  // `render` draws the same rows at another width, for a view that lays rows out itself.
  appendTranscript(
    lines: string[],
    source: ConversationSource = this.activeSource,
    render?: (width: number) => string[],
  ): void {
    const previous = this.eventView;
    this.eventView = source === "side" ? this.side : this.main;
    if (!this.eventView) {
      this.eventView = previous;
      return;
    }
    if (lines.length > 0)
      this.pushTranscript({ kind: "lines", lines: [...lines], ...(render ? { render } : {}) });
    this.eventView = previous;
  }

  // Something to know at startup, as rows of the main conversation (see `notices`).
  appendNotices(notices: readonly string[]): void {
    if (notices.length === 0) return;
    const render = (width: number) => [
      ...notices.flatMap((notice) =>
        wrapText(notice, Math.max(1, width - 2 * MARGIN.length)).map((row) => MARGIN + row),
      ),
      "",
    ];
    const previous = this.eventView;
    this.eventView = this.main;
    this.pushTranscript({ kind: "lines", lines: render(this.options.width), render, notices });
    this.eventView = previous;
  }

  // Rows drawn now at the inline width, and how to draw them at another.
  private drawn(make: (ctx: RenderContext) => string[]): {
    lines: string[];
    render: (width: number) => string[];
  } {
    const ctx = this.ctx;
    return { lines: make(ctx), render: (width) => make({ ...ctx, width }) };
  }

  discardPendingSubmissions(source: ConversationSource = this.activeSource): void {
    const previous = this.eventView;
    this.eventView = source === "side" ? this.side : this.main;
    if (this.eventView) this.clearPendingSubmissions();
    this.eventView = previous;
  }

  // `renderPrefix` draws the prefix again at another width (see appendTranscript).
  replaceTranscript(
    messages: readonly AgentMessage[],
    prefix: string[] = [],
    renderPrefix?: (width: number) => string[],
  ): void {
    // A window's view would otherwise be the one replaced.
    this.itemWindow = undefined;
    this.windowTask = undefined;
    if (this.mode === "tasks") this.mode = "composing";
    this.taskCommands.clear();
    this.exitRowsShown.clear();
    this.transcript =
      prefix.length > 0
        ? [{ kind: "lines", lines: [...prefix], ...(renderPrefix ? { render: renderPrefix } : {}) }]
        : [];
    this.transcriptVersion++;
    this.transcriptCache = undefined;
    this.view.finishedRuns = [];
    this.pendingTools.clear();
    this.backgroundSubagents.clear();
    this.workerHistory.clear();
    this.pendingInputs = [];
    this.streaming = undefined;
    this.view.streamingThinking = [];
    this.view.openLiveThinking.clear();
    this.view.closedLiveThinking.clear();
    this.streamingCache = undefined;
    this.activitySelection = undefined;
    this.activitySearch = undefined;
    if (this.mode === "activity") this.mode = "composing";

    const calls = new Map<string, { toolName: string; args: unknown }>();
    const history: string[] = [];
    // Where each stretch without a failed or interrupted reply starts; one that failed
    // stays unfolded, as it did live.
    const starts = [this.transcript.length];
    for (const message of messages) {
      if (message.role === "user") {
        const text = message.content
          .filter((block) => block.type === "text")
          .map((block) => block.text)
          .join("");
        if (text) {
          history.push(text);
          const images = imagesOf(message.content);
          this.pushTranscript({ kind: "user", text, ...(images ? { images } : {}) });
        }
        continue;
      }
      if (message.role === "assistant") {
        if (hasAssistantDisplay(message)) this.pushTranscript({ kind: "assistant", message });
        for (const block of message.content) {
          if (block.type === "toolCall") {
            calls.set(block.id, { toolName: block.name, args: block.arguments });
          }
        }
        if (message.stopReason === "error" || message.stopReason === "aborted") {
          starts.push(this.transcript.length);
        }
        continue;
      }
      if (message.role === "toolResult") {
        const call = calls.get(message.toolCallId);
        const info = {
          toolName: call?.toolName ?? message.toolName,
          args: call?.args ?? {},
          result: message,
        };
        this.pushTool(message.toolCallId, info);
        calls.delete(message.toolCallId);
        continue;
      }
      if (message.customType === "background_subagent") this.restoreSubagentResult(message.details);
      if (message.customType === INTERRUPTED_TYPE) {
        const interruption = isInterruption(message.details) ? message.details : undefined;
        const rows = this.drawn((ctx) => [
          runEndRow({ interrupted: true, ...(interruption ? { interruption } : {}) }, ctx),
        ]);
        this.pushTranscript({ kind: "lines", ...rows });
        starts.push(this.transcript.length);
      }
    }
    if (this.foldsTurns && this.view === this.main) {
      for (const [at, start] of [...starts.entries()].reverse()) {
        this.foldRange(start, starts[at + 1] ?? this.transcript.length);
      }
    }
    this.editor.replaceHistory(history);
  }

  private get foldsTurns(): boolean {
    return this.options.fullscreen === true && this.options.foldTurns !== false;
  }

  // Folds the runs that finished since the last call. The view decides when: rows go from
  // above the answer, so only while the reader is at the newest one.
  foldFinishedTurns(): void {
    const previous = this.eventView;
    this.eventView = this.main;
    try {
      for (const { after, end, durationMs } of this.view.finishedRuns.splice(0)) {
        const from = after ? this.transcript.indexOf(after) + 1 : 0;
        const to = end ? this.transcript.indexOf(end) : -1;
        if ((after && from === 0) || to < from) continue;
        const folded = this.foldRange(from, to);
        // With one turn its row carries the time; several share the run's own row.
        const [turn] = folded;
        if (!turn || folded.length > 1) continue;
        turn.durationMs = durationMs;
        this.transcript.splice(this.transcript.indexOf(end as TranscriptItem), 1);
      }
    } finally {
      this.eventView = previous;
    }
  }

  // Folds the finished turns among the items from `from` up to `to`. A message sent while
  // the agent worked is part of the turn it steered.
  private foldRange(from: number, to: number): TurnItem[] {
    const turns: { start: number; answer: number }[] = [];
    let start = from;
    let answer = -1;
    for (let index = from; index < to; index++) {
      const item = this.transcript[index] as TranscriptItem;
      if (item.kind === "user" && answer >= 0) {
        turns.push({ start, answer });
        start = index;
        answer = -1;
      } else if (item.kind === "assistant") answer = isAnswer(item.message) ? index : -1;
    }
    if (answer >= 0) turns.push({ start, answer });

    const folded: TurnItem[] = [];
    for (const { start, answer } of turns.reverse()) {
      const work = this.transcript
        .slice(start, answer)
        .filter((item) => item.kind === "assistant" || stepsIn(item, this.registry));
      const infos = work.flatMap((item) =>
        item.kind === "activity"
          ? item.tools.map((tool) => tool.info)
          : item.kind === "tool"
            ? [item.info]
            : [],
      );
      const first = work[0];
      if (!first || infos.length === 0) continue;
      const turn: TurnItem = {
        kind: "turn",
        id: `turn:${++this.nextTurnId}`,
        work: this.registry.work(infos),
        // Something opened in it is being read.
        expanded: work.some(
          (item) =>
            ((item.kind === "activity" || item.kind === "tool") && item.expanded) ||
            (item.kind === "assistant" && (item.openThinking?.size ?? 0) > 0),
        ),
      };
      for (const item of work) item.turn = turn;
      const at = this.transcript.indexOf(first);
      this.transcript.splice(at, 0, turn);
      this.transcriptChangedFrom(at);
      folded.unshift(turn);
    }
    return folded;
  }

  private nextTurnId = 0;

  renderScreen(): string[] {
    const frame = this.renderFrame();
    return [...frame.transcript, ...frame.managed];
  }

  renderFrame(): RenderFrame {
    if (this.itemWindow) return this.windowFrame(this.itemWindow);
    const search = this.activitySearch;
    if (
      this.mode === "activity" &&
      search &&
      !search.editing &&
      (search.transcriptVersion !== this.transcriptVersion || search.width !== this.options.width)
    ) {
      this.refreshActivitySearch(search);
    }
    const managed = this.fitToViewport(this.toTerminalRows(this.renderManaged()));
    if (this.mode === "activity") {
      const limit = Math.max(1, (this.options.height ?? 24) - managed.length);
      const match = search && !search.editing ? search.matches[search.matchIndex] : undefined;
      const rows =
        search && match
          ? search.rows.map((line, index) =>
              index === match.row ? this.highlightSearchMatch(line, match) : line,
            )
          : this.reviewRows(Math.max(6, limit - REVIEW_LIVE_BODY_MARGIN));
      // Plan rows in progress share the glyph; only a selection is bold.
      const pointer = styleText(GLYPHS.pointer, { accent: true, bold: true }, this.options.depth);
      const selected = match?.row ?? rows.findIndex((line) => line.includes(pointer));
      const bottom = Math.max(0, rows.length - limit);
      let top = this.reviewAtBottom ? bottom : Math.min(this.reviewTop, bottom);
      if (this.reviewReveal && selected >= 0) {
        if (selected < top) top = selected;
        else if (selected >= top + limit) top = selected - limit + 1;
      }
      top = Math.max(0, Math.min(top, bottom));
      this.reviewTop = top;
      this.reviewAtBottom = top >= bottom;
      this.reviewReveal = false;
      return {
        transcript: rows.slice(top, top + limit),
        managed,
        dirtyFrom: 0,
        alternate: true,
      };
    }
    const transcript = this.transcriptRows();
    return {
      transcript,
      managed,
      dirtyFrom: transcript.length,
    };
  }

  // The app's state for the fullscreen view; see FullscreenFrame.
  fullscreenFrame(sizes: FullscreenSizes): FullscreenFrame {
    const { depth } = this.ctx;
    this.settleTasks();
    const window = this.itemWindow;
    // A subagent takes over the surface; a shell still floats over the conversation.
    if (window?.kind === "subagent") {
      this.syncSubagentWindow(window);
      const previous = this.eventView;
      try {
        return this.fullscreenParts(sizes, depth, window);
      } finally {
        this.eventView = previous;
      }
    }
    let windowPart: FullscreenFrame["window"];
    if (window) {
      windowPart = this.atSize(sizes.windowWidth, sizes.windowHeight, () =>
        this.fullscreenWindow(window),
      );
    }
    // A window's frame borrows the event view; the rest reads the conversation shown.
    const previous = this.eventView;
    this.eventView = this.activeSource === "side" && this.side ? this.side : this.main;
    try {
      return {
        ...this.fullscreenParts(sizes, depth),
        ...(windowPart ? { window: windowPart } : {}),
      };
    } finally {
      this.eventView = previous;
    }
  }

  private fullscreenParts(
    sizes: FullscreenSizes,
    depth: ColorDepth,
    subagentWindow?: ItemWindow,
  ): FullscreenFrame {
    const subagent = subagentWindow?.view ? subagentWindow : undefined;
    const subagentKind: SubagentProgressState["kind"] = subagent?.progress?.kind ?? "task";
    // The pane always shows the main conversation; a side one floats over it. A subagent's
    // window replaces the conversation with its own.
    let side: FullscreenFrame["side"];
    if (!subagent && this.activeSource === "side" && this.side && this.mode !== "activity")
      side = {
        rows: this.atSize(sizes.windowWidth, sizes.windowHeight, () => [
          ...this.transcriptRows(),
          ...this.liveRows(),
        ]),
      };
    const active = this.eventView;
    const paneView = subagent?.view ?? this.main;
    this.eventView = paneView;
    const paneShown =
      subagent !== undefined || this.mode !== "activity" || this.activeSource === "side";
    const layout = paneShown ? this.fullscreenLayout(paneView) : undefined;
    const transcript = layout?.transcript ?? {
      ids: [],
      users: [],
      render: () => [],
      revealed: () => "",
    };
    const liveThinking: { index: number; start: number; end: number }[] = [];
    const live = layout ? this.liveRows(layout.tail, liveThinking) : [];
    // Only an untouched session welcomes; command output (a `lines` item) ends it too, but
    // not a startup notice.
    const notices: string[] = [];
    const welcome =
      !subagent &&
      !this.running &&
      this.pendingInputs.length === 0 &&
      this.transcript.every((item) => {
        if (item.kind !== "lines" || !item.notices) return false;
        notices.push(...item.notices);
        return true;
      });
    this.eventView = active;

    const editorWidth =
      (sizes.composerWidth ?? composerContentWidth(this.options.width)) + MARGIN.length;
    const strip = (line: string) => (line.startsWith(MARGIN) ? line.slice(MARGIN.length) : line);
    const composerFocused = subagent
      ? this.canMessageWorker(subagent) && this.mode === "composing"
      : !this.itemWindow && this.mode !== "approval" && this.mode !== "tasks";
    const silent = subagent !== undefined && !this.canMessageWorker(subagent);
    const composerRows = silent
      ? [MARGIN + styleText("takes no messages", { dim: true }, depth)]
      : this.inputEditor.render(
          editorWidth,
          depth,
          subagent
            ? composerFocused
            : this.mode === "composing" || this.mode === "select" || this.mode === "mention",
          !subagent && this.isShellMode
            ? {
                marker: styleText("$", { toolExec: true, bold: true }, depth),
                firstLineHiddenPrefix: 1,
              }
            : {},
        );
    let title: string | undefined;
    let titleTone: FullscreenFrame["composer"]["titleTone"];
    let titleMeta: string | undefined;
    if (subagent) {
      const parts = this.windowTitleParts(subagent);
      title = parts.description;
      titleMeta = parts.meta || undefined;
      titleTone = this.subagentTone(subagentKind);
    } else {
      title = this.isShellMode
        ? "shell"
        : this.activeSource === "side"
          ? "side conversation · not saved"
          : undefined;
    }

    let menu: FullscreenFrame["menu"];
    if (this.mode === "select" || this.mode === "mention") {
      menu = {
        kind: this.mode === "select" ? "commands" : "mentions",
        query:
          this.mode === "select"
            ? this.inputEditor.text
            : this.editor.text.slice(this.mentionStart),
        items: this.commandList.list,
        selected: this.commandList.selectedIndex,
        keys: ["↑↓ select", "tab complete", "enter run", "esc close"],
        filterable: true,
      };
      if (this.mode === "mention") menu.keys = ["↑↓ select", "tab/enter insert", "esc close"];
    } else if (this.mode === "picker" && this.picker) {
      menu = {
        kind: "picker",
        title: this.picker.title,
        query: this.picker.filterable ? this.pickerQuery : "",
        items: this.commandList.list,
        selected: this.commandList.selectedIndex,
        keys: [
          "↑↓ select",
          this.picker.onToggle ? "space toggle" : "enter choose",
          ...(this.picker.onDelete
            ? [this.pickerDeleteValue ? "del again confirm" : "del delete"]
            : []),
          ...(this.picker.onTab && this.picker.tabLabel ? [`tab ${this.picker.tabLabel}`] : []),
          ...(this.picker.onBack ? ["← back"] : []),
          "esc close",
        ],
        filterable: this.picker.filterable === true,
      };
    }
    let prompt: FullscreenFrame["prompt"];
    if (this.mode === "prompt" && this.prompt) {
      const width = sizes.floatWidth;
      prompt = {
        title: this.prompt.title,
        rows: (this.prompt.secret
          ? this.promptEditor.renderMasked(width, depth)
          : this.promptEditor.render(width, depth)
        ).map(strip),
      };
    }
    let approval: FullscreenFrame["approval"];
    const front = this.approvals[0];
    if (this.mode === "approval" && front) {
      const request = front.request;
      const preview = request.preview;
      approval = {
        rows: approvalOverlay(
          {
            title: `${front.source === "side" ? "side · " : ""}${request.description}`,
            ...(preview?.kind === "diff"
              ? {
                  diff: {
                    path: preview.file.path,
                    added: preview.file.added,
                    removed: preview.file.removed,
                    lines: diffLinesFromHunks(preview.file.hunks),
                  },
                }
              : preview?.kind === "fields"
                ? { sections: preview.sections }
                : { preview: preview?.kind === "text" ? preview.lines : [request.pattern] }),
            maxPreviewRows: Math.max(3, Math.min(20, (this.options.height ?? 24) - 14)),
            selectedIndex: this.approvalIndex,
            rules: request.allowRules ?? [
              { permission: request.permission, pattern: request.pattern },
            ],
            reason: this.denyReason,
          },
          sizes.floatWidth,
          depth,
        ).map(strip),
      };
    }
    const tasks =
      this.mode === "tasks"
        ? { rows: this.tasksPanel(sizes.floatWidth + MARGIN.length).map(strip) }
        : undefined;

    const sep = ` ${GLYPHS.separator} `;
    let status = "";
    if (subagent) {
      status = this.subagentStatusLine(subagent, subagentKind, depth);
    } else if (this.mode === "activity") {
      status = styleText(this.activityHint(), { dim: true }, depth);
    } else if (this.running) {
      const elapsed = formatDuration(Date.now() - this.runStartedAt);
      const controls = this.compacting ? `enter queue${sep}esc cancel` : this.runningControls();
      status = `${this.spinner.render(depth)}${styleText(` working ${elapsed}${this.stallHint()}${sep}${controls}`, { dim: true }, depth)}`;
    } else if (this.view.awaitingUser) {
      status = `${styleText(`◆ ${this.view.awaitingUser}`, { toolMutate: true }, depth)}${styleText(`${sep}reply when done`, { dim: true }, depth)}`;
    } else if (this.ctrlCPending) {
      status = styleText("press ctrl+c again to exit", { dim: true }, depth);
    } else if (this.isShellMode) {
      status = styleText(`enter run${sep}esc cancel`, { dim: true }, depth);
    }
    const held =
      !subagent && this.view.heldNotices > 0 && !this.running
        ? `${this.view.heldNotices === 1 ? "1 background result waits" : `${this.view.heldNotices} background results wait`} for your next message`
        : undefined;
    const footerData = this.footerData;
    const facts: FullscreenFrame["facts"] = subagent
      ? {
          model: subagent.progress?.model ?? "subagent",
          thinking: subagent.progress?.thinkingLevel ?? "",
          cwd: this.main.footerData.cwd,
          contextPercent: undefined,
          contextWindow: 0,
          costUsd: 0,
          running: this.runningCounts(),
          side: false,
        }
      : {
          model: footerData.model,
          thinking: this.thinkingLevel,
          cwd: footerData.cwd,
          branch: footerData.status,
          changes: this.changes,
          // Undefined until a request measures it: the window alone is known.
          contextPercent:
            (footerData.contextTokens ?? 0) > 0 ? (footerData.contextPercent ?? 0) : undefined,
          contextWindow: footerData.contextWindow ?? 0,
          costUsd: footerData.costUsd ?? 0,
          running: this.runningCounts(),
          permissionMode: this.view.permissionMode,
          side: this.side !== undefined,
        };
    return {
      mode: this.mode,
      source: this.activeSource,
      welcome: subagent ? false : welcome,
      notices: subagent || !welcome ? [] : notices,
      ...(this.options.version ? { version: this.options.version } : {}),
      transcript,
      live,
      ...(liveThinking.length > 0 ? { liveThinking } : {}),
      composer: {
        rows: composerRows.map(strip),
        ...(title ? { title } : {}),
        ...(titleMeta ? { titleMeta } : {}),
        ...(titleTone ? { titleTone } : {}),
        empty: this.editor.text.length === 0,
        focused: composerFocused,
      },
      status,
      facts,
      ...(subagent ? { subagent: { id: subagent.id, kind: subagentKind } } : {}),
      ...(menu ? { menu } : {}),
      ...(prompt ? { prompt } : {}),
      ...(approval ? { approval } : {}),
      ...(tasks ? { tasks } : {}),
      ...(held ? { held } : {}),
      ...(side ? { side } : {}),
    };
  }

  private subagentTone(kind: SubagentProgressState["kind"]): "accent" | "recall" | "counsel" {
    return kind === "counsel" ? "counsel" : kind === "recall" ? "recall" : "accent";
  }

  // The status line of a subagent's screen: its kind badge, state and keys, with no main
  // session numbers.
  private subagentStatusLine(
    window: ItemWindow,
    kind: SubagentProgressState["kind"],
    depth: ColorDepth,
  ): string {
    const sep = ` ${GLYPHS.separator} `;
    const tone = this.subagentTone(kind);
    const color =
      tone === "counsel"
        ? { counsel: true }
        : tone === "recall"
          ? { recall: true }
          : { accent: true };
    const parts = [
      `${styleText("subagent", { ...color, bold: true }, depth)}${styleText(` ${GLYPHS.separator} ${kind}`, color, depth)}`,
    ];
    if (window.ended) {
      const outcome = window.outcome ?? "done";
      const mark = outcome === "done" ? "✓" : "■";
      parts.push(
        styleText(
          `${mark} ${outcome}`,
          { ...(outcome === "done" ? { green: true } : { red: true }), bold: true },
          depth,
        ),
      );
    } else {
      const item = this.runningSubagents().find((candidate) => candidate.id === window.id);
      const started = item?.startedAt ?? window.view?.runStartedAt ?? Date.now();
      parts.push(
        `${this.spinner.render(depth)}${styleText(` working ${formatDuration(Date.now() - started)}`, { dim: true }, depth)}`,
      );
    }
    const editor = window.view?.editor;
    parts.push(
      styleText(editor && !editor.isEmpty ? "esc clear" : "esc back", { dim: true }, depth),
    );
    const others = this.runningSubagents().filter((candidate) => candidate.id !== window.id).length;
    if (others > 0) parts.push(styleText("ctrl+←/→ other subagents", { dim: true }, depth));
    return parts.join(styleText(sep, { dim: true }, depth));
  }

  private fullscreenWindow(window: ItemWindow): NonNullable<FullscreenFrame["window"]> {
    const { depth, width } = this.ctx;
    const sep = ` ${GLYPHS.separator} `;
    const strip = (line: string) => (line.startsWith(MARGIN) ? line.slice(MARGIN.length) : line);
    const task = this.windowTask;
    const exit = task?.exit;
    const elapsed = formatDuration(Date.now() - (task?.startedAt ?? Date.now()));
    const state = !exit
      ? `running ${elapsed}`
      : `${exit.status === "killed" ? "killed" : `exit ${exit.exitCode ?? "?"}`}${sep}${elapsed}`;
    const keys = [
      ...(!exit && this.options.callbacks.onStopBackground
        ? [this.stopArmedFor === window.id ? "x again to stop" : "x stop"]
        : []),
      "pgup/pgdn scroll",
      "/ find",
      "esc back",
    ].join(sep);
    return {
      kind: "shell",
      title: styleText(
        sanitizeUntrusted(window.description),
        { toolExec: true, bold: true },
        depth,
      ),
      state: styleText(state, { dim: true }, depth),
      rows: shellLogRows(task ? taskOutputLines(task) : [], width).map(strip),
      scroll: window.scroll,
      keys,
    };
  }

  // Renders at another size, for a part the fullscreen view floats.
  private atSize<T>(width: number, height: number, render: () => T): T {
    const saved = { width: this.options.width, height: this.options.height };
    this.options.width = width;
    this.options.height = height;
    try {
      return render();
    } finally {
      this.options.width = saved.width;
      if (saved.height === undefined) delete this.options.height;
      else this.options.height = saved.height;
    }
  }

  private itemIds = new WeakMap<TranscriptItem, string>();
  private itemIndexes = new WeakMap<
    ConversationView,
    {
      transcript: readonly TranscriptItem[];
      version: number;
      length: number;
      ids: string[];
      users: number[];
      newest: Map<string, number>;
    }
  >();
  private paneLayouts = new WeakMap<ConversationView, PaneLayout>();

  // The index is independent of width. Changing width discards only the measurements.
  // A block needs its nearest visible predecessor to decide whether to insert a gap.
  private fullscreenLayout(view: ConversationView = this.main): PaneLayout {
    const items = view.transcript;
    let index = this.itemIndexes.get(view);
    if (
      index?.transcript !== items ||
      index.version !== view.transcriptVersion ||
      index.length !== items.length
    ) {
      const newest = new Map<string, number>();
      const ids: string[] = [];
      const users: number[] = [];
      items.forEach((item, i) => {
        ids.push(this.itemId(item));
        if (item.kind === "user") users.push(i);
        if (item.kind === "tool" && this.registry.supersedes(item.info.toolName))
          newest.set(item.info.toolName, i);
      });
      index = {
        transcript: items,
        version: view.transcriptVersion,
        length: items.length,
        ids,
        users,
        newest,
      };
      this.itemIndexes.set(view, index);
    }
    const { ids, users, newest } = index;
    const width = this.options.width;
    const cached = this.paneLayouts.get(view);
    if (cached?.width === width && cached.transcript.ids === ids) return cached;

    const blocks = new Map<number, { lines: string[]; spacing: Spacing } | undefined>();
    const block = (i: number) => {
      if (!blocks.has(i)) {
        const item = items[i];
        if (!item) return undefined;
        // Scroll and copy can ask for rows while a side conversation has focus.
        const previous = this.eventView;
        this.eventView = view;
        try {
          blocks.set(i, this.transcriptBlock(item, i, newest, undefined, false));
        } finally {
          this.eventView = previous;
        }
      }
      return blocks.get(i);
    };
    const tail = (i: number): Spacing | undefined => {
      for (; i >= 0; i--) {
        const entry = block(i);
        if (entry) return entry.spacing;
      }
      return undefined;
    };
    const render = (i: number) => {
      const entry = block(i);
      if (!entry) return [];
      const rows = this.toTerminalRows(entry.lines);
      const previous = tail(i - 1);
      return previous && gapBetween(previous, entry.spacing) ? ["", ...rows] : rows;
    };
    const revealed = (i: number) => {
      const item = items[i];
      if (!item || item.kind === "user" || item.kind === "turn") return "";
      const folded = item.turn?.expanded === false;
      if (item.kind === "lines" && !folded) return "";
      if (item.kind === "assistant" && !folded && !this.expandableThinking(item).size) return "";
      const previous = this.eventView;
      this.eventView = view;
      try {
        const expanded = this.transcriptBlock(item, i, newest, undefined, true);
        return stripAnsi((expanded?.lines ?? []).join("\n")).toLowerCase();
      } finally {
        this.eventView = previous;
      }
    };
    const transcript = { ids, users, render, revealed };
    const layout = { width, transcript, tail: () => tail(ids.length - 1) };
    this.paneLayouts.set(view, layout);
    return layout;
  }

  private nextItemId = 0;

  private itemId(item: TranscriptItem): string {
    if (item.kind === "tool" || item.kind === "activity" || item.kind === "turn") return item.id;
    let id = this.itemIds.get(item);
    if (!id) {
      id = `item:${this.nextItemId++}`;
      this.itemIds.set(item, id);
    }
    return id;
  }

  private viewForSource(source: TranscriptSource): ConversationView | undefined {
    if (source === "side") return this.side;
    if (source === "subagent") return this.itemWindow?.view;
    return this.main;
  }

  // Expands or collapses the item at a transcript index (a click on its header).
  toggleItem(index: number, source: TranscriptSource = this.activeSource): boolean {
    return this.toggleItemAt(index, 0, source);
  }

  // A click on a streaming thinking block in the fullscreen pane: it is not an item yet.
  toggleLiveThinkingAt(
    row: number,
    ranges: readonly { index: number; start: number; end: number }[],
    source: TranscriptSource = this.activeSource,
  ): boolean {
    const view = this.viewForSource(source);
    const range = ranges.find((candidate) => row >= candidate.start && row < candidate.end);
    if (!view || !range) return false;
    this.setLiveThinkingOpen(view, range.index, !this.liveThinkingOpen(view, range.index));
    return true;
  }

  // Fullscreen streams thinking whole unless the reader collapsed it; inline opens it in
  // review only.
  private liveThinkingOpen(view: ConversationView, index: number): boolean {
    if (view.openLiveThinking.has(index)) return true;
    return this.options.fullscreen === true && !view.closedLiveThinking.has(index);
  }

  private setLiveThinkingOpen(view: ConversationView, index: number, open: boolean): void {
    if (open) {
      view.closedLiveThinking.delete(index);
      view.openLiveThinking.add(index);
      return;
    }
    view.openLiveThinking.delete(index);
    if (this.options.fullscreen === true) view.closedLiveThinking.add(index);
  }

  // Expands or collapses what a click on `row` of an item's drawn rows lands on: a tool;
  // a group's header (the group, as a list of its calls) or one of its calls; or a
  // thinking block. Returns false when nothing there opens.
  toggleItemAt(index: number, row: number, source: TranscriptSource = this.activeSource): boolean {
    const view = this.viewForSource(source);
    const item = view?.transcript[index];
    if (!view || !item) return false;
    const previous = this.eventView;
    this.eventView = view;
    try {
      const changed = this.toggleAt(item, index, row);
      if (changed) this.transcriptChangedFrom(index);
      return changed;
    } finally {
      this.eventView = previous;
    }
  }

  private toggleAt(item: TranscriptItem, index: number, row: number): boolean {
    // The item's rows open with the blank row that spaces it from the one above.
    const cache = this.transcriptCache;
    const layout = this.paneLayouts.get(this.view);
    const rows = layout
      ? layout.transcript.render(index)
      : cache?.rows.slice(cache.entries[index]?.start, cache.entries[index + 1]?.start);
    let lead = 0;
    while (rows && lead < rows.length && stripAnsi(rows[lead] ?? "").trim() === "") lead++;
    const local = row - lead;
    if (local < 0) return false;
    return this.narrowed(this.stepsOf(item), () => this.toggleRow(item, local));
  }

  private toggleRow(item: TranscriptItem, local: number): boolean {
    if (item.kind === "tool" || item.kind === "turn") {
      item.expanded = !item.expanded;
      return true;
    }
    if (item.kind === "activity") {
      if (item.tools.length === 1) {
        const tool = item.tools[0] as ActivityTool;
        tool.expanded = !tool.expanded;
        item.expanded = tool.expanded;
        return true;
      }
      // The header opens the group as a list of calls; closing it closes them too.
      if (local === 0 || !item.expanded) {
        item.expanded = !item.expanded;
        if (!item.expanded) for (const tool of item.tools) tool.expanded = false;
        return true;
      }
      let at = 1;
      const childWidth = Math.max(20, this.options.width - 2);
      for (const tool of item.tools) {
        if (tool.thinking) at += this.assistantRows(tool.thinking, { inert: true }).length;
        const rows = this.renderActivityTool(tool, false, false, childWidth);
        if (local >= at && local < at + rows.length) {
          tool.expanded = !tool.expanded;
          return true;
        }
        at += rows.length;
      }
      return false;
    }
    if (item.kind === "assistant") {
      const thinking: { index: number; start: number; end: number }[] = [];
      this.assistantRows(item.message, { item, thinking });
      const block = thinking.find((range) => local >= range.start && local < range.end);
      if (!block || !this.expandableThinking(item).has(block.index)) return false;
      const open = new Set(item.openThinking ?? []);
      if (open.has(block.index)) open.delete(block.index);
      else open.add(block.index);
      item.openThinking = open.size > 0 ? open : undefined;
      item.rendered = undefined;
      item.reviewRendered = undefined;
      return true;
    }
    return false;
  }

  // Opens one item fully: a call, a group with all its calls, or its thinking. Returns
  // what puts it back as it was (find closes what it opened).
  expandItem(index: number, source: TranscriptSource = "main"): (() => void) | undefined {
    const view = this.viewForSource(source);
    const item = view?.transcript[index];
    if (!view || !item) return undefined;
    const previous = this.eventView;
    this.eventView = view;
    const changed = () => {
      const before = this.eventView;
      this.eventView = view;
      this.transcriptChangedFrom(index);
      this.eventView = before;
    };
    try {
      let restore = () => {};
      const turn = item.turn;
      const folded = turn?.expanded === false;
      if (turn) turn.expanded = true;
      if (item.kind === "tool") {
        const was = item.expanded;
        item.expanded = true;
        restore = () => {
          item.expanded = was;
        };
      } else if (item.kind === "activity") {
        const was = item.expanded;
        const tools = item.tools.map((tool) => [tool, tool.expanded] as const);
        item.expanded = true;
        for (const tool of item.tools) tool.expanded = true;
        restore = () => {
          item.expanded = was;
          for (const [tool, expanded] of tools) tool.expanded = expanded;
        };
      } else if (item.kind === "assistant") {
        const open = this.expandableThinking(item);
        if (open.size === 0 && !folded) return undefined;
        const was = item.openThinking;
        item.openThinking = new Set(open);
        item.rendered = undefined;
        item.reviewRendered = undefined;
        restore = () => {
          item.openThinking = was;
          item.rendered = undefined;
          item.reviewRendered = undefined;
        };
      } else if (!folded) return undefined;
      this.transcriptChangedFrom(index);
      return () => {
        if (view.transcript[index] !== item) return;
        restore();
        if (turn && folded) turn.expanded = false;
        changed();
      };
    } finally {
      this.eventView = previous;
    }
  }

  // Opens every call, group and thinking block, or closes them all again (ctrl+o in
  // the fullscreen view, which has no separate review screen).
  setAllExpanded(expanded: boolean, source: TranscriptSource = this.activeSource): void {
    const view = this.viewForSource(source);
    if (!view) return;
    const previous = this.eventView;
    this.eventView = view;
    try {
      for (const item of view.transcript) {
        if (item.kind === "tool" || item.kind === "turn") item.expanded = expanded;
        else if (item.kind === "activity") {
          item.expanded = expanded;
          for (const tool of item.tools) tool.expanded = expanded;
        } else if (item.kind === "assistant") {
          const open = expanded ? this.expandableThinking(item) : new Set<number>();
          item.openThinking = open.size > 0 ? new Set(open) : undefined;
          item.rendered = undefined;
          item.reviewRendered = undefined;
        }
      }
      if (expanded) {
        view.closedLiveThinking.clear();
        for (const { index } of view.streamingThinking) view.openLiveThinking.add(index);
      } else {
        view.openLiveThinking.clear();
        if (this.options.fullscreen === true) {
          for (const { index } of view.streamingThinking) view.closedLiveThinking.add(index);
        }
      }
      this.transcriptChangedFrom(0);
    } finally {
      this.eventView = previous;
    }
  }

  private changes: { files: number; added: number; removed: number } | undefined;

  // What this session has changed so far, for the fullscreen status line.
  setChangedFiles(files: readonly { added: number; removed: number }[]): void {
    this.changes = {
      files: files.length,
      added: files.reduce((sum, file) => sum + file.added, 0),
      removed: files.reduce((sum, file) => sum + file.removed, 0),
    };
  }

  // The fullscreen view clamps a window's scroll to what its height can show.
  setWindowScroll(rows: number): void {
    if (this.itemWindow) this.itemWindow.scroll = Math.max(0, rows);
  }

  // Fullscreen's Esc leaves a subagent's screen for the conversation; the inline window
  // returns to the panel instead.
  closeSubagentWindow(): void {
    if (this.itemWindow?.kind !== "subagent") return;
    this.itemWindow = undefined;
    this.windowTask = undefined;
    this.stopArmedFor = undefined;
    this.mode = this.approvals.length > 0 ? "approval" : "composing";
  }

  // The editor of the composer that takes typing: an open window's, or the conversation's.
  get draftEditor(): Editor | undefined {
    return this.itemWindow ? this.itemWindow.view?.editor : this.editor;
  }

  get openWindowKind(): "subagent" | "shell" | undefined {
    return this.itemWindow?.kind;
  }

  // Selects a menu row (a click), as the arrow keys would.
  selectMenuItem(index: number): void {
    this.commandList.select(index);
  }

  // A click on an approval option (fullscreen): an allow answers at once; deny is chosen
  // first, so a reason can be typed, and a second click on it answers.
  clickApproval(index: number): void {
    if (this.mode !== "approval" || !APPROVAL_OPTIONS[index]) return;
    const again = this.approvalIndex === index;
    this.approvalIndex = index;
    if (APPROVAL_OPTIONS[index] === "deny" && !again) return;
    this.handleApprovalKey({ name: "return", ctrl: false, alt: false, shift: false });
  }

  renderTranscript(source: ConversationSource = this.activeSource): string[] {
    const previous = this.eventView;
    this.eventView = source === "side" ? this.side : this.main;
    const rows = this.eventView ? [...this.transcriptRows()] : [];
    this.eventView = previous;
    return rows;
  }

  renderBottom(): string[] {
    return this.fitToViewport(this.toTerminalRows(this.renderManaged()));
  }

  private transcriptRows(selectedId?: string, revealAll = false): string[] {
    // A tool whose calls replace one another leaves only its newest call still
    // true; the rest are history and say so themselves.
    const newest = new Map<string, number>();
    this.transcript.forEach((item, index) => {
      if (item.kind === "tool" && this.registry.supersedes(item.info.toolName)) {
        newest.set(item.info.toolName, index);
      }
    });
    const cacheable = !revealAll && selectedId === undefined && this.mode !== "activity";
    if (!cacheable) return this.selectableRows(newest, selectedId, revealAll);
    const cached = this.transcriptCache;
    let from = 0;
    if (cached?.width === this.options.width) {
      if (cached.version === this.transcriptVersion) return cached.rows;
      from = Math.min(this.view.transcriptDirtyFrom ?? 0, cached.entries.length);
      // A newer call superseding an older one changes the older row.
      for (const [name, index] of cached.newest) {
        if (newest.get(name) !== index) from = Math.min(from, index);
      }
    }
    const reused = from > 0 && cached ? cached : undefined;
    const rows = reused
      ? reused.rows.slice(0, reused.entries[from]?.start ?? reused.rows.length)
      : [];
    const entries = reused ? reused.entries.slice(0, from) : [];
    let tail = entries.at(-1)?.tail;
    for (let index = from; index < this.transcript.length; index++) {
      const item = this.transcript[index] as TranscriptItem;
      const start = rows.length;
      const block = this.transcriptBlock(item, index, newest, selectedId, revealAll);
      if (block) {
        if (tail && gapBetween(tail, block.spacing) > 0) rows.push("");
        rows.push(...this.toTerminalRows(block.lines));
        tail = block.spacing;
      }
      entries.push({ start, tail });
    }
    this.transcriptCache = {
      version: this.transcriptVersion,
      width: this.options.width,
      rows,
      entries,
      newest,
    };
    this.view.transcriptDirtyFrom = undefined;
    return rows;
  }

  private selectableRows(
    newest: Map<string, number>,
    selectedId: string | undefined,
    revealAll: boolean,
  ): string[] {
    const width = this.options.width;
    let cache = this.view.selectableCache;
    if (!cache || cache.width !== width || cache.revealAll !== revealAll) {
      cache = {
        version: -1,
        width,
        revealAll,
        selectedId: undefined,
        newest: new Map(),
        blocks: [],
      };
    }
    let from = Number.POSITIVE_INFINITY;
    if (cache.version !== this.transcriptVersion) {
      from = Math.min(this.view.selectableDirtyFrom ?? 0, cache.blocks.length);
      for (const [name, index] of cache.newest) {
        if (newest.get(name) !== index) from = Math.min(from, index);
      }
    }
    cache.blocks.length = Math.min(cache.blocks.length, this.transcript.length);
    const rows: string[] = [];
    let tail: Spacing | undefined;
    for (let index = 0; index < this.transcript.length; index++) {
      const item = this.transcript[index] as TranscriptItem;
      const selected =
        selectedId !== undefined &&
        (item.kind === "tool"
          ? item.id === selectedId
          : item.kind === "assistant"
            ? this.selectedThinking(item, selectedId) !== undefined
            : item.kind === "activity" &&
              (item.id === selectedId || item.tools.some((tool) => tool.id === selectedId)));
      const owned = this.ownedPending(item);
      let block = index < from ? cache.blocks[index] : undefined;
      if (owned) {
        const lines = this.steppedIn(() =>
          this.pendingActivityLines(owned, {
            selectedId,
            bodyRows: this.view.reviewBodyRows,
          }),
        );
        block = {
          rows: this.toTerminalRows(lines),
          spacing: { first: "tool", last: "tool", rows: lines.length },
          selected: false,
          owned: true,
        };
        cache.blocks[index] = block;
      } else if (
        !block ||
        block.owned ||
        block.selected !== selected ||
        (selected && cache.selectedId !== selectedId)
      ) {
        const laid = this.transcriptBlock(item, index, newest, selectedId, revealAll);
        block = {
          rows: laid ? this.toTerminalRows(laid.lines) : [],
          spacing: laid?.spacing,
          selected,
        };
        cache.blocks[index] = block;
      }
      if (!block.spacing) continue;
      if (tail && gapBetween(tail, block.spacing) > 0) rows.push("");
      for (const row of block.rows) rows.push(row);
      tail = block.spacing;
    }
    cache.version = this.transcriptVersion;
    cache.tail = tail;
    cache.selectedId = selectedId;
    cache.newest = newest;
    this.view.selectableCache = cache;
    this.view.selectableDirtyFrom = undefined;
    return rows;
  }

  // Draws rows `steps` indents further in, wrapped to the width that leaves them.
  private steppedIn(draw: () => string[], steps = 1): string[] {
    return indented(this.narrowed(steps, draw), steps);
  }

  private narrowed<T>(steps: number, run: () => T): T {
    const { width } = this.options;
    this.options.width = Math.max(20, width - steps * INDENT.length);
    try {
      return run();
    } finally {
      this.options.width = width;
    }
  }

  private transcriptBlock(
    item: TranscriptItem,
    index: number,
    newest: ReadonlyMap<string, number>,
    selectedId: string | undefined,
    revealAll: boolean,
  ): { lines: string[]; spacing: Spacing } | undefined {
    if (item.turn?.expanded === false && !revealAll) return undefined;
    const steps = this.stepsOf(item);
    const block = this.narrowed(steps, () =>
      this.itemBlock(item, index, newest, selectedId, revealAll),
    );
    return block && { ...block, lines: indented(block.lines, steps) };
  }

  private stepsOf(item: TranscriptItem): number {
    return (stepsIn(item, this.registry) ? 1 : 0) + (item.turn ? 1 : 0);
  }

  private itemBlock(
    item: TranscriptItem,
    index: number,
    newest: ReadonlyMap<string, number>,
    selectedId: string | undefined,
    revealAll: boolean,
  ): { lines: string[]; spacing: Spacing } | undefined {
    if (item.kind === "turn") {
      const { durationMs, expanded } = item;
      const did = describeWork(item.work, this.options.depth);
      const row = turnRow(
        { ...(durationMs === undefined ? {} : { durationMs }), did, expanded },
        this.ctx,
      );
      return { lines: [row], spacing: { first: "status", last: "status", rows: 1 } };
    }
    if (item.kind === "lines") {
      const blank = (line: string) => stripAnsi(line).trim() === "";
      const drawn = item.tool && item.render ? item.render(this.options.width) : item.lines;
      let start = 0;
      let end = drawn.length;
      while (start < end && blank(drawn[start] ?? "")) start++;
      while (end > start && blank(drawn[end - 1] ?? "")) end--;
      if (start === end) return undefined;
      const lines = drawn.slice(start, end);
      const kind = item.tool ? "tool" : "status";
      return { lines, spacing: { first: kind, last: kind, rows: lines.length } };
    }
    if (item.kind === "user") {
      const note = item.steered ? "steered" : item.note;
      const lines = [...userCell(item.text, this.ctx, note ? { note } : {})];
      for (const image of item.images ?? []) lines.push(...this.imageRows(image));
      return { lines, spacing: { first: "user", last: "user", rows: lines.length } };
    }
    if (item.kind === "assistant") {
      let lines: string[];
      const selected = this.selectedThinking(item, selectedId);
      if (revealAll || selected !== undefined) {
        lines = this.assistantRows(item.message, { revealAll, item, selected });
      } else {
        const key = this.thinkingInView ? "reviewRendered" : "rendered";
        let rendered = item[key];
        if (rendered?.width !== this.options.width) {
          rendered = {
            width: this.options.width,
            lines: this.assistantRows(item.message, { item }),
          };
          item[key] = rendered;
        }
        lines = rendered.lines;
      }
      if (lines.length === 0) return undefined;
      const expandable = this.expandableThinking(item);
      const open = revealAll
        ? expandable
        : new Set([...(item.openThinking ?? [])].filter((index) => expandable.has(index)));
      return {
        lines,
        spacing: assistantSpacing(item.message, lines.length, this.thinkingInView, open),
      };
    }
    if (item.kind === "activity") {
      const lines = this.renderActivity(item, selectedId, revealAll);
      return { lines, spacing: { first: "tool", last: "tool", rows: lines.length } };
    }
    const superseded = newest.has(item.info.toolName) && newest.get(item.info.toolName) !== index;
    if (
      item.rendered?.width !== this.options.width ||
      item.rendered.expanded !== item.expanded ||
      item.rendered.superseded !== superseded
    ) {
      item.rendered = {
        width: this.options.width,
        expanded: item.expanded,
        superseded,
        lines: this.registry.render(
          { ...item.info, expanded: item.expanded, superseded },
          this.ctx,
        ),
      };
    }
    const visibleLines =
      !revealAll && !item.expanded && this.registry.expandedByDefault(item.info)
        ? item.rendered.lines.slice(0, 1)
        : revealAll
          ? this.registry.render({ ...item.info, expanded: true }, this.ctx)
          : item.rendered.lines;
    const lines = [
      ...this.disclosureLines(visibleLines, revealAll || item.expanded, selectedId === item.id),
      ...(revealAll || item.expanded ? this.resultImageRows(item.info) : []),
    ];
    return {
      lines,
      spacing: {
        first: "tool",
        last: "tool",
        rows: lines.length,
        ...(this.registry.expandedByDefault(item.info) ? { standalone: true } : {}),
        ...(isSubagentTool(item) ? { subagent: true } : {}),
      },
    };
  }

  // History, then what is still being written, in the order it will commit. An
  // opened unfinished item shows its newest `bodyRows` rows.
  private reviewRows(bodyRows: number): string[] {
    this.view.reviewBodyRows = bodyRows;
    const selectedId = this.activitySelection;
    const rows = [...this.transcriptRows(selectedId)];
    let previous = this.view.selectableCache?.tail;
    for (const block of this.liveBlocks({ selectedId, bodyRows })) {
      if (previous && gapBetween(previous, block.spacing) > 0) rows.push("");
      rows.push(...this.toTerminalRows(block.lines));
      previous = block.spacing;
    }
    return rows;
  }

  private transcriptTail(): Spacing | undefined {
    this.transcriptRows();
    return this.transcriptCache?.entries.at(-1)?.tail;
  }

  // Live region: streaming thinking and text and unfinished tool calls, so a long
  // turn is never a frozen screen with only a spinner. Each block is spaced from
  // the committed history above exactly as it will be once committed. In review
  // the calls and thinking it can open are selectable; the rest render as outside it.
  private liveBlocks(review?: {
    selectedId: string | undefined;
    bodyRows: number;
  }): { lines: string[]; spacing: Spacing; thinking?: number }[] {
    const { depth } = this.ctx;
    const live: { lines: string[]; spacing: Spacing; thinking?: number }[] = [];
    if (this.showThinkingBlocks) {
      for (const { index, text } of this.view.streamingThinking) {
        const rows = this.steppedIn(() =>
          review
            ? this.liveThinkingRows(index, text, review)
            : this.options.fullscreen
              ? this.liveThinkingRows(index, text)
              : thinkingCell(text, this.ctx, { latest: true }),
        );
        if (rows.length === 0) continue;
        live.push({
          lines: rows,
          spacing: { first: "thinking", last: "thinking", rows: rows.length },
          thinking: index,
        });
      }
    }
    if (this.streaming && this.streaming.trim().length > 0) {
      const rows = this.streamingRows();
      if (rows.length > 0)
        live.push({ lines: rows, spacing: { first: "speech", last: "speech", rows: rows.length } });
    }
    const pendingInfo = (pending: PendingTool): ToolRenderInfo => {
      const task = this.taskFor(pending.args);
      return {
        toolName: pending.toolName,
        args: pending.args,
        running: pending.running === true,
        elapsedMs:
          pending.startedAt === undefined ? 0 : Math.max(0, Date.now() - pending.startedAt),
        argsStreaming: pending.argsStreaming === true,
        expanded: false,
        ...(pending.settled ? { result: pending.settled } : {}),
        ...(pending.progress !== undefined && !pending.settled
          ? { progress: pending.progress }
          : {}),
        ...(task ? { task } : {}),
      };
    };
    const renderPending = (pending: PendingTool): string[] => {
      const rendered = this.registry.render(pendingInfo(pending), this.ctx);
      // Only the outcome line: the full cell appears when the row is committed.
      if (pending.settled) return rendered.slice(0, 1);
      if (this.canMoveToBackground(pending) && rendered[0] !== undefined) {
        const hint = styleText(`${GLYPHS.separator} ctrl+z background`, { dim: true }, depth);
        const room = this.options.width - stringWidth(stripAnsi(hint)) - 1;
        const header =
          stringWidth(stripAnsi(rendered[0])) > room
            ? truncateToWidth(rendered[0], room)
            : rendered[0];
        rendered[0] = `${header} ${hint}`;
      }
      const tail = pending.output.tail(LIVE_TOOL_TAIL_LINES);
      if (tail) rendered.push(...fixedTailCell(tail, LIVE_TOOL_TAIL_LINES, this.ctx));
      return rendered;
    };
    // Running calls of a tool that draws them together, as one block where the first stands.
    const together = (pending: PendingTool) =>
      !pending.settled &&
      pending.taskId === undefined &&
      this.registry.rendersRunningTogether(pending.toolName);
    const drawnTogether = new Set<string>();
    for (const pending of this.pendingTools.values()) {
      if (drawnTogether.has(pending.toolName) && together(pending)) continue;
      let rows: string[];
      if (review && this.isPendingActivity(pending)) {
        if (this.ownsStartedRow(pending)) continue;
        rows = this.steppedIn(() => this.pendingActivityLines(pending, review));
      } else if (together(pending)) {
        drawnTogether.add(pending.toolName);
        const group = [...this.pendingTools.values()].filter(
          (other) => other.toolName === pending.toolName && together(other),
        );
        rows = this.steppedIn(() =>
          this.disclosureLines(
            this.registry.renderRunning(group.map(pendingInfo), this.ctx),
            false,
            false,
          ),
        );
      } else {
        // Background work is listed in the panel, not the conversation.
        if (pending.taskId !== undefined || pending.subagentId !== undefined) continue;
        // A running row wears the marker its committed row will have.
        rows = this.steppedIn(() => this.disclosureLines(renderPending(pending), false, false));
      }
      live.push({
        lines: rows,
        spacing: {
          first: "tool",
          last: "tool",
          rows: rows.length,
          ...(SUBAGENT_TOOL_NAMES.has(pending.toolName) ? { subagent: true } : {}),
        },
      });
    }
    return live;
  }

  private liveThinkingRows(
    index: number,
    text: string,
    review?: { selectedId: string | undefined; bodyRows: number },
  ): string[] {
    const open =
      this.liveThinkingOpen(this.view, index) && thinkingExpandable(text, this.ctx, true);
    const rows = thinkingCell(text, this.ctx, {
      latest: true,
      expanded: open,
      ...(review ? { selected: review.selectedId === `${LIVE_THINKING_ID}${index}` } : {}),
    });
    if (!open || !review) return rows;
    const [header = "", ...body] = rows;
    return [header, ...newestRows(body, review.bodyRows, this.ctx)];
  }

  // The live activity and composer region, rebuilt from state on every paint.
  // The live region above the composer: streaming text, running tools, compaction
  // progress and queued input, spaced against the transcript's tail.
  private liveRows(
    tail = () => this.transcriptTail(),
    thinkingRows?: { index: number; start: number; end: number }[],
  ): string[] {
    const { width, depth } = this.ctx;
    const lines: string[] = [];
    // In review the live blocks are part of the review rows instead.
    const live: { lines: string[]; spacing: Spacing; thinking?: number }[] =
      this.mode === "activity" ? [] : this.liveBlocks();
    if (this.compacting && this.compactionStage && this.mode !== "activity") {
      live.push({
        lines: [
          compactionProgressRow(
            this.compactionState(),
            this.view.compactionPercent,
            this.spinner.frameIndex,
            this.ctx,
          ),
        ],
        spacing: { first: "status", last: "status", rows: 1 },
      });
    }
    // Queued input sits at the foot of the live region in full until the agent takes it.
    const visiblePending = this.pendingInputs.slice(-PENDING_INPUT_ROWS);
    const hiddenPending = this.pendingInputs.length - visiblePending.length;
    if (hiddenPending > 0) {
      const notice = `… ${hiddenPending} earlier queued input${hiddenPending === 1 ? "" : "s"}`;
      live.push({
        lines: [
          MARGIN + styleText(truncateToWidth(notice, width - MARGIN.length), { dim: true }, depth),
        ],
        spacing: { first: "status", last: "status", rows: 1 },
      });
    }
    const editable = this.options.callbacks.onEditQueued !== undefined && !this.itemWindow;
    const sendable =
      this.options.callbacks.onSendQueuedNow !== undefined &&
      this.running &&
      !this.itemWindow &&
      !this.compacting &&
      this.editor.text.trim().length === 0
        ? this.newestQueuedFollowUp()
        : undefined;
    const sep = ` ${GLYPHS.separator} `;
    for (const [index, pending] of visiblePending.entries()) {
      const newest = index === visiblePending.length - 1;
      const waiting =
        pending.kind === "steer" && this.view === this.main
          ? this.runningSubagents().filter((item) => !item.background).length
          : 0;
      const waits =
        waiting > 0
          ? ` ${GLYPHS.separator} waits for ${waiting} subagent${waiting === 1 ? "" : "s"}`
          : "";
      const label = pending.kind === "steer" ? "sending" : "queued";
      const sendNow = pending === sendable ? `${sep}tab send now` : "";
      const edit = newest && editable ? `${sep}alt+up edit` : "";
      const note = `${label}${waits}${sendNow}${edit}`;
      const rows = userCell(pending.text, this.ctx, { queued: true, note });
      live.push({ lines: rows, spacing: { first: "user", last: "user", rows: rows.length } });
    }
    let previous = tail();
    for (const block of live) {
      if (previous && gapBetween(previous, block.spacing) > 0) lines.push("");
      if (thinkingRows && block.thinking !== undefined) {
        thinkingRows.push({
          index: block.thinking,
          start: lines.length,
          end: lines.length + block.lines.length,
        });
      }
      lines.push(...block.lines);
      previous = block.spacing;
    }
    if (previous || this.mode === "activity") lines.push("");
    return lines;
  }

  private renderManaged(): string[] {
    this.settleTasks();
    const { width, depth } = this.ctx;
    const lines: string[] = [];
    const composerLines: string[] = [];
    const composerWidth = composerContentWidth(width);
    const height = this.options.height ?? 24;

    lines.push(...this.liveRows());

    if (this.view.heldNotices > 0 && !this.running) {
      const count = this.view.heldNotices;
      composerLines.push(
        MARGIN +
          styleText(
            truncateToWidth(
              `${count === 1 ? "1 background result waits" : `${count} background results wait`} for your next message`,
              composerWidth,
            ),
            { dim: true },
            depth,
          ),
      );
    }

    const window = this.itemWindow;
    const silent = window?.view && !this.canMessageWorker(window);
    if (silent && this.mode !== "approval") {
      composerLines.push(MARGIN + styleText("takes no messages", { dim: true }, depth));
    } else if (this.mode === "approval" && this.approvals[0]) {
      const approval = this.approvals[0];
      const request = approval.request;
      const preview = request.preview;
      composerLines.push(
        ...approvalOverlay(
          {
            title: `${approval.source === "side" ? "side · " : ""}${request.description}`,
            ...(preview?.kind === "diff"
              ? {
                  diff: {
                    path: preview.file.path,
                    added: preview.file.added,
                    removed: preview.file.removed,
                    lines: diffLinesFromHunks(preview.file.hunks),
                  },
                }
              : preview?.kind === "fields"
                ? { sections: preview.sections }
                : {
                    preview: preview?.kind === "text" ? preview.lines : [request.pattern],
                  }),
            maxPreviewRows: Math.max(3, Math.min(12, height - 10)),
            selectedIndex: this.approvalIndex,
            rules: request.allowRules ?? [
              { permission: request.permission, pattern: request.pattern },
            ],
            reason: this.denyReason,
          },
          composerWidth,
          depth,
        ),
      );
    } else {
      if (this.mode === "picker" && this.picker) {
        const query =
          this.picker.filterable && this.pickerQuery
            ? ` ${GLYPHS.separator} ${this.pickerQuery}`
            : "";
        const remove = this.picker.onDelete
          ? ` ${GLYPHS.separator} ${this.pickerDeleteValue ? "del again confirm" : "del delete"}`
          : "";
        const back = this.picker.onBack ? ` ${GLYPHS.separator} ← back` : "";
        const tab =
          this.picker.onTab && this.picker.tabLabel
            ? ` ${GLYPHS.separator} tab ${this.picker.tabLabel}`
            : "";
        composerLines.push(
          MARGIN +
            styleText(`${this.picker.title}${query}${remove}${tab}${back}`, { bold: true }, depth),
        );
        composerLines.push(...this.commandList.render(composerWidth, depth));
      } else if (this.mode === "prompt" && this.prompt) {
        composerLines.push(MARGIN + styleText(this.prompt.title, { bold: true }, depth));
        composerLines.push(
          ...(this.prompt.secret
            ? this.promptEditor.renderMasked(composerWidth, depth)
            : this.promptEditor.render(composerWidth, depth)),
        );
      } else if (this.mode === "activity" && this.activitySearch?.showing) {
        composerLines.push(
          ...this.activitySearch.editor.render(composerWidth, depth, this.activitySearch.editing, {
            marker: styleText("/", { accent: true, bold: true }, depth),
          }),
        );
      } else {
        composerLines.push(
          ...this.inputEditor.render(
            composerWidth,
            depth,
            this.mode !== "activity",
            this.isShellMode
              ? {
                  marker: styleText("$", { toolExec: true, bold: true }, depth),
                  firstLineHiddenPrefix: 1,
                }
              : {},
          ),
        );
        if (this.mode === "select" || this.mode === "mention") {
          composerLines.push(...this.commandList.render(composerWidth, depth));
        }
      }
    }

    const composerTitle = window?.view
      ? this.windowTitle(window)
      : this.mode === "activity" && this.activitySearch?.showing
        ? styleText("search transcript", { accent: true, bold: true }, depth)
        : this.isShellMode
          ? styleText("shell", { toolExec: true, bold: true }, depth)
          : this.activeSource === "side"
            ? styleText("side", { accent: true, bold: true }, depth)
            : undefined;
    if (this.mode === "tasks") lines.push(...this.tasksPanel(width));
    else lines.push(...composerBox(composerLines, width, depth, composerTitle));

    const toolHint = "ctrl+o";
    const activityHint = this.activityHint();
    if (this.running) {
      const elapsed = formatDuration(Date.now() - this.runStartedAt);
      lines.push(
        `${MARGIN}${this.spinner.render(depth)}${styleText(
          this.mode === "activity"
            ? ` ${elapsed} ${GLYPHS.separator} transcript review`
            : this.mode === "tasks" || window
              ? ` ${elapsed}`
              : this.compacting
                ? ` ${elapsed} ${GLYPHS.separator} enter queue ${GLYPHS.separator} esc cancel`
                : ` ${elapsed}${this.stallHint()} ${GLYPHS.separator} ${this.runningControls()}`,
          { dim: true },
          depth,
        )}`,
      );
    } else if (this.view.awaitingUser) {
      lines.push(
        `${MARGIN}${styleText(`◆ ${this.view.awaitingUser}`, { toolMutate: true }, depth)}${styleText(
          ` ${GLYPHS.separator} reply when done`,
          { dim: true },
          depth,
        )}`,
      );
    }
    const hint =
      this.mode === "activity"
        ? activityHint
        : this.mode === "tasks" || window
          ? undefined
          : this.running
            ? undefined
            : this.ctrlCPending
              ? "press ctrl+c again to exit"
              : this.isShellMode
                ? `enter run ${GLYPHS.separator} esc cancel`
                : `${toolHint} ${GLYPHS.separator} think ${this.thinkingLevel}`;
    lines.push(
      ...footer(
        {
          ...this.footerData,
          ...(this.side && this.activeSource === "main" ? { side: ["ctrl+b side"] } : {}),
          ...(this.activeSource === "main" && !window ? { running: this.runningCounts() } : {}),
          ...(hint ? { hint } : {}),
          ...(this.mode !== "activity" && this.view.permissionMode
            ? { permissionMode: this.view.permissionMode }
            : {}),
        },
        width,
        depth,
      ),
    );
    return lines;
  }

  // The review's keys, for both surfaces.
  private activityHint(): string {
    const search = this.activitySearch;
    return search?.showing && search.editing
      ? "type query · enter search · esc cancel"
      : search?.showing
        ? `${search.matches.length === 0 ? "no matches" : `${search.matchIndex + 1}/${search.matches.length}`} ${GLYPHS.separator} n/N next/previous ${GLYPHS.separator} / new search ${GLYPHS.separator} esc close search`
        : this.stopArmedFor
          ? `x again to stop ${GLYPHS.separator} other keys cancel`
          : `${this.selectedBackgroundCandidate() ? `b background ${GLYPHS.separator} ` : ""}${this.stoppableBackground() && this.options.callbacks.onStopBackground ? `x stop ${GLYPHS.separator} ` : ""}↑↓ select ${GLYPHS.separator} pgup/pgdn jump ${GLYPHS.separator} →/enter expand ${GLYPHS.separator} ← collapse ${GLYPHS.separator} / search ${GLYPHS.separator} ctrl+o/esc close`;
  }

  // Send keys only matter once there is a draft to send.
  private runningControls(): string {
    const text = this.editor.text;
    const callbacks = this.options.callbacks;
    const sep = ` ${GLYPHS.separator} `;
    if (text.trim().length === 0 || this.mode !== "composing") {
      return this.options.fullscreen ? "esc interrupt" : `esc interrupt${sep}ctrl+o transcript`;
    }
    if (this.isShellMode) return `enter run${sep}esc interrupt`;
    if (text.startsWith("/")) return "esc interrupt";
    const send = callbacks.onFollowUp
      ? ["enter queue", ...(callbacks.onSteer && !this.compacting ? ["tab send now"] : [])]
      : callbacks.onSteer
        ? ["enter send now"]
        : [];
    return [...send, "esc interrupt"].join(sep);
  }

  // Shown once a model call has been silent long enough to look stuck.
  private stallHint(): string {
    const since = this.view.modelQuietSince;
    if (since === undefined || this.compacting) return "";
    const quiet = Date.now() - since;
    return quiet >= STALL_HINT_MS
      ? ` ${GLYPHS.separator} no output for ${formatDuration(Math.floor(quiet / 1000) * 1000)}`
      : "";
  }

  private pendingActivityLines(
    pending: PendingTool,
    review: { selectedId: string | undefined; bodyRows: number },
  ): string[] {
    const task = pending.taskId ? this.backgroundTasks.get(pending.taskId) : undefined;
    // A call held behind an earlier one in its batch has its result already.
    const result =
      pending.result ?? (this.registry.hasLiveBody(pending.toolName) ? pending.settled : undefined);
    const info: ToolRenderInfo = {
      toolName: pending.toolName,
      args: pending.args,
      running: true,
      elapsedMs: pending.startedAt === undefined ? 0 : Math.max(0, Date.now() - pending.startedAt),
      argsStreaming: pending.argsStreaming === true,
      expanded: task ? false : pending.expanded,
      ...(result !== undefined ? { result } : {}),
      ...(pending.progress !== undefined ? { progress: pending.progress } : {}),
    };
    const target = this.taskFor(pending.args);
    if (target) info.task = target;
    const lines = this.registry.render(info, this.ctx);
    if (pending.expanded && !result && this.registry.hasLiveBody(pending.toolName)) {
      lines.push(...this.registry.liveBody(info, this.ctx, review.bodyRows));
    }
    const lineWidth = Math.max(18, this.options.width - 4);
    if (task && pending.expanded) {
      for (const line of expandedTaskOutputLines(task)) {
        lines.push(...toolOutputCell(truncateToWidth(line, lineWidth), this.ctx));
      }
    } else if (pending.expanded && pending.backgroundable && !pending.subagentId) {
      for (const line of pending.output.display(LIVE_TOOL_OUTPUT_LINES)) {
        lines.push(...toolOutputCell(truncateToWidth(line, lineWidth), this.ctx));
      }
    }
    return this.disclosureLines(lines, pending.expanded, review.selectedId === pending.id);
  }

  private commitTool(
    id: string,
    pending: PendingTool | undefined,
    result: ToolResultMessage,
  ): string[] {
    this.pendingTools.delete(id);
    const info: ToolRenderInfo = {
      toolName: pending?.toolName ?? result.toolName,
      args: pending?.args ?? {},
      result,
    };
    const task = this.taskFor(info.args);
    if (task) info.task = { command: task.command, ...(task.exitShown ? { exitShown: true } : {}) };
    this.view.lastTool = info;
    if (this.registry.omitted(info)) return [];
    const lines = this.registry.render(info, this.ctx);
    const expanded =
      pending &&
      (this.registry.supportsLiveExpansion(pending.toolName) ||
        this.registry.hasLiveBody(pending.toolName))
        ? pending.expanded
        : undefined;
    this.pushTool(id, info, lines, expanded);
    return lines;
  }

  // A started foreground call that has not ended. Rows a background task or
  // subagent keeps open, and calls that never started, hold nothing back.
  private isRunningCall(pending: PendingTool): boolean {
    return (
      pending.running === true &&
      pending.startedAt !== undefined &&
      pending.settled === undefined &&
      pending.taskId === undefined &&
      pending.subagentId === undefined
    );
  }

  private hasRunningCallBefore(id: string): boolean {
    for (const pending of this.pendingTools.values()) {
      if (pending.id === id) return false;
      if (this.isRunningCall(pending)) return true;
    }
    return false;
  }

  // Commits settled calls from the front, stopping at the first still running;
  // `all` commits every one (the turn is over and nothing can end before them).
  private commitSettledTools(all = false): string[] {
    const lines: string[] = [];
    for (const pending of [...this.pendingTools.values()]) {
      if (!all && this.isRunningCall(pending)) break;
      if (pending.settled) lines.push(...this.commitTool(pending.id, pending, pending.settled));
    }
    return lines;
  }

  private isPendingActivity(pending: PendingTool): boolean {
    return (
      (pending.running === true &&
        (pending.taskId !== undefined ||
          pending.backgroundable === true ||
          this.registry.supportsLiveExpansion(pending.toolName))) ||
      this.registry.hasLiveBody(pending.toolName)
    );
  }

  // A running foreground call the user may move to the background: past the hint
  // delay, not awaiting approval, and in the main conversation (a side conversation
  // has no runtime of its own to take it).
  private canMoveToBackground(pending: PendingTool): boolean {
    return (
      pending.backgroundable === true &&
      pending.running === true &&
      pending.taskId === undefined &&
      pending.subagentId === undefined &&
      this.activeSource === "main" &&
      this.options.callbacks.onBackgroundTools !== undefined &&
      Date.now() - (pending.startedAt ?? Date.now()) >= BACKGROUND_HINT_MS &&
      !this.approvals.some((item) => item.request.toolCallId === pending.id)
    );
  }

  private backgroundCandidates(): string[] {
    return [...this.pendingTools.values()]
      .filter((pending) => this.canMoveToBackground(pending))
      .map((pending) => pending.id);
  }

  private selectedBackgroundCandidate(): string | undefined {
    if (this.mode !== "activity") return undefined;
    const node = this.activityNodes().find((candidate) => candidate.id === this.activitySelection);
    return node && "pending" in node && this.canMoveToBackground(node.pending)
      ? node.pending.id
      : undefined;
  }

  private streamingRows(): string[] {
    if (!this.streaming) return [];
    const height = this.options.height ?? 24;
    const cached = this.streamingCache;
    if (
      cached?.text === this.streaming &&
      cached.width === this.options.width &&
      cached.height === height
    ) {
      return cached.rows;
    }
    const maxChars = Math.max(
      MIN_STREAMING_PREVIEW_CHARS,
      Math.min(MAX_STREAMING_PREVIEW_CHARS, this.options.width * height * STREAMING_VIEWPORTS),
    );
    // Fullscreen draws only what will not be rewritten (see streaming-text.ts).
    const text = this.options.fullscreen
      ? settledStreamingText(stripCitationMarkup(this.streaming))
      : stripCitationMarkup(this.streaming);
    const preview = streamingMarkdownPreview(text, maxChars);
    // A settled text that stops mid-line ends in a table row still being written.
    const partialLastLine = this.options.fullscreen === true && !text.endsWith("\n");
    const rows = text.trim()
      ? this.toTerminalRows(agentCell(preview.text, this.ctx, { partialLastLine }))
      : [];
    this.streamingCache = {
      text: this.streaming,
      width: this.options.width,
      height,
      rows,
    };
    return rows;
  }

  // Subagents running in the main conversation: a foreground call under its tool
  // call's id, background work under its subagent id.
  private runningSubagents(): RunningSubagent[] {
    const items: RunningSubagent[] = [];
    const seen = new Set<string>();
    for (const pending of this.main.pendingTools.values()) {
      if (!SUBAGENT_TOOL_NAMES.has(pending.toolName) || !pending.running || pending.settled)
        continue;
      const live = pending.subagentId
        ? this.backgroundSubagents.get(pending.subagentId)
        : undefined;
      if (pending.subagentId ? !live || live.ended : pending.startedAt === undefined) continue;
      const id = pending.subagentId ?? pending.id;
      const progress = (live?.progress ?? pending.progress) as SubagentProgressState | undefined;
      seen.add(id);
      items.push({
        id,
        description:
          progress?.description ??
          firstStringArg(pending.args, ["description", "query", "question", "prompt"]) ??
          pending.toolName,
        prompt: firstStringArg(pending.args, ["prompt", "query", "question"]),
        startedAt: pending.startedAt ?? live?.startedAt ?? Date.now(),
        background: pending.subagentId !== undefined,
        progress,
      });
    }
    for (const [id, live] of this.backgroundSubagents) {
      if (live.ended || seen.has(id)) continue;
      items.push({
        id,
        description: live.progress?.description ?? live.description ?? "subagent",
        prompt: live.resumed?.prompt,
        startedAt: live.startedAt,
        background: true,
        progress: live.progress,
      });
    }
    return items;
  }

  private runningShells(): RunningShell[] {
    return [...this.backgroundTasks.values()]
      .filter((task) => !task.exit)
      .map((task) => ({
        id: task.taskId,
        command: task.command,
        startedAt: task.startedAt,
        lines: task.partial ? [...task.tail, task.partial] : task.tail,
      }));
  }

  // Subagents and background shells keep the spinner turning even while the agent is idle.
  get hasRunningWork(): boolean {
    return (
      this.itemWindow !== undefined ||
      this.runningSubagents().length > 0 ||
      this.runningShells().length > 0
    );
  }

  private tasksTabs(): TasksTab[] {
    return [
      ...(this.runningSubagents().length > 0 ? (["subagents"] as const) : []),
      ...(this.runningShells().length > 0 ? (["shells"] as const) : []),
      ...(this.workerHistory.size ? (["history"] as const) : []),
    ];
  }

  private tasksList(): { id: string }[] {
    if (this.tasksTab === "history") return [...this.workerHistory.values()];
    return this.tasksTab === "subagents" ? this.runningSubagents() : this.runningShells();
  }

  private settleTasks(): void {
    if (this.mode !== "tasks") return;
    const tabs = this.tasksTabs();
    if (tabs.length === 0) {
      this.mode = "composing";
      return;
    }
    if (!tabs.includes(this.tasksTab)) {
      this.tasksTab = tabs[0] as TasksTab;
      this.tasksSelected = 0;
    }
    this.tasksSelected = Math.max(0, Math.min(this.tasksSelected, this.tasksList().length - 1));
  }

  private openTasks(): boolean {
    if (this.activeSource !== "main" || this.itemWindow) return false;
    const tabs = this.tasksTabs();
    if (tabs.length === 0) return false;
    this.tasksTab = tabs[0] as TasksTab;
    this.tasksSelected = 0;
    this.stopArmedFor = undefined;
    this.mode = "tasks";
    return true;
  }

  private tasksPanel(width: number): string[] {
    const subagents =
      this.tasksTab === "history" ? [...this.workerHistory.values()] : this.runningSubagents();
    const shells = this.runningShells();
    return panelBox(
      this.tasksTabs(),
      this.tasksTab,
      panelEntries(
        this.tasksTab,
        subagents,
        shells,
        this.spinner.frameIndex,
        this.registry,
        this.ctx,
      ),
      this.tasksSelected,
      this.stopArmedFor,
      this.tasksTab !== "history" && this.options.callbacks.onStopBackground !== undefined,
      width,
      this.ctx,
    );
  }

  // Keys while the panel holds the composer's place. False passes the key on to the
  // composer, which the panel has given back.
  private handleTasksKey(key: Key): boolean {
    const list = this.tasksList();
    const selected = list[this.tasksSelected];
    const armed = this.stopArmedFor;
    this.stopArmedFor = undefined;
    switch (key.name) {
      case "up":
        if (this.tasksSelected === 0) this.mode = "composing";
        else this.tasksSelected--;
        return true;
      case "down":
        this.tasksSelected = Math.min(list.length - 1, this.tasksSelected + 1);
        return true;
      case "left":
      case "right": {
        const tabs = this.tasksTabs();
        if (tabs.length > 1) {
          const next = tabs.indexOf(this.tasksTab) + (key.name === "right" ? 1 : -1);
          this.tasksTab = tabs[(next + tabs.length) % tabs.length] as TasksTab;
          this.tasksSelected = 0;
        }
        return true;
      }
      case "return":
        if (selected)
          this.openItemWindow(this.tasksTab === "shells" ? "shell" : "subagent", selected.id);
        return true;
      case "escape":
        this.mode = "composing";
        return true;
      default:
        if (key.text === "x" && !key.ctrl && !key.alt) {
          if (this.tasksTab === "history" || !selected || !this.options.callbacks.onStopBackground)
            return true;
          if (armed === selected.id) this.options.callbacks.onStopBackground(selected.id);
          else this.stopArmedFor = selected.id;
          return true;
        }
        if (key.ctrl || key.alt || !key.text) return true;
        this.mode = "composing";
        return false;
    }
  }

  private openItemWindow(kind: "subagent" | "shell", id: string): void {
    this.stopArmedFor = undefined;
    if (kind === "shell") {
      const task = this.backgroundTasks.get(id);
      if (!task) return;
      this.itemWindow = { kind, id, synced: 0, scroll: 0, description: task.command, ended: false };
      this.windowTask = task;
      this.mode = "composing";
      return;
    }
    const item =
      this.workerHistory.get(id) ??
      this.runningSubagents().find((candidate) => candidate.id === id);
    if (!item) return;
    const view = conversationView(
      { cwd: this.main.footerData.cwd, model: "" },
      this.main.thinkingLevels,
    );
    view.running = true;
    view.runStartedAt = item.startedAt;
    const prompt = item.prompt;
    if (prompt)
      view.transcript.push({ kind: "lines", ...this.drawn((ctx) => briefRows(prompt, ctx)) });
    this.itemWindow = {
      kind,
      id,
      view,
      synced: 0,
      scroll: 0,
      description: item.description,
      ...(item.progress ? { progress: item.progress } : {}),
      ended: false,
    };
    this.mode = "composing";
  }

  // The subagent's last progress can land in the same tick it ends, before any repaint.
  private endItemWindow(
    progress: SubagentProgressState | undefined,
    outcome: NonNullable<ItemWindow["outcome"]>,
  ): void {
    const window = this.itemWindow;
    if (!window) return;
    if (progress) window.progress = progress;
    window.outcome = outcome;
  }

  // Back to the panel with the item still selected, or to the conversation if nothing runs.
  private closeItemWindow(): void {
    const window = this.itemWindow;
    this.itemWindow = undefined;
    this.windowTask = undefined;
    this.stopArmedFor = undefined;
    if (!window || !this.openTasks()) return;
    const tab: TasksTab = this.workerHistory.has(window.id)
      ? "history"
      : window.kind === "subagent"
        ? "subagents"
        : "shells";
    if (this.tasksTabs().includes(tab)) this.tasksTab = tab;
    const index = this.tasksList().findIndex((item) => item.id === window.id);
    this.tasksSelected = Math.max(0, index);
  }

  // Replays what the subagent has done since the last frame into its window's
  // conversation, so the window draws with the ordinary renderers.
  private syncSubagentWindow(window: ItemWindow): void {
    const view = window.view;
    if (!view) return;
    const running = this.runningSubagents();
    const item = running.find((candidate) => candidate.id === window.id);
    if (item?.progress) window.progress = item.progress;
    window.ended = !item;
    const progress = window.progress;
    const messages = progress?.messages ?? [];
    const previous = this.eventView;
    this.eventView = view;
    try {
      for (; window.synced < messages.length; window.synced++) {
        const message = messages[window.synced];
        if (!message) continue;
        if (message.role === "user") {
          if (progress?.fromUser?.includes(window.synced)) {
            this.handleConversationEvent({ type: "message_end", message });
            continue;
          }
          const text = message.content
            .filter((block) => block.type === "text")
            .map((block) => block.text)
            .join("");
          if (text) this.pushTranscript({ kind: "user", text, note: "from mu" });
        } else if (message.role === "assistant") {
          this.handleConversationEvent({ type: "message_end", message });
          for (const block of message.content) {
            if (block.type !== "toolCall") continue;
            this.handleConversationEvent({
              type: "tool_execution_start",
              toolCallId: block.id,
              toolName: block.name,
              args: block.arguments,
            });
          }
        } else if (message.role === "toolResult") {
          this.handleConversationEvent({
            type: "tool_execution_end",
            toolCallId: message.toolCallId,
            result: message,
          });
        }
      }
      const last = messages.at(-1);
      const answer = progress?.answer ?? "";
      const said =
        last?.role === "assistant"
          ? last.content
              .filter((block) => block.type === "text")
              .map((block) => block.text)
              .join("")
          : undefined;
      const streaming = !window.ended && answer.trim() && said !== answer ? answer : undefined;
      if (view.streaming !== streaming) {
        view.streaming = streaming;
        view.streamingCache = undefined;
      }
      view.running = !window.ended;
      if (window.ended) {
        view.pendingTools.clear();
        view.pendingInputs = [];
      }
      const siblings = running.length > 1 && !window.ended;
      view.footerData = {
        cwd: this.main.footerData.cwd,
        model: progress
          ? `${progress.model} ${GLYPHS.separator} ${progress.thinkingLevel}`
          : "subagent",
        side: [
          ...(this.mainStatus ? [`main ${this.mainStatus}`] : []),
          ...(siblings ? ["ctrl+←/→ subagents"] : []),
          "esc back",
        ],
      };
    } finally {
      this.eventView = previous;
    }
  }

  private windowTitleParts(window: ItemWindow): { description: string; meta: string } {
    const running = this.runningSubagents();
    const index = running.findIndex((item) => item.id === window.id);
    const position =
      index === -1 ? "" : `${GLYPHS.separator} ${index + 1} of ${running.length} running`;
    const background = running[index]?.background ? ` ${GLYPHS.separator} background` : "";
    const state = window.ended ? `${GLYPHS.separator} ${window.outcome ?? "done"}` : "";
    const meta = [position, background.trim(), state].filter(Boolean).join(" ");
    return { description: sanitizeUntrusted(window.description), meta };
  }

  private windowTitle(window: ItemWindow): string {
    const { depth } = this.ctx;
    const { description, meta } = this.windowTitleParts(window);
    return `${styleText(description, { task: true }, depth)}${
      meta ? styleText(` ${meta}`, { dim: true }, depth) : ""
    }`;
  }

  private windowFrame(window: ItemWindow): RenderFrame {
    const height = this.options.height ?? 24;
    const { depth, width } = this.ctx;
    const dim = (text: string) => styleText(text, { dim: true }, depth);
    let head: string[] = [];
    let body: string[];
    let managed: string[];
    if (window.kind === "subagent") {
      this.syncSubagentWindow(window);
      managed = this.fitToViewport(this.toTerminalRows(this.renderManaged()));
      body = this.transcriptRows();
    } else {
      const task = this.windowTask;
      const exit = task?.exit;
      const elapsed = formatDuration(Date.now() - (task?.startedAt ?? Date.now()));
      const state = !exit
        ? `running ${elapsed}`
        : `${exit.status === "killed" ? "killed" : `exit ${exit.exitCode ?? "?"}`} ${GLYPHS.separator} ${elapsed}`;
      head = [shellWindowTitle(window.description, state, width, this.ctx)];
      body = shellLogRows(task ? taskOutputLines(task) : [], width);
      const keys = [
        ...(!exit && this.options.callbacks.onStopBackground
          ? [this.stopArmedFor === window.id ? "x again to stop" : "x stop"]
          : []),
        "esc back",
      ].join(` ${GLYPHS.separator} `);
      managed = [
        composerBox([], width, depth)[1] as string,
        MARGIN + dim(keys),
        ...footer({ ...this.main.footerData, running: this.runningCounts() }, width, depth),
      ];
    }
    const limit = Math.max(1, height - managed.length - head.length);
    window.scroll = Math.max(0, Math.min(window.scroll, body.length - limit));
    const end = body.length - window.scroll;
    const rows = body.slice(Math.max(0, end - limit), end);
    if (window.scroll > 0 && rows.length > 0) {
      rows[rows.length - 1] =
        MARGIN + dim(`↓ ${window.scroll} newer ${window.kind === "shell" ? "lines" : "rows"}`);
    }
    return { transcript: [...head, ...rows], managed, dirtyFrom: 0, alternate: true };
  }

  private canMessageWorker(window: ItemWindow): boolean {
    return (
      !!this.options.callbacks.onMessageSubagent &&
      (!window.ended || this.workerHistory.has(window.id))
    );
  }

  // Keys while a subagent's or shell's window is open (approvals are answered first).
  private handleWindowKey(key: Key): void {
    const window = this.itemWindow;
    if (!window) return;
    const editor = window.view?.editor;
    const empty = !editor || editor.isEmpty;
    const armed = this.stopArmedFor;
    this.stopArmedFor = undefined;
    const page = Math.max(1, (this.options.height ?? 24) - 8);
    if (key.ctrl && (key.name === "left" || key.name === "right")) {
      if (window.kind !== "subagent") return;
      const running = this.runningSubagents();
      if (running.length === 0) return;
      const index = running.findIndex((item) => item.id === window.id);
      const next =
        running[
          index === -1
            ? 0
            : (index + (key.name === "right" ? 1 : -1) + running.length) % running.length
        ];
      if (next && next.id !== window.id) this.openItemWindow("subagent", next.id);
      return;
    }
    if (key.ctrl && key.name === "c") {
      if (!empty) editor?.setText("");
      else {
        this.itemWindow = undefined;
        this.windowTask = undefined;
        this.mode = "composing";
      }
      return;
    }
    switch (key.name) {
      case "escape":
        if (!empty) editor?.setText("");
        else this.closeItemWindow();
        return;
      case "pageup":
        window.scroll += page;
        return;
      case "pagedown":
        window.scroll = Math.max(0, window.scroll - page);
        return;
      case "end":
        if (empty) window.scroll = 0;
        else editor?.move("end");
        return;
      case "up":
      case "down":
        if (empty) {
          window.scroll = Math.max(0, window.scroll + (key.name === "up" ? 1 : -1));
        } else editor?.move(key.name);
        return;
    }
    if (window.kind === "shell") {
      if (key.text !== "x" || key.ctrl || key.alt || !this.options.callbacks.onStopBackground)
        return;
      if (this.windowTask?.exit) return;
      if (armed === window.id) this.options.callbacks.onStopBackground(window.id);
      else this.stopArmedFor = window.id;
      return;
    }
    if (!editor || !this.canMessageWorker(window)) return;
    if (key.name === "return") {
      if (key.shift || key.ctrl || key.alt) {
        editor.newline();
        return;
      }
      const text = editor.submit();
      if (text.trim().length === 0) return;
      const view = window.view as ConversationView;
      if (this.options.callbacks.onMessageSubagent?.(window.id, text)) {
        view.pendingInputs.push({ kind: "steer", text });
        window.scroll = 0;
        return;
      }
      const previous = this.eventView;
      this.eventView = view;
      this.pushTranscript({
        kind: "lines",
        ...this.drawn((ctx) =>
          errorCell("not delivered: the subagent is not taking messages right now", ctx),
        ),
      });
      this.eventView = previous;
      return;
    }
    if (key.ctrl && key.name === "j") editor.newline();
    else if (key.name === "backspace") editor.backspace();
    else if (key.name === "left" || key.name === "right" || key.name === "home")
      editor.move(key.name);
    else if (key.name === "space") editor.insert(" ");
    else if (key.text && !key.ctrl && !key.alt) editor.insert(key.text);
  }

  private runningCounts(): { subagents: number; shells: number } {
    return { subagents: this.runningSubagents().length, shells: this.runningShells().length };
  }

  // Where a call handed its work to the background: one quiet row. The work itself
  // is listed in the panel until it ends, when its ordinary row commits.
  private pushBackgroundRow(pending: PendingTool): void {
    const { depth } = this.ctx;
    const args = pending.args as { run_in_background?: unknown };
    const started =
      args.run_in_background === true ||
      (pending.subagentId !== undefined && !pending.backgroundable);
    const verb = styleText(
      started ? "started" : "moved",
      {
        bold: true,
        ...(pending.taskId ? { toolExec: true } : {}),
      },
      depth,
    );
    const subject = pending.taskId
      ? styleText(
          sanitizeUntrusted((firstStringArg(pending.args, ["command"]) ?? "").split("\n")[0] ?? ""),
          { code: true },
          depth,
        )
      : styleText(
          sanitizeUntrusted(
            (pending.progress as SubagentProgressState | undefined)?.description ??
              firstStringArg(pending.args, ["description", "query", "question"]) ??
              pending.toolName,
          ),
          { task: true },
          depth,
        );
    const where = styleText(
      started ? ` ${GLYPHS.separator} background` : " to the background",
      { dim: true },
      depth,
    );
    const text = `${MARGIN}${INDENT}${verb} ${subject}${where}`;
    this.pushTranscript({
      kind: "lines",
      lines: [truncateToWidth(text, this.options.width)],
      render: (width) => [truncateToWidth(text, width)],
      tool: true,
      owner: pending.id,
    });
  }

  // The running background call a `started` row stands for, while review shows it there.
  private ownedPending(item: TranscriptItem): PendingTool | undefined {
    if (this.mode !== "activity" || item.kind !== "lines" || item.owner === undefined) {
      return undefined;
    }
    const pending = this.pendingTools.get(item.owner);
    return pending && this.isPendingActivity(pending) ? pending : undefined;
  }

  private ownsStartedRow(pending: PendingTool): boolean {
    return (
      this.mode === "activity" &&
      this.transcript.some((item) => item.kind === "lines" && item.owner === pending.id)
    );
  }

  private stoppableBackground(): string | undefined {
    if (this.mode !== "activity") return undefined;
    const node = this.activityNodes().find((candidate) => candidate.id === this.activitySelection);
    const pending = node && "pending" in node ? node.pending : undefined;
    if (pending?.subagentId) {
      const live = this.backgroundSubagents.get(pending.subagentId);
      return live && !live.ended ? pending.subagentId : undefined;
    }
    if (pending?.taskId) {
      const task = this.backgroundTasks.get(pending.taskId);
      return task && !task.exit ? pending.taskId : undefined;
    }
    return undefined;
  }

  private subagentOwner(subagentId: string): PendingTool | undefined {
    return [...this.pendingTools.values()].find((candidate) => candidate.subagentId === subagentId);
  }

  // An attachment replays a running subagent after the transcript already
  // holds its completed start row; that row becomes live again.
  private adoptRestoredSubagentOwner(subagentId: string): void {
    if (this.subagentOwner(subagentId)) return;
    const owns = (info: ToolRenderInfo) =>
      backgroundSubagentDetails(info.result?.details)?.subagentId === subagentId;
    for (let index = this.transcript.length - 1; index >= 0; index--) {
      const item = this.transcript[index];
      let tool: { id: string; info: ToolRenderInfo; expanded: boolean } | undefined;
      if (item?.kind === "tool" && owns(item.info)) {
        this.transcript.splice(index, 1);
        tool = item;
      } else if (item?.kind === "activity") {
        const toolIndex = item.tools.findIndex((candidate) => owns(candidate.info));
        if (toolIndex === -1) continue;
        [tool] = item.tools.splice(toolIndex, 1);
        if (item.tools.length === 0) this.transcript.splice(index, 1);
      } else continue;
      if (!tool) return;
      this.pendingTools.set(tool.id, {
        id: tool.id,
        ...tool.info,
        running: true,
        expanded: tool.expanded,
        output: new LiveToolOutput(),
        subagentId,
        startedAt: Date.now(),
      });
      this.transcriptVersion++;
      this.transcriptCache = undefined;
      return;
    }
  }

  // A resumed transcript shows a background subagent's start row with the
  // result its completion record carried, as the live view had shown it.
  private restoreSubagentResult(details: unknown): void {
    if (typeof details !== "object" || details === null) return;
    const record = details as {
      type?: unknown;
      toolCallId?: unknown;
      status?: unknown;
      content?: unknown;
      result?: unknown;
    };
    if (
      record.type !== "subagent-background-result" ||
      typeof record.toolCallId !== "string" ||
      !Array.isArray(record.content)
    ) {
      return;
    }
    const upgrade = (info: ToolRenderInfo): ToolRenderInfo | undefined =>
      info.result && backgroundSubagentDetails(info.result.details)
        ? {
            ...info,
            result: {
              ...info.result,
              content: record.content as NonNullable<ToolRenderInfo["result"]>["content"],
              isError: record.status !== "done",
              ...(record.result !== undefined ? { details: record.result } : {}),
            },
          }
        : undefined;
    for (const item of this.transcript) {
      if (item.kind === "tool" && item.id === record.toolCallId) {
        const info = upgrade(item.info);
        if (!info) return;
        item.info = info;
        delete item.rendered;
      } else if (item.kind === "activity") {
        const tool = item.tools.find((candidate) => candidate.id === record.toolCallId);
        const info = tool && upgrade(tool.info);
        if (!tool || !info) continue;
        tool.info = info;
        delete tool.rendered;
      } else continue;
      this.transcriptVersion++;
      this.transcriptCache = undefined;
      return;
    }
  }

  private completeBackgroundSubagent(subagentId: string): string[] | undefined {
    const event = this.backgroundSubagents.get(subagentId)?.ended;
    const owner = this.subagentOwner(subagentId);
    if (!event) return undefined;
    if (!owner?.result) {
      if (this.backgroundSubagents.get(subagentId)?.resumed)
        this.backgroundSubagents.delete(subagentId);
      return undefined;
    }
    this.backgroundSubagents.delete(subagentId);
    this.pendingTools.delete(owner.id);
    const info: ToolRenderInfo = {
      toolName: owner.toolName,
      args: owner.args,
      result: {
        ...owner.result,
        content: event.content,
        isError: event.status !== "done",
        ...(event.details !== undefined ? { details: event.details } : {}),
      },
    };
    const lines = this.registry.render(info, this.ctx);
    this.pushTool(owner.id, info, lines, owner.expanded ? true : undefined);
    return lines;
  }

  private adoptRestoredBackgroundOwner(taskId: string, command: string): void {
    const pending = [...this.pendingTools.values()];
    if (pending.some((candidate) => candidate.taskId === taskId)) return;
    // Task ids restart with each process, so a resumed row can carry the id of a
    // task that died with the old one. A call still running this command owns it.
    if (
      pending.some(
        (candidate) =>
          candidate.taskId === undefined &&
          (candidate.args as { command?: unknown }).command === command,
      )
    ) {
      return;
    }
    for (let index = this.transcript.length - 1; index >= 0; index--) {
      const item = this.transcript[index];
      if (item?.kind === "tool") {
        if (backgroundTaskDetails(item.info.result?.details)?.taskId !== taskId) continue;
        this.transcript.splice(index, 1);
        this.pendingTools.set(item.id, {
          id: item.id,
          ...item.info,
          running: true,
          expanded: item.expanded,
          output: new LiveToolOutput(),
          taskId,
          startedAt: Date.now(),
        });
        this.transcriptVersion++;
        this.transcriptCache = undefined;
        return;
      }
      if (item?.kind !== "activity") continue;
      const toolIndex = item.tools.findIndex(
        (tool) => backgroundTaskDetails(tool.info.result?.details)?.taskId === taskId,
      );
      if (toolIndex === -1) continue;
      const [tool] = item.tools.splice(toolIndex, 1);
      if (!tool) return;
      if (item.tools.length === 0) this.transcript.splice(index, 1);
      this.pendingTools.set(tool.id, {
        id: tool.id,
        ...tool.info,
        running: true,
        expanded: tool.expanded,
        output: new LiveToolOutput(),
        taskId,
        startedAt: Date.now(),
      });
      this.transcriptVersion++;
      this.transcriptCache = undefined;
      return;
    }
  }

  private completeBackgroundTask(taskId: string): string[] | undefined {
    const task = this.backgroundTasks.get(taskId);
    const event = task?.exit;
    const owner = [...this.pendingTools.values()].find((candidate) => candidate.taskId === taskId);
    if (!task || !event || !owner?.result) return undefined;
    this.backgroundTasks.delete(taskId);
    this.exitRowsShown.add(taskId);
    this.pendingTools.delete(owner.id);
    const info: ToolRenderInfo = {
      toolName: owner.toolName,
      args: owner.args,
      result: {
        ...owner.result,
        content: [{ type: "text", text: taskOutputText(task) }],
        isError: event.status === "killed" || event.exitCode !== 0,
        details: {
          ...(typeof owner.result.details === "object" && owner.result.details !== null
            ? owner.result.details
            : {}),
          exitCode: event.exitCode,
          durationMs: Date.now() - task.startedAt,
          ...(event.status === "killed" ? { killed: true } : {}),
        },
      },
    };
    const lines = this.registry.render(info, this.ctx);
    this.pushTool(owner.id, info, lines, owner.expanded ? true : undefined);
    return lines;
  }

  private taskFor(
    args: unknown,
  ): { command: string; startedAt?: number; exitShown?: true } | undefined {
    const id =
      typeof args === "object" && args !== null
        ? (args as Record<string, unknown>).taskId
        : undefined;
    if (typeof id !== "string") return undefined;
    const live = this.backgroundTasks.get(id);
    if (live) return { command: live.command, startedAt: live.startedAt };
    const command = this.taskCommands.get(id);
    if (command === undefined) return undefined;
    return this.exitRowsShown.has(id) ? { command, exitShown: true } : { command };
  }

  private pushTool(
    id: string,
    info: ToolRenderInfo,
    renderedLines?: string[],
    expandedOverride?: boolean,
  ): void {
    const started = info.result?.details as { taskId?: unknown; command?: unknown } | undefined;
    if (typeof started?.taskId === "string" && typeof started.command === "string") {
      this.taskCommands.set(started.taskId, started.command);
    }
    const task = this.taskFor(info.args);
    if (task) info.task = { command: task.command };
    const location = info.result ? this.registry.location(info) : undefined;
    if (location) this.footerData = { ...this.footerData, cwd: location };
    const activityKind = this.registry.activityKind(info);
    const expanded = expandedOverride ?? this.registry.expandedByDefault(info);
    if (!activityKind) {
      this.pushTranscript({
        kind: "tool",
        id,
        info,
        expanded,
        ...(renderedLines && !expanded
          ? {
              rendered: {
                width: this.options.width,
                expanded: false,
                superseded: false,
                lines: renderedLines,
              },
            }
          : {}),
      });
      return;
    }

    const tool: ActivityTool = {
      id,
      info,
      expanded,
      ...(renderedLines && !expanded
        ? {
            rendered: {
              width: this.options.width,
              expanded: false,
              lines: renderedLines,
            },
          }
        : {}),
    };
    const group = this.registry.activityGroup(info);
    const last = this.transcript.at(-1);
    const thinking =
      last?.kind === "assistant" &&
      !hasAssistantText(last.message) &&
      this.registry.groupsAcrossThinking(info)
        ? last
        : undefined;
    const previous = thinking ? this.transcript.at(-2) : last;
    if (
      previous?.kind === "activity" &&
      previous.activityKind === activityKind &&
      previous.group === group
    ) {
      if (thinking) {
        this.transcript.splice(this.transcript.indexOf(thinking), 1);
        tool.thinking = thinking.message;
      }
      previous.tools.push(tool);
      // A call opened while it ran stays in view: its group opens around it.
      if (tool.expanded || (previous.tools.length === 2 && previous.tools[0]?.expanded)) {
        previous.expanded = true;
      }
      this.transcriptChangedFrom(this.transcript.lastIndexOf(previous));
      return;
    }
    this.pushTranscript({
      kind: "activity",
      id: `activity:${id}`,
      activityKind,
      ...(group ? { group } : {}),
      tools: [tool],
      expanded: false,
    });
  }

  private disclosureLines(lines: string[], expanded: boolean, selected: boolean): string[] {
    if (lines.length === 0) return [];
    const marker = styleText(
      selected ? GLYPHS.pointer : expanded ? "⌄" : "›",
      {
        ...(selected ? { accent: true, bold: true } : { dim: true }),
      },
      this.options.depth,
    );
    const [first = "", ...rest] = lines;
    const body = first.startsWith(MARGIN) ? first.slice(MARGIN.length) : first;
    // The marker takes the place of the header's indent.
    const content = stripAnsi(body).startsWith(INDENT)
      ? body.slice(rawOffsetAtVisible(body, INDENT.length))
      : body;
    return [`${MARGIN}${marker} ${content}`, ...rest];
  }

  private activitySummary(item: Extract<TranscriptItem, { kind: "activity" }>): string {
    return this.registry.activitySummary(
      item.tools.map((tool) => tool.info),
      this.options.depth,
      Math.max(1, this.options.width - MARGIN.length - 2),
    );
  }

  private renderActivityTool(
    tool: ActivityTool,
    selected: boolean,
    reveal = false,
    width = this.options.width,
    quiet = false,
  ): string[] {
    const expanded = reveal || tool.expanded;
    if (tool.rendered?.width !== width || tool.rendered.expanded !== expanded) {
      tool.rendered = {
        width,
        expanded,
        lines: this.registry.render({ ...tool.info, expanded }, { ...this.ctx, width }),
      };
    }
    const lines = [...tool.rendered.lines];
    if (lines[0] !== undefined) {
      const diff = (tool.info.result?.details as { diff?: CheckpointDiffFile } | undefined)?.diff;
      if (diff) lines[0] += ` ${diffLineCounts(diff, this.options.depth)}`;
      if (quiet) lines[0] = styleUncolored(lines[0], { dim: true }, this.options.depth);
    }
    return [
      ...this.disclosureLines(expanded ? lines : lines.slice(0, 1), expanded, selected),
      ...(expanded ? this.resultImageRows(tool.info) : []),
    ];
  }

  // An image drawn in cells under what it belongs to, where the view draws images.
  private imageRows(image: { data: string; mimeType: string }): string[] {
    const indent = MARGIN + INDENT;
    const rows = inlineImageRows(
      image,
      this.options.width - indent.length - 2,
      Math.max(6, Math.min(30, Math.floor((this.options.height ?? 24) * 0.6))),
    );
    return rows ? ["", ...rows.map((row) => indent + row)] : [];
  }

  private resultImageRows(info: ToolRenderInfo): string[] {
    const content = info.result?.content ?? [];
    return content.flatMap((block) => (block.type === "image" ? this.imageRows(block) : []));
  }

  private renderActivity(
    item: Extract<TranscriptItem, { kind: "activity" }>,
    selectedId?: string,
    revealAll = false,
  ): string[] {
    const { width, depth } = this.options;
    const step = item.activityKind === "step";
    if (item.tools.length === 1) {
      const tool = item.tools[0] as ActivityTool;
      return this.renderActivityTool(tool, selectedId === tool.id, revealAll, width, step);
    }
    const expanded = revealAll || item.expanded;
    const marker = styleText(
      selectedId === item.id ? GLYPHS.pointer : expanded ? "⌄" : "›",
      {
        ...(selectedId === item.id ? { accent: true, bold: true } : { dim: true }),
      },
      depth,
    );
    const text = this.activitySummary(item);
    const summary = `${MARGIN}${marker} ${step ? styleUncolored(text, { dim: true }, depth) : styleText(text, { bold: true }, depth)}`;
    if (!expanded) return [summary];
    // Children step in two columns under the group, so they read as its body.
    const childWidth = Math.max(20, width - 2);
    return [
      summary,
      ...item.tools.flatMap((tool) => [
        ...(tool.thinking ? this.assistantRows(tool.thinking, { revealAll, inert: true }) : []),
        ...this.underGroup(
          this.renderActivityTool(tool, selectedId === tool.id, revealAll, childWidth),
          true,
        ),
      ]),
    ];
  }

  // Steps rows in under the group above them. A row's own indent merges into
  // the group's; under a child header the body steps in again to align with the
  // child's text.
  private underGroup(lines: string[], header = false): string[] {
    const step = MARGIN + INDENT;
    return lines.map((line, index) => {
      const body = line.startsWith(MARGIN) ? line.slice(MARGIN.length) : line;
      if (header && index === 0) return step + body;
      const own = stripAnsi(body).startsWith(INDENT)
        ? body.slice(rawOffsetAtVisible(body, INDENT.length))
        : body;
      return header ? `${step}${INDENT}${own}` : step + own;
    });
  }

  private activityNodes(): ActivityNode[] {
    const nodes: ActivityNode[] = [];
    const placed = new Set<string>();
    for (const item of this.transcript) {
      const owned = this.ownedPending(item);
      if (owned) {
        nodes.push({ id: owned.id, pending: owned });
        placed.add(owned.id);
      }
      if (item.kind === "tool") nodes.push({ id: item.id, item });
      if (item.kind === "assistant" && this.showThinkingBlocks) {
        for (const index of this.expandableThinking(item)) {
          nodes.push({ id: `${this.assistantId(item)}:${index}`, item, thinking: index });
        }
      }
      if (item.kind !== "activity") continue;
      if (item.tools.length === 1) {
        const tool = item.tools[0] as ActivityTool;
        nodes.push({ id: tool.id, item, tool });
      } else {
        nodes.push({ id: item.id, item });
        if (item.expanded) {
          for (const tool of item.tools) nodes.push({ id: tool.id, item, tool });
        }
      }
    }
    if (this.showThinkingBlocks) {
      for (const { index, text } of this.view.streamingThinking) {
        if (thinkingExpandable(text, this.ctx, true)) {
          nodes.push({ id: `${LIVE_THINKING_ID}${index}`, liveThinking: index });
        }
      }
    }
    for (const pending of this.pendingTools.values()) {
      if (this.isPendingActivity(pending) && !placed.has(pending.id)) {
        nodes.push({ id: pending.id, pending });
      }
    }
    return nodes;
  }

  private pushTranscript(item: TranscriptItem): void {
    const at = this.transcript.push(item) - 1;
    const index = this.itemIndexes.get(this.view);
    // A plain append leaves measured rows and an in-progress find valid. A tool
    // that supersedes another one also changes an older row, so rebuild for it.
    if (
      index?.transcript === this.transcript &&
      index.length === at &&
      index.version === this.transcriptVersion &&
      !(item.kind === "tool" && this.registry.supersedes(item.info.toolName))
    ) {
      index.ids.push(this.itemId(item));
      if (item.kind === "user") index.users.push(at);
      index.length++;
      index.version++;
    }
    this.transcriptChangedFrom(at);
  }

  private transcriptChangedFrom(index: number): void {
    this.transcriptVersion++;
    const dirty = this.view.transcriptDirtyFrom;
    this.view.transcriptDirtyFrom = dirty === undefined ? index : Math.min(dirty, index);
    const selectable = this.view.selectableDirtyFrom;
    this.view.selectableDirtyFrom = selectable === undefined ? index : Math.min(selectable, index);
  }

  private clearPendingSubmissions(): void {
    const retained = this.transcript.filter(
      (item) => item.kind !== "user" || item.pending !== true,
    );
    if (retained.length === this.transcript.length) return;
    this.transcript = retained;
    this.transcriptVersion++;
    this.transcriptCache = undefined;
  }

  // Sends text to the main conversation as Enter in its composer does: at once, or
  // queued while a run is going. False when it was not taken.
  sendMessage(text: string): boolean {
    if (this.activeSource === "side") this.toggleSideConversation();
    return this.deliver(text);
  }

  private deliver(text: string, content?: UserContent[]): boolean {
    const { onFollowUp, onSteer } = this.options.callbacks;
    const kind = !this.running
      ? undefined
      : onFollowUp
        ? "follow-up"
        : onSteer
          ? "steer"
          : undefined;
    const accepted =
      kind === "follow-up"
        ? onFollowUp?.(text, content)
        : kind === "steer"
          ? onSteer?.(text, content)
          : this.submitUser(text, content);
    if (accepted === false) return false;
    if (this.running) this.pendingInputs.push({ kind: kind ?? "steer", text });
    return true;
  }

  private submitUser(text: string, content?: UserContent[]): boolean | undefined {
    const pending: TranscriptItem = { kind: "user", text, pending: true };
    this.pushTranscript(pending);
    try {
      const accepted = this.options.callbacks.onSubmit(text, content);
      if (accepted === false && pending.pending === true) this.removePendingSubmission(pending);
      return accepted === false ? false : undefined;
    } catch (error) {
      if (pending.pending === true) this.removePendingSubmission(pending);
      throw error;
    }
  }

  private removePendingSubmission(pending: TranscriptItem): void {
    const index = this.transcript.indexOf(pending);
    if (index === -1) return;
    this.transcript.splice(index, 1);
    this.transcriptVersion++;
    this.transcriptCache = undefined;
  }

  private assistantRows(
    message: AssistantMessage,
    options: {
      revealAll?: boolean;
      item?: Extract<TranscriptItem, { kind: "assistant" }>;
      selected?: number | undefined;
      inert?: boolean;
      // Filled with the rows each thinking block takes, for a click to find its block.
      thinking?: { index: number; start: number; end: number }[];
    } = {},
  ): string[] {
    const lines: string[] = [];
    let openBefore = false;
    for (const [index, block] of message.content.entries()) {
      if (block.type === "thinking" && block.thinking.trim()) {
        if (!this.thinkingInView) continue;
        if (openBefore) lines.push("");
        const expanded =
          (options.revealAll === true || options.item?.openThinking?.has(index) === true) &&
          thinkingExpandable(block.thinking, this.ctx);
        const start = lines.length;
        // In line with the calls it led to.
        lines.push(
          ...this.steppedIn(() =>
            thinkingCell(block.thinking, this.ctx, {
              expanded,
              selected: options.selected === index,
              ...(options.inert ? { inert: true } : {}),
            }),
          ),
        );
        options.thinking?.push({ index, start, end: lines.length });
        openBefore = expanded;
      } else if (block.type === "text" && block.text.trim()) {
        if (openBefore) lines.push("");
        lines.push(...this.toTerminalRows(agentCell(stripCitationMarkup(block.text), this.ctx)));
        openBefore = false;
      }
    }
    return lines;
  }

  private assistantId(item: TranscriptItem): string {
    let id = this.assistantIds.get(item);
    if (id === undefined) {
      id = `thinking-${++this.nextAssistantId}`;
      this.assistantIds.set(item, id);
    }
    return id;
  }

  private selectedThinking(
    item: TranscriptItem,
    selectedId: string | undefined,
  ): number | undefined {
    if (selectedId === undefined || !this.showThinkingBlocks) return undefined;
    const prefix = `${this.assistantId(item)}:`;
    return selectedId.startsWith(prefix) ? Number(selectedId.slice(prefix.length)) : undefined;
  }

  private expandableThinking(item: Extract<TranscriptItem, { kind: "assistant" }>): Set<number> {
    if (item.expandable?.width === this.options.width) return item.expandable.indexes;
    const indexes = new Set<number>();
    for (const [index, block] of item.message.content.entries()) {
      if (block.type === "thinking" && thinkingExpandable(block.thinking, this.ctx)) {
        indexes.add(index);
      }
    }
    item.expandable = { width: this.options.width, indexes };
    return indexes;
  }

  get showThinking(): boolean {
    return this.showThinkingBlocks;
  }

  // Committed thinking shows in inline review and in the fullscreen transcript; the
  // inline main view reads as its calls and speech, with live thinking the one row.
  private get thinkingInView(): boolean {
    return (
      this.showThinkingBlocks && (this.mode === "activity" || this.options.fullscreen === true)
    );
  }

  // Display only: the blocks stay in the transcript and in what the model is sent.
  setShowThinking(show: boolean): void {
    if (show === this.showThinkingBlocks) return;
    this.showThinkingBlocks = show;
    for (const view of [this.main, this.side]) {
      if (!view) continue;
      for (const item of view.transcript) {
        if (item.kind !== "assistant") continue;
        item.rendered = undefined;
        item.reviewRendered = undefined;
      }
      view.transcriptVersion++;
      view.transcriptCache = undefined;
      view.selectableCache = undefined;
    }
    if (!show && this.activitySelection?.startsWith("thinking-")) {
      this.activitySelection = this.activityNodes().at(-1)?.id;
    }
  }

  private toTerminalRows(lines: string[]): string[] {
    return terminalRows(lines, this.options.width);
  }

  private fitToViewport(lines: string[]): string[] {
    const limit = Math.max(1, (this.options.height ?? 24) - 1);
    if (lines.length <= limit) return lines;
    if (limit === 1) return lines.slice(-1);

    const cursor = lines.findIndex((line) => line.includes(BLOCK_CURSOR_ON));
    const pinnedStart = lines.lastIndexOf(
      composerBoxBottom(this.options.width, this.options.depth),
    );
    if (cursor >= 0 && pinnedStart > cursor) {
      const pinned = lines.slice(pinnedStart);
      const scrollLimit = limit - pinned.length;
      if (scrollLimit > 0) {
        let contentLimit = scrollLimit;
        let start = 0;
        let end = 0;
        let showAbove = false;
        let showBelow = false;

        for (let pass = 0; pass < 3; pass++) {
          const maxStart = Math.max(0, pinnedStart - contentLimit);
          start = Math.min(Math.max(0, cursor - Math.floor(contentLimit / 2)), maxStart);
          end = Math.min(pinnedStart, start + contentLimit);
          const wantsAbove = start > 0;
          const wantsBelow = end < pinnedStart;
          const markerLimit = Math.max(0, scrollLimit - 1);
          showAbove = wantsAbove && markerLimit > 0;
          showBelow = wantsBelow && markerLimit > (showAbove ? 1 : 0);
          contentLimit = scrollLimit - Number(showAbove) - Number(showBelow);
        }

        return [
          ...(showAbove
            ? [
                MARGIN +
                  styleText(`… ${start} rows above hidden`, { dim: true }, this.options.depth),
              ]
            : []),
          ...lines.slice(start, end),
          ...(showBelow
            ? [
                MARGIN +
                  styleText(
                    `… ${pinnedStart - end} rows below hidden`,
                    { dim: true },
                    this.options.depth,
                  ),
              ]
            : []),
          ...pinned,
        ];
      }
    }

    const hidden = lines.length - limit + 1;
    return [
      MARGIN + styleText(`… ${hidden} rows above hidden`, { dim: true }, this.options.depth),
      ...lines.slice(-(limit - 1)),
    ];
  }

  // Thinking opened while it streamed stays open, and selected, once committed.
  private adoptLiveThinking(item: Extract<TranscriptItem, { kind: "assistant" }>): void {
    const open = this.view.openLiveThinking;
    if (open.size > 0) item.openThinking = new Set(open);
    const selected = this.activitySelection;
    if (selected?.startsWith(LIVE_THINKING_ID)) {
      this.activitySelection = `${this.assistantId(item)}:${selected.slice(LIVE_THINKING_ID.length)}`;
    }
  }

  private toggleActivityNode(expanded?: boolean): void {
    const node = this.activityNodes().find((candidate) => candidate.id === this.activitySelection);
    if (!node) return;
    if ("liveThinking" in node) {
      const open = this.view.openLiveThinking;
      if (expanded ?? !open.has(node.liveThinking)) open.add(node.liveThinking);
      else open.delete(node.liveThinking);
      return;
    }
    if ("pending" in node) node.pending.expanded = expanded ?? !node.pending.expanded;
    else if (node.thinking !== undefined && node.item.kind === "assistant") {
      const open = node.item.openThinking ?? new Set<number>();
      node.item.openThinking = open;
      if (expanded ?? !open.has(node.thinking)) open.add(node.thinking);
      else open.delete(node.thinking);
      node.item.rendered = undefined;
      node.item.reviewRendered = undefined;
    } else if (node.tool) node.tool.expanded = expanded ?? !node.tool.expanded;
    else if (node.item.kind === "activity") {
      node.item.expanded = expanded ?? !node.item.expanded;
    } else if (node.item.kind === "tool") {
      node.item.expanded = expanded ?? !node.item.expanded;
    }
    // Only this item's rows change, so the review cache keeps every other block.
    const selectable = this.view.selectableCache;
    const current =
      selectable?.version === this.transcriptVersion && this.view.selectableDirtyFrom === undefined;
    this.transcriptVersion++;
    this.transcriptCache = undefined;
    if (selectable && current) {
      if (!("pending" in node)) selectable.blocks[this.transcript.indexOf(node.item)] = undefined;
      selectable.version = this.transcriptVersion;
      this.view.selectableCache = selectable;
    }
  }

  private openActivity(): void {
    // Fullscreen finds and opens in the pane itself (ctrl+f, ctrl+o).
    if (this.options.fullscreen) return;
    // Review's own order: a running background call sits at its `started` row.
    const previous = this.mode;
    this.mode = "activity";
    const nodes = this.activityNodes();
    this.mode = previous;
    const latest = nodes.at(-1);
    if (this.transcript.length === 0 && nodes.length === 0) return;
    this.activitySelection = latest?.id;
    this.activitySearch = undefined;
    this.reviewAtBottom = true;
    this.reviewReveal = true;
    this.mode = "activity";
  }

  private closeActivity(): void {
    this.activitySearch = undefined;
    this.mode = this.approvals.length > 0 ? "approval" : "composing";
  }

  private startActivitySearch(): void {
    const existing = this.activitySearch;
    if (existing) {
      existing.showing = true;
      existing.editing = true;
      existing.editor.setText(existing.query);
      return;
    }
    this.activitySearch = {
      editor: new Editor(),
      editing: true,
      showing: true,
      query: "",
      rows: [],
      matches: [],
      matchIndex: 0,
      transcriptVersion: -1,
      width: this.options.width,
    };
  }

  private refreshActivitySearch(search: ActivitySearch, reset = false): void {
    const previous = search.matches[search.matchIndex];
    const rows = this.transcriptRows(undefined, true);
    const query = search.query.toLowerCase();
    const matches: ActivitySearchMatch[] = [];
    for (const [row, line] of rows.entries()) {
      const visible = stripAnsi(line).toLowerCase();
      let start = 0;
      while (start <= visible.length - query.length) {
        const found = visible.indexOf(query, start);
        if (found === -1) break;
        matches.push({ row, start: found, length: query.length });
        start = found + Math.max(1, query.length);
      }
    }
    search.rows = rows;
    search.matches = matches;
    search.transcriptVersion = this.transcriptVersion;
    search.width = this.options.width;
    if (reset || !previous || matches.length === 0) {
      search.matchIndex = 0;
      return;
    }
    let closest = 0;
    let distance = Number.POSITIVE_INFINITY;
    for (const [index, match] of matches.entries()) {
      const candidate =
        Math.abs(match.row - previous.row) * this.options.width +
        Math.abs(match.start - previous.start);
      if (candidate < distance) {
        closest = index;
        distance = candidate;
      }
    }
    search.matchIndex = closest;
  }

  private submitActivitySearch(): void {
    const search = this.activitySearch;
    if (!search) return;
    const query = search.editor.text.trim();
    if (!query) return;
    search.query = query;
    search.editing = false;
    this.refreshActivitySearch(search, true);
  }

  private moveActivitySearch(offset: number): void {
    const search = this.activitySearch;
    if (!search || search.editing || search.matches.length === 0) return;
    search.matchIndex =
      (search.matchIndex + offset + search.matches.length) % search.matches.length;
  }

  private highlightSearchMatch(line: string, match: ActivitySearchMatch): string {
    const start = rawOffsetAtVisible(line, match.start);
    const end = rawOffsetAtVisible(line, match.start + match.length);
    // The match's reset would end a user band early; reopen it after the match.
    const band = userBandOpen(this.options.depth);
    const reopen = band && line.includes(band) ? band : "";
    const highlighted = `${line.slice(0, start)}${styleText(
      line.slice(start, end),
      { accent: true, bold: true, underline: true },
      this.options.depth,
    )}${reopen}${line.slice(end)}`;
    const marker = styleText(GLYPHS.pointer, { accent: true, bold: true }, this.options.depth);
    return highlighted.startsWith(MARGIN)
      ? `${marker} ${highlighted.slice(MARGIN.length)}`
      : `${marker} ${highlighted}`;
  }

  private handleActivityKey(key: Key): void {
    const search = this.activitySearch;
    if (search?.showing && search.editing) {
      if (key.name === "escape") {
        this.activitySearch = undefined;
        return;
      }
      if (key.name === "return") {
        this.submitActivitySearch();
        return;
      }
      if (key.name === "backspace") {
        search.editor.backspace();
        return;
      }
      if (["left", "right", "home", "end"].includes(key.name)) {
        search.editor.move(key.name as "left" | "right" | "home" | "end");
        return;
      }
      if (key.name === "space") {
        search.editor.insert(" ");
        return;
      }
      if (!key.ctrl && !key.alt && key.text) search.editor.insert(key.text);
      return;
    }
    if (search?.showing) {
      if (key.name === "escape") {
        search.showing = false;
        return;
      }
      if (key.text === "/") {
        this.startActivitySearch();
        return;
      }
      if (key.text === "n" || key.text === "N") {
        this.moveActivitySearch(key.shift || key.text === "N" ? -1 : 1);
      }
      return;
    }
    if (key.name === "escape") {
      this.closeActivity();
      return;
    }
    if (key.text === "/") {
      this.startActivitySearch();
      return;
    }
    if (["up", "down", "pageup", "pagedown", "return", "right", "left"].includes(key.name)) {
      this.activitySearch = undefined;
    }
    const nodes = this.activityNodes();
    let index = nodes.findIndex((node) => node.id === this.activitySelection);
    if (index < 0) index = Math.max(0, nodes.length - 1);
    const armed = this.stopArmedFor;
    this.stopArmedFor = undefined;
    if (key.text === "b" && !key.ctrl && !key.alt) {
      const id = this.selectedBackgroundCandidate();
      if (id) this.options.callbacks.onBackgroundTools?.([id]);
      return;
    }
    if (key.text === "x" && !key.ctrl && !key.alt) {
      const id = this.stoppableBackground();
      if (!id || !this.options.callbacks.onStopBackground) return;
      if (armed === id) this.options.callbacks.onStopBackground(id);
      else this.stopArmedFor = id;
      return;
    }
    if (["up", "down", "pageup", "pagedown"].includes(key.name)) {
      const page = Math.max(1, (this.options.height ?? 24) - 6);
      const offset =
        key.name === "up" ? -1 : key.name === "down" ? 1 : key.name === "pageup" ? -page : page;
      const next = Math.max(0, Math.min(nodes.length - 1, index + offset));
      this.activitySelection = nodes[next]?.id;
      return;
    }
    if (key.name === "return" || key.name === "right") {
      this.toggleActivityNode(true);
      return;
    }
    if (key.name !== "left") return;
    const node = nodes[index];
    if (!node) return;
    if ("liveThinking" in node) {
      if (this.view.openLiveThinking.has(node.liveThinking)) this.toggleActivityNode(false);
      return;
    }
    const isExpanded =
      "pending" in node
        ? node.pending.expanded
        : node.thinking !== undefined && node.item.kind === "assistant"
          ? node.item.openThinking?.has(node.thinking) === true
          : node.tool
            ? node.tool.expanded
            : node.item.kind === "activity" || node.item.kind === "tool"
              ? node.item.expanded
              : false;
    if (isExpanded) {
      this.toggleActivityNode(false);
      return;
    }
    if (
      !("pending" in node) &&
      node.tool &&
      node.item.kind === "activity" &&
      node.item.tools.length > 1
    ) {
      this.activitySelection = node.item.id;
    }
  }

  // A user interrupt hands queued input back to the composer, so nothing the user
  // typed starts a new run after they stopped one. Input the loop already took stays.
  private interruptRun(via: "esc" | "ctrl+c"): void {
    const { onEditQueued } = this.options.callbacks;
    if (onEditQueued && !this.itemWindow) {
      const restored: string[] = [];
      this.pendingInputs = this.pendingInputs.filter((pending) => {
        if (!onEditQueued(pending.kind, pending.text)) return true;
        restored.push(pending.text);
        return false;
      });
      if (restored.length > 0) {
        this.editor.setText(
          [...restored, this.editor.text].filter((part) => part.trim().length > 0).join("\n\n"),
        );
      }
    }
    this.options.callbacks.onAbort(via);
  }

  private newestQueuedFollowUp(): PendingInput | undefined {
    return this.pendingInputs.findLast((pending) => pending.kind === "follow-up");
  }

  private sendQueuedNow(): void {
    const pending = this.newestQueuedFollowUp();
    if (!pending || this.compacting || !this.options.callbacks.onSendQueuedNow?.(pending.text)) {
      return;
    }
    pending.kind = "steer";
  }

  // Mirrors Escape: aborts an active run rather than killing the session
  // outright. When idle, clears composer text like a normal interrupt (pi's
  // behavior); an empty composer arms a "press again" exit window instead of
  // exiting immediately, so a single stray keystroke can't drop in-flight work.
  private handleCtrlC(): void {
    if (this.running) {
      this.interruptRun("ctrl+c");
      this.ctrlCArmedAt = 0;
      return;
    }
    if (this.mode === "composing" && this.editor.text.length > 0) {
      this.editor.setText("");
      this.ctrlCArmedAt = 0;
      return;
    }
    if (this.ctrlCPending) {
      this.options.callbacks.onExit();
      return;
    }
    this.ctrlCArmedAt = Date.now();
  }

  handleInput(event: InputEvent): void {
    // Any input other than the confirming Ctrl+C disarms the exit window.
    if (
      this.ctrlCArmedAt !== 0 &&
      !(event.type === "key" && event.key.ctrl && event.key.name === "c")
    ) {
      this.ctrlCArmedAt = 0;
    }
    if (event.type === "scroll") {
      if (this.itemWindow) {
        const step = event.direction === "up" ? REVIEW_WHEEL_ROWS : -REVIEW_WHEEL_ROWS;
        this.itemWindow.scroll = Math.max(0, this.itemWindow.scroll + step);
        return;
      }
      if (this.mode === "activity") {
        this.reviewTop += event.direction === "up" ? -REVIEW_WHEEL_ROWS : REVIEW_WHEEL_ROWS;
        this.reviewAtBottom = false;
      }
      return;
    }
    if (this.mode === "activity" && event.type !== "unknown") this.reviewReveal = true;
    if (event.type === "paste") {
      if (this.mode === "approval") {
        if (APPROVAL_OPTIONS[this.approvalIndex] === "deny") {
          this.denyReason = (this.denyReason ?? "") + event.text.replace(/\s+/g, " ");
        }
        return;
      }
      if (this.mode === "activity") {
        if (this.activitySearch?.editing) {
          this.activitySearch.editor.insert(event.text.replace(/[\r\n]+/g, " "));
        }
        return;
      }
      if (this.mode === "prompt") {
        this.promptEditor.insert(event.text.replace(/[\r\n]+/g, ""));
        return;
      }
      if (this.mode === "picker" && this.picker?.filterable) {
        this.pickerQuery += event.text.replace(/\s+/g, " ");
        this.pickerDeleteValue = undefined;
        this.refreshPicker();
        return;
      }
      if (this.mode === "select" && this.commandEditor) {
        this.commandEditor.insert(event.text.replace(/[\r\n]+/g, " "));
        this.filterCommands();
        return;
      }
      if (!this.isShellMode && this.options.callbacks.onPaste?.(event.text)) return;
      // A paste never submits, however many newlines it contains.
      this.editor.insert(event.text);
      return;
    }
    if (event.type !== "key") return;
    const key = event.key;

    if (this.itemWindow && this.mode !== "approval") {
      this.handleWindowKey(key);
      return;
    }

    if (key.ctrl && key.name === "c") {
      this.handleCtrlC();
      return;
    }

    if (this.mode === "tasks" && this.handleTasksKey(key)) return;

    if (key.ctrl && key.name === "o") {
      if (this.mode === "activity") this.closeActivity();
      else if (this.mode === "composing") this.openActivity();
      return;
    }

    if (key.ctrl && key.name === "z") {
      const ids = this.backgroundCandidates();
      if (ids.length > 0) this.options.callbacks.onBackgroundTools?.(ids);
      return;
    }

    if (key.ctrl && key.name === "b" && this.side) {
      this.toggleSideConversation();
      return;
    }

    if (key.alt && !key.ctrl && key.name === "t") {
      this.handleLocalCommand(`/${COLLAPSE_COMMAND.label}`);
      return;
    }

    // Shift+Tab cycles permission modes. The mode list itself is
    // profile-owned (the surface decides what "next" means), so this is a
    // bare signal: App holds no permission-mode state.
    if (key.shift && key.name === "tab") {
      this.options.callbacks.onCyclePermissionMode?.();
      return;
    }

    if (this.mode === "approval") {
      this.handleApprovalKey(key);
      return;
    }

    if (this.mode === "activity") {
      this.handleActivityKey(key);
      return;
    }

    if (this.mode === "picker") {
      this.handlePickerKey(key);
      return;
    }

    if (this.mode === "prompt") {
      this.handlePromptKey(key);
      return;
    }

    if (key.ctrl && key.name === "p" && (this.mode === "composing" || this.mode === "mention")) {
      this.openCommandMenu();
      return;
    }

    if (this.mode === "select" || this.mode === "mention") {
      if (this.mode === "mention") this.handleMentionKey(key);
      else this.handleSelectKey(key);
      return;
    }

    if (
      key.shift &&
      !key.ctrl &&
      !key.alt &&
      (key.name === "up" || key.name === "down") &&
      this.mode === "composing" &&
      this.editor.text === "" &&
      this.thinkingLevels.length > 1 &&
      this.options.callbacks.onThinkingChange
    ) {
      const index = this.thinkingLevels.indexOf(this.thinkingLevel);
      const next = this.thinkingLevels[index + (key.name === "up" ? 1 : -1)];
      if (next) this.options.callbacks.onThinkingChange(next);
      return;
    }

    if ((key.ctrl || key.alt) && key.name === "v" && this.options.callbacks.onPasteImage) {
      if (!this.isShellMode) this.options.callbacks.onPasteImage();
      return;
    }

    // Ctrl+J inserts a newline on every terminal — it's a raw control byte
    // (0x0A), not a reported modifier, so unlike Shift/Ctrl/Alt+Enter it needs
    // no terminal protocol support at all.
    if (key.ctrl && key.name === "j") {
      this.editor.newline();
      return;
    }

    switch (key.name) {
      case "escape":
        if (this.running) this.interruptRun("esc");
        else if (this.isShellMode) this.editor.setText("");
        else if (
          this.activeSource === "side" &&
          this.editor.isEmpty &&
          this.approvals.length === 0
        ) {
          this.options.callbacks.onCloseSide?.();
        }
        return;
      case "return": {
        // Two ways to insert a newline instead of submitting. Shift/Ctrl/Alt+Enter
        // work only where the terminal reports the modifier (kitty keyboard
        // protocol / xterm modifyOtherKeys — see terminal.ts). A trailing
        // backslash works on every terminal, needing no modifier reporting: an
        // odd run of backslashes before the cursor is a line continuation, so
        // one backslash is consumed and a newline is inserted.
        if (key.shift || key.ctrl || key.alt) {
          this.editor.newline();
          return;
        }
        const trailingBackslashes = /\\*$/.exec(this.editor.textBeforeCursor)?.[0].length ?? 0;
        if (trailingBackslashes % 2 === 1) {
          this.editor.backspace();
          this.editor.newline();
          return;
        }
        if (this.isShellMode && this.editor.text.slice(1).trim().length === 0) return;
        const text = this.editor.submit();
        if (text.trim().length === 0) return;
        if (text.startsWith("!") && this.options.callbacks.onShell) {
          this.options.callbacks.onShell(text.slice(1).trim());
        } else if (text.startsWith("/")) {
          if (!this.handleLocalCommand(text)) this.options.callbacks.onCommand?.(text);
        } else {
          this.deliver(text, this.attachments.contentWithImages(text));
        }
        return;
      }
      case "tab": {
        if (!this.running) return;
        if (this.editor.text.trim().length === 0) {
          this.sendQueuedNow();
          return;
        }
        const { onFollowUp, onSteer } = this.options.callbacks;
        const kind = this.compacting || !onSteer ? "follow-up" : "steer";
        const send = kind === "steer" ? onSteer : onFollowUp;
        if (!send) return;
        const text = this.editor.submit();
        if (text.trim().length === 0) return;
        if (send(text, this.attachments.contentWithImages(text)) !== false) {
          this.pendingInputs.push({ kind, text });
        }
        return;
      }
      case "up": {
        if (key.alt) {
          const pending = this.pendingInputs.at(-1);
          if (
            !pending ||
            !this.options.callbacks.onEditQueued ||
            this.options.callbacks.onEditQueued(pending.kind, pending.text) === false
          ) {
            return;
          }
          this.pendingInputs.pop();
          const draft = this.editor.text;
          this.editor.setText(
            [pending.text, draft].filter((part) => part.trim().length > 0).join("\n\n"),
          );
          return;
        }
        if (this.editor.isRecallingHistory) {
          this.editor.recallHistory("up");
          return;
        }
        if (this.editor.isEmpty && this.editor.recallHistory("up")) return;
        this.editor.move("up");
        return;
      }
      case "backspace": {
        if (key.alt || key.ctrl) {
          this.editor.deleteWordBefore();
          return;
        }
        this.attachments.backspace(this.editor);
        return;
      }
      case "down":
        if (this.editor.isRecallingHistory) {
          this.editor.recallHistory("down");
          return;
        }
        if (this.editor.isEmpty && this.mode === "composing" && this.openTasks()) return;
        if (this.editor.isEmpty && this.editor.recallHistory("down")) return;
        this.editor.move("down");
        return;
      case "left":
        if (this.editor.isEmpty && this.options.callbacks.onDetach) {
          this.options.callbacks.onDetach();
          return;
        }
        if (key.ctrl || key.alt) this.editor.moveWord("left");
        else this.editor.move("left");
        return;
      case "right":
        if (key.ctrl || key.alt) this.editor.moveWord("right");
        else this.editor.move("right");
        return;
      case "home":
      case "end":
        this.editor.move(key.name);
        return;
      case "space":
        this.editor.insert(" ");
        return;
      default:
        if (key.ctrl && !key.alt) {
          // Readline's line edits.
          if (key.name === "u") this.editor.deleteToLineStart();
          else if (key.name === "k") this.editor.deleteToLineEnd();
          else if (key.name === "w") this.editor.deleteWordBefore();
          else if (key.name === "a") this.editor.move("home");
          else if (key.name === "e") this.editor.move("end");
          return;
        }
        if (key.alt && (key.name === "b" || key.name === "f")) {
          this.editor.moveWord(key.name === "b" ? "left" : "right");
          return;
        }
        if (key.alt || key.ctrl) return;
        if (key.text) {
          if (key.text === "/" && this.editor.isEmpty) {
            this.openCommandMenu();
            return;
          }
          this.editor.insert(key.text);
          // "@" anywhere opens the file-mention popup.
          if (key.text === "@" && this.options.callbacks.onMentionQuery) {
            // Anchor at the cursor, so a mention typed mid-buffer completes in
            // place instead of eating the rest of the line.
            this.mentionStart = this.editor.offset - 1;
            this.commandList.setItems(this.options.callbacks.onMentionQuery(""));
            this.mode = "mention";
          }
        }
    }
  }

  private handleApprovalKey(key: Key): void {
    const approval = this.approvals[0];
    if (!approval) return;
    const { request, source } = approval;
    const option = APPROVAL_OPTIONS[this.approvalIndex];
    if (key.name === "left") {
      this.approvalIndex =
        (this.approvalIndex - 1 + APPROVAL_OPTIONS.length) % APPROVAL_OPTIONS.length;
      return;
    }
    if (key.name === "right" || key.name === "tab") {
      this.approvalIndex = (this.approvalIndex + 1) % APPROVAL_OPTIONS.length;
      return;
    }
    if (key.name === "escape") {
      // The first Escape drops a reason being typed; the next one denies.
      if (option === "deny" && this.denyReason !== undefined) {
        this.denyReason = undefined;
        return;
      }
      this.options.callbacks.onPermissionReply?.(request.id, "deny", false, source);
      return;
    }
    if (key.name === "return") {
      if (option === "deny") {
        const message = this.denyReason?.trim();
        this.options.callbacks.onPermissionReply?.(
          request.id,
          "deny",
          false,
          source,
          ...(message ? [message] : []),
        );
        return;
      }
      this.options.callbacks.onPermissionReply?.(
        request.id,
        "allow",
        option === "always allow" ? true : option === "allow for session" ? "session" : false,
        source,
      );
      return;
    }
    if (option !== "deny") return;
    if (key.name === "backspace") {
      if (this.denyReason === undefined) return;
      const kept = graphemes(this.denyReason).slice(0, -1).join("");
      this.denyReason = kept.length > 0 ? kept : undefined;
      return;
    }
    if (key.text && !key.ctrl && !key.alt) this.denyReason = (this.denyReason ?? "") + key.text;
  }

  private handlePickerKey(key: Key): void {
    const picker = this.picker;
    if (!picker) return;
    if (key.name === "up" || key.name === "down") {
      this.commandList.move(key.name);
      this.pickerDeleteValue = undefined;
      return;
    }
    if (key.name === "tab" && picker.onTab) {
      picker.onTab();
      return;
    }
    if (key.name === "left" && picker.onBack) {
      const onBack = picker.onBack;
      this.picker = undefined;
      this.pickerQuery = "";
      this.pickerDeleteValue = undefined;
      this.mode = "composing";
      onBack();
      return;
    }
    if (key.name === "escape") {
      const onCancel = picker.onCancel;
      this.picker = undefined;
      this.pickerQuery = "";
      this.pickerDeleteValue = undefined;
      this.mode = "composing";
      onCancel?.();
      return;
    }
    if (picker.filterable && key.name === "backspace") {
      this.pickerQuery = [...this.pickerQuery].slice(0, -1).join("");
      this.pickerDeleteValue = undefined;
      this.refreshPicker();
      return;
    }
    if (key.name === "delete" && picker.onDelete) {
      const selected = this.commandList.selected;
      if (!selected) return;
      const value = selected.value ?? selected.label;
      if (this.pickerDeleteValue !== value) {
        this.pickerDeleteValue = value;
        return;
      }
      this.picker = undefined;
      this.pickerQuery = "";
      this.pickerDeleteValue = undefined;
      this.mode = "composing";
      picker.onDelete(value);
      return;
    }
    if (picker.onToggle && (key.name === "return" || key.name === "space")) {
      const selected = this.commandList.selected;
      if (selected) picker.onToggle(selected.value ?? selected.label);
      return;
    }
    if (key.name === "return") {
      const selected = this.commandList.selected;
      if (!selected) return;
      this.picker = undefined;
      this.pickerQuery = "";
      this.pickerDeleteValue = undefined;
      this.mode = "composing";
      picker.onChoose(selected.value ?? selected.label);
      return;
    }
    if (picker.filterable && !key.ctrl && !key.alt && key.text) {
      this.pickerQuery += key.text;
      this.pickerDeleteValue = undefined;
      this.refreshPicker();
    }
  }

  private handlePromptKey(key: Key): void {
    const prompt = this.prompt;
    if (!prompt) return;
    if (key.name === "escape") {
      this.prompt = undefined;
      this.promptEditor.setText("");
      this.mode = "composing";
      prompt.onCancel?.();
      return;
    }
    if (key.name === "return") {
      const value = this.promptEditor.text;
      if (!value.trim()) return;
      this.prompt = undefined;
      this.promptEditor.setText("");
      this.mode = "composing";
      prompt.onSubmit(value);
      return;
    }
    if (key.name === "backspace") {
      this.promptEditor.backspace();
      return;
    }
    if (key.name === "left" || key.name === "right" || key.name === "home" || key.name === "end") {
      this.promptEditor.move(key.name);
      return;
    }
    if (key.name === "space") {
      this.promptEditor.insert(" ");
      return;
    }
    if (!key.ctrl && !key.alt && key.text) this.promptEditor.insert(key.text);
  }

  private refreshPicker(selectedValue?: string): void {
    const picker = this.picker;
    if (!picker) return;
    const query = this.pickerQuery.trim();
    if (!query) {
      this.commandList.setItems(picker.items, selectedValue);
      return;
    }
    this.commandList.setItems(
      picker.items
        .map((item, index) => ({
          item,
          index,
          score: fuzzyScore(`${item.label} ${item.description ?? ""}`, query),
        }))
        .filter(
          (candidate): candidate is typeof candidate & { score: number } =>
            candidate.score !== undefined,
        )
        .sort((a, b) => a.score - b.score || a.index - b.index)
        .map((candidate) => candidate.item),
      selectedValue,
    );
  }

  // The `@` popup completes a path into the composer rather than submitting.
  // The `/` popup does the same on tab; see handleSelectKey.
  private handleMentionKey(key: Key): void {
    if (key.name === "up" || key.name === "down") {
      this.commandList.move(key.name);
      return;
    }
    if (key.name === "escape") {
      this.mode = "composing";
      this.mentionStart = -1;
      return;
    }
    if (key.name === "return" || key.name === "tab") {
      const selected = this.commandList.selected;
      // Tab opens a folder; Enter mentions it.
      if (
        key.name === "tab" &&
        selected &&
        this.mentionStart >= 0 &&
        selected.label.endsWith("/")
      ) {
        this.editor.spliceBeforeCursor(this.mentionStart, `@${selected.label}`);
        this.refreshMentions();
        return;
      }
      if (selected && this.mentionStart >= 0) {
        // Replace just the "@query" span; the unsent suffix is preserved.
        this.editor.spliceBeforeCursor(this.mentionStart, `${selected.label} `);
      }
      this.mode = "composing";
      this.mentionStart = -1;
      return;
    }
    if (key.name === "backspace") {
      this.editor.backspace();
      if (this.editor.offset <= this.mentionStart) {
        this.mode = "composing";
        this.mentionStart = -1;
        return;
      }
      this.refreshMentions();
      return;
    }
    if (key.text) {
      if (key.text === " ") {
        this.editor.insert(" ");
        this.mode = "composing";
        this.mentionStart = -1;
        return;
      }
      this.editor.insert(key.text);
      this.refreshMentions();
    }
  }

  private filterCommands(): void {
    // Only the command word filters, so arguments typed after it keep its row.
    const query = (this.inputEditor.text.slice(1).split(" ")[0] ?? "").toLowerCase();
    const matches =
      query.length === 0
        ? this.menuCommands
        : this.menuCommands.filter((c) => c.label.toLowerCase().startsWith(query));
    // A longer command can be listed before the one named in full.
    const exact = matches.find((c) => c.label.toLowerCase() === query);
    this.commandList.setItems(matches, exact?.label);
  }

  private handleLocalCommand(command: string): boolean {
    if (command.trim() !== `/${COLLAPSE_COMMAND.label}`) return false;
    let changed = false;
    for (const item of this.transcript) {
      if (item.kind === "tool" || item.kind === "turn") {
        changed ||= item.expanded;
        item.expanded = false;
        continue;
      }
      if (item.kind === "assistant" && item.openThinking?.size) {
        changed = true;
        item.openThinking = undefined;
        item.rendered = undefined;
        item.reviewRendered = undefined;
        continue;
      }
      if (item.kind !== "activity") continue;
      changed ||= item.expanded || item.tools.some((tool) => tool.expanded);
      item.expanded = false;
      for (const tool of item.tools) tool.expanded = false;
    }
    for (const pending of this.pendingTools.values()) {
      changed ||= pending.expanded;
      pending.expanded = false;
    }
    for (const { index } of this.view.streamingThinking) {
      if (this.liveThinkingOpen(this.view, index)) changed = true;
      this.setLiveThinkingOpen(this.view, index, false);
    }
    if (changed) {
      this.transcriptVersion++;
      this.transcriptCache = undefined;
    }
    return true;
  }

  // Re-queries an open `@` popup, e.g. when its file index finishes loading.
  refreshMentionList(): void {
    if (this.mode === "mention") this.refreshMentions();
  }

  private refreshMentions(): void {
    const query = this.editor.text.slice(this.mentionStart + 1, this.editor.offset);
    this.commandList.setItems(this.options.callbacks.onMentionQuery?.(query) ?? []);
  }

  private handleSelectKey(key: Key): void {
    const editor = this.inputEditor;
    if (key.name === "up" || key.name === "down") {
      this.commandList.move(key.name);
      return;
    }
    if (key.name === "escape") {
      this.mode = "composing";
      // Fullscreen, the query lives in the palette alone: closing it discards it.
      if (this.options.fullscreen) editor.setText("");
      return;
    }
    // With a draft, keep arguments in the palette so completion cannot replace it.
    if (key.name === "tab") {
      const selected = this.commandList.selected;
      if (!selected) return;
      editor.setText(`/${selected.label} `);
      if (this.commandEditor) this.filterCommands();
      else this.mode = "composing";
      return;
    }
    if (key.name === "return") {
      const typed = editor.text;
      const selected = this.commandList.selected;
      this.mode = "composing";
      // Text the user typed wins when it carries arguments or names a command
      // the popup has filtered away; the highlighted item is only a shortcut.
      const hasArgs = typed.trim().includes(" ");
      const command = hasArgs || !selected ? typed.trim() : `/${selected.label}`;
      // History keeps the command that ran, not the filter text that chose it.
      editor.setText(command);
      editor.submit();
      if (editor !== this.editor) this.editor.remember(command);
      if (command.length > 1 && !this.handleLocalCommand(command)) {
        this.options.callbacks.onCommand?.(command);
      }
      return;
    }
    if (key.name === "backspace") {
      editor.backspace();
      if (!editor.text.startsWith("/")) {
        this.mode = "composing";
        return;
      }
      // Re-filter on the shortened query: deleting a character must widen the
      // list again rather than leaving it stuck on the previous filter.
      this.filterCommands();
      return;
    }
    if (key.text) {
      editor.insert(key.text);
      this.filterCommands();
    }
  }
}

function imagesOf(
  content: readonly { type: string }[] | string,
): { data: string; mimeType: string }[] | undefined {
  if (typeof content === "string") return undefined;
  const images = content.flatMap((block) =>
    block.type === "image" ? [block as unknown as { data: string; mimeType: string }] : [],
  );
  return images.length > 0 ? images : undefined;
}

function rawOffsetAtVisible(text: string, target: number): number {
  let raw = 0;
  let visible = 0;
  while (raw < text.length && visible < target) {
    if (text[raw] === "\u001b" && text[raw + 1] === "[") {
      raw += 2;
      while (raw < text.length && !/[A-Za-z]/.test(text[raw] ?? "")) raw++;
      if (raw < text.length) raw++;
      continue;
    }
    if (text[raw] === "\u001b" && text[raw + 1] === "]") {
      const bell = text.indexOf("\u0007", raw + 2);
      const stringTerminator = text.indexOf("\u001b\\", raw + 2);
      const end =
        bell === -1
          ? stringTerminator
          : stringTerminator === -1
            ? bell
            : Math.min(bell, stringTerminator);
      if (end === -1) return text.length;
      raw = end + (end === stringTerminator ? 2 : 1);
      continue;
    }
    raw++;
    visible++;
  }
  return raw;
}

function fuzzyScore(value: string, query: string): number | undefined {
  const candidate = value.toLowerCase();
  const needle = query.toLowerCase();
  let position = 0;
  let previous = -2;
  let score = 0;

  for (const char of needle) {
    const found = candidate.indexOf(char, position);
    if (found === -1) return undefined;
    const boundary = found === 0 || /[\s/_.-]/.test(candidate[found - 1] ?? "");
    score += found - previous - 1;
    if (found === previous + 1) score -= 4;
    if (boundary) score -= 3;
    previous = found;
    position = found + 1;
  }

  const contiguous = candidate.indexOf(needle);
  if (contiguous !== -1) score -= 20 - Math.min(contiguous, 10);
  return score;
}
