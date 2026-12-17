/**
 * 交叉功能测试 R8a — 真实数据规模 map 后 KnowledgeMap render 不崩
 *
 * 守护不变式：INV-4a（render 不抛错、不卡死、组件可挂载、可交互）
 * 层级：FE（进全量）
 * 优先级：P1
 *
 * 这是 R8 拆出的"render 不崩"部分（jsdom 可测）。jsdom 测不了真 FPS / 内存 / GC，
 * 那部分由半自动化脚本覆盖。本测试只守护：把大 map data（200 节点、多层嵌套、
 * 部分带 html_files）喂给 KnowledgeMap 后，组件 render 不抛未捕获异常、不挂死、
 * 可挂载可交互。
 *
 * "不挂死"判定：用 vitest 超时守护——render / rerender 超过 10s 视为卡死。
 * 真流畅度（FPS、内存峰值）由半自动化脚本覆盖，注释里标明 jsdom 只测"不抛错不挂死"。
 *
 * 大 map data 合成策略：写 makeLargeMapData(nodeCount) 生成 N 节点 FullMapData，
 * 多层嵌套（模拟真实 211 节点规模），部分带 html_files。自包含、不依赖 backend fixture。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import "@testing-library/jest-dom";
import React, { useState, useCallback } from "react";
import { KnowledgeMap } from "./KnowledgeMap.js";
import type { FullMapData } from "../../services/api/index.js";

// --- Large map data generator ----------------------------------------------

/**
 * 合成大 map data：生成 nodeCount 个节点的多层嵌套 FullMapData。
 *
 * 结构：root → N 个一级科目 → 每个科目下 2 层子节点（每层 branching 个）。
 * 总节点数 ≈ nodeCount。部分叶子带 html_files（has_html=true）。
 * id 格式遵守 node-id 约束（/^[a-z][a-z0-9]*(-[a-z][a-z0-9]*)*$/），用 kebab-case 拼接。
 */
function makeLargeMapData(nodeCount = 200): FullMapData {
  const nodes: FullMapData["nodes"] = {};
  const topChildren: { id: string; label: string; ref: string }[] = [];

  // root 自身不进 nodes，只在 children 里列出一级科目
  // 一级科目数：估算让总节点数接近 nodeCount
  // 每个科目下：科目 → 章节(3) → 小节(3) → 叶子(2) ≈ 1+3+9+18 ≈ 31 节点/科目
  // nodeCount=200 → 约 7 个科目
  const perSubject = 31;
  const subjectCount = Math.max(1, Math.ceil(nodeCount / perSubject));

  const subjectNames = [
    "math", "physics", "chemistry", "biology",
    "history", "geography", "literature", "english",
    "computer", "art", "music", "philosophy",
  ];

  for (let s = 0; s < subjectCount; s++) {
    const subjectId = subjectNames[s % subjectNames.length] + (s >= subjectNames.length ? `-s${s}` : "");
    const subjectLabel = `科目${s + 1}`;
    topChildren.push({ id: subjectId, label: subjectLabel, ref: `nodes/${subjectId}/node.json` });

    // 科目节点
    const chapterIds: string[] = [];
    const chapterCount = 3;
    for (let c = 0; c < chapterCount; c++) {
      const chapterId = `${subjectId}-ch${c + 1}`;
      chapterIds.push(chapterId);
      const sectionIds: string[] = [];
      const sectionCount = 3;
      for (let se = 0; se < sectionCount; se++) {
        const sectionId = `${chapterId}-se${se + 1}`;
        sectionIds.push(sectionId);
        const leafIds: string[] = [];
        const leafCount = 2;
        for (let l = 0; l < leafCount; l++) {
          const leafId = `${sectionId}-l${l + 1}`;
          leafIds.push(leafId);
          // 每隔一个叶子带 html_files，模拟真实分布
          const hasHtml = (s + c + se + l) % 2 === 0;
          nodes[leafId] = {
            id: leafId,
            label: `叶子${l + 1}`,
            parent: sectionId,
            children: [],
            level: "general",
            tags: [],
            status: hasHtml ? "mastered" : "unvisited",
            relations: [],
            node_type: "knowledge",
            html_files: hasHtml ? [`${leafId}.html`] : [],
            has_html: hasHtml,
            ...(hasHtml ? { html_file: `${leafId}.html` } : {}),
            guidance: null,
            _version: 1,
          };
        }
        nodes[sectionId] = {
          id: sectionId,
          label: `小节${se + 1}`,
          parent: chapterId,
          children: leafIds,
          level: "general",
          tags: [],
          status: "unvisited",
          relations: [],
          node_type: "knowledge",
          html_files: [],
          has_html: false,
          guidance: null,
          _version: 1,
        };
      }
      nodes[chapterId] = {
        id: chapterId,
        label: `章节${c + 1}`,
        parent: subjectId,
        children: sectionIds,
        level: "general",
        tags: [],
        status: "unvisited",
        relations: [],
        node_type: "knowledge",
        html_files: [],
        has_html: false,
        guidance: null,
        _version: 1,
      };
    }
    nodes[subjectId] = {
      id: subjectId,
      label: subjectLabel,
      parent: "root",
      children: chapterIds,
      level: "general",
      tags: [],
      status: "unvisited",
      relations: [],
      node_type: "knowledge",
      html_files: [],
      has_html: false,
      guidance: null,
      _version: 1,
    };
  }

  return {
    id: "root",
    _version: 1,
    _migration_failed: false,
    label: "知识地图",
    children: topChildren,
    nodes,
  };
}

