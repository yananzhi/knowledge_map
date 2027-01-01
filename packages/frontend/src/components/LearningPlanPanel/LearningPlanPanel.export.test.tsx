/**
 * LearningPlanPanel 计划导出（子任务 3）正交用例 F01–F16。
 *
 * 维度：菜单状态机 × 导出模式 × 文件名 × API 结果 × 卡片数 × 设备 × 竞态 × 事件传播。
 * 用例矩阵见 plan/tmp/2026-09-25-frontend-export-orthogonal.md §3。
 *
 * 接口模拟沿用 LearningPlanPanel.test.tsx 的 vi.mock 模式（只 mock 外部边界）。
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup, act } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import { LearningPlanPanel } from "./LearningPlanPanel.js";
import { AppDialogHost } from "../AppDialog/index.js";
import type { LearningPlan, LearningPlanSummary } from "@knowledge-world/shared";
import type { ExportPlanResult } from "../../services/api/learning-plan.js";

let isMobile = false;
let listResult: LearningPlanSummary[] = [];
let detailResults: Record<string, LearningPlan> = {};
let exportImpl: ((userId: string, planId: string, withPages: boolean) => Promise<ExportPlanResult>) | null = null;

const exportCalls: Array<{ userId: string; planId: string; withPages: boolean }> = [];
const detailCalls: string[] = [];

vi.mock("../../services/api/index.js", () => ({
  apiListLearningPlans: vi.fn(() => Promise.resolve(listResult)),
  apiGetLearningPlan: vi.fn((_userId: string, planId: string) => {
    detailCalls.push(planId);
    return Promise.resolve(detailResults[planId]);
  }),
  apiAdvanceLearningPlan: vi.fn(() => Promise.resolve({ plan: null, next: null })),
  apiExportLearningPlan: vi.fn((userId: string, planId: string, withPages: boolean) => {
    exportCalls.push({ userId, planId, withPages });
    if (exportImpl) return exportImpl(userId, planId, withPages);
    return Promise.resolve({ blob: new Blob(["zip-bytes"]), note: null, deadLinks: 0 });
  }),
  // This legacy suite covers the direct-download fallback path.
  apiPreviewLearningPlanExport: undefined,
}));

vi.mock("../../contexts/DeviceContext.js", () => ({
  useIsMobile: () => isMobile,
}));

vi.mock("../../services/config.js", () => ({
  getUserId: () => "testuser",
}));

// jsdom 不实现 URL.createObjectURL / revokeObjectURL，也不做真实下载。
const createObjectURLMock = vi.fn(() => "blob:mock-url");
const revokeObjectURLMock = vi.fn();
let anchorClickMock: ReturnType<typeof vi.fn>;
let alertSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  isMobile = false;
  listResult = [];
  detailResults = {};
  exportImpl = null;
  exportCalls.length = 0;
  detailCalls.length = 0;
  createObjectURLMock.mockClear();
  revokeObjectURLMock.mockClear();
  URL.createObjectURL = createObjectURLMock;
  URL.revokeObjectURL = revokeObjectURLMock;
  anchorClickMock = vi.fn();
  HTMLAnchorElement.prototype.click = anchorClickMock;
  alertSpy = vi.spyOn(window, "alert");
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function makeSummary(id: string): LearningPlanSummary {
  return {
    id,
    goal: `目标${id}`,
    goal_concept: "勾股定理",
    status: "active",
    created_at: "2026-09-25T00:00:00.000Z",
    updated_at: "2026-09-25T01:00:00.000Z",
    progress: { done_concepts: 1, total_concepts: 2 },
    next: null,
  };
}

function makeDetail(id: string): LearningPlan {
  return {
    _version: 1,
    id,
    goal: `目标${id}`,
    goal_concept: "勾股定理",
    status: "active",
    created_at: "2026-09-25T00:00:00.000Z",
    updated_at: "2026-09-25T01:00:00.000Z",
    overview: { purpose: "测量", status: "done" },
    prerequisites: [],
    concepts: [],
    applications: [],
    extensions: [],
  };
}

function renderPanel(): void {
  render(
    <>
      <AppDialogHost />
      <LearningPlanPanel open onClose={() => {}} mapVersion={0} />
    </>,
  );
}

/** 展开第一张卡片（顺带把详情拉回来，便于断言"菜单点击不影响展开态"） */
async function expandCard(planId: string): Promise<void> {
  detailResults[planId] = makeDetail(planId);
  fireEvent.click(screen.getByTestId(`plan-card-${planId}`));
  await waitFor(() => expect(detailCalls).toContain(planId));
}

