import type { Ref } from "./refs.ts";

export interface NodeStates {
  checked?: "true" | "false" | "mixed";
  expanded?: boolean;
  selected?: boolean;
  disabled?: boolean;
  required?: boolean;
  focused?: boolean;
  invalid?: boolean;
  pressed?: boolean;
  readonly?: boolean;
  level?: number;
}

export type NodeKind = "interactive" | "text" | "container" | "frame";

// What a form control asks for beyond its label (captured on request).
export interface FieldDetails {
  type: string;
  help?: string;
  placeholder?: string;
  maxLength?: number;
  min?: string;
  max?: string;
  pattern?: string;
  accept?: string;
  multiple?: boolean;
  // Radios of one question share it.
  group?: string;
  // Text a custom dropdown shows beside its input: its choice, or its placeholder.
  shown?: string;
  // Names of the files a file input holds.
  files?: string[];
}

export interface PageNode {
  kind: NodeKind;
  role: string;
  name: string;
  value?: string;
  states: NodeStates;
  url?: string;
  ref?: Ref;
  backendNodeId?: number;
  frameId: string;
  box?: { x: number; y: number; w: number; h: number };
  inViewport: boolean;
  editable?: "text" | "rich" | "secret" | "otp";
  // Full length of text this node's name was truncated from, when it was.
  textLength?: number;
  // Text split where interactive children sit inline (text blocks only).
  segments?: string[];
  options?: string[];
  optionCount?: number;
  cursorOnly?: boolean;
  // A container that takes keyboard focus; it gets a ref even without a name.
  focusable?: boolean;
  // Form and dialog context, for consequential-action classification.
  form?: { post: boolean; submit?: boolean; submitLabel?: string };
  dialogTitle?: string;
  field?: FieldDetails;
  children: PageNode[];
}

export interface PageModel {
  documentId: string;
  url: string;
  title: string;
  viewport: { width: number; height: number; scrollX: number; scrollY: number; pageHeight: number };
  root: PageNode;
  modal?: PageNode;
  // Interactive nodes left out of a viewport-scoped capture.
  offscreen: { above: number; below: number };
  frames: number;
  // Values of secret fields on the page, for redaction; never rendered.
  secrets: string[];
  // The ref table was reset because the main document changed since the last capture.
  newDocument: boolean;
  // Frames that could not be captured (for example, still loading).
  frameErrors: string[];
}
