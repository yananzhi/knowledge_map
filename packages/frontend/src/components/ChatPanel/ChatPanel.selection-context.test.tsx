import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { fireEvent, render, screen, act, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import { SELECTION_CONTEXTS_MAX, type SelectionContext } from "@knowledge-world/shared";
import { DeviceContext, type DeviceType } from "../../contexts/DeviceContext.js";
import { ChatPanel, type ChatPanelHandle, _clearRemountCache } from "./ChatPanel.js";
import type { StreamCallbacks } from "../../services/transport.js";
import {
  registerActiveNoteChatProvider,
  resetActiveNoteChatProviders,
} from "../../services/notes/note-chat-context.js";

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
  apiSummarizeNoteFromMessage: vi.fn(),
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
    resetActiveNoteChatProviders();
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

  it("addSelectionToInput fills cards with their own requirements without touching the global textarea; multiple fills send as one multi-card message", async () => {
    const ref = React.createRef<ChatPanelHandle>();
    renderChatPanel(ref);
    await waitForLoaded();
    const secondContext: SelectionContext = {
      ...selectionContext,
      text: "第二段被选中的内容",
    };

    await act(async () => {
      ref.current!.addSelectionToInput("先看第一段", selectionContext);
    });
    expect(mocks.apiSendMessage).not.toHaveBeenCalled();
    // 填入要求归属卡片，不再拼进共享输入框
    expect(screen.getByPlaceholderText(/输入消息/)).toHaveValue("");
    expect(screen.getAllByTestId("pending-selection-card")).toHaveLength(1);
    expect(screen.getByTestId("pending-selection-instruction-0")).toHaveValue("先看第一段");

    await act(async () => {
      ref.current!.addSelectionToInput("再看第二段", secondContext);
    });
    expect(mocks.apiSendMessage).not.toHaveBeenCalled();
    expect(screen.getByPlaceholderText(/输入消息/)).toHaveValue("");
    expect(screen.getAllByTestId("pending-selection-card")).toHaveLength(2);
    expect(screen.getByTestId("pending-selection-instruction-0")).toHaveValue("先看第一段");
    expect(screen.getByTestId("pending-selection-instruction-1")).toHaveValue("再看第二段");

    await act(async () => {
      ref.current!.sendMessage("对比这两段");
    });
    await waitFor(() => {
      expect(mocks.apiSendMessage).toHaveBeenCalledTimes(1);
    });
    const args = mocks.apiSendMessage.mock.calls[0]!;
    expect(args[1]).toBe("对比这两段");
    // Multi-card path uses the dedicated 12th arg; single-card legacy slot stays empty.
    expect(args[10]).toBeUndefined();
    expect(args[11]).toEqual([
      { ...selectionContext, instruction: "先看第一段" },
      { ...secondContext, instruction: "再看第二段" },
    ]);

    await waitFor(() => {
      expect(screen.getAllByTestId("selection-context-card")).toHaveLength(2);
    });
    expect(screen.queryByTestId("pending-selection-cards")).not.toBeInTheDocument();
    const sentCards = screen.getAllByTestId("selection-context-card");
    expect(sentCards[0]).toHaveTextContent("大气压强产生的原因是空气受到重力作用");
    expect(sentCards[0]).toHaveTextContent("先看第一段");
    expect(sentCards[1]).toHaveTextContent("第二段被选中的内容");
    expect(sentCards[1]).toHaveTextContent("再看第二段");
  });

  it("填入引用后待发送卡片区可作为可收缩的滚动区（输入区封顶时不得把工具栏/状态栏顶出）", async () => {
    const ref = React.createRef<ChatPanelHandle>();
    renderChatPanel(ref);
    await waitForLoaded();

    await act(async () => {
      ref.current!.addSelectionToInput("先看第一段", selectionContext);
    });

    const cards = screen.getByTestId("pending-selection-cards");
    // .kw-composer > * 默认 flex-shrink: 0；若这里不覆盖为可收缩，聊天栏高度封顶（60%）时
    // composer 会被压缩、卡片区内容溢出，把工具栏和底部状态栏盖住/顶出可视区。
    expect(cards.style.flexShrink).toBe("1");
    expect(cards.style.minHeight).not.toBe("");
    expect(parseFloat(cards.style.minHeight)).toBe(0);
    expect(cards.style.overflowY).toBe("auto");
    expect(cards.style.maxHeight).toBe("200px");
  });

  it("removes a filled card together with its own requirement before sending", async () => {
    const ref = React.createRef<ChatPanelHandle>();
    renderChatPanel(ref);
    await waitForLoaded();
    const secondContext: SelectionContext = { ...selectionContext, text: "要移除的那一段" };

    await act(async () => {
      ref.current!.addSelectionToInput("第一张的要求", selectionContext);
      ref.current!.addSelectionToInput("第二张的要求", secondContext);
    });
    expect(screen.getAllByTestId("pending-selection-card")).toHaveLength(2);
    expect(screen.getByPlaceholderText(/输入消息/)).toHaveValue("");
    fireEvent.click(screen.getByTestId("pending-selection-remove-0"));
    expect(screen.getAllByTestId("pending-selection-card")).toHaveLength(1);
    expect(screen.getByTestId("pending-selection-card")).toHaveTextContent("要移除的那一段");
    expect(screen.getByTestId("pending-selection-instruction-0")).toHaveValue("第二张的要求");

    await act(async () => {
      ref.current!.sendMessage("只问剩下的");
    });
    await waitFor(() => expect(mocks.apiSendMessage).toHaveBeenCalledTimes(1));
    const args = mocks.apiSendMessage.mock.calls[0]!;
    expect(args[10]).toEqual({ ...secondContext, instruction: "第二张的要求" });
    expect(args[11]).toBeUndefined();
  });

  it("caps pending quote cards at SELECTION_CONTEXTS_MAX and refuses combined sends above the cap", async () => {
    const ref = React.createRef<ChatPanelHandle>();
    renderChatPanel(ref);
    await waitForLoaded();

    await act(async () => {
      for (let i = 0; i < SELECTION_CONTEXTS_MAX + 1; i++) {
        ref.current!.addSelectionToInput(`要求 ${i}`, { ...selectionContext, text: `片段 ${i}` });
      }
    });
    expect(screen.getAllByTestId("pending-selection-card")).toHaveLength(SELECTION_CONTEXTS_MAX);
    expect(screen.getByText(new RegExp(`最多引用 ${SELECTION_CONTEXTS_MAX} 张卡片`))).toBeInTheDocument();

    // 20 pending + 1 from 「发送到会话」 would exceed the server-side cap (400). Refuse client-side instead.
    await act(async () => {
      ref.current!.sendMessageWithSelection("再加一张", { ...selectionContext, text: "第 21 张" });
    });
    expect(mocks.apiSendMessage).not.toHaveBeenCalled();
    expect(screen.getAllByTestId("pending-selection-card")).toHaveLength(SELECTION_CONTEXTS_MAX);

    // Removing one card makes 19 pending + 1 passed = exactly the cap; sending succeeds with 20 cards.
    fireEvent.click(screen.getByTestId("pending-selection-remove-0"));
    expect(screen.getAllByTestId("pending-selection-card")).toHaveLength(SELECTION_CONTEXTS_MAX - 1);
    await act(async () => {
      ref.current!.sendMessageWithSelection("再加一张", { ...selectionContext, text: "第 21 张" });
    });
    await waitFor(() => expect(mocks.apiSendMessage).toHaveBeenCalledTimes(1));
    const args = mocks.apiSendMessage.mock.calls[0]!;
    expect(args[10]).toBeUndefined();
    expect(args[11]).toHaveLength(SELECTION_CONTEXTS_MAX);
  });

  it("edits a pending card's requirement and trims it on send; clearing it omits the field", async () => {
    const ref = React.createRef<ChatPanelHandle>();
    renderChatPanel(ref);
    await waitForLoaded();

    await act(async () => {
      ref.current!.addSelectionToInput("第一版", selectionContext);
    });
    fireEvent.change(screen.getByTestId("pending-selection-instruction-0"), {
      target: { value: "  改后的要求  " },
    });
    expect(screen.getByTestId("pending-selection-instruction-0")).toHaveValue("  改后的要求  ");

    await act(async () => {
      ref.current!.sendMessage("请解释");
    });
    await waitFor(() => expect(mocks.apiSendMessage).toHaveBeenCalledTimes(1));
    let args = mocks.apiSendMessage.mock.calls[0]!;
    expect(args[10]).toEqual({ ...selectionContext, instruction: "改后的要求" });
    expect(await screen.findByTestId("selection-context-instruction")).toHaveTextContent("改后的要求");

    mocks.apiSendMessage.mockClear();
    await act(async () => {
      ref.current!.addSelectionToInput("要清掉", selectionContext);
    });
    expect(screen.getByTestId("pending-selection-instruction-0")).toHaveValue("要清掉");
    fireEvent.change(screen.getByTestId("pending-selection-instruction-0"), {
      target: { value: "   " },
    });
    await act(async () => {
      ref.current!.sendMessage("只保留全局文本");
    });
    await waitFor(() => expect(mocks.apiSendMessage).toHaveBeenCalledTimes(1));
    args = mocks.apiSendMessage.mock.calls[0]!;
    expect(args[1]).toBe("只保留全局文本");
    expect(args[10]).toEqual(selectionContext);
    expect("instruction" in args[10]).toBe(false);
  });

  it("still sends the quoted message when an active note target refuses a normal mapped-selection error", async () => {
    resetActiveNoteChatProviders();
    const getTarget = vi.fn((selectionContexts?: readonly SelectionContext[]) => ({
      kind: "existing" as const,
      nodeId: "area-notes",
      noteUid: "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced",
      revision: "R1",
      source: selectionContexts?.[0]?.location.markdownSelection ? "selection" as const : "page" as const,
      intent: selectionContexts?.[0]?.location.markdownSelection ? "replace-selection" as const : "append" as const,
      ...(selectionContexts?.[0]?.location.markdownSelection
        ? { selection: { from: 1, to: 3 } }
        : {}),
      readOnly: false,
    }));
    registerActiveNoteChatProvider({
      tabId: "note-tab-1",
      scope: { userId: "test-user", mapId: "map-1" },
      flush: async () => true,
      getTarget,
      getTargetError: () => "选区无法映射到正文",
    });
    const ref = React.createRef<ChatPanelHandle>();
    render(
      React.createElement(
        DeviceContext.Provider,
        { value: "desktop" as DeviceType },
        React.createElement(ChatPanel, {
          ref,
          activeTab: {
            id: "note-tab-1",
            title: "面积课笔记",
            type: "note",
            noteScope: { userId: "test-user", mapId: "map-1" },
            noteNodeId: "area-notes",
            noteUid: "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced",
          },
        }),
      ),
    );
    await waitForLoaded();

    await act(async () => {
      ref.current!.sendMessageWithSelection("请解释这段", selectionContext);
    });
    await waitFor(() => expect(mocks.apiSendMessage).toHaveBeenCalledTimes(1));
    expect(getTarget).toHaveBeenCalledWith([selectionContext]);
    const args = mocks.apiSendMessage.mock.calls[0]!;
    expect(args[10]).toEqual(selectionContext);
    const card = await screen.findByTestId("selection-context-card");
    expect(card).toHaveTextContent("大气压强产生的原因是空气受到重力作用");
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
            selection_context: { ...selectionContext, instruction: "请举例说明" },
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
    expect(card).toHaveTextContent("请举例说明");
  });
});
