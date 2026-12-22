import type { ModelInfo, Provider } from "@mu-agent/ai";
import { type Command, CommandRegistry } from "./commands.ts";
import type { AgentEvent } from "./events.ts";
import type { AgentMessage, CustomMessage } from "./messages.ts";
import type { AnyTool, ToolResult } from "./tools.ts";

// Directives returned from the defined block/modify points.
export interface ToolCallDirective {
  block?: boolean;
  reason?: string;
  args?: Record<string, unknown>;
}

export interface ToolResultDirective {
  content?: ToolResult["content"];
  isError?: boolean;
}

export interface InputDirective {
  consume?: boolean;
  text?: string;
  // Delivered to the model just before the prompt; the user's text stays as typed.
  context?: CustomMessage[];
}

export interface ToolCallHookInfo {
  toolName: string;
  toolCallId: string;
  args: Record<string, unknown>;
}

export interface ToolResultHookInfo {
  toolName: string;
  toolCallId: string;
  result: ToolResult;
  isError: boolean;
}

export type LifecycleNotification =
  | { type: "session_start"; sessionId: string }
  | { type: "session_shutdown"; sessionId: string }
  | { type: "input"; text: string }
  | { type: "model_select"; model: string };

export type LifecycleEvent = LifecycleNotification["type"];
export type ExtensionEvent = AgentEvent | LifecycleNotification;
export type ExtensionEventType = ExtensionEvent["type"];
export type ExtensionEventFor<T extends ExtensionEventType> = Extract<ExtensionEvent, { type: T }>;

// Renderers are declared here so profiles/extensions can register them before
// the TUI exists; the TUI consumes this registry in M6.
export interface ToolRenderer {
  render: (info: { toolName: string; args: unknown; result?: ToolResult }) => string[];
}

// Returns typed context messages to append before a run (and after compaction);
// they are persisted like profile context, so return nothing when unchanged.
export type ContextProvider = (
  messages: AgentMessage[],
  context: { sessionId: string },
) => AgentMessage[] | Promise<AgentMessage[]>;

export interface ExtensionAPI {
  registerSubagent?(definition: {
    id: string;
    description: string;
    prompt: string;
    context?: "isolated";
    tools?: readonly string[];
    files?: readonly string[];
    model?: string;
    automatic?: boolean;
    maxTurns?: number;
    maxCostUsd?: number;
  }): () => void;
  readonly ui?: import("./views.ts").ExtensionUI;
  readonly state?: import("./views.ts").ExtensionState;
  on<T extends ExtensionEventType>(event: T, handler: (event: ExtensionEventFor<T>) => void): void;
  onToolCall(
    handler: (
      info: ToolCallHookInfo,
    ) => ToolCallDirective | undefined | Promise<ToolCallDirective | undefined>,
  ): void;
  onToolResult(
    handler: (
      info: ToolResultHookInfo,
    ) => ToolResultDirective | undefined | Promise<ToolResultDirective | undefined>,
  ): void;
  onContext(handler: (messages: AgentMessage[]) => AgentMessage[] | Promise<AgentMessage[]>): void;
  registerContextProvider(provider: ContextProvider): void;
  onInput(
    handler: (text: string) => InputDirective | undefined | Promise<InputDirective | undefined>,
  ): void;
  registerTool(tool: AnyTool): void;
  registerCommand(command: Command): void;
  registerProvider(provider: Provider): void;
  registerModels(models: ModelInfo[]): void;
  registerRenderer(toolName: string, renderer: ToolRenderer): void;
  onDispose(cleanup: () => void | Promise<void>): void;
  log(message: string): void;
}

export interface Extension {
  name: string;
  activate: (api: ExtensionAPI) => void | Promise<void>;
  deactivate?: () => void | Promise<void>;
}

// In-process host. Loading extensions from disk is a surface concern (the
// kernel may not touch the filesystem) — the loader lives in the SDK and hands
// already-imported Extension objects to `register`.
export class ExtensionHost {
  readonly tools = new Map<string, AnyTool>();
  readonly commands = new CommandRegistry();
  readonly providers = new Map<string, Provider>();
  readonly models = new Map<string, ModelInfo>();
  readonly renderers = new Map<string, ToolRenderer>();
  readonly logs: string[] = [];

