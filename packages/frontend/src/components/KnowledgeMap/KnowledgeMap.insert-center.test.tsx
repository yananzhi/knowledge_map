/**
 * Insert 新节点居中保证可见（见 plan/tmp/2026-09-06-insert-node-centering.md）。
 *
 * 场景：父节点子节点过多时，新 Insert 的子节点排在屏幕窗口之外；
 * 要求 Insert 后新节点居中（从而保证在窗口内）。
 * 边界：父节点被折叠时，新节点根本不会渲染——Insert 应先展开父节点。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, fireEvent, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import { KnowledgeMap } from "./KnowledgeMap.js";
import type { FullMapData } from "../../services/api/index.js";
import { DeviceContext } from "../../contexts/DeviceContext.js";

// --- Mocks ------------------------------------------------------------------

const mocks = vi.hoisted(() => ({
  apiGetMap: vi.fn(),
  apiAddNode: vi.fn().mockResolvedValue({ ok: true }),
  apiRenameNode: vi.fn().mockResolvedValue({ ok: true, nodeId: "new-node" }),
  apiBatchDeleteNodes: vi.fn().mockResolvedValue({ ok: true, explicit_count: 0, cascade_count: 0, commit_hash: null }),
  beginInlineEdit: vi.fn(),
}));

vi.mock("../../services/api/index.js", () => ({
  apiGetMap: mocks.apiGetMap,
  apiAddNode: mocks.apiAddNode,
  apiRenameNode: mocks.apiRenameNode,
  apiBatchDeleteNodes: mocks.apiBatchDeleteNodes,
  generateTempNodeId: (existing: Set<string>) => {
    let id = "new-node";
    let s = 98;
    while (existing.has(id)) { id = `new-node-${String.fromCharCode(s++)}`; }
    return id;
  },
}));

vi.mock("./inline-edit.js", () => ({
  beginInlineEdit: mocks.beginInlineEdit.mockImplementation(() => {
    return { foreignObject: null, end: () => {} };
  }),
}));

// --- Fixtures ---------------------------------------------------------------

const SVG_W = 800;
const SVG_H = 600;

function nodeEntry(id: string, parent: string, label?: string) {
  return {
    id, label: label ?? id, parent, children: [] as string[],
    level: "general", tags: [], status: "unvisited", relations: [],
    node_type: "knowledge", html_files: [], has_html: false, guidance: null, _version: 1,
  };
}

/** math 下挂 6 个子节点——模拟"子节点过多"，新节点会被排到可视区外。 */
function makeCrowdedMapData(): FullMapData {
  const childIds = ["c1", "c2", "c3", "c4", "c5", "c6"];
  const nodes: Record<string, ReturnType<typeof nodeEntry> & { children: string[] }> = {
    math: { ...nodeEntry("math", "root", "数学"), children: [...childIds] },
  };
  for (const id of childIds) nodes[id] = { ...nodeEntry(id, "math"), children: [] };
  return {
    id: "root", _version: 1, _migration_failed: false, label: "知识地图",
    children: [{ id: "math", label: "数学", ref: "nodes/math/node.json" }],
    nodes: nodes as FullMapData["nodes"],
  };
}

function makeCrowdedMapDataWithNewNode(): FullMapData {
  const base = makeCrowdedMapData();
  const nodes = { ...base.nodes } as Record<string, { children: string[] } & Record<string, unknown>>;
  nodes.math = { ...nodes.math, children: [...(nodes.math.children as string[]), "new-node"] };
  nodes["new-node"] = { ...nodeEntry("new-node", "math", "新节点"), children: [] } as never;
  return { ...base, nodes: nodes as FullMapData["nodes"] };
}

/** 三层结构 root→a→b：用于验证"折叠祖先"场景（只展开直接父节点不够）。 */
function makeTriMap(): FullMapData {
  const nodes = {
    a: { ...nodeEntry("a", "root", "A"), children: ["b"] },
    b: { ...nodeEntry("b", "a", "B"), children: [] },
  };
  return {
    id: "root", _version: 1, _migration_failed: false, label: "知识地图",
    children: [{ id: "a", label: "A", ref: "nodes/a/node.json" }],
    nodes: nodes as unknown as FullMapData["nodes"],
  };
}

function makeTriMapWithNewNodeUnderB(): FullMapData {
  const base = makeTriMap();
  const nodes = { ...base.nodes } as Record<string, { children: string[] } & Record<string, unknown>>;
  nodes.b = { ...nodes.b, children: [...(nodes.b.children as string[]), "new-node"] };
  nodes["new-node"] = { ...nodeEntry("new-node", "b", "新节点"), children: [] } as never;
  return { ...base, nodes: nodes as FullMapData["nodes"] };
}

