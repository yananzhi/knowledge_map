/**
 * 交叉功能测试 A3 — 移动焦点节点后 focus 保持（守护 INV-3）
 *
 * 背景：moveNode 只改节点的 parent，**节点 ID 不变**。这与"删除焦点节点"
 * （节点不存在了，focus 要清，见 A1/A2 self-heal 测试）相反。
 *
 * A3 守护的不变式：移动焦点节点后，focusNodeId 仍指向该节点（ID 没变，
 * 节点仍存在于 nodes 中），视图应继续 focus 该节点，"回到全景"按钮保持显示，
 * 视图不崩、不卡死。loadData 的自愈逻辑（line 416）只检查
 * `!fullMapDataRef.current.nodes[focusNodeIdRef.current]`，节点 ID 仍在
 * nodes 中，所以不会被误清。
 *
 * 场景：
 * - A3-main：焦点节点 math-fraction 的 parent 从 math 改成 english（ID 不变）
 * - A3-ancestor：焦点节点 math-fraction 的祖先 math 从 root 移到别处
 *   （math-fraction 仍可达，focus 保持）
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import * as d3 from "d3";
import React from "react";
import { KnowledgeMap } from "./KnowledgeMap.js";
import type { FullMapData } from "../../services/api/index.js";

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

/**
 * 模拟移动焦点节点 math-fraction：parent 从 math 改成 english，ID 不变。
 * math 的 children 移除 math-fraction；english 的 children 增加 math-fraction。
 */
function makeMapDataWithFractionMovedToEnglish(): FullMapData {
  const full = makeMapData();
  const nodes = { ...full.nodes };
  nodes["math-fraction"] = { ...nodes["math-fraction"], parent: "english" };
  nodes.math = { ...nodes.math, children: ["math-function"] };
  nodes.english = { ...nodes.english, children: ["en-words", "math-fraction"] };
  return { ...full, nodes };
}

/**
 * 模拟移动焦点节点 math-fraction 到一个全新的父节点 science（ID 不变）。
 * 用于验证"移到完全不同的子树"后 focus 仍保持。
 */
function makeMapDataWithFractionMovedToScience(): FullMapData {
  const full = makeMapData();
  const nodes = { ...full.nodes };
  nodes["math-fraction"] = { ...nodes["math-fraction"], parent: "science" };
  nodes.math = { ...nodes.math, children: ["math-function"] };
  nodes.science = { id: "science", label: "科学", parent: "root", children: ["math-fraction"], level: "general", tags: [], status: "unvisited", relations: [], node_type: "knowledge", html_files: [], has_html: false, guidance: null, _version: 1 };
  return {
    ...full,
    children: [...full.children, { id: "science", label: "科学", ref: "nodes/science/node.json" }],
    nodes,
  };
}

/**
 * 模拟移动焦点节点的祖先 math：math 的 parent 从 root 改成 english。
 * math-fraction 仍可达（math → english → root），ID 不变。
 */
function makeMapDataWithMathMovedUnderEnglish(): FullMapData {
  const full = makeMapData();
  const nodes = { ...full.nodes };
  nodes.math = { ...nodes.math, parent: "english" };
  nodes.english = { ...nodes.english, children: ["en-words", "math"] };
  return {
    ...full,
    children: full.children.filter((c) => c.id !== "math"),
    nodes,
  };
}

let mockApiGetMap: ReturnType<typeof vi.fn>;

