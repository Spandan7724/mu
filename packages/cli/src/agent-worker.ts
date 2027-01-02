import { MAX_AGENT_VIEW_LINE_CHARS } from "./agent-view-protocol.ts";
import type { ParsedArgs } from "./args.ts";
import type { ModelCatalog } from "./model-catalog.ts";
import { browserFlags } from "./profiles.ts";
import { linesFrom, runRpc } from "./rpc.ts";
import { sessionRpcDeps } from "./session-rpc.ts";
import { createCliSessionRuntime } from "./session-runtime.ts";

export { snapshotCommandDescription } from "./session-rpc.ts";

async function* fencedWorkerLines(
  lines: AsyncIterable<string>,
  ownershipToken: string,
): AsyncGenerator<string> {
  for await (const line of lines) {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    if (parsed.ownershipToken !== ownershipToken) {
      throw new Error("managed worker received a command for a different ownership generation");
    }
    const { ownershipToken: _ownershipToken, ...op } = parsed;
    yield JSON.stringify(op);
  }
}

// Large previews cannot fit the dashboard transport. Keep originals in the worker and session.
export function managedOutput(line: string): string {
  if (line.length < MAX_AGENT_VIEW_LINE_CHARS - 1024) return line;
  return JSON.stringify(JSON.parse(line), (_key, value) =>
    value?.type === "image" && typeof value.data === "string" && typeof value.mimeType === "string"
      ? { type: "text", text: "[image preview omitted]" }
      : value,
  );
}

export interface AgentWorkerIo {
  lines?: AsyncIterable<string>;
  write?: (line: string) => void;
  stderr?: (message: string) => void;
}

export async function runAgentWorker(
  args: ParsedArgs,
  io: AgentWorkerIo = {},
  modelCatalog?: ModelCatalog,
): Promise<number> {
  const stderr = io.stderr ?? ((message: string) => process.stderr.write(message));
  if (!args.workerSessionId && !args.resumeSessionId) {
    stderr("mu: managed worker requires --session-id or --resume\n");
    return 2;
  }
  if (!args.workerOwnershipToken) {
    stderr("mu: managed worker requires --ownership-token\n");
    return 2;
  }
  const ownershipToken = args.workerOwnershipToken;
  const runtime = await createCliSessionRuntime({
    cwd: process.cwd(),
    profile: args.profile,
    browser: browserFlags(args),
    model: args.model,
    permissionMode: args.permissionMode,
    allowAll: args.allowAll,
    noInstructions: args.noInstructions,
    noCheckpoints: args.noCheckpoints,
    noFork: true,
    sessionId: args.workerSessionId,
    resumeSessionId: args.resumeSessionId,
    maxTurns: args.maxTurns,
    maxCostUsd: args.maxCostUsd,
    permissions: "forward",
    onDiagnostic: (message) => stderr(`mu: ${message}\n`),
  });
  const { agent } = runtime;
  void modelCatalog?.ensureFresh().then((refresh) => {
    if (refresh.ok) agent.refreshModelInfo();
  });
  const session = await sessionRpcDeps(runtime, stderr);

  try {
    await runRpc(
      {
        write: (line) => {
          // Every RPC line is one JSON object; the token joins it without a re-parse.
          const body = managedOutput(line.trimEnd());
          (io.write ?? ((output: string) => process.stdout.write(output)))(
            `${body.slice(0, -1)},"ownershipToken":${JSON.stringify(ownershipToken)}}\n`,
          );
        },
        lines: fencedWorkerLines(io.lines ?? linesFrom(process.stdin), ownershipToken),
      },
      session.deps,
    );
    return 0;
  } finally {
    session.dispose();
    runtime.cancelPermissions();
    await agent.shutdown();
  }
}
