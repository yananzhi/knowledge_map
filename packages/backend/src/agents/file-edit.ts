// file-edit.ts — Core edit engine modeled after Claude Code's FileEditTool
// Provides string replacement with validation, uniqueness check, and trimmed fallback.

export interface FileEditInput {
  old_string: string;
  new_string: string;
  replace_all?: boolean;
}

export interface ApplyEditResult {
  success: boolean;
  result: string;
  display: string;
  errorCode?: number;
  /** P0-3: 多匹配时各匹配的 body 相对行号（上限 MAX_MATCH_LINES），透传自 validateEdit。 */
  matchLines?: number[];
}

// Error codes aligned with Claude Code FileEditTool
export const EDIT_ERROR_SAME_STRINGS = 1;
export const EDIT_ERROR_EMPTY_OLD = 2;
export const EDIT_ERROR_NOT_FOUND = 8;
export const EDIT_ERROR_MULTIPLE_MATCHES = 9;

/** P0-3: 多匹配错误里最多列出的 body 行号数（超量注"等 M 处"，总数仍在 matchCount）。 */
export const MAX_MATCH_LINES = 10;

/**
 * 找出 search 在 content 中的全部匹配起始行（body 相对行号，1-based）。
 * 多行 search 报每处匹配的首行；单行 search 即该行。
 */
export function findMatchLines(content: string, search: string): number[] {
  if (search.length === 0) return [];
  const lines: number[] = [];
  // 先算好每行起始 offset，便于把字符 offset 换算成行号
  const lineStarts: number[] = [0];
  for (let i = 0; i < content.length; i++) {
    if (content[i] === "\n") lineStarts.push(i + 1);
  }
  const lineOf = (offset: number): number => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      if (lineStarts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  let fromIndex = 0;
  while (true) {
    const idx = content.indexOf(search, fromIndex);
    if (idx < 0) break;
    lines.push(lineOf(idx));
    fromIndex = idx + search.length;
  }
  return lines;
}

/**
 * Apply a string edit to content.
 * Modeled after Claude Code's applyEditToFile (FileEditTool/utils.ts).
 */
export function applyFileEdit(
  originalContent: string,
  oldString: string,
  newString: string,
  replaceAll: boolean = false,
): string {
  const replaceFn = replaceAll
    ? (content: string, search: string, replace: string) =>
        content.replaceAll(search, () => replace)
    : (content: string, search: string, replace: string) =>
        content.replace(search, () => replace);

  if (newString !== "") {
    return replaceFn(originalContent, oldString, newString);
  }

  // Deletion: handle trailing newline to avoid leaving blank lines
  const stripTrailingNewline =
    !oldString.endsWith("\n") &&
    originalContent.includes(oldString + "\n");

  return stripTrailingNewline
    ? replaceFn(originalContent, oldString + "\n", newString)
    : replaceFn(originalContent, oldString, newString);
}

/**
 * Find the actual string in the file content, handling minor whitespace differences.
 * Exact match first, then trimmed fallback for LLM indentation errors.
 */
export function findActualString(
  fileContent: string,
  searchString: string,
): string | null {
  // Exact match
  if (fileContent.includes(searchString)) {
    return searchString;
  }

  // Trimmed fallback: the LLM may slightly misindent
  const trimmedSearch = searchString.trim();
  if (trimmedSearch.length === 0) return null;

  const trimmedIndex = fileContent.indexOf(trimmedSearch);
  if (trimmedIndex !== -1) {
    return fileContent.substring(trimmedIndex, trimmedIndex + trimmedSearch.length);
  }

  return null;
}

export interface ValidateEditResult {
  valid: boolean;
  errorCode?: number;
  message: string;
  matchCount?: number;
  actualOldString?: string | null;
  /** P0-3: 多匹配时各匹配的 body 相对行号（上限 MAX_MATCH_LINES，总数见 matchCount）。 */
  matchLines?: number[];
}

/**
 * Validate an edit before applying it.
 * Modeled after Claude Code's FileEditTool.validateInput.
 */
export function validateEdit(
  originalContent: string,
  oldString: string,
  newString: string,
  replaceAll: boolean = false,
): ValidateEditResult {
  if (oldString === newString) {
    return {
      valid: false,
      errorCode: EDIT_ERROR_SAME_STRINGS,
      message: "No changes to make: old_string and new_string are exactly the same.",
    };
  }

  if (oldString.length === 0) {
    return {
      valid: false,
      errorCode: EDIT_ERROR_EMPTY_OLD,
      message: "old_string cannot be empty.",
    };
  }

  const actualOldString = findActualString(originalContent, oldString);
  if (!actualOldString) {
    return {
      valid: false,
      errorCode: EDIT_ERROR_NOT_FOUND,
      message: "String to replace not found in file.",
    };
  }

  const matchCount = originalContent.split(actualOldString).length - 1;
  if (matchCount > 1 && !replaceAll) {
    const allLines = findMatchLines(originalContent, actualOldString);
    const shownLines = allLines.slice(0, MAX_MATCH_LINES);
    const lineList = shownLines.map((n) => `body L${n}`).join("、");
    const overflow = matchCount > shownLines.length ? `（等共 ${matchCount} 处）` : "";
    return {
      valid: false,
      errorCode: EDIT_ERROR_MULTIPLE_MATCHES,
      message:
        `Found ${matchCount} matches of the string to replace, but replace_all is false. ` +
        `它们在 ${lineList}${overflow} 都出现了：请把 old_string 扩大到包含其中一行附近的 id/class/文本，使其唯一；` +
        `确需批量替换时设 replace_all=true。`,
      matchCount,
      actualOldString,
      matchLines: shownLines,
    };
  }

  return {
    valid: true,
    message: "Edit is valid.",
    matchCount,
    actualOldString,
  };
}

/**
 * Main entry point: validate and apply an edit.
 * Returns ApplyEditResult with the new content on success, or error details on failure.
 */
export function applyEditWithValidation(
  originalContent: string,
  input: FileEditInput,
): ApplyEditResult {
  const replaceAll = input.replace_all ?? false;

  const validation = validateEdit(
    originalContent,
    input.old_string,
    input.new_string,
    replaceAll,
  );
  if (!validation.valid) {
    return {
      success: false,
      result: originalContent,
      display: validation.message,
      errorCode: validation.errorCode,
      ...(validation.matchLines !== undefined ? { matchLines: validation.matchLines } : {}),
    };
  }

  const actualOldString = validation.actualOldString ?? input.old_string;

  const previousContent = originalContent;
  const newContent = applyFileEdit(
    originalContent,
    actualOldString,
    input.new_string,
    replaceAll,
  );

  // Post-edit validation: verify the content actually changed
  if (newContent === previousContent) {
    return {
      success: false,
      result: originalContent,
      display:
        "Edit was applied but no change resulted. The old_string and new_string may differ only in whitespace that was normalized.",
      errorCode: EDIT_ERROR_SAME_STRINGS,
    };
  }

  return {
    success: true,
    result: newContent,
    display: `Edit applied successfully (${validation.matchCount} match${validation.matchCount !== 1 ? "es" : ""} replaced).`,
  };
}
