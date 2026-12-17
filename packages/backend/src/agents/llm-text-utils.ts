// ---------------------------------------------------------------------------
// LLM response text utilities
// ---------------------------------------------------------------------------

/**
 * Strip markdown code fences (```json ... ``` or ``` ... ```) from LLM output.
 * LLMs frequently wrap JSON in code fences despite instructions not to.
 *
 * Handles:
 * - Full fence: ```json\n...\n```  or  ```\n...\n```
 * - Partial: text starts with ``` but ends with ``` (possibly with trailing whitespace)
 * - Inline: starts with ```json\n without a closing fence (partial output)
 */
export function stripMarkdownCodeFence(text: string): string {
  const trimmed = text.trim();

  // Full fence: ```json\n...\n``` or ```\n...\n```
  const match = trimmed.match(/^```(?:json)?\s*\n([\s\S]*?)\n\s*```$/);
  if (match) return match[1].trim();

  // Partial: starts with ```json\n and ends with ``` (with optional whitespace)
  if (trimmed.startsWith("```") && trimmed.endsWith("```")) {
    const inner = trimmed.slice(3, -3);
    const afterLang = inner.match(/^json\s*\n([\s\S]*)$/);
    return afterLang ? afterLang[1].trim() : inner.trim();
  }

  // Open fence: starts with ```json\n but no closing fence (truncated output)
  const openFence = trimmed.match(/^```(?:json)?\s*\n([\s\S]+)$/);
  if (openFence) return openFence[1].trim();

  return trimmed;
}

/**
 * Extract the first valid JSON object from LLM response text.
 *
 * Strategy:
 * 1. Strip markdown code fences first (```json ... ``` wrappers)
 * 2. Try JSON.parse on the stripped text (fast path for clean LLM output)
 * 3. If that fails, find the outermost balanced `{...}` using brace counting
 *    (handles truncated JSON, code fences, and mixed text)
 *
 * Returns the parsed object, or null if no valid JSON object could be extracted.
 */
export function extractJSONObject<T = unknown>(text: string): T | null {
  const stripped = stripMarkdownCodeFence(text);

  // Fast path: entire stripped text is valid JSON
  try {
    const parsed = JSON.parse(stripped);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as T;
    }
  } catch {
    // Not valid JSON as-is — fall through to brace matching
  }

  // Brace-counting extraction: find the outermost balanced { ... }
  const firstBrace = stripped.indexOf("{");
  if (firstBrace === -1) return null;

  let depth = 0;
  let inString = false;
  let escape = false;

  for (let i = firstBrace; i < stripped.length; i++) {
    const ch = stripped[i];

    if (escape) {
      escape = false;
      continue;
    }

    if (ch === "\\") {
      if (inString) escape = true;
      continue;
    }

    if (ch === '"') {
      inString = !inString;
      continue;
    }

    if (inString) continue;

    if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) {
        // Found a balanced brace pair — try to parse
        const candidate = stripped.slice(firstBrace, i + 1);
        try {
          const parsed = JSON.parse(candidate);
          if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
            return parsed as T;
          }
        } catch {
          // Not valid JSON — keep searching for next opening brace
        }
        break;
      }
    }
  }

  // Fallback: greedy regex match (original behavior) for edge cases
  // where brace counting fails (e.g., truncated JSON with no closing })
  const jsonMatch = stripped.match(/\{[\s\S]*\}/);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0]);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        return parsed as T;
      }
    } catch {
      // Give up
    }
  }

  return null;
}