/**
 * 面板打开后会自动展开最新的计划并拉取详情；等这次详情调用落定后再清空记录，
 * 否则菜单点击的「不得冒泡」断言会被迟到的自动展开请求污染（smoke 重负载下偶发）。
 */
async function waitForAutoExpandedDetail(planId: string): Promise<void> {
  await screen.findByTestId(`plan-card-${planId}`);
  await waitFor(() => expect(detailCalls).toContain(planId));
  detailCalls.length = 0;
}

describe("计划卡片「更多」菜单 · 开合状态机（F01–F05、F07）", () => {
  it("F01 初始状态不渲染任何菜单项", async () => {
    listResult = [makeSummary("p1")];
    renderPanel();
    await screen.findByTestId("plan-card-p1");

    expect(screen.queryByTestId("plan-export-p1")).toBeNull();
    expect(screen.queryByTestId("plan-export-pages-p1")).toBeNull();
  });

  it("F02 点 ⋯ → 菜单出现，两项文案为导出计划 / 导出计划（含页面）", async () => {
    listResult = [makeSummary("p1")];
    renderPanel();
    await screen.findByTestId("plan-card-p1");

    fireEvent.click(screen.getByTestId("plan-menu-p1"));

    expect(screen.getByTestId("plan-export-p1")).toHaveTextContent("导出计划");
    expect(screen.getByTestId("plan-export-pages-p1")).toHaveTextContent("导出计划（含页面）");
  });

  it("F03 再点 ⋯ → 菜单关闭（可反复开合）", async () => {
    listResult = [makeSummary("p1")];
    renderPanel();
    await screen.findByTestId("plan-card-p1");

    fireEvent.click(screen.getByTestId("plan-menu-p1"));
    expect(screen.getByTestId("plan-export-p1")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("plan-menu-p1"));
    expect(screen.queryByTestId("plan-export-p1")).toBeNull();

    fireEvent.click(screen.getByTestId("plan-menu-p1"));
    expect(screen.getByTestId("plan-export-p1")).toBeInTheDocument();
  });

  it("F04 点菜单外部 → 菜单关闭", async () => {
    listResult = [makeSummary("p1")];
    renderPanel();
    await screen.findByTestId("plan-card-p1");

    fireEvent.click(screen.getByTestId("plan-menu-p1"));
    expect(screen.getByTestId("plan-export-p1")).toBeInTheDocument();

    fireEvent.mouseDown(document.body);
    await waitFor(() => expect(screen.queryByTestId("plan-export-p1")).toBeNull());
  });

  it("F05 点 ⋯ 不会展开/收起卡片（不冒泡到卡片 onClick）", async () => {
    listResult = [makeSummary("p1")];
    renderPanel();
    await waitForAutoExpandedDetail("p1");

    fireEvent.click(screen.getByTestId("plan-menu-p1"));
    fireEvent.click(screen.getByTestId("plan-menu-p1"));

    expect(detailCalls).toEqual([]);
  });

  it("F02b 卡片处于展开态时菜单同样可开、可导出（不因展开而错位/失效）", async () => {
    listResult = [makeSummary("p1")];
    renderPanel();
    await screen.findByTestId("plan-card-p1");
    await expandCard("p1");

    fireEvent.click(screen.getByTestId("plan-menu-p1"));
    fireEvent.click(screen.getByTestId("plan-export-pages-p1"));

    await waitFor(() => expect(exportCalls).toHaveLength(1));
    expect(exportCalls[0]!.withPages).toBe(true);
    expect(downloadNameOfLastAnchor()).toBe("p1-plan-with-pages.zip");
  });

  it("F07 多张卡片：只有被点的那张菜单打开", async () => {
    listResult = [makeSummary("p1"), makeSummary("p2")];
    renderPanel();
    await screen.findByTestId("plan-card-p2");

    fireEvent.click(screen.getByTestId("plan-menu-p2"));

    expect(screen.getByTestId("plan-export-p2")).toBeInTheDocument();
    expect(screen.queryByTestId("plan-export-p1")).toBeNull();
  });
});

