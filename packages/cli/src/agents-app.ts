import { basename } from "node:path";
import { resolveRipgrepExecutable } from "@mu/profile-coding";
import {
  App,
  type ColorDepth,
  ComposerImages,
  CTRL_C_EXIT_WINDOW_MS,
  composerBox,
  composerContentWidth,
  composerRule,
  detectTerminalBackground,
  Editor,
  FullScreenRenderer,
  footer,
  formatCwdForFooter,
  InputDecoder,
  type InputEvent,
  MARGIN,
  nodeBackgroundProbeIo,
  type RendererRegistry,
  type RenderFrame,
  type SelectItem,
  SelectList,
  setTerminalBackground,
  styleText,
  Terminal,
  terminalRows,
  truncateToWidth,
  wrapText,
} from "@mu/tui-app";
import {
  type CheckpointActionData,
  type DiffCommandData,
  ExtensionHost,
  type LoadedImage,
  type Profile,
  readAuthFile,
  type SubagentsCommandData,
  type UndoPointsCommandData,
  type UserContent,
  WireEventDecoder,
} from "@mu-agent/agent";
import cliPackage from "../package.json";
import { dispatchEnvironment, scopeForCurrentProject } from "./agent-supervisor.ts";
import { AgentViewClient } from "./agent-view-client.ts";
import type { AgentViewAttachment, AgentViewResponse } from "./agent-view-protocol.ts";
import {
  isRunEnded,
  type ManagedSessionRecord,
  type ManagedSessionState,
} from "./agent-view-state.ts";
import type { ParsedArgs } from "./args.ts";
import { loadUserConfig, resolveCliModel, saveShowThinking, showThinkingChoice } from "./config.ts";
import { isCostReport, renderCostCommand } from "./cost-command.ts";
import { FileMentions } from "./file-mentions.ts";
import { MU_FATAL_LABEL, muAuthFile, muBackgroundOverride, muColorDepth } from "./identity.ts";
import { imagePasteCallbacks } from "./image-input.ts";
import {
  formatSubagentsOutput,
  renderCheckpointCommand,
  renderDiffCommand,
} from "./interactive.ts";
import { withManagedImages } from "./managed-images.ts";
import {
  currentFirst,
  type ModelPickerItem,
  modelListRow,
  modelPickerItems,
  pickerLevel,
  thinkingLevelRows,
} from "./model-picker.ts";
import { createRendererRegistry } from "./presentation.ts";
import { browserFlags, DEFAULT_PROFILE, resolveProfile } from "./profiles.ts";

interface AgentsAppCallbacks {
  dispatch(prompt: string, model: string | undefined, content?: UserContent[]): void;
  onPaste?: (text: string) => boolean;
  onPasteImage?: () => void;
  attach(sessionId: string): void;
  reply(sessionId: string, text: string, content?: UserContent[]): void;
  permission(sessionId: string, requestId: string, outcome: "allow" | "deny"): void;
  stop(sessionId: string): void;
  remove(sessionId: string): void;
  exit(): void;
}

const STATE_ORDER: Record<ManagedSessionState, number> = {
  needs_input: 0,
  working: 1,
  starting: 2,
  failed: 3,
  interrupted: 4,
  completed: 5,
  stopped: 6,
};

function stableOrderTime(record: ManagedSessionRecord): number {
  if (isRunEnded(record.state) || record.state === "failed") {
    return record.completedAt ?? record.createdAt;
  }
  if (record.state === "stopped") return record.updatedAt;
  // Streaming events update `updatedAt` on every token. Active rows must use
  // their immutable creation time or concurrent workers continuously swap.
  return record.createdAt;
}

function compareRecords(a: ManagedSessionRecord, b: ManagedSessionRecord): number {
  return (
    STATE_ORDER[a.state] - STATE_ORDER[b.state] ||
    stableOrderTime(b) - stableOrderTime(a) ||
    a.sessionId.localeCompare(b.sessionId)
  );
}