  private extensions: Extension[] = [];
  private activating = new Set<Promise<void>>();
  private shutdownPromise?: Promise<void>;
  private eventHandlers = new Map<string, ((event: ExtensionEvent) => void)[]>();
  private toolCallHooks: ((
    info: ToolCallHookInfo,
  ) => ToolCallDirective | undefined | Promise<ToolCallDirective | undefined>)[] = [];
  private toolResultHooks: ((
    info: ToolResultHookInfo,
  ) => ToolResultDirective | undefined | Promise<ToolResultDirective | undefined>)[] = [];
  private contextHooks: ((messages: AgentMessage[]) => AgentMessage[] | Promise<AgentMessage[]>)[] =
    [];
  private contextProviders: ContextProvider[] = [];
  private inputHooks: ((
    text: string,
  ) => InputDirective | undefined | Promise<InputDirective | undefined>)[] = [];

  async register(extension: Extension): Promise<void> {
    if (this.shutdownPromise) throw new Error("Extension host has shut down");
    const activation = this.activate(extension);
    this.activating.add(activation);
    try {
      await activation;
    } finally {
      this.activating.delete(activation);
    }
  }

  private async activate(extension: Extension): Promise<void> {
    // Read extension-owned properties before commit. Publishing must not call user code.
    let pending: (() => void)[] | undefined = [];
    let failed = false;
    const stage = (publish: () => void) => {
      if (failed || this.shutdownPromise) return;
      if (pending) pending.push(publish);
      else publish();
    };
    const put = <T>(map: Map<string, T>, key: string, value: T) => stage(() => map.set(key, value));
    const cleanups: (() => void | Promise<void>)[] = [];
    const owner: Extension = {
      name: extension.name,
      activate: extension.activate,
      deactivate: async () => {
        for (const cleanup of cleanups.reverse()) {
          try {
            await cleanup();
          } catch (error) {
            this.logs.push(`[${owner.name}] disposal failed: ${String(error)}`);
          }
        }
        await extension.deactivate?.();
      },
    };
    const api: ExtensionAPI = {
      onDispose: (cleanup) => {
        if (failed || this.shutdownPromise)
          throw new Error("Cannot register cleanup after disposal");
        cleanups.push(cleanup);
      },
      on: (event, handler) =>
        stage(() => {
          const list = this.eventHandlers.get(event) ?? [];
          list.push(handler as (event: ExtensionEvent) => void);
          this.eventHandlers.set(event, list);
        }),
      onToolCall: (handler) => stage(() => this.toolCallHooks.push(handler)),
      onToolResult: (handler) => stage(() => this.toolResultHooks.push(handler)),
      onContext: (handler) => stage(() => this.contextHooks.push(handler)),
      registerContextProvider: (provider) => stage(() => this.contextProviders.push(provider)),
      onInput: (handler) => stage(() => this.inputHooks.push(handler)),
      registerTool: (tool) => put(this.tools, tool.name, tool),
      registerCommand: (command) => stage(this.commands.prepareRegistration(command)),
      registerProvider: (provider) => put(this.providers, provider.id, provider),
      registerModels: (models) => {
        for (const model of models) put(this.models, `${model.provider}/${model.id}`, model);
      },
      registerRenderer: (name, renderer) => put(this.renderers, name, renderer),
      log: (message) => void this.logs.push(`[${extension.name}] ${message}`),
    };
    try {
      await extension.activate(api);
      if (this.shutdownPromise) throw new Error("Extension host has shut down");
      for (const publish of pending) publish();
      this.extensions.push(owner);
    } catch (error) {
      failed = true;
      await this.deactivate(owner);
      throw error;
    } finally {
      pending = undefined;
    }
  }

