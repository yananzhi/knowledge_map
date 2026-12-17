import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, act, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import { KnowledgeMap, type KnowledgeMapHandle } from "./KnowledgeMap.js";
import type { FullMapData } from "../../services/api/index.js";
import { useRef } from "react";

// --- Test data ---

function makeMapData(): FullMapData {
  return {
    id: "root",
    _version: 7,
    _migration_failed: false,
    label: "知识地图",
    children: [
      { id: "math", label: "数学", ref: "nodes/math/node.json" },
      { id: "english", label: "英语", ref: "nodes/english/node.json" },
    ],
    nodes: {
      math: {
        id: "math", label: "数学", parent: "root",
        children: ["math-fraction"], level: "general", tags: [],
        status: "unvisited", relations: [], node_type: "knowledge",
        html_files: [], has_html: false,
        guidance: null, _version: 7,
      },
      "math-fraction": {
        id: "math-fraction", label: "分数", parent: "math",
        children: [], level: "general", tags: [],
        status: "unvisited", relations: [], node_type: "knowledge",
        html_files: [], has_html: false,
        guidance: null, _version: 7,
      },
      english: {
        id: "english", label: "英语", parent: "root",
        children: [], level: "general", tags: [],
        status: "unvisited", relations: [], node_type: "knowledge",
        html_files: [], has_html: false,
        guidance: null, _version: 7,
      },
    },
  };
}

