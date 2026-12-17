/**
 * ChatPanel.session-clear.test.tsx — 切换会话清空 batchProgress 钉顶的回归测试。
 *
 * 由隔离子 agent TDD review 发现的 bug：loadSession/handleNewSession/handleDeleteSession
 * 切换会话时未清空 batchProgress，导致上一会话的批次终态徽章残留到新会话视图。
 * 已修复：三处 session 切换点都补了 batchProgressRef.current = null + setBatchProgress(null)。
 *
 * 该测试独立成文件，避免 session-list mock 改造影响 batch-inline.test.tsx 的时序。
 * 用 `await waitFor(capturedCallbacks)` 绕过 isStillStreamingSession 的 ref/effect
 * 同步竞态（activeSessionIdRef 经 useEffect 更新，fake timer 下偶发滞后）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act, waitFor, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom";
import userEvent from "@testing-library/user-event";
import React from "react";
import { DeviceContext } from "../../contexts/DeviceContext.js";
import { ChatPanel, _clearRemountCache } from "./ChatPanel.js";
import type { StreamCallbacks } from "../../services/transport.js";
import type { ToolResultItem } from "../../services/api/index.js";

let capturedCallbacks: StreamCallbacks | null = null;
let nextSessionById: Record<string, { id: string; title: string; messages: unknown[]; created_at: string }> | null = null;

vi.mock("../../services/api/index.js", () => ({
  apiAbortChat: vi.fn(() => Promise.resolve({ aborted: true })),
  // M7-T15：会话缓存视图（默认无数据；需要数字的用例自行 mockResolvedValue）
  apiGetSessionCacheStats: vi.fn(() => Promise.resolve(null)),
  apiSendMessage: vi.fn((_u: string, _m: string, cb: StreamCallbacks) => {
    capturedCallbacks = cb;
    return new Promise<void>(() => {});
  }),
  apiListSessions: vi.fn(() => Promise.resolve({
    sessions: [
      { id: "s-a", title: "A", created_at: "2026-01-01T00:00:00Z", archived: false },
      { id: "s-b", title: "B", created_at: "2026-01-02T00:00:00Z", archived: false },
    ],
  })),
  apiGetSession: vi.fn((_u: string, sid: string) => {
    const fallback = { id: sid, title: sid, messages: [], created_at: "2026-01-01T00:00:00Z" };
    return Promise.resolve({ session: nextSessionById?.[sid] ?? fallback });
  }),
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
}));

vi.mock("../../services/config.js", () => ({
  getUserId: () => "test-user",
  isDesktopMode: () => false,
}));

vi.mock("../SessionList/SessionList.js", () => ({
  SessionList: (props: Record<string, unknown>) =>
    React.createElement("div", { "data-testid": "session-list" },
      React.createElement("button", {
        "data-testid": "session-b-btn",
        onClick: () => (props.onSessionSelect as (id: string) => void)("s-b"),
      }, "switch to B"),
      React.createElement("button", {
        "data-testid": "new-session-btn",
        onClick: props.onNewSession as () => void,
      }, "new session"),
      // Phase5：透传 batch toggle（验证 popover 交互）。
      props.onToggleBatchPanel
        ? React.createElement("button", {
          "data-testid": "batch-panel-toggle",
          onClick: props.onToggleBatchPanel as () => void,
        }, "toggle")
        : null,
    ),
}));

vi.mock("../ToolResultCard/ToolResultCard.js", () => ({
  ToolResultCard: (props: ToolResultItem) =>
    React.createElement("div", { "data-testid": "tool-result-card" }, props.display),
}));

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

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  localStorage.clear();
  capturedCallbacks = null;
  nextSessionById = null;
  _clearRemountCache();
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  vi.useRealTimers();
  capturedCallbacks = null;
  nextSessionById = null;
  _clearRemountCache();
});

describe("切换会话清空 batchProgress（Phase5：经 popover 查看）", () => {
  function openPopover() {
    fireEvent.click(screen.getByTestId("batch-panel-toggle"));
  }

  it("loadSession 切换到另一会话后终态徽章不残留", async () => {
    renderChatPanel();
    await sendMessage("规划页面");
    // 等 apiSendMessage 注入回调，避开 activeSessionIdRef 同步竞态
    await waitFor(() => expect(capturedCallbacks).not.toBeNull());
    act(() => {
      getCallbacks().onBatchProgress!({
        type: "batch_start", batchId: "b1", rootRequest: "规划页面",
        taskCount: 1, concurrency: 1,
      });
      getCallbacks().onBatchProgress!({
        type: "batch_done", batchId: "b1", status: "completed", summary: "完成",
      });
    });
    openPopover();
    await waitFor(() => {
      expect(screen.getByTestId("batch-progress-panel")).toBeInTheDocument();
    });

    // 切换到 session B
    nextSessionById = {
      "s-b": { id: "s-b", title: "B", messages: [], created_at: "2026-01-02T00:00:00Z" },
    };
    act(() => {
      fireEvent.click(screen.getByTestId("session-b-btn"));
    });

    await waitFor(() => {
      expect(screen.queryByTestId("batch-progress-panel")).not.toBeInTheDocument();
    });
  });

  it("handleNewSession 新建会话后终态徽章不残留", async () => {
    renderChatPanel();
    await sendMessage("规划页面");
    await waitFor(() => expect(capturedCallbacks).not.toBeNull());
    act(() => {
      getCallbacks().onBatchProgress!({
        type: "batch_start", batchId: "b1", rootRequest: "规划页面",
        taskCount: 1, concurrency: 1,
      });
      getCallbacks().onBatchProgress!({
        type: "batch_done", batchId: "b1", status: "failed", summary: "失败",
      });
    });
    openPopover();
    await waitFor(() => {
      expect(screen.getByTestId("batch-progress-panel")).toBeInTheDocument();
    });

    act(() => {
      fireEvent.click(screen.getByTestId("new-session-btn"));
    });

    await waitFor(() => {
      expect(screen.queryByTestId("batch-progress-panel")).not.toBeInTheDocument();
    });
  });
});