describe("两种下载模式（F06、F08–F13）", () => {
  it("F08 点「导出计划」→ apiExportLearningPlan(userId, planId, false)", async () => {
    listResult = [makeSummary("p1")];
    renderPanel();
    await screen.findByTestId("plan-card-p1");
    fireEvent.click(screen.getByTestId("plan-menu-p1"));

    fireEvent.click(screen.getByTestId("plan-export-p1"));

    await waitFor(() => expect(exportCalls).toHaveLength(1));
    expect(exportCalls[0]).toEqual({ userId: "testuser", planId: "p1", withPages: false });
  });

  it("F09 纯计划包下载文件名为 {planId}-plan.zip", async () => {
    listResult = [makeSummary("p1")];
    renderPanel();
    await screen.findByTestId("plan-card-p1");
    fireEvent.click(screen.getByTestId("plan-menu-p1"));
    fireEvent.click(screen.getByTestId("plan-export-p1"));

    await waitFor(() => expect(anchorClickMock).toHaveBeenCalled());
    expect(downloadNameOfLastAnchor()).toBe("p1-plan.zip");
  });

  it("F10 点「导出计划（含页面）」→ withPages=true", async () => {
    listResult = [makeSummary("p1")];
    renderPanel();
    await screen.findByTestId("plan-card-p1");
    fireEvent.click(screen.getByTestId("plan-menu-p1"));

    fireEvent.click(screen.getByTestId("plan-export-pages-p1"));

    await waitFor(() => expect(exportCalls).toHaveLength(1));
    expect(exportCalls[0]).toEqual({ userId: "testuser", planId: "p1", withPages: true });
  });

  it("F11 含页面包下载文件名为 {planId}-plan-with-pages.zip", async () => {
    listResult = [makeSummary("p1")];
    renderPanel();
    await screen.findByTestId("plan-card-p1");
    fireEvent.click(screen.getByTestId("plan-menu-p1"));
    fireEvent.click(screen.getByTestId("plan-export-pages-p1"));

    await waitFor(() => expect(anchorClickMock).toHaveBeenCalled());
    expect(downloadNameOfLastAnchor()).toBe("p1-plan-with-pages.zip");
  });

  it("F12 下载链路走 blob URL 且用后即回收，不留泄漏", async () => {
    listResult = [makeSummary("p1")];
    renderPanel();
    await screen.findByTestId("plan-card-p1");
    fireEvent.click(screen.getByTestId("plan-menu-p1"));
    fireEvent.click(screen.getByTestId("plan-export-p1"));

    await waitFor(() => expect(anchorClickMock).toHaveBeenCalled());
    expect(createObjectURLMock).toHaveBeenCalledTimes(1);
    expect(revokeObjectURLMock).toHaveBeenCalledWith("blob:mock-url");
    expect(downloadHrefOfLastAnchor()).toContain("blob:");
  });

  it("F13 导出成功后菜单自动关闭", async () => {
    listResult = [makeSummary("p1")];
    renderPanel();
    await screen.findByTestId("plan-card-p1");
    fireEvent.click(screen.getByTestId("plan-menu-p1"));
    fireEvent.click(screen.getByTestId("plan-export-p1"));

    await waitFor(() => expect(screen.queryByTestId("plan-export-p1")).toBeNull());
  });

  it("F06 点菜单项不展开/收起卡片", async () => {
    listResult = [makeSummary("p1")];
    renderPanel();
    await waitForAutoExpandedDetail("p1");
    fireEvent.click(screen.getByTestId("plan-menu-p1"));

    fireEvent.click(screen.getByTestId("plan-export-p1"));

    await waitFor(() => expect(exportCalls).toHaveLength(1));
    expect(detailCalls).toEqual([]);
  });
});

describe("失败与竞态（F14、F15）", () => {
  it("F14 导出失败 → 弹既有导出失败提示，且不产生下载", async () => {
    exportImpl = () => Promise.reject(new Error("boom"));
    listResult = [makeSummary("p1")];
    renderPanel();
    await screen.findByTestId("plan-card-p1");
    fireEvent.click(screen.getByTestId("plan-menu-p1"));

    fireEvent.click(screen.getByTestId("plan-export-p1"));

    const msg = await screen.findByTestId("app-dialog-message");
    expect(msg.textContent ?? "").toContain("导出失败");
    expect(alertSpy).not.toHaveBeenCalled();
    expect(createObjectURLMock).not.toHaveBeenCalled();
    expect(anchorClickMock).not.toHaveBeenCalled();
  });

  it("F15 导出进行中菜单项禁用，连点不会重复调接口", async () => {
    let release: ((result: ExportPlanResult) => void) | null = null;
    exportImpl = () => new Promise<ExportPlanResult>((resolve) => { release = resolve; });
    listResult = [makeSummary("p1")];
    renderPanel();
    await screen.findByTestId("plan-card-p1");
    fireEvent.click(screen.getByTestId("plan-menu-p1"));

    fireEvent.click(screen.getByTestId("plan-export-p1"));
    await waitFor(() => expect(exportCalls).toHaveLength(1));

    expect(screen.getByTestId("plan-export-p1")).toBeDisabled();
    expect(screen.getByTestId("plan-export-pages-p1")).toBeDisabled();

    fireEvent.click(screen.getByTestId("plan-export-p1"));
    fireEvent.click(screen.getByTestId("plan-export-pages-p1"));
    expect(exportCalls).toHaveLength(1);

    // 释放被挂起的请求：包在 act 里，避免 promise 续体里的 setState 触发 act 告警
    await act(async () => {
      release!({ blob: new Blob(["zip"]), note: null, deadLinks: 0 });
    });
    await waitFor(() => expect(anchorClickMock).toHaveBeenCalled());
  });
});

