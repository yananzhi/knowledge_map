/**
 * ChatPanel.session-batch-restore.test.tsx — 切会话/刷新后按发起会话恢复下拉。
 *
 * 后端 TaskBatch.parentSessionId 落盘即真相，但 batchProgress 是 per-turn 内存态：
 * 挂载恢复（localStorage 会话）时按 sessionId 拉列表——
 * - 有在跑 → 恢复最新在跑快照 + toggle 高亮可点，点开 popover 见任务树
 * - 全终态 completed → toggle 可点 + 绿点，点开见终态
 * - 无 batch → toggle 置灰
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import { DeviceContext } from "../../contexts/DeviceContext.js";
import { ChatPanel, _clearRemountCache } from "./ChatPanel.js";
import { apiGetBatchProgress, apiListSessionBatches } from "../../services/api/index.js";

vi.mock("../../services/api/index.js", () => ({
  apiAbortChat: vi.fn(() => Promise.resolve({ aborted: true })),
  apiGetSessionCacheStats: vi.fn(() => Promise.resolve(null)),
  apiSendMessage: vi.fn(() => new Promise<void>(() => {})),
  apiListSessions: vi.fn(() => Promise.resolve({
    sessions: [{
      id: "s1", title: "S1",
      created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
      message_count: 0,
    }],
  })),
  apiGetSession: vi.fn(() => Promise.resolve({
    session: {
      id: "s1", title: "S1",
      created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
      messages: [],
    },
  })),
  apiCreateSession: vi.fn(() => Promise.resolve({ session: { id: "s-new", messages: [], created_at: "2026-01-01T00:00:00Z" } })),
  apiActivateSession: vi.fn(() => Promise.resolve({ success: true })),
  apiDeleteSession: vi.fn(() => Promise.resolve({ success: true })),
  apiUpdateSessionTitle: vi.fn(() => Promise.resolve({ success: true })),
  apiGetChatRevision: vi.fn(() => Promise.resolve(0)),
  apiGetTurnStatus: vi.fn(() => Promise.resolve({ status: "idle" })),
  apiGetGuidance: vi.fn(() => Promise.resolve({ words: [], is_fallback: false })),
  apiGetConfig: vi.fn(() => Promise.resolve({
    _version: 4, privacyPolicyAccepted: false, active_llm: "test-llm",
    llms: { "test-llm": { protocol: "openai", provider: "test", model: "m", base_url: "http://x" } },
  })),
  apiGetBatchProgress: vi.fn(),
  apiListSessionBatches: vi.fn(),
}));

vi.mock("../../services/config.js", () => ({
  getUserId: () => "test-user",
  isDesktopMode: () => false,
}));

// 透传 mock：复刻真实 SessionList 的 toggle 使能/dot 逻辑（真实组件另有单测）。
vi.mock("../SessionList/SessionList.js", () => ({
  SessionList: (props: Record<string, unknown>) => {
    const running = (props.batchRunningCount as number ?? 0) > 0;
    const terminal = !running ? (props.batchTerminalStatus as string | null ?? null) : null;
    const interactive = running || terminal !== null;
    return React.createElement(
      "div",
      { "data-testid": "session-list" },
      props.onToggleBatchPanel
        ? React.createElement(
          "button",
          {
            "data-testid": "batch-panel-toggle",
            disabled: !interactive,
            onClick: props.onToggleBatchPanel as () => void,
          },
          "toggle",
          running
            ? React.createElement("span", { "data-testid": "batch-panel-badge" }, String(props.batchRunningCount))
            : null,
          terminal !== null
            ? React.createElement("span", { "data-testid": "batch-panel-dot", "data-status": terminal })
            : null,
        )
        : null,
    );
  },
}));

vi.mock("../ToolResultCard/ToolResultCard.js", () => ({
  ToolResultCard: (props: { display: string }) =>
    React.createElement("div", { "data-testid": "tool-result-card" }, props.display),
}));

const LS_KEY = `study_ai_last_session_${window.location.hostname}`;

const RUNNING_SNAP = {
  batchId: "batch-s1-a",
  status: "running",
  rootRequest: "会话 s1 的批量任务",
  total: 1,
  pending: 0,
  running: 1,
  completed: 0,
  failed: 0,
  tasks: [
    { taskId: "t1", taskType: "page-gen", parentId: "root", label: "分数页", status: "running" },
  ],
  updatedAt: "2026-09-12T00:00:00.000Z",
};

const DONE_SNAP = {
  ...RUNNING_SNAP,
  status: "completed",
  running: 0,
  completed: 1,
  tasks: [
    { taskId: "t1", taskType: "page-gen", parentId: "root", label: "分数页", status: "completed", reportSummary: "建好" },
  ],
};

function runningRows() {
  return [{
    batch_id: "batch-s1-a", status: "running", root_request: "会话 s1 的批量任务",
    total: 1, pending: 0, running: 1, completed: 0, failed: 0,
    updated_at: "2026-09-12T00:00:00.000Z", parent_session_id: "s1",
  }];
}

function doneRows() {
  return [{
    batch_id: "batch-s1-a", status: "completed", root_request: "会话 s1 的批量任务",
    total: 1, pending: 0, running: 0, completed: 1, failed: 0,
    updated_at: "2026-09-12T00:00:00.000Z", parent_session_id: "s1",
  }];
}

function renderWithSession() {
  localStorage.setItem(LS_KEY, "s1");
  return render(
    React.createElement(
      DeviceContext.Provider,
      { value: "desktop" },
      React.createElement(ChatPanel, {}),
    ),
  );
}

async function flush() {
  await act(async () => { vi.advanceTimersByTime(0); });
  await act(async () => { vi.advanceTimersByTime(0); });
  await act(async () => { vi.advanceTimersByTime(0); });
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  localStorage.clear();
  _clearRemountCache();
  Element.prototype.scrollIntoView = vi.fn();
  vi.mocked(apiListSessionBatches).mockReset().mockResolvedValue([]);
  vi.mocked(apiGetBatchProgress).mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  _clearRemountCache();
});

describe("ChatPanel 会话 batch 恢复", () => {
  it("有在跑 → 恢复快照，toggle 高亮，点开见任务树", async () => {
    vi.mocked(apiListSessionBatches).mockResolvedValue(runningRows());
    vi.mocked(apiGetBatchProgress).mockResolvedValue(RUNNING_SNAP);
    renderWithSession();
    await flush();
    expect(apiListSessionBatches).toHaveBeenCalledWith("test-user", "s1");
    expect(apiGetBatchProgress).toHaveBeenCalledWith("test-user", "batch-s1-a");
    const toggle = screen.getByTestId("batch-panel-toggle") as HTMLButtonElement;
    expect(toggle.disabled).toBe(false);
    expect(screen.getByTestId("batch-panel-badge")).toBeInTheDocument();
    fireEvent.click(toggle);
    expect(screen.getByTestId("batch-panel-popover")).toBeInTheDocument();
    expect(screen.getByTestId("batch-progress-panel")).toBeInTheDocument();
  });

  it("全终态 completed → toggle 可点 + 绿点，点开见终态", async () => {
    vi.mocked(apiListSessionBatches).mockResolvedValue(doneRows());
    vi.mocked(apiGetBatchProgress).mockResolvedValue(DONE_SNAP);
    renderWithSession();
    await flush();
    const toggle = screen.getByTestId("batch-panel-toggle") as HTMLButtonElement;
    expect(toggle.disabled).toBe(false);
    expect(screen.getByTestId("batch-panel-dot").getAttribute("data-status")).toBe("completed");
    fireEvent.click(toggle);
    expect(screen.getByTestId("batch-panel-popover")).toBeInTheDocument();
  });

  it("无 batch → toggle 置灰", async () => {
    vi.mocked(apiListSessionBatches).mockResolvedValue([]);
    renderWithSession();
    await flush();
    expect((screen.getByTestId("batch-panel-toggle") as HTMLButtonElement).disabled).toBe(true);
    expect(apiGetBatchProgress).not.toHaveBeenCalled();
  });
});