let mockApiGetMap: ReturnType<typeof vi.fn>;

// Mock SVG layout APIs that jsdom doesn't support (copied from E1 / KnowledgeMap.test.tsx)
beforeEach(() => {
  localStorage.clear();
  mockApiGetMap = vi.fn().mockResolvedValue(makeLargeMapData(200));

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
        return (this as unknown as Event).changedTouches;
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

// Helper: wait for D3 rendering to complete after data loads.
// 大 map render 在 jsdom 下比小 map 慢，给宽超时（10s）。超过则视为"挂死"。
async function waitForNodes(container: HTMLElement, minCount: number) {
  await waitFor(() => {
    const nodes = container.querySelectorAll(".node");
    expect(nodes.length).toBeGreaterThanOrEqual(minCount);
  }, { timeout: 10000 });
}

/**
 * Test wrapper that mimics Layout's handleMapUpdate → mapRefreshKey+1 → mapVersion path.
 * 复用自 E1：父组件持有 mapVersion state，triggerAgentMapUpdate 递增触发 loadData 重建。
 */
interface AgentRefreshWrapperProps {
  onReady: (triggerAgentMapUpdate: () => void) => void;
}

function AgentRefreshWrapper({ onReady }: AgentRefreshWrapperProps) {
  const [mapVersion, setMapVersion] = useState(0);
  const handleMapUpdate = useCallback(() => {
    setMapVersion((k) => k + 1);
  }, []);

  React.useEffect(() => {
    onReady(handleMapUpdate);
  }, [handleMapUpdate, onReady]);

  return (
    <KnowledgeMap
      userId="test-user"
      apiGetMapFn={mockApiGetMap}
      mapVersion={mapVersion}
    />
  );
}

function renderWithAgentPath(): {
  container: HTMLElement;
  triggerAgentMapUpdate: () => void;
} {
  let trigger: (() => void) | null = null;
  const onReady = (fn: () => void) => { trigger = fn; };
  const { container } = render(<AgentRefreshWrapper onReady={onReady} />);
  if (!trigger) throw new Error("AgentRefreshWrapper did not call onReady");
  return { container, triggerAgentMapUpdate: trigger };
}

// =============================================================================
// R8a: 真实数据规模 map render 不崩（INV-4a jsdom 可测部分）
// =============================================================================

describe("R8a: 真实数据规模 map render 不崩 (INV-4a)", () => {
  // 注：jsdom 下大 map render 的"卡死"只能用超时守护（render > 10s 视为挂死）。
  // 真 FPS / 内存峰值 / GC 压力由半自动化脚本覆盖，本测试不涉及。

  it("200 节点大 map render — 不抛未捕获异常，组件挂载成功", async () => {
    // 守护：大 map data 喂给 KnowledgeMap 后 render 不抛错、组件挂载（有 .node 元素）
    const { container } = renderWithAgentPath();
    await waitForNodes(container, 1);

    // 断言 render 不崩：至少有节点渲染出来
    expect(container.querySelectorAll(".node").length).toBeGreaterThan(0);
    // 无错误覆盖层（组件崩了会抛 React error，被 act 捕获）
    expect(container.querySelector("[data-error]")).toBeNull();
  }, 15000);

  it("200 节点大 map render — 节点数量符合预期规模", async () => {
    // 守护：buildTree 正常工作，大 map 的多层嵌套被完整建出
    const { container } = renderWithAgentPath();
    // 200 节点 map：科目(7) × 章节(3) × 小节(3) × 叶子(2) + 章节小节本身 ≈ 200+
    // d3 会渲染根 + 所有可见节点（默认展开）
    await waitForNodes(container, 100);

    const nodeCount = container.querySelectorAll(".node").length;
    expect(nodeCount).toBeGreaterThan(100);
  }, 15000);

  it("大 map render 后刷新（rerender 改 mapVersion）— 刷新后仍 render 不崩", async () => {
    // 守护：大 map render 后触发一次 loadData 重建（agent onMapUpdate 路径），不崩
    const { container, triggerAgentMapUpdate } = renderWithAgentPath();
    await waitForNodes(container, 50);

    // 触发刷新：mapVersion+1，apiGetMapFn 再次返回大 map
    mockApiGetMap.mockResolvedValueOnce(makeLargeMapData(200));
    act(() => {
      triggerAgentMapUpdate();
    });

    // 刷新后仍 render 不崩
    await waitForNodes(container, 50);
    expect(container.querySelectorAll(".node").length).toBeGreaterThan(0);
  }, 15000);

  it("大 map + 双击设 focus — focus 模式 render 不崩", async () => {
    // 守护：大 map 下双击某节点设 focus，focus 模式 render 不崩
    const { container } = renderWithAgentPath();
    await waitForNodes(container, 50);

    // 取一个叶子节点的 id（保证存在）
    const nodeElements = container.querySelectorAll("[data-node-id]");
    expect(nodeElements.length).toBeGreaterThan(0);
    // 找一个非根节点设 focus
    let target: Element | null = null;
    nodeElements.forEach((el) => {
      const id = el.getAttribute("data-node-id") ?? "";
      // 选一个 chapter 节点（id 含 -ch），避免选到根
      if (!target && id.includes("-ch")) target = el;
    });
    if (!target) target = nodeElements[0];

    fireEvent.dblClick(target);

    // focus 模式 render 不崩：回到全景按钮出现（证明 focus 生效），无异常
    await waitFor(() => {
      expect(screen.getByText("回到全景")).toBeInTheDocument();
    }, { timeout: 10000 });

    // 退出 focus 也不崩
    const resetBtn = screen.getByText("回到全景");
    fireEvent.click(resetBtn);
    await waitFor(() => {
      expect(screen.queryByText("回到全景")).not.toBeInTheDocument();
    }, { timeout: 10000 });
  }, 20000);

  it("大 map + 折叠/展开大子树 — 不崩", async () => {
    // 守护：大 map 下折叠一个大子树（点 .expand-btn），再展开，render 不崩
    const { container } = renderWithAgentPath();
    await waitForNodes(container, 50);

    // 找第一个 expand-btn（+号按钮），点它折叠
    const expandBtns = container.querySelectorAll(".expand-btn");
    expect(expandBtns.length).toBeGreaterThan(0);

    // 折叠第一个有 children 的节点
    const btn = expandBtns[0];
    fireEvent.click(btn);

    // 折叠后 render 不崩：节点数应减少（被折叠的子树隐藏），但仍 > 0
    await waitFor(() => {
      const after = container.querySelectorAll(".node").length;
      expect(after).toBeGreaterThan(0);
    }, { timeout: 10000 });

    // 再点同一个按钮展开
    fireEvent.click(btn);

    // 展开后 render 不崩：节点数恢复
    await waitFor(() => {
      const after = container.querySelectorAll(".node").length;
      expect(after).toBeGreaterThan(0);
    }, { timeout: 10000 });
  }, 20000);
});
