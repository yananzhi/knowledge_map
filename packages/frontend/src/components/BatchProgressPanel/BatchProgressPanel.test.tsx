/**
 * BatchProgressPanel.test.tsx — 批次进度组件单测（S11c）。
 *
 * vitest + testing-library：验证
 * - progress=null 不渲染
 * - 渲染任务树 + 状态着色
 * - 折叠/展开子任务
 * - 完成统计
 *
 * i18n 在 vitest-setup.ts 全局 init（zh-CN），组件直接用 useTranslation。
 */
import { describe, it, expect } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom";
import { BatchProgressPanel } from "./BatchProgressPanel.js";
import type { BatchProgressState } from "../ChatPanel/batch-progress-reducer.js";

function makeState(overrides: Partial<BatchProgressState> = {}): BatchProgressState {
  return {
    batchId: "b1",
    rootRequest: "生成 3 个数学页面",
    status: "running",
    taskCount: 2,
    concurrency: 1,
    tasks: {},
    updatedAt: 1000,
    ...overrides,
  };
}

describe("BatchProgressPanel (S11c)", () => {
  it("progress 为 null 时不渲染", () => {
    const { container } = render(<BatchProgressPanel progress={null} />);
    expect(container.firstChild).toBeNull();
  });

  it("渲染批次状态 + rootRequest", () => {
    const state = makeState();
    render(<BatchProgressPanel progress={state} />);
    expect(screen.getByText("生成 3 个数学页面")).toBeInTheDocument();
    expect(screen.getByText("执行中")).toBeInTheDocument();
  });

  it("渲染任务树：顶层任务 + 状态着色", () => {
    const state = makeState({
      tasks: {
        "task-1": {
          taskId: "task-1", taskType: "explore", parentId: "root",
          label: "探索节点 A", status: "completed",
        },
        "task-2": {
          taskId: "task-2", taskType: "explore", parentId: "root",
          label: "探索节点 B", status: "running",
        },
      },
    });
    render(<BatchProgressPanel progress={state} />);
    expect(screen.getByText("[explore] 探索节点 A")).toBeInTheDocument();
    expect(screen.getByText("[explore] 探索节点 B")).toBeInTheDocument();
    // 状态标签
    expect(screen.getByText("done")).toBeInTheDocument();
    expect(screen.getByText("running")).toBeInTheDocument();
  });

  it("渲染子任务（递归嵌套，parentId 链）", () => {
    const state = makeState({
      tasks: {
        "task-1": {
          taskId: "task-1", taskType: "page-gen", parentId: "root",
          label: "生成页面 A", status: "completed",
        },
        "task-1a": {
          taskId: "task-1a", taskType: "animation-gen", parentId: "task-1",
          label: "动画 A1", status: "running",
        },
      },
    });
    render(<BatchProgressPanel progress={state} />);
    expect(screen.getByText("[page-gen] 生成页面 A")).toBeInTheDocument();
    expect(screen.getByText("[animation-gen] 动画 A1")).toBeInTheDocument();
  });

  it("折叠/展开子任务", () => {
    const state = makeState({
      tasks: {
        "task-1": {
          taskId: "task-1", taskType: "page-gen", parentId: "root",
          label: "父任务", status: "completed",
        },
        "task-1a": {
          taskId: "task-1a", taskType: "explore", parentId: "task-1",
          label: "子任务", status: "running",
        },
      },
    });
    render(<BatchProgressPanel progress={state} />);
    // 子任务初始可见
    expect(screen.getByText("[explore] 子任务")).toBeInTheDocument();
    // 点击折叠按钮（父任务有子节点，故有展开/折叠按钮）
    const collapseBtn = screen.getAllByRole("button")[0];
    fireEvent.click(collapseBtn);
    // 折叠后子任务不可见
    expect(screen.queryByText("[explore] 子任务")).not.toBeInTheDocument();
    // 再点展开
    fireEvent.click(collapseBtn);
    expect(screen.getByText("[explore] 子任务")).toBeInTheDocument();
  });

  it("渲染 batch_done 的 summary", () => {
    const state = makeState({
      status: "completed",
      summary: "批次完成，3 个子任务全部通过审核",
    });
    render(<BatchProgressPanel progress={state} />);
    expect(screen.getByText("批次完成，3 个子任务全部通过审核")).toBeInTheDocument();
    expect(screen.getByText("已完成")).toBeInTheDocument();
  });

  it("无子任务时显示占位文本", () => {
    const state = makeState({ tasks: {} });
    render(<BatchProgressPanel progress={state} />);
    expect(screen.getByText("暂无子任务")).toBeInTheDocument();
  });

  it("渲染失败状态徽章", () => {
    const state = makeState({ status: "failed", summary: "批次失败: timeout" });
    render(<BatchProgressPanel progress={state} />);
    expect(screen.getByText("失败")).toBeInTheDocument();
  });

  it("渲染 reportSummary（任务报告摘要）", () => {
    const state = makeState({
      tasks: {
        "task-1": {
          taskId: "task-1", taskType: "explore", parentId: "root",
          label: "探索 A", status: "completed",
          reportSummary: "找到目标 line 5-10, id=anim-test",
        },
      },
    });
    render(<BatchProgressPanel progress={state} />);
    expect(screen.getByText("找到目标 line 5-10, id=anim-test")).toBeInTheDocument();
  });
});
