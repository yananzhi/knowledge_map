import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applySelectionHighlight,
  clearSelectionHighlight,
  PRESERVED_SELECTION_HIGHLIGHT_NAME,
} from "./selection-highlight.js";

interface FakeRegistry {
  set: ReturnType<typeof vi.fn>;
  delete: ReturnType<typeof vi.fn>;
}

const originalCssDescriptor = Object.getOwnPropertyDescriptor(globalThis, "CSS");
const originalHighlightDescriptor = Object.getOwnPropertyDescriptor(globalThis, "Highlight");

function installHighlightGlobals(registry: FakeRegistry | null, highlightCtor: unknown): void {
  Object.defineProperty(globalThis, "CSS", {
    configurable: true,
    value: registry ? { highlights: registry } : {},
  });
  Object.defineProperty(globalThis, "Highlight", {
    configurable: true,
    value: highlightCtor,
  });
}

afterEach(() => {
  if (originalCssDescriptor) Object.defineProperty(globalThis, "CSS", originalCssDescriptor);
  else delete (globalThis as Record<string, unknown>).CSS;
  if (originalHighlightDescriptor) Object.defineProperty(globalThis, "Highlight", originalHighlightDescriptor);
  else delete (globalThis as Record<string, unknown>).Highlight;
});

describe("selection highlight (CSS Custom Highlight API)", () => {
  it("registers the captured DOM range under the preserved-selection highlight name", () => {
    const registry: FakeRegistry = { set: vi.fn(), delete: vi.fn() };
    class FakeHighlight {
      readonly ranges: Range[];
      constructor(...ranges: Range[]) {
        this.ranges = ranges;
      }
    }
    installHighlightGlobals(registry, FakeHighlight);
    const range = document.createRange();

    expect(applySelectionHighlight(range)).toBe(true);
    expect(registry.set).toHaveBeenCalledTimes(1);
    const [name, highlight] = registry.set.mock.calls[0]!;
    expect(name).toBe(PRESERVED_SELECTION_HIGHLIGHT_NAME);
    expect(highlight).toBeInstanceOf(FakeHighlight);
    expect((highlight as FakeHighlight).ranges).toEqual([range]);
  });

  it("clears the highlight by name", () => {
    const registry: FakeRegistry = { set: vi.fn(), delete: vi.fn() };
    installHighlightGlobals(registry, class FakeHighlight { constructor(..._ranges: Range[]) {} });

    clearSelectionHighlight();
    expect(registry.delete).toHaveBeenCalledWith(PRESERVED_SELECTION_HIGHLIGHT_NAME);
  });

  it("degrades to a no-op when the browser lacks CSS Custom Highlight support", () => {
    installHighlightGlobals(null, undefined);
    expect(applySelectionHighlight(document.createRange())).toBe(false);
    expect(() => clearSelectionHighlight()).not.toThrow();
  });
});
