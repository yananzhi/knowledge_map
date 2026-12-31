import type { LatexCommandDefinition } from "./latex-commands.generated.js";

/** The `\query` token immediately before the caret in a LaTeX source input. */
export interface LatexCommandToken {
  /** Index of the triggering backslash. */
  readonly start: number;
  /** Caret index (exclusive end of the token). */
  readonly end: number;
  /** Letters typed after the backslash; may be empty for a lone `\`. */
  readonly query: string;
}

/**
 * Finds the LaTeX command token ending at `cursor`.
 *
 * Only letters are treated as the query (`\d`, `\frac`). An even run of
 * backslashes (e.g. `\\al`) is a line break, not a command start; an odd run
 * means the last backslash starts the command.
 */
export function findLatexCommandToken(text: string, cursor: number): LatexCommandToken | null {
  if (cursor < 0 || cursor > text.length) return null;
  const before = text.slice(0, cursor);
  const match = /(\\+)([A-Za-z]*)$/.exec(before);
  if (!match) return null;
  const backslashes = match[1] ?? "";
  if (backslashes.length % 2 === 0) return null;
  const start = cursor - match[0].length + (backslashes.length - 1);
  return { start, end: cursor, query: match[2] ?? "" };
}

export interface LatexSuggestionResult {
  readonly value: string;
  readonly cursor: number;
}

export interface LatexTemplate extends LatexCommandDefinition {
  /** Sums and integrals take the selection as their body, after both limits. */
  readonly selectionSlot?: "first" | "last";
}

/** Fill the selected argument and focus the first remaining empty slot. */
export function insertLatexTemplate(
  text: string,
  start: number,
  end: number,
  command: LatexTemplate,
): LatexSuggestionResult {
  const result = applyLatexCommandSuggestion(text, { start, end, query: "" }, command);
  const first = command.template.indexOf("{}");
  const slot = command.selectionSlot === "last" ? command.template.lastIndexOf("{}") : first;
  if (start === end || slot < 0) return result;
  const selection = text.slice(start, end);
  const cursor = start + slot + 1;
  const next = command.template.indexOf("{}", slot + 2);
  return {
    value: result.value.slice(0, cursor) + selection + result.value.slice(cursor),
    cursor: slot !== first ? result.cursor
      : start + selection.length + (next < 0 ? command.template.length : next + 1),
  };
}

const NEXT_CHAR_NEEDS_SPACE = /[A-Za-z0-9@\\]/;

/**
 * Commands that expect a delimiter or brace right after them, so a trailing
 * space would just get in the way (`\begin{matrix}`, `\begin{aligned}`).
 */
const BARE_COMMANDS_EXPECTING_BRACE: ReadonlySet<string> = new Set(["\\begin", "\\end", "\\htmlData"]);

/**
 * Replaces the active `\query` token with the command's template and returns
 * the caret position inside the first `{}` slot (or after the command for
 * commands without slots).
 */
export function applyLatexCommandSuggestion(
  text: string,
  token: LatexCommandToken,
  command: LatexCommandDefinition,
): LatexSuggestionResult {
  const suffix = text.slice(token.end);
  const template = command.template;
  const nextChar = suffix.charAt(0);
  const needsSpace = /[A-Za-z]$/.test(template)
    && !BARE_COMMANDS_EXPECTING_BRACE.has(command.name)
    && (nextChar === "" || NEXT_CHAR_NEEDS_SPACE.test(nextChar));
  const insertion = needsSpace ? `${template} ` : template;
  const cursorInInsertion = needsSpace && command.cursorOffset >= template.length
    ? insertion.length
    : command.cursorOffset;
  return {
    value: text.slice(0, token.start) + insertion + suffix,
    cursor: token.start + cursorInInsertion,
  };
}
