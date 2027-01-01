/**
 * useLayoutState 计划导入收尾（子任务 2）正交用例 L13–L17。
 *
 * 直接驱动真实 hook（不 mock 中间环节）：`handleImportComplete(result)` 是
 * 「导入弹窗 → 地图刷新 → 跳计划面板 → 报数」这条链路的唯一收口点。
 *
 * 为什么单测这一层：ImportModal 只管"导"，导完去哪、说什么由 Layout 决定；
 * 少了这层，计划导进来了却没人带用户去看，等于白导。
 * 用 `renderHook` 而不是渲染整套 Layout：本用例只关心 hook 的状态转移，
 * 拖进 KnowledgeMap/ChatPanel 等重型子组件既慢又会引入无关噪声。
 *
 * 用例矩阵见 plan/tmp/2026-09-26-plan-import-frontend-orthogonal.md §3.2。
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act, cleanup, screen } from "@testing-library/react";
import React from "react";
import { useLayoutState } from "./useLayoutState.js";
import { AppDialogHost } from "../AppDialog/index.js";
import { DeviceContext } from "../../contexts/DeviceContext.js";
import { DeploymentModeContext } from "../../contexts/DeploymentModeContext.js";
import type { PlanForkResult } from "@knowledge-world/shared";

vi.mock("../../services/api/index.js", () => ({
  // 只 mock 外部边界：useLayoutState 用到的这些 api 全部给"无害的解析值"，
  // 本用例关心的是 handleImportComplete 的状态转移，不是这些副作用
  apiBatchDeleteNodes: vi.fn().mockResolvedValue(undefined),
  apiExportSubtree: vi.fn().mockResolvedValue({}),
  apiExportFullMap: vi.fn().mockResolvedValue({}),
  apiRevertToCommit: vi.fn().mockResolvedValue({ success: true, warnings: [] }),
  apiListCommits: vi.fn().mockResolvedValue({ commits: [] }),
  apiGetNodeGuidance: vi.fn().mockResolvedValue({ words: [], is_fallback: true, node_label: "x", generated_at: "", generated_for: {} }),
  apiCheckGitStatus: vi.fn().mockResolvedValue({ gitAvailable: false }),
  apiSearchContent: vi.fn().mockResolvedValue([]),
  apiGetPageVersions: vi.fn().mockResolvedValue({}),
  apiGetViewState: vi.fn().mockResolvedValue({ viewState: {} }),
  apiPutViewState: vi.fn().mockImplementation(async () => ({ viewState: {} })),
  getDefaultBaseUrl: vi.fn().mockReturnValue(""),
  apiGetMapRevision: vi.fn().mockResolvedValue(0),
  apiGetMap: vi.fn().mockResolvedValue({ id: "root", label: "root", children: [], nodes: {} }),
}));

let alertSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  alertSpy = vi.spyOn(window, "alert");
});

afterEach(() => {
  cleanup();
  // 只还原 alert 这一个 spy：`vi.restoreAllMocks()` 会把上面 vi.mock 工厂里
  // vi.fn().mockResolvedValue(...) 的实现一并抹掉，导致第 2 个用例起所有 api 返回 undefined
  alertSpy.mockRestore();
});

function wrapper({ children }: { children: React.ReactNode }): React.ReactElement {
  return (
    <DeviceContext.Provider value="desktop">
      <DeploymentModeContext.Provider value="server">
        <AppDialogHost />
        {children}
      </DeploymentModeContext.Provider>
    </DeviceContext.Provider>
  );
}

function renderLayout() {
  return renderHook(() => useLayoutState({ onLogout: () => {} }), { wrapper });
}

/** 一次含页面计划的导入结果 */
function planResult(overrides: Partial<PlanForkResult> = {}): PlanForkResult {
  return {
    id_map: { "page-a": "page-a", "page-b": "page-b", "page-c": "page-c" },
    imported_count: 4,
    html_count: 2,
    root_labels: ["勾股定理"],
    kind: "plan-with-pages",
    plan_id: "plan-src",
    plan_goal: "学习勾股定理",
    container_id: "plan-plan-src",
    parent_fallback: false,
    dead_links: 1,
    renamed_pages: 2,
    ...overrides,
  };
}

