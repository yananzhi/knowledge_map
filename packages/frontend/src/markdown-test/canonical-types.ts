export interface CanonicalTextToken {
  readonly kind: "text";
  readonly text: string;
  readonly styles: readonly string[];
  readonly href?: string;
  readonly title?: string;
}

export interface CanonicalBreakToken {
  readonly kind: "break";
}

export interface CanonicalMathToken {
  readonly kind: "inlineMath";
  readonly formula: string;
}

export interface CanonicalInlineImageToken {
  readonly kind: "image";
  readonly src: string;
  readonly alt: string;
  readonly href?: string;
  readonly title?: string;
}

export type CanonicalInlineToken =
  | CanonicalTextToken
  | CanonicalBreakToken
  | CanonicalMathToken
  | CanonicalInlineImageToken;

export interface CanonicalListItem {
  readonly checked?: boolean;
  readonly children: readonly CanonicalBlock[];
}

export interface CanonicalTableCell {
  readonly header: boolean;
  readonly align?: "center" | "right";
  readonly inline: readonly CanonicalInlineToken[];
}

export interface CanonicalTableRow {
  readonly cells: readonly CanonicalTableCell[];
}

export type CanonicalBlock =
  | { readonly kind: "paragraph"; readonly inline: readonly CanonicalInlineToken[] }
  | { readonly kind: "heading"; readonly level: number; readonly inline: readonly CanonicalInlineToken[] }
  | { readonly kind: "blockquote"; readonly children: readonly CanonicalBlock[] }
  | { readonly kind: "list"; readonly ordered: boolean; readonly start?: number; readonly items: readonly CanonicalListItem[] }
  | { readonly kind: "code"; readonly language?: string; readonly text: string }
  | { readonly kind: "hr" }
  | { readonly kind: "table"; readonly rows: readonly CanonicalTableRow[] }
  | { readonly kind: "image"; readonly src: string; readonly alt: string; readonly title?: string }
  | { readonly kind: "math"; readonly formula: string }
  | { readonly kind: "protectedMarkdown"; readonly reason: string; readonly markdown: string }
  | { readonly kind: "unknown"; readonly blockType: string };

export function textToken(
  text: string,
  styles: readonly string[],
  href?: string,
  title?: string,
): CanonicalTextToken {
  return {
    kind: "text",
    text,
    styles: [...new Set(styles)].sort(),
    ...(href !== undefined ? { href } : {}),
    ...(title !== undefined ? { title } : {}),
  };
}

function sameTextStyle(left: CanonicalTextToken, right: CanonicalTextToken): boolean {
  return left.href === right.href
    && left.title === right.title
    && left.styles.length === right.styles.length
    && left.styles.every((style, index) => style === right.styles[index]);
}

/**
 * Normalizes inline tokens so expected HTML and BlockNote inline content can be
 * compared structurally: whitespace is collapsed (except inline code), adjacent
 * runs with identical style/link context are merged, and spaces around breaks
 * are trimmed.
 */
export function normalizeInlineTokens(tokens: readonly CanonicalInlineToken[]): CanonicalInlineToken[] {
  const expanded: CanonicalInlineToken[] = [];

  for (const token of tokens) {
    if (token.kind !== "text") {
      expanded.push(token);
      continue;
    }
    if (token.styles.includes("code")) {
      if (token.text.length > 0) expanded.push(token);
      continue;
    }
    const collapsed = token.text.replace(/\s+/g, " ");
    if (collapsed.length > 0) expanded.push({ ...token, text: collapsed });
  }

  const trimEnd = (token: CanonicalInlineToken): CanonicalInlineToken | null => {
    if (token.kind !== "text") return token;
    if (token.styles.includes("code")) return token;
    const text = token.text.replace(/ +$/g, "");
    return text.length > 0 ? { ...token, text } : null;
  };
  const trimStart = (token: CanonicalInlineToken): CanonicalInlineToken | null => {
    if (token.kind !== "text") return token;
    if (token.styles.includes("code")) return token;
    const text = token.text.replace(/^ +/g, "");
    return text.length > 0 ? { ...token, text } : null;
  };

  const cleaned: CanonicalInlineToken[] = [];
  for (const token of expanded) {
    if (token.kind !== "break") {
      cleaned.push(token);
      continue;
    }
    const previous = cleaned[cleaned.length - 1];
    if (previous) {
      const trimmed = trimEnd(previous);
      if (trimmed) cleaned[cleaned.length - 1] = trimmed;
      else cleaned.pop();
    }
    cleaned.push(token);
    while (cleaned[cleaned.length - 1]?.kind === "break" && cleaned[cleaned.length - 2]?.kind === "break") {
      cleaned.pop();
    }
  }

  for (let index = 0; index < cleaned.length; index += 1) {
    const token = cleaned[index];
    if (token?.kind !== "break") continue;
    let nextIndex = index + 1;
    while (nextIndex < cleaned.length) {
      const next = cleaned[nextIndex];
      if (!next) break;
      if (next.kind !== "text") break;
      const trimmed = trimStart(next);
      if (trimmed) {
        cleaned[nextIndex] = trimmed;
        break;
      }
      cleaned.splice(nextIndex, 1);
    }
  }

  if (cleaned.length > 0) {
    const first = cleaned[0];
    if (first?.kind === "text") {
      const trimmed = trimStart(first);
      if (trimmed) cleaned[0] = trimmed;
      else cleaned.shift();
    }
    const last = cleaned[cleaned.length - 1];
    if (last?.kind === "text") {
      const trimmed = trimEnd(last);
      if (trimmed) cleaned[cleaned.length - 1] = trimmed;
      else cleaned.pop();
    }
  }

  const merged: CanonicalInlineToken[] = [];
  for (const token of cleaned) {
    const previous = merged[merged.length - 1];
    if (token.kind === "text" && previous?.kind === "text" && sameTextStyle(previous, token)) {
      merged[merged.length - 1] = { ...previous, text: previous.text + token.text };
    } else {
      merged.push(token);
    }
  }
  return merged;
}

/** Strips the single trailing newline added to fenced/indented code blocks by renderers. */
export function normalizeCodeText(text: string): string {
  return text.endsWith("\n") ? text.slice(0, -1) : text;
}
