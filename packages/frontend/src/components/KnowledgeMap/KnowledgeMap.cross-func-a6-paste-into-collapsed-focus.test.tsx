/**
 * 交叉功能测试 A6 — 粘贴到折叠的焦点节点下，新节点不可见但已存在 (守护 INV-3 / INV-5)
 *
 * 背景：
 * 用户在焦点模式下，把焦点节点折叠了，然后粘贴（clone/move）一个节点到焦点
 * 节点下。新节点会写入后端数据并经 loadData() 重建进 treeData，但因为焦点节点
 * 处于折叠态（children 被藏进 _children），D3 用 `d3.hierarchy(treeData, d => d.children)`
 * 只遍历 children，折叠节点的子树不渲染 —— 新节点不可见。用户以为粘贴失败/丢失。
 *
 * 守护的不变式：
 * - INV-3（视图状态指向有效节点）：粘贴后 focusNodeId 仍指向焦点节点（节点未删，
 *   不应被自愈清理），"回到全景"按钮保持显示。
 * - INV-5（刷新不破坏本地视图状态）：粘贴触发 loadData() 重建 treeData，重建时
 *   从 localStorage 恢复 collapsedNodeIds —— 焦点节点的折叠状态应保持，不被刷新清掉。
 *
 * 探查结论（写测试时已确认）：
 * - handlePaste (KnowledgeMap.tsx line 527) 调 apiCloneNode/apiMoveNode 后调 loadData()。
 * - loadData (line 395) 重建 tree 后，从 localStorage 恢复 collapsedNodeIds (line 404-411)。
 * - 折叠把 children 藏进 _children (line 788-790)；D3 hierarchy 只遍历 children (line 653)。
 * - 折叠焦点节点自身不被阻止 (line 782-787 注释明确)：折叠它只藏子树，effectiveRoot
 *   = focusNode 的路由不受影响。
 * - 焦点模式下 effectiveRoot = focusNode (line 660-672)，只渲染焦点子树。
 *
 * 因此 A6 的正确行为：
 * 1. 粘贴到折叠焦点节点下 → 新节点进数据（apiCloneNode/apiMoveNode 被调用），
 *    loadData 重建后新节点在 fullMapDataRef 中存在。
 * 2. 焦点节点折叠状态保持（INV-5）—— 新节点不可见是"折叠"的正确语义，不是 bug。
 * 3. focus 保持指向焦点节点（INV-3）—— 节点未删，不应被自愈清。
 * 4. 展开焦点节点后，新节点变为可见 —— 证明"节点没丢，只是被折叠藏起来了"。
 *
 * 这是用户感知层守护：展开后节点可见，证明粘贴成功；若展开后仍不可见，才是 bug。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import "@testing-library/jest-dom";
import * as d3 from "d3";
import React from "react";
import { KnowledgeMap } from "./KnowledgeMap.js";
import type { FullMapData } from "../../services/api/index.js";

// --- Mock API module ---
// apiGetMap is overridden by the apiGetMapFn prop at runtime (KnowledgeMap.tsx line 316),
// but apiMoveNode / apiCloneNode / apiUpdateNodeStatus are imported directly and must be
// mocked here so handlePaste doesn't hit the network.
// vi.hoisted ensures the fns exist before vi.mock's factory runs (vi.mock is hoisted).
const mocks = vi.hoisted(() => {
  return {
    apiGetMap: vi.fn().mockResolvedValue(undefined),
    apiMoveNode: vi.fn().mockResolvedValue({ ok: true }),
    apiCloneNode: vi.fn().mockResolvedValue({ ok: true, id_map: {}, cloned_count: 1, html_count: 0 }),
    apiUpdateNodeStatus: vi.fn().mockResolvedValue({ ok: true }),
  };
});

vi.mock("../../services/api/index.js", () => ({
  apiGetMap: mocks.apiGetMap,
  apiMoveNode: mocks.apiMoveNode,
  apiCloneNode: mocks.apiCloneNode,
  apiUpdateNodeStatus: mocks.apiUpdateNodeStatus,
}));

const mockApiGetMap = mocks.apiGetMap;
const mockApiMoveNode = mocks.apiMoveNode;
const mockApiCloneNode = mocks.apiCloneNode;
const mockApiUpdateNodeStatus = mocks.apiUpdateNodeStatus;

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
 * 模拟 copy 粘贴后：english 被 clone 到 math 下，新节点 id = "english-clone"。
 * math 的 children 增加 english-clone。math 仍存在（折叠状态由 localStorage 恢复，不在 data 里）。
 */
