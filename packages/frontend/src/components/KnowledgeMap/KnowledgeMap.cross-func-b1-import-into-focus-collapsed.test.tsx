/**
 * 交叉功能测试 B1 — 导入子树挂载到折叠的焦点节点下 (守护 INV-3 / INV-5)
 *
 * 与 D3 / A6 的关系（重要）：
 * - D3（P1，KnowledgeMap.cross-func-d3-import-into-focus.test.tsx）已覆盖：
 *   导入子树挂载到焦点节点下，focus 保持 + 导入内容可见（未折叠时）。
 *   D3 的"折叠变体"（D3-collapsed）因 collapsedNodeIds 是内部 usePersistedState
 *   难以直接置入，改为只验证 focus 保持 + 数据存在，折叠可见性留给了组件单测。
 * - A6（P1，KnowledgeMap.cross-func-a6-paste-into-collapsed-focus.test.tsx）已覆盖：
 *   粘贴（clone/move）到折叠的焦点节点下，折叠语义正确（新节点不可见但数据在，
 *   展开后可见）。
 * - B1（P2，本文件）的独特视角：**导入子树（不是 paste）+ 焦点节点折叠** 的组合。
 *   导入与 paste 的数据流不同 —— 导入通过 mapVersion 变化触发 loadData() 重建
 *   treeData（不经过 handlePaste / apiCloneNode / apiMoveNode），而 paste 是
 *   handlePaste 调 API 后再 loadData()。B1 验证导入路径下折叠语义同样正确，
 *   与 A6 paste 场景的行为对齐（数据不丢、折叠保持、展开后可见）。
 *
 * 守护的不变式：
 * - INV-3（视图状态指向有效节点）：导入只给焦点节点加子节点，焦点节点 ID 不变，
 *   focusNodeId 不应被自愈清空，"回到全景"按钮保持显示。
 * - INV-5（刷新不破坏本地视图状态）：导入触发 loadData() 重建 treeData，重建时
 *   从 localStorage 恢复 collapsedNodeIds —— 焦点节点的折叠状态应保持，不被刷新清掉。
 *
 * 探查结论（写测试时已确认，KnowledgeMap.tsx）：
 * - focusNodeId 是 usePersistedState（line 320）。loadData 重建 treeData 后，仅当
 *   focusNodeId 不在 fullMapDataRef.current.nodes 中时才自愈清空（line 416-418）。
 *   导入只是给焦点节点加子节点，焦点节点 ID 仍在 nodes 中 → focus 不会被误清。
 * - collapsedNodeIds 也是 usePersistedState（line 326）。loadData 重建 tree 后从
 *   localStorage 恢复（line 404-411）。折叠状态跨 loadData 保持（INV-5）。
 * - 折叠把 children 藏进 _children（line 788-790）；D3 hierarchy 只遍历 children
 *   （line 653）→ 折叠节点的子树不渲染。
 * - 焦点模式下 effectiveRoot = focusNode（line 660-672），auto-expand 只展开**祖先**
 *   的 _children（line 664-671），**不展开 focus 节点自身的 _children**。所以
 *   折叠的焦点节点的子节点（含导入的新节点）不渲染 —— 这是折叠的正确语义。
 *
 * B1 的正确行为（与 A6 paste 场景对齐）：
 * 1. 导入子树到折叠焦点节点下 → 新节点进数据（loadData 拉到含它的 data），
 *    新节点在 fullMapDataRef 中存在。
 * 2. 焦点节点折叠状态保持（INV-5）—— 新节点不可见是"折叠"的正确语义，不是 bug。
 * 3. focus 保持指向焦点节点（INV-3）—— 节点未删，不应被自愈清。
 * 4. 展开焦点节点后，新节点变为可见 —— 证明"节点没丢，只是被折叠藏起来了"。
 * 5. 对照：未折叠时导入内容立即可见（与 D3 互证）。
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
      math: { id: "math", label: "数学", parent: "root", children: ["math-fraction"], level: "general", tags: [], status: "unvisited", relations: [], node_type: "knowledge", html_files: [], has_html: false, guidance: null, _version: 1 },
      "math-fraction": { id: "math-fraction", label: "分数", parent: "math", children: [], level: "general", tags: [], status: "unvisited", relations: [], node_type: "knowledge", html_files: [], has_html: false, guidance: null, _version: 1 },
      english: { id: "english", label: "英语", parent: "root", children: ["en-words"], level: "general", tags: [], status: "need_review", relations: [], node_type: "knowledge", html_files: [], has_html: false, guidance: null, _version: 1 },
      "en-words": { id: "en-words", label: "单词", parent: "english", children: [], level: "general", tags: [], status: "unvisited", relations: [], node_type: "knowledge", html_files: [], has_html: false, guidance: null, _version: 1 },
    },
  };
}

/**
 * 模拟导入子树到 math 下：math 新增子节点 math-imported（导入挂载到焦点节点下）。
 * math 本身没被删，只是多了子节点。focus 应保持，新子节点在数据中存在。
 */