describe("handleImportComplete：计划包收尾（L13–L17）", () => {
  it("L13 kind=plan-with-pages → 刷地图 + 开计划面板 + 按服务端实际数报数", () => {
    const { result } = renderLayout();
    const before = result.current.mapRefreshKey;

    act(() => { result.current.handleImportComplete(planResult()); });

    expect(result.current.mapRefreshKey).toBe(before + 1);
    expect(result.current.learningPlansOpen).toBe(true);
    expect(result.current.importModalOpen).toBe(false);
    expect(alertSpy).not.toHaveBeenCalled();
    const message = screen.getByTestId("app-dialog-message").textContent ?? "";
    expect(message).toContain("学习勾股定理");
    expect(message).toContain("3");   // 页面数 = id_map 条目数
    expect(message).toContain("2");   // 重命名数
    expect(message).toContain("1");   // 失链数
  });

  it("L14 kind=plan（纯计划包）→ 同样开计划面板，页面数为 0", () => {
    const { result } = renderLayout();

    act(() => {
      result.current.handleImportComplete(planResult({ kind: "plan", id_map: {}, dead_links: 4 }));
    });

    expect(result.current.learningPlansOpen).toBe(true);
    expect(screen.getByTestId("app-dialog-message").textContent ?? "").toContain("0 个页面");
  });

  it("L15 kind=subtree → 只刷地图，**不**开计划面板（零回归）", () => {
    const { result } = renderLayout();
    const before = result.current.mapRefreshKey;

    act(() => {
      result.current.handleImportComplete({
        id_map: { algebra: "algebra" }, imported_count: 1, html_count: 1, root_labels: ["代数"], kind: "subtree",
      });
    });

    expect(result.current.mapRefreshKey).toBe(before + 1);
    expect(result.current.learningPlansOpen).toBe(false);
    expect(screen.queryByTestId("app-dialog")).toBeNull();
  });

  it("L16 老结果（完全没有 kind 字段）→ 与子树同，零回归", () => {
    const { result } = renderLayout();

    act(() => {
      result.current.handleImportComplete({ id_map: {}, imported_count: 0, html_count: 0 });
    });

    expect(result.current.learningPlansOpen).toBe(false);
    expect(screen.queryByTestId("app-dialog")).toBeNull();
  });

  it("L16b 无参数调用（老调用点）→ 不炸，只刷地图", () => {
    const { result } = renderLayout();
    const before = result.current.mapRefreshKey;

    act(() => { result.current.handleImportComplete(); });

    expect(result.current.mapRefreshKey).toBe(before + 1);
    expect(result.current.learningPlansOpen).toBe(false);
    expect(screen.queryByTestId("app-dialog")).toBeNull();
  });

  it("L17 计数用服务端返回值而非预览值：renamed/dead 原样透传", () => {
    const { result } = renderLayout();

    act(() => {
      result.current.handleImportComplete(planResult({ renamed_pages: 7, dead_links: 9, id_map: { a: "a" } }));
    });

    const message = screen.getByTestId("app-dialog-message").textContent ?? "";
    expect(message).toContain("7");
    expect(message).toContain("9");
    expect(message).toContain("1 个页面");
  });

  it("L17b 计划包字段缺省（服务端没带计数）→ 用 0 兜底，不渲染 undefined", () => {
    const { result } = renderLayout();

    act(() => {
      result.current.handleImportComplete({ id_map: {}, imported_count: 1, html_count: 0, kind: "plan" });
    });

    const message = screen.getByTestId("app-dialog-message").textContent ?? "";
    expect(message).not.toContain("undefined");
    expect(message).not.toContain("NaN");
  });

  it("L18 kind=plan-with-pages 但 id_map 缺省 → 页面数按 0 兜底，不 NaN", () => {
    const { result } = renderLayout();

    act(() => {
      result.current.handleImportComplete({
        // id_map 是 ForkResult 的必填字段，但服务端异常/契约漂移时可能缺省
        imported_count: 1, html_count: 0, kind: "plan-with-pages",
      } as unknown as PlanForkResult);
    });

    expect(result.current.learningPlansOpen).toBe(true);
    const message = screen.getByTestId("app-dialog-message").textContent ?? "";
    expect(message).toContain("0 个页面");
    expect(message).not.toContain("NaN");
    expect(message).not.toContain("undefined");
  });

  it("L20 parent_fallback=true → 成功提示里额外告知「容器已挂到根」，不让用户以为挂到了自己选的地方", () => {
    const { result } = renderLayout();

    act(() => {
      result.current.handleImportComplete(planResult({ parent_fallback: true }));
    });

    const message = screen.getByTestId("app-dialog-message").textContent ?? "";
    expect(message).toContain("学习勾股定理");
    expect(message).toContain("父节点已不存在");
  });

  it("L20b parent_fallback=false/缺省 → 不多嘴（不要每次都吓用户一跳）", () => {
    const { result } = renderLayout();

    act(() => {
      result.current.handleImportComplete(planResult({ parent_fallback: false }));
    });

    expect(screen.getByTestId("app-dialog-message").textContent ?? "").not.toContain("父节点已不存在");
  });

  it("L19 未知 kind（大小写不符）→ 与 subtree 同，不跳计划面板（严格枚举）", () => {
    const { result } = renderLayout();
    const before = result.current.mapRefreshKey;

    act(() => {
      result.current.handleImportComplete({ id_map: {}, imported_count: 0, html_count: 0, kind: "Plan" as unknown as PlanForkResult["kind"] });
    });

    expect(result.current.mapRefreshKey).toBe(before + 1);
    expect(result.current.learningPlansOpen).toBe(false);
    expect(screen.queryByTestId("app-dialog")).toBeNull();
  });
});