function makeMapDataWithCloneUnderMath(): FullMapData {
  const full = makeMapData();
  const nodes = { ...full.nodes };
  nodes.math = { ...nodes.math, children: [...nodes.math.children, "english-clone"] };
  nodes["english-clone"] = {
    id: "english-clone",
    label: "英语",
    parent: "math",
    children: [],
    level: "general",
    tags: [],
    status: "need_review",
    relations: [],
    node_type: "knowledge",
    html_files: [],
    has_html: false,
    guidance: null,
    _version: 1,
  };
  return { ...full, nodes };
}

/**
 * 模拟 cut 粘贴后：en-words 从 english 移到 math 下（parent 变，ID 不变）。
 * english 的 children 移除 en-words；math 的 children 增加 en-words。
 */
function makeMapDataWithWordsMovedToMath(): FullMapData {
  const full = makeMapData();
  const nodes = { ...full.nodes };
  nodes["en-words"] = { ...nodes["en-words"], parent: "math" };
  nodes.english = { ...nodes.english, children: [] };
  nodes.math = { ...nodes.math, children: [...nodes.math.children, "en-words"] };
  return { ...full, nodes };
}

// --- Mock SVG layout APIs (copied from cross-func-view-state-self-heal) ---

beforeEach(() => {
  localStorage.clear();

  // Per-test API return values (reset, since vi.mock fns persist across tests)
  mockApiGetMap.mockReset();
  mockApiGetMap.mockResolvedValue(makeMapData());
  mockApiMoveNode.mockReset();
  mockApiMoveNode.mockResolvedValue({ ok: true });
  mockApiCloneNode.mockReset();
  mockApiCloneNode.mockResolvedValue({
    ok: true,
    id_map: { english: "english-clone" },
    cloned_count: 1,
    html_count: 0,
  });
  mockApiUpdateNodeStatus.mockReset();
  mockApiUpdateNodeStatus.mockResolvedValue({ ok: true });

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
  // Ensure DOM is fully unmounted between tests — without this, the previous
  // test's KnowledgeMap (with its D3 render loop + pending timers) bleeds into
  // the next test, pushing render/loadData past the waitFor timeout under
  // Node v20 + jsdom CPU contention.
  cleanup();
});

// Helper: wait for D3 rendering to complete after data loads
async function waitForNodes(container: HTMLElement, minCount: number) {
  await waitFor(() => {
    const nodes = container.querySelectorAll(".node");
    expect(nodes.length).toBeGreaterThanOrEqual(minCount);
  }, { timeout: 3000 });
}

interface RenderOpts {
  selectedNodeIds?: Set<string>;
  selectedNodeId?: string | null;
  editMode?: boolean;
  mapVersion?: number;
}

// Helper: render KnowledgeMap in edit mode with mock API
function renderMap(opts: RenderOpts = {}) {
  return render(
    <KnowledgeMap
      userId="test-user"
      apiGetMapFn={mockApiGetMap}
      editMode={opts.editMode ?? true}
      selectedNodeIds={opts.selectedNodeIds ?? new Set<string>()}
      selectedNodeId={opts.selectedNodeId ?? null}
      onSelectedNodesChange={vi.fn()}
      mapVersion={opts.mapVersion ?? 0}
    />
  );
}

// =============================================================================
// A6: 粘贴到折叠的焦点节点下，新节点不可见但已存在 (INV-3 / INV-5)
// =============================================================================