describe("设备无关性（F16）", () => {  it("F16 移动端菜单同样可开、可下载、文件名一致", async () => {
    isMobile = true;
    listResult = [makeSummary("p1")];
    renderPanel();
    await screen.findByTestId("plan-card-p1");

    fireEvent.click(screen.getByTestId("plan-menu-p1"));
    expect(screen.getByTestId("plan-export-pages-p1")).toHaveTextContent("导出计划（含页面）");

    fireEvent.click(screen.getByTestId("plan-export-pages-p1"));
    await waitFor(() => expect(anchorClickMock).toHaveBeenCalled());
    expect(downloadNameOfLastAnchor()).toBe("p1-plan-with-pages.zip");
    expect(exportCalls[0]!.withPages).toBe(true);
  });

  it("F16b 桌面端与移动端对同一操作产生完全一致的接口调用", async () => {
    listResult = [makeSummary("p1")];
    renderPanel();
    await screen.findByTestId("plan-card-p1");
    fireEvent.click(screen.getByTestId("plan-menu-p1"));
    fireEvent.click(screen.getByTestId("plan-export-p1"));
    await waitFor(() => expect(exportCalls).toHaveLength(1));
    const desktopCall = { ...exportCalls[0]! };
    cleanup();

    isMobile = true;
    exportCalls.length = 0;
    renderPanel();
    await screen.findByTestId("plan-card-p1");
    fireEvent.click(screen.getByTestId("plan-menu-p1"));
    fireEvent.click(screen.getByTestId("plan-export-p1"));
    await waitFor(() => expect(exportCalls).toHaveLength(1));

    expect(exportCalls[0]).toEqual(desktopCall);
  });
});

