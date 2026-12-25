import { tool } from "@mu-agent/agent";
import {
  errorResult,
  type ManagedProcessHandle,
  OutputBuffer,
  type ProcessManager,
  type ToolResult,
} from "@mu-agent/core";
import { z } from "zod";
import { type ChangedFile, type CommandChanges, changedFilesNote } from "../command-changes.ts";
import { type OutputFiles, OutputSpill, taskOutputLog } from "../output-file.ts";
import { shellCommand, shellEnv, terminateProcessTree } from "../shell.ts";
import { isInspectionShellCommand, isSingleRipgrepCommand } from "../shell-inspection.ts";
import { shellPermissionTargets } from "../shell-permissions.ts";
import { plainTerminalText } from "../terminal-text.ts";
import { truncateOutput, withNotice } from "../truncate.ts";

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;
const STREAM_UPDATE_INTERVAL_MS = 80;
const TERMINATION_GRACE_MS = 1_000;

type OutputStream = "stdout" | "stderr";
type OutputChunk = (text: string, stream: OutputStream) => void;

interface SpawnResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  // Output was dropped from the middle of stdout or stderr.
  truncated?: boolean;
  // The process was handed over through BackgroundHandOff and is still running.
  backgrounded?: boolean;
}

export interface BackgroundHandOff {
  // Fires when the user moves the running command to the background.
  signal: AbortSignal;
  // The spawner has released its timeout and abort handling; the returned sink
  // receives everything the process prints from now on.
  adopt: (handle: ManagedProcessHandle) => (chunk: string) => void;
}

export interface BashDeps {
  root: string;
  // When present, `run_in_background: true` hands the command to it.
  processes?: ProcessManager;
  // When present, foreground commands that may change state report the files they changed.
  changes?: CommandChanges;
  // When present, output too long for the result is saved to a file the model can search.
  outputs?: OutputFiles;
  // Injectable so tests never spawn real processes.
  spawn?: (
    command: string,
    cwd: string,
    signal: AbortSignal,
    timeoutMs: number,
    onOutput?: OutputChunk,
    background?: BackgroundHandOff,
  ) => Promise<SpawnResult>;
}

async function readProcessStream(
  stream: ReadableStream<Uint8Array>,
  kind: OutputStream,
  onOutput?: OutputChunk | undefined,
): Promise<{ text: string; truncated: boolean }> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const output = new OutputBuffer();

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    const text = decoder.decode(value, { stream: true });
    if (!text) continue;
    output.append(text);
    onOutput?.(text, kind);
  }

  const final = decoder.decode();
  if (final) {
    output.append(final);
    onOutput?.(final, kind);
  }
  return { text: output.read(), truncated: output.truncated };
}

async function defaultSpawn(
  command: string,
  cwd: string,
  signal: AbortSignal,
  timeoutMs: number,
  onOutput?: OutputChunk,
  background?: BackgroundHandOff,
): Promise<SpawnResult> {
  const proc = Bun.spawn(shellCommand(command), {
    cwd,
    // `detached` creates the POSIX process group used by
    // terminateProcessTree. Windows taskkill can walk descendants directly.
    detached: process.platform !== "win32",
    env: shellEnv(),
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    windowsHide: true,
  });

  let timedOut = false;
  let escalation: ReturnType<typeof setTimeout> | undefined;
  const terminate = () => {
    terminateProcessTree(proc, "SIGTERM");
    escalation ??= setTimeout(() => terminateProcessTree(proc, "SIGKILL"), TERMINATION_GRACE_MS);
  };
  const timer = setTimeout(() => {
    timedOut = true;
    terminate();
  }, timeoutMs);
  const onAbort = terminate;
  signal.addEventListener("abort", onAbort, { once: true });

  let sink: OutputChunk | undefined = onOutput;
  const forward: OutputChunk = (text, stream) => sink?.(text, stream);
  const finished = Promise.all([
    readProcessStream(proc.stdout, "stdout", forward),
    readProcessStream(proc.stderr, "stderr", forward),
    proc.exited,
  ]).then(
    ([stdout, stderr, exitCode]): SpawnResult => ({
      stdout: stdout.text,
      stderr: stderr.text,
      exitCode,
      timedOut,
      truncated: stdout.truncated || stderr.truncated,
    }),
  );

  let onBackground: (() => void) | undefined;
  const moved = new Promise<SpawnResult>((resolve) => {
    if (!background) return;
    onBackground = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      const adopted = background.adopt({
        acceptsInput: false,
        write: () => {},
        resize: () => {},
        detach: () => {},
        kill: terminate,
        exited: finished.then((result) => result.exitCode),
      });
      sink = (text) => adopted(text);
      resolve({ stdout: "", stderr: "", exitCode: null, timedOut: false, backgrounded: true });
    };
    if (background.signal.aborted) onBackground();
    else background.signal.addEventListener("abort", onBackground, { once: true });
  });

  try {
    return await Promise.race([finished, moved]);
  } finally {
    clearTimeout(timer);
    if (escalation) clearTimeout(escalation);
    signal.removeEventListener("abort", onAbort);
    if (onBackground) background?.signal.removeEventListener("abort", onBackground);
  }
}

