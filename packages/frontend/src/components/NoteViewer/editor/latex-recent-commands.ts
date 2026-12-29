export const LATEX_RECENT_COMMANDS_STORAGE_KEY = "knowledge-world:note-editor:latex-recent-commands";

export const MAX_RECENT_LATEX_COMMANDS = 50;

export type LatexRecentCommandsStorage = Pick<Storage, "getItem" | "setItem">;

function defaultStorage(): LatexRecentCommandsStorage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

/** Most recently used command first; malformed or unavailable storage degrades to empty. */
export function readRecentLatexCommands(
  storage: LatexRecentCommandsStorage | null = defaultStorage(),
): string[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(LATEX_RECENT_COMMANDS_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const names: string[] = [];
    for (const item of parsed) {
      if (typeof item !== "string" || !item.startsWith("\\") || seen.has(item)) continue;
      seen.add(item);
      names.push(item);
      if (names.length >= MAX_RECENT_LATEX_COMMANDS) break;
    }
    return names;
  } catch {
    return [];
  }
}

/** Moves `name` to the front of the recent list and persists it. */
export function recordLatexCommandUsage(
  name: string,
  storage: LatexRecentCommandsStorage | null = defaultStorage(),
): string[] {
  const next = [
    name,
    ...readRecentLatexCommands(storage).filter((item) => item !== name),
  ].slice(0, MAX_RECENT_LATEX_COMMANDS);
  if (storage) {
    try {
      storage.setItem(LATEX_RECENT_COMMANDS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Ignore quota / private-mode write errors.
    }
  }
  return next;
}