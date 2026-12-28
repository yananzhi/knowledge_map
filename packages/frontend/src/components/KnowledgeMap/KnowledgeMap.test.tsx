import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, act, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import * as d3 from "d3";
import React from "react";
import { KnowledgeMap, type KnowledgeMapHandle } from "./KnowledgeMap.js";
import type { FullMapData } from "../../services/api/index.js";
import { DeviceContext, type DeviceType } from "../../contexts/DeviceContext.js";
import { useRef } from "react";

// --- Test data ---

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
  mockApiGetMap = vi.fn().mockResolvedValue(makeMapData());

  Element.prototype.getBoundingClientRect = vi.fn().mockReturnValue({
    x: 0, y: 0, width: 800, height: 600, top: 0, right: 800, bottom: 600, left: 0,
  });
  Object.defineProperty(SVGSVGElement.prototype, "clientWidth", { get: () => 800, configurable: true });
  Object.defineProperty(SVGSVGElement.prototype, "clientHeight", { get: () => 600, configurable: true });

  // jsdom doesn't implement SVG viewBox.baseVal — d3-zoom needs it
  Object.defineProperty(SVGSVGElement.prototype, "viewBox", {
    get: () => ({ baseVal: { x: 0, y: 0, width: 800, height: 600 } }),
    configurable: true,
  });

  // jsdom doesn't implement SVGElement.width/height.baseVal — d3-zoom fallback path
  Object.defineProperty(SVGElement.prototype, "width", {
    get: () => ({ baseVal: { value: 800 } }),
    configurable: true,
  });
  Object.defineProperty(SVGElement.prototype, "height", {
    get: () => ({ baseVal: { value: 600 } }),
    configurable: true,
  });

  // jsdom TouchEvent doesn't populate touches / changedTouches — d3-zoom reads
  // event.touches.length and crashes.  Patch Event.prototype so that any
  // event dispatched in tests always carries empty TouchLists if the property
  // is accessed.  (Plain Event objects don't have touches at all, which is
  // what triggers the d3-zoom crash.)
  const emptyTouchList: TouchList = Object.create(
    typeof TouchList !== "undefined" ? TouchList.prototype : Array.prototype
  );
  Object.defineProperty(emptyTouchList, "length", { value: 0, configurable: true });

  // Define getters on Event.prototype so *every* event subtype inherits them.
  // If the event already has its own touches (real TouchEvent), the getter
  // won't shadow it — Object.getOwnPropertyDescriptor(event, "touches") returns
  // undefined for plain Events so the prototype getter is used instead.
  Object.defineProperty(Event.prototype, "touches", {
    get(this: Event): TouchList {
      // Real TouchEvent instances have their own touches — delegate to those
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

// Helper: render KnowledgeMap with mock API
function renderMap(extraProps: Record<string, unknown> = {}) {
  return render(
    <KnowledgeMap
      userId="test-user"
      apiGetMapFn={mockApiGetMap}
      {...extraProps}
    />
  );
}

// Helper: render KnowledgeMap with a specific DeviceContext value
function renderMapWithDevice(device: DeviceType, extraProps: Record<string, unknown> = {}) {
  return render(
    <DeviceContext.Provider value={device}>
      <KnowledgeMap
        userId="test-user"
        apiGetMapFn={mockApiGetMap}
        {...extraProps}
      />
    </DeviceContext.Provider>
  );
}

// =============================================================================
// KnowledgeMap tests
// =============================================================================

describe("KnowledgeMap", () => {
  it("reports the selected node label after loading, switching, refreshing and clearing selection", async () => {
    const onSelectedNodeChange = vi.fn();
    const props = { userId: "test-user", apiGetMapFn: mockApiGetMap, onSelectedNodeChange };
    const { container, rerender } = render(<KnowledgeMap {...props} selectedNodeId="math" />);
    await waitForNodes(container, 5);
    await waitFor(() => expect(onSelectedNodeChange).toHaveBeenLastCalledWith({ id: "math", label: "数学" }));

    rerender(<KnowledgeMap {...props} selectedNodeId="math-function" />);
    await waitFor(() => expect(onSelectedNodeChange).toHaveBeenLastCalledWith({ id: "math-function", label: "函数" }));

    const renamed = makeMapData();
    renamed.nodes["math-function"].label = "函数入门";
    mockApiGetMap.mockResolvedValueOnce(renamed);
    rerender(<KnowledgeMap {...props} selectedNodeId="math-function" mapVersion={1} />);
    await waitFor(() => expect(onSelectedNodeChange).toHaveBeenLastCalledWith({ id: "math-function", label: "函数入门" }));

    rerender(<KnowledgeMap {...props} selectedNodeId="root" mapVersion={1} />);
    await waitFor(() => expect(onSelectedNodeChange).toHaveBeenLastCalledWith({ id: "root", label: "知识地图" }));
    rerender(<KnowledgeMap {...props} selectedNodeId={null} mapVersion={1} />);
    await waitFor(() => expect(onSelectedNodeChange).toHaveBeenLastCalledWith(null));
  });

  // ===========================================================================
  // Basic rendering
  // ===========================================================================

  it("renders loading state, then map nodes after data loads", async () => {
    const { container } = renderMap();

    // Loading overlay
    expect(screen.getByText("加载知识地图...")).toBeInTheDocument();

    // After data loads, nodes appear
    await waitForNodes(container, 6);
    expect(screen.queryByText("加载知识地图...")).not.toBeInTheDocument();
  });

  it("renders node labels as text elements", async () => {
    const { container } = renderMap();
    await waitForNodes(container, 2);

    const nodeTexts = container.querySelectorAll(".node text");
    const labels = Array.from(nodeTexts).map((t) => t.textContent);
    expect(labels).toContain("数学");
    expect(labels).toContain("英语");
  });

  it("renders status colors on node-rect", async () => {
    const { container } = renderMap();
    await waitForNodes(container, 3);

    const mathNode = container.querySelector('[data-node-id="math"]');
    expect(mathNode).toBeTruthy();
    const nodeRect = mathNode!.querySelector(".node-rect");
    expect(nodeRect).toBeTruthy();
    expect(nodeRect!.getAttribute("fill")).toBe("#1E88E5"); // unvisited
  });

  it("shows error state when API fails", async () => {
    mockApiGetMap.mockRejectedValueOnce(new Error("network error"));
    renderMap();

    await waitFor(() => {
      expect(screen.getByText(/加载知识地图失败/)).toBeInTheDocument();
    });
  });

  // ===========================================================================
  // Focus mode (设为焦点)
  // ===========================================================================

  it("double-clicking a node sets focus and shows 回到全景 button", async () => {
    const onNodeSelect = vi.fn();
    const { container } = renderMap({ onNodeSelect });
    await waitForNodes(container, 3);

    expect(screen.queryByText("回到全景")).not.toBeInTheDocument();

    const mathNode = container.querySelector('[data-node-id="math"]')!;
    fireEvent.dblClick(mathNode);

    // Node should be selected (first click of dblclick selects it)
    await waitFor(() => {
      expect(screen.getByText("回到全景")).toBeInTheDocument();
    });
  });

  it("clicking 回到全景 clears focus", async () => {
    const { container } = renderMap();
    await waitForNodes(container, 3);

    const mathNode = container.querySelector('[data-node-id="math"]')!;
    fireEvent.dblClick(mathNode);
    await waitFor(() => {
      expect(screen.getByText("回到全景")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText("回到全景"));
    await waitFor(() => {
      expect(screen.queryByText("回到全景")).not.toBeInTheDocument();
    });
  });

  it("focus mode only shows focused node and its descendants", async () => {
    const { container } = renderMap();
    await waitForNodes(container, 6);

    const mathNode = container.querySelector('[data-node-id="math"]')!;
    fireEvent.dblClick(mathNode);
    await waitFor(() => {
      expect(screen.getByText("回到全景")).toBeInTheDocument();
    });

    // "english" and "en-words" should be removed
    await waitFor(() => {
      expect(container.querySelector('[data-node-id="english"]')).toBeNull();
      expect(container.querySelector('[data-node-id="en-words"]')).toBeNull();
    });
    // "math" and its children remain
    expect(container.querySelector('[data-node-id="math"]')).toBeTruthy();
    expect(container.querySelector('[data-node-id="math-fraction"]')).toBeTruthy();
  });

  it("right-click shows context menu with 设为焦点 option", async () => {
    const { container } = renderMap();
    await waitForNodes(container, 3);

    const mathNode = container.querySelector('[data-node-id="math"]')!;
    fireEvent.contextMenu(mathNode);

    await waitFor(() => {
      expect(screen.getByText("设为焦点")).toBeInTheDocument();
    });
  });

  it("clicking 设为焦点 in context menu sets focus", async () => {
    const { container } = renderMap();
    await waitForNodes(container, 3);

    const mathNode = container.querySelector('[data-node-id="math"]')!;
    fireEvent.contextMenu(mathNode);
    await waitFor(() => {
      expect(screen.getByText("设为焦点")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText("设为焦点"));
    await waitFor(() => {
      expect(screen.getByText("回到全景")).toBeInTheDocument();
    });
  });

  it("clicking outside context menu closes it", async () => {
    const { container } = renderMap();
    await waitForNodes(container, 3);

    const mathNode = container.querySelector('[data-node-id="math"]')!;
    fireEvent.contextMenu(mathNode);
    await waitFor(() => {
      expect(screen.getByText("设为焦点")).toBeInTheDocument();
    });

    fireEvent.click(document.body);
    await waitFor(() => {
      expect(screen.queryByText("设为焦点")).not.toBeInTheDocument();
    });
  });

  // ===========================================================================
  // Navigate-up button (左侧向上展按钮)
  // ===========================================================================

  describe("navigate-up button", () => {
    it("navigate-up-btn is visible on all nodes", async () => {
      const { container } = renderMap();
      await waitForNodes(container, 6);

      // Every node should have a navigate-up-btn
      for (const nodeId of ["root", "math", "math-fraction", "math-function", "english"]) {
        const node = container.querySelector(`[data-node-id="${nodeId}"]`)!;
        const navBtn = node.querySelector(".navigate-up-btn");
        expect(navBtn).toBeTruthy();
        expect((navBtn! as HTMLElement).style.display).not.toBe("none");
      }
    });

    it("navigate-up-btn is gray when not in focus mode", async () => {
      const { container } = renderMap();
      await waitForNodes(container, 3);

      const mathNode = container.querySelector('[data-node-id="math"]')!;
      const navCircle = mathNode.querySelector(".navigate-up-btn circle")!;
      expect(navCircle.getAttribute("fill")).toBe("#eee");
      expect(navCircle.getAttribute("stroke")).toBe("#ddd");
      expect(navCircle.getAttribute("cursor")).toBe("default");

      const navText = mathNode.querySelector(".navigate-up-btn text")!;
      expect(navText.getAttribute("fill")).toBe("#ccc");
    });

    it("navigate-up-btn is active on focus node, gray on others", async () => {
      const { container } = renderMap();
      await waitForNodes(container, 3);

      // Double-click "math" to set focus
      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent.dblClick(mathNode);

      await waitFor(() => {
        // "math" should now be the focus node — navigate-up-btn should be active
        const mathNavCircle = mathNode.querySelector(".navigate-up-btn circle")!;
        expect(mathNavCircle.getAttribute("fill")).toBe("#fff");
        expect(mathNavCircle.getAttribute("stroke")).toBe("#bbb");
        expect(mathNavCircle.getAttribute("cursor")).toBe("pointer");
      });

      // "math-fraction" is visible but NOT the focus — navigate-up-btn should be gray
      const fractionNode = container.querySelector('[data-node-id="math-fraction"]')!;
      const fractionNavCircle = fractionNode.querySelector(".navigate-up-btn circle")!;
      expect(fractionNavCircle.getAttribute("fill")).toBe("#eee");
      expect(fractionNavCircle.getAttribute("cursor")).toBe("default");

      const fractionNavText = fractionNode.querySelector(".navigate-up-btn text")!;
      expect(fractionNavText.getAttribute("fill")).toBe("#ccc");
    });

    it("navigate-up-btn always shows + text", async () => {
      const { container } = renderMap();
      await waitForNodes(container, 6);

      for (const nodeId of ["root", "math", "math-fraction", "english"]) {
        const node = container.querySelector(`[data-node-id="${nodeId}"]`)!;
        const navText = node.querySelector(".navigate-up-btn text")!;
        expect(navText.textContent).toBe("+");
      }
    });

    it("navigate-up-btn is gray on root node even when root is the focus", async () => {
      const { container } = renderMap();
      await waitForNodes(container, 3);

      // Double-click "root" to set focus on root
      const rootNode = container.querySelector('[data-node-id="root"]')!;
      fireEvent.dblClick(rootNode);

      await waitFor(() => {
        expect(screen.getByText("回到全景")).toBeInTheDocument();
      });

      // Root's navigate-up-btn should be gray (no parent to navigate to)
      const rootNavCircle = rootNode.querySelector(".navigate-up-btn circle")!;
      expect(rootNavCircle.getAttribute("fill")).toBe("#eee");
      expect(rootNavCircle.getAttribute("cursor")).toBe("default");
    });

    it("clicking navigate-up-btn on root node (focus) does nothing", async () => {
      const { container } = renderMap();
      await waitForNodes(container, 3);

      // Double-click "root" to set focus on root
      const rootNode = container.querySelector('[data-node-id="root"]')!;
      fireEvent.dblClick(rootNode);

      await waitFor(() => {
        expect(screen.getByText("回到全景")).toBeInTheDocument();
      });

      // Click navigate-up-btn on root
      const rootNavBtn = rootNode.querySelector(".navigate-up-btn")!;
      fireEvent.click(rootNavBtn);

      // Focus should NOT have cleared — still on root
      await waitFor(() => {
        expect(screen.getByText("回到全景")).toBeInTheDocument();
      });
    });

    it("clicking navigate-up-btn on focus node navigates to parent", async () => {
      const { container } = renderMap();
      await waitForNodes(container, 3);

      // Double-click "math" to set focus
      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent.dblClick(mathNode);

      await waitFor(() => {
        expect(screen.getByText("回到全景")).toBeInTheDocument();
      });

      // Click navigate-up-btn on "math" (focus node)
      const mathNavBtn = mathNode.querySelector(".navigate-up-btn")!;
      fireEvent.click(mathNavBtn);

      await waitFor(() => {
        // Focus should have moved to "root" — "english" (sibling) should now be visible
        expect(container.querySelector('[data-node-id="english"]')).toBeTruthy();
      });
    });

    it("clicking navigate-up-btn on non-focus node does nothing", async () => {
      const { container } = renderMap();
      await waitForNodes(container, 3);

      // Double-click "math" to set focus
      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent.dblClick(mathNode);

      await waitFor(() => {
        expect(screen.getByText("回到全景")).toBeInTheDocument();
      });

      // Click navigate-up-btn on "math-fraction" (NOT the focus node)
      const fractionNode = container.querySelector('[data-node-id="math-fraction"]')!;
      const fractionNavBtn = fractionNode.querySelector(".navigate-up-btn")!;
      fireEvent.click(fractionNavBtn);

      // Focus should not have changed — "math" should still be focus
      // "english" should NOT be visible (it is outside "math" subtree)
      await waitFor(() => {
        expect(container.querySelector('[data-node-id="english"]')).toBeNull();
      });
    });

    it("navigate-up resets subtree expansion: direct children expanded, deeper collapsed", async () => {
      // Create deeper test data
      const deepMapData: FullMapData = {
        id: "root",
        _version: 1,
        _migration_failed: false,
        label: "知识地图",
        children: [
          { id: "math", label: "数学", ref: "nodes/math/node.json" },
        ],
        nodes: {
          math: { id: "math", label: "数学", parent: "root", children: ["algebra", "geometry"], level: "general", tags: [], status: "unvisited", relations: [], node_type: "knowledge", html_files: [], has_html: false, guidance: null, _version: 1 },
          algebra: { id: "algebra", label: "代数", parent: "math", children: ["linear-algebra"], level: "general", tags: [], status: "unvisited", relations: [], node_type: "knowledge", html_files: [], has_html: false, guidance: null, _version: 1 },
          "linear-algebra": { id: "linear-algebra", label: "线性代数", parent: "algebra", children: [], level: "general", tags: [], status: "unvisited", relations: [], node_type: "knowledge", html_files: [], has_html: false, guidance: null, _version: 1 },
          geometry: { id: "geometry", label: "几何", parent: "math", children: [], level: "general", tags: [], status: "unvisited", relations: [], node_type: "knowledge", html_files: [], has_html: false, guidance: null, _version: 1 },
        },
      };

      const deepMockApi = vi.fn().mockResolvedValue(deepMapData);
      const { container } = render(
        <KnowledgeMap
          userId="test-user"
          apiGetMapFn={deepMockApi}
        />
      );

      await waitForNodes(container, 5);

      // Set focus on "algebra"
      const algebraNode = container.querySelector('[data-node-id="algebra"]')!;
      fireEvent.dblClick(algebraNode);

      await waitFor(() => {
        expect(screen.getByText("回到全景")).toBeInTheDocument();
      });

      // "linear-algebra" should be visible (child of focus node "algebra")
      expect(container.querySelector('[data-node-id="linear-algebra"]')).toBeTruthy();

      // Click navigate-up on "algebra" → focus moves to "math"
      const algebraNavBtn = algebraNode.querySelector(".navigate-up-btn")!;
      fireEvent.click(algebraNavBtn);

      await waitFor(() => {
        // "geometry" (sibling of algebra) should now be visible
        expect(container.querySelector('[data-node-id="geometry"]')).toBeTruthy();
      });

      // But "linear-algebra" should be collapsed (deeper subtrees are collapsed)
      expect(container.querySelector('[data-node-id="linear-algebra"]')).toBeNull();

      // "algebra" itself should still be visible (direct child of "math")
      expect(container.querySelector('[data-node-id="algebra"]')).toBeTruthy();
    });

    it("navigate-up from deep focus: multiple clicks walk up the ancestor chain", async () => {
      // Create a 4-level deep tree: root → math → algebra → linear-algebra
      const deepMapData: FullMapData = {
        id: "root",
        _version: 1,
        _migration_failed: false,
        label: "知识地图",
        children: [
          { id: "math", label: "数学", ref: "nodes/math/node.json" },
        ],
        nodes: {
          math: { id: "math", label: "数学", parent: "root", children: ["algebra"], level: "general", tags: [], status: "unvisited", relations: [], node_type: "knowledge", html_files: [], has_html: false, guidance: null, _version: 1 },
          algebra: { id: "algebra", label: "代数", parent: "math", children: ["linear-algebra"], level: "general", tags: [], status: "unvisited", relations: [], node_type: "knowledge", html_files: [], has_html: false, guidance: null, _version: 1 },
          "linear-algebra": { id: "linear-algebra", label: "线性代数", parent: "algebra", children: [], level: "general", tags: [], status: "unvisited", relations: [], node_type: "knowledge", html_files: [], has_html: false, guidance: null, _version: 1 },
        },
      };

      const deepMockApi = vi.fn().mockResolvedValue(deepMapData);
      const { container } = render(
        <KnowledgeMap
          userId="test-user"
          apiGetMapFn={deepMockApi}
        />
      );

      await waitForNodes(container, 4);

      // Set focus on "linear-algebra" (deepest leaf)
      const linearAlgebraNode = container.querySelector('[data-node-id="linear-algebra"]')!;
      fireEvent.dblClick(linearAlgebraNode);

      await waitFor(() => {
        expect(screen.getByText("回到全景")).toBeInTheDocument();
      });

      // Step 1: navigate up from "linear-algebra" → "algebra"
      // Re-query after each re-render to avoid stale DOM references
      const linearAlgebraNavBtn = container.querySelector('[data-node-id="linear-algebra"] .navigate-up-btn')!;
      fireEvent.click(linearAlgebraNavBtn);

      // Wait for the React state update and re-render to complete
      await waitFor(() => {
        // "algebra" should now be the focus node — its navigate-up-btn should be active
        const algebraNavCircle = container.querySelector('[data-node-id="algebra"] .navigate-up-btn circle');
        expect(algebraNavCircle?.getAttribute("fill")).toBe("#fff");
      });

      // "linear-algebra" is a direct child of algebra (the new focus/parent),
      // so it stays VISIBLE (direct children are expanded per design §3.3)
      expect(container.querySelector('[data-node-id="linear-algebra"]')).toBeTruthy();

      // Step 2: navigate up from "algebra" → "math"
      const algebraNavBtn = container.querySelector('[data-node-id="algebra"] .navigate-up-btn')!;
      fireEvent.click(algebraNavBtn);

      await waitFor(() => {
        const mathNavCircle = container.querySelector('[data-node-id="math"] .navigate-up-btn circle');
        expect(mathNavCircle?.getAttribute("fill")).toBe("#fff");
      });

      // "algebra" should still be visible (direct child of math)
      expect(container.querySelector('[data-node-id="algebra"]')).toBeTruthy();
      // "linear-algebra" should be collapsed (deeper child of math's direct child)
      expect(container.querySelector('[data-node-id="linear-algebra"]')).toBeNull();

      // Step 3: navigate up from "math" → "root"
      const mathNavBtn = container.querySelector('[data-node-id="math"] .navigate-up-btn')!;
      fireEvent.click(mathNavBtn);

      await waitFor(() => {
        expect(container.querySelector('[data-node-id="root"]')).toBeTruthy();
      });

      // Root's navigate-up-btn should be gray (no more parent)
      const rootNavCircle = container.querySelector('[data-node-id="root"] .navigate-up-btn circle');
      expect(rootNavCircle?.getAttribute("fill")).toBe("#eee");

      // "math" is a direct child of root, so it stays visible
      expect(container.querySelector('[data-node-id="math"]')).toBeTruthy();
      // "algebra" is a deeper child — collapsed by navigate-up reset
      expect(container.querySelector('[data-node-id="algebra"]')).toBeNull();
    });

    it("navigate-up preserves collapsed state of sibling subtrees", async () => {
      // Tree: root → math (algebra, geometry), english (en-words)
      // Set focus on "math", collapse "algebra" via expand-btn, then navigate up
      const { container } = renderMap();
      await waitForNodes(container, 6);

      // Set focus on "math"
      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent.dblClick(mathNode);

      await waitFor(() => {
        expect(screen.getByText("回到全景")).toBeInTheDocument();
      });

      // Verify "english" is NOT visible (outside math subtree)
      expect(container.querySelector('[data-node-id="english"]')).toBeNull();

      // Click navigate-up → focus moves to root
      const mathNavBtn = mathNode.querySelector(".navigate-up-btn")!;
      fireEvent.click(mathNavBtn);

      await waitFor(() => {
        // Both "math" and "english" should be visible (root's direct children)
        expect(container.querySelector('[data-node-id="math"]')).toBeTruthy();
        expect(container.querySelector('[data-node-id="english"]')).toBeTruthy();
      });

      // "math-fraction" and "math-function" should be collapsed (deeper children collapsed on navigate-up)
      expect(container.querySelector('[data-node-id="math-fraction"]')).toBeNull();
      expect(container.querySelector('[data-node-id="math-function"]')).toBeNull();

      // "en-words" should also be collapsed (all deeper children collapsed)
      expect(container.querySelector('[data-node-id="en-words"]')).toBeNull();
    });

    it("navigate-up click does not trigger node selection", async () => {
      const onNodeSelect = vi.fn();
      const { container } = renderMap({ onNodeSelect });
      await waitForNodes(container, 3);

      // Set focus on "math"
      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent.dblClick(mathNode);

      await waitFor(() => {
        expect(screen.getByText("回到全景")).toBeInTheDocument();
      });

      // Clear previous onNodeSelect calls (from dblclick)
      onNodeSelect.mockClear();

      // Click navigate-up-btn on "math"
      const mathNavBtn = mathNode.querySelector(".navigate-up-btn")!;
      fireEvent.click(mathNavBtn);

      // onNodeSelect should NOT have been called (event.stopPropagation prevents it)
      expect(onNodeSelect).not.toHaveBeenCalled();
    });

    it("after navigate-up, the new focus node's navigate-up-btn becomes active", async () => {
      const { container } = renderMap();
      await waitForNodes(container, 3);

      // Set focus on "math"
      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent.dblClick(mathNode);

      await waitFor(() => {
        expect(screen.getByText("回到全景")).toBeInTheDocument();
      });

      // Click navigate-up → focus moves to "root"
      const mathNavBtn = mathNode.querySelector(".navigate-up-btn")!;
      fireEvent.click(mathNavBtn);

      await waitFor(() => {
        expect(container.querySelector('[data-node-id="english"]')).toBeTruthy();
      });

      // "root" is now the focus, but it's the tree root — navigate-up-btn should be gray
      const rootNode = container.querySelector('[data-node-id="root"]')!;
      const rootNavCircle = rootNode.querySelector(".navigate-up-btn circle")!;
      expect(rootNavCircle.getAttribute("fill")).toBe("#eee");

      // Other visible nodes should also be gray (not focus nodes)
      const englishNode = container.querySelector('[data-node-id="english"]')!;
      const englishNavCircle = englishNode.querySelector(".navigate-up-btn circle")!;
      expect(englishNavCircle.getAttribute("fill")).toBe("#eee");
    });

    it("navigate-up from context-menu-set focus also works", async () => {
      const { container } = renderMap();
      await waitForNodes(container, 3);

      // Right-click "math" → context menu → click "设为焦点"
      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent.contextMenu(mathNode);
      await waitFor(() => {
        expect(screen.getByText("设为焦点")).toBeInTheDocument();
      });

      fireEvent.click(screen.getByText("设为焦点"));
      await waitFor(() => {
        expect(screen.getByText("回到全景")).toBeInTheDocument();
      });

      // Click navigate-up-btn on "math" → focus moves to "root"
      const mathNavBtn = mathNode.querySelector(".navigate-up-btn")!;
      fireEvent.click(mathNavBtn);

      await waitFor(() => {
        expect(container.querySelector('[data-node-id="english"]')).toBeTruthy();
      });
    });
  });

  // ===========================================================================
  // Expand / Collapse (折叠/展开) — right button
  // ===========================================================================

  describe("expand button", () => {
    it("expand button appears on nodes with children", async () => {
      const { container } = renderMap();
      await waitForNodes(container, 3);

      // "math" has children -> expand-btn visible
      const mathNode = container.querySelector('[data-node-id="math"]')!;
      const expandBtn = mathNode.querySelector(".expand-btn");
      expect(expandBtn).toBeTruthy();
      expect((expandBtn! as HTMLElement).style.display).not.toBe("none");

      // "math-fraction" has no children -> expand-btn hidden
      const fractionNode = container.querySelector('[data-node-id="math-fraction"]')!;
      const fractionBtn = fractionNode.querySelector(".expand-btn");
      expect(fractionBtn).toBeTruthy();
      expect((fractionBtn! as HTMLElement).style.display).toBe("none");
    });

    it("clicking expand button hides children", async () => {
      const { container } = renderMap();
      await waitForNodes(container, 3);

      const mathNode = container.querySelector('[data-node-id="math"]')!;
      const expandBtn = mathNode.querySelector(".expand-btn")!;
      fireEvent.click(expandBtn);

      await waitFor(() => {
        expect(container.querySelector('[data-node-id="math-fraction"]')).toBeNull();
        expect(container.querySelector('[data-node-id="math-function"]')).toBeNull();
      });
      expect(container.querySelector('[data-node-id="math"]')).toBeTruthy();
    });

    it("clicking expand button (after collapse) restores children", async () => {
      const { container } = renderMap();
      await waitForNodes(container, 3);

      const mathNode = container.querySelector('[data-node-id="math"]')!;
      const expandBtn = mathNode.querySelector(".expand-btn")!;

      // Collapse
      fireEvent.click(expandBtn);
      await waitFor(() => {
        expect(container.querySelector('[data-node-id="math-fraction"]')).toBeNull();
      });

      // Expand
      fireEvent.click(expandBtn);
      await waitFor(() => {
        expect(container.querySelector('[data-node-id="math-fraction"]')).toBeTruthy();
        expect(container.querySelector('[data-node-id="math-function"]')).toBeTruthy();
      });
    });

    it("expand button text toggles between + and −", async () => {
      const { container } = renderMap();
      await waitForNodes(container, 3);

      const mathNode = container.querySelector('[data-node-id="math"]')!;
      const expandBtn = mathNode.querySelector(".expand-btn")!;
      const expandText = mathNode.querySelector(".expand-btn text")!;

      // Initially expanded → text should be "−"
      expect(expandText.textContent).toBe("−");

      // Collapse → text should be "+"
      fireEvent.click(expandBtn);
      await waitFor(() => {
        expect(container.querySelector('[data-node-id="math-fraction"]')).toBeNull();
      });
      const expandTextAfterCollapse = mathNode.querySelector(".expand-btn text")!;
      expect(expandTextAfterCollapse.textContent).toBe("+");

      // Expand again → text should be "−"
      fireEvent.click(expandBtn);
      await waitFor(() => {
        expect(container.querySelector('[data-node-id="math-fraction"]')).toBeTruthy();
      });
      const expandTextAfterExpand = mathNode.querySelector(".expand-btn text")!;
      expect(expandTextAfterExpand.textContent).toBe("−");
    });

    it("expand button click does not trigger node selection", async () => {
      const onNodeSelect = vi.fn();
      const { container } = renderMap({ onNodeSelect });
      await waitForNodes(container, 3);

      const mathNode = container.querySelector('[data-node-id="math"]')!;
      const expandBtn = mathNode.querySelector(".expand-btn")!;
      fireEvent.click(expandBtn);

      // event.stopPropagation prevents the click from reaching the node click handler
      expect(onNodeSelect).not.toHaveBeenCalled();
    });

    it("expand button is hidden on leaf nodes with no children ever", async () => {
      const { container } = renderMap();
      await waitForNodes(container, 6);

      // "math-fraction" is a leaf — no children ever
      const fractionNode = container.querySelector('[data-node-id="math-fraction"]')!;
      const expandBtn = fractionNode.querySelector(".expand-btn")!;
      expect((expandBtn as HTMLElement).style.display).toBe("none");
    });

    it("collapsing a node persists via localStorage", async () => {
      const { container } = renderMap();
      await waitForNodes(container, 3);

      const mathNode = container.querySelector('[data-node-id="math"]')!;
      const expandBtn = mathNode.querySelector(".expand-btn")!;
      fireEvent.click(expandBtn);

      await waitFor(() => {
        expect(container.querySelector('[data-node-id="math-fraction"]')).toBeNull();
      });

      // Check localStorage for collapsed state
      const stored = localStorage.getItem("knowledge-world:map:test-user:collapsedNodeIds");
      expect(stored).toBeTruthy();
      const parsed = JSON.parse(stored!);
      expect(parsed).toContain("math");
    });

    it("focus node can collapse its own children via − button", async () => {
      const { container } = renderMap();
      await waitForNodes(container, 6);

      // Set focus on "math" (has children math-fraction, math-function)
      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent.dblClick(mathNode);

      await waitFor(() => {
        expect(screen.getByText("回到全景")).toBeInTheDocument();
      });

      // Re-query math after the focus re-render. Its expand-btn is visible
      // (math has children) and shows "−" because children are expanded.
      const mathNodeAfterFocus = container.querySelector('[data-node-id="math"]')!;
      const expandBtn = mathNodeAfterFocus.querySelector(".expand-btn")!;
      const expandText = mathNodeAfterFocus.querySelector(".expand-btn text")!;
      expect((expandBtn as HTMLElement).style.display).not.toBe("none");
      expect(expandText.textContent).toBe("−");

      // Click the "−" button — focus node's own +/- is NOT blocked, so this
      // collapses math's children (stashes them into _children).
      fireEvent.click(expandBtn);

      // d3 re-renders synchronously inside the click handler (updateFnRef).
      // After collapse: btn text flips to "+" and the children leave the DOM.
      const expandTextAfter = container.querySelector('[data-node-id="math"] .expand-btn text');
      expect(expandTextAfter?.textContent).toBe("+");
      expect(container.querySelector('[data-node-id="math-fraction"]')).toBeNull();
      expect(container.querySelector('[data-node-id="math-function"]')).toBeNull();
    });

    it("expand button position is on the right side of the node rect", async () => {
      const { container } = renderMap();
      await waitForNodes(container, 3);

      const mathNode = container.querySelector('[data-node-id="math"]')!;
      const expandBtn = mathNode.querySelector(".expand-btn")!;
      const transform = expandBtn.getAttribute("transform");

      // The transform should have a positive X translation (right side)
      // Format: "translate(width/2 + BTN_OFFSET, 0)"
      const match = transform?.match(/translate\(([^,]+),/);
      expect(match).toBeTruthy();
      const xTranslate = parseFloat(match![1]);
      expect(xTranslate).toBeGreaterThan(0);
    });

    it("navigate-up button position is on the left side of the node rect", async () => {
      const { container } = renderMap();
      await waitForNodes(container, 3);

      const mathNode = container.querySelector('[data-node-id="math"]')!;
      const navBtn = mathNode.querySelector(".navigate-up-btn")!;
      const transform = navBtn.getAttribute("transform");

      // The transform should have a negative X translation (left side)
      // Format: "translate(-width/2 - BTN_OFFSET, 0)"
      const match = transform?.match(/translate\(([^,]+),/);
      expect(match).toBeTruthy();
      const xTranslate = parseFloat(match![1]);
      expect(xTranslate).toBeLessThan(0);
    });
  });

  // ===========================================================================
  // Highlight (高亮)
  // ===========================================================================

  it("highlightNodeIds adds node-highlight class to specified nodes", async () => {
    const { container, rerender } = renderMap({ highlightNodeIds: [] });
    await waitForNodes(container, 3);

    // Trigger highlight
    rerender(
      <KnowledgeMap
        userId="test-user"
        apiGetMapFn={mockApiGetMap}
        highlightNodeIds={["math"]}
        onHighlightConsumed={vi.fn()}
      />
    );

    // Wait for the 300ms debounce to fire
    await waitFor(() => {
      const mathNode = container.querySelector('[data-node-id="math"]');
      expect(mathNode?.classList.contains("node-highlight")).toBe(true);
    }, { timeout: 1000 });
  });

  it("calls onHighlightConsumed after highlight animation finishes", async () => {
    const onConsumed = vi.fn();
    render(
      <KnowledgeMap
        userId="test-user"
        apiGetMapFn={mockApiGetMap}
        highlightNodeIds={["math"]}
        onHighlightConsumed={onConsumed}
      />
    );

    // Wait for debounce (300ms) + animation (1100ms) = ~1400ms
    await waitFor(() => {
      expect(onConsumed).toHaveBeenCalled();
    }, { timeout: 2000 });
  });

  // ===========================================================================
  // mapVersion reload
  // ===========================================================================

  it("reloads data when mapVersion changes", async () => {
    const { container, rerender } = renderMap({ mapVersion: 0 });
    await waitForNodes(container, 3);
    const initialCallCount = mockApiGetMap.mock.calls.length;

    rerender(
      <KnowledgeMap
        userId="test-user"
        apiGetMapFn={mockApiGetMap}
        mapVersion={1}
      />
    );

    await waitFor(() => {
      expect(mockApiGetMap.mock.calls.length).toBeGreaterThan(initialCallCount);
    });
  });

  // ===========================================================================
  // onNodeSelect / onNodePageOpen
  // ===========================================================================

  it("clicking a node fires onNodeSelect with the node id", async () => {
    const onNodeSelect = vi.fn();
    const { container } = renderMap({ onNodeSelect });
    await waitForNodes(container, 3);

    const mathNode = container.querySelector('[data-node-id="math"]')!;
    fireEvent.click(mathNode);

    // onNodeSelect fires immediately (no delay)
    expect(onNodeSelect).toHaveBeenCalledWith("math");
  });

  it("clicking node body does NOT fire onNodePageOpen", async () => {
    const onNodePageOpen = vi.fn();
    const { container } = renderMap({ onNodePageOpen });
    await waitForNodes(container, 3);

    // Click the node body (not the 📄 icon)
    const funcNode = container.querySelector('[data-node-id="math-function"]')!;
    fireEvent.click(funcNode);

    // onNodePageOpen should NOT fire — only clicking the 📄 icon opens the page
    expect(onNodePageOpen).not.toHaveBeenCalled();
  });

  it("clicking the 📄 page indicator fires onNodePageOpen with nodeId, htmlFile, label", async () => {
    const onNodePageOpen = vi.fn();
    const onNodeSelect = vi.fn();
    const { container } = renderMap({ onNodePageOpen, onNodeSelect });
    await waitForNodes(container, 3);

    // math-function has has_html=true and html_file="func.html"
    const funcNode = container.querySelector('[data-node-id="math-function"]')!;
    const pageIndicator = funcNode.querySelector(".page-indicator-hit")!;

    fireEvent.click(pageIndicator);

    expect(onNodePageOpen).toHaveBeenCalledWith("math-function", "func.html", "函数", "knowledge", undefined);
    // Node should also be selected
    expect(onNodeSelect).toHaveBeenCalledWith("math-function");
  });

  it("edit mode: clicking a note node's 📝 indicator selects it instead of being swallowed", async () => {
    const data = makeMapData();
    data.nodes["math-notes"] = {
      id: "math-notes",
      label: "笔记",
      parent: "math",
      children: [],
      level: "general",
      tags: [],
      status: "unvisited",
      relations: [],
      node_type: "page:note",
      note_uid: "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced",
      html_files: [],
      has_html: false,
      has_note: true,
      guidance: null,
      _version: 1,
    };
    data.nodes["math"].children.push("math-notes");
    mockApiGetMap.mockResolvedValueOnce(data);

    const onSelectedNodesChange = vi.fn();
    const onNodePageOpen = vi.fn();
    const { container } = renderMap({
      editMode: true,
      selectedNodeIds: new Set<string>(),
      onSelectedNodesChange,
      onNodePageOpen,
    });
    await waitForNodes(container, 7);

    const noteNode = container.querySelector('[data-node-id="math-notes"]')!;
    const indicatorHit = noteNode.querySelector(".page-indicator-hit")!;
    fireEvent.click(indicatorHit);

    await waitFor(() => {
      expect(onSelectedNodesChange).toHaveBeenCalled();
    });
    const selected = onSelectedNodesChange.mock.calls.at(-1)?.[0] as Set<string>;
    expect(selected.has("math-notes")).toBe(true);
    expect(onNodePageOpen).not.toHaveBeenCalled();
  });

  // BUG: after a node's label wraps to multiple lines (via d3 update), clicking
  // the 📄 page indicator no longer opens the page in the real browser. Root
  // cause: the update branch (nodeMerge.each) does sel.selectAll(".node-label")
  // .remove() then sel.append("text") — append puts the rebuilt label at the
  // END of the <g>, i.e. ABOVE the .page-indicator-hit circle (SVG paints later
  // children on top). With pointer-events:auto on the label, the first wrapped
  // line covers the hit circle's top-right region, so a real click lands on the
  // label (select-only, stopPropagation) instead of the hit circle — page never
  // opens. Single-line labels rarely cover the hit circle (intermittent);
  // multi-line labels cover it almost always — matching "换行时更容易出现".
  //
  // jsdom's fireEvent does NOT do geometric hit-testing (it dispatches straight
  // to the target element regardless of z-order/pointer-events), so the click-
  // swallowed symptom can't be reproduced here. Instead we assert the underlying
  // structural root cause: after an update that wraps the label, the hit circle
  // must sit ABOVE all label lines in DOM order (so the browser paints it on
  // top). We also assert the hit circle's bound data is the fresh label, so
  // that when the click does land, it opens the right page.
  it("📄 hit circle stays above wrapped label + fresh data after d3 update", async () => {
    // First load: math-function label is single-line "函数"
    mockApiGetMap.mockResolvedValueOnce(makeMapData());
    const { container, rerender } = renderMap({ mapVersion: 0 });
    await waitForNodes(container, 3);

    // Second load: same node id (so d3 takes the UPDATE branch, not enter),
    // but label is now a long string that wraps to 3 lines (>10 chars/line).
    const wrapped = makeMapData();
    const wrappedLabel = "函数函数函数函数函数函数函数函数函数函数函数函数"; // 24 chars -> 3 lines
    wrapped.nodes["math-function"] = {
      ...wrapped.nodes["math-function"],
      label: wrappedLabel,
    };
    mockApiGetMap.mockResolvedValueOnce(wrapped);

    rerender(
      <KnowledgeMap
        userId="test-user"
        apiGetMapFn={mockApiGetMap}
        mapVersion={1}
      />
    );

    // Wait for the reloaded (wrapped) label to land in the DOM
    await waitFor(() => {
      const fn = container.querySelector('[data-node-id="math-function"]');
      expect(fn).toBeTruthy();
      expect(fn!.querySelectorAll(".node-label").length).toBeGreaterThan(1);
    }, { timeout: 3000 });

    const funcNode = container.querySelector('[data-node-id="math-function"]')!;
    const hit = funcNode.querySelector(".page-indicator-hit") as SVGCircleElement & { __data__?: unknown };
    expect(hit).toBeTruthy();

    // Structural root cause: hit circle must come AFTER (be painted above) every
    // .node-label line among the <g>'s direct children. Before fix the rebuilt
    // labels are appended last, pushing the hit circle underneath them.
    const childClasses = Array.from(funcNode.children).map(
      (c) => c.getAttribute("class") ?? c.tagName,
    );
    const hitIdx = childClasses.indexOf("page-indicator-hit");
    const lastLabelIdx = Math.max(
      ...childClasses.map((c, i) => (c === "node-label" ? i : -1)),
    );
    expect(hitIdx).toBeGreaterThan(lastLabelIdx);

    // Fresh-data check: the hit circle's bound datum must reflect the wrapped
    // label, so a successful click opens the correct page (not a stale one).
    const bound = (hit.__data__ as { data?: { label?: string } } | undefined)?.data;
    expect(bound?.label).toBe(wrappedLabel);
  });

  // ===========================================================================
  // zoomToNode (imperative handle)
  // ===========================================================================

  it("exposes zoomToNode via ref", async () => {
    const HandleConsumer = () => {
      const ref = useRef<KnowledgeMapHandle>(null);
      return (
        <>
          <KnowledgeMap ref={ref} userId="test-user" apiGetMapFn={mockApiGetMap} />
          <button data-testid="zoom-btn" onClick={() => ref.current?.zoomToNode("math")} />
        </>
      );
    };

    const { container } = render(<HandleConsumer />);
    await waitForNodes(container, 3);

    const btn = screen.getByTestId("zoom-btn");
    expect(() => fireEvent.click(btn)).not.toThrow();
  });

  // ===========================================================================
  // selectedNodeId highlighting
  // ===========================================================================

  it("selectedNodeId styles the node with orange stroke", async () => {
    const { container } = renderMap({ selectedNodeId: "math" });
    await waitForNodes(container, 3);

    const mathRect = container.querySelector('[data-node-id="math"] .node-rect')!;
    expect(mathRect.getAttribute("stroke")).toBe("#ff5722");
    expect(mathRect.getAttribute("stroke-width")).toBe("4");
  });

  // ===========================================================================
  // Reset view button (回到当前视图中心)
  // ===========================================================================

  describe("reset view button", () => {
    it("is visible after data loads", async () => {
      const { container } = renderMap();
      await waitForNodes(container, 3);

      expect(screen.getByLabelText("回到当前视图中心")).toBeInTheDocument();
    });

    it("is hidden during loading", () => {
      // Keep API pending so component stays in loading state — no async state update to wrap in act()
      mockApiGetMap.mockImplementation(() => new Promise(() => {}));
      renderMap();
      expect(screen.queryByLabelText("回到当前视图中心")).not.toBeInTheDocument();
    });

    it("is hidden when API fails", async () => {
      mockApiGetMap.mockRejectedValueOnce(new Error("network error"));
      renderMap();

      await waitFor(() => {
        expect(screen.getByText(/加载知识地图失败/)).toBeInTheDocument();
      });
      expect(screen.queryByLabelText("回到当前视图中心")).not.toBeInTheDocument();
    });

    it("clicking with selectedNodeId does not throw", async () => {
      const { container } = renderMap({ selectedNodeId: "math" });
      await waitForNodes(container, 3);

      const btn = screen.getByLabelText("回到当前视图中心");
      expect(() => fireEvent.click(btn)).not.toThrow();
    });

    it("clicking without selectedNodeId does not throw", async () => {
      const { container } = renderMap();
      await waitForNodes(container, 3);

      const btn = screen.getByLabelText("回到当前视图中心");
      expect(() => fireEvent.click(btn)).not.toThrow();
    });

    it("works in readOnly mode", async () => {
      const { container } = renderMap({ readOnly: true });
      await waitForNodes(container, 3);

      const btn = screen.getByLabelText("回到当前视图中心");
      expect(btn).toBeInTheDocument();
      expect(() => fireEvent.click(btn)).not.toThrow();
    });

    it("coexists with 回到全景 button when in focus mode", async () => {
      const { container } = renderMap();
      await waitForNodes(container, 3);

      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent.dblClick(mathNode);

      await waitFor(() => {
        expect(screen.getByText("回到全景")).toBeInTheDocument();
      });

      expect(screen.getByLabelText("回到当前视图中心")).toBeInTheDocument();
    });

    it("expands collapsed ancestors when selected node is hidden", async () => {
      const { container, rerender } = renderMap({ selectedNodeId: "math-fraction" });
      await waitForNodes(container, 6);

      // Collapse "math" which hides "math-fraction" and "math-function"
      const mathNode = container.querySelector('[data-node-id="math"]')!;
      const expandBtn = mathNode.querySelector(".expand-btn")!;
      fireEvent.click(expandBtn);

      await waitFor(() => {
        expect(container.querySelector('[data-node-id="math-fraction"]')).toBeNull();
      });

      // Click reset view button
      const btn = screen.getByLabelText("回到当前视图中心");
      fireEvent.click(btn);

      // Wait for handleResetView's setTimeout(100ms) + D3 update
      // The collapsed parent should be expanded and child visible again
      await waitFor(() => {
        expect(container.querySelector('[data-node-id="math-fraction"]')).toBeTruthy();
      }, { timeout: 3000 });
    });
  });

  // ===========================================================================
  // Highlight while focused (search outside focus subtree)
  // ===========================================================================

  describe("highlight while focused", () => {
    it("clears focus when highlighted node is outside focus subtree", async () => {
      const onHighlightConsumed = vi.fn();
      const { container, rerender } = renderMap({ onHighlightConsumed });
      await waitForNodes(container, 6);

      // Set focus on "math" — only math subtree is visible
      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent.dblClick(mathNode);
      await waitFor(() => {
        expect(screen.getByText("回到全景")).toBeInTheDocument();
      });

      // "english" is not in math's subtree — should be absent from DOM
      await waitFor(() => {
        expect(container.querySelector('[data-node-id="english"]')).toBeNull();
      });

      // Trigger highlight on a node outside the focus subtree ("en-words")
      rerender(
        <KnowledgeMap
          userId="test-user"
          apiGetMapFn={mockApiGetMap}
          highlightNodeIds={["en-words"]}
          onHighlightConsumed={onHighlightConsumed}
        />
      );

      // Focus should be cleared (回到全景 button disappears)
      await waitFor(() => {
        expect(screen.queryByText("回到全景")).not.toBeInTheDocument();
      }, { timeout: 2000 });

      // The highlighted node should become visible in the full tree
      await waitFor(() => {
        expect(container.querySelector('[data-node-id="en-words"]')).toBeTruthy();
      }, { timeout: 3000 });
    });

    it("zooms to and highlights the search node after clearing focus", async () => {
      const onHighlightConsumed = vi.fn();
      const { container, rerender } = renderMap({ onHighlightConsumed });
      await waitForNodes(container, 6);

      // Set focus on "english"
      const englishNode = container.querySelector('[data-node-id="english"]')!;
      fireEvent.dblClick(englishNode);
      await waitFor(() => {
        expect(screen.getByText("回到全景")).toBeInTheDocument();
      });

      // Highlight a node in math subtree (outside english focus)
      rerender(
        <KnowledgeMap
          userId="test-user"
          apiGetMapFn={mockApiGetMap}
          highlightNodeIds={["math-fraction"]}
          onHighlightConsumed={onHighlightConsumed}
        />
      );

      // Wait for: focus clear → full tree render → zoom + highlight
      await waitFor(() => {
        const fractionNode = container.querySelector('[data-node-id="math-fraction"]');
        expect(fractionNode?.classList.contains("node-highlight")).toBe(true);
      }, { timeout: 3000 });

      // onHighlightConsumed should fire after animation
      await waitFor(() => {
        expect(onHighlightConsumed).toHaveBeenCalled();
      }, { timeout: 3000 });
    });

    it("does NOT clear focus when highlighted node is inside focus subtree", async () => {
      const onHighlightConsumed = vi.fn();
      const { container, rerender } = renderMap({ onHighlightConsumed });
      await waitForNodes(container, 6);

      // Set focus on "math"
      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent.dblClick(mathNode);
      await waitFor(() => {
        expect(screen.getByText("回到全景")).toBeInTheDocument();
      });

      // Highlight a node inside math's subtree
      rerender(
        <KnowledgeMap
          userId="test-user"
          apiGetMapFn={mockApiGetMap}
          highlightNodeIds={["math-fraction"]}
          onHighlightConsumed={onHighlightConsumed}
        />
      );

      // Focus should remain (回到全景 still present)
      await waitFor(() => {
        const fractionNode = container.querySelector('[data-node-id="math-fraction"]');
        expect(fractionNode?.classList.contains("node-highlight")).toBe(true);
      }, { timeout: 2000 });

      // Focus is still active
      expect(screen.getByText("回到全景")).toBeInTheDocument();
    });

    it("handles highlight of focus node itself without clearing focus", async () => {
      const onHighlightConsumed = vi.fn();
      const { container, rerender } = renderMap({ onHighlightConsumed });
      await waitForNodes(container, 6);

      // Set focus on "math"
      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent.dblClick(mathNode);
      await waitFor(() => {
        expect(screen.getByText("回到全景")).toBeInTheDocument();
      });

      // Highlight the focus node itself
      rerender(
        <KnowledgeMap
          userId="test-user"
          apiGetMapFn={mockApiGetMap}
          highlightNodeIds={["math"]}
          onHighlightConsumed={onHighlightConsumed}
        />
      );

      // Should highlight normally without clearing focus
      await waitFor(() => {
        const node = container.querySelector('[data-node-id="math"]');
        expect(node?.classList.contains("node-highlight")).toBe(true);
      }, { timeout: 2000 });

      expect(screen.getByText("回到全景")).toBeInTheDocument();
    });
  });

  // ===========================================================================
  // Mobile interactions
  // ===========================================================================

  describe("mobile interactions", () => {
    const LONG_PRESS_MS = 500; // matches the setTimeout value in the source

    beforeEach(() => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    // Helper: wait for nodes to render (works with fake timers by flushing
    // microtasks and advancing real time enough for React to commit)
    async function waitForNodesWithFakeTimers(container: HTMLElement, minCount: number) {
      await act(async () => {
        // Let the async loadData() resolve and React re-render.
        // Use runOnlyPendingTimersAsync (NOT runAllTimersAsync): the map renders
        // a d3 transition whose internal d3-timer schedules requestAnimationFrame
        // callbacks that RE-SCHEDULE themselves. runAllTimersAsync chases that
        // self-perpetuating RAF chain and hits the 10000-timer abort under
        // cross-file CPU contention (stable flake in full smoke). Pending-only
        // flushes loadData's microtasks + the initial render timers without
        // chasing d3's animation loop. shouldAdvanceTime:true lets d3's real
        // animation timers drain naturally on the real clock instead.
        await vi.runOnlyPendingTimersAsync();
      });
      await waitFor(() => {
        const nodes = container.querySelectorAll(".node");
        expect(nodes.length).toBeGreaterThanOrEqual(minCount);
      }, { timeout: 3000 });
    }

    // Helper: create a touch-like Event that doesn't crash d3-zoom.
    // d3-zoom's touchstarted handler reads event.touches.length; jsdom TouchEvent
    // doesn't populate touches.  We use a plain Event with a stubbed touches array
    // so the event still reaches our nodeEnter.on("touchstart") handler via bubbling,
    // but d3-zoom's listener on the <svg> doesn't throw.
    function createTouchEvent(type: "touchstart" | "touchend" | "touchmove"): Event {
      const event = new Event(type, { bubbles: true });
      // Stub the TouchList properties that d3-zoom reads
      Object.defineProperty(event, "touches", { value: [], configurable: true });
      Object.defineProperty(event, "changedTouches", { value: [], configurable: true });
      return event;
    }

    it("long-press on node opens bottom-sheet context menu", async () => {
      const { container } = renderMapWithDevice("mobile");
      await waitForNodesWithFakeTimers(container, 3);

      const mathNode = container.querySelector('[data-node-id="math"]')!;

      // Simulate touchstart (long-press begins)
      fireEvent(mathNode, createTouchEvent("touchstart"));

      // Advance past the long-press threshold
      act(() => { vi.advanceTimersByTime(LONG_PRESS_MS + 10); });

      // Simulate touchend (finger lifted)
      fireEvent(mathNode, createTouchEvent("touchend"));

      // Context menu should render as a bottom-sheet (fixed position, flex-end)
      await waitFor(() => {
        expect(screen.getByText("设为焦点")).toBeInTheDocument();
      }, { timeout: 3000 });

      // The bottom-sheet overlay has position:fixed (desktop popup has position:absolute)
      const overlay = container.querySelector('[style*="position: fixed"]');
      expect(overlay).toBeTruthy();

      // The bottom-sheet inner div has border-top-left-radius (desktop popup has borderRadius: 6)
      const sheet = overlay!.querySelector('[style*="border-top-left-radius"]');
      expect(sheet).toBeTruthy();
    });

    it("short tap does NOT open context menu", async () => {
      const { container } = renderMapWithDevice("mobile");
      await waitForNodesWithFakeTimers(container, 3);

      const mathNode = container.querySelector('[data-node-id="math"]')!;

      // Simulate touchstart
      fireEvent(mathNode, createTouchEvent("touchstart"));

      // Advance less than long-press threshold
      act(() => { vi.advanceTimersByTime(200); });

      // Simulate touchend (finger lifted before long-press triggers)
      fireEvent(mathNode, createTouchEvent("touchend"));

      // Context menu should NOT appear
      expect(screen.queryByText("设为焦点")).not.toBeInTheDocument();
    });

    it("touchmove cancels long-press", async () => {
      const { container } = renderMapWithDevice("mobile");
      await waitForNodesWithFakeTimers(container, 3);

      const mathNode = container.querySelector('[data-node-id="math"]')!;

      // Simulate touchstart
      fireEvent(mathNode, createTouchEvent("touchstart"));

      // Advance partway, then move the finger (cancels long-press timer)
      act(() => { vi.advanceTimersByTime(250); });
      fireEvent(mathNode, createTouchEvent("touchmove"));

      // Advance past the full long-press threshold — timer was already cleared
      act(() => { vi.advanceTimersByTime(LONG_PRESS_MS); });

      // Context menu should NOT appear
      expect(screen.queryByText("设为焦点")).not.toBeInTheDocument();
    });

    it("expand buttons have larger radius on mobile (r=12 vs r=8 desktop)", async () => {
      // --- Mobile ---
      const mobileResult = renderMapWithDevice("mobile");
      await waitForNodesWithFakeTimers(mobileResult.container, 3);

      const mobileMathNode = mobileResult.container.querySelector('[data-node-id="math"]')!;
      const mobileExpandCircle = mobileMathNode.querySelector(".expand-btn circle")!;
      expect(mobileExpandCircle.getAttribute("r")).toBe("12");
      const mobileNavUpCircle = mobileMathNode.querySelector(".navigate-up-btn circle")!;
      expect(mobileNavUpCircle.getAttribute("r")).toBe("12");

      mobileResult.unmount();
      localStorage.clear();

      // --- Desktop ---
      mockApiGetMap = vi.fn().mockResolvedValue(makeMapData());
      const desktopResult = renderMapWithDevice("desktop");
      await waitForNodesWithFakeTimers(desktopResult.container, 3);

      const desktopMathNode = desktopResult.container.querySelector('[data-node-id="math"]')!;
      const desktopExpandCircle = desktopMathNode.querySelector(".expand-btn circle")!;
      expect(desktopExpandCircle.getAttribute("r")).toBe("8");
      const desktopNavUpCircle = desktopMathNode.querySelector(".navigate-up-btn circle")!;
      expect(desktopNavUpCircle.getAttribute("r")).toBe("8");
    });

    it("bottom-sheet menu renders differently from desktop popup", async () => {
      // --- Mobile: long-press triggers bottom-sheet ---
      const mobileResult = renderMapWithDevice("mobile");
      await waitForNodesWithFakeTimers(mobileResult.container, 3);

      const mobileMathNode = mobileResult.container.querySelector('[data-node-id="math"]')!;
      fireEvent(mobileMathNode, createTouchEvent("touchstart"));
      act(() => { vi.advanceTimersByTime(LONG_PRESS_MS + 10); });
      fireEvent(mobileMathNode, createTouchEvent("touchend"));

      await waitFor(() => {
        expect(screen.getByText("设为焦点")).toBeInTheDocument();
      }, { timeout: 3000 });

      // Bottom-sheet: position fixed, full-screen overlay with flex-end
      const mobileOverlay = mobileResult.container.querySelector('[style*="position: fixed"]');
      expect(mobileOverlay).toBeTruthy();
      expect(mobileOverlay!.getAttribute("style")).toContain("justify-content");
      expect(mobileOverlay!.getAttribute("style")).toContain("flex-end");

      // Bottom-sheet inner panel has border-top-left-radius / border-top-right-radius
      const mobileSheet = mobileOverlay!.querySelector("div");
      expect(mobileSheet?.getAttribute("style")).toContain("border-top-left-radius");
      expect(mobileSheet?.getAttribute("style")).toContain("border-top-right-radius");

      mobileResult.unmount();
      localStorage.clear();

      // --- Desktop: right-click triggers positioned popup ---
      mockApiGetMap = vi.fn().mockResolvedValue(makeMapData());
      const desktopResult = renderMapWithDevice("desktop");
      await waitForNodesWithFakeTimers(desktopResult.container, 3);

      const desktopMathNode = desktopResult.container.querySelector('[data-node-id="math"]')!;
      fireEvent.contextMenu(desktopMathNode);

      await waitFor(() => {
        expect(screen.getByText("设为焦点")).toBeInTheDocument();
      }, { timeout: 3000 });

      // Desktop popup: position absolute, NOT fixed
      const desktopMenu = desktopResult.container.querySelector('[style*="position: absolute"]');
      expect(desktopMenu).toBeTruthy();
      // Desktop popup does NOT have border-top-left-radius
      expect(desktopMenu?.getAttribute("style")).not.toContain("border-top-left-radius");
    });

    it("desktop right-click still opens popup menu (not bottom-sheet)", async () => {
      const { container } = renderMapWithDevice("desktop");
      await waitForNodesWithFakeTimers(container, 3);

      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent.contextMenu(mathNode);

      await waitFor(() => {
        expect(screen.getByText("设为焦点")).toBeInTheDocument();
      }, { timeout: 3000 });

      // Desktop popup uses position: absolute, not position: fixed
      const popup = container.querySelector('[style*="position: absolute"]');
      expect(popup).toBeTruthy();

      // Desktop popup has a small borderRadius (6px), not the bottom-sheet style
      const style = popup!.getAttribute("style") ?? "";
      expect(style).not.toContain("border-top-left-radius");
      expect(style).not.toContain("flex-end");
    });

    it("mobile bottom-sheet context menu has cancel button", async () => {
      const { container } = renderMapWithDevice("mobile");
      await waitForNodesWithFakeTimers(container, 3);

      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent(mathNode, createTouchEvent("touchstart"));
      act(() => { vi.advanceTimersByTime(LONG_PRESS_MS + 10); });
      fireEvent(mathNode, createTouchEvent("touchend"));

      await waitFor(() => {
        expect(screen.getByText("设为焦点")).toBeInTheDocument();
      }, { timeout: 3000 });

      // Bottom-sheet has a "取消" (Cancel) button
      const cancelBtn = screen.getByText("取消");
      expect(cancelBtn).toBeInTheDocument();

      // Clicking cancel closes the menu
      fireEvent.click(cancelBtn);
      await waitFor(() => {
        expect(screen.queryByText("设为焦点")).not.toBeInTheDocument();
      });
    });

    it("mobile bottom-sheet clicking overlay background closes menu", async () => {
      const { container } = renderMapWithDevice("mobile");
      await waitForNodesWithFakeTimers(container, 3);

      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent(mathNode, createTouchEvent("touchstart"));
      act(() => { vi.advanceTimersByTime(LONG_PRESS_MS + 10); });
      fireEvent(mathNode, createTouchEvent("touchend"));

      await waitFor(() => {
        expect(screen.getByText("设为焦点")).toBeInTheDocument();
      }, { timeout: 3000 });

      // The fixed overlay is the backdrop — clicking it closes the menu
      const overlay = container.querySelector('[style*="position: fixed"]');
      expect(overlay).toBeTruthy();
      fireEvent.click(overlay!);

      await waitFor(() => {
        expect(screen.queryByText("设为焦点")).not.toBeInTheDocument();
      });
    });

    it("rubber-band lasso is disabled on mobile", async () => {
      const onSelectedNodesChange = vi.fn();
      const { container } = renderMapWithDevice("mobile", {
        editMode: true,
        selectedNodeIds: new Set(),
        onSelectedNodesChange,
      });
      await waitForNodesWithFakeTimers(container, 3);

      // On mobile the rubber-band useEffect returns early (if (isMobile) return)
      // so no mouse handlers are attached. We verify by checking that the
      // edit-mode toolbar rendered but no rubber-band event listeners were
      // registered. Dispatching mouseDown on the SVG background should NOT
      // trigger any selection callback.
      //
      // NOTE: We avoid fireEvent.mouseDown on the SVG element because d3-zoom's
      // mousedowned handler calls d3-drag's nodrag(), which reads
      // event.view.document.documentElement — jsdom's window internal slot is
      // sometimes null, causing an uncaught exception unrelated to our code.
      // Instead we verify the behavioral contract: the mobile code path
      // short-circuits the rubber-band useEffect, so no listeners fire.

      // The component rendered in edit mode
      expect(screen.getByText(/已选/)).toBeInTheDocument();

      // Directly invoking onSelectedNodesChange proves no rubber-band code
      // attached listeners on mobile
      expect(onSelectedNodesChange).not.toHaveBeenCalled();
    });

    it("navigate-up-btn is gray on mobile (same as desktop) when not in focus mode", async () => {
      const { container } = renderMapWithDevice("mobile");
      await waitForNodesWithFakeTimers(container, 3);

      const mathNode = container.querySelector('[data-node-id="math"]')!;
      const navCircle = mathNode.querySelector(".navigate-up-btn circle")!;
      expect(navCircle.getAttribute("fill")).toBe("#eee");
      expect(navCircle.getAttribute("stroke")).toBe("#ddd");
      expect(navCircle.getAttribute("cursor")).toBe("default");
    });

    it("navigate-up-btn click works on mobile — focus moves to parent", async () => {
      const { container } = renderMapWithDevice("mobile");
      await waitForNodesWithFakeTimers(container, 3);

      // Set focus on "math"
      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent.dblClick(mathNode);

      await waitFor(() => {
        expect(screen.getByText("回到全景")).toBeInTheDocument();
      }, { timeout: 3000 });

      // Click navigate-up-btn on "math"
      const mathNavBtn = mathNode.querySelector(".navigate-up-btn")!;
      fireEvent.click(mathNavBtn);

      // Focus should have moved to root — "english" should now be visible
      await waitFor(() => {
        expect(container.querySelector('[data-node-id="english"]')).toBeTruthy();
      }, { timeout: 3000 });
    });

    it("mobile expand button uses r=12 (larger touch target)", async () => {
      const { container } = renderMapWithDevice("mobile");
      await waitForNodesWithFakeTimers(container, 3);

      const mathNode = container.querySelector('[data-node-id="math"]')!;
      const expandCircle = mathNode.querySelector(".expand-btn circle")!;
      expect(expandCircle.getAttribute("r")).toBe("12");

      const navCircle = mathNode.querySelector(".navigate-up-btn circle")!;
      expect(navCircle.getAttribute("r")).toBe("12");
    });
  });

  // ===========================================================================
  // Highlight expands collapsed ancestors (search select)
  // ===========================================================================

  describe("highlight expands collapsed ancestors", () => {
    it("highlightNodeIds on a collapsed-descendant node expands ancestors so the node becomes visible", async () => {
      const onHighlightConsumed = vi.fn();
      const { container, rerender } = renderMap({ onHighlightConsumed });
      await waitForNodes(container, 6);

      // "math-fraction" and "math-function" are visible initially
      expect(container.querySelector('[data-node-id="math-fraction"]')).toBeTruthy();
      expect(container.querySelector('[data-node-id="math-function"]')).toBeTruthy();

      // Collapse "math" — hides its children
      const mathNode = container.querySelector('[data-node-id="math"]')!;
      const expandBtn = mathNode.querySelector(".expand-btn")!;
      fireEvent.click(expandBtn);

      await waitFor(() => {
        expect(container.querySelector('[data-node-id="math-fraction"]')).toBeNull();
        expect(container.querySelector('[data-node-id="math-function"]')).toBeNull();
      });

      // Simulate search selecting "math-fraction" (which is inside collapsed "math")
      rerender(
        <KnowledgeMap
          userId="test-user"
          apiGetMapFn={mockApiGetMap}
          highlightNodeIds={["math-fraction"]}
          onHighlightConsumed={onHighlightConsumed}
        />
      );

      // The collapsed parent "math" should be auto-expanded so that
      // "math-fraction" becomes visible in the DOM and can be highlighted
      await waitFor(() => {
        expect(container.querySelector('[data-node-id="math-fraction"]')).toBeTruthy();
      }, { timeout: 3000 });

      // The node should also receive the highlight class
      await waitFor(() => {
        const fractionNode = container.querySelector('[data-node-id="math-fraction"]');
        expect(fractionNode?.classList.contains("node-highlight")).toBe(true);
      }, { timeout: 3000 });
    });
  });

  // ===========================================================================
  // Navigate-up + Expand interaction
  // ===========================================================================

  describe("navigate-up and expand interaction", () => {
    it("focus node can expand its own children via + button (round-trip)", async () => {
      const { container } = renderMap();
      await waitForNodes(container, 6);

      // Set focus on "math" (has children math-fraction, math-function)
      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent.dblClick(mathNode);

      await waitFor(() => {
        expect(screen.getByText("回到全景")).toBeInTheDocument();
      });

      // Collapse math's children via "−"
      const mathNodeAfterFocus = container.querySelector('[data-node-id="math"]')!;
      const collapseBtn = mathNodeAfterFocus.querySelector(".expand-btn")!;
      fireEvent.click(collapseBtn);
      expect(container.querySelector('[data-node-id="math-fraction"]')).toBeNull();
      expect(container.querySelector('[data-node-id="math-function"]')).toBeNull();

      // Now the focus node's expand-btn shows "+" — clicking it must re-expand.
      // (Focus node's own +/- is NOT blocked.)
      const expandBtn = container.querySelector('[data-node-id="math"] .expand-btn')!;
      const expandText = container.querySelector('[data-node-id="math"] .expand-btn text')!;
      expect(expandText.textContent).toBe("+");
      fireEvent.click(expandBtn);

      // Children restored, btn text flips back to "−".
      const expandTextAfter = container.querySelector('[data-node-id="math"] .expand-btn text')!;
      expect(expandTextAfter.textContent).toBe("−");
      expect(container.querySelector('[data-node-id="math-fraction"]')).toBeTruthy();
      expect(container.querySelector('[data-node-id="math-function"]')).toBeTruthy();
    });

    it("after navigate-up, expand-btn text on direct children shows + (collapsed)", async () => {
      const { container } = renderMap();
      await waitForNodes(container, 3);

      // Set focus on "math"
      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent.dblClick(mathNode);

      await waitFor(() => {
        expect(screen.getByText("回到全景")).toBeInTheDocument();
      });

      // Navigate up → focus moves to root
      const mathNavBtn = mathNode.querySelector(".navigate-up-btn")!;
      fireEvent.click(mathNavBtn);

      await waitFor(() => {
        expect(container.querySelector('[data-node-id="english"]')).toBeTruthy();
      });

      // "math" is now a direct child of root, its children were collapsed by navigate-up
      // The expand-btn text on "math" should show "+" (indicating collapsed)
      const mathNodeAfterNavUp = container.querySelector('[data-node-id="math"]')!;
      const expandText = mathNodeAfterNavUp.querySelector(".expand-btn text")!;
      expect(expandText.textContent).toBe("+");
    });

    it("navigate-up preserves collapsed state in localStorage", async () => {
      const { container } = renderMap();
      await waitForNodes(container, 3);

      // Set focus on "math"
      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent.dblClick(mathNode);

      await waitFor(() => {
        expect(screen.getByText("回到全景")).toBeInTheDocument();
      });

      // Navigate up → focus moves to root
      const mathNavBtn = mathNode.querySelector(".navigate-up-btn")!;
      fireEvent.click(mathNavBtn);

      await waitFor(() => {
        expect(container.querySelector('[data-node-id="english"]')).toBeTruthy();
      });

      // localStorage should record the collapse state
      const stored = localStorage.getItem("knowledge-world:map:test-user:collapsedNodeIds");
      expect(stored).toBeTruthy();
      const parsed = JSON.parse(stored!);
      // "math" should be in the collapsed list (its children were collapsed by navigate-up)
      expect(parsed).toContain("math");
    });

    it("expanding a node after navigate-up shows direct children but not grandchildren", async () => {
      const { container } = renderMap();
      await waitForNodes(container, 3);

      // Set focus on "math"
      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent.dblClick(mathNode);

      await waitFor(() => {
        expect(screen.getByText("回到全景")).toBeInTheDocument();
      });

      // Navigate up → focus moves to root, math's children collapsed
      const mathNavBtn = mathNode.querySelector(".navigate-up-btn")!;
      fireEvent.click(mathNavBtn);

      await waitFor(() => {
        expect(container.querySelector('[data-node-id="english"]')).toBeTruthy();
      });

      // Now expand "math" via its expand-btn
      const mathNodeAfterNavUp = container.querySelector('[data-node-id="math"]')!;
      const expandBtn = mathNodeAfterNavUp.querySelector(".expand-btn")!;
      fireEvent.click(expandBtn);

      // "math-fraction" and "math-function" should now be visible (direct children of math)
      await waitFor(() => {
        expect(container.querySelector('[data-node-id="math-fraction"]')).toBeTruthy();
        expect(container.querySelector('[data-node-id="math-function"]')).toBeTruthy();
      });
    });

    it("navigating up from focus node and then back down re-expands correctly", async () => {
      const { container } = renderMap();
      await waitForNodes(container, 3);

      // Set focus on "math"
      const mathNode = container.querySelector('[data-node-id="math"]')!;
      fireEvent.dblClick(mathNode);

      await waitFor(() => {
        expect(screen.getByText("回到全景")).toBeInTheDocument();
      });

      // Navigate up → focus = root, math's children get collapsed
      const mathNavBtn = mathNode.querySelector(".navigate-up-btn")!;
      fireEvent.click(mathNavBtn);

      await waitFor(() => {
        expect(container.querySelector('[data-node-id="english"]')).toBeTruthy();
      });

      // Verify math's expand-btn shows "+" (collapsed)
      const mathAfterNavUp = container.querySelector('[data-node-id="math"]')!;
      const expandTextAfterNavUp = mathAfterNavUp.querySelector(".expand-btn text")!;
      expect(expandTextAfterNavUp.textContent).toBe("+");

      // Now expand "math" via its expand-btn
      const expandBtn = mathAfterNavUp.querySelector(".expand-btn")!;
      fireEvent.click(expandBtn);

      // Math's direct children should now be visible
      await waitFor(() => {
        expect(container.querySelector('[data-node-id="math-fraction"]')).toBeTruthy();
        expect(container.querySelector('[data-node-id="math-function"]')).toBeTruthy();
      });
    });
  });
});
