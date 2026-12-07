// Process manager. A core service rather than something buried in a bash tool,
// because automation and computer-use profiles need background work too.
// Spawning itself is injected — the kernel does not know what a directory is.

export interface ManagedProcessHandle {
  write: (data: string) => void;
  // False for a process spawned without an input stream (a moved foreground command).
  acceptsInput?: boolean;
  resize: (cols: number, rows: number) => void;
  detach: () => void;
  // Must terminate the whole process tree: a shell that started a server
  // leaves descendants holding ports and files otherwise.
  kill: () => void;
  // Resolves with the exit code (null when killed by a signal).
  exited: Promise<number | null>;
}

export interface SpawnRequest {
  command: string;
  onOutput: (chunk: string) => void;
  cols: number;
  rows: number;
}

export type Spawner = (request: SpawnRequest) => ManagedProcessHandle;

export type TaskStatus = "running" | "exited" | "killed";

export interface TaskInfo {
  id: string;
  command: string;
  status: TaskStatus;
  exitCode: number | null;
  startedAt: number;
  endedAt?: number;
  outputBytes: number;
  truncated: boolean;
  detached: boolean;
  acceptsInput?: false;
  // Where the task's complete output is kept, when the host keeps a copy.
  outputLog?: string;
}

// A complete copy of a task's output, kept by the host outside the kernel. The
// kernel buffers only a head and a tail, so this is what a reader is pointed at
// once output was dropped.
export interface TaskOutputLog {
  append: (chunk: string) => void;
  // Undefined until the copy exists. Asking brings it up to date for a reader.
  location: () => string | undefined;
  close: () => Promise<void>;
}

export type TaskOutputLogs = (task: { id: string; command: string }) => TaskOutputLog | undefined;

const HEAD_BYTES = 8_000;
const TAIL_BYTES = 8_000;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function concatBytes(
  left: Uint8Array<ArrayBufferLike>,
  right: Uint8Array<ArrayBufferLike>,
): Uint8Array<ArrayBufferLike> {
  if (left.length === 0) return right.slice();
  if (right.length === 0) return left;
  const joined = new Uint8Array(left.length + right.length);
  joined.set(left);
  joined.set(right, left.length);
  return joined;
}

function utf8PrefixLength(bytes: Uint8Array<ArrayBufferLike>, limit: number): number {
  let end = Math.min(bytes.length, Math.max(0, limit));
  while (end > 0 && (bytes[end] ?? 0) >= 0x80 && (bytes[end] ?? 0) < 0xc0) end -= 1;
  if (end === bytes.length) return end;
  const first = bytes[end] ?? 0;
  const width = first < 0x80 ? 1 : first < 0xe0 ? 2 : first < 0xf0 ? 3 : 4;
  return end + width <= limit ? end + width : end;
}

function utf8SuffixStart(bytes: Uint8Array<ArrayBufferLike>, minimum: number): number {
  let start = Math.max(0, minimum);
  while (start < bytes.length && (bytes[start] ?? 0) >= 0x80 && (bytes[start] ?? 0) < 0xc0) {
    start += 1;
  }
  return start;
}

// Head + tail with the middle dropped. An unbounded buffer on a chatty dev
// server is a real way to exhaust memory, and the gap is reported honestly.
export class OutputBuffer {
  private head: Uint8Array<ArrayBufferLike> = new Uint8Array();
  private tail: Uint8Array<ArrayBufferLike> = new Uint8Array();
  private headComplete = false;
  private total = 0;

  constructor(
    private headLimit = HEAD_BYTES,
    private tailLimit = TAIL_BYTES,
  ) {}

  append(chunk: string): void {
    let bytes: Uint8Array<ArrayBufferLike> = encoder.encode(chunk);
    this.total += bytes.length;
    if (!this.headComplete && this.head.length < this.headLimit) {
      const room = this.headLimit - this.head.length;
      const take = utf8PrefixLength(bytes, room);
      this.head = concatBytes(this.head, bytes.subarray(0, take));
      bytes = bytes.subarray(take);
      if (bytes.length === 0) return;
      this.headComplete = true;
    }
    this.tail = concatBytes(this.tail, bytes);
    if (this.tail.length > this.tailLimit) {
      const excess = this.tail.length - this.tailLimit;
      this.tail = this.tail.slice(utf8SuffixStart(this.tail, excess));
    }
  }

  get bytes(): number {
    return this.total;
  }

  get truncated(): boolean {
    return this.droppedBytes > 0;
  }

  read(): string {
    const head = decoder.decode(this.head);
    const tail = decoder.decode(this.tail);
    if (this.droppedBytes === 0) return head + tail;
    return `${head}\n\n… [${this.droppedBytes} bytes omitted] …\n\n${tail}`;
  }

