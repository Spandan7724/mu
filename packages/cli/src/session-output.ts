import { type Agent, FileSessionStore } from "@mu-agent/agent";

let outputPruned = false;

// Where the agent's current session keeps bash output too long for a result, when its
// sessions are files. The first call in a process prunes output folders unused for 30 days.
export function sessionOutputFolder(
  agent: Agent,
): (() => { write: string; read: string } | undefined) | undefined {
  const store = agent.sessionStore;
  if (!(store instanceof FileSessionStore)) return undefined;
  if (!outputPruned) {
    outputPruned = true;
    void store.pruneOutput();
  }
  return () => ({ write: store.outputFolder(agent.sessionId), read: store.outputFolder() });
}