function formatSeconds(ms: number): string {
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function streamingUpdates(update: (text: string) => void) {
  let buffered = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stderrStarted = false;

  const flush = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    if (!buffered) return;
    update(buffered);
    buffered = "";
  };

  return {
    push(text: string, stream: OutputStream) {
      if (stream === "stderr" && !stderrStarted) {
        buffered += `${buffered.endsWith("\n") || buffered.length === 0 ? "" : "\n"}[stderr]\n`;
        stderrStarted = true;
      }
      buffered += text;
      timer ??= setTimeout(flush, STREAM_UPDATE_INTERVAL_MS);
    },
    flush,
  };
}

const BASH_GUIDELINES = [
  "Use rg for content search and rg --files for file discovery; if rg is unavailable, use the platform's native search commands. Run search, builds, tests, and other inspection through bash, which uses the shell named in the environment (PowerShell on Windows).",
  "Keep searches shell-simple and inspection-safe: do not add printf/echo headings, pipe to sort, or redirect stderr. Use rg --sort path, --no-messages, and repeated -e arguments.",
  "Keep each shell pattern simply quoted; never splice quote characters inside a shell regex.",
  "During repository exploration, batch read-only bash inspection, search and narrow first, then read only the relevant line ranges instead of whole files unless full context is needed.",
];