// Mock SVG layout APIs that jsdom doesn't support (copied from self-heal test)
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

  Object.defineProperty(UIEvent.prototype, "view", {
    get(this: UIEvent) {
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

// =============================================================================
// A3: 移动焦点节点后 focus 保持 (INV-3)
// =============================================================================

describe("A3: 移动焦点节点后 focus 保持 (INV-3)", () => {
  it("移动焦点节点（parent 变、ID 不变）后，focusNodeId 不被清除 — 回到全景按钮仍在", async () => {
    const { container, rerender } = renderMap({ mapVersion: 0 });
    await waitForNodes(container, 6);

    // 双击 math-fraction 设为 focus
    const fractionNode = container.querySelector('[data-node-id="math-fraction"]')!;
    fireEvent.dblClick(fractionNode);
    await waitFor(() => {
      expect(screen.getByText("回到全景")).toBeInTheDocument();
    });

    // 模拟移动：mapVersion+1，mock 返回 math-fraction 的 parent 从 math 改成 english
    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithFractionMovedToEnglish());
    rerender(
      <KnowledgeMap
        userId="test-user"
        apiGetMapFn={mockApiGetMap}
        mapVersion={1}
      />
    );

    // math-fraction 仍存在（ID 没变，只是换了父）
    await waitFor(() => {
      expect(container.querySelector('[data-node-id="math-fraction"]')).toBeTruthy();
    });

    // 关键断言：focus 仍指向 math-fraction（节点仍存在，不应清除）
    // "回到全景"按钮仍在 = focusNodeId 非 null
    await waitFor(() => {
      expect(screen.getByText("回到全景")).toBeInTheDocument();
    });
  });

  it("移动焦点节点后视图不崩 — focus 节点重新渲染在新位置", async () => {
    // 注意：focus 模式下 effectiveRoot = focusNode，D3 只渲染 focus 节点及其子树。
    // 所以只验证 focus 节点（math-fraction）在新位置正常渲染，不验证其他子树节点
    // （它们在 focus 模式下本就不渲染，这是 focus 的正确行为）。
    const { container, rerender } = renderMap({ mapVersion: 0 });
    await waitForNodes(container, 6);

    const fractionNode = container.querySelector('[data-node-id="math-fraction"]')!;
    fireEvent.dblClick(fractionNode);
    await waitFor(() => {
      expect(screen.getByText("回到全景")).toBeInTheDocument();
    });

    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithFractionMovedToEnglish());
    rerender(
      <KnowledgeMap
        userId="test-user"
        apiGetMapFn={mockApiGetMap}
        mapVersion={1}
      />
    );

    // focus 节点 math-fraction 仍正常渲染（ID 没变，在新父下重建）
    await waitFor(() => {
      expect(container.querySelector('[data-node-id="math-fraction"]')).toBeTruthy();
    });
    // 视图未崩：无错误覆盖层
    expect(screen.queryByText(/加载知识地图失败/)).not.toBeInTheDocument();
  });

  it("移动焦点节点到全新子树后，focus 节点仍渲染且 focus 保持", async () => {
    // focus 模式下 effectiveRoot = math-fraction，science（新父）不在 focus 子树内，
    // 不作为独立节点渲染。只验证 focus 节点本身仍可见 + focus 保持。
    const { container, rerender } = renderMap({ mapVersion: 0 });
    await waitForNodes(container, 6);

    const fractionNode = container.querySelector('[data-node-id="math-fraction"]')!;
    fireEvent.dblClick(fractionNode);
    await waitFor(() => {
      expect(screen.getByText("回到全景")).toBeInTheDocument();
    });

    // 移到全新的 science 子树
    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithFractionMovedToScience());
    rerender(
      <KnowledgeMap
        userId="test-user"
        apiGetMapFn={mockApiGetMap}
        mapVersion={1}
      />
    );

    // focus 节点 math-fraction 仍渲染（ID 没变）
    await waitFor(() => {
      expect(container.querySelector('[data-node-id="math-fraction"]')).toBeTruthy();
    });

    // focus 仍指向 math-fraction
    await waitFor(() => {
      expect(screen.getByText("回到全景")).toBeInTheDocument();
    });
  });

  it("移动焦点节点的祖先（focus 节点仍可达）后，focus 保持", async () => {
    // focus 模式下 effectiveRoot = math-fraction，math（祖先）不在 focus 子树内。
    // 即使 math 的 parent 变了，math-fraction 作为 focus 根仍渲染，focus 保持。
    const { container, rerender } = renderMap({ mapVersion: 0 });
    await waitForNodes(container, 6);

    // 双击 math-fraction 设 focus（其祖先是 math → root）
    const fractionNode = container.querySelector('[data-node-id="math-fraction"]')!;
    fireEvent.dblClick(fractionNode);
    await waitFor(() => {
      expect(screen.getByText("回到全景")).toBeInTheDocument();
    });

    // 模拟移动 math（math-fraction 的父）的 parent 从 root 改成 english
    // math-fraction 仍存在且 ID 不变，focus 不应清除
    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithMathMovedUnderEnglish());
    rerender(
      <KnowledgeMap
        userId="test-user"
        apiGetMapFn={mockApiGetMap}
        mapVersion={1}
      />
    );

    // math-fraction 仍渲染（focus 节点本身）
    await waitFor(() => {
      expect(container.querySelector('[data-node-id="math-fraction"]')).toBeTruthy();
    });

    // focus 仍指向 math-fraction（节点仍存在，祖先移动不影响 focus）
    await waitFor(() => {
      expect(screen.getByText("回到全景")).toBeInTheDocument();
    });
  });

  it("移动焦点节点后，点回到全景可正常清除 focus", async () => {
    const { container, rerender } = renderMap({ mapVersion: 0 });
    await waitForNodes(container, 6);

    const fractionNode = container.querySelector('[data-node-id="math-fraction"]')!;
    fireEvent.dblClick(fractionNode);
    await waitFor(() => {
      expect(screen.getByText("回到全景")).toBeInTheDocument();
    });

    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithFractionMovedToEnglish());
    rerender(
      <KnowledgeMap
        userId="test-user"
        apiGetMapFn={mockApiGetMap}
        mapVersion={1}
      />
    );

    await waitFor(() => {
      expect(container.querySelector('[data-node-id="math-fraction"]')).toBeTruthy();
    });

    // focus 保持
    expect(screen.getByText("回到全景")).toBeInTheDocument();

    // 点回到全景清除 focus
    fireEvent.click(screen.getByText("回到全景"));
    await waitFor(() => {
      expect(screen.queryByText("回到全景")).not.toBeInTheDocument();
    });
  });

  it("移动焦点节点后，可重新双击 focus 子树内节点设新 focus", async () => {
    // focus 模式下 effectiveRoot = math-fraction，只渲染 math-fraction 子树。
    // math-fraction 无子节点，所以无法在 focus 模式下双击其他节点。
    // 正确流程：先点"回到全景"退出 focus → 全树渲染 → 双击 english 设新 focus。
    const { container, rerender } = renderMap({ mapVersion: 0 });
    await waitForNodes(container, 6);

    const fractionNode = container.querySelector('[data-node-id="math-fraction"]')!;
    fireEvent.dblClick(fractionNode);
    await waitFor(() => {
      expect(screen.getByText("回到全景")).toBeInTheDocument();
    });

    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithFractionMovedToEnglish());
    rerender(
      <KnowledgeMap
        userId="test-user"
        apiGetMapFn={mockApiGetMap}
        mapVersion={1}
      />
    );

    await waitFor(() => {
      expect(container.querySelector('[data-node-id="math-fraction"]')).toBeTruthy();
    });

    // focus 仍指向 math-fraction（移动后保持）
    expect(screen.getByText("回到全景")).toBeInTheDocument();

    // 退出 focus，恢复全树视图
    fireEvent.click(screen.getByText("回到全景"));
    await waitFor(() => {
      expect(screen.queryByText("回到全景")).not.toBeInTheDocument();
    });

    // 全树渲染后，双击 english 设新 focus
    const englishNode = await waitFor(() => {
      const node = container.querySelector('[data-node-id="english"]');
      expect(node).toBeTruthy();
      return node as Element;
    });
    fireEvent.dblClick(englishNode);
    await waitFor(() => {
      expect(screen.getByText("回到全景")).toBeInTheDocument();
    });
  });
});
