import katex from "katex";
import {
  LATEX_COMMAND_CATALOG,
  type LatexCommandDefinition,
} from "./latex-commands.generated.js";

export type { LatexCommandDefinition };

/** Maximum number of suggestions shown in the popup at once. */
export const MAX_LATEX_COMMAND_SUGGESTIONS = 50;

const COMMAND_BY_NAME: ReadonlyMap<string, LatexCommandDefinition> = new Map(
  LATEX_COMMAND_CATALOG.map((command) => [command.name, command]),
);

export function getLatexCommand(name: string): LatexCommandDefinition | undefined {
  return COMMAND_BY_NAME.get(name);
}

const previewCache = new Map<string, string | null>();

/**
 * Renders a command's preview sample to KaTeX HTML. Returns null when the
 * sample cannot be rendered standalone (e.g. primitives such as `\def` or
 * context-dependent commands such as `\begin`).
 */
export function renderLatexCommandPreview(sample: string | null): string | null {
  if (sample === null) return null;
  const cached = previewCache.get(sample);
  if (cached !== undefined) return cached;
  let html: string | null;
  try {
    html = katex.renderToString(sample, {
      throwOnError: true,
      trust: false,
      strict: "ignore",
      maxExpand: 1000,
      maxSize: 20,
    });
  } catch {
    html = null;
  }
  previewCache.set(sample, html);
  return html;
}

const LETTER_COMMAND = /^\\[A-Za-z]+$/;

/**
 * Prefix-matches command names and sorts them: recently used commands first
 * (most recent first), then unused letter commands alphabetically, then
 * unused symbol commands alphabetically.
 */
export function listLatexCommandSuggestions(
  query: string,
  recentNames: readonly string[],
  limit: number = MAX_LATEX_COMMAND_SUGGESTIONS,
): LatexCommandDefinition[] {
  if (limit <= 0) return [];
  const prefix = `\\${query}`;
  const recencyIndex = new Map<string, number>();
  for (let index = 0; index < recentNames.length; index++) {
    const name = recentNames[index];
    if (name !== undefined && !recencyIndex.has(name)) recencyIndex.set(name, index);
  }
  const matched = query.length > 0
    ? LATEX_COMMAND_CATALOG.filter((command) => command.name.startsWith(prefix))
    : [...LATEX_COMMAND_CATALOG];
  matched.sort((left, right) => {
    const leftRecent = recencyIndex.get(left.name);
    const rightRecent = recencyIndex.get(right.name);
    if (leftRecent !== undefined || rightRecent !== undefined) {
      if (leftRecent === undefined) return 1;
      if (rightRecent === undefined) return -1;
      if (leftRecent !== rightRecent) return leftRecent - rightRecent;
    }
    const leftLetter = LETTER_COMMAND.test(left.name);
    const rightLetter = LETTER_COMMAND.test(right.name);
    if (leftLetter !== rightLetter) return leftLetter ? -1 : 1;
    if (left.name < right.name) return -1;
    if (left.name > right.name) return 1;
    return 0;
  });
  return matched.slice(0, limit);
}