export function bashTool(deps: BashDeps) {
  const spawn = deps.spawn ?? defaultSpawn;
  return tool({
    name: "bash",
    promptGuidelines: BASH_GUIDELINES,
    changesState: ({ command, run_in_background }) =>
      run_in_background === true || !isInspectionShellCommand(command),
    isConcurrencySafe: ({ command, run_in_background }) =>
      run_in_background !== true && isInspectionShellCommand(command),
    permissionScope: ({ command, run_in_background }) =>
      run_in_background !== true && isInspectionShellCommand(command) ? "bash:inspect" : "bash",
    permissionPattern: ({ command }) => command,
    permissionTargets: ({ command, run_in_background }) =>
      shellPermissionTargets(command, { background: run_in_background === true }),
    canBackground: ({ run_in_background }) =>
      run_in_background !== true && deps.processes !== undefined,
    description:
      "Run a command with the platform-native shell in the session root. For repository exploration, batch read-only inspection and narrow before reading. Keep searches inspection-safe: do not add printf/echo headings, pipe to sort, or redirect stderr; use rg --sort path, --no-messages, and repeated -e arguments. Keep each pattern simply quoted and never splice quote characters inside a shell regex. Read only relevant line ranges unless full context is needed. Prefer edit for targeted changes and write for new files or full rewrites. For repetitive or multi-file changes, use shell commands or Python scripts when more efficient. Inspect the resulting diff and verify scripted changes.",
    inputSchema: z.object({
      command: z.string().describe("The shell command to run"),
      description: z
        .string()
        .optional()
        .describe("A short description of what this command does, for the user"),
      timeoutMs: z.number().int().positive().max(MAX_TIMEOUT_MS).optional(),
      run_in_background: z
        .boolean()
        .optional()
        .describe(
          "Start the command in the background and return a task id immediately. Its exit is reported to you automatically, mid-turn or by waking you, so there is no need to poll it",
        ),
    }),
    execute: async (
      { command, timeoutMs, run_in_background },
      { signal, update, background, model },
    ): Promise<ToolResult | string> => {
      if (signal.aborted) return errorResult("Aborted before the command started.");

      if (run_in_background) {
        if (!deps.processes) {
          return errorResult("Background execution is not available in this session.");
        }
        const task = deps.processes.start(command);
        return {
          content: [
            {
              type: "text",
              text: `Started ${task.id} in the background. Its exit is reported to you automatically, mid-turn or by waking you, so keep working or end your turn. Use task_output with timeoutMs only when you need its result now; task_kill stops it.`,
            },
          ],
          details: { taskId: task.id, command, background: true },
        };
      }

      const changes = isInspectionShellCommand(command) ? undefined : deps.changes;
      const before = changes ? await changes.before(signal).catch(() => undefined) : undefined;
      if (signal.aborted) return errorResult("Aborted before the command started.");

      const startedAt = Date.now();
      const live = streamingUpdates(update);
      const printed = new OutputBuffer();
      const spill = deps.outputs ? new OutputSpill(deps.outputs) : undefined;
      const processes = deps.processes;
      let movedTo: string | undefined;
      let result: SpawnResult;
      try {
        result = await spawn(
          command,
          deps.root,
          signal,
          timeoutMs ?? DEFAULT_TIMEOUT_MS,
          (text, stream) => {
            printed.append(text);
            spill?.append(text);
            live.push(text, stream);
          },
          processes
            ? {
                signal: background,
                adopt: (handle) => {
                  const adopted = processes.adopt(command, handle, {
                    startedAt,
                    output: printed.read(),
                    ...(spill ? { log: taskOutputLog(spill) } : {}),
                  });
                  movedTo = adopted.task.id;
                  return adopted.onOutput;
                },
              }
            : undefined,
        );
      } catch (error) {
        await spill?.finish(false);
        throw error;
      } finally {
        live.flush();
      }
      const durationMs = Date.now() - startedAt;

      if (result.backgrounded && movedTo) {
        const sofar = plainTerminalText(printed.read()).trimEnd();
        const body = sofar
          ? `\n\nOutput so far:\n${withNotice(truncateOutput(sofar), "command produced a lot of output")}`
          : "";
        return {
          content: [
            {
              type: "text",
              text: `The user moved this command to the background as ${movedTo} after ${formatSeconds(durationMs)} so they can keep working; it is still running. Do not wait for it, sleep, or poll it: continue only with work that does not depend on its result, otherwise end your turn. You will be notified when it exits; task_output reads it and task_kill stops it.${body}`,
            },
          ],
          details: { taskId: movedTo, command, background: true, movedAfterMs: durationMs },
        };
      }

      const changed: ChangedFile[] =
        changes && before ? await changes.after(before, model !== undefined).catch(() => []) : [];
      const changedDetails = changed.length > 0 ? { changedFiles: changed } : {};
      const note = changed.length > 0 ? `\n\n${changedFilesNote(changed)}` : "";

      const parts: string[] = [];
      const stdout = plainTerminalText(result.stdout);
      const stderr = plainTerminalText(result.stderr);
      if (stdout.trim()) parts.push(stdout.trimEnd());
      if (stderr.trim()) parts.push(`[stderr]\n${stderr.trimEnd()}`);
      const shown = truncateOutput(parts.join("\n\n") || "(no output)");
      const truncated = shown.truncated || result.truncated === true;
      const outputFile = spill ? await spill.finish(truncated) : undefined;
      const body = outputFile
        ? `${shown.text}\n\n[output truncated: the middle was dropped. The full output (${spill?.totalLines} lines) is saved at ${outputFile}; search it with rg -n or read the line ranges you need rather than rerunning the command.]`
        : withNotice({ text: shown.text, truncated }, "command produced a lot of output");
      const fileDetails =
        outputFile && spill
          ? { outputFile, outputLines: spill.totalLines, outputBytes: spill.totalBytes }
          : {};

      if (result.timedOut) {
        return {
          content: [{ type: "text", text: `${body}\n\n[command timed out and was killed]${note}` }],
          details: {
            command,
            exitCode: result.exitCode,
            timedOut: true,
            durationMs,
            ...fileDetails,
            ...changedDetails,
          },
          isError: true,
        };
      }

      if (result.exitCode === 1 && isSingleRipgrepCommand(command)) {
        return {
          content: [
            {
              type: "text",
              text: parts.length > 0 ? `${body}\n\n[no matches]` : "No matches",
            },
          ],
          details: {
            command,
            exitCode: result.exitCode,
            noMatches: true,
            durationMs,
            ...fileDetails,
          },
          isError: false,
        };
      }

      const failed = result.exitCode !== 0;
      return {
        content: [
          {
            type: "text",
            text: `${failed ? `${body}\n\n[exit code ${result.exitCode}]` : body}${note}`,
          },
        ],
        details: {
          command,
          exitCode: result.exitCode,
          durationMs,
          ...fileDetails,
          ...changedDetails,
        },
        isError: failed,
      };
    },
  });
}
