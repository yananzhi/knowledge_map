/**
 * P2-2a 跨图粘贴路由：复制 → 切图 → 粘贴打开跨图传输预览。
 *
 * - 剪贴板带 sourceMapId 并落 sessionStorage（切图重载后仍在）；
 * - 异图粘贴走 onCrossMapPaste（Layout 接 TransferModal），不调同图 clone/move；
 * - 同图/V0 走原路径零变化。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import { KnowledgeMap } from "./KnowledgeMap.js";
import type { FullMapData } from "../../services/api/index.js";
import { DeviceContext } from "../../contexts/DeviceContext.js";
import { clipboardStorageKey } from "./tree-utils.js";

const mocks = vi.hoisted(() => {
  return {
    apiGetMap: vi.fn().mockResolvedValue(undefined),
    apiMoveNode: vi.fn().mockResolvedValue({ ok: true }),
    apiCloneNode: vi.fn().mockResolvedValue({ ok: true, id_map: {}, cloned_count: 1, html_count: 0 }),
    apiUpdateNodeStatus: vi.fn().mockResolvedValue({ ok: true }),
    getCurrentMapId: vi.fn().mockReturnValue(null),
  };
});

vi.mock("../../services/api/index.js", () => ({
  apiGetMap: mocks.apiGetMap,
  apiMoveNode: mocks.apiMoveNode,
  apiCloneNode: mocks.apiCloneNode,
  apiUpdateNodeStatus: mocks.apiUpdateNodeStatus,
}));

vi.mock("../../services/map-scope.js", () => ({
  getCurrentMapId: mocks.getCurrentMapId,
  registerMapSwitchGuard: vi.fn(),
}));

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
      math: { id: "math", label: "数学", parent: "root", children: [], level: "general", tags: [], status: "unvisited", relations: [], node_type: "knowledge", html_files: [], has_html: false, guidance: null, _version: 1 },
      english: { id: "english", label: "英语", parent: "root", children: [], level: "general", tags: [], status: "unvisited", relations: [], node_type: "knowledge", html_files: [], has_html: false, guidance: null, _version: 1 },
    },
  };
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  mocks.apiGetMap.mockReset();
  mocks.apiGetMap.mockResolvedValue(makeMapData());
  mocks.apiMoveNode.mockReset();
  mocks.apiMoveNode.mockResolvedValue({ ok: true });
  mocks.apiCloneNode.mockReset();
  mocks.apiCloneNode.mockResolvedValue({ ok: true, id_map: {}, cloned_count: 1, html_count: 0 });
  mocks.apiUpdateNodeStatus.mockReset();
  mocks.getCurrentMapId.mockReset();
  mocks.getCurrentMapId.mockReturnValue(null);

  Element.prototype.getBoundingClientRect = vi.fn().mockReturnValue({
    x: 0, y: 0, width: 800, height: 600, top: 0, right: 800, bottom: 600, left: 0,
  });
  Object.defineProperty(SVGSVGElement.prototype, "clientWidth", { get: () => 800, configurable: true });
  Object.defineProperty(SVGSVGElement.prototype, "clientHeight", { get: () => 600, configurable: true });
  Object.defineProperty(SVGSVGElement.prototype, "viewBox", {
    get: () => ({ baseVal: { x: 0, y: 0, width: 800, height: 600 } }),
    configurable: true,
  });
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

async function waitForNodes(container: HTMLElement, minCount: number) {
  await waitFor(() => {
    expect(container.querySelectorAll(".node").length).toBeGreaterThanOrEqual(minCount);
  }, { timeout: 3000 });
}

describe("P2-2a 跨图粘贴路由", () => {
  it("复制时记住来源图（sessionStorage）", async () => {
    mocks.getCurrentMapId.mockReturnValue("map-a");
    const { container } = render(
      <DeviceContext.Provider value="desktop">
        <KnowledgeMap
          userId="test-user"
          apiGetMapFn={mocks.apiGetMap}
          editMode
          selectedNodeIds={new Set(["english"])}
          selectedNodeId="english"
          onSelectedNodesChange={vi.fn()}
        />
      </DeviceContext.Provider>,
    );
    await waitForNodes(container, 2);
    fireEvent.click(screen.getByText(/复制/));
    await waitFor(() => {
      const raw = sessionStorage.getItem(clipboardStorageKey("test-user"));
      expect(raw).toBeTruthy();
      expect(JSON.parse(raw as string)).toEqual({
        mode: "copy",
        nodeIds: ["english"],
        sourceMapId: "map-a",
      });
    });
  });

  it("异图粘贴走 onCrossMapPaste，不调同图 clone", async () => {
    sessionStorage.setItem(
      clipboardStorageKey("test-user"),
      JSON.stringify({ mode: "copy", nodeIds: ["english"], sourceMapId: "map-a" }),
    );
    mocks.getCurrentMapId.mockReturnValue("map-b");
    const onCrossMapPaste = vi.fn();
    const { container } = render(
      <DeviceContext.Provider value="desktop">
        <KnowledgeMap
          userId="test-user"
          apiGetMapFn={mocks.apiGetMap}
          editMode
          selectedNodeIds={new Set(["math"])}
          selectedNodeId="math"
          onSelectedNodesChange={vi.fn()}
          onCrossMapPaste={onCrossMapPaste}
        />
      </DeviceContext.Provider>,
    );
    await waitForNodes(container, 2);
    fireEvent.click(screen.getByText(/粘贴/));
    await waitFor(() => {
      expect(onCrossMapPaste).toHaveBeenCalledTimes(1);
    });
    expect(onCrossMapPaste).toHaveBeenCalledWith(
      { mode: "copy", nodeIds: ["english"], sourceMapId: "map-a" },
      "math",
    );
    expect(mocks.apiCloneNode).not.toHaveBeenCalled();
    expect(mocks.apiMoveNode).not.toHaveBeenCalled();
  });

  it("同图粘贴走原路径（apiCloneNode），不触发跨图回调", async () => {
    sessionStorage.setItem(
      clipboardStorageKey("test-user"),
      JSON.stringify({ mode: "copy", nodeIds: ["english"], sourceMapId: "map-b" }),
    );
    mocks.getCurrentMapId.mockReturnValue("map-b");
    const onCrossMapPaste = vi.fn();
    const { container } = render(
      <DeviceContext.Provider value="desktop">
        <KnowledgeMap
          userId="test-user"
          apiGetMapFn={mocks.apiGetMap}
          editMode
          selectedNodeIds={new Set(["math"])}
          selectedNodeId="math"
          onSelectedNodesChange={vi.fn()}
          onCrossMapPaste={onCrossMapPaste}
        />
      </DeviceContext.Provider>,
    );
    await waitForNodes(container, 2);
    fireEvent.click(screen.getByText(/粘贴/));
    await waitFor(() => {
      expect(mocks.apiCloneNode).toHaveBeenCalled();
    });
    expect(onCrossMapPaste).not.toHaveBeenCalled();
  });

  it("V0（无 mapId）走原路径：sourceMapId 记 null", async () => {    mocks.getCurrentMapId.mockReturnValue(null);
    const { container } = render(
      <DeviceContext.Provider value="desktop">
        <KnowledgeMap
          userId="test-user"
          apiGetMapFn={mocks.apiGetMap}
          editMode
          selectedNodeIds={new Set(["english"])}
          selectedNodeId="math"
          onSelectedNodesChange={vi.fn()}
        />
      </DeviceContext.Provider>,
    );
    await waitForNodes(container, 2);
    fireEvent.click(screen.getByText(/复制/));
    fireEvent.click(screen.getByText(/粘贴/));
    await waitFor(() => {
      expect(mocks.apiCloneNode).toHaveBeenCalled();
    });
    const raw = sessionStorage.getItem(clipboardStorageKey("test-user"));
    expect(JSON.parse(raw as string).sourceMapId).toBeNull();
  });

  it("V1 退出编辑保留存储剪贴板（切图后可粘贴）", async () => {
    mocks.getCurrentMapId.mockReturnValue("map-a");
    const { container } = render(
      <DeviceContext.Provider value="desktop">
        <KnowledgeMap
          userId="test-user"
          apiGetMapFn={mocks.apiGetMap}
          editMode
          selectedNodeIds={new Set(["english"])}
          selectedNodeId="english"
          onSelectedNodesChange={vi.fn()}
          onExitEditMode={vi.fn()}
        />
      </DeviceContext.Provider>,
    );
    await waitForNodes(container, 2);
    fireEvent.click(screen.getByText(/复制/));
    await waitFor(() => {
      expect(sessionStorage.getItem(clipboardStorageKey("test-user"))).toBeTruthy();
    });
    fireEvent.click(screen.getByText(/退出编辑/));
    await waitFor(() => {
      const raw = sessionStorage.getItem(clipboardStorageKey("test-user"));
      expect(JSON.parse(raw as string)).toEqual({
        mode: "copy",
        nodeIds: ["english"],
        sourceMapId: "map-a",
      });
    });
  });

  it("V0 退出编辑清空剪贴板（旧行为）", async () => {
    mocks.getCurrentMapId.mockReturnValue(null);
    const { container } = render(
      <DeviceContext.Provider value="desktop">
        <KnowledgeMap
          userId="test-user"
          apiGetMapFn={mocks.apiGetMap}
          editMode
          selectedNodeIds={new Set(["english"])}
          selectedNodeId="english"
          onSelectedNodesChange={vi.fn()}
          onExitEditMode={vi.fn()}
        />
      </DeviceContext.Provider>,
    );
    await waitForNodes(container, 2);
    fireEvent.click(screen.getByText(/复制/));
    await waitFor(() => {
      expect(sessionStorage.getItem(clipboardStorageKey("test-user"))).toBeTruthy();
    });
    fireEvent.click(screen.getByText(/退出编辑/));
    await waitFor(() => {
      expect(sessionStorage.getItem(clipboardStorageKey("test-user"))).toBeNull();
    });
  });
});
