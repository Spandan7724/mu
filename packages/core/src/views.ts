export type WidgetSlot =
  | "header"
  | "editor.above"
  | "editor.below"
  | "footer.left"
  | "footer.right"
  | "sidebar.left"
  | "sidebar.right"
  | "overlay";
export type ViewNode =
  | string
  | { type: "text"; text: string }
  | { type: "meter"; label: string; value: number; limit: number }
  | { type: "row" | "column" | "list" | "box"; children: readonly ViewNode[] };
export interface ViewSnapshot {
  readonly columns: number;
  readonly rows: number;
  readonly sessionId: string;
  readonly model: string;
  readonly tokens: number;
  readonly limit: number;
  readonly collapsed: boolean;
  readonly focused: boolean;
  readonly slot: WidgetSlot;
  readonly colors: Readonly<Record<string, string>>;
  readonly findings: readonly string[];
}
export interface WidgetInstance {
  render(snapshot: ViewSnapshot): ViewNode;
  input?(key: string, index?: number): void;
  dispose?(): void;
}
export interface WidgetDefinition {
  id: string;
  slot: WidgetSlot;
  create(): WidgetInstance;
}
export interface ExtensionUI {
  readonly available: boolean;
  registerWidget(widget: WidgetDefinition): () => void;
  registerMessage(id: string, render: (text: string, columns: number) => ViewNode): () => void;
  invalidate(): void;
}
export type StateScope = "global" | "project" | "session";
export interface ExtensionState {
  read(scope: StateScope): Promise<{ revision: number; schema: number; value: unknown }>;
  save(scope: StateScope, revision: number, value: unknown, schema?: number): Promise<void>;
}