function age(timestamp: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.floor((now - timestamp) / 1_000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

function stateLabel(state: ManagedSessionState, depth: ColorDepth): string {
  const style =
    state === "failed"
      ? { red: true }
      : state === "needs_input"
        ? { toolMutate: true, bold: true }
        : state === "completed"
          ? { permissive: true }
          : state === "interrupted"
            ? { toolMutate: true }
            : state === "stopped"
              ? { dim: true }
              : { accent: true };
  return styleText(state.replace("_", " "), style, depth);
}

export class AgentsApp {
  readonly editor = new Editor();
  private readonly attachments = new ComposerImages();
  attachImage(loaded: LoadedImage) {
    this.attachments.attach(this.editor, loaded.image, loaded.info);
  }
  private records: ManagedSessionRecord[] = [];
  private selected = 0;
  private peek = false;
  private help = false;
  private replyTarget: string | undefined;
  private removeTarget: string | undefined;
  private notice: string | undefined;
  private ctrlCArmedAt = 0;
  private dispatchModel: string | undefined;
  private modelItems: SelectItem[] = [];
  private readonly modelList = new SelectList([]);
  private modelQuery = "";
  private selectingModel = false;
  private footerCwd = ".";

  constructor(
    private width: number,
    private height: number,
    private depth: ColorDepth,
    private callbacks: AgentsAppCallbacks,
    private readonly now: () => number = Date.now,
  ) {}

  setSize(width: number, height: number): void {
    this.width = width;
    this.height = height;
  }

  setFooterCwd(cwd: string): void {
    this.footerCwd = cwd;
  }

  setRecords(records: readonly ManagedSessionRecord[]): void {
    const selectedId = this.selectedRecord?.sessionId;
    this.records = [...records].sort(compareRecords);
    if (selectedId) {
      const next = this.records.findIndex((record) => record.sessionId === selectedId);
      if (next !== -1) this.selected = next;
    }
    this.selected = Math.max(0, Math.min(this.selected, this.records.length - 1));
  }

  // Puts back a task or reply that could not be sent, unless something else was typed since.
  restoreDraft(text: string, replyTarget?: string): void {
    if (!this.editor.isEmpty) return;
    this.editor.insert(text);
    this.replyTarget = replyTarget;
  }

  setNotice(message: string): void {
    this.notice = message;
  }

  setDispatchModels(items: readonly SelectItem[], selected: string): void {
    this.dispatchModel = selected;
    this.modelItems = [...items];
    if (!this.modelItems.some((item) => (item.value ?? item.label) === selected)) {
      this.modelItems.unshift({ label: selected, description: "current selection" });
    }
    this.refreshModelList();
  }

  get selectedRecord(): ManagedSessionRecord | undefined {
    return this.records[this.selected];
  }

  private get ctrlCPending(): boolean {
    return this.ctrlCArmedAt !== 0 && this.now() - this.ctrlCArmedAt < CTRL_C_EXIT_WINDOW_MS;
  }

  private handleCtrlC(): void {
    if (!this.editor.isEmpty) {
      this.editor.setText("");
      this.ctrlCArmedAt = 0;
      return;
    }
    if (this.ctrlCPending) {
      this.callbacks.exit();
      return;
    }
    this.ctrlCArmedAt = this.now();
  }

  private refreshModelList(): void {
    const query = this.modelQuery.trim().toLowerCase();
    this.modelList.setItems(
      query
        ? this.modelItems.filter((item) =>
            `${item.label} ${item.description ?? ""}`.toLowerCase().includes(query),
          )
        : this.modelItems,
    );
  }

  private openModelPicker(): void {
    if (this.modelItems.length === 0) {
      this.notice = "no authenticated models available";
      return;
    }
    this.notice = undefined;
    this.modelQuery = "";
    this.selectingModel = true;
    this.refreshModelList();
  }

  private chooseModel(model: string): void {
    this.dispatchModel = model;
    this.selectingModel = false;
    this.modelQuery = "";
    this.notice = `new sessions will use ${model}`;
  }

  private handleModelPickerInput(event: InputEvent): boolean {
    if (!this.selectingModel) return false;
    if (event.type === "paste") {
      this.modelQuery += event.text.replace(/\s+/g, " ");
      this.refreshModelList();
      return true;
    }
    if (event.type !== "key") return true;
    const key = event.key;
    if (key.name === "escape" || key.name === "left") {
      this.selectingModel = false;
      this.modelQuery = "";
      return true;
    }
    if (key.name === "up" || key.name === "down") {
      this.modelList.move(key.name);
      return true;
    }
    if (key.name === "backspace") {
      this.modelQuery = [...this.modelQuery].slice(0, -1).join("");
      this.refreshModelList();
      return true;
    }
    if (key.name === "return") {
      const selected = this.modelList.selected;
      if (selected) this.chooseModel(selected.value ?? selected.label);
      return true;
    }
    if (!key.alt && !key.ctrl && key.text) {
      this.modelQuery += key.text;
      this.refreshModelList();
    }
    return true;
  }

  handleInput(event: InputEvent): void {
    const confirmingCtrlC = event.type === "key" && event.key.ctrl && event.key.name === "c";
    if (this.ctrlCArmedAt !== 0 && !confirmingCtrlC) this.ctrlCArmedAt = 0;
    if (confirmingCtrlC) {
      this.handleCtrlC();
      return;
    }
    if (this.handleModelPickerInput(event)) return;
    if (event.type === "paste") {
      if (!this.callbacks.onPaste?.(event.text)) this.editor.insert(event.text);
      return;
    }
    if (event.type !== "key") return;
    const key = event.key;
    if ((key.ctrl || key.alt) && key.name === "v") {
      this.callbacks.onPasteImage?.();
      return;
    }
    if (key.name === "escape" || key.name === "left") {
      if (this.help || this.peek || this.replyTarget || this.removeTarget) {
        this.help = false;
        this.peek = false;
        this.replyTarget = undefined;
        this.removeTarget = undefined;
        return;
      }
      if (!this.editor.isEmpty) this.editor.setText("");
      return;
    }
    if (key.name === "return") {
      const text = this.editor.submit().trim();
      if (text === "/model") {
        this.openModelPicker();
        return;
      }
      if (text.startsWith("/model ")) {
        const requested = text.slice("/model ".length).trim();
        const match = this.modelItems.find((item) => (item.value ?? item.label) === requested);
        if (match) this.chooseModel(match.value ?? match.label);
        else this.notice = `model is not available: ${requested}`;
        return;
      }
      if (text) {
        if (this.replyTarget) {
          this.callbacks.reply(this.replyTarget, text, this.attachments.contentWithImages(text));
          this.replyTarget = undefined;
        } else {
          this.callbacks.dispatch(
            text,
            this.dispatchModel,
            this.attachments.contentWithImages(text),
          );
        }
      } else if (this.selectedRecord) {
        this.callbacks.attach(this.selectedRecord.sessionId);
      }
      return;
    }
    if (key.name === "up" && this.editor.isEmpty) {
      this.selected = Math.max(0, this.selected - 1);
      return;
    }
    if (key.name === "down" && this.editor.isEmpty) {
      this.selected = Math.min(this.records.length - 1, this.selected + 1);
      return;
    }
    if (key.name === "right" && this.editor.isEmpty && this.selectedRecord) {
      this.callbacks.attach(this.selectedRecord.sessionId);
      return;
    }
    if (key.name === "space" && this.editor.isEmpty) {
      this.peek = !this.peek;
      return;
    }
    if (key.name === "?" && this.editor.isEmpty) {
      this.help = !this.help;
      return;
    }
    if (key.name === "f" && this.editor.isEmpty && this.selectedRecord) {
      this.replyTarget = this.selectedRecord.sessionId;
      this.peek = false;
      return;
    }
    if (key.name === "x" && this.editor.isEmpty && this.selectedRecord) {
      this.callbacks.stop(this.selectedRecord.sessionId);
      return;
    }
    if (key.name === "delete" && this.editor.isEmpty && this.selectedRecord) {
      if (this.removeTarget === this.selectedRecord.sessionId) {
        this.callbacks.remove(this.selectedRecord.sessionId);
        this.removeTarget = undefined;
      } else {
        this.removeTarget = this.selectedRecord.sessionId;
      }
      return;
    }
    if (
      this.peek &&
      this.selectedRecord?.pendingRequest &&
      (key.name === "y" || key.name === "n")
    ) {
      this.callbacks.permission(
        this.selectedRecord.sessionId,
        this.selectedRecord.pendingRequest.id,
        key.name === "y" ? "allow" : "deny",
      );
      return;
    }
    if (key.ctrl && key.name === "j") {
      this.editor.newline();
      return;
    }
    if (key.name === "backspace") this.attachments.backspace(this.editor);
    else if (["left", "right", "home", "end"].includes(key.name)) {
      this.editor.move(key.name as "left" | "right" | "home" | "end");
    } else if (key.name === "space") this.editor.insert(" ");
    else if (!key.alt && !key.ctrl && key.text) this.editor.insert(key.text);
  }

  render(): string[] {
    const width = this.width;
    const header = [
      "",
      `${MARGIN}${styleText("mu agents", { accent: true, bold: true }, this.depth)}${styleText(
        " · ordinary sessions, one runtime each",
        { dim: true },
        this.depth,
      )}`,
      "",
    ];
    const mutating = this.records.filter((record) =>
      ["starting", "working", "needs_input"].includes(record.state),
    );
    if (mutating.length > 1) {
      header.push(
        `${MARGIN}${styleText(
          `same workspace · ${mutating.length} live sessions can edit concurrently`,
          { toolMutate: true },
          this.depth,
        )}`,
        "",
      );
    }

    const tail: string[] = [];
    if (this.help) tail.push(...this.helpRows());
    else if (this.peek && this.selectedRecord) tail.push(...this.peekRows(this.selectedRecord));
    if (this.removeTarget) {
      tail.push(
        "",
        `${MARGIN}${styleText("remove row only", { toolMutate: true, bold: true }, this.depth)}${styleText(
          " · session history remains · press delete again",
          { dim: true },
          this.depth,
        )}`,
      );
    }
    if (this.notice) tail.push("", `${MARGIN}${styleText(this.notice, { dim: true }, this.depth)}`);
    tail.push("");
    const composerWidth = composerContentWidth(width);
    let composerTitle: string | undefined;
    let composerLines: string[];
    if (this.selectingModel) {
      composerTitle = styleText("model for new sessions", { accent: true, bold: true }, this.depth);
      composerLines = [
        ...(this.modelQuery
          ? [`${MARGIN}${styleText(this.modelQuery, { bold: true }, this.depth)}`]
          : []),
        ...this.modelList.render(composerWidth, this.depth),
      ];
    } else {
      if (this.replyTarget) {
        composerTitle = styleText("follow-up", { accent: true, bold: true }, this.depth);
      }
      composerLines = this.editor.render(composerWidth, this.depth);
    }
    tail.push(...composerBox(composerLines, width, this.depth, composerTitle));
    const hint = this.selectingModel
      ? "↑↓ select · enter choose · esc cancel"
      : this.ctrlCPending
        ? "press ctrl+c again to exit"
        : this.replyTarget
          ? "enter send · esc cancel"
          : "enter dispatch/attach · ↑↓ select · space peek · ? keys";
    tail.push(
      ...footer(
        {
          cwd: this.footerCwd,
          model: this.dispatchModel ?? "no model",
          hint,
        },
        width,
        this.depth,
      ),
    );

    const lines = [...header];
    if (this.records.length === 0) {
      lines.push(
        `${MARGIN}${styleText("no managed sessions", { dim: true }, this.depth)}`,
        `${MARGIN}${styleText("type a task below and press enter", { dim: true }, this.depth)}`,
        "",
      );
    } else {
      const availableRows = Math.max(3, this.height - header.length - tail.length);
      let visibleCount = Math.max(1, Math.floor(availableRows / 3));
      if (this.records.length > visibleCount) {
        // Streaming dashboards reserve a line at each edge for hidden-session
        // counts, keeping the selected record and composer inside the viewport.
        visibleCount = Math.max(1, Math.floor((availableRows - 2) / 3));
      }
      const maxStart = Math.max(0, this.records.length - visibleCount);
      const start = Math.min(maxStart, Math.max(0, this.selected - Math.floor(visibleCount / 2)));
      const end = Math.min(this.records.length, start + visibleCount);
      if (start > 0) {
        lines.push(
          `${MARGIN}${styleText(`… ${start} session${start === 1 ? "" : "s"} above`, { dim: true }, this.depth)}`,
        );
      }
      for (let index = start; index < end; index++) {
        lines.push(
          ...this.renderRow(this.records[index] as ManagedSessionRecord, index === this.selected),
        );
      }
      if (end < this.records.length) {
        const hidden = this.records.length - end;
        lines.push(
          `${MARGIN}${styleText(`… ${hidden} session${hidden === 1 ? "" : "s"} below`, { dim: true }, this.depth)}`,
        );
      }
    }
    lines.push(...tail);
    return lines;
  }

  private renderRow(record: ManagedSessionRecord, selected: boolean): string[] {
    const marker = selected ? styleText("›", { accent: true, bold: true }, this.depth) : " ";
    const finished = isRunEnded(record.state) || record.state === "failed";
    // Attaching, detaching, and restarting a worker are record updates, but they
    // must not make an already-finished run appear newly completed.
    const timestamp = finished ? (record.completedAt ?? record.updatedAt) : record.updatedAt;
    const suffix = styleText(
      ` · ${age(timestamp, this.now())}${finished ? " ago" : ""}`,
      { dim: true },
      this.depth,
    );
    const available = Math.max(10, this.width - 8);
    const name = truncateToWidth(record.name, Math.max(8, available - 24));
    const summary = truncateToWidth(record.summary, available);
    return [
      `${MARGIN}${marker} ${styleText(name, selected ? { bold: true } : {}, this.depth)} ${stateLabel(
        record.state,
        this.depth,
      )}${suffix}`,
      `${MARGIN}  ${styleText(summary, { dim: true }, this.depth)}`,
      "",
    ];
  }

  private peekRows(record: ManagedSessionRecord): string[] {
    const body = record.pendingRequest?.description ?? record.lastError ?? record.summary;
    return [
      composerRule(this.width, this.depth),
      `${MARGIN}${styleText(record.name, { bold: true }, this.depth)} ${stateLabel(record.state, this.depth)}`,
      ...wrapText(body, Math.max(10, this.width - MARGIN.length)).map((line) => `${MARGIN}${line}`),
      `${MARGIN}${styleText(record.sessionId, { dim: true }, this.depth)}`,
      ...(record.pendingRequest
        ? [`${MARGIN}${styleText("y allow · n deny", { toolMutate: true }, this.depth)}`]
        : []),
      composerRule(this.width, this.depth),
    ];
  }

  private helpRows(): string[] {
    return [
      composerRule(this.width, this.depth),
      `${MARGIN}${styleText("agent view keys", { accent: true, bold: true }, this.depth)}`,
      `${MARGIN}↑/↓ select · enter/right attach · space peek`,
      `${MARGIN}f follow-up · x stop runtime · delete remove row`,
      `${MARGIN}/model select the model for new sessions`,
      `${MARGIN}left/esc back · ctrl+c twice leaves sessions running`,
      composerRule(this.width, this.depth),
    ];
  }
}

interface ActiveConversation {
  sessionId: string;
  app: App;
  // The attached worker's mode list and current mode, kept current as it changes.
  snapshot: AgentViewAttachment;
  decoder: WireEventDecoder;
  disposePresentation?: () => Promise<void>;
}

export async function rendererRegistryForManagedProfile(
  record: Pick<ManagedSessionRecord, "profile" | "workingCwd">,
  load: typeof resolveProfile = resolveProfile,
): Promise<{ registry: RendererRegistry; dispose: () => Promise<void> }> {
  if (record.profile === DEFAULT_PROFILE) {
    return {
      registry: createRendererRegistry({ name: DEFAULT_PROFILE }, [], record.workingCwd),
      dispose: async () => {},
    };
  }

  const profile: Profile = await load(record.profile, {
    root: record.workingCwd,
    presentationOnly: true,
  });
  return {
    registry: createRendererRegistry(profile, [], record.workingCwd),
    dispose: async () => {
      await profile.runtime?.shutdown?.();
    },
  };
}

export async function runAgentView(
  args: ParsedArgs,
  options: { initialSessionId?: string; exitAfterDetach?: boolean } = {},
): Promise<number> {
  const terminal = new Terminal();
  terminal.fatalLabel = MU_FATAL_LABEL;
  if (!terminal.isTty) {
    process.stderr.write("mu: not a terminal\n");
    return 2;
  }
  const cwd = process.cwd();
  const dispatchModel = await resolveCliModel(args.model);
  const auth = await readAuthFile({ authFile: muAuthFile() }).catch(() => ({
    version: 1 as const,
    providers: {},
  }));
  const selectableModels = modelPickerItems(new ExtensionHost(), auth.providers);
  const depth = muColorDepth();
  const renderer = new FullScreenRenderer(terminal);
  const client = new AgentViewClient({ scope: scopeForCurrentProject(cwd), cwd });
  await client.connect();
  let exiting = false;
  let active: ActiveConversation | undefined;
  let attaching = false;
  let app: AgentsApp;
  const emptyTranscript: readonly string[] = [];
  const dashboardFrame = (): RenderFrame => ({
    transcript: emptyTranscript,
    managed: terminalRows(app.render(), terminal.columns),
    dirtyFrom: 0,
  });
  const paint = () => renderer.requestRender(() => active?.app.renderFrame() ?? dashboardFrame());
  const fileMentions = new FileMentions({
    root: cwd,
    ripgrep: resolveRipgrepExecutable(),
    onReady: () => {
      active?.app.refreshMentionList();
      paint();
    },
  });
  const paintInput = () => renderer.renderNow(active?.app.renderFrame() ?? dashboardFrame());

  const showError = (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    if (active) active.app.appendTranscript([`  ${message}`]);
    else app.setNotice(message);
    paint();
  };

  const detach = async () => {
    if (!active) return;
    const detached = active;
    const sessionId = detached.sessionId;
    active = undefined;
    await client.detach(sessionId).catch(showError);
    await detached.disposePresentation?.().catch(showError);
    if (options.exitAfterDetach) {
      exiting = true;
      return;
    }
    terminal.setTitle(`mu agents - ${basename(cwd) || cwd}`);
    renderer.clear();
    app.setRecords(client.records);
    paint();
  };

  const openAttachment = async (sessionId: string) => {
    if (attaching || active) return;
    attaching = true;
    let attached = false;
    let disposePresentation: (() => Promise<void>) | undefined;
    try {
      const snapshot = await client.attach(sessionId);
      attached = true;
      const record = client.records.find((candidate) => candidate.sessionId === sessionId);
      if (!record) throw new Error(`managed session ${sessionId} is no longer available`);
      const presentation = await rendererRegistryForManagedProfile(record);
      const { registry } = presentation;
      disposePresentation = presentation.dispose;
      let conversation: App;
      const setThinking = async (level: string) => {
        await client.sessionOp(sessionId, { type: "thinking", level });
        snapshot.thinking = level;
        conversation.setThinking(level, snapshot.thinkingLevels);
      };
      // As interactive /model: models, then the chosen model's levels; nothing changes
      // until a level is chosen. During a run only the current model's level can change.
      const openSessionModels = async (models: ModelPickerItem[], selected?: string) => {
        const config = await loadUserConfig(undefined, () => {});
        const current = snapshot.model;
        const levelsOf = (item: ModelPickerItem) =>
          item.label === current ? snapshot.thinkingLevels : (item.thinkingLevels ?? []);
        const openLevels = (item: ModelPickerItem, running: boolean) => {
          const isCurrent = item.label === current;
          const saved = config.thinking?.[item.label];
          const levels = levelsOf(item);
          const active = isCurrent ? snapshot.thinking : (pickerLevel(item, saved) ?? "");
          conversation.openPicker({
            title: `thinking for ${item.label.slice(item.label.indexOf("/") + 1)}${running ? " · model locked until the run ends" : ""}`,
            items: thinkingLevelRows(
              levels,
              active,
              isCurrent ? "current" : saved === active ? "saved" : undefined,
              item.defaultThinking,
            ),
            selected: active,
            onChoose: (level) => {
              if (isCurrent && level === snapshot.thinking) return;
              void (async () => {
                if (!isCurrent) {
                  await client.sessionOp(sessionId, {
                    type: "command",
                    text: `/model ${item.label}`,
                  });
                  snapshot.thinkingLevels = levels;
                }
                await setThinking(level);
                conversation.appendTranscript([
                  `  thinking set to ${level}${running ? " · from the next turn" : ""} · saved`,
                ]);
                paint();
              })().catch(showError);
            },
            ...(running ? {} : { onBack: () => void openSessionModels(models, item.label) }),
          });
          paint();
        };
        if (conversation.isRunning) {
          const item = models.find((candidate) => candidate.label === current);
          if (snapshot.thinkingLevels.length < 2 || !item) {
            conversation.appendTranscript(["  Cannot switch models during a run."]);
          } else openLevels(item, true);
          paint();
          return;
        }
        const items = currentFirst(models, current);
        conversation.openPicker({
          title: `select a model · ${items.length} available`,
          filterable: true,
          items: items.map((item) =>
            item.label === current
              ? modelListRow(item, snapshot.thinking, true)
              : modelListRow(item, pickerLevel(item, config.thinking?.[item.label]), false),
          ),
          ...(selected ? { selected } : {}),
          onChoose: (label) => {
            const item = items.find((candidate) => candidate.label === label);
            if (item && levelsOf(item).length > 1) openLevels(item, false);
            else if (label !== current) {
              void client
                .sessionOp(sessionId, { type: "command", text: `/model ${label}` })
                .catch(showError);
            }
          },
          onBack: () => conversation.openCommandMenu(),
        });
        paint();
      };
      conversation = new App({
        width: terminal.columns,
        height: terminal.rows,
        depth,
        model: snapshot.model,
        version: cliPackage.version,
        cwd: formatCwdForFooter(cwd, process.env.HOME ?? process.env.USERPROFILE),
        contextWindow: snapshot.contextWindow,
        thinkingLevels: snapshot.thinkingLevels,
        showThinking: (await loadUserConfig(undefined, () => {})).showThinking !== false,
        registry,
        callbacks: {
          ...imagePasteCallbacks(
            record.workingCwd,
            (loaded) => conversation.attachImage(loaded.image, loaded.info),
            (lines) => conversation.appendTranscript(lines),
            paint,
          ),
          onSubmit: (text, content) =>
            void withManagedImages(content, (images) =>
              client.sessionOp(sessionId, { type: "input", text, images }),
            ).catch((error) => {
              conversation.discardPendingSubmissions();
              showError(error);
            }),
          onSteer: (text, content) => {
            void withManagedImages(content, (images) =>
              client.sessionOp(sessionId, { type: "steer", text, images }),
            ).catch(showError);
            return true;
          },
          onFollowUp: (text, content) => {
            void withManagedImages(content, (images) =>
              client.sessionOp(sessionId, { type: "follow_up", text, images }),
            ).catch(showError);
            return true;
          },
          onEditQueued: (kind, text) => {
            void client
              .sessionOp(sessionId, { type: "remove_queued", kind, text })
              .catch(showError);
            return true;
          },
          onSendQueuedNow: (text) => {
            void client.sessionOp(sessionId, { type: "send_now", text }).catch(showError);
            return true;
          },
          onShell: (command) =>
            void client.sessionOp(sessionId, { type: "shell", command }).catch(showError),
          onMentionQuery: (query) => fileMentions.query(query),
          onAbort: (via) =>
            void client.sessionOp(sessionId, { type: "abort", by: "user", via }).catch(showError),
          onStopBackground: (subagentId) =>
            void client
              .sessionOp(sessionId, { type: "stop_subagent", subagentId })
              .catch(showError),
          onBackgroundTools: (toolCallIds) =>
            void client
              .sessionOp(sessionId, { type: "background_tools", toolCallIds })
              .catch(showError),
          onExit: () => void detach(),
          onDetach: () => void detach(),
          onCommand: (text) => {
            const [name = "", ...rest] = text.trim().split(/\s+/);
            if (name === "/show-thinking") {
              const choice = showThinkingChoice(conversation.showThinking, rest.join(" "));
              if ("message" in choice) {
                conversation.appendTranscript([`  ${choice.message}`]);
                return;
              }
              conversation.setShowThinking(choice.show);
              const state = choice.show ? "shown" : "hidden";
              void saveShowThinking(choice.show).then(
                () => conversation.appendTranscript([`  thinking blocks ${state} · saved`]),
                showError,
              );
              return;
            }
            if (text.trim() === "/model" && snapshot.models?.length) {
              void openSessionModels(snapshot.models);
              return;
            }
            if (text.trim() === "/permissions" && snapshot.permissionModes?.length) {
              conversation.openPicker({
                title: "update permissions",
                items: snapshot.permissionModes.map((mode) => ({
                  label: mode.label,
                  description: `${mode.description}${mode.id === snapshot.permissionMode ? " · current" : ""}`,
                  value: mode.id,
                })),
                onChoose: (id) =>
                  void client
                    .sessionOp(sessionId, { type: "permission_mode", id })
                    .catch(showError),
                onBack: () => conversation.openCommandMenu(),
              });
              return;
            }
            void client.sessionOp(sessionId, { type: "command", text }).catch(showError);
          },
          onCyclePermissionMode: () =>
            void client.sessionOp(sessionId, { type: "cycle_permission_mode" }).catch(showError),
          onPermissionReply: (requestId, outcome, remember, _source, message) =>
            void client
              .sessionOp(sessionId, {
                type: "permission_reply",
                requestId,
                outcome,
                remember,
                ...(message ? { message } : {}),
              })
              .catch(showError),
        },
      });
      conversation.setThinking(snapshot.thinking, snapshot.thinkingLevels);
      conversation.setPermissionMode(
        snapshot.permissionModes?.find((mode) => mode.id === snapshot.permissionMode),
      );
      conversation.setCommands([
        ...(snapshot.commands ?? []),
        ...(snapshot.permissionModes?.length
          ? [{ label: "permissions", description: "Choose what mu is allowed to do" }]
          : []),
      ]);
      conversation.replaceTranscript(snapshot.messages, conversation.banner());
      for (const event of snapshot.events ?? []) conversation.handleEvent(event);
      if (snapshot.isRunning) conversation.handleEvent({ type: "agent_start" });
      if (snapshot.pendingRequest) {
        conversation.handleEvent({ type: "permission_asked", request: snapshot.pendingRequest });
      }
      conversation.handleEvent({
        type: "usage_updated",
        sessionTotals: snapshot.usage,
        contextTokens: Math.round(snapshot.contextPercent * snapshot.contextWindow),
        contextPercent: snapshot.contextPercent,
      });
      active = {
        sessionId,
        app: conversation,
        snapshot,
        decoder: new WireEventDecoder(),
        disposePresentation,
      };
      disposePresentation = undefined;
      terminal.setTitle(`mu - ${basename(cwd) || cwd}`);
      renderer.clear();
      await client.resize(sessionId, terminal.columns, terminal.rows);
      paint();
    } catch (error) {
      await disposePresentation?.().catch(() => {});
      if (attached) await client.detach(sessionId).catch(() => {});
      showError(error);
    } finally {
      attaching = false;
    }
  };

  app = new AgentsApp(terminal.columns, terminal.rows, depth, {
    ...imagePasteCallbacks(
      cwd,
      (loaded) => app.attachImage(loaded),
      (lines) => app.setNotice(lines.join(" ").trim()),
      paint,
    ),
    dispatch: (prompt, model, content) => {
      const browser = args.profile === "browser" ? browserFlags(args) : {};
      void withManagedImages(content, (images) =>
        client.dispatch({
          images,
          prompt,
          cwd,
          profile: args.profile ?? DEFAULT_PROFILE,
          ...(Object.keys(browser).length > 0 ? { browser } : {}),
          model: model ?? dispatchModel,
          ...(args.permissionMode ? { permissionMode: args.permissionMode } : {}),
          ...(args.allowAll ? { allowAll: true } : {}),
          ...(args.noInstructions ? { noInstructions: true } : {}),
          ...(args.noCheckpoints ? { noCheckpoints: true } : {}),
          environment: dispatchEnvironment(),
        }),
      ).catch((error) => {
        app.restoreDraft(prompt);
        showError(error);
      });
    },
    attach: (sessionId) => void openAttachment(sessionId),
    reply: (sessionId, text, content) =>
      void withManagedImages(content, (images) =>
        client.sessionOp(sessionId, { type: "input", text, images }),
      ).catch((error) => {
        app.restoreDraft(text, sessionId);
        showError(error);
      }),
    permission: (sessionId, requestId, outcome) =>
      void client
        .sessionOp(sessionId, { type: "permission_reply", requestId, outcome })
        .catch(showError),
    stop: (sessionId) => void client.stop(sessionId).catch(showError),
    remove: (sessionId) => void client.remove(sessionId).catch(showError),
    exit: () => {
      exiting = true;
    },
  });
  app.setFooterCwd(formatCwdForFooter(cwd, process.env.HOME ?? process.env.USERPROFILE));
  app.setDispatchModels(selectableModels, dispatchModel);
  app.setRecords(client.records);
  const unsubscribe = client.subscribe((response: AgentViewResponse) => {
    app.setRecords(client.records);
    if (active && response.type === "event" && response.sessionId === active.sessionId) {
      active.app.handleEvent(active.decoder.decode(response.event));
    } else if (
      active &&
      response.type === "command_result" &&
      response.sessionId === active.sessionId
    ) {
      if (response.runtime) {
        active.snapshot.model = response.runtime.model;
        active.snapshot.contextWindow = response.runtime.contextWindow;
        active.snapshot.thinking = response.runtime.thinking;
        active.snapshot.thinkingLevels = response.runtime.thinkingLevels;
        active.app.setModel(response.runtime.model, response.runtime.contextWindow);
        active.app.setThinking(response.runtime.thinking, response.runtime.thinkingLevels);
      }
      const data = response.data as
        | CheckpointActionData
        | DiffCommandData
        | UndoPointsCommandData
        | { kind: "compaction"; status: string }
        | { kind: "permission-mode"; label: string }
        | SubagentsCommandData
        | undefined;
      if (data?.kind === "permission-mode") {
        const mode = active.snapshot.permissionModes?.find((item) => item.label === data.label);
        if (mode) active.snapshot.permissionMode = mode.id;
        active.app.setPermissionMode(mode ?? { label: data.label });
      }
      if (data?.kind === "checkpoint") {
        if (data.action === "undo" && data.prompt !== undefined) {
          active.app.restorePrompt(data.prompt);
        } else if (data.action === "redo") {
          active.app.dropRestoredPrompt();
        }
        active.app.appendTranscript(renderCheckpointCommand(data, terminal.columns, depth));
      } else if (data?.kind === "undo-points") {
        const sessionId = active.sessionId;
        active.app.openPicker({
          title: "undo through prompt",
          items: data.points.map((point) => ({
            label: point.prompt.replace(/\s+/g, " ").trim() || "(empty prompt)",
            description: `undo ${point.steps} prompt${point.steps === 1 ? "" : "s"}`,
            value: String(point.steps),
          })),
          onChoose: (steps) =>
            void client.sessionOp(sessionId, { type: "command", text: `/undo ${steps}` }),
          onBack: () => active?.app.openCommandMenu(),
        });
      } else if (data?.kind === "diff") {
        active.app.appendTranscript(renderDiffCommand(data, terminal.columns, depth));
      } else if (isCostReport(response.data)) {
        active.app.appendTranscript(renderCostCommand(response.data, terminal.columns, depth));
      } else if (data?.kind === "subagents") {
        active.app.appendTranscript(formatSubagentsOutput(data, depth));
      } else if (data?.kind !== "compaction" || data.status === "queued") {
        if (response.message) {
          active.app.appendTranscript(
            response.message.split("\n").map((line) => `${MARGIN}${line}`),
          );
        }
      }
    }
    paint();
  });

  terminal.onExit = () => {
    exiting = true;
    client.close();
  };
  terminal.start();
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
  terminal.setTitle(`mu agents - ${basename(cwd) || cwd}`);
  if (options.initialSessionId) await openAttachment(options.initialSessionId);
  const stopResize = terminal.onResize(() => {
    app.setSize(terminal.columns, terminal.rows);
    if (active) {
      active.app.setSize(terminal.columns, terminal.rows);
      void client.resize(active.sessionId, terminal.columns, terminal.rows).catch(showError);
    }
    paint();
  });
  const decoder = new InputDecoder();
  let escapeTimer: ReturnType<typeof setTimeout> | undefined;
  for (const event of decoder.push(backgroundProbe?.leftover ?? "")) {
    if (active) active.app.handleInput(event);
    else app.handleInput(event);
  }
  paint();
  try {
    for await (const chunk of process.stdin) {
      for (const event of decoder.push(String(chunk))) {
        if (active) active.app.handleInput(event);
        else app.handleInput(event);
      }
      if (decoder.pending.length > 0) {
        if (escapeTimer) clearTimeout(escapeTimer);
        escapeTimer = setTimeout(() => {
          const events = decoder.flushPending();
          for (const event of events) {
            if (active) active.app.handleInput(event);
            else app.handleInput(event);
          }
          if (events.length > 0) paintInput();
        }, 30);
      }
      paintInput();
      if (exiting) break;
    }
  } finally {
    if (escapeTimer) clearTimeout(escapeTimer);
    if (active) {
      await client.detach(active.sessionId).catch(() => {});
      await active.disposePresentation?.().catch(() => {});
    }
    unsubscribe();
    stopResize();
    client.close();
    renderer.stop();
    terminal.restore();
  }
  return 0;
}
