/**
 * ChatPanel.ask-session-isolation.test.tsx — ask_user 卡片的会话隔离回归测试。
 *
 * Bug：会话 A 有未回答的 ask 卡片时，新建会话 / 切换到另一会话，
 * 旧卡片残留到新会话视图（截图：空会话显示旧选择框 + AI正在回复）。
 * 根因：loadSession / handleNewSession / handleDeleteSession 切换会话时
 * 只清了 batchMap，未清 pendingAsk（也未取消旧轮询，keepalive 会把卡 فع set 回来）。
 *
 * 期望：
 * - 新建会话后旧卡片不残留（T1）
 * - 切换到另一会话后旧卡片不残留（T2）
 * - 切回原会话经后端 pending-ask 恢复重建卡片（T3，回归锁）
 *
 * 独立成文件：session-list mock 需支持 A/B 双向切换，避免影响
 * session-clear.test.tsx 的时序。默认落入 frontend:slow（不在 smoke manifest）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act, waitFor, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom";
import userEvent from "@testing-library/user-event";
import React from "react";
import { DeviceContext } from "../../contexts/DeviceContext.js";
import { ChatPanel, _clearRemountCache } from "./ChatPanel.js";
import {
  apiGetSession,
  apiGetPendingAsk,
} from "../../services/api/index.js";
import type { StreamCallbacks } from "../../services/transport.js";
import type { ToolResultItem } from "../../services/api/index.js";

let capturedCallbacks: StreamCallbacks | null = null;
let nextSessionById: Record<string, { id: string; title: string; messages: unknown[]; created_at: string }> | null = null;

const PENDING_ASK = {
  ask_id: "m-test-ask-001",
  question: "立体几何你想先从哪个方向入手？",
  options: ["从零开始系统学", "只补证明"],
  allow_free_text: true,
  option_mode: "single",
  required: true,
  timeout_mode: "none",
};

const CARD_TEXT = /立体几何你想先从哪个方向入手/;

const SESSION_A_IDLE = {
  id: "s-a",
  title: "A",
  created_at: "2026-01-01T00:00:00Z",
  messages: [
    { role: "user", content: "hello A", ts: "2026-01-01T00:00:00Z" },
    { role: "assistant", content: "hi from AI", ts: "2026-01-01T00:00:01Z" },
  ],
};

const SESSION_A_PENDING = {
  id: "s-a",
  title: "A",
  created_at: "2026-01-01T00:00:00Z",
  messages: [
    { role: "user", content: "hello A", ts: "2026-01-01T00:00:00Z" },
    { role: "assistant", content: "hi from AI", ts: "2026-01-01T00:00:01Z" },
    { role: "user", content: "我想系统学一下立体几何", ts: "2026-01-01T00:01:00Z" },
  ],
};

const SESSION_B_EMPTY = {
  id: "s-b",
  title: "B",
  created_at: "2026-01-02T00:00:00Z",
  messages: [],
};

vi.mock("../../services/api/index.js", () => ({
  apiAbortChat: vi.fn(() => Promise.resolve({ aborted: true })),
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
  apiGetPendingAsk: vi.fn(() => Promise.resolve({ ask: null })),
  apiSubmitAskResponse: vi.fn(() => Promise.resolve({ ok: true })),
  apiGetBatchProgress: vi.fn(() => Promise.resolve(null)),
  apiListSessionBatches: vi.fn(() => Promise.resolve([])),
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
        "data-testid": "session-a-btn",
        onClick: () => (props.onSessionSelect as (id: string) => void)("s-a"),
      }, "switch to A"),
      React.createElement("button", {
        "data-testid": "session-b-btn",
        onClick: () => (props.onSessionSelect as (id: string) => void)("s-b"),
      }, "switch to B"),
      React.createElement("button", {
        "data-testid": "new-session-btn",
        onClick: props.onNewSession as () => void,
      }, "new session"),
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

function askToolStartArgs() {
  return {
    call_id: "c-ask-1",
    tool_name: "ask_user",
    args: {
      question: PENDING_ASK.question,
      options: PENDING_ASK.options,
      allow_free_text: true,
      option_mode: "single",
      required: true,
      timeout_mode: "none",
    },
  };
}

/** 在 s-a 中发消息并驱动 ask 卡片，等卡片出现。调用前需已 render + 等 s-a 加载。 */
async function driveAskUserCardInSessionA() {
  await sendMessage("我想系统学一下立体几何");
  await waitFor(() => expect(capturedCallbacks).not.toBeNull());
  act(() => {
    getCallbacks().onToolCallStart!(askToolStartArgs() as never);
  });
  await waitFor(() => {
    expect(screen.getByText(CARD_TEXT)).toBeInTheDocument();
  });
}