// --- Setup ------------------------------------------------------------------

beforeEach(() => {
  mocks.apiGetMap.mockResolvedValue(makeCrowdedMapData());
  mocks.apiAddNode.mockClear();
  mocks.apiAddNode.mockResolvedValue({ ok: true });
  mocks.beginInlineEdit.mockClear();

  Element.prototype.getBoundingClientRect = vi.fn().mockReturnValue({
    x: 0, y: 0, width: SVG_W, height: SVG_H, top: 0, right: SVG_W, bottom: SVG_H, left: 0,
  });
  Object.defineProperty(SVGSVGElement.prototype, "clientWidth", { get: () => SVG_W, configurable: true });
  Object.defineProperty(SVGSVGElement.prototype, "clientHeight", { get: () => SVG_H, configurable: true });
  Object.defineProperty(SVGSVGElement.prototype, "viewBox", { get: () => ({ baseVal: { x: 0, y: 0, width: SVG_W, height: SVG_H } }), configurable: true });
  Object.defineProperty(SVGElement.prototype, "width", { get: () => ({ baseVal: { value: SVG_W } }), configurable: true });
  Object.defineProperty(SVGElement.prototype, "height", { get: () => ({ baseVal: { value: SVG_H } }), configurable: true });
  Object.defineProperty(UIEvent.prototype, "view", { get() { return window; }, configurable: true });
  localStorage.clear();
});

afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

function fireInsert() {
  fireEvent(document, new KeyboardEvent("keydown", { key: "Insert", bubbles: true }));
}

function MapWrapper({ selectedNodeId, onNodeSelect }: { selectedNodeId: string | null; onNodeSelect?: (id: string | null) => void }) {
  return (
    <DeviceContext.Provider value={{ isMobile: false, deviceType: "desktop" } as never}>
      <KnowledgeMap
        userId="test-user"
        apiGetMapFn={mocks.apiGetMap}
        selectedNodeId={selectedNodeId}
        onNodeSelect={onNodeSelect}
      />
    </DeviceContext.Provider>
  );
}

async function waitForNodes(container: HTMLElement, n: number) {
  await waitFor(() => {
    expect(container.querySelectorAll(".node").length).toBeGreaterThanOrEqual(n);
  }, { timeout: 3000 });
}

/** 预设的用户视图（非默认值），并等待 initialZoom 从 localStorage 恢复。
 *  注：此前这里写“默认分支在 jsdom 下不生效是测试环境特异问题”，已证伪——
 *  是 `usePersistedState` 把 null 默认写成字符串 "null" 的真产品 bug（initialZoom
 *  读到 truthy "null" → JSON.parse 得 null → `.x` 抛错被吞 → 默认视图永不生效，
 *  生产与测试同病）。修后默认分支在 jsdom 与浏览器行为一致。
 *  与 B2 测试一样走 stored 路径即可覆盖“用户已缩放/平移”的维度。 */
const STORED_ZOOM = { x: 100, y: 50, k: 1.5 };
const STORED_TRANSFORM = "translate(100,50) scale(1.5)";

function presetUserZoom() {
  localStorage.setItem(
    "knowledge-world:map:test-user:zoomTransform",
    JSON.stringify(STORED_ZOOM),
  );
}

/** 等待 initialZoom 生效，避免与后续居中断言竞态。 */
async function waitForInitialZoom(container: HTMLElement) {
  await waitFor(() => {
    expect(container.querySelector("svg > g")!.getAttribute("transform")).toBe(STORED_TRANSFORM);
  }, { timeout: 3000 });
}

function parseTranslate(transform: string | null): [number, number] {
  const m = transform?.match(/translate\(([^,]+),([^)]+)\)/);
  if (!m) throw new Error(`no translate in transform: ${transform}`);
  return [parseFloat(m[1]), parseFloat(m[2])];
}

function parseScale(transform: string | null): number {
  const m = transform?.match(/scale\(([^)]+)\)/);
  if (!m) throw new Error(`no scale in transform: ${transform}`);
  return parseFloat(m[1]);
}

