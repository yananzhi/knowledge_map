/**
 * ChatPanel.batch-inline-status.test.tsx — B方案：per-message 内联 batch 状态条。
 *
 * 决策：batch 不再当成锁住聊天框的工具（Turn 结束即恢复输入），而是以后台任务
 * 形态挂在发起它的那条 assistant 消息下方（可 Session 持久化），标题栏 ▾
 * popover 保留作总览入口，终态配提示音。
 *
 * - T1 内联条出现：start_batch tool_call_end（含 batch_id）→ 快照轮询 → 发起消息下出现 strip
 * - T2 发新消息不丢旧条：turn onDone 后输入框可用；第二句话发出后第一条的 strip 还在
 * - T3 多 batch 并存：第二个 batch 有自己的 strip，两条互不覆盖
 * - T4 终态提示音：poll 到 completed→done 音；failed→error 音
 * - T5 开关关闭 → 终态静默
 * - T6 切会话 → 旧 strips 消失（本会话 map 清空）
 * - T7 恢复静默：会话重开拉回已终态 batch → strip 在但不响（非本次 transition）
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act, waitFor, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom";
import userEvent from "@testing-library/user-event";
import React from "react";
import { DeviceContext } from "../../contexts/DeviceContext.js";
import { ChatPanel, _clearRemountCache } from "./ChatPanel.js";
import type { StreamCallbacks } from "../../services/transport.js";
import { apiGetBatchProgress, apiListSessionBatches, apiGetSession } from "../../services/api/index.js";
import { playNotifySound } from "../../utils/notify-sound.js";

let capturedCallbacks: StreamCallbacks | null = null;
let sessionById: Record<string, { id: string; title: string; messages: unknown[]; created_at: string }> | null = null;

vi.mock("../../services/api/index.js", () => ({
  apiAbortChat: vi.fn(() => Promise.resolve({ aborted: true })),
  apiGetSessionCacheStats: vi.fn(() => Promise.resolve(null)),
  apiSendMessage: vi.fn((_u: string, _m: string, cb: StreamCallbacks) => {
    capturedCallbacks = cb;
    return new Promise<void>(() => {});
  }),
  apiListSessions: vi.fn(() => Promise.resolve({
    sessions: [
      { id: "s-a", title: "A", created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z", message_count: 0, archived: false },
      { id: "s-b", title: "B", created_at: "2026-01-02T00:00:00Z", updated_at: "2026-01-02T00:00:00Z", message_count: 0, archived: false },
    ],
  })),
  apiGetSession: vi.fn((_u: string, sid: string) => {
    const fallback = { id: sid, title: sid, messages: [], created_at: "2026-01-01T00:00:00Z" };
    return Promise.resolve({ session: sessionById?.[sid] ?? fallback });
  }),
  apiCreateSession: vi.fn(() => Promise.resolve({ session: { id: "s-new", messages: [], created_at: "2026-01-01T00:00:00Z" } })),
  apiActivateSession: vi.fn(() => Promise.resolve({ success: true })),
  apiDeleteSession: vi.fn(() => Promise.resolve({ success: true })),
  apiUpdateSessionTitle: vi.fn(() => Promise.resolve({ success: true })),
  apiGetChatRevision: vi.fn(() => Promise.resolve(0)),
  apiGetTurnStatus: vi.fn(() => Promise.resolve({ status: "idle" })),
  apiGetGuidance: vi.fn(() => Promise.resolve({ words: [], is_fallback: false })),
  apiSubmitAskResponse: vi.fn(() => Promise.resolve({ ok: true })),
  apiGetPendingAsk: vi.fn(() => Promise.resolve({ ask: null })),
  apiGetConfig: vi.fn(() => Promise.resolve({
    _version: 4, privacyPolicyAccepted: false, active_llm: "test-llm",
    llms: { "test-llm": { protocol: "openai", provider: "test", model: "m", base_url: "http://x" } },
  })),
  apiGetBatchProgress: vi.fn(),
  apiListSessionBatches: vi.fn(() => Promise.resolve([])),
}));

vi.mock("../../utils/notify-sound.js", () => ({
  playNotifySound: vi.fn(),
  stopNotifySound: vi.fn(),
  unlockNotifyAudio: vi.fn(),
}));

vi.mock("../../services/config.js", () => ({
  getUserId: () => "test-user",
  isDesktopMode: () => false,
}));

vi.mock("../SessionList/SessionList.js", () => ({
  SessionList: (props: Record<string, unknown>) =>
    React.createElement(
      "div",
      { "data-testid": "session-list" },
      React.createElement("button", {
        "data-testid": "session-b-btn",
        onClick: () => (props.onSessionSelect as (id: string) => void)("s-b"),
      }, "switch to B"),
    ),
}));

vi.mock("../ToolResultCard/ToolResultCard.js", () => ({
  ToolResultCard: (props: { display: string }) =>
    React.createElement("div", { "data-testid": "tool-result-card" }, props.display),
}));

function snap(batchId: string, status: string, extra: Record<string, unknown> = {}) {
  return {
    batchId,
    status,
    rootRequest: `请求-${batchId}`,
    total: 1,
    pending: status === "running" ? 0 : 0,
    running: status === "running" ? 1 : 0,
    completed: status === "completed" ? 1 : 0,
    failed: status === "failed" ? 1 : 0,
    tasks: [
      {
        taskId: `t-${batchId}`, taskType: "page-gen", parentId: "root",
        label: `页-${batchId}`, status,
        ...(status === "completed" || status === "failed" ? { reportSummary: "终态" } : {}),
      },
    ],
    updatedAt: "2026-09-12T00:00:00.000Z",
    ...extra,
  };
}

function renderChatPanel() {
  return render(
    React.createElement(
      DeviceContext.Provider,
      { value: "desktop" },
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

function fireStartBatchEnd(callId: string, batchId: string) {
  act(() => {
    getCallbacks().onToolCallStart!({ call_id: callId, tool_name: "start_batch", args: {} });
    getCallbacks().onToolCallEnd!({
      call_id: callId,
      result: {
        tool_name: "start_batch",
        args: { user_request: "建页" },
        result: "success",
        display: `后台批量任务已启动：${batchId}`,
        data: { batch_id: batchId, trace_id: "t_xyz" },
      },
    });
  });
}

function finishTurn() {
  act(() => {
    getCallbacks().onDone!({ updated_nodes: [] });
  });
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  localStorage.clear();
  capturedCallbacks = null;
  sessionById = null;
  _clearRemountCache();
  Element.prototype.scrollIntoView = vi.fn();
  vi.mocked(apiGetBatchProgress).mockReset();
  vi.mocked(apiListSessionBatches).mockReset().mockResolvedValue([]);
  vi.mocked(apiGetSession).mockClear();
  vi.mocked(playNotifySound).mockClear();
});

afterEach(() => {
  vi.useRealTimers();
  capturedCallbacks = null;
  sessionById = null;
  _clearRemountCache();
});

describe("B方案：per-message 内联 batch 状态条", () => {
  it("T1：start_batch 后发起消息下出现内联条（快照 running）", async () => {
    vi.mocked(apiGetBatchProgress).mockResolvedValue(snap("batch-abc", "running"));
    renderChatPanel();
    await sendMessage("生成 3 个页面");
    fireStartBatchEnd("call-1", "batch-abc");
    await act(async () => { vi.advanceTimersByTime(2000); });
    expect(apiGetBatchProgress).toHaveBeenCalledWith("test-user", "batch-abc");
    expect(screen.getByTestId("batch-inline-batch-abc")).toBeInTheDocument();
  });

  it("T2：turn 结束后输入框可用，发新消息不丢旧条", async () => {
    vi.mocked(apiGetBatchProgress).mockResolvedValue(snap("batch-abc", "running"));
    renderChatPanel();
    await sendMessage("生成 3 个页面");
    fireStartBatchEnd("call-1", "batch-abc");
    await act(async () => { vi.advanceTimersByTime(2000); });
    finishTurn();
    // B方案：turn 结束输入框恢复可用（batch 在后台跑也不锁）
    expect((screen.getByPlaceholderText(/输入消息/) as HTMLTextAreaElement).disabled).toBe(false);
    await sendMessage("再问个别的事");
    // 旧 batch 的内联条还在（发新消息不清 map）
    expect(screen.getByTestId("batch-inline-batch-abc")).toBeInTheDocument();
  });

  it("T3：两个 batch 各有各的条，互不覆盖", async () => {
    vi.mocked(apiGetBatchProgress).mockImplementation((_u: string, id: string) =>
      Promise.resolve(snap(id, "running")));
    renderChatPanel();
    await sendMessage("生成 A");
    fireStartBatchEnd("call-1", "batch-a");
    await act(async () => { vi.advanceTimersByTime(2000); });
    finishTurn();
    await sendMessage("生成 B");
    fireStartBatchEnd("call-2", "batch-b");
    await act(async () => { vi.advanceTimersByTime(2000); });
    expect(screen.getByTestId("batch-inline-batch-a")).toBeInTheDocument();
    expect(screen.getByTestId("batch-inline-batch-b")).toBeInTheDocument();
  });

  it("T4a：poll 到 completed → done 提示音", async () => {
    vi.mocked(apiGetBatchProgress)
      .mockResolvedValueOnce(snap("batch-abc", "running"))
      .mockResolvedValue(snap("batch-abc", "completed"));
    renderChatPanel();
    await sendMessage("生成 3 个页面");
    fireStartBatchEnd("call-1", "batch-abc");
    finishTurn();
    vi.mocked(playNotifySound).mockClear(); // 隔离 turn 自身的 done 音
    await act(async () => { vi.advanceTimersByTime(2000); });
    await act(async () => { vi.advanceTimersByTime(4000); });
    expect(playNotifySound).toHaveBeenCalledWith("done");
  });

  it("T4b：poll 到 failed → error 提示音", async () => {
    vi.mocked(apiGetBatchProgress)
      .mockResolvedValueOnce(snap("batch-abc", "running"))
      .mockResolvedValue(snap("batch-abc", "failed"));
    renderChatPanel();
    await sendMessage("生成 3 个页面");
    fireStartBatchEnd("call-1", "batch-abc");
    finishTurn();
    vi.mocked(playNotifySound).mockClear();
    await act(async () => { vi.advanceTimersByTime(2000); });
    await act(async () => { vi.advanceTimersByTime(4000); });
    expect(playNotifySound).toHaveBeenCalledWith("error");
  });

  it("T5：提示音开关关闭 → 终态静默", async () => {
    vi.mocked(apiGetBatchProgress)
      .mockResolvedValueOnce(snap("batch-abc", "running"))
      .mockResolvedValue(snap("batch-abc", "completed"));
    renderChatPanel();
    const toggle = screen.getByLabelText("提示音") as HTMLInputElement;
    await act(async () => { fireEvent.click(toggle); });
    expect(toggle.checked).toBe(false);
    await sendMessage("生成 3 个页面");
    fireStartBatchEnd("call-1", "batch-abc");
    finishTurn();
    await act(async () => { vi.advanceTimersByTime(2000); });
    await act(async () => { vi.advanceTimersByTime(4000); });
    expect(playNotifySound).not.toHaveBeenCalled();
  });

  it("T6：切会话 → 旧 strips 消失", async () => {
    vi.mocked(apiGetBatchProgress).mockResolvedValue(snap("batch-abc", "running"));
    sessionById = {
      "s-b": { id: "s-b", title: "B", messages: [], created_at: "2026-01-02T00:00:00Z" },
    };
    renderChatPanel();
    await sendMessage("生成 3 个页面");
    fireStartBatchEnd("call-1", "batch-abc");
    await act(async () => { vi.advanceTimersByTime(2000); });
    expect(screen.getByTestId("batch-inline-batch-abc")).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByTestId("session-b-btn"));
    });
    await waitFor(() => {
      expect(screen.queryByTestId("batch-inline-batch-abc")).not.toBeInTheDocument();
    });
  });

  it("T7：会话重开拉回已终态 batch → strip 在但不响", async () => {
    const persisted = {
      id: "s-a", title: "A", created_at: "2026-01-01T00:00:00Z",
      messages: [
        { id: "m_u", role: "user", content: "生成 3 个页面", ts: "2026-01-01T00:00:00.000Z", status: "complete", tool_results: [] },
        {
          id: "m_a", role: "assistant", content: "已在后台生成", ts: "2026-01-01T00:00:01.000Z",
          status: "complete",
          tool_results: [
            { call_id: "call-1", tool_name: "start_batch", display: "后台批量任务已启动", status: "success", batch_id: "batch-old" },
          ],
        },
      ],
    };
    sessionById = { "s-a": persisted };
    localStorage.setItem(`study_ai_last_session_${window.location.hostname}`, "s-a");
    vi.mocked(apiListSessionBatches).mockResolvedValue([{
      batch_id: "batch-old", status: "completed", root_request: "请求-batch-old",
      total: 1, pending: 0, running: 0, completed: 1, failed: 0,
      updated_at: "2026-09-12T00:00:00.000Z", parent_session_id: "s-a",
    }]);
    vi.mocked(apiGetBatchProgress).mockResolvedValue(snap("batch-old", "completed"));
    renderChatPanel();
    await waitFor(() => {
      expect(screen.getByTestId("batch-inline-batch-old")).toBeInTheDocument();
    });
    await act(async () => { vi.advanceTimersByTime(5000); });
    // 恢复的是历史终态（非本次 transition）→ 不打扰用户
    expect(playNotifySound).not.toHaveBeenCalled();
  });
});
