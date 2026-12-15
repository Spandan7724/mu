import type { FileSessionStore } from "@mu-agent/agent";
import type { SessionStore, SessionTree } from "@mu-agent/core";
import { sanitizeTerminalText } from "@mu-agent/tui";

export const SESSION_TITLE_MAX_LENGTH = 120;

export interface ResumePickerItem {
  label: string;
  value: string;
  description?: string;
  // The latest exchange: the last prompt and the reply after it.
  preview?: { who: string; text: string }[];
}

// The preview scrolls, so it holds a long reply; the cap keeps a huge one from being
// rendered whole on every open.
const PREVIEW_CHARS = 20_000;

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block): block is { type: "text"; text: string } => block?.type === "text")
    .map((block) => block.text)
    .join("\n")
    .trim();
}

export function sessionPreview(
  tree: SessionTree | undefined,
): { who: string; text: string }[] | undefined {
  const path = tree?.activePath() ?? [];
  const messages = path.flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
  let lastUser = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role === "user" && messageText(message.content)) {
      lastUser = i;
      break;
    }
  }
  if (lastUser === -1) return undefined;
  const reply = messages
    .slice(lastUser + 1)
    .filter((message) => message.role === "assistant")
    .map((message) => messageText(message.content))
    .filter(Boolean)
    .at(-1);
  // Clipped at a line break where there is one, so Markdown is not cut mid-emphasis or
  // mid-table.
  const clip = (text: string) => {
    if (text.length <= PREVIEW_CHARS) return text;
    const line = text.lastIndexOf("\n", PREVIEW_CHARS);
    return line > PREVIEW_CHARS / 2
      ? `${text.slice(0, line).trimEnd()}\n\n…`
      : `${text.slice(0, PREVIEW_CHARS)}…`;
  };
  return [
    { who: "you", text: clip(messageText(messages[lastUser]?.content)) },
    ...(reply ? [{ who: "mu", text: clip(reply) }] : []),
  ];
}

interface DatedResumePickerItem {
  item: ResumePickerItem;
  createdAt: number | undefined;
  position: number;
  forkedFrom?: string;
}

export function normalizeSessionTitle(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function sessionPickerLabel(tree: SessionTree | undefined, sessionId: string): string {
  const title = normalizeSessionTitle(tree?.header?.title ?? "");
  if (title) return title;

  const firstUserEntry = tree
    ?.activePath()
    .find((entry) => entry.type === "message" && entry.message.role === "user");
  if (
    !firstUserEntry ||
    firstUserEntry.type !== "message" ||
    firstUserEntry.message.role !== "user"
  ) {
    return sessionId;
  }

  const text = firstUserEntry.message.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  return text || sessionId;
}

function sessionCreatedAt(tree: SessionTree | undefined): number | undefined {
  const createdAt = Date.parse(tree?.header?.createdAt ?? "");
  return Number.isFinite(createdAt) ? createdAt : undefined;
}

export async function resumePickerItems(
  store: Pick<SessionStore, "list" | "load">,
): Promise<ResumePickerItem[]> {
  return sortedItems(await datedItems(store));
}

async function datedItems(
  store: Pick<SessionStore, "list" | "load">,
  keep: (tree: SessionTree | undefined) => boolean = () => true,
  describe?: (tree: SessionTree | undefined) => string | undefined,
): Promise<DatedResumePickerItem[]> {
  const sessionIds = await store.list();
  const datedItems: (DatedResumePickerItem | undefined)[] = await Promise.all(
    sessionIds.map(async (sessionId, position) => {
      try {
        const tree = await store.load(sessionId);
        if (!keep(tree)) return undefined;
        const preview = sessionPreview(tree);
        const description = describe?.(tree);
        return {
          item: {
            label: sessionPickerLabel(tree, sessionId),
            value: sessionId,
            ...(preview ? { preview } : {}),
            ...(description ? { description } : {}),
          },
          createdAt: sessionCreatedAt(tree),
          position,
          ...(tree?.header?.forkedFrom && !describe
            ? { forkedFrom: tree.header.forkedFrom.sessionId }
            : {}),
        };
      } catch {
        return {
          item: { label: sessionId, value: sessionId },
          createdAt: undefined,
          position,
        };
      }
    }),
  );
  const kept = datedItems.filter((dated): dated is DatedResumePickerItem => dated !== undefined);
  const labels = new Map(kept.map(({ item }) => [item.value, item.label]));
  for (const dated of kept) {
    if (dated.forkedFrom === undefined) continue;
    dated.item.description = `forked from ${labels.get(dated.forkedFrom) ?? dated.forkedFrom}`;
  }
  return kept;
}

function sortedItems(items: DatedResumePickerItem[]): ResumePickerItem[] {
  return items
    .sort((left, right) => {
      if (left.createdAt !== undefined && right.createdAt !== undefined) {
        return right.createdAt - left.createdAt || left.position - right.position;
      }
      if (left.createdAt !== undefined) return -1;
      if (right.createdAt !== undefined) return 1;
      return left.position - right.position;
    })
    .map(({ item }) => item);
}

// Sessions of one profile from every folder's store, newest first, each described by
// its folder; `folders` maps a session to the folder it was started in.
export async function allFolderResumeItems(
  stores: readonly Pick<SessionStore, "list" | "load">[],
  profile: string,
  home: string,
): Promise<{ items: ResumePickerItem[]; folders: Map<string, string> }> {
  const folders = new Map<string, string>();
  const folderOf = (tree: SessionTree | undefined) => {
    const directory = tree?.header?.environment?.directory;
    return typeof directory === "string" ? directory : undefined;
  };
  const all: DatedResumePickerItem[] = [];
  for (const store of stores) {
    const dated = await datedItems(
      store,
      (tree) => tree === undefined || tree.header?.profile === profile,
      (tree) => {
        const folder = folderOf(tree);
        if (folder && tree?.header?.id) folders.set(tree.header.id, folder);
        return folder && home && folder.startsWith(home) ? `~${folder.slice(home.length)}` : folder;
      },
    );
    // Positions only order sessions within one store.
    for (const entry of dated) all.push({ ...entry, position: all.length });
  }
  return { items: sortedItems(all), folders };
}

// A path as one shell word (POSIX shells).
export function shellQuote(path: string): string {
  return /^[\w@%+=:,./~-]+$/.test(path) ? path : `'${path.replace(/'/g, `'\\''`)}'`;
}

// The sessions last used in a folder, for the welcome screen: those with a title or a
// first prompt to name them by, without `current`.
export async function recentSessions(
  store: Pick<FileSessionStore, "recent">,
  current: string,
  limit = 3,
): Promise<{ id: string; title: string; usedAt: number }[]> {
  const found: { id: string; title: string; usedAt: number }[] = [];
  for await (const { sessionId, usedAt, start } of store.recent()) {
    if (found.length >= limit) break;
    const title = sanitizeTerminalText(sessionPickerLabel(start, sessionId));
    if (sessionId === current || title === sessionId) continue;
    found.push({ id: sessionId, title, usedAt });
  }
  return found;
}