  // Everything appended since a source-stream position. Returns the new
  // position so the caller can poll incrementally; if the reader fell behind
  // data we already discarded, it is told so rather than silently skipped.
  readSince(position: number): { text: string; offset: number; gap: boolean } {
    if (position >= this.total) return { text: "", offset: this.total, gap: false };
    const tailStart = this.total - this.tail.length;

    // Still inside the head we retained verbatim.
    if (position < this.head.length) {
      const headPart = decoder.decode(this.head.slice(position));
      const gap = tailStart > this.head.length;
      const text = gap
        ? `${headPart}\n\n… [output omitted] …\n\n${decoder.decode(this.tail)}`
        : headPart + decoder.decode(this.tail);
      return { text, offset: this.total, gap };
    }

    if (position < tailStart) {
      // The reader fell behind: hand back everything retained plus a marker.
      return {
        text: `… [output omitted] …\n\n${decoder.decode(this.tail)}`,
        offset: this.total,
        gap: true,
      };
    }
    return {
      text: decoder.decode(this.tail.slice(position - tailStart)),
      offset: this.total,
      gap: false,
    };
  }

  private get droppedBytes(): number {
    return this.total - this.head.length - this.tail.length;
  }
}

interface Task {
  info: TaskInfo;
  buffer: OutputBuffer;
  log: TaskOutputLog | undefined;
  handle: ManagedProcessHandle;
  readOffset: number;
  killRequested: boolean;
  // Resolves once the exit is recorded and the log closed.
  settled: Promise<void>;
}

export interface ProcessEvents {
  onStarted?: (task: TaskInfo) => void;
  onOutput?: (taskId: string, chunk: string) => void;
  onExited?: (task: TaskInfo) => void;
}

export class ProcessManager {
  private tasks = new Map<string, Task>();
  private counter = 0;

  constructor(
    private spawn: Spawner,
    private events: ProcessEvents = {},
    private logs?: TaskOutputLogs,
  ) {}

  setEvents(events: ProcessEvents): void {
    this.events = events;
  }

  start(command: string, size: { cols?: number; rows?: number } = {}): TaskInfo {
    const prepared = this.prepare(command, Date.now());
    const handle = this.spawn({
      command,
      cols: size.cols ?? 80,
      rows: size.rows ?? 24,
      onOutput: prepared.onOutput,
    });
    return this.register(prepared, handle);
  }

  // Takes over a process that is already running, such as a foreground command the
  // user moved to the background. `output` is what it printed so far; the returned
  // sink receives everything it prints from now on. A `log` given here already
  // holds `output`, and replaces the one the manager would create.
  adopt(
    command: string,
    handle: ManagedProcessHandle,
    options: { startedAt: number; output?: string; log?: TaskOutputLog },
  ): { task: TaskInfo; onOutput: (chunk: string) => void } {
    const prepared = this.prepare(command, options.startedAt, options.log);
    if (options.output) {
      prepared.buffer.append(options.output);
      if (!options.log) prepared.log?.append(options.output);
      prepared.info.outputBytes = prepared.buffer.bytes;
      prepared.info.truncated = prepared.buffer.truncated;
    }
    const task = this.register(prepared, handle);
    return { task, onOutput: prepared.onOutput };
  }

  private prepare(command: string, startedAt: number, adoptedLog?: TaskOutputLog) {
    const id = `task_${++this.counter}`;
    const buffer = new OutputBuffer();
    const log = adoptedLog ?? this.logs?.({ id, command });
    const info: TaskInfo = {
      id,
      command,
      status: "running",
      exitCode: null,
      startedAt,
      outputBytes: 0,
      truncated: false,
      detached: false,
    };
    const onOutput = (chunk: string) => {
      buffer.append(chunk);
      log?.append(chunk);
      info.outputBytes = buffer.bytes;
      info.truncated = buffer.truncated;
      this.events.onOutput?.(id, chunk);
    };
    return { info, buffer, log, onOutput };
  }

  private register(
    { info, buffer, log }: { info: TaskInfo; buffer: OutputBuffer; log: TaskOutputLog | undefined },
    handle: ManagedProcessHandle,
  ): TaskInfo {
    if (handle.acceptsInput === false) info.acceptsInput = false;
    const task: Task = {
      info,
      buffer,
      log,
      handle,
      readOffset: 0,
      killRequested: false,
      settled: Promise.resolve(),
    };
    this.tasks.set(info.id, task);
    this.events.onStarted?.(this.snapshot(task));

    // The log is closed before the exit is announced, so whoever reads it then
    // finds all of it.
    task.settled = handle.exited.then(async (code) => {
      if (info.status === "running") {
        info.status = task.killRequested || code === null ? "killed" : "exited";
      }
      info.exitCode = code;
      info.endedAt = Date.now();
      await log?.close().catch(() => {});
      this.events.onExited?.(this.snapshot(task));
    });

    return this.snapshot(task);
  }

