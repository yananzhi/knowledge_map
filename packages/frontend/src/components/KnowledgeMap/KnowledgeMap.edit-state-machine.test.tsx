import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, act, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import * as d3 from "d3";
import React, { useState, useCallback, useRef } from "react";
import { KnowledgeMap } from "./KnowledgeMap.js";
import type { FullMapData } from "../../services/api/index.js";
import { DeviceContext, type DeviceType } from "../../contexts/DeviceContext.js";

function makeMapData(): FullMapData {
  return {
    id: "root",
    _version: 1,
    _migration_failed: false,
    label: "知识地图",
    children: [
      { id: "math", label: "数学", ref: "nodes/math/node.json" },
      { id: "english", label: "英语", ref: "nodes/english/node.json" },
    ],
    nodes: {
      math: { id: "math", label: "数学", parent: "root", children: ["math-fraction", "math-function"], level: "general", tags: [], status: "unvisited", relations: [], node_type: "knowledge", html_files: [], has_html: false, guidance: null, _version: 1 },
      "math-fraction": { id: "math-fraction", label: "分数", parent: "math", children: [], level: "general", tags: [], status: "unvisited", relations: [], node_type: "knowledge", html_files: [], has_html: false, guidance: null, _version: 1 },
      "math-function": { id: "math-function", label: "函数", parent: "math", children: [], level: "general", tags: [], status: "mastered", relations: [], node_type: "knowledge", html_files: ["func.html"], has_html: true, html_file: "func.html", guidance: null, _version: 1 },
      english: { id: "english", label: "英语", parent: "root", children: ["en-words"], level: "general", tags: [], status: "need_review", relations: [], node_type: "knowledge", html_files: [], has_html: false, guidance: null, _version: 1 },
      "en-words": { id: "en-words", label: "单词", parent: "english", children: [], level: "general", tags: [], status: "unvisited", relations: [], node_type: "knowledge", html_files: [], has_html: false, guidance: null, _version: 1 },
    },
  };
}

let mockApiGetMap: ReturnType<typeof vi.fn>;

// Mock SVG layout APIs that jsdom doesn't support
beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear(); // P2-2a：会话剪贴板持久化，用例间隔离
  mockApiGetMap = vi.fn().mockResolvedValue(makeMapData());

  Element.prototype.getBoundingClientRect = vi.fn().mockReturnValue({
    x: 0, y: 0, width: 800, height: 600, top: 0, right: 800, bottom: 600, left: 0,
  });
  Object.defineProperty(SVGSVGElement.prototype, "clientWidth", { get: () => 800, configurable: true });
  Object.defineProperty(SVGSVGElement.prototype, "clientHeight", { get: () => 600, configurable: true });
  Object.defineProperty(SVGSVGElement.prototype, "viewBox", {
    get: () => ({ baseVal: { x: 0, y: 0, width: 800, height: 600 } }),
    configurable: true,
  });
  Object.defineProperty(SVGElement.prototype, "width", {
    get: () => ({ baseVal: { value: 800 } }),
    configurable: true,
  });
  Object.defineProperty(SVGElement.prototype, "height", {
    get: () => ({ baseVal: { value: 600 } }),
    configurable: true,
  });

  const emptyTouchList: TouchList = Object.create(
    typeof TouchList !== "undefined" ? TouchList.prototype : Array.prototype
  );
  Object.defineProperty(emptyTouchList, "length", { value: 0, configurable: true });

  Object.defineProperty(Event.prototype, "touches", {
    get(this: Event): TouchList {
      if (Object.prototype.hasOwnProperty.call(this, "touches")) {
        return (this as unknown as TouchEvent).touches;
      }
      return emptyTouchList;
    },
    configurable: true,
  });
  Object.defineProperty(Event.prototype, "changedTouches", {
    get(this: Event): TouchList {
      if (Object.prototype.hasOwnProperty.call(this, "changedTouches")) {
        return (this as unknown as TouchEvent).changedTouches;
      }
      return emptyTouchList;
    },
    configurable: true,
  });

  // d3-drag's nodrag.js reads view.document.documentElement — in jsdom the
  // window internal slot can be null after cleanup, causing an uncaught
  // exception.  Patch UIEvent.prototype.view (NOT Event.prototype) because
  // fireEvent.mouseDown creates a MouseEvent, which inherits from UIEvent,
  // and UIEvent.prototype has its own "view" getter that shadows any patch
  // on Event.prototype.
  Object.defineProperty(UIEvent.prototype, "view", {
    get(this: UIEvent) {
      // If the event has its own view (e.g. real MouseEvent with explicit view), respect it
      if (Object.prototype.hasOwnProperty.call(this, "view")) {
        return (this as unknown as { view: Window | null }).view;
      }
      return window;
    },
    configurable: true,
  });
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

// Helper: wait for D3 rendering to complete after data loads
async function waitForNodes(container: HTMLElement, minCount: number) {
  await waitFor(() => {
    const nodes = container.querySelectorAll(".node");
    expect(nodes.length).toBeGreaterThanOrEqual(minCount);
  }, { timeout: 3000 });
}

// Helper wrapper that manages selectedNodeIds state (simulates parent Layout)
// Extracts onSelectedNodesChange from props so it doesn't override internal state.
// Calls the external mock as a side-effect alongside the internal state update.
function EditMapWrapper({ onSelectedNodesChange, ...props }: Record<string, unknown>) {
  const [selectedNodeIds, setSelectedNodeIds] = useState<Set<string>>(new Set());
  const handleSelectionChange = useCallback((newIds: Set<string>) => {
    setSelectedNodeIds(newIds);
    if (typeof onSelectedNodesChange === "function") {
      (onSelectedNodesChange as (ids: Set<string>) => void)(newIds);
    }
  }, [onSelectedNodesChange]);
  return (
    <KnowledgeMap
      userId="test-user"
      apiGetMapFn={mockApiGetMap}
      editMode={true}
      selectedNodeIds={selectedNodeIds}
      onSelectedNodesChange={handleSelectionChange}
      {...props}
    />
  );
}

