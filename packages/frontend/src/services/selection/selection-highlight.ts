/**
 * Preserve the visual highlight of a captured DOM selection while focus moves
 * into the selection popup (textarea/buttons). Uses the CSS Custom Highlight
 * API so the range stays highlighted even though the document selection now
 * lives in the popup input.
 */
export const PRESERVED_SELECTION_HIGHLIGHT_NAME = "kw-preserved-selection";

interface HighlightRegistryLike {
  set(name: string, highlight: unknown): void;
  delete(name: string): void;
}

function getHighlightRegistry(): HighlightRegistryLike | null {
  const css = (globalThis as { CSS?: { highlights?: HighlightRegistryLike } }).CSS;
  return css?.highlights ?? null;
}

type HighlightConstructor = new (...ranges: Range[]) => unknown;

export function applySelectionHighlight(range: Range): boolean {
  const registry = getHighlightRegistry();
  const HighlightCtor = (globalThis as { Highlight?: HighlightConstructor }).Highlight;
  if (!registry || typeof HighlightCtor !== "function") return false;
  try {
    registry.set(PRESERVED_SELECTION_HIGHLIGHT_NAME, new HighlightCtor(range));
    return true;
  } catch {
    return false;
  }
}

export function clearSelectionHighlight(): void {
  try {
    getHighlightRegistry()?.delete(PRESERVED_SELECTION_HIGHLIGHT_NAME);
  } catch {
    // best-effort cleanup
  }
}