describe("A6: 粘贴到折叠的焦点节点下，新节点不可见但已存在 (INV-3/5)", () => {
  it("copy 粘贴到折叠的焦点节点下 — apiCloneNode 被调用，新节点进数据，焦点节点折叠保持", async () => {
    // 关键约束：node 的 dblclick handler 在 editMode 下 return（KnowledgeMap.tsx line 1029），
    // 不设 focus。所以必须先在非 editMode 下双击设 focus，再切到 editMode 做复制粘贴。
    const { container, rerender } = renderMap({
      editMode: false,
      mapVersion: 0,
    });
    await waitForNodes(container, 4);

    // 1. 非 editMode 下双击 math 设为 focus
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

    // 3. 切到 editMode，选中源节点 english（焦点子树外，但 clipboard 是纯 state，
    //    不依赖源节点可见性）+ 选中粘贴目标 math
    rerender(
      <KnowledgeMap
        userId="test-user"
        apiGetMapFn={mockApiGetMap}
        editMode={true}
        selectedNodeIds={new Set(["english"])}
        selectedNodeId="math"
        onSelectedNodesChange={vi.fn()}
        mapVersion={0}
      />
    );

    // 4. Ctrl+C 复制 english
    fireEvent.keyDown(document, { key: "c", ctrlKey: true });

    // 5. Ctrl+V 粘贴到 math（selectedNodeId="math"）
    //    loadData 会被 handlePaste 触发，下一次 fetch 返回含 english-clone 的新 data
    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithCloneUnderMath());
    mockApiCloneNode.mockResolvedValueOnce({
      ok: true,
      id_map: { english: "english-clone" },
      cloned_count: 1,
      html_count: 0,
    });
    fireEvent.keyDown(document, { key: "v", ctrlKey: true });

    // 6. 断言：apiCloneNode 被调用（粘贴确实发生，新节点进了后端数据）
    await waitFor(() => {
      expect(mockApiCloneNode).toHaveBeenCalledWith(
        "test-user",
        "english",
        "math"
      );
    });

    // 7. 断言（INV-5）：刷新后焦点节点 math 仍处于折叠状态
    //    loadData 重建 tree 时从 localStorage 恢复 collapsedNodeIds。
    //    math-fraction 仍不可见（折叠藏了整个子树，含新粘贴的 english-clone）
    await waitFor(() => {
      expect(container.querySelector('[data-node-id="math-fraction"]')).toBeNull();
      expect(container.querySelector('[data-node-id="english-clone"]')).toBeNull();
    });

    // 8. 断言（INV-3）：focus 仍指向 math（节点未删，不应被自愈清）
    expect(screen.getByText("回到全景")).toBeInTheDocument();

    // 9. 断言：新节点 english-clone 已在数据中（loadData 拉到了含它的 data）
    //    通过展开 math 后 english-clone 变可见来证明它确实进了 treeData。
    //    Wait for the post-paste D3 render to settle (expand button shows "+"
    //    = collapsed) before re-querying the live DOM node to click — D3
    //    rebuilds nodes rather than mutating them, so a node captured before
    //    the re-render may be detached. See cut test for the same pattern.
    await waitFor(() => {
      const mathEl = container.querySelector('[data-node-id="math"]');
      expect(mathEl).toBeTruthy();
      expect(mathEl!.querySelector(".expand-btn text")?.textContent).toBe("+");
    });
    const mathNodeAfterPaste = container.querySelector('[data-node-id="math"]')!;
    const expandBtnAfterPaste = mathNodeAfterPaste.querySelector(".expand-btn")!;
    fireEvent.click(expandBtnAfterPaste);
    await waitFor(() => {
      // 展开后，math 的子节点（含新粘贴的 english-clone）都变可见
      expect(container.querySelector('[data-node-id="english-clone"]')).toBeTruthy();
      expect(container.querySelector('[data-node-id="math-fraction"]')).toBeTruthy();
    });
  });

  it("cut 粘贴到折叠的焦点节点下 — apiMoveNode 被调用，移动的节点不可见但已在数据中", async () => {
    const { container, rerender } = renderMap({
      editMode: false,
      mapVersion: 0,
    });
    await waitForNodes(container, 4);

    // 1. 非 editMode 下双击 math 设 focus
    const mathNode = container.querySelector('[data-node-id="math"]')!;
    fireEvent.dblClick(mathNode);
    await waitFor(() => {
      expect(screen.getByText("回到全景")).toBeInTheDocument();
    });

    // 2. 折叠 math
    const expandBtn = mathNode.querySelector(".expand-btn")!;
    fireEvent.click(expandBtn);
    await waitFor(() => {
      expect(container.querySelector('[data-node-id="math-fraction"]')).toBeNull();
    });

    // 3. 切到 editMode，选中源节点 en-words + 粘贴目标 math
    rerender(
      <KnowledgeMap
        userId="test-user"
        apiGetMapFn={mockApiGetMap}
        editMode={true}
        selectedNodeIds={new Set(["en-words"])}
        selectedNodeId="math"
        onSelectedNodesChange={vi.fn()}
        mapVersion={0}
      />
    );

    // 4. Ctrl+X 剪切 en-words
    fireEvent.keyDown(document, { key: "x", ctrlKey: true });

    // 5. Ctrl+V 粘贴到 math
    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithWordsMovedToMath());
    fireEvent.keyDown(document, { key: "v", ctrlKey: true });

    // 6. 断言：apiMoveNode 被调用（en-words 移到 math 下）
    await waitFor(() => {
      expect(mockApiMoveNode).toHaveBeenCalledWith(
        "test-user",
        "en-words",
        "math"
      );
    });

    // 7. 断言（INV-5）：刷新后 math 仍折叠，en-words 不可见（在折叠子树里）
    await waitFor(() => {
      expect(container.querySelector('[data-node-id="en-words"]')).toBeNull();
    });

    // 8. 断言（INV-3）：focus 保持
    expect(screen.getByText("回到全景")).toBeInTheDocument();

    // 9. 展开 math 后 en-words 可见 —— 证明节点没丢，只是被折叠藏起来了
    // After cut+paste, loadData() triggers setTreeData → D3 re-renders the whole
    // SVG in a useEffect. The expand button captured before that re-render may
    // be detached from the live DOM by the time we click it (D3 rebuilds nodes
    // rather than mutating them). Wait for the post-paste D3 render to settle
    // — the expand button text reflects the collapsed state ("+"), and once
    // the tree is stable we re-query the math node + its button from the live
    // DOM before clicking. Without this, under Node v20 + jsdom timing, the
    // click lands on a detached node and the expand never takes effect.
    await waitFor(() => {
      const mathEl = container.querySelector('[data-node-id="math"]');
      expect(mathEl).toBeTruthy();
      const btnText = mathEl!.querySelector(".expand-btn text")?.textContent;
      // "+" = collapsed (the state we expect after paste into a collapsed node)
      expect(btnText).toBe("+");
    });
    const mathNodeAfterPaste = container.querySelector('[data-node-id="math"]')!;
    const expandBtnAfterPaste = mathNodeAfterPaste.querySelector(".expand-btn")!;
    fireEvent.click(expandBtnAfterPaste);
    await waitFor(() => {
      expect(container.querySelector('[data-node-id="en-words"]')).toBeTruthy();
    });
  });

  it("粘贴后视图不崩 — 无错误覆盖层，focus 子树根节点正常渲染", async () => {
    const { container, rerender } = renderMap({
      editMode: false,
      mapVersion: 0,
    });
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

    rerender(
      <KnowledgeMap
        userId="test-user"
        apiGetMapFn={mockApiGetMap}
        editMode={true}
        selectedNodeIds={new Set(["english"])}
        selectedNodeId="math"
        onSelectedNodesChange={vi.fn()}
        mapVersion={0}
      />
    );

    fireEvent.keyDown(document, { key: "c", ctrlKey: true });
    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithCloneUnderMath());
    fireEvent.keyDown(document, { key: "v", ctrlKey: true });

    await waitFor(() => {
      expect(mockApiCloneNode).toHaveBeenCalled();
    });

    // 视图未崩：无错误覆盖层
    expect(screen.queryByText(/加载知识地图失败/)).not.toBeInTheDocument();
    // focus 根节点 math 仍正常渲染
    expect(container.querySelector('[data-node-id="math"]')).toBeTruthy();
  });

  it("粘贴后 focus 保持，点回到全景可正常清除 focus 并在全树视图看到新节点", async () => {
    const { container, rerender } = renderMap({
      editMode: false,
      mapVersion: 0,
    });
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

    rerender(
      <KnowledgeMap
        userId="test-user"
        apiGetMapFn={mockApiGetMap}
        editMode={true}
        selectedNodeIds={new Set(["english"])}
        selectedNodeId="math"
        onSelectedNodesChange={vi.fn()}
        mapVersion={0}
      />
    );

    fireEvent.keyDown(document, { key: "c", ctrlKey: true });
    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithCloneUnderMath());
    fireEvent.keyDown(document, { key: "v", ctrlKey: true });

    await waitFor(() => {
      expect(mockApiCloneNode).toHaveBeenCalled();
    });

    // focus 保持
    expect(screen.getByText("回到全景")).toBeInTheDocument();

    // 点回到全景退出 focus → 全树渲染
    // 注意：退出 focus 后，math 仍折叠（collapsedNodeIds 持久化），
    // english-clone 仍不可见。需展开 math 才能看到。这验证折叠状态跨 focus 切换保持。
    fireEvent.click(screen.getByText("回到全景"));
    await waitFor(() => {
      expect(screen.queryByText("回到全景")).not.toBeInTheDocument();
    });

    // 全树视图下 math 仍折叠（INV-5：折叠状态不因退出 focus 而丢）
    expect(container.querySelector('[data-node-id="math-fraction"]')).toBeNull();
    expect(container.querySelector('[data-node-id="english-clone"]')).toBeNull();

    // 展开 math 后，全树视图下看到 english-clone
    const mathNodeAfterExit = container.querySelector('[data-node-id="math"]')!;
    const expandBtnAfterExit = mathNodeAfterExit.querySelector(".expand-btn")!;
    fireEvent.click(expandBtnAfterExit);
    await waitFor(() => {
      expect(container.querySelector('[data-node-id="english-clone"]')).toBeTruthy();
    });
  });
});