function makeMapDataWithImportedChildUnderMath(): FullMapData {
  const full = makeMapData();
  const nodes = { ...full.nodes };
  nodes.math = { ...nodes.math, children: [...nodes.math.children, "math-imported"] };
  nodes["math-imported"] = {
    id: "math-imported", label: "导入节点", parent: "math", children: [],
    level: "general", tags: [], status: "unvisited", relations: [],
    node_type: "knowledge", html_files: [], has_html: false, guidance: null, _version: 1,
  };
  return { ...full, nodes };
}

let mockApiGetMap: ReturnType<typeof vi.fn>;

// --- Mock SVG layout APIs (copied from D3 / A6) ---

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
// B1: 导入子树挂载到折叠的焦点节点下 (INV-3 / INV-5)
// =============================================================================

describe("B1: 导入子树挂载到折叠的焦点节点下 (INV-3/5)", () => {
  it("焦点节点 math 折叠时导入子树 — focus 保持，导入内容数据在但不可见，展开后可见", async () => {
    // 步骤：
    // 1. render map（math 有子节点 math-fraction）
    // 2. 双击 math 设 focus
    // 3. 折叠 math（math-fraction 消失，折叠状态持久化到 localStorage）
    // 4. 模拟导入：mapVersion+1，mock 返回 math 下新增 math-imported
    // 5. 断言：focus 保持、math 仍折叠（math-imported 不可见）、展开后 math-imported 可见
    const { container, rerender } = renderMap({ mapVersion: 0 });
    await waitForNodes(container, 4);

    // 1. 双击 math 设为 focus（非 editMode 下双击设 focus，与 A6 一致）
    const mathNode = container.querySelector('[data-node-id="math"]')!;
    fireEvent.dblClick(mathNode);
    await waitFor(() => {
      expect(screen.getByText("回到全景")).toBeInTheDocument();
    });

    // 2. 折叠 math（焦点节点自身折叠允许，line 782-787）
    const expandBtn = mathNode.querySelector(".expand-btn")!;
    fireEvent.click(expandBtn);
    await waitFor(() => {
      // math-fraction 是 math 的子节点，折叠后不可见
      expect(container.querySelector('[data-node-id="math-fraction"]')).toBeNull();
    });
    // 确认折叠状态已持久化到 localStorage
    const stored = localStorage.getItem("knowledge-world:map:test-user:collapsedNodeIds");
    expect(stored).toContain("math");

    // 3. 模拟导入：mapVersion+1，mock 返回 math 下新增 math-imported
    //    导入通过 mapVersion 变化触发 loadData() 重建 treeData（不经过 handlePaste）
    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithImportedChildUnderMath());
    rerender(
      <KnowledgeMap
        userId="test-user"
        apiGetMapFn={mockApiGetMap}
        mapVersion={1}
      />
    );

    // 4. 断言（INV-3）：focus 仍指向 math（焦点节点没被删，只是多了子节点）
    await waitFor(() => {
      expect(screen.getByText("回到全景")).toBeInTheDocument();
    });

    // 5. 断言（INV-5）：刷新后焦点节点 math 仍处于折叠状态
    //    loadData 重建 tree 时从 localStorage 恢复 collapsedNodeIds。
    //    math-fraction 仍不可见（折叠藏了整个子树，含新导入的 math-imported）
    //    math-imported 也不可见（折叠语义正确，不是 bug）
    await waitFor(() => {
      expect(container.querySelector('[data-node-id="math-fraction"]')).toBeNull();
      expect(container.querySelector('[data-node-id="math-imported"]')).toBeNull();
    });

    // 6. 断言：math 仍正常渲染（焦点根节点没丢）
    expect(container.querySelector('[data-node-id="math"]')).toBeTruthy();

    // 7. 断言：新节点 math-imported 已在数据中（loadData 拉到了含它的 data）
    //    通过展开 math 后 math-imported 变可见来证明它确实进了 treeData。
    const mathNodeAfterImport = container.querySelector('[data-node-id="math"]')!;
    const expandBtnAfterImport = mathNodeAfterImport.querySelector(".expand-btn")!;
    fireEvent.click(expandBtnAfterImport);
    await waitFor(() => {
      // 展开后，math 的子节点（含新导入的 math-imported）都变可见
      expect(container.querySelector('[data-node-id="math-imported"]')).toBeTruthy();
      expect(container.querySelector('[data-node-id="math-fraction"]')).toBeTruthy();
    });
  });

  it("焦点节点 math 未折叠时导入子树 — 导入内容立即可见（与 D3 互证）", async () => {
    // 对照场景：未折叠时导入内容立即可见。
    // 与 D3 的"导入子树到焦点节点 math 下后，导入的新子节点 math-imported 可见"
    // 互证：折叠/未折叠两种状态下导入内容的可见性符合预期。
    const { container, rerender } = renderMap({ mapVersion: 0 });
    await waitForNodes(container, 4);

    // 双击 math 设为 focus
    const mathNode = container.querySelector('[data-node-id="math"]')!;
    fireEvent.dblClick(mathNode);
    await waitFor(() => {
      expect(screen.getByText("回到全景")).toBeInTheDocument();
    });

    // 不折叠 math，直接模拟导入
    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithImportedChildUnderMath());
    rerender(
      <KnowledgeMap
        userId="test-user"
        apiGetMapFn={mockApiGetMap}
        mapVersion={1}
      />
    );

    // focus 保持
    await waitFor(() => {
      expect(screen.getByText("回到全景")).toBeInTheDocument();
    });

    // 导入的新子节点 math-imported 在 focus 模式下立即可见
    // （math 是 focus 节点且未折叠，其子节点作为 effectiveRoot 的子树渲染）
    await waitFor(() => {
      expect(container.querySelector('[data-node-id="math-imported"]')).toBeTruthy();
    });
  });

  it("导入到折叠焦点节点后视图不崩 — 无错误覆盖层，焦点根节点正常渲染", async () => {
    const { container, rerender } = renderMap({ mapVersion: 0 });
    await waitForNodes(container, 4);

    const mathNode = container.querySelector('[data-node-id="math"]')!;
    fireEvent.dblClick(mathNode);
    await waitFor(() => {
      expect(screen.getByText("回到全景")).toBeInTheDocument();
    });

    // 折叠 math
    const expandBtn = mathNode.querySelector(".expand-btn")!;
    fireEvent.click(expandBtn);
    await waitFor(() => {
      expect(container.querySelector('[data-node-id="math-fraction"]')).toBeNull();
    });

    // 模拟导入
    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithImportedChildUnderMath());
    rerender(
      <KnowledgeMap
        userId="test-user"
        apiGetMapFn={mockApiGetMap}
        mapVersion={1}
      />
    );

    await waitFor(() => {
      expect(screen.getByText("回到全景")).toBeInTheDocument();
    });

    // 视图未崩：无错误覆盖层
    expect(screen.queryByText(/加载知识地图失败/)).not.toBeInTheDocument();
    // focus 根节点 math 仍正常渲染
    expect(container.querySelector('[data-node-id="math"]')).toBeTruthy();
  });

  it("导入到折叠焦点节点后点回到全景，全树视图下 math 仍折叠，展开后可见导入节点", async () => {
    // 与 A6 "粘贴后 focus 保持，点回到全景可正常清除 focus" 场景对齐：
    // 退出 focus 后折叠状态保持（INV-5），需展开 math 才能看到导入节点。
    const { container, rerender } = renderMap({ mapVersion: 0 });
    await waitForNodes(container, 4);

    const mathNode = container.querySelector('[data-node-id="math"]')!;
    fireEvent.dblClick(mathNode);
    await waitFor(() => {
      expect(screen.getByText("回到全景")).toBeInTheDocument();
    });

    // 折叠 math
    const expandBtn = mathNode.querySelector(".expand-btn")!;
    fireEvent.click(expandBtn);
    await waitFor(() => {
      expect(container.querySelector('[data-node-id="math-fraction"]')).toBeNull();
    });

    // 模拟导入
    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithImportedChildUnderMath());
    rerender(
      <KnowledgeMap
        userId="test-user"
        apiGetMapFn={mockApiGetMap}
        mapVersion={1}
      />
    );

    await waitFor(() => {
      expect(screen.getByText("回到全景")).toBeInTheDocument();
    });

    // focus 保持
    expect(screen.getByText("回到全景")).toBeInTheDocument();

    // 点回到全景退出 focus → 全树渲染
    fireEvent.click(screen.getByText("回到全景"));
    await waitFor(() => {
      expect(screen.queryByText("回到全景")).not.toBeInTheDocument();
    });

    // 全树视图下 math 仍折叠（INV-5：折叠状态不因退出 focus 而丢）
    expect(container.querySelector('[data-node-id="math-fraction"]')).toBeNull();
    expect(container.querySelector('[data-node-id="math-imported"]')).toBeNull();

    // 展开 math 后，全树视图下看到 math-imported
    const mathNodeAfterExit = container.querySelector('[data-node-id="math"]')!;
    const expandBtnAfterExit = mathNodeAfterExit.querySelector(".expand-btn")!;
    fireEvent.click(expandBtnAfterExit);
    await waitFor(() => {
      expect(container.querySelector('[data-node-id="math-imported"]')).toBeTruthy();
    });
  });
});