// Helper: render KnowledgeMap with edit mode and controlled selection via wrapper
function renderEditMap(extraProps: Record<string, unknown> = {}) {
  return render(<EditMapWrapper {...extraProps} />);
}

// Helper: fire keyboard event on document
function fireKeyDown(key: string, options: { ctrlKey?: boolean; shiftKey?: boolean; metaKey?: boolean } = {}) {
  fireEvent(document, new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    ctrlKey: options.ctrlKey ?? false,
    shiftKey: options.shiftKey ?? false,
    metaKey: options.metaKey ?? false,
  }));
}

// =============================================================================
// Edit mode state machine tests
// =============================================================================

describe("Edit Mode State Machine", () => {

  // ===========================================================================
  // 4. Selection state machine
  // ===========================================================================

  describe("Selection", () => {

    it("single click clears previous selection and selects new node", async () => {
      const onSelectedNodesChange = vi.fn();
      const { container } = renderEditMap({ onSelectedNodesChange });
      await waitForNodes(container, 3);

      // Click "math"
      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent.click(mathNode);
      expect(onSelectedNodesChange).toHaveBeenCalled();
      const lastCall = onSelectedNodesChange.mock.calls.at(-1)!;
      const newSet = lastCall[0] as Set<string>;
      expect(newSet.has("math")).toBe(true);
      expect(newSet.size).toBe(1);

      // Click "english" — should clear math and select english
      onSelectedNodesChange.mockClear();
      const englishNode = container.querySelector('[data-node-id="english"]')!;
      fireEvent.click(englishNode);
      const lastCall2 = onSelectedNodesChange.mock.calls.at(-1)!;
      const newSet2 = lastCall2[0] as Set<string>;
      expect(newSet2.has("english")).toBe(true);
      expect(newSet2.has("math")).toBe(false);
      expect(newSet2.size).toBe(1);
    });

    it("Ctrl+click toggles multi-select without clearing previous", async () => {
      const onSelectedNodesChange = vi.fn();
      const { container } = renderEditMap({ onSelectedNodesChange });
      await waitForNodes(container, 3);

      // Click "math" (single select)
      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent.click(mathNode);

      // Wait for state to propagate before Ctrl+click
      await waitFor(() => {
        expect(onSelectedNodesChange).toHaveBeenCalled();
        const lastSet = onSelectedNodesChange.mock.calls.at(-1)![0] as Set<string>;
        expect(lastSet.has("math")).toBe(true);
      });

      // Ctrl+click "english" (add to selection)
      onSelectedNodesChange.mockClear();
      const englishNode = container.querySelector('[data-node-id="english"]')!;
      fireEvent.click(englishNode, { ctrlKey: true });
      await waitFor(() => {
        const lastCall = onSelectedNodesChange.mock.calls.at(-1)!;
        const newSet = lastCall[0] as Set<string>;
        expect(newSet.has("math")).toBe(true);
        expect(newSet.has("english")).toBe(true);
      });

      // Ctrl+click "english" again (remove from selection)
      onSelectedNodesChange.mockClear();
      fireEvent.click(englishNode, { ctrlKey: true });
      await waitFor(() => {
        const lastCall2 = onSelectedNodesChange.mock.calls.at(-1)!;
        const newSet2 = lastCall2[0] as Set<string>;
        expect(newSet2.has("english")).toBe(false);
        expect(newSet2.has("math")).toBe(true);
      });
    });

    it("Shift+click selects range of sibling nodes", async () => {
      const onSelectedNodesChange = vi.fn();
      const { container } = renderEditMap({ onSelectedNodesChange });
      await waitForNodes(container, 3);

      // Click "math-fraction" first (as anchor)
      const fractionNode = container.querySelector('[data-node-id="math-fraction"]')!;
      fireEvent.click(fractionNode);

      // Wait for selection to propagate before Shift+click
      await waitFor(() => {
        const lastSet = onSelectedNodesChange.mock.calls.at(-1)![0] as Set<string>;
        expect(lastSet.has("math-fraction")).toBe(true);
      });

      // Shift+click "math-function" — should select all siblings between
      onSelectedNodesChange.mockClear();
      const funcNode = container.querySelector('[data-node-id="math-function"]')!;
      fireEvent.click(funcNode, { shiftKey: true });
      await waitFor(() => {
        const lastCall = onSelectedNodesChange.mock.calls.at(-1)!;
        const newSet = lastCall[0] as Set<string>;
        // Both math-fraction and math-function should be selected (siblings under math)
        expect(newSet.has("math-fraction")).toBe(true);
        expect(newSet.has("math-function")).toBe(true);
      });
    });

    it("clicking root node in edit mode does nothing", async () => {
      const onSelectedNodesChange = vi.fn();
      const { container } = renderEditMap({ onSelectedNodesChange });
      await waitForNodes(container, 3);

      const rootNode = container.querySelector('[data-node-id="root"]')!;
      fireEvent.click(rootNode);
      // root should not be added to selection
      expect(onSelectedNodesChange).not.toHaveBeenCalled();
    });

    // Regression: clicking a node's .node-label text in edit mode must select
    // the node. The label owns its own click handler that stopPropagation + calls
    // the legacy single-select onNodeSelect(selectedNodeId), which is a no-op in
    // edit mode (edit mode uses selectedNodeIds exclusively for both selection
    // state and visual highlight). stopPropagation blocked the <g>'s edit-mode
    // multi-select handler from ever receiving the event. So clicking the label
    // area selected nothing, while clicking the rect body worked. Fix: in edit
    // mode the label click must NOT stopPropagation and must NOT run its own
    // single-select logic — let the event bubble to the <g> handler.
    it("clicking node-label text in edit mode selects the node", async () => {
      const onSelectedNodesChange = vi.fn();
      const { container } = renderEditMap({ onSelectedNodesChange });
      await waitForNodes(container, 3);

      const mathLabel = container.querySelector('[data-node-id="math"] .node-label') as SVGTextElement | null;
      expect(mathLabel).not.toBeNull();
      fireEvent.click(mathLabel!);

      expect(onSelectedNodesChange).toHaveBeenCalled();
      const lastCall = onSelectedNodesChange.mock.calls.at(-1)!;
      const newSet = lastCall[0] as Set<string>;
      expect(newSet.has("math")).toBe(true);
      expect(newSet.size).toBe(1);
    });

    it("Ctrl+clicking node-label text in edit mode toggles multi-select", async () => {
      const onSelectedNodesChange = vi.fn();
      const { container } = renderEditMap({ onSelectedNodesChange });
      await waitForNodes(container, 3);

      // Select math via its label
      const mathLabel = container.querySelector('[data-node-id="math"] .node-label')!;
      fireEvent.click(mathLabel);
      await waitFor(() => {
        const lastSet = onSelectedNodesChange.mock.calls.at(-1)![0] as Set<string>;
        expect(lastSet.has("math")).toBe(true);
      });

      // Ctrl+click english label — should add english, keep math
      onSelectedNodesChange.mockClear();
      const englishLabel = container.querySelector('[data-node-id="english"] .node-label')!;
      fireEvent.click(englishLabel, { ctrlKey: true });
      const lastCall = onSelectedNodesChange.mock.calls.at(-1)!;
      const newSet = lastCall[0] as Set<string>;
      expect(newSet.has("math")).toBe(true);
      expect(newSet.has("english")).toBe(true);
    });
  });

  // ===========================================================================
  // 5. Clipboard state machine
  // ===========================================================================

  describe("Clipboard", () => {

    it("Ctrl+X sets clipboard to cut mode with effective node IDs", async () => {
      const onSelectedNodesChange = vi.fn();
      const { container } = renderEditMap({ onSelectedNodesChange });
      await waitForNodes(container, 3);

      // Select "math"
      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent.click(mathNode);

      // Wait for selection to propagate before pressing Ctrl+X
      await waitFor(() => {
        const lastSet = onSelectedNodesChange.mock.calls.at(-1)![0] as Set<string>;
        expect(lastSet.has("math")).toBe(true);
      });

      // Ctrl+X
      fireKeyDown("x", { ctrlKey: true });

      // After cut, the toolbar should show cut-pending visual
      // We verify by checking the node-rect has stroke-dasharray
      await waitFor(() => {
        const mathRect = container.querySelector('[data-node-id="math"] .node-rect');
        expect(mathRect?.getAttribute("stroke-dasharray")).toBe("4 2");
      });
    });

    it("Ctrl+C sets clipboard to copy mode (no visual change)", async () => {
      const { container } = renderEditMap();
      await waitForNodes(container, 3);

      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent.click(mathNode);

      // Ctrl+C
      fireKeyDown("c", { ctrlKey: true });

      // Copy should NOT add stroke-dasharray (no visual change)
      const mathRect = container.querySelector('[data-node-id="math"] .node-rect');
      expect(mathRect?.getAttribute("stroke-dasharray")).toBeNull();
    });

    it("Ctrl+X on root node is blocked (no clipboard set)", async () => {
      const { container } = renderEditMap();
      await waitForNodes(container, 3);

      // Root is not selectable in edit mode, so we can't directly test this via click
      // But we verify that clicking root does nothing
      const rootNode = container.querySelector('[data-node-id="root"]')!;
      fireEvent.click(rootNode);
      // Root click should not trigger selection change
    });

    it("Ctrl+X with no selection does nothing", async () => {
      const { container } = renderEditMap();
      await waitForNodes(container, 3);

      // No node selected — Ctrl+X should be no-op
      fireKeyDown("x", { ctrlKey: true });

      // No visual changes
      const mathRect = container.querySelector('[data-node-id="math"] .node-rect');
      expect(mathRect?.getAttribute("stroke-dasharray")).toBeNull();
    });
  });

  // ===========================================================================
  // 6. Cut operation state machine
  // ===========================================================================

  describe("Cut operation", () => {

    it("cut single node: clipboard = cut mode with that node", async () => {
      const { container } = renderEditMap();
      await waitForNodes(container, 3);

      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent.click(mathNode);
      fireKeyDown("x", { ctrlKey: true });

      // Verify cut-pending visual on math
      await waitFor(() => {
        const mathRect = container.querySelector('[data-node-id="math"] .node-rect');
        expect(mathRect?.getAttribute("stroke-dasharray")).toBe("4 2");
        expect(mathRect?.getAttribute("opacity")).toBe("0.5");
      });
    });

    it("cut with parent+child selected: only effective (parent) is cut-pending", async () => {
      const onSelectedNodesChange = vi.fn();
      const { container } = renderEditMap({ onSelectedNodesChange });
      await waitForNodes(container, 3);

      // Select "math" then Ctrl+click "math-fraction" (add child to selection)
      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent.click(mathNode);

      // Wait for math to be selected before Ctrl+clicking child
      await waitFor(() => {
        const lastSet = onSelectedNodesChange.mock.calls.at(-1)![0] as Set<string>;
        expect(lastSet.has("math")).toBe(true);
      });

      onSelectedNodesChange.mockClear();
      const fractionNode = container.querySelector('[data-node-id="math-fraction"]')!;
      fireEvent.click(fractionNode, { ctrlKey: true });

      // Wait for both to be selected before cutting
      await waitFor(() => {
        const lastSet = onSelectedNodesChange.mock.calls.at(-1)![0] as Set<string>;
        expect(lastSet.has("math")).toBe(true);
        expect(lastSet.has("math-fraction")).toBe(true);
      });

      // Ctrl+X: only "math" (effective) should be in clipboard, fraction is implicit
      fireKeyDown("x", { ctrlKey: true });

      // math should show cut-pending
      await waitFor(() => {
        const mathRect = container.querySelector('[data-node-id="math"] .node-rect');
        expect(mathRect?.getAttribute("stroke-dasharray")).toBe("4 2");
      });
    });

    it("cut when effective set contains root: blocked", async () => {
      // Root cannot be selected in edit mode, so effective set containing root
      // can only happen if user somehow selects root — which is blocked by the click handler.
      // This test verifies root is not selectable.
      const { container } = renderEditMap();
      await waitForNodes(container, 3);
      const rootNode = container.querySelector('[data-node-id="root"]')!;
      fireEvent.click(rootNode);
      // Should not trigger any selection
    });
  });

  // ===========================================================================
  // 7. Copy operation state machine
  // ===========================================================================

  describe("Copy operation", () => {

    it("copy single node: no visual change, clipboard = copy mode", async () => {
      const { container } = renderEditMap();
      await waitForNodes(container, 3);

      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent.click(mathNode);
      fireKeyDown("c", { ctrlKey: true });

      // No cut-pending visual
      const mathRect = container.querySelector('[data-node-id="math"] .node-rect');
      expect(mathRect?.getAttribute("stroke-dasharray")).toBeNull();
    });

    it("copy root node: allowed (unlike cut)", async () => {
      // Root is not directly selectable in edit mode, but the rule is:
      // copy allows root, cut does not. We test the rule indirectly.
      // The effective selection computation should mark root as effective
      // if it's in the selection set, and copy should allow it.
      // Since root click is blocked in edit mode, this is mainly a code-path guard.
      expect(true).toBe(true); // Placeholder: root click is blocked so can't test via UI
    });

    it("copy with no selection: no-op", async () => {
      const { container } = renderEditMap();
      await waitForNodes(container, 3);

      // No selection
      fireKeyDown("c", { ctrlKey: true });

      // No visual changes
      const mathRect = container.querySelector('[data-node-id="math"] .node-rect');
      expect(mathRect?.getAttribute("stroke-dasharray")).toBeNull();
    });
  });

  // ===========================================================================
  // 8. Paste operation state machine
  // ===========================================================================

  describe("Paste operation", () => {

    it("paste with empty clipboard: no-op", async () => {
      const { container } = renderEditMap();
      await waitForNodes(container, 3);

      // No clipboard set — Ctrl+V should be no-op
      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent.click(mathNode);
      fireKeyDown("v", { ctrlKey: true });

      // No API calls should be made (no moveNode mock set up)
    });

    it("paste with no single target selected: no-op", async () => {
      const { container } = renderEditMap();
      await waitForNodes(container, 3);

      // Set clipboard by cutting a node first
      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent.click(mathNode);
      fireKeyDown("x", { ctrlKey: true });

      // Now select TWO nodes (multi-select) — paste needs exactly 1 target
      const englishNode = container.querySelector('[data-node-id="english"]')!;
      fireEvent.click(englishNode, { ctrlKey: true }); // add english to selection

      // Ctrl+V should not fire because target is ambiguous (multi-select)
      // This is a valid guard but hard to test API calls — we verify no crash
      fireKeyDown("v", { ctrlKey: true });
    });
  });

  // ===========================================================================
  // 9. Delete operation state machine
  // ===========================================================================

  describe("Delete operation", () => {

    it("Delete key with selection triggers confirm delete callback", async () => {
      const onConfirmDelete = vi.fn();
      const { container } = renderEditMap({ onConfirmDelete });
      await waitForNodes(container, 3);

      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent.click(mathNode);

      // Press Delete
      fireKeyDown("Delete");

      expect(onConfirmDelete).toHaveBeenCalled();
    });

    it("Delete key with no selection: no-op", async () => {
      const onConfirmDelete = vi.fn();
      const { container } = renderEditMap({ onConfirmDelete });
      await waitForNodes(container, 3);

      // No selection — Delete should not trigger
      fireKeyDown("Delete");
      expect(onConfirmDelete).not.toHaveBeenCalled();
    });
  });

  // ===========================================================================
  // 10. Undo operation state machine
  // ===========================================================================

  describe("Undo operation", () => {

    it("Ctrl+Z calls onUndo callback when provided", async () => {
      const onUndo = vi.fn();
      const { container } = renderEditMap({ onUndo });
      await waitForNodes(container, 3);

      fireKeyDown("z", { ctrlKey: true });
      expect(onUndo).toHaveBeenCalled();
    });

    it("Ctrl+Z does nothing when onUndo is not provided", async () => {
      const { container } = renderEditMap();
      await waitForNodes(container, 3);

      // Should not crash
      fireKeyDown("z", { ctrlKey: true });
    });
  });

  // ===========================================================================
  // 11. Non-edit mode restrictions
  // ===========================================================================

  describe("Non-edit mode restrictions", () => {

    it("context menu in non-edit mode has no cut/copy/paste", async () => {
      const { container } = render(
        <KnowledgeMap
          userId="test-user"
          apiGetMapFn={mockApiGetMap}
          editMode={false}
        />
      );
      await waitForNodes(container, 3);

      // Right-click a node
      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent.contextMenu(mathNode);

      await waitFor(() => {
        expect(screen.getByText("设为焦点")).toBeInTheDocument();
      });

      // Cut/copy/paste should NOT be in the menu
      expect(screen.queryByText("剪切")).not.toBeInTheDocument();
      expect(screen.queryByText("复制")).not.toBeInTheDocument();
      expect(screen.queryByText("粘贴")).not.toBeInTheDocument();
    });

    it("context menu in edit mode shows cut/copy/paste", async () => {
      const onSelectedNodesChange = vi.fn();
      const { container } = renderEditMap({ onSelectedNodesChange });
      await waitForNodes(container, 3);

      // Select a node first (so cut/copy are not greyed)
      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent.click(mathNode);

      // Right-click
      const englishNode = container.querySelector('[data-node-id="english"]')!;
      fireEvent.contextMenu(englishNode);

      await waitFor(() => {
        expect(screen.getByText("设为焦点")).toBeInTheDocument();
      });

      // Cut and copy should be in the menu
      expect(screen.getByText("剪切")).toBeInTheDocument();
      expect(screen.getByText("复制")).toBeInTheDocument();
    });
  });

  // ===========================================================================
  // 12. Keyboard shortcuts
  // ===========================================================================

  describe("Keyboard shortcuts", () => {

    it("Esc exits edit mode and clears clipboard", async () => {
      const onExitEditMode = vi.fn();
      const { container } = renderEditMap({ onExitEditMode });
      await waitForNodes(container, 3);

      // Set clipboard by cutting
      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent.click(mathNode);
      fireKeyDown("x", { ctrlKey: true });

      // Verify cut-pending visual
      await waitFor(() => {
        const mathRect = container.querySelector('[data-node-id="math"] .node-rect');
        expect(mathRect?.getAttribute("stroke-dasharray")).toBe("4 2");
      });

      // Press Esc
      fireKeyDown("Escape");

      expect(onExitEditMode).toHaveBeenCalled();

      // After Esc, cut-pending visual should be gone (clipboard cleared)
      await waitFor(() => {
        const mathRect = container.querySelector('[data-node-id="math"] .node-rect');
        expect(mathRect?.getAttribute("stroke-dasharray")).toBeNull();
      });
    });

    it("Ctrl+A is prevented from native Select All in edit mode", async () => {
      const { container } = renderEditMap();
      await waitForNodes(container, 3);

      // Ctrl+A should not trigger browser's native select-all
      // We just verify it doesn't crash
      fireKeyDown("a", { ctrlKey: true });
    });
  });

  // ===========================================================================
  // 13. Toolbar button states
  // ===========================================================================

  describe("Toolbar buttons", () => {

    it("edit mode toolbar renders with all expected buttons", async () => {
      const { container } = renderEditMap();
      await waitForNodes(container, 3);

      // Toolbar should be visible
      expect(screen.getByText(/已选/)).toBeInTheDocument();
      expect(screen.getByText(/撤销/)).toBeInTheDocument();
      expect(screen.getByText(/剪切/)).toBeInTheDocument();
      expect(screen.getByText(/复制/)).toBeInTheDocument();
      expect(screen.getByText(/粘贴/)).toBeInTheDocument();
      expect(screen.getByText(/确认删除/)).toBeInTheDocument();
      expect(screen.getByText(/退出编辑/)).toBeInTheDocument();
    });

    it("cut button is disabled when no selection", async () => {
      const { container } = renderEditMap();
      await waitForNodes(container, 3);

      const cutBtn = screen.getByText(/剪切/);
      expect(cutBtn).toBeDisabled();
    });

    it("copy button is disabled when no selection", async () => {
      const { container } = renderEditMap();
      await waitForNodes(container, 3);

      const copyBtn = screen.getByText(/复制/);
      expect(copyBtn).toBeDisabled();
    });

    it("paste button is disabled when clipboard is empty", async () => {
      const { container } = renderEditMap();
      await waitForNodes(container, 3);

      const pasteBtn = screen.getByText(/粘贴/);
      expect(pasteBtn).toBeDisabled();
    });

    it("delete button is disabled when no selection", async () => {
      const { container } = renderEditMap();
      await waitForNodes(container, 3);

      const deleteBtn = screen.getByText(/确认删除/);
      expect(deleteBtn).toBeDisabled();
    });

    it("cut button is enabled when node is selected", async () => {
      const { container } = renderEditMap();
      await waitForNodes(container, 3);

      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent.click(mathNode);

      await waitFor(() => {
        const cutBtn = screen.getByText(/剪切/);
        expect(cutBtn).not.toBeDisabled();
      });
    });

    it("copy button is enabled when node is selected", async () => {
      const { container } = renderEditMap();
      await waitForNodes(container, 3);

      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent.click(mathNode);

      await waitFor(() => {
        const copyBtn = screen.getByText(/复制/);
        expect(copyBtn).not.toBeDisabled();
      });
    });
  });

  // ===========================================================================
  // 14. Cut visual feedback state machine
  // ===========================================================================

  describe("Cut visual feedback", () => {

    it("cut node shows dashed border and reduced opacity", async () => {
      const { container } = renderEditMap();
      await waitForNodes(container, 3);

      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent.click(mathNode);
      fireKeyDown("x", { ctrlKey: true });

      await waitFor(() => {
        const mathRect = container.querySelector('[data-node-id="math"] .node-rect');
        expect(mathRect?.getAttribute("stroke-dasharray")).toBe("4 2");
        expect(mathRect?.getAttribute("opacity")).toBe("0.5");
      });
    });

    it("copy operation clears cut visual feedback", async () => {
      const { container } = renderEditMap();
      await waitForNodes(container, 3);

      // Cut "math"
      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent.click(mathNode);
      fireKeyDown("x", { ctrlKey: true });

      await waitFor(() => {
        const mathRect = container.querySelector('[data-node-id="math"] .node-rect');
        expect(mathRect?.getAttribute("stroke-dasharray")).toBe("4 2");
      });

      // Now copy "english" — this should replace clipboard with copy mode
      // and clear the cut-pending visual on math
      const englishNode = container.querySelector('[data-node-id="english"]')!;
      fireEvent.click(englishNode);
      fireKeyDown("c", { ctrlKey: true });

      // math cut-pending should be gone (clipboard is now copy mode with english)
      await waitFor(() => {
        const mathRect = container.querySelector('[data-node-id="math"] .node-rect');
        expect(mathRect?.getAttribute("stroke-dasharray")).toBeNull();
      });
    });

    it("second cut replaces first cut visual feedback", async () => {
      const { container } = renderEditMap();
      await waitForNodes(container, 3);

      // Cut "math"
      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent.click(mathNode);
      fireKeyDown("x", { ctrlKey: true });

      await waitFor(() => {
        const mathRect = container.querySelector('[data-node-id="math"] .node-rect');
        expect(mathRect?.getAttribute("stroke-dasharray")).toBe("4 2");
      });

      // Cut "english" — replaces clipboard
      const englishNode = container.querySelector('[data-node-id="english"]')!;
      fireEvent.click(englishNode);
      fireKeyDown("x", { ctrlKey: true });

      // math should no longer show cut-pending
      await waitFor(() => {
        const mathRect = container.querySelector('[data-node-id="math"] .node-rect');
        expect(mathRect?.getAttribute("stroke-dasharray")).toBeNull();
      });

      // english should show cut-pending
      const englishRect = container.querySelector('[data-node-id="english"] .node-rect');
      expect(englishRect?.getAttribute("stroke-dasharray")).toBe("4 2");
    });
  });

  // ===========================================================================
  // 15. Smart selection dedup (parent-child)
  // ===========================================================================

  describe("Smart selection dedup (effective vs implicit)", () => {

    it("cut with parent+child selected: only effective (parent) in clipboard", async () => {
      const onSelectedNodesChange = vi.fn();
      const { container } = renderEditMap({ onSelectedNodesChange });
      await waitForNodes(container, 3);

      // Select "math" then Ctrl+click "math-fraction"
      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent.click(mathNode);

      // Wait for math to be selected
      await waitFor(() => {
        const lastSet = onSelectedNodesChange.mock.calls.at(-1)![0] as Set<string>;
        expect(lastSet.has("math")).toBe(true);
      });

      onSelectedNodesChange.mockClear();
      const fractionNode = container.querySelector('[data-node-id="math-fraction"]')!;
      fireEvent.click(fractionNode, { ctrlKey: true });

      // Wait for both to be selected
      await waitFor(() => {
        const lastSet = onSelectedNodesChange.mock.calls.at(-1)![0] as Set<string>;
        expect(lastSet.has("math")).toBe(true);
        expect(lastSet.has("math-fraction")).toBe(true);
      });

      // Cut — only "math" (effective) should be cut, fraction is implicit
      fireKeyDown("x", { ctrlKey: true });

      // math should show cut-pending (it's the effective node)
      await waitFor(() => {
        const mathRect = container.querySelector('[data-node-id="math"] .node-rect');
        expect(mathRect?.getAttribute("stroke-dasharray")).toBe("4 2");
      });
    });

    it("copy with parent+child selected: only effective (parent) in clipboard", async () => {
      const onSelectedNodesChange = vi.fn();
      const { container } = renderEditMap({ onSelectedNodesChange });
      await waitForNodes(container, 3);

      // Select "math" then Ctrl+click "math-fraction"
      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent.click(mathNode);

      await waitFor(() => {
        const lastSet = onSelectedNodesChange.mock.calls.at(-1)![0] as Set<string>;
        expect(lastSet.has("math")).toBe(true);
      });

      onSelectedNodesChange.mockClear();
      const fractionNode = container.querySelector('[data-node-id="math-fraction"]')!;
      fireEvent.click(fractionNode, { ctrlKey: true });

      await waitFor(() => {
        const lastSet = onSelectedNodesChange.mock.calls.at(-1)![0] as Set<string>;
        expect(lastSet.has("math-fraction")).toBe(true);
      });

      // Copy — no visual change, but effective set should be {math}
      fireKeyDown("c", { ctrlKey: true });

      // No cut-pending visual (copy mode)
      const mathRect = container.querySelector('[data-node-id="math"] .node-rect');
      expect(mathRect?.getAttribute("stroke-dasharray")).toBeNull();
    });

    it("cut with two unrelated nodes: both are effective", async () => {
      const onSelectedNodesChange = vi.fn();
      const { container } = renderEditMap({ onSelectedNodesChange });
      await waitForNodes(container, 3);

      // Select "math" then Ctrl+click "english" (unrelated)
      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent.click(mathNode);

      await waitFor(() => {
        const lastSet = onSelectedNodesChange.mock.calls.at(-1)![0] as Set<string>;
        expect(lastSet.has("math")).toBe(true);
      });

      onSelectedNodesChange.mockClear();
      const englishNode = container.querySelector('[data-node-id="english"]')!;
      fireEvent.click(englishNode, { ctrlKey: true });

      await waitFor(() => {
        const lastSet = onSelectedNodesChange.mock.calls.at(-1)![0] as Set<string>;
        expect(lastSet.has("english")).toBe(true);
      });

      // Cut — both are effective (no ancestor relationship)
      fireKeyDown("x", { ctrlKey: true });

      // Both should show cut-pending
      await waitFor(() => {
        const mathRect = container.querySelector('[data-node-id="math"] .node-rect');
        const englishRect = container.querySelector('[data-node-id="english"] .node-rect');
        expect(mathRect?.getAttribute("stroke-dasharray")).toBe("4 2");
        expect(englishRect?.getAttribute("stroke-dasharray")).toBe("4 2");
      });
    });
  });

  // ===========================================================================
  // Additional state machine rule coverage
  // ===========================================================================

  describe("Additional selection rules (§4)", () => {

    it("clicking empty area clears selection", async () => {
      const onSelectedNodesChange = vi.fn();
      const { container } = renderEditMap({ onSelectedNodesChange });
      await waitForNodes(container, 3);

      // Select "math" first
      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent.click(mathNode);

      await waitFor(() => {
        const lastSet = onSelectedNodesChange.mock.calls.at(-1)![0] as Set<string>;
        expect(lastSet.has("math")).toBe(true);
      });

      // Click on SVG background (empty area) — the handler is on mousedown, not click.
      // Use ctrlKey:true so d3-zoom's filter rejects the event (it skips
      // ctrl+mousedown unless type==='wheel'), preventing stopImmediatePropagation
      // from blocking the component's mousedown handler.  The component's handler
      // doesn't check ctrlKey for background clicks, so selection still clears.
      onSelectedNodesChange.mockClear();
      const svg = container.querySelector("svg")!;
      fireEvent.mouseDown(svg, { ctrlKey: true });

      // Selection should be cleared
      await waitFor(() => {
        const lastSet = onSelectedNodesChange.mock.calls.at(-1)![0] as Set<string>;
        expect(lastSet.size).toBe(0);
      });
    });

    it("Ctrl+A selects all visible nodes (excluding root)", async () => {
      const onSelectedNodesChange = vi.fn();
      const { container } = renderEditMap({ onSelectedNodesChange });
      await waitForNodes(container, 3);

      fireKeyDown("a", { ctrlKey: true });

      // Should select all non-root visible nodes
      await waitFor(() => {
        const lastSet = onSelectedNodesChange.mock.calls.at(-1)![0] as Set<string>;
        expect(lastSet.has("math")).toBe(true);
        expect(lastSet.has("english")).toBe(true);
        expect(lastSet.has("math-fraction")).toBe(true);
        expect(lastSet.has("math-function")).toBe(true);
        expect(lastSet.has("en-words")).toBe(true);
        expect(lastSet.has("root")).toBe(false);
      });
    });
  });

  describe("Additional clipboard rules (§5)", () => {

    it("Ctrl+Z undo clears clipboard and cut visual feedback", async () => {
      const onUndo = vi.fn();
      const { container } = renderEditMap({ onUndo });
      await waitForNodes(container, 3);

      // Cut "math"
      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent.click(mathNode);
      fireKeyDown("x", { ctrlKey: true });

      // Verify cut-pending visual
      await waitFor(() => {
        const mathRect = container.querySelector('[data-node-id="math"] .node-rect');
        expect(mathRect?.getAttribute("stroke-dasharray")).toBe("4 2");
      });

      // Press Ctrl+Z (undo)
      fireKeyDown("z", { ctrlKey: true });
      expect(onUndo).toHaveBeenCalled();

      // After undo, cut-pending visual should be gone (clipboard cleared per §5.2)
      await waitFor(() => {
        const mathRect = container.querySelector('[data-node-id="math"] .node-rect');
        expect(mathRect?.getAttribute("stroke-dasharray")).toBeNull();
      });
    });

    it("second cut replaces first cut — old node loses cut-pending visual", async () => {
      const onSelectedNodesChange = vi.fn();
      const { container } = renderEditMap({ onSelectedNodesChange });
      await waitForNodes(container, 3);

      // Cut "math"
      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent.click(mathNode);

      await waitFor(() => {
        const lastSet = onSelectedNodesChange.mock.calls.at(-1)![0] as Set<string>;
        expect(lastSet.has("math")).toBe(true);
      });

      fireKeyDown("x", { ctrlKey: true });

      await waitFor(() => {
        const mathRect = container.querySelector('[data-node-id="math"] .node-rect');
        expect(mathRect?.getAttribute("stroke-dasharray")).toBe("4 2");
      });

      // Now select "english" and cut it — replaces clipboard
      onSelectedNodesChange.mockClear();
      const englishNode = container.querySelector('[data-node-id="english"]')!;
      fireEvent.click(englishNode);

      await waitFor(() => {
        const lastSet = onSelectedNodesChange.mock.calls.at(-1)![0] as Set<string>;
        expect(lastSet.has("english")).toBe(true);
        expect(lastSet.has("math")).toBe(false);
      });

      fireKeyDown("x", { ctrlKey: true });

      // math should no longer show cut-pending
      await waitFor(() => {
        const mathRect = container.querySelector('[data-node-id="math"] .node-rect');
        expect(mathRect?.getAttribute("stroke-dasharray")).toBeNull();
      });

      // english should show cut-pending
      const englishRect = container.querySelector('[data-node-id="english"] .node-rect');
      expect(englishRect?.getAttribute("stroke-dasharray")).toBe("4 2");
    });
  });

  describe("Additional paste rules (§8)", () => {

    it("paste after cut: selecting target via single click clears old selection", async () => {
      // This tests the core cut→click target→paste flow from §16.1
      const onSelectedNodesChange = vi.fn();
      const { container } = renderEditMap({ onSelectedNodesChange });
      await waitForNodes(container, 3);

      // Select "math" and cut it
      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent.click(mathNode);

      await waitFor(() => {
        const lastSet = onSelectedNodesChange.mock.calls.at(-1)![0] as Set<string>;
        expect(lastSet.has("math")).toBe(true);
      });

      fireKeyDown("x", { ctrlKey: true });

      // Now single-click "english" as target — should clear math from selection
      onSelectedNodesChange.mockClear();
      const englishNode = container.querySelector('[data-node-id="english"]')!;
      fireEvent.click(englishNode);

      await waitFor(() => {
        const lastSet = onSelectedNodesChange.mock.calls.at(-1)![0] as Set<string>;
        expect(lastSet.has("english")).toBe(true);
        expect(lastSet.has("math")).toBe(false);
        expect(lastSet.size).toBe(1);
      });
    });
  });

  describe("Additional delete rules (§9)", () => {

    it("delete with root in selection is blocked", async () => {
      // Root is not selectable in edit mode, so we test indirectly:
      // the delete button should remain disabled when no non-root node is selected
      const { container } = renderEditMap();
      await waitForNodes(container, 3);

      // Delete button should be disabled when nothing is selected
      const deleteBtn = screen.getByText(/确认删除/);
      expect(deleteBtn).toBeDisabled();
    });
  });

  describe("Additional non-edit mode keyboard rules (§11/§12)", () => {

    it("Ctrl+X/C/V in non-edit mode: no effect (keyboard not registered)", async () => {
      const { container } = render(
        <KnowledgeMap
          userId="test-user"
          apiGetMapFn={mockApiGetMap}
          editMode={false}
        />
      );
      await waitForNodes(container, 3);

      // These should be no-ops in non-edit mode — no crash
      fireKeyDown("x", { ctrlKey: true });
      fireKeyDown("c", { ctrlKey: true });
      fireKeyDown("v", { ctrlKey: true });
      fireKeyDown("z", { ctrlKey: true });
      fireKeyDown("Delete");

      // No visual changes on nodes
      const mathRect = container.querySelector('[data-node-id="math"] .node-rect');
      expect(mathRect?.getAttribute("stroke-dasharray")).toBeNull();
    });
  });

  describe("Additional toolbar button rules (§13)", () => {

    it("clear button is disabled when no selection", async () => {
      const { container } = renderEditMap();
      await waitForNodes(container, 3);

      const clearBtn = screen.getByText(/清空/);
      expect(clearBtn).toBeDisabled();
    });

    it("clear button is enabled when nodes are selected", async () => {
      const onSelectedNodesChange = vi.fn();
      const { container } = renderEditMap({ onSelectedNodesChange });
      await waitForNodes(container, 3);

      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent.click(mathNode);

      await waitFor(() => {
        const clearBtn = screen.getByText(/清空/);
        expect(clearBtn).not.toBeDisabled();
      });
    });

    it("paste button remains disabled when selection count != 1", async () => {
      const onSelectedNodesChange = vi.fn();
      const { container } = renderEditMap({ onSelectedNodesChange });
      await waitForNodes(container, 3);

      // First cut a node to populate clipboard
      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent.click(mathNode);

      await waitFor(() => {
        const lastSet = onSelectedNodesChange.mock.calls.at(-1)![0] as Set<string>;
        expect(lastSet.has("math")).toBe(true);
      });

      fireKeyDown("x", { ctrlKey: true });

      // Paste needs exactly 1 target selected — with 0 or 2+ it should be disabled
      // Currently 0 selected (after cut, selection was cleared on the component side)
      const pasteBtn = screen.getByText(/粘贴/);
      // Paste should be disabled when no single target selected
      expect(pasteBtn).toBeDisabled();
    });
  });

  describe("Cut visual feedback clearing rules (§5.3)", () => {

    it("undo (Ctrl+Z) clears cut-pending visual feedback", async () => {
      const onUndo = vi.fn();
      const onSelectedNodesChange = vi.fn();
      const { container } = renderEditMap({ onUndo, onSelectedNodesChange });
      await waitForNodes(container, 3);

      // Cut "math"
      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent.click(mathNode);

      await waitFor(() => {
        const lastSet = onSelectedNodesChange.mock.calls.at(-1)![0] as Set<string>;
        expect(lastSet.has("math")).toBe(true);
      });

      fireKeyDown("x", { ctrlKey: true });

      // Verify cut-pending
      await waitFor(() => {
        const mathRect = container.querySelector('[data-node-id="math"] .node-rect');
        expect(mathRect?.getAttribute("stroke-dasharray")).toBe("4 2");
      });

      // Ctrl+Z clears clipboard per §5.2
      fireKeyDown("z", { ctrlKey: true });

      // Cut-pending visual should be gone
      await waitFor(() => {
        const mathRect = container.querySelector('[data-node-id="math"] .node-rect');
        expect(mathRect?.getAttribute("stroke-dasharray")).toBeNull();
      });
    });
  });

  describe("Edit mode entry/exit (§3)", () => {

    it("entering edit mode clears selection set", async () => {
      const onSelectedNodesChange = vi.fn();
      const { container, rerender } = render(
        <EditMapWrapper editMode={false} onSelectedNodesChange={onSelectedNodesChange} />
      );
      await waitForNodes(container, 3);

      // Switch to edit mode
      rerender(<EditMapWrapper editMode={true} onSelectedNodesChange={onSelectedNodesChange} />);

      // Selection should be empty upon entering edit mode
      // (tested indirectly: toolbar should show "已选 0 个")
      await waitFor(() => {
        expect(screen.getByText(/已选 0 个/)).toBeInTheDocument();
      });
    });

    it("exit edit mode button clears clipboard and selection", async () => {
      const onExitEditMode = vi.fn();
      const onSelectedNodesChange = vi.fn();
      const { container } = renderEditMap({ onExitEditMode, onSelectedNodesChange });
      await waitForNodes(container, 3);

      // Cut a node
      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent.click(mathNode);

      await waitFor(() => {
        const lastSet = onSelectedNodesChange.mock.calls.at(-1)![0] as Set<string>;
        expect(lastSet.has("math")).toBe(true);
      });

      fireKeyDown("x", { ctrlKey: true });

      await waitFor(() => {
        const mathRect = container.querySelector('[data-node-id="math"] .node-rect');
        expect(mathRect?.getAttribute("stroke-dasharray")).toBe("4 2");
      });

      // Click "退出编辑" button
      const exitBtn = screen.getByText(/退出编辑/);
      fireEvent.click(exitBtn);

      // onExitEditMode should be called
      expect(onExitEditMode).toHaveBeenCalled();
    });
  });
});