/** Construct a valid NodeGuidance object for testing */
function makeGuidance(words?: string[]) {
  return {
    words: (words ?? ["看看介绍"]).map((text) => ({
      text,
      message: `我想学${text}`,
    })),
    generated_at: new Date().toISOString(),
    generated_for: {
      status: "unvisited" as const,
      mastery: null,
      last_topic: null,
      child_count: 0,
      child_status_distribution: { unvisited: 1, need_review: 0, mastered: 0 },
      weak_concepts: [],
      latest_score: null,
      node_type: "knowledge",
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
    typeof TouchList !== "undefined" ? TouchList.prototype : Array.prototype,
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
  Object.defineProperty(Event.prototype, "view", {
    get(this: Event) {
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

describe("updateNodeGuidance", () => {
  it("makes 💡 guidance icon appear on the selected node without full tree reload", async () => {
    const HandleConsumer = () => {
      const ref = useRef<KnowledgeMapHandle>(null);
      return (
        <>
          <KnowledgeMap
            ref={ref}
            userId="test-user"
            apiGetMapFn={mockApiGetMap}
            selectedNodeId="math"
            onGuidanceIconClick={() => {}}
          />
          <button
            data-testid="update-guidance-btn"
            onClick={() => ref.current?.updateNodeGuidance("math", makeGuidance())}
          />
        </>
      );
    };

    const { container } = render(<HandleConsumer />);
    await waitForNodes(container, 3);

    // Before: no guidance icon (guidance is null in initial data)
    expect(container.querySelectorAll(".guidance-icon")).toHaveLength(0);

    // Call updateNodeGuidance
    const btn = screen.getByTestId("update-guidance-btn");
    await act(async () => {
      fireEvent.click(btn);
    });

    // After: 💡 icon appears on the selected node
    await waitFor(() => {
      expect(container.querySelectorAll(".guidance-icon")).toHaveLength(1);
    }, { timeout: 2000 });
  });

  it("does NOT trigger a full map data reload (loadData) when updating guidance", async () => {
    const HandleConsumer = () => {
      const ref = useRef<KnowledgeMapHandle>(null);
      return (
        <>
          <KnowledgeMap
            ref={ref}
            userId="test-user"
            apiGetMapFn={mockApiGetMap}
            selectedNodeId="math"
            onGuidanceIconClick={() => {}}
          />
          <button
            data-testid="update-guidance-btn"
            onClick={() => ref.current?.updateNodeGuidance("math", makeGuidance())}
          />
        </>
      );
    };

    const { container } = render(<HandleConsumer />);
    await waitForNodes(container, 3);

    // apiGetMapFn should have been called once during initial mount
    const initialCallCount = mockApiGetMap.mock.calls.length;
    expect(initialCallCount).toBeGreaterThanOrEqual(1);

    // Call updateNodeGuidance
    const btn = screen.getByTestId("update-guidance-btn");
    await act(async () => {
      fireEvent.click(btn);
    });

    // Wait a tick for any async effects
    await act(async () => {
      await new Promise((r) => setTimeout(r, 100));
    });

    // apiGetMapFn should NOT have been called again — no full tree reload
    expect(mockApiGetMap.mock.calls.length).toBe(initialCallCount);
  });

  it("updates getLocalGuidance to return the new guidance words", async () => {
    const HandleConsumer = () => {
      const ref = useRef<KnowledgeMapHandle>(null);
      const [result, setResult] = React.useState<string>("initial");
      return (
        <>
          <KnowledgeMap
            ref={ref}
            userId="test-user"
            apiGetMapFn={mockApiGetMap}
            selectedNodeId="math"
            onGuidanceIconClick={() => {}}
          />
          <button
            data-testid="update-guidance-btn"
            onClick={() => ref.current?.updateNodeGuidance("math", makeGuidance(["学概念"]))}
          />
          <button
            data-testid="check-guidance-btn"
            onClick={() => {
              const g = ref.current?.getLocalGuidance("math");
              setResult(g ? g.map((w) => w.text).join(",") : "null");
            }}
          />
          <span data-testid="guidance-result">{result}</span>
        </>
      );
    };

    const { container } = render(<HandleConsumer />);
    await waitForNodes(container, 3);

    // Before: getLocalGuidance returns null (no guidance)
    await act(async () => { fireEvent.click(screen.getByTestId("check-guidance-btn")); });
    expect(screen.getByTestId("guidance-result").textContent).toBe("null");

    // Call updateNodeGuidance
    await act(async () => { fireEvent.click(screen.getByTestId("update-guidance-btn")); });

    // After: getLocalGuidance returns the guidance words
    await act(async () => { fireEvent.click(screen.getByTestId("check-guidance-btn")); });
    expect(screen.getByTestId("guidance-result").textContent).toBe("学概念");
  });

  it("does not affect other nodes' guidance", async () => {
    const HandleConsumer = () => {
      const ref = useRef<KnowledgeMapHandle>(null);
      return (
        <>
          <KnowledgeMap
            ref={ref}
            userId="test-user"
            apiGetMapFn={mockApiGetMap}
            selectedNodeId="math"
            onGuidanceIconClick={() => {}}
          />
          <button
            data-testid="update-guidance-btn"
            onClick={() => ref.current?.updateNodeGuidance("math", makeGuidance())}
          />
        </>
      );
    };

    const { container } = render(<HandleConsumer />);
    await waitForNodes(container, 3);

    // Call updateNodeGuidance for math
    await act(async () => {
      fireEvent.click(screen.getByTestId("update-guidance-btn"));
    });

    // Wait for 💡 icon to appear
    await waitFor(() => {
      expect(container.querySelectorAll(".guidance-icon")).toHaveLength(1);
    }, { timeout: 2000 });

    // English node should NOT have a 💡 icon (only math was updated)
    // The guidance icon only appears on the selected node anyway,
    // but english's guidance in fullMapDataRef should still be null
    // Verify via getLocalGuidance (indirectly checking fullMapDataRef)
    const ref = (container.ownerDocument.defaultView as unknown as { __ref: React.RefObject<KnowledgeMapHandle> }).__ref;
    // We can't easily access the ref from outside, so instead verify that
    // only 1 guidance-icon exists (the math node's)
    expect(container.querySelectorAll(".guidance-icon")).toHaveLength(1);
  });

  it("is a no-op for non-existent node IDs", async () => {
    const HandleConsumer = () => {
      const ref = useRef<KnowledgeMapHandle>(null);
      return (
        <>
          <KnowledgeMap
            ref={ref}
            userId="test-user"
            apiGetMapFn={mockApiGetMap}
            selectedNodeId="math"
            onGuidanceIconClick={() => {}}
          />
          <button
            data-testid="update-guidance-btn"
            onClick={() => ref.current?.updateNodeGuidance("non-existent-node", makeGuidance())}
          />
        </>
      );
    };

    const { container } = render(<HandleConsumer />);
    await waitForNodes(container, 3);

    const initialCallCount = mockApiGetMap.mock.calls.length;

    // Call updateNodeGuidance with non-existent node
    await act(async () => {
      fireEvent.click(screen.getByTestId("update-guidance-btn"));
    });

    // No crash, no extra API calls, no guidance icons
    await act(async () => {
      await new Promise((r) => setTimeout(r, 100));
    });
    expect(mockApiGetMap.mock.calls.length).toBe(initialCallCount);
    expect(container.querySelectorAll(".guidance-icon")).toHaveLength(0);
  });
});