  private async deactivate(extension: Extension): Promise<void> {
    try {
      await extension.deactivate?.();
    } catch (error) {
      this.logs.push(
        `[${extension.name}] cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shutdownPromise = Promise.resolve().then(async () => {
      await Promise.allSettled(this.activating);
      for (const extension of this.extensions.reverse()) await this.deactivate(extension);
      this.extensions = [];
    });
    // Keep tool handles available for callers that rely on a tool's own shutdown error.
    this.commands.clear();
    this.providers.clear();
    this.models.clear();
    this.renderers.clear();
    this.eventHandlers.clear();
    this.toolCallHooks.length = 0;
    this.toolResultHooks.length = 0;
    this.contextHooks.length = 0;
    this.contextProviders.length = 0;
    this.inputHooks.length = 0;
    return this.shutdownPromise;
  }

  emit(event: AgentEvent): void {
    for (const handler of this.eventHandlers.get(event.type) ?? []) {
      try {
        void Promise.resolve(handler(event)).catch((error: unknown) => {
          this.logs.push(
            `[extension observer] ${event.type}: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
      } catch (error) {
        this.logs.push(
          `[extension observer] ${event.type}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  emitLifecycle(event: LifecycleNotification): void {
    for (const handler of this.eventHandlers.get(event.type) ?? []) {
      try {
        void Promise.resolve(handler(event)).catch((error: unknown) => {
          this.logs.push(
            `[extension observer] ${event.type}: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
      } catch (error) {
        this.logs.push(
          `[extension observer] ${event.type}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  findModel(ref: string): ModelInfo | undefined {
    const slash = ref.indexOf("/");
    if (slash !== -1) return this.models.get(ref);
    return [...this.models.values()].find((model) => model.id === ref);
  }

  // First extension to block wins; arg rewrites chain through all of them.
  async runToolCallHooks(info: ToolCallHookInfo): Promise<ToolCallDirective | undefined> {
    let args = info.args;
    for (const hook of this.toolCallHooks) {
      const directive = await hook({ ...info, args });
      if (directive?.block) return directive;
      if (directive?.args) args = directive.args;
    }
    return args === info.args ? undefined : { args };
  }

  async runToolResultHooks(info: ToolResultHookInfo): Promise<ToolResultDirective | undefined> {
    let content = info.result.content;
    let isError = info.isError;
    let touched = false;
    for (const hook of this.toolResultHooks) {
      const directive = await hook({ ...info, result: { ...info.result, content }, isError });
      if (!directive) continue;
      if (directive.content) {
        content = directive.content;
        touched = true;
      }
      if (directive.isError !== undefined) {
        isError = directive.isError;
        touched = true;
      }
    }
    return touched ? { content, isError } : undefined;
  }

  async runContextHooks(messages: AgentMessage[]): Promise<AgentMessage[]> {
    let current = messages;
    for (const hook of this.contextHooks) current = await hook(current);
    return current;
  }

  // Each provider sees the messages earlier providers returned.
  async runContextProviders(
    messages: AgentMessage[],
    context: { sessionId: string },
  ): Promise<AgentMessage[]> {
    const added: AgentMessage[] = [];
    for (const provider of this.contextProviders) {
      try {
        added.push(...(await provider([...messages, ...added], context)));
      } catch (error) {
        this.logs.push(
          `[extension context] ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return added;
  }

  // A consuming handler stops the chain: the input never reaches the agent.
  async runInputHooks(text: string): Promise<InputDirective | undefined> {
    let current = text;
    const context: CustomMessage[] = [];
    for (const hook of this.inputHooks) {
      const directive = await hook(current);
      if (directive?.consume)
        return { consume: true, ...(directive.text !== undefined ? { text: directive.text } : {}) };
      if (directive?.text !== undefined) current = directive.text;
      if (directive?.context) context.push(...directive.context);
    }
    if (current === text && context.length === 0) return undefined;
    return {
      ...(current !== text ? { text: current } : {}),
      ...(context.length > 0 ? { context } : {}),
    };
  }

  get hasContextHooks(): boolean {
    return this.contextHooks.length > 0;
  }
}
