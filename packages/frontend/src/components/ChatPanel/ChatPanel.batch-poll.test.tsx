/**
 * ChatPanel.batch-poll.test.tsx — Skill 后台 Job 进度轮询测试（A 项 TDD）。
 *
 * turn 结束 SSE 即关，后台 Job 比连接活得长：start_batch 的 tool_call_end
 * 透传 data.batch_id → ChatPanel 启动快照轮询 → 差分喂 reducer → 钉顶走完
 * pending→running→completed 全过程，终态停。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act, fireEvent, within } from "@testing-library/react";
import "@testing-library/jest-dom";
import userEvent from "@testing-library/user-event";
import React from "react";
import { DeviceContext, type DeviceType } from "../../contexts/DeviceContext.js";
import { ChatPanel, _clearRemountCache } from "./ChatPanel.js";
import type { StreamCallbacks } from "../../services/transport.js";
import type { ToolResultItem } from "../../services/api/index.js";
import { apiGetBatchProgress } from "../../services/api/index.js";

let capturedCallbacks: StreamCallbacks | null = null;

vi.mock("../../services/api/index.js", () => ({
  apiAbortChat: vi.fn(() => Promise.resolve({ aborted: true })),
  // M7-T15：会话缓存视图（默认无数据；需要数字的用例自行 mockResolvedValue）
  apiGetSessionCacheStats: vi.fn(() => Promise.resolve(null)),
  apiSendMessage: vi.fn((_u: string, _m: string, cb: StreamCallbacks) => {
    capturedCallbacks = cb;
    return new Promise<void>(() => {});
  }),
  apiListSessions: vi.fn(() => Promise.resolve({ sessions: [] })),
  apiGetSession: vi.fn(() => Promise.resolve({ session: { id: "s1", title: "S1", created_at: "2026-01-01T00:00:00Z", messages: [] } })),
  apiCreateSession: vi.fn(() => Promise.resolve({ session: { id: "s-new", messages: [], created_at: "2026-01-01T00:00:00Z" } })),
  apiActivateSession: vi.fn(() => Promise.resolve({ success: true })),
  apiDeleteSession: vi.fn(() => Promise.resolve({ success: true })),
  apiUpdateSessionTitle: vi.fn(() => Promise.resolve({ success: true })),
  apiGetChatRevision: vi.fn(() => Promise.resolve(0)),
  apiGetTurnStatus: vi.fn(() => Promise.resolve({ status: "running" })),
  apiGetGuidance: vi.fn(() => Promise.resolve({ words: [], is_fallback: false })),
  apiGetConfig: vi.fn(() => Promise.resolve({
    _version: 4, privacyPolicyAccepted: false, active_llm: "test-llm",
    llms: { "test-llm": { protocol: "openai", provider: "test", model: "m", base_url: "http://x" } },
  })),
  apiGetBatchProgress: vi.fn(),
}));

vi.mock("../../services/config.js", () => ({
  getUserId: () => "test-user",
  isDesktopMode: () => false,
}));

vi.mock("../SessionList/SessionList.js", () => ({
  // Phase5：透传 batch toggle（验证 popover 交互）。
  SessionList: (props: Record<string, unknown>) =>
    React.createElement(
      "div",
      { "data-testid": "session-list" },
      props.onToggleBatchPanel
        ? React.createElement(
          "button",
          {
            "data-testid": "batch-panel-toggle",
            onClick: props.onToggleBatchPanel as () => void,
          },
          "toggle",
        )
        : null,
    ),
}));

vi.mock("../ToolResultCard/ToolResultCard.js", () => ({
  ToolResultCard: (props: ToolResultItem) =>
    React.createElement("div", { "data-testid": "tool-result-card" }, props.display),
}));

const RUNNING_SNAP = {
  batchId: "batch-abc",
  status: "running",
  rootRequest: "生成 3 个数学页面",
  total: 2,
  pending: 1,
  running: 1,
  completed: 0,
  failed: 0,
  tasks: [
    { taskId: "t1", taskType: "page-gen", parentId: "root", label: "分数页", status: "running" },
    { taskId: "t2", taskType: "page-gen", parentId: "root", label: "小数页", status: "pending" },
  ],
  updatedAt: "2026-09-12T00:00:00.000Z",
};

const DONE_SNAP = {
  ...RUNNING_SNAP,
  status: "completed",
  pending: 0,
  running: 0,
  completed: 2,
  tasks: [
    { taskId: "t1", taskType: "page-gen", parentId: "root", label: "分数页", status: "completed", reportSummary: "建好" },
    { taskId: "t2", taskType: "page-gen", parentId: "root", label: "小数页", status: "completed", reportSummary: "建好" },
  ],
};

function renderChatPanel(device: DeviceType = "desktop") {
  return render(
    React.createElement(
      DeviceContext.Provider,
      { value: device },
      React.createElement(ChatPanel, {}),
    ),
  );
}

async function sendMessage(text: string) {
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  const textarea = screen.getByPlaceholderText(/输入消息/);
  await user.type(textarea, text);
  fireEvent.change(textarea, { target: { value: text } });
  await user.keyboard("{Enter}");
}

function getCallbacks(): StreamCallbacks {
  if (!capturedCallbacks) throw new Error("apiSendMessage was not called yet");
  return capturedCallbacks;
}

/** 模拟 start_batch 成功的 tool_call_end（含透传 batch_id）。 */
function fireStartBatchEnd() {
  act(() => {
    getCallbacks().onToolCallEnd!({
      call_id: "call-start-1",
      result: {
        tool_name: "start_batch",
        args: { user_request: "生成 3 个数学页面" },
        result: "success",
        display: "后台批量任务已启动：batch-abc",
        data: { batch_id: "batch-abc", trace_id: "t_xyz" },
      },
    });
  });
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  localStorage.clear();
  capturedCallbacks = null;
  _clearRemountCache();
  Element.prototype.scrollIntoView = vi.fn();
  vi.mocked(apiGetBatchProgress).mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  capturedCallbacks = null;
  _clearRemountCache();
});

