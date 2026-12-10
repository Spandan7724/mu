import { recordCopy } from "./copies.ts";
import { VERSION } from "./version.ts";

recordCopy("@mu-agent/tui", VERSION);

export * from "./components.ts";
export * from "./input.ts";
export * from "./markdown.ts";
export * from "./renderer.ts";
export * from "./sanitize.ts";
export * from "./screen.ts";
export * from "./screen-ansi.ts";
export * from "./screen-buffer.ts";
export * from "./screen-frames.ts";
export * from "./screen-headless.ts";
export * from "./screen-layout.ts";
export * from "./screen-scroll.ts";
export * from "./screen-writer.ts";
export * from "./style.ts";
export * from "./syntax-highlight.ts";
export * from "./terminal.ts";
export * from "./terminal-background.ts";
export { VERSION } from "./version.ts";
export * from "./width.ts";
export * from "./wrap.ts";
