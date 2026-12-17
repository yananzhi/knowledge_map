/**
 * LearningPlanPanel tests（09 增量 6）。
 *
 * 覆盖：加载三态 / 卡片摘要与展开懒加载 / 分区条件渲染 / DAG 排序与 orphan 兜底 /
 * next「当前」标 / 各 advance 动作参数与成功刷新 / 失败提示 / 计划级按钮随状态显影 /
 * 放弃两步确认。
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import { LearningPlanPanel, orderConcepts } from "./LearningPlanPanel.js";
import type {
  AdvanceAction,
  LearningPlan,
  LearningPlanSummary,
} from "@knowledge-world/shared";

let listResult: LearningPlanSummary[] = [];
let listError = false;
let detailResults: Record<string, LearningPlan> = {};
let detailErrorFor: string | null = null;
let advanceImpl: ((planId: string, action: AdvanceAction) => Promise<unknown>) | null = null;

const listCalls: string[] = [];
const detailCalls: string[] = [];
const advanceCalls: Array<{ userId: string; planId: string; action: AdvanceAction }> = [];

vi.mock("../../services/api/index.js", () => ({
  apiListLearningPlans: vi.fn((userId: string) => {
    listCalls.push(userId);
    if (listError) return Promise.reject(new Error("list down"));
    return Promise.resolve(listResult);
  }),
  apiGetLearningPlan: vi.fn((userId: string, planId: string) => {
    detailCalls.push(planId);
    if (detailErrorFor === planId) return Promise.reject(new Error("detail down"));
    return Promise.resolve(detailResults[planId]);
  }),
  apiAdvanceLearningPlan: vi.fn((userId: string, planId: string, action: AdvanceAction) => {
    advanceCalls.push({ userId, planId, action });
    if (advanceImpl) return advanceImpl(planId, action);
    return Promise.resolve({ plan: detailResults[planId], next: null });
  }),
}));

vi.mock("../../contexts/DeviceContext.js", () => ({
  useIsMobile: () => false,
}));

vi.mock("../../services/config.js", () => ({
  getUserId: () => "testuser",
}));

beforeEach(() => {
  listResult = [];
  listError = false;
  detailResults = {};
  detailErrorFor = null;
  advanceImpl = null;
  listCalls.length = 0;
  detailCalls.length = 0;
  advanceCalls.length = 0;
  vi.clearAllMocks();
});

function makeSummary(id: string, overrides: Partial<LearningPlanSummary> = {}): LearningPlanSummary {
  return {
    id,
    goal: `目标${id}`,
    goal_concept: "勾股定理",
    status: "active",
    created_at: "2026-08-23T00:00:00.000Z",
    updated_at: "2026-08-23T01:00:00.000Z",
    progress: { done_concepts: 1, total_concepts: 2 },
    next: { phase: "concept", ref: "c2" },
    ...overrides,
  };
}

function makeDetail(id: string, overrides: Partial<LearningPlan> = {}): LearningPlan {
  return {
    _version: 1,
    id,
    goal: `目标${id}`,
    goal_concept: "勾股定理",
    status: "active",
    created_at: "2026-08-23T00:00:00.000Z",
    updated_at: "2026-08-23T01:00:00.000Z",
    overview: { purpose: "测量直角三角形", status: "done" },
    prerequisites: [{ id: "pre1", concept: "直角三角形", ref: null, probe_type: "chat", status: "done" }],
    concepts: [
      {
        id: "c1",
        parent_id: null,
        concept: "直角三角形",
        mastery: "mastered",
        is_prerequisite: false,
        depends_on: [],
        status: "done",
        tasks: [{ task_type: "intro", target_concept: "直角三角形", status: "done" }],
      },
      {
        id: "c2",
        parent_id: null,
        concept: "勾股定理",
        mastery: "unknown",
        is_prerequisite: false,
        depends_on: [],
        status: "pending",
        tasks: [
          { task_type: "intro", target_concept: "勾股定理", status: "pending" },
          { task_type: "quiz", target_concept: "勾股定理", status: "pending" },
        ],
      },
      {
        id: "c3",
        parent_id: "c2",
        concept: "应用计算",
        mastery: "unknown",
        is_prerequisite: false,
        depends_on: ["c2"],
        status: "pending",
        tasks: [],
      },
    ],
    applications: [{ id: "app1", title: "实际测量", involves: [], status: "pending" }],
    extensions: [],
    ...overrides,
  };
}

async function renderOpen(waitId = "p1"): Promise<void> {
  render(<LearningPlanPanel open onClose={vi.fn()} />);
  await waitFor(() => expect(screen.getByTestId(`plan-card-${waitId}`)).toBeInTheDocument());
}

describe("LearningPlanPanel — 加载三态", () => {
  it("open 时拉取列表；空列表显示空态文案（closed 不拉取）", async () => {
    const { rerender } = render(<LearningPlanPanel open={false} onClose={vi.fn()} />);
    expect(listCalls.length).toBe(0);

    listResult = [];
    rerender(<LearningPlanPanel open onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByText(/暂无进行中的学习计划/)).toBeInTheDocument());
    expect(listCalls.length).toBe(1);
    expect(listCalls[0]).toBe("testuser");
  });

  it("列表拉取失败显示错误态", async () => {
    listError = true;
    render(<LearningPlanPanel open onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByText("画像加载失败")).toBeInTheDocument());
  });

  it("open 瞬间显示 loading，随后渲染卡片", async () => {
    let resolveList: (v: LearningPlanSummary[]) => void = () => undefined;
    vi.mocked(await import("../../services/api/index.js")).apiListLearningPlans.mockImplementationOnce(
      () => new Promise((res) => { resolveList = res as typeof resolveList; }),
    );
    render(<LearningPlanPanel open onClose={vi.fn()} />);
    expect(screen.getByText("加载中…")).toBeInTheDocument();
    resolveList([makeSummary("p1")]);
    await waitFor(() => expect(screen.getByTestId("plan-card-p1")).toBeInTheDocument());
  });
});

describe("LearningPlanPanel — 卡片与展开", () => {
  it("卡片显示 goal / 进度 N/M / 状态徽章；默认展开最近更新的 plan", async () => {
    listResult = [
      makeSummary("p-old", { updated_at: "2026-08-22T00:00:00.000Z" }),
      makeSummary("p-new", { updated_at: "2026-08-23T05:00:00.000Z" }),
    ];
    detailResults["p-new"] = makeDetail("p-new");
    await renderOpen("p-new");

    expect(screen.getByTestId("plan-card-p-old").textContent).toContain("目标p-old");
    expect(screen.getByTestId("plan-card-p-new").textContent).toContain("目标p-new");
    expect(screen.getAllByText("1/2 概念").length).toBeGreaterThanOrEqual(1);
    // 默认展开最近更新者且拉取了它的详情
    await waitFor(() => expect(detailCalls).toContain("p-new"));
    expect(detailCalls).not.toContain("p-old");
  });

  it("点卡片展开→fetch 详情；再点收起；切换展开重新 fetch（新鲜度）", async () => {
    listResult = [makeSummary("p1"), makeSummary("p2")];
    detailResults.p1 = makeDetail("p1");
    detailResults.p2 = makeDetail("p2");
    await renderOpen();

    // 默认展开 p1（updated 相同取 reduce 后者——两卡 updated 相同则保留后者 p2？reduce 取 >，相同不换 → p1）
    await waitFor(() => expect(detailCalls.filter((id) => id === "p1").length).toBeGreaterThanOrEqual(1));

    fireEvent.click(screen.getByTestId("plan-card-p2"));
    await waitFor(() => expect(detailCalls).toContain("p2"));

    const before = detailCalls.length;
    fireEvent.click(screen.getByTestId("plan-card-p2"));
    fireEvent.click(screen.getByTestId("plan-card-p2"));
    await waitFor(() => expect(detailCalls.length).toBeGreaterThan(before), { timeout: 2000 });
  });

  it("详情拉取失败显示错误态且不崩", async () => {
    listResult = [makeSummary("p1")];
    detailErrorFor = "p1";
    await renderOpen();
    await waitFor(() => expect(screen.getAllByText("画像加载失败").length).toBeGreaterThanOrEqual(1));
  });

  it("详情 API resolve undefined 时不崩溃（undefined 视同 null 走 loading 态）", async () => {
    listResult = [makeSummary("p1")];
    // detailResults 未配置 p1 → apiGetLearningPlan resolve undefined → setDetail(undefined)
    await renderOpen();
    await waitFor(() => expect(detailCalls.length).toBeGreaterThan(0));
    // undefined !== null → 进入 detail 分支读 detail.status 会抛 TypeError。
    // 修复后：undefined 视同 null，显示 loading 态，不抛错。
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.getByTestId("plan-card-p1")).toBeInTheDocument();
  });
});

describe("LearningPlanPanel — 分区渲染", () => {
  it("purpose 为空不显示概览分区；prerequisites 空不显示前置区；非空区正常渲染", async () => {
    listResult = [makeSummary("p1")];
    detailResults.p1 = makeDetail("p1", {
      overview: { purpose: "", status: "pending" },
      prerequisites: [],
    });
    await renderOpen();

    await waitFor(() => expect(screen.getByTestId("concept-c1")).toBeInTheDocument());
    expect(screen.queryByText("用途概览")).not.toBeInTheDocument();
    expect(screen.queryByText("前置检查")).not.toBeInTheDocument();
    expect(screen.getByText("核心知识点")).toBeInTheDocument();
    expect(screen.getByText("综合应用")).toBeInTheDocument();
    expect(screen.getByText("实际测量")).toBeInTheDocument();
  });

  it("concepts 按 parent DFS 排序：父前子后；orphan parent 兜底为 root 不丢节点", async () => {
    listResult = [makeSummary("p1")];
    const d = makeDetail("p1");
    d.concepts = [
      d.concepts[0], // c1 root
      d.concepts[1], // c2 root
      { ...d.concepts[2], parent_id: "ghost" }, // c3 orphan
    ];
    detailResults.p1 = d;
    await renderOpen();

    await waitFor(() => expect(screen.getByTestId("concept-c3")).toBeInTheDocument());
    const rows = Array.from(document.body.querySelectorAll<HTMLElement>("[data-testid^='concept-']"));
    const pos = (el: HTMLElement): number => rows.findIndex((r) => r === el);
    expect(pos(screen.getByTestId("concept-c1"))).toBeGreaterThanOrEqual(0);
    expect(pos(screen.getByTestId("concept-c2"))).toBeGreaterThan(pos(screen.getByTestId("concept-c1")));
    expect(screen.getByTestId("concept-c3")).toBeInTheDocument(); // ghost 父不存在 → 兜底 root 显示
  });

  it("任务徽章渲染 done/pending；summary.next 阶段在对应分区头打「当前」标", async () => {
    listResult = [makeSummary("p1", { next: { phase: "application", ref: "app1" } })];
    detailResults.p1 = makeDetail("p1");
    await renderOpen();

    await waitFor(() => expect(screen.getByText("综合应用")).toBeInTheDocument());
    const currentBadges = screen.getAllByText("当前");
    expect(currentBadges.length).toBe(1);
  });
});

describe("LearningPlanPanel — 操作", () => {
  it("任务「完成」按钮 → advance(task_done, concept_id) 参数正确，成功后刷新详情与列表", async () => {
    listResult = [makeSummary("p1")];
    detailResults.p1 = makeDetail("p1");
    await renderOpen();

    await waitFor(() => expect(screen.getByTestId("concept-c2")).toBeInTheDocument());
    const c2Section = screen.getByTestId("concept-c2");
    const doneButtons = Array.from(c2Section.querySelectorAll("button")).filter(
      (b) => b.textContent === "完成",
    );
    expect(doneButtons.length).toBe(2); // intro + quiz 两个 pending 任务

    const beforeDetail = detailCalls.length;
    const beforeList = listCalls.length;
    fireEvent.click(doneButtons[0]);
    await waitFor(() => expect(advanceCalls.length).toBe(1));
    expect(advanceCalls[0]).toEqual({
      userId: "testuser",
      planId: "p1",
      action: { type: "task_done", concept_id: "c2" },
    });
    await waitFor(() => expect(listCalls.length).toBeGreaterThan(beforeList));
    await waitFor(() => expect(detailCalls.length).toBeGreaterThan(beforeDetail));
  });

  it("advance 失败显示错误文案且 UI 不崩", async () => {
    listResult = [makeSummary("p1")];
    detailResults.p1 = makeDetail("p1");
    advanceImpl = () => Promise.reject(new Error("illegal transition"));
    await renderOpen();

    await waitFor(() => expect(screen.getByTestId("concept-c2")).toBeInTheDocument());
    const c2Section = screen.getByTestId("concept-c2");
    const doneButton = Array.from(c2Section.querySelectorAll("button")).find((b) => b.textContent === "完成");
    fireEvent.click(doneButton!);
    await waitFor(() => expect(screen.getByTestId("advance-error")).toBeInTheDocument());
    expect(screen.getByTestId("advance-error").textContent).toContain("illegal transition");
  });

  it("计划级按钮随状态显影：probing→开始 active→暂停 paused→继续", async () => {
    listResult = [makeSummary("p1")];

    detailResults.p1 = makeDetail("p1", { status: "probing" });
    await renderOpen();
    expect(await screen.findByText("开始学习")).toBeInTheDocument();

    detailResults.p1 = makeDetail("p1", { status: "paused" });
    fireEvent.click(screen.getByTestId("plan-card-p1")); // 收起
    fireEvent.click(screen.getByTestId("plan-card-p1")); // 再展开（重新 fetch）
    expect(await screen.findByText("继续")).toBeInTheDocument();
  });

  it("放弃走两步确认：第一步出现确认按钮可取消；第二步才发 abandon", async () => {
    listResult = [makeSummary("p1")];
    detailResults.p1 = makeDetail("p1", { status: "active" });
    await renderOpen();

    await waitFor(() => expect(screen.getByTestId("plan-actions")).toBeInTheDocument());
    fireEvent.click(screen.getByText("放弃计划"));
    expect(advanceCalls.length).toBe(0);
    expect(screen.getByText("确认放弃")).toBeInTheDocument();

    fireEvent.click(screen.getByText("取消"));
    expect(screen.queryByText("确认放弃")).not.toBeInTheDocument();

    fireEvent.click(screen.getByText("放弃计划"));
    fireEvent.click(screen.getByText("确认放弃"));
    await waitFor(() => expect(advanceCalls.length).toBe(1));
    expect(advanceCalls[0].action).toEqual({ type: "abandon" });
  });

  it("prereq 与 application 条目动作参数正确", async () => {
    listResult = [makeSummary("p1")];
    const d = makeDetail("p1");
    d.prerequisites = [{ id: "pre1", concept: "直角三角形", ref: null, probe_type: "chat", status: "pending" }];
    detailResults.p1 = d;
    await renderOpen();

    await waitFor(() => expect(screen.getByTestId("prereq-pre1")).toBeInTheDocument());

    const prereqBtns = Array.from(screen.getByTestId("prereq-pre1").querySelectorAll("button"));
    fireEvent.click(prereqBtns.find((b) => b.textContent === "已掌握")!);
    await waitFor(() =>
      expect(advanceCalls[0]?.action).toEqual({ type: "set_prerequisite_status", prerequisite_id: "pre1", status: "done" }),
    );

    const appBtns = Array.from(screen.getByTestId("application-app1").querySelectorAll("button"));
    fireEvent.click(appBtns.find((b) => b.textContent === "跳过")!);
    await waitFor(() =>
      expect(advanceCalls[1]?.action).toEqual({ type: "set_application_status", application_id: "app1", status: "skipped" }),
    );
  });
});

describe("LearningPlanPanel — 地图直链", () => {
  it("四类条目有 node_id 即渲染直链按钮，点击回调 nodeId 正确；无 node_id 不渲染", async () => {
    listResult = [makeSummary("p1")];
    const d = makeDetail("p1");
    d.prerequisites = [{ id: "pre1", concept: "直角三角形", ref: null, probe_type: "chat", status: "pending", node_id: "math-angle" }];
    d.concepts[1] = {
      ...d.concepts[1],
      node_id: "math-gougu",
      tasks: [
        { task_type: "intro", target_concept: "勾股定理", status: "pending", node_id: "math-gougu-intro" },
        { task_type: "quiz", target_concept: "勾股定理", status: "pending" },
      ],
    };
    d.applications = [{ id: "app1", title: "实际测量", involves: [], status: "pending", node_id: "math-app" }];
    detailResults.p1 = d;
    const onNavigate = vi.fn();
    render(<LearningPlanPanel open onClose={vi.fn()} onNavigateToNode={onNavigate} />);
    await waitFor(() => expect(screen.getByTestId("plan-card-p1")).toBeInTheDocument());
    await waitFor(() => expect(screen.getByTestId("concept-c2")).toBeInTheDocument());

    fireEvent.click(screen.getByTestId("plan-goto-prereq-pre1"));
    fireEvent.click(screen.getByTestId("plan-goto-concept-c2"));
    fireEvent.click(screen.getByTestId("plan-goto-task-c2-0"));
    fireEvent.click(screen.getByTestId("plan-goto-application-app1"));
    expect(onNavigate.mock.calls.map((c) => c[0])).toEqual(["math-angle", "math-gougu", "math-gougu-intro", "math-app"]);

    // 无 node_id 的 quiz 任务不渲染直链；未注入回调时也不渲染
    expect(screen.queryByTestId("plan-goto-task-c2-1")).not.toBeInTheDocument();
  });

  it("未注入 onNavigateToNode 时有 node_id 也不渲染按钮", async () => {
    listResult = [makeSummary("p1")];
    const d = makeDetail("p1");
    d.concepts[1] = { ...d.concepts[1], node_id: "math-gougu" };
    detailResults.p1 = d;
    await renderOpen();
    await waitFor(() => expect(screen.getByTestId("concept-c2")).toBeInTheDocument());
    expect(screen.queryByTestId("plan-goto-concept-c2")).not.toBeInTheDocument();
  });

  it("mapVersion 变化（地图增删）→ 已展开详情自动重拉，死链消失", async () => {
    listResult = [makeSummary("p1")];
    detailResults.p1 = makeDetail("p1");
    const onClose = vi.fn();
    const { rerender } = render(<LearningPlanPanel open onClose={onClose} mapVersion={1} />);
    await waitFor(() => expect(screen.getByTestId("concept-c2")).toBeInTheDocument());
    const before = detailCalls.length;
    // 模拟删节点后详情变了：去掉 node_id（后端已解析不到）
    const d2 = makeDetail("p1");
    d2.concepts[1] = { ...d2.concepts[1], node_id: undefined, tasks: [] };
    detailResults.p1 = d2;
    rerender(<LearningPlanPanel open onClose={onClose} mapVersion={2} />);
    await waitFor(() => expect(detailCalls.length).toBeGreaterThan(before));
    await waitFor(() => expect(screen.getByTestId("concept-c2")).toBeInTheDocument());
  });
});

// =============================================================================
// REVIEW-only suspicion tests（评审临时用例：确认后翻转为回归断言或移除）
// =============================================================================

describe("REVIEW suspicions", () => {
  it("REVIEW-S6: advance 在途时切换展开卡片，旧计划的 detail 不得覆盖新展开计划", async () => {
    listResult = [makeSummary("p1"), makeSummary("p2")];
    detailResults.p1 = makeDetail("p1", { overview: { purpose: "P1独特标记", status: "done" } });
    detailResults.p2 = makeDetail("p2", { overview: { purpose: "P2独特标记", status: "done" } });

    let resolveAdvance: () => void = () => undefined;
    advanceImpl = () =>
      new Promise<unknown>((res) => {
        resolveAdvance = () => res(undefined);
      });

    await renderOpen("p1");
    await waitFor(() => expect(screen.getByText("P1独特标记")).toBeInTheDocument());

    fireEvent.click(Array.from(screen.getByTestId("concept-c2").querySelectorAll("button")).find(
      (b) => b.textContent === "完成",
    )!);
    await waitFor(() => expect(advanceCalls.length).toBe(1));

    fireEvent.click(screen.getByTestId("plan-card-p2"));
    await waitFor(() => expect(screen.getByText("P2独特标记")).toBeInTheDocument());

    // advance 此时才完成——stale closure 会把 p1 的 detail 写回
    resolveAdvance();
    await waitFor(() => expect(listCalls.length).toBeGreaterThanOrEqual(2));

    // 已修复：stale closure 不应覆盖新展开计划
    expect(screen.getByText("P2独特标记")).toBeInTheDocument();
    expect(screen.queryByText("P1独特标记")).not.toBeInTheDocument();
  });

  it("REVIEW-S7: 条目级状态徽章显示原始英文 pending（i18n 缺失）", async () => {
    listResult = [makeSummary("p1")];
    const d = makeDetail("p1");
    d.prerequisites = [{ id: "pre1", concept: "直角三角形", ref: null, probe_type: "chat", status: "pending" }];
    detailResults.p1 = d;
    await renderOpen();

    await waitFor(() => expect(screen.getByTestId("prereq-pre1")).toBeInTheDocument());
    expect(screen.getAllByText("pending").length).toBeGreaterThan(0);
  });

  it("REVIEW-S8: 同一概念下重复 task_type 触发 React duplicate key 警告", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      listResult = [makeSummary("p1")];
      const d = makeDetail("p1");
      d.concepts = [
        {
          ...d.concepts[1],
          parent_id: null,
          tasks: [
            { task_type: "quiz", target_concept: "勾股定理", status: "pending" },
            { task_type: "quiz", target_concept: "勾股定理进阶", status: "pending" },
          ],
        },
      ];
      detailResults.p1 = d;
      await renderOpen();

      await waitFor(() => expect(screen.getByTestId("concept-c2")).toBeInTheDocument());
      const dupKeyErrors = errSpy.mock.calls.filter((args) =>
        args.some((a) => typeof a === "string" && a.includes("same key")),
      );
      // 已修复：key 改为 `${conceptId}-${taskIndex}` 不再重复
      expect(dupKeyErrors.length).toBe(0);
    } finally {
      errSpy.mockRestore();
    }
  });

  describe("orderConcepts 边界", () => {
    it("空数组 → 空输出；自引用 parent_id → 兜底为 root 渲染一次", () => {
      expect(orderConcepts([])).toEqual([]);
      const self: LearningConceptEntry[] = [
        { id: "c1", parent_id: "c1", concept: "x", mastery: "unknown", is_prerequisite: false, depends_on: [], status: "pending", tasks: [] },
      ];
      const rows = orderConcepts(self);
      expect(rows.map((r) => r.entry.id)).toEqual(["c1"]);
      expect(rows[0].depth).toBe(0);
    });

    it("REVIEW-S9: 重复 id 的概念只应渲染一次（当前重复输出）", () => {
      const dup = (id: string): LearningConceptEntry => ({
        id, parent_id: null, concept: `c-${id}`, mastery: "unknown", is_prerequisite: false, depends_on: [], status: "pending", tasks: [],
      });
      const rows = orderConcepts([dup("c1"), dup("c1"), dup("c2")]);
      const ids = rows.map((r) => r.entry.id);
      expect(ids).toEqual(["c1", "c2"]); // BUG 期望：当前会输出 c1 两次
    });

    it("F26 重复 id 留首条目（与后端 orderConceptsDfs 同语义，导出顺序才对得上）", () => {
      const mk = (id: string, concept: string): LearningConceptEntry => ({
        id, parent_id: null, concept, mastery: "unknown", is_prerequisite: false, depends_on: [], status: "pending", tasks: [],
      });
      const rows = orderConcepts([mk("dup", "A先"), mk("dup", "B后")]);
      expect(rows).toHaveLength(1);
      expect(rows[0].entry.concept).toBe("A先");
    });

    it("F27 万级 parent 链不爆栈（显式栈迭代）", () => {
      const N = 20000;
      const chain: LearningConceptEntry[] = [];
      for (let i = 0; i < N; i++) {
        chain.push({
          id: `c${i}`, parent_id: i === 0 ? null : `c${i - 1}`, concept: `c${i}`,
          mastery: "unknown", is_prerequisite: false, depends_on: [], status: "pending", tasks: [],
        });
      }
      const rows = orderConcepts(chain);
      expect(rows).toHaveLength(N);
      expect(rows[0].entry.id).toBe("c0");
      expect(rows[N - 1].depth).toBe(N - 1);
    });
  });
});

describe("LearningPlanPanel — 向外连接 extensions", () => {
  function circleDetail(): LearningPlan {
    return makeDetail("p1", {
      concepts: [],
      applications: [],
      extensions: [
        {
          id: "ext-1", title: "三角形的外接圆", kind: "combine",
          relates_to: ["勾股定理"], outside: ["三角形", "垂直平分线"],
          why: "三边垂直平分线交于外心", status: "pending",
        },
      ],
    });
  }

  it("F1 渲染结合点标题/分类/why/外部概念 chips；完成按钮发 set_extension_status", async () => {
    listResult = [makeSummary("p1")];
    detailResults.p1 = circleDetail();
    await renderOpen();

    await waitFor(() => expect(screen.getByTestId("extension-ext-1")).toBeInTheDocument());
    expect(screen.getByText("向外连接")).toBeInTheDocument();
    expect(screen.getByText("三角形的外接圆")).toBeInTheDocument();
    expect(screen.getByText("组合")).toBeInTheDocument();
    expect(screen.getByText("三边垂直平分线交于外心")).toBeInTheDocument();
    expect(screen.getByText("三角形")).toBeInTheDocument();
    expect(screen.getByText("垂直平分线")).toBeInTheDocument();

    const extSection = screen.getByTestId("extension-ext-1");
    const doneButton = Array.from(extSection.querySelectorAll("button")).find((b) => b.textContent === "完成");
    fireEvent.click(doneButton!);
    await waitFor(() => expect(advanceCalls.length).toBe(1));
    expect(advanceCalls[0]).toEqual({
      userId: "testuser",
      planId: "p1",
      action: { type: "set_extension_status", extension_id: "ext-1", status: "done" },
    });
  });

  it("F2 跳过按钮发 set_extension_status skipped", async () => {
    listResult = [makeSummary("p1")];
    detailResults.p1 = circleDetail();
    await renderOpen();

    await waitFor(() => expect(screen.getByTestId("extension-ext-1")).toBeInTheDocument());
    const extSection = screen.getByTestId("extension-ext-1");
    const skipButton = Array.from(extSection.querySelectorAll("button")).find((b) => b.textContent === "跳过");
    fireEvent.click(skipButton!);
    await waitFor(() => expect(advanceCalls.length).toBe(1));
    expect(advanceCalls[0].action).toEqual({ type: "set_extension_status", extension_id: "ext-1", status: "skipped" });
  });

  it("F3 extensions 为空不显示分区；缺键旧数据不崩", async () => {
    listResult = [makeSummary("p1")];
    detailResults.p1 = makeDetail("p1", { applications: [] });
    await renderOpen();

    await waitFor(() => expect(screen.getByTestId("concept-c1")).toBeInTheDocument());
    expect(screen.queryByText("向外连接")).not.toBeInTheDocument();

    // 缺键旧数据（extensions 字段缺失）：?? [] 兜底不崩
    const legacy = makeDetail("p1", { applications: [] }) as unknown as Record<string, unknown>;
    delete legacy.extensions;
    detailResults.p1 = legacy as unknown as LearningPlan;
    fireEvent.click(screen.getByTestId("plan-card-p1")); // 收起
    fireEvent.click(screen.getByTestId("plan-card-p1")); // 再展开（重新 fetch 缺键数据）
    await waitFor(() => expect(screen.getByTestId("concept-c1")).toBeInTheDocument());
    expect(screen.queryByText("向外连接")).not.toBeInTheDocument();
  });

  it("F4 summary.next 为 extension 相 → 分区头打「当前」标", async () => {
    listResult = [makeSummary("p1", { next: { phase: "extension", ref: "ext-1" } })];
    detailResults.p1 = circleDetail();
    await renderOpen();

    await waitFor(() => expect(screen.getByText("向外连接")).toBeInTheDocument());
    expect(screen.getAllByText("当前").length).toBe(1);
  });
});

describe("LearningPlanPanel — 预构建生成中占位", () => {
  it("预构建进行中：无直链条目显示生成中，有直链的不显示", async () => {
    listResult = [makeSummary("p1")];
    const d = makeDetail("p1");
    d.prebuild = { batch_id: "batch-1", scope: "full", status: "running" };
    d.concepts[1] = {
      ...d.concepts[1],
      tasks: [
        { task_type: "intro", target_concept: "勾股定理", status: "pending", node_id: "gougu-intro" },
        { task_type: "quiz", target_concept: "勾股定理", status: "pending" },
      ],
    };
    detailResults.p1 = d;
    render(<LearningPlanPanel open onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId("concept-c2")).toBeInTheDocument());

    expect(screen.queryByTestId("plan-generating-task-c2-0")).not.toBeInTheDocument();
    expect(screen.getByTestId("plan-generating-task-c2-1")).toBeInTheDocument();
    expect(screen.getByTestId("plan-generating-application-app1")).toBeInTheDocument();
  });

  it("无预构建或已完成：不显示生成中", async () => {
    listResult = [makeSummary("p1")];
    const d = makeDetail("p1");
    d.prebuild = { batch_id: "batch-1", scope: "full", status: "completed" };
    detailResults.p1 = d;
    render(<LearningPlanPanel open onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId("concept-c2")).toBeInTheDocument());

    expect(screen.queryByTestId("plan-generating-task-c2-0")).not.toBeInTheDocument();
    expect(screen.queryByTestId("plan-generating-application-app1")).not.toBeInTheDocument();
  });
});