describe("ChatPanel 批次轮询（A 项，Phase5：经 popover 查看）", () => {
  function openPopover() {
    fireEvent.click(screen.getByTestId("batch-panel-toggle"));
  }

  it("start_batch tool_call_end → 轮询快照 → popover 走完 pending/running 全过程", async () => {
    vi.mocked(apiGetBatchProgress).mockResolvedValue(RUNNING_SNAP);
    renderChatPanel();
    await sendMessage("生成 3 个数学页面");
    fireStartBatchEnd();
    await act(async () => { vi.advanceTimersByTime(2000); });
    expect(apiGetBatchProgress).toHaveBeenCalledWith("test-user", "batch-abc");
    openPopover();
    expect(screen.getByTestId("batch-progress-panel")).toBeInTheDocument();
    expect(within(screen.getByTestId("batch-progress-panel")).getByText("生成 3 个数学页面")).toBeInTheDocument();
    expect(screen.getByText("[page-gen] 分数页")).toBeInTheDocument();
    expect(screen.getByText("[page-gen] 小数页")).toBeInTheDocument();
  });

  it("终态快照 → popover 显示终态徽章且停止轮询", async () => {
    vi.mocked(apiGetBatchProgress)
      .mockResolvedValueOnce(RUNNING_SNAP)
      .mockResolvedValue(DONE_SNAP);
    renderChatPanel();
    await sendMessage("生成 3 个数学页面");
    fireStartBatchEnd();
    await act(async () => { vi.advanceTimersByTime(2000); });
    await act(async () => { vi.advanceTimersByTime(4000); });
    openPopover();
    expect(within(screen.getByTestId("batch-progress-panel")).getByText("已完成")).toBeInTheDocument();
    const callsAfterDone = vi.mocked(apiGetBatchProgress).mock.calls.length;
    await act(async () => { vi.advanceTimersByTime(10000); });
    expect(vi.mocked(apiGetBatchProgress).mock.calls.length).toBe(callsAfterDone);
  });

  it("非 start_batch 的 tool_call_end → 不轮询", async () => {
    renderChatPanel();
    await sendMessage("建个页面");
    act(() => {
      getCallbacks().onToolCallEnd!({
        call_id: "call-x",
        result: { tool_name: "create_node", args: {}, result: "success", display: "完成" },
      });
    });
    await act(async () => { vi.advanceTimersByTime(5000); });
    expect(apiGetBatchProgress).not.toHaveBeenCalled();
  });

  it("start_batch 无透传 data → 不轮询（老后端兼容）", async () => {
    renderChatPanel();
    await sendMessage("生成 3 个数学页面");
    act(() => {
      getCallbacks().onToolCallEnd!({
        call_id: "call-start-1",
        result: { tool_name: "start_batch", args: {}, result: "success", display: "后台批量任务已启动：batch-abc" },
      });
    });
    await act(async () => { vi.advanceTimersByTime(5000); });
    expect(apiGetBatchProgress).not.toHaveBeenCalled();
  });
});