  private snapshot(task: Task): TaskInfo {
    const outputLog = task.log?.location();
    return { ...task.info, ...(outputLog ? { outputLog } : {}) };
  }

  get(id: string): TaskInfo | undefined {
    const task = this.tasks.get(id);
    return task ? this.snapshot(task) : undefined;
  }

  list(): TaskInfo[] {
    return [...this.tasks.values()].map((task) => this.snapshot(task));
  }

  get runningCount(): number {
    return [...this.tasks.values()].filter((t) => t.info.status === "running").length;
  }

  // "new" reads what arrived since the last read and marks it read; "peek" reads
  // the same without marking it.
  output(
    id: string,
    since?: "start" | "new" | "peek",
  ): { text: string; truncated: boolean; gap: boolean } | undefined {
    const task = this.tasks.get(id);
    if (!task) return undefined;
    const truncated = task.buffer.truncated;
    if (since === "peek") {
      const { text, gap } = task.buffer.readSince(task.readOffset);
      return { text, truncated, gap };
    }
    if (since === "new") {
      const { text, offset, gap } = task.buffer.readSince(task.readOffset);
      task.readOffset = offset;
      return { text, truncated, gap };
    }
    task.readOffset = task.buffer.bytes;
    return { text: task.buffer.read(), truncated, gap: truncated };
  }

  writeStdin(id: string, data: string): boolean {
    const task = this.tasks.get(id);
    if (!task || task.info.status !== "running" || task.info.acceptsInput === false) return false;
    task.handle.write(data);
    return true;
  }

  resize(id: string, cols: number, rows: number): boolean {
    const task = this.tasks.get(id);
    if (!task || task.info.status !== "running" || cols <= 0 || rows <= 0) return false;
    task.handle.resize(cols, rows);
    return true;
  }

  resizeAll(cols: number, rows: number): void {
    for (const task of this.tasks.values()) {
      if (task.info.status === "running") task.handle.resize(cols, rows);
    }
  }

  detach(id: string): boolean {
    const task = this.tasks.get(id);
    if (!task || task.info.status !== "running" || task.info.detached) return false;
    task.info.detached = true;
    task.handle.detach();
    return true;
  }

  kill(id: string): boolean {
    const task = this.tasks.get(id);
    if (!task || task.info.status !== "running" || task.killRequested) return false;
    task.killRequested = true;
    task.handle.kill();
    return true;
  }

  // Session-scoped lifecycle: everything this session started is killed when it
  // ends, unless a task was explicitly detached.
  stopAll(): void {
    this.requestStops();
  }

  async killAll(): Promise<void> {
    const exits = this.requestStops();
    await Promise.allSettled(exits);
  }

  private requestStops(): Promise<unknown>[] {
    const exits: Promise<unknown>[] = [];
    for (const task of this.tasks.values()) {
      if (task.info.status === "running" && !task.info.detached) {
        exits.push(task.settled);
        if (!task.killRequested) {
          task.killRequested = true;
          task.handle.kill();
        }
      }
    }
    return exits;
  }

  async wait(id: string): Promise<TaskInfo | undefined> {
    const task = this.tasks.get(id);
    if (!task) return undefined;
    await task.settled;
    return this.get(id);
  }
}

// Exit notifications wake an idle agent through the follow-up queue — this is
// how "tell me when the build finishes" works without polling.
export function exitNotification(task: TaskInfo, stoppedByUser = false): string {
  if (stoppedByUser) {
    const seconds = Math.round(((task.endedAt ?? Date.now()) - task.startedAt) / 1000);
    return `The user you are working with stopped background task ${task.id} (${task.command}) themselves after ${seconds}s, before it finished; it did not fail. Use task_output to read what it printed.`;
  }
  const outcome =
    task.status === "killed"
      ? "was killed"
      : task.exitCode === 0
        ? "finished successfully"
        : `failed with exit code ${task.exitCode}`;
  const duration = task.endedAt ? `${task.endedAt - task.startedAt}ms` : "unknown duration";
  const saved =
    task.truncated && task.outputLog ? ` Its full output is saved at ${task.outputLog}.` : "";
  return `Background task ${task.id} (${task.command}) ${outcome} after ${duration}. Use task_output to read its output.${saved}`;
}