/** 断言视图已居中到指定节点：g.transform == translate(w/2-nx, h/2-ny) scale(1)。 */
async function waitForCenteredOn(container: HTMLElement, nodeId: string) {
  const nodeEl = await waitFor(() => {
    const el = container.querySelector(`[data-node-id="${nodeId}"]`);
    expect(el).toBeTruthy();
    return el!;
  }, { timeout: 3000 });
  const [nx, ny] = parseTranslate(nodeEl.getAttribute("transform"));
  const expectedTx = SVG_W / 2 - nx;
  const expectedTy = SVG_H / 2 - ny;
  await waitFor(() => {
    const g = container.querySelector("svg > g")!;
    const t = g.getAttribute("transform");
    const [tx, ty] = parseTranslate(t);
    expect(tx).toBeCloseTo(expectedTx, 3);
    expect(ty).toBeCloseTo(expectedTy, 3);
    // 居中同时把缩放归一到 scale=1，保证编辑器内文字可读
    expect(parseScale(t)).toBeCloseTo(1, 3);
  }, { timeout: 5000 });
}

// --- Tests ------------------------------------------------------------------

describe("Insert 新节点居中保证可见", () => {
  it("多子节点父上 Insert：视图居中到新节点", async () => {
    presetUserZoom();
    mocks.apiGetMap.mockResolvedValueOnce(makeCrowdedMapData())
      .mockResolvedValueOnce(makeCrowdedMapDataWithNewNode());
    const { container } = render(<MapWrapper selectedNodeId="math" />);
    await waitForNodes(container, 7);
    await waitForInitialZoom(container);

    fireInsert();
    await vi.waitFor(() => expect(mocks.apiAddNode).toHaveBeenCalled(), { timeout: 3000 });

    await waitForCenteredOn(container, "new-node");
    await vi.waitFor(() => expect(mocks.beginInlineEdit).toHaveBeenCalled(), { timeout: 3000 });
  });

  it("折叠的父节点上 Insert：父节点展开，新节点可见并进入编辑", async () => {
    presetUserZoom();
    mocks.apiGetMap.mockResolvedValueOnce(makeCrowdedMapData())
      .mockResolvedValueOnce(makeCrowdedMapDataWithNewNode());
    const { container } = render(<MapWrapper selectedNodeId="math" />);
    await waitForNodes(container, 7);
    await waitForInitialZoom(container);

    // 折叠 math：子节点从 DOM 移除
    fireEvent.click(container.querySelector('[data-node-id="math"] .expand-btn')!);
    await waitFor(() => {
      expect(container.querySelector('[data-node-id="c1"]')).toBeNull();
    }, { timeout: 3000 });
    // 等折叠状态持久化到 localStorage（loadData 从此处恢复）
    await waitFor(() => {
      expect(localStorage.getItem("knowledge-world:map:test-user:collapsedNodeIds")).toContain("math");
    }, { timeout: 3000 });

    fireInsert();
    await vi.waitFor(() => expect(mocks.apiAddNode).toHaveBeenCalled(), { timeout: 3000 });

    // 新节点必须渲染出来（父节点已被展开），而不是藏在 _children 里
    await waitFor(() => {
      expect(container.querySelector('[data-node-id="new-node"]')).toBeTruthy();
    }, { timeout: 5000 });
    await vi.waitFor(() => expect(mocks.beginInlineEdit).toHaveBeenCalled(), { timeout: 3000 });
  });

  it("用户已缩小+平移后 Insert：视图仍居中到新节点", async () => {
    // 与用例 1 不同的初态：缩小到 0.5 且大幅偏移，验证居中覆盖任意旧视图
    localStorage.setItem(
      "knowledge-world:map:test-user:zoomTransform",
      JSON.stringify({ x: -200, y: 300, k: 0.5 }),
    );
    mocks.apiGetMap.mockResolvedValueOnce(makeCrowdedMapData())
      .mockResolvedValueOnce(makeCrowdedMapDataWithNewNode());
    const { container } = render(<MapWrapper selectedNodeId="math" />);
    await waitForNodes(container, 7);
    await waitFor(() => {
      expect(container.querySelector("svg > g")!.getAttribute("transform")).toBe("translate(-200,300) scale(0.5)");
    }, { timeout: 3000 });

    fireInsert();
    await vi.waitFor(() => expect(mocks.apiAddNode).toHaveBeenCalled(), { timeout: 3000 });

    await waitForCenteredOn(container, "new-node");
  });

  it("折叠祖先上 Insert：祖先链展开，新节点可见（只展开直接父节点不够）", async () => {
    // root→a→b，折叠 a（b 藏进 _children）。在 b 上 Insert 时新节点同样藏在
    // _children 里——必须把 a（含整条祖先链）从 collapsedNodeIds 移除。
    presetUserZoom();
    mocks.apiGetMap.mockResolvedValueOnce(makeTriMap())
      .mockResolvedValue(makeTriMapWithNewNodeUnderB());
    const { container } = render(<MapWrapper selectedNodeId="b" />);
    await waitFor(() => {
      expect(container.querySelector('[data-node-id="b"]')).toBeTruthy();
    }, { timeout: 3000 });
    await waitForInitialZoom(container);

    fireEvent.click(container.querySelector('[data-node-id="a"] .expand-btn')!);
    await waitFor(() => {
      expect(localStorage.getItem("knowledge-world:map:test-user:collapsedNodeIds")).toContain("a");
    }, { timeout: 3000 });
    await waitFor(() => {
      expect(container.querySelector('[data-node-id="b"]')).toBeNull();
    }, { timeout: 3000 });

    fireInsert();
    await vi.waitFor(() => expect(mocks.apiAddNode).toHaveBeenCalled(), { timeout: 3000 });

    await waitFor(() => {
      expect(container.querySelector('[data-node-id="new-node"]')).toBeTruthy();
    }, { timeout: 5000 });
    await vi.waitFor(() => expect(mocks.beginInlineEdit).toHaveBeenCalled(), { timeout: 3000 });
  });

  it("持久化折叠状态损坏（非数组 JSON）：Insert 不崩，新节点仍可见", async () => {
    presetUserZoom();
    mocks.apiGetMap.mockResolvedValueOnce(makeCrowdedMapData())
      .mockResolvedValue(makeCrowdedMapDataWithNewNode());
    const { container } = render(<MapWrapper selectedNodeId="math" />);
    await waitForNodes(container, 7);
    await waitForInitialZoom(container);

    fireEvent.click(container.querySelector('[data-node-id="math"] .expand-btn')!);
    await waitFor(() => {
      expect(localStorage.getItem("knowledge-world:map:test-user:collapsedNodeIds")).toContain("math");
    }, { timeout: 3000 });
    // 折叠后把持久化值写坏（state 里仍是 ["math"]，与 loadData 读到的不一致）
    localStorage.setItem("knowledge-world:map:test-user:collapsedNodeIds", "123");

    fireInsert();
    await vi.waitFor(() => expect(mocks.apiAddNode).toHaveBeenCalled(), { timeout: 3000 });

    await waitFor(() => {
      expect(container.querySelector('[data-node-id="new-node"]')).toBeTruthy();
    }, { timeout: 5000 });
  });

  it("apiAddNode 失败：不展开折叠父节点（fold 状态不被副作用污染）", async () => {
    presetUserZoom();
    mocks.apiGetMap.mockResolvedValueOnce(makeCrowdedMapData())
      .mockResolvedValue(makeCrowdedMapDataWithNewNode());
    mocks.apiAddNode.mockRejectedValueOnce(new Error("boom"));
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { container } = render(<MapWrapper selectedNodeId="math" />);
      await waitForNodes(container, 7);
      await waitForInitialZoom(container);

      fireEvent.click(container.querySelector('[data-node-id="math"] .expand-btn')!);
      await waitFor(() => {
        expect(localStorage.getItem("knowledge-world:map:test-user:collapsedNodeIds")).toContain("math");
      }, { timeout: 3000 });

      fireInsert();
      await vi.waitFor(() => expect(mocks.apiAddNode).toHaveBeenCalled(), { timeout: 3000 });
      await new Promise((r) => setTimeout(r, 500));
      expect(localStorage.getItem("knowledge-world:map:test-user:collapsedNodeIds")).toContain("math");
    } finally {
      errSpy.mockRestore();
    }
  });

  it("快速连按两次 Insert：第二次被忽略（同一 temp id 不重复创建）", async () => {
    presetUserZoom();
    mocks.apiGetMap.mockResolvedValueOnce(makeCrowdedMapData())
      .mockResolvedValue(makeCrowdedMapDataWithNewNode());
    let resolveAdd!: (v: { ok: boolean }) => void;
    mocks.apiAddNode.mockImplementationOnce(() => new Promise<{ ok: boolean }>((r) => { resolveAdd = r; }));
    const { container } = render(<MapWrapper selectedNodeId="math" />);
    await waitForNodes(container, 7);
    await waitForInitialZoom(container);

    fireInsert();
    fireInsert();
    resolveAdd({ ok: true });
    await vi.waitFor(() => expect(mocks.beginInlineEdit).toHaveBeenCalled(), { timeout: 5000 });
    expect(mocks.apiAddNode).toHaveBeenCalledTimes(1);
  });

  it("失败后重试 Insert：守卫已释放，重试正常进行", async () => {
    presetUserZoom();
    mocks.apiGetMap.mockResolvedValueOnce(makeCrowdedMapData())
      .mockResolvedValue(makeCrowdedMapDataWithNewNode());
    mocks.apiAddNode.mockRejectedValueOnce(new Error("boom"));
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { container } = render(<MapWrapper selectedNodeId="math" />);
      await waitForNodes(container, 7);
      await waitForInitialZoom(container);

      fireInsert();
      await vi.waitFor(() => expect(mocks.apiAddNode).toHaveBeenCalledTimes(1), { timeout: 3000 });
      await new Promise((r) => setTimeout(r, 300)); // 等 catch+finally 落定
      fireInsert();
      await vi.waitFor(() => expect(mocks.apiAddNode).toHaveBeenCalledTimes(2), { timeout: 3000 });
      await vi.waitFor(() => expect(mocks.beginInlineEdit).toHaveBeenCalled(), { timeout: 5000 });
    } finally {
      errSpy.mockRestore();
    }
  });

  it("onNodeSelect 监听抛错：temp 节点 label 不被永久隐藏", async () => {
    presetUserZoom();
    mocks.apiGetMap.mockResolvedValueOnce(makeCrowdedMapData())
      .mockResolvedValue(makeCrowdedMapDataWithNewNode());
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { container } = render(
        <MapWrapper selectedNodeId="math" onNodeSelect={() => { throw new Error("listener boom"); }} />,
      );
      await waitForNodes(container, 7);
      await waitForInitialZoom(container);

      fireInsert();
      await vi.waitFor(() => expect(mocks.apiAddNode).toHaveBeenCalled(), { timeout: 3000 });
      await waitFor(() => {
        expect(container.querySelector('[data-node-id="new-node"]')).toBeTruthy();
      }, { timeout: 5000 });
      // editing 守卫泄漏时 label 会永久 display:none（且无编辑器）——必须恢复可见
      await waitFor(() => {
        const labels = container.querySelectorAll('[data-node-id="new-node"] .node-label');
        expect(labels.length).toBeGreaterThan(0);
        labels.forEach((el) => {
          expect((el as SVGElement).style.display).not.toBe("none");
        });
      }, { timeout: 5000 });
    } finally {
      errSpy.mockRestore();
    }
  });

  it("焦点视图下 Insert：视图最终居中到新节点（不被 focus 回跳抢走）", async () => {
    presetUserZoom();
    localStorage.setItem("knowledge-world:map:test-user:focusNodeId", JSON.stringify("math"));
    mocks.apiGetMap.mockResolvedValueOnce(makeCrowdedMapData())
      .mockResolvedValue(makeCrowdedMapDataWithNewNode());
    const { container } = render(<MapWrapper selectedNodeId="math" />);
    await waitFor(() => {
      expect(container.querySelector('[data-node-id="c1"]')).toBeTruthy();
    }, { timeout: 3000 });
    await waitForInitialZoom(container);

    fireInsert();
    await vi.waitFor(() => expect(mocks.apiAddNode).toHaveBeenCalled(), { timeout: 3000 });
    const nodeEl = await waitFor(() => {
      const el = container.querySelector('[data-node-id="new-node"]');
      expect(el).toBeTruthy();
      return el!;
    }, { timeout: 5000 });
    const m = nodeEl.getAttribute("transform")!.match(/translate\(([^,]+),([^)]+)\)/)!;
    const expectedTx = SVG_W / 2 - parseFloat(m[1]);
    const expectedTy = SVG_H / 2 - parseFloat(m[2]);
    // 等 focus 缩放（50ms）+ 过渡（500ms）+ 确认居中（700ms）全部落定再断言终态
    await new Promise((r) => setTimeout(r, 1500));
    const t = container.querySelector("svg > g")!.getAttribute("transform")!;
    const tm = t.match(/translate\(([^,]+),([^)]+)\)/)!;
    expect(parseFloat(tm[1])).toBeCloseTo(expectedTx, 0);
    expect(parseFloat(tm[2])).toBeCloseTo(expectedTy, 0);
  });

  it("后端返回 stale 数据（新节点缺失）：居中放弃时打 warn，不静默不卡死", async () => {
    presetUserZoom();
    mocks.apiGetMap.mockResolvedValueOnce(makeCrowdedMapData())
      .mockResolvedValue(makeCrowdedMapData());
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { container } = render(<MapWrapper selectedNodeId="math" />);
      await waitForNodes(container, 7);
      await waitForInitialZoom(container);

      fireInsert();
      await vi.waitFor(() => expect(mocks.apiAddNode).toHaveBeenCalled(), { timeout: 3000 });
      await vi.waitFor(() => {
        const calls = warnSpy.mock.calls.map((c) => String(c[0]));
        expect(calls.some((s) => s.includes("new-node") || s.includes("center"))).toBe(true);
      }, { timeout: 8000 });
    } finally {
      warnSpy.mockRestore();
    }
  });
});
