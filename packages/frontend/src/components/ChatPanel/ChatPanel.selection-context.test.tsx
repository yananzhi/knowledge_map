import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import type { SelectionContext } from "@knowledge-world/shared";
import { DeviceContext, type DeviceType } from "../../contexts/DeviceContext.js";
import { ChatPanel, type ChatPanelHandle, _clearRemountCache } from "./ChatPanel.js";
import type { StreamCallbacks } from "../../services/transport.js";

const mocks = vi.hoisted(() => ({
  apiSendMessage: vi.fn(),
  apiGetSession: vi.fn(),
}));

vi.mock("../../services/api/index.js", () => ({
  apiAbortChat: vi.fn(() => Promise.resolve({ aborted: true })),
  apiGetSessionCacheStats: vi.fn(() => Promise.resolve(null)),
  apiSendMessage: mocks.apiSendMessage,
  apiListSessions: vi.fn(() =>
    Promise.resolve({
      sessions: [
        { id: "session-a", title: "Session A", created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z", message_count: 2, archived: false },
      ],
      active_session_id: "session-a",
    }),
  ),
  apiGetSession: mocks.apiGetSession,
  apiCreateSession: vi.fn(() =>
    Promise.resolve({ session: { id: "session-new", messages: [], created_at: "2026-01-03T00:00:00Z" } }),
  ),
  apiActivateSession: vi.fn(() => Promise.resolve({ success: true })),
  apiDeleteSession: vi.fn(() => Promise.resolve({ success: true })),
  apiUpdateSessionTitle: vi.fn(() => Promise.resolve({ success: true })),
  apiGetChatRevision: vi.fn(() => Promise.resolve(0)),
  apiGetTurnStatus: vi.fn(() => Promise.resolve({ status: "idle" })),
  apiGetGuidance: vi.fn(() => Promise.resolve({ words: [], is_fallback: true })),
  apiGetConfig: vi.fn(() =>
    Promise.resolve({
      _version: 4,
      privacyPolicyAccepted: true,
      active_llm: "test-llm",
      llms: { "test-llm": { protocol: "openai" as const, provider: "test", model: "test-model", base_url: "http://test" } },
    }),
  ),
  apiGetBatchProgress: vi.fn(() => Promise.resolve(null)),
  apiListSessionBatches: vi.fn(() => Promise.resolve([])),
  apiGetLlmCatalog: vi.fn(() => Promise.resolve({ models: [], active_llm: null })),
  apiSubmitAskResponse: vi.fn(() => Promise.resolve({ ok: true })),
  apiGetPendingAsk: vi.fn(() => Promise.resolve({ ask: null })),
  apiCreateNoteProposalFromMessage: vi.fn(),
}));

vi.mock("../../services/config.js", () => ({
  getUserId: () => "test-user",
  isDesktopMode: () => false,
}));

vi.mock("../SessionList/SessionList.js", () => ({
  SessionList: () => React.createElement("div", { "data-testid": "session-list" }),
}));

vi.mock("../ToolResultCard/ToolResultCard.js", () => ({
  ToolResultCard: () => null,
}));

const selectionContext: SelectionContext = {
  text: "大气压强产生的原因是空气受到重力作用",
  truncated: false,
  source: { type: "page", nodeId: "atmospheric-pressure-intro", pageTitle: "大气压强" },
  location: { headingPath: ["大气压强", "一、大气压强的存在"], startOffset: 412, endOffset: 438 },
};

function renderChatPanel(ref?: React.Ref<ChatPanelHandle>) {
  return render(
    React.createElement(
      DeviceContext.Provider,
      { value: "desktop" as DeviceType },
      React.createElement(ChatPanel, { ref }),
    ),
  );
}

async function waitForLoaded() {
  await waitFor(() => {
    expect(screen.queryByText(/加载会话中/)).not.toBeInTheDocument();
  }, { timeout: 3000 });
  expect(screen.getByPlaceholderText(/输入消息/)).toBeInTheDocument();
}

describe("ChatPanel sendMessageWithSelection", () => {
  beforeEach(() => {
    _clearRemountCache();
    localStorage.clear();
    mocks.apiSendMessage.mockReset();
    mocks.apiGetSession.mockReset();
    mocks.apiGetSession.mockResolvedValue({
      session: {
        id: "session-a",
        title: "Session A",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
        messages: [],
      },
    });
    mocks.apiSendMessage.mockImplementation((...args: unknown[]) => {
      const callbacks = args[2] as StreamCallbacks;
      callbacks.onChunk?.("好的，我来解释");
      callbacks.onDone?.({});
      return Promise.resolve();
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("sends immediately with selectionContext (no prefill) and renders the quote card", async () => {
    const ref = React.createRef<ChatPanelHandle>();
    renderChatPanel(ref);
    await waitForLoaded();

    await act(async () => {
      ref.current!.sendMessageWithSelection("请再详细解释一下", selectionContext);
    });

    await waitFor(() => {
      expect(mocks.apiSendMessage).toHaveBeenCalled();
    });
    const args = mocks.apiSendMessage.mock.calls[0]!;
    expect(args[1]).toBe("请再详细解释一下");
    expect(args[10]).toEqual(selectionContext);

    const card = await screen.findByTestId("selection-context-card");
    expect(card).toHaveTextContent("学习页面《大气压强》");
    expect(card).toHaveTextContent("大气压强产生的原因是空气受到重力作用");
    // 输入框未被预填（直接发送，不经过输入框）
    expect(screen.getByPlaceholderText(/输入消息/)).toHaveValue("");
  });

  it("renders the quote card for persisted messages loaded from the session", async () => {
    mocks.apiGetSession.mockResolvedValue({
      session: {
        id: "session-a",
        title: "Session A",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
        messages: [
          {
            id: "m1",
            role: "user",
            content: "请再详细解释一下",
            ts: "2026-01-01T00:00:00Z",
            status: "complete",
            tool_results: [],
            images: [],
            selection_context: selectionContext,
          },
          {
            id: "m2",
            role: "assistant",
            content: "好的",
            ts: "2026-01-01T00:00:01Z",
            status: "complete",
            tool_results: [],
            images: [],
          },
        ],
      },
    });
    localStorage.setItem(`study_ai_last_session_${window.location.hostname}`, "session-a");
    renderChatPanel();
    await waitForLoaded();
    const card = await screen.findByTestId("selection-context-card");
    expect(card).toHaveTextContent("学习页面《大气压强》");
    expect(card).toHaveTextContent("大气压强产生的原因是空气受到重力作用");
  });
});
