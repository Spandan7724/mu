import {
  type AgentViewPaths,
  acquireSessionOwnership,
  agentViewPaths,
  isProcessAlive,
  type LeaseSurface,
  readSessionOwnership,
  releaseSessionOwnership,
  type SessionOwnership,
} from "./agent-view-store.ts";

// One writer per session file: every session this process writes is leased
// through the same ownership records agent view uses (D51), so a second
// `mu --resume` of it, in any surface, is refused instead of interleaving writes.
export class SessionLeases {
  private readonly held = new Map<string, SessionOwnership>();
  private readonly claiming = new Map<string, Promise<void>>();

  constructor(
    readonly surface: LeaseSurface,
    readonly paths: AgentViewPaths = agentViewPaths(),
  ) {}

  holds(sessionId: string): boolean {
    return this.held.has(sessionId);
  }

  claim(sessionId: string): Promise<void> {
    if (this.held.has(sessionId)) return Promise.resolve();
    const pending = this.claiming.get(sessionId);
    if (pending) return pending;
    const next = acquireSessionOwnership(this.paths, sessionId, { surface: this.surface })
      .then((ownership) => {
        this.held.set(sessionId, ownership);
      })
      .finally(() => this.claiming.delete(sessionId));
    this.claiming.set(sessionId, next);
    return next;
  }

  async release(sessionId: string): Promise<void> {
    const ownership = this.held.get(sessionId);
    if (!ownership) return;
    this.held.delete(sessionId);
    await releaseSessionOwnership(this.paths, ownership).catch(() => false);
  }

  // After the conversation moves to another session, the one it left is free.
  async keepOnly(sessionId: string): Promise<void> {
    await Promise.all(
      [...this.held.keys()].filter((id) => id !== sessionId).map((id) => this.release(id)),
    );
  }

  async releaseAll(): Promise<void> {
    await Promise.all([...this.held.keys()].map((id) => this.release(id)));
  }
}

export type SessionOwnerState =
  | { kind: "free" }
  | { kind: "agent-view"; ownership: SessionOwnership }
  | { kind: "agent-view-stale"; ownership: SessionOwnership }
  | { kind: "process"; ownership: SessionOwnership };

// A plain process that exited leaves a record anyone may take over; this
// process's own lease is not a conflict.
export async function sessionOwnerState(
  sessionId: string,
  paths: AgentViewPaths = agentViewPaths(),
): Promise<SessionOwnerState> {
  const ownership = await readSessionOwnership(paths, sessionId);
  if (!ownership) return { kind: "free" };
  const alive = isProcessAlive(ownership.supervisorPid);
  if (ownership.surface !== undefined) {
    return alive && ownership.supervisorPid !== process.pid
      ? { kind: "process", ownership }
      : { kind: "free" };
  }
  return alive ? { kind: "agent-view", ownership } : { kind: "agent-view-stale", ownership };
}
