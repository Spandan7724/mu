import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { TaskOutputLog } from "@mu-agent/core";
import type { FileSink } from "bun";
import { plainTerminalText } from "./terminal-text.ts";
import { MAX_OUTPUT_LINES } from "./truncate.ts";

// Output below both limits fits the in-memory buffers and the result as is.
export const SPILL_BYTES = 16_000;
export const SPILL_LINES = MAX_OUTPUT_LINES;
export const MAX_FILE_BYTES = 64 * 1024 * 1024;
// A line redrawn without a newline (a spinner) must not grow the carry forever.
const MAX_CARRY_CHARS = 64 * 1024;

// Where the current session keeps command output too long for a result (`write`)
// and the folder `read` may reach for it (`read`), which also holds the output of
// sessions this one was forked from.
export interface OutputLocation {
  write: string;
  read: string;
}

export class OutputFiles {
  constructor(private readonly locate: () => OutputLocation | undefined = () => undefined) {}

  readable(): string[] {
    const location = this.locate();
    return location ? [location.read] : [];
  }

  async create(prefix = "bash"): Promise<string | undefined> {
    const location = this.locate();
    if (!location) return undefined;
    try {
      await mkdir(location.write, { recursive: true, mode: 0o700 });
    } catch {
      return undefined;
    }
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
    return join(location.write, `${prefix}-${stamp}-${crypto.randomUUID().slice(0, 8)}.log`);
  }
}

// Collects a command's combined output, as plain text, and moves it to a file
// once it outgrows what the result can show.
export class OutputSpill {
  private pending: string[] = [];
  private carry = "";
  private bytes = 0;
  private lines = 0;
  private written = 0;
  private capped = false;
  private failed = false;
  private sink: FileSink | undefined;
  private opening: Promise<void> | undefined;
  private path: string | undefined;

  constructor(
    private readonly files: OutputFiles,
    private readonly prefix?: string,
  ) {}

  // The file being written, once it is open.
  get file(): string | undefined {
    return this.path;
  }

  // Writes to a file from now on, whatever the size.
  keep(): void {
    if (!this.opening) this.open();
  }

  flush(): void {
    try {
      void this.sink?.flush();
    } catch {}
  }

  get totalLines(): number {
    return this.lines + (this.carry ? 1 : 0);
  }

  get totalBytes(): number {
    return this.bytes + Buffer.byteLength(this.carry);
  }

  append(chunk: string): void {
    this.carry += chunk;
    const end = this.carry.lastIndexOf("\n");
    let complete: string;
    if (end >= 0) {
      complete = this.carry.slice(0, end + 1);
      this.carry = this.carry.slice(end + 1);
    } else if (this.carry.length > MAX_CARRY_CHARS) {
      complete = this.carry;
      this.carry = "";
    } else {
      return;
    }
    const text = plainTerminalText(complete);
    this.bytes += Buffer.byteLength(text);
    for (let index = text.indexOf("\n"); index >= 0; index = text.indexOf("\n", index + 1)) {
      this.lines += 1;
    }
    this.store(text);
  }

  // The saved file, or undefined when the output was short enough not to need one
  // (`keep` false) or the file could not be written.
  async finish(keep: boolean): Promise<string | undefined> {
    if (this.carry) {
      const text = plainTerminalText(this.carry);
      this.carry = "";
      this.bytes += Buffer.byteLength(text);
      this.lines += 1;
      this.store(text);
    }
    if (keep && !this.opening) this.open();
    await this.opening;
    const sink = this.sink;
    const path = this.path;
    this.sink = undefined;
    if (!sink || !path) return undefined;
    try {
      await sink.end();
    } catch {
      await rm(path, { force: true }).catch(() => {});
      return undefined;
    }
    if (!keep) {
      await rm(path, { force: true }).catch(() => {});
      return undefined;
    }
    return path;
  }

  private store(text: string): void {
    if (this.failed) return;
    if (this.sink) {
      this.write(this.sink, text);
      return;
    }
    this.pending.push(text);
    if (!this.opening && (this.bytes > SPILL_BYTES || this.lines > SPILL_LINES)) this.open();
  }

  private open(): void {
    this.opening = this.files.create(this.prefix).then((path) => {
      const pending = this.pending;
      this.pending = [];
      if (!path) {
        this.failed = true;
        return;
      }
      try {
        this.sink = Bun.file(path).writer();
        this.path = path;
        for (const text of pending) this.write(this.sink, text);
      } catch {
        this.sink = undefined;
        this.failed = true;
      }
    });
  }

  private write(sink: FileSink, text: string): void {
    if (this.capped) return;
    const size = Buffer.byteLength(text);
    if (this.written + size > MAX_FILE_BYTES) {
      this.capped = true;
      sink.write(`\n[file stopped at ${MAX_FILE_BYTES / 1024 / 1024} MiB; later output dropped]\n`);
      return;
    }
    this.written += size;
    sink.write(text);
  }
}

// A background task's complete output, kept beside the session from its first byte.
export function taskOutputLog(spill: OutputSpill): TaskOutputLog {
  spill.keep();
  return {
    append: (chunk) => spill.append(chunk),
    location: () => {
      spill.flush();
      return spill.file;
    },
    close: async () => {
      await spill.finish(true);
    },
  };
}
