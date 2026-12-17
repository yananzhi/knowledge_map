/**
 * Over-escaped LaTeX normalization.
 *
 * The LLM sometimes carries its JSON-escaping habit into contexts that are
 * NOT JSON (chat Markdown, HTML tool args after parsing), emitting e.g.
 * `$C = 2 \\times \\pi \\times r$` (two literal backslashes). KaTeX reads
 * `\\` as a line break, so the command never forms and the user sees raw
 * text like `C=2timespitimesr`.
 * (Evidence: 2026-09-07 session s_20260907_105714_980_0002.)
 *
 * Only `\\` immediately followed by a known command name collapses — genuine
 * `\\` line breaks (followed by space/content) and JS-style escapes (`\n`)
 * pass through untouched. Call sites: frontend MessageContent (after the
 * code-block stash) and backend buildHtmlDocument/buildVizHtmlDocument.
 */

const COMMAND_NAMES: readonly string[] = [
  "times",
  "pi",
  "div",
  "cdot",
  "frac",
  "sqrt",
  "pm",
  "leq",
  "geq",
  "neq",
  "infty",
  "approx",
  "cdots",
  "Delta",
  "Sigma",
  "theta",
  "alpha",
  "beta",
  "gamma",
];

const DOUBLE_BACKSLASH_COMMAND_RE = new RegExp(`\\\\\\\\(${COMMAND_NAMES.join("|")})(?![A-Za-z])`, "g");

/** Collapse `\\cmd` to `\cmd` for known LaTeX commands; everything else untouched. */
export function collapseDoubleBackslashLatex(input: string): string {
  return input.replace(DOUBLE_BACKSLASH_COMMAND_RE, "\\$1");
}