describe("评审补强：菜单状态复位与文件名安全（F19–F21）", () => {
  it("F19 关闭再打开面板不残留上次打开的菜单", async () => {
    listResult = [makeSummary("p1")];
    const { rerender } = render(<LearningPlanPanel open onClose={() => {}} mapVersion={0} />);
    await screen.findByTestId("plan-card-p1");
    fireEvent.click(screen.getByTestId("plan-menu-p1"));
    expect(screen.getByTestId("plan-export-p1")).toBeInTheDocument();

    rerender(<LearningPlanPanel open={false} onClose={() => {}} mapVersion={0} />);
    rerender(<LearningPlanPanel open onClose={() => {}} mapVersion={0} />);
    await screen.findByTestId("plan-card-p1");
    expect(screen.queryByTestId("plan-export-p1")).toBeNull();
  });

  it("F20 导出进行中打开的另一张卡菜单，不被该导出完成顺手关闭", async () => {
    let release: ((result: ExportPlanResult) => void) | null = null;
    exportImpl = () => new Promise<ExportPlanResult>((resolve) => { release = resolve; });
    listResult = [makeSummary("p1"), makeSummary("p2")];
    renderPanel();
    await screen.findByTestId("plan-card-p2");

    fireEvent.click(screen.getByTestId("plan-menu-p1"));
    fireEvent.click(screen.getByTestId("plan-export-p1"));
    await waitFor(() => expect(exportCalls).toHaveLength(1));

    // 导出 p1 在途时打开 p2 的菜单（⋯ 未禁用）
    fireEvent.click(screen.getByTestId("plan-menu-p2"));
    expect(screen.getByTestId("plan-export-p2")).toBeInTheDocument();

    await act(async () => {
      release!({ blob: new Blob(["zip"]), note: null, deadLinks: 0 });
    });
    await waitFor(() => expect(anchorClickMock).toHaveBeenCalled());
    // p2 的菜单属于它自己，不因 p1 导出完成而消失
    expect(screen.getByTestId("plan-export-p2")).toBeInTheDocument();
  });

  it("F21 planId 含路径分隔符等非法字符时，下载文件名被净化（与后端 safeFilenameSegment 同规则）", async () => {
    const planId = "../evil/plan";
    listResult = [makeSummary(planId)];
    renderPanel();
    await screen.findByTestId(`plan-card-${planId}`);

    fireEvent.click(screen.getByTestId(`plan-menu-${planId}`));
    fireEvent.click(screen.getByTestId(`plan-export-${planId}`));

    await waitFor(() => expect(anchorClickMock).toHaveBeenCalled());
    const name = downloadNameOfLastAnchor();
    expect(name).not.toContain("/");
    expect(name).not.toContain("\\");
    expect(name).toBe(".._evil_plan-plan.zip");
    // 净化只作用于文件名，调用 API 时仍传原始 planId
    expect(exportCalls[0]!.planId).toBe(planId);
  });

  it("F22 URL.createObjectURL 抛错 → 弹导出失败且状态复位（不伪装成成功下载）", async () => {
    createObjectURLMock.mockImplementation(() => { throw new Error("blob unsupported"); });
    listResult = [makeSummary("p1")];
    renderPanel();
    await screen.findByTestId("plan-card-p1");
    fireEvent.click(screen.getByTestId("plan-menu-p1"));
    fireEvent.click(screen.getByTestId("plan-export-p1"));

    const msg = await screen.findByTestId("app-dialog-message");
    expect(msg.textContent ?? "").toContain("blob unsupported");
    expect(alertSpy).not.toHaveBeenCalled();
    expect(anchorClickMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("app-dialog-confirm"));

    // 导出态已复位：重新打开菜单，菜单项可再次点击
    fireEvent.click(screen.getByTestId("plan-menu-p1"));
    expect(screen.getByTestId("plan-export-p1")).not.toBeDisabled();
  });

  it("F23 API 以非 Error 值拒绝 → 文案取 String(err)，不显示 undefined/[object Object]", async () => {
    exportImpl = () => Promise.reject("plain-string-reason");
    listResult = [makeSummary("p1")];
    renderPanel();
    await screen.findByTestId("plan-card-p1");
    fireEvent.click(screen.getByTestId("plan-menu-p1"));
    fireEvent.click(screen.getByTestId("plan-export-p1"));

    const msg = await screen.findByTestId("app-dialog-message");
    expect(msg.textContent ?? "").toContain("plain-string-reason");
    expect(createObjectURLMock).not.toHaveBeenCalled();
  });

  it("F24 服务端降级 → 下载用实际文件名且弹降级提示", async () => {
    exportImpl = () => Promise.resolve({
      blob: new Blob(["zip"]), filename: "p1-plan.zip",
      note: "downgraded-no-links", deadLinks: 2,
    });
    listResult = [makeSummary("p1")];
    renderPanel();
    await screen.findByTestId("plan-card-p1");
    fireEvent.click(screen.getByTestId("plan-menu-p1"));
    fireEvent.click(screen.getByTestId("plan-export-pages-p1"));

    await waitFor(() => expect(anchorClickMock).toHaveBeenCalled());
    expect(downloadNameOfLastAnchor()).toBe("p1-plan.zip");
    const msg = await screen.findByTestId("app-dialog-message");
    expect(msg.textContent ?? "").toContain("降级");
  });

  it("F25 部分死链未降级 → 文件名不变且弹缺失提示（含数量）", async () => {
    exportImpl = () => Promise.resolve({
      blob: new Blob(["zip"]), filename: undefined, note: null, deadLinks: 1,
    });
    listResult = [makeSummary("p1")];
    renderPanel();
    await screen.findByTestId("plan-card-p1");
    fireEvent.click(screen.getByTestId("plan-menu-p1"));
    fireEvent.click(screen.getByTestId("plan-export-pages-p1"));

    await waitFor(() => expect(anchorClickMock).toHaveBeenCalled());
    expect(downloadNameOfLastAnchor()).toBe("p1-plan-with-pages.zip");
    const msg = await screen.findByTestId("app-dialog-message");
    expect(msg.textContent ?? "").toContain("1");
  });
});

/** 组件用野 a 标签触发下载（不挂 DOM），只能从被 click 的锚点实例上读属性 */
function lastAnchor(): HTMLAnchorElement {
  const result = anchorClickMock.mock.instances.at(-1) as HTMLAnchorElement | undefined;
  if (!result) throw new Error("没有捕获到被 click 的 a 标签");
  return result;
}

function downloadNameOfLastAnchor(): string {
  return lastAnchor().download;
}

function downloadHrefOfLastAnchor(): string {
  return lastAnchor().getAttribute("href") ?? "";
}