const LS_KEY = `study_ai_last_session_${window.location.hostname}`;

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  localStorage.clear();
  capturedCallbacks = null;
  nextSessionById = {
    "s-a": SESSION_A_IDLE,
    "s-b": SESSION_B_EMPTY,
  } as Record<string, { id: string; title: string; messages: unknown[]; created_at: string }>;
  _clearRemountCache();
  Element.prototype.scrollIntoView = vi.fn();
  vi.clearAllMocks();
  // clearAllMocks 后恢复默认实现（apiGetSession 的实现依赖 nextSessionById 闭包，需重设）
  vi.mocked(apiGetSession).mockImplementation((_u: string, sid: string) => {
    const fallback = { id: sid, title: sid, messages: [], created_at: "2026-01-01T00:00:00Z" };
    return Promise.resolve({ session: nextSessionById?.[sid] ?? fallback }) as never;
  });
  vi.mocked(apiGetPendingAsk).mockResolvedValue({ ask: null } as never);
});

afterEach(() => {
  vi.useRealTimers();
  capturedCallbacks = null;
  nextSessionById = null;
  _clearRemountCache();
});

describe("ask 卡片会话隔离：新建/切换不残留，切回恢复", () => {
  it("新建会话后旧 ask 卡片不残留", async () => {
    localStorage.setItem(LS_KEY, "s-a");
    renderChatPanel();
    await waitFor(() => {
      expect(screen.getByText("hello A")).toBeInTheDocument();
    });

    await driveAskUserCardInSessionA();

    act(() => {
      fireEvent.click(screen.getByTestId("new-session-btn"));
    });

    await waitFor(() => {
      expect(screen.queryByText(CARD_TEXT)).not.toBeInTheDocument();
    });
    // 新会话消息区为空（问候语），不是旧会话内容
    expect(screen.queryByText("hello A")).not.toBeInTheDocument();
  });

  it("切换到另一会话后旧 ask 卡片不残留", async () => {
    localStorage.setItem(LS_KEY, "s-a");
    renderChatPanel();
    await waitFor(() => {
      expect(screen.getByText("hello A")).toBeInTheDocument();
    });

    await driveAskUserCardInSessionA();

    act(() => {
      fireEvent.click(screen.getByTestId("session-b-btn"));
    });

    await waitFor(() => {
      expect(screen.queryByText(CARD_TEXT)).not.toBeInTheDocument();
    });
    // B 是空会话：问候语出现，旧内容消失
    expect(screen.queryByText("hello A")).not.toBeInTheDocument();
  });

  it("切回原会话经后端 pending-ask 恢复重建卡片", async () => {
    localStorage.setItem(LS_KEY, "s-a");
    renderChatPanel();
    await waitFor(() => {
      expect(screen.getByText("hello A")).toBeInTheDocument();
    });

    await driveAskUserCardInSessionA();

    // 切到 B：卡片消失
    act(() => {
      fireEvent.click(screen.getByTestId("session-b-btn"));
    });
    await waitFor(() => {
      expect(screen.queryByText(CARD_TEXT)).not.toBeInTheDocument();
    });

    // 切回 A：后端仍有挂起 ask + trailing user，重建卡片
    nextSessionById = {
      "s-a": SESSION_A_PENDING,
      "s-b": SESSION_B_EMPTY,
    } as Record<string, { id: string; title: string; messages: unknown[]; created_at: string }>;
    vi.mocked(apiGetPendingAsk).mockResolvedValue({ ask: PENDING_ASK } as never);

    act(() => {
      fireEvent.click(screen.getByTestId("session-a-btn"));
    });
    await waitFor(() => {
      expect(screen.getByText(CARD_TEXT)).toBeInTheDocument();
    });
  });
});
