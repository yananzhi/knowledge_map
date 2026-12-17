import type { NoteSelection } from "@knowledge-world/shared";

/** A UTF-16 offset must not land between a high and low surrogate pair. */
export function isSafeUtf16Boundary(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) return true;
  const before = text.charCodeAt(index - 1);
  const after = text.charCodeAt(index);
  return !(before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff);
}

export function isValidNoteSelection(markdown: string, selection: NoteSelection): boolean {
  if (selection.from < 0 || selection.to > markdown.length || selection.from > selection.to) return false;
  return isSafeUtf16Boundary(markdown, selection.from) && isSafeUtf16Boundary(markdown, selection.to);
}
