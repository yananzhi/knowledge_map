/**
 * ChatPanel.batch-inline.test.tsx — 面板下沉进聊天消息流的 TDD 测试。
 *
 * dev-with-tdd-review Step 3：先写失败测试（面板还在 Layout 层、ChatPanel 未渲染它），
 * 实现（Step 4-A）后翻转/通过。
 *
 * 覆盖正交维度（见 plan/tmp/2026-07-31-batch-panel-inline-and-settings-switch.md）：
 * - D2 batchProgress null / 非 null(running) / 非 null(done 终态)
 * - D4 unmount 恢复（_remountCache 持 batchProgress）
 * - D5 SSE 事件累积进钉顶
 * - D6 清空时机（新 send 清 batchProgress → 钉顶消失）
 * - D7 onBatchProgressChange prop 删除后无残留
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act, waitFor, fireEvent, within } from "@testing-library/react";
import "@testing-library/jest-dom";
import userEvent from "@testing-library/user-event";
import React from "react";
import { DeviceContext, type DeviceType } from "../../contexts/DeviceContext.js";
import { ChatPanel, _clearRemountCache } from "./ChatPanel.js";
import type { StreamCallbacks } from "../../services/transport.js";
import type { ToolResultItem } from "../../services/api/index.js";
import { apiApplyNoteProposal, apiGetNoteProposal, apiGetSession, apiSummarizeNoteFromMessage } from "../../services/api/index.js";
import type { NoteChatTarget, NoteScope, ToolCallResult } from "@knowledge-world/shared";
import {
  registerActiveNoteChatProvider,
  resetActiveNoteChatProviders,
} from "../../services/notes/note-chat-context.js";
import { resetCurrentContextStoreForTests } from "../../services/chat/current-context-store.js";

let capturedCallbacks: StreamCallbacks | null = null;
let lastSendArgs: unknown[] | null = null;

vi.mock("../../services/api/index.js", () => ({
  apiAbortChat: vi.fn(() => Promise.resolve({ aborted: true })),
  // M7-T15：会话缓存视图（默认无数据；需要数字的用例自行 mockResolvedValue）
  apiGetSessionCacheStats: vi.fn(() => Promise.resolve(null)),
  apiSendMessage: vi.fn((...args: unknown[]) => {
    capturedCallbacks = args[2] as StreamCallbacks;
    lastSendArgs = args;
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
  apiGetNoteProposal: vi.fn(() => Promise.resolve({
    proposalId: "a86e1d8b-6464-48d6-8b56-b00f74aa7d18",
    kind: "change",
    status: "ready",
    target: {
      userId: "test-user",
      mapId: "map-1",
      nodeId: "area-notes",
      noteUid: "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced",
    },
    baseRevision: "R1",
    changeCount: 2,
    createdAt: "2026-01-01T00:00:00.000Z",
  })),
  apiApplyNoteProposal: vi.fn(),
  apiDismissNoteProposal: vi.fn(),
  apiSummarizeNoteFromMessage: vi.fn(),
}));

vi.mock("../../services/config.js", () => ({
  getUserId: () => "test-user",
  isDesktopMode: () => false,
}));

vi.mock("../SessionList/SessionList.js", () => ({
  // Phase5：透传 batch toggle（验证 popover 交互；面板本体在 ChatPanel 层）。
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

function renderChatPanel(
  device: DeviceType = "desktop",
  props: Partial<React.ComponentProps<typeof ChatPanel>> = {},
) {
  return render(
    React.createElement(
      DeviceContext.Provider,
      { value: device },
      React.createElement(ChatPanel, props),
    ),
  );
}

/** Type + Enter to send, capturing streaming callbacks. 范式照搬 ChatPanel.test.tsx. */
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
  resetCurrentContextStoreForTests();
  capturedCallbacks = null;
  _clearRemountCache();
  lastSendArgs = null;
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  vi.useRealTimers();
  capturedCallbacks = null;
  _clearRemountCache();
  resetActiveNoteChatProviders();
});

describe("ChatPanel 面板下沉：popover 渲染（Phase5 TDD）", () => {
  // Phase5：钉顶已搬进标题 ▾ 下拉 popover —— 先点 toggle 再断言面板内容。
  function openPopover() {
    fireEvent.click(screen.getByTestId("batch-panel-toggle"));
  }

  it("batchProgress 为 null 时不渲染 BatchProgressPanel", () => {
    renderChatPanel();
    expect(screen.queryByTestId("batch-progress-panel")).not.toBeInTheDocument();
  });

  it("SSE batch_start 后点 toggle 出现 popover 并显示 rootRequest", async () => {
    renderChatPanel();
    await sendMessage("规划 10 个页面");
    act(() => {
      getCallbacks().onBatchProgress!({
        type: "batch_start", batchId: "b1", rootRequest: "规划 10 个页面",
        taskCount: 3, concurrency: 2,
      });
    });
    // popover 默认关闭
    expect(screen.queryByTestId("batch-progress-panel")).not.toBeInTheDocument();
    openPopover();
    expect(screen.getByTestId("batch-progress-panel")).toBeInTheDocument();
    expect(within(screen.getByTestId("batch-progress-panel")).getByText("规划 10 个页面")).toBeInTheDocument();
  });

  it("SSE subtask_start 后 popover 任务树显示该任务（running）", async () => {
    renderChatPanel();
    await sendMessage("规划页面");
    act(() => {
      getCallbacks().onBatchProgress!({
        type: "batch_start", batchId: "b1", rootRequest: "规划页面",
        taskCount: 1, concurrency: 1,
      });
      getCallbacks().onBatchProgress!({
        type: "subtask_start", taskId: "t1", taskType: "page-gen",
        parentId: "root", label: "生成分数页",
      });
    });
    openPopover();
    expect(screen.getByText("[page-gen] 生成分数页")).toBeInTheDocument();
  });

  it("batch_done completed 终态徽章", async () => {
    renderChatPanel();
    await sendMessage("规划页面");
    act(() => {
      getCallbacks().onBatchProgress!({
        type: "batch_start", batchId: "b1", rootRequest: "规划页面",
        taskCount: 1, concurrency: 1,
      });
      getCallbacks().onBatchProgress!({
        type: "batch_done", batchId: "b1", status: "completed", summary: "全部完成",
      });
    });
    openPopover();
    expect(screen.getByTestId("batch-progress-panel")).toBeInTheDocument();
    expect(within(screen.getByTestId("batch-progress-panel")).getByText("已完成")).toBeInTheDocument();
  });

  it("batch_done failed 终态徽章", async () => {
    renderChatPanel();
    await sendMessage("规划页面");
    act(() => {
      getCallbacks().onBatchProgress!({
        type: "batch_start", batchId: "b1", rootRequest: "规划页面",
        taskCount: 1, concurrency: 1,
      });
      getCallbacks().onBatchProgress!({
        type: "batch_done", batchId: "b1", status: "failed", summary: "批次失败",
      });
    });
    openPopover();
    expect(within(screen.getByTestId("batch-progress-panel")).getByText("失败")).toBeInTheDocument();
  });
});

describe("ChatPanel 面板下沉：unmount 恢复（_remountCache 持 batchProgress）", () => {
  it("桌面→移动切换不丢 batchProgress（popover 重开仍在）", async () => {
    const { unmount } = renderChatPanel("desktop");
    await sendMessage("规划页面");
    act(() => {
      getCallbacks().onBatchProgress!({
        type: "batch_start", batchId: "b1", rootRequest: "规划页面",
        taskCount: 1, concurrency: 1,
      });
    });
    fireEvent.click(screen.getByTestId("batch-panel-toggle"));
    expect(screen.getByTestId("batch-progress-panel")).toBeInTheDocument();
    unmount();

    // 重新渲染为 mobile，batchProgress 应经 _remountCache 恢复，popover 重开仍在
    renderChatPanel("mobile");
    await waitFor(() => {
      fireEvent.click(screen.getByTestId("batch-panel-toggle"));
      expect(screen.getByTestId("batch-progress-panel")).toBeInTheDocument();
    });
    expect(within(screen.getByTestId("batch-progress-panel")).getByText("规划页面")).toBeInTheDocument();
  });
});

describe("ChatPanel 面板下沉：onBatchProgressChange prop 已删除", () => {
  it("ChatPanel 不接收 onBatchProgressChange prop 也正常渲染", () => {
    // prop 删除后组件自持 batchProgress，不因缺失该 prop 报错
    renderChatPanel();
    expect(screen.queryByTestId("batch-progress-panel")).not.toBeInTheDocument();
  });
});

describe("ChatPanel note target", () => {
  it("flushes the active note and sends its saved revision as a temporary target", async () => {
    const scope: NoteScope = { userId: "test-user", mapId: "map-1" };
    const noteUid = "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced";
    const flush = vi.fn(async () => true);
    registerActiveNoteChatProvider({
      tabId: "note-tab-1",
      scope,
      flush,
      getTarget: () => ({
        kind: "existing",
        nodeId: "area-notes",
        noteUid,
        revision: "R1",
        source: "page",
        intent: "append",
        readOnly: false,
      }),
    });

    renderChatPanel("desktop", {
      activeTab: {
        id: "note-tab-1",
        title: "面积课笔记",
        type: "note",
        noteScope: scope,
        noteNodeId: "area-notes",
        noteUid,
      },
    });
    await sendMessage("把公式补充完整");
    await waitFor(() => expect(lastSendArgs).not.toBeNull());

    expect(flush).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("current-context-row-note")).toHaveTextContent("面积课笔记");
    const noteTarget = lastSendArgs?.[9] as NoteChatTarget;
    expect(lastSendArgs?.[12]).toMatchObject({ note: { nodeId: "area-notes", noteUid: "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced" }, page: null, exam: null });
    expect(noteTarget).toMatchObject({
      kind: "existing",
      nodeId: "area-notes",
      noteUid,
      revision: "R1",
      source: "page",
      intent: "append",
      readOnly: false,
    });
    expect(noteTarget.requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  });

  it("shows the current note row from the opened note tab (even before its provider registers)", () => {
    const scope: NoteScope = { userId: "test-user", mapId: "map-1" };
    renderChatPanel("desktop", {
      activeTab: {
        id: "note-tab-1",
        title: "面积课笔记",
        type: "note",
        noteScope: scope,
        noteNodeId: "area-notes",
        noteUid: "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced",
      },
    });
    expect(screen.getByTestId("current-context-row-note")).toHaveTextContent("面积课笔记");

    act(() => {
      registerActiveNoteChatProvider({
        tabId: "note-tab-1",
        scope,
        flush: async () => true,
        getTarget: () => ({
          kind: "existing",
          nodeId: "area-notes",
          noteUid: "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced",
          revision: "R1",
          source: "page",
          intent: "append",
          readOnly: false,
        }),
      });
    });

    expect(screen.getByTestId("current-context-row-note")).toHaveTextContent("面积课笔记");
  });

  it("clear current note keeps it empty for a send; re-selecting from the menu restores it", async () => {
    const scope: NoteScope = { userId: "test-user", mapId: "map-1" };
    const flush = vi.fn(async () => true);
    const noteUid = "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced";
    registerActiveNoteChatProvider({
      tabId: "note-tab-1",
      scope,
      flush,
      getTarget: () => ({
        kind: "existing",
        nodeId: "area-notes",
        noteUid,
        revision: "R1",
        source: "page",
        intent: "append",
        readOnly: false,
      }),
    });
    renderChatPanel("desktop", {
      activeTab: {
        id: "note-tab-1",
        title: "面积课笔记",
        type: "note",
        noteScope: scope,
        noteNodeId: "area-notes",
        noteUid,
      },
    });

    fireEvent.click(screen.getByTestId("current-context-clear-note"));
    expect(screen.getByTestId("current-context-row-note")).toHaveTextContent("空");
    expect(screen.queryByTestId("note-target-remove")).not.toBeInTheDocument();

    await sendMessage("只聊天，不改笔记");
    await waitFor(() => expect(lastSendArgs).not.toBeNull());
    expect(lastSendArgs?.[9]).toBeUndefined();
    expect(lastSendArgs?.[12]).toMatchObject({ note: null, page: null, exam: null });
    expect(flush).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("current-context-trigger-note"));
    fireEvent.click(screen.getByTestId(`current-context-option-note-${noteUid}`));
    expect(screen.getByTestId("current-context-row-note")).toHaveTextContent("面积课笔记");
  });

  it("does not render a new-note parent picker in the chat input", async () => {
    const scope: NoteScope = { userId: "test-user", mapId: "map-1" };
    registerActiveNoteChatProvider({
      tabId: "note-tab-1",
      scope,
      flush: async () => true,
      getTarget: () => ({
        kind: "existing",
        nodeId: "area-notes",
        noteUid: "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced",
        revision: "R1",
        source: "page",
        intent: "append",
        readOnly: false,
      }),
    });
    renderChatPanel("desktop", {
      activeTab: {
        id: "note-tab-1",
        title: "面积课笔记",
        type: "note",
        noteScope: scope,
        noteNodeId: "area-notes",
        noteUid: "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced",
      },
    });

    expect(screen.queryByTestId("note-target-new-open")).not.toBeInTheDocument();
    expect(screen.queryByTestId("note-target-parent-picker")).not.toBeInTheDocument();
    expect(screen.getByTestId("current-context-row-note")).toHaveTextContent("面积课笔记");
  });

  it("sends no note target when no note tab is open", async () => {
    renderChatPanel("desktop");
    expect(screen.queryByTestId("note-target-new-open")).not.toBeInTheDocument();
    expect(screen.getByTestId("current-context-row-note")).toHaveTextContent("空");

    await sendMessage("新建一篇笔记");
    await waitFor(() => expect(lastSendArgs).not.toBeNull());
    expect(lastSendArgs?.[9]).toBeUndefined();
    expect(lastSendArgs?.[12]).toMatchObject({ note: null, page: null, exam: null });
  });

  it("keeps the input and does not send when the active note target reports an explicit error", async () => {
    const scope: NoteScope = { userId: "test-user", mapId: "map-1" };
    registerActiveNoteChatProvider({
      tabId: "note-tab-1",
      scope,
      flush: async () => true,
      getTarget: () => ({
        kind: "existing",
        nodeId: "area-notes",
        noteUid: "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced",
        revision: "R1",
        source: "selection",
        intent: "replace-selection",
        selection: { from: 11, to: 14 },
        readOnly: false,
      }),
      getTargetError: () => "选区无法映射到正文",
    });
    renderChatPanel("desktop", {
      activeTab: {
        id: "note-tab-1",
        title: "面积课笔记",
        type: "note",
        noteScope: scope,
        noteNodeId: "area-notes",
        noteUid: "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced",
      },
    });

    await sendMessage("只改选中的一句话");
    await waitFor(() => {
      expect(screen.getByText("选区无法映射到正文")).toBeInTheDocument();
    });
    expect(lastSendArgs).toBeNull();
    expect(screen.getByPlaceholderText(/输入消息/)).toHaveValue("只改选中的一句话");
  });

  it("renders a note proposal card from a live tool_call_end result", async () => {
    renderChatPanel();
    await sendMessage("把公式补充完整");
    const noteProposal = {
      proposalId: "a86e1d8b-6464-48d6-8b56-b00f74aa7d18",
      kind: "change" as const,
      changeCount: 2,
    };
    const result: ToolCallResult = {
      tool_name: "propose_note_change",
      args: {},
      result: "success",
      display: "已生成修改建议",
      data: { noteProposal },
    };
    act(() => {
      getCallbacks().onToolCallStart?.({ tool_name: "propose_note_change", args: {}, call_id: "call-note" });
      getCallbacks().onToolCallEnd?.({ call_id: "call-note", result });
    });

    await waitFor(() => {
      expect(screen.getByTestId("note-proposal-card")).toBeInTheDocument();
    });
    expect(screen.getByTestId("note-proposal-card")).toHaveAttribute(
      "data-proposal-id",
      noteProposal.proposalId,
    );
  });

  it("opens a newly created note from a live create suggestion", async () => {
    const createId = "c86e1d8b-6464-48d6-8b56-b00f74aa7d19";
    const createdNodeId = "new-note";
    const createdNoteUid = "8f5f60bb-8c63-46f2-a0a7-b4290dd3a639";
    vi.mocked(apiGetNoteProposal).mockClear();
    vi.mocked(apiGetNoteProposal).mockResolvedValueOnce({
      proposalId: createId,
      kind: "create",
      status: "ready",
      baseRevision: null,
      changeCount: 1,
      createdAt: "2026-01-01T00:00:00.000Z",
      title: "新建笔记",
      parentId: "root",
      parentLabel: "数学",
    });
    vi.mocked(apiApplyNoteProposal).mockClear();
    vi.mocked(apiApplyNoteProposal).mockResolvedValueOnce({
      status: "applied",
      proposalId: createId,
      requestId: "c05cf879-8e0f-46bc-a2d2-f62f82352d47",
      revision: "R2",
      commit: "commit-new",
      beforeCommit: null,
      changeCount: 1,
      existing: false,
      nodeId: createdNodeId,
      noteUid: createdNoteUid,
    });
    const onOpenNote = vi.fn();
    const onLocateNode = vi.fn();
    renderChatPanel("desktop", { onOpenNote, onLocateNode });
    await sendMessage("整理成一篇新笔记");
    act(() => {
      getCallbacks().onToolCallStart?.({ tool_name: "propose_note_create", args: {}, call_id: "call-create" });
      getCallbacks().onToolCallEnd?.({
        call_id: "call-create",
        result: {
          tool_name: "propose_note_create",
          args: {},
          result: "success",
          display: "已生成新建建议",
          data: {
            noteProposal: {
              proposalId: createId,
              kind: "create",
              changeCount: 1,
            },
          },
        },
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId("note-proposal-card")).toHaveAttribute(
        "data-proposal-id",
        createId,
      );
    });
    fireEvent.click(screen.getByTestId("note-proposal-create-apply"));
    await waitFor(() => {
      expect(screen.getByTestId("note-proposal-open-created")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId("note-proposal-open-created"));
    expect(onOpenNote).toHaveBeenCalledWith(
      createdNodeId,
      "新建笔记",
      createdNoteUid,
      false,
      { userId: "test-user", mapId: null },
    );
    fireEvent.click(screen.getByTestId("note-proposal-locate-created"));
    expect(onLocateNode).toHaveBeenCalledWith(createdNodeId);
  });

  it("refreshes the active note after a direct edit_note tool succeeds", async () => {
    const scope: NoteScope = { userId: "test-user", mapId: "map-1" };
    const noteUid = "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced";
    const refreshFromServer = vi.fn(async () => true);
    registerActiveNoteChatProvider({
      tabId: "note-tab-1",
      scope,
      flush: async () => true,
      getTarget: () => ({
        kind: "existing",
        nodeId: "area-notes",
        noteUid,
        revision: "R1",
        source: "page",
        intent: "append",
        readOnly: false,
      }),
      refreshFromServer,
    });

    renderChatPanel("desktop", {
      activeTab: {
        id: "note-tab-1",
        title: "面积课笔记",
        type: "note",
        noteScope: scope,
        noteNodeId: "area-notes",
        noteUid,
      },
    });
    await sendMessage("把公式补充完整");
    act(() => {
      getCallbacks().onToolCallStart?.({ tool_name: "edit_note", args: {}, call_id: "call-note-edit" });
      getCallbacks().onToolCallEnd?.({
        call_id: "call-note-edit",
        result: {
          tool_name: "edit_note",
          args: {},
          result: "success",
          display: "已修改笔记（1 处）；已写入并生成 Git 版本",
          data: { revision: "R2", changeCount: 1 },
        },
      });
    });

    await waitFor(() => {
      expect(refreshFromServer).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByTestId("note-proposal-card")).not.toBeInTheDocument();
  });

  it("summarize-to-note offers three styles and writes the selected style into the active note", async () => {
    const scope: NoteScope = { userId: "test-user", mapId: "map-1" };
    const noteUid = "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced";
    const refreshFromServer = vi.fn(async () => true);
    const flush = vi.fn(async () => true);
    registerActiveNoteChatProvider({
      tabId: "note-tab-1",
      scope,
      flush,
      getTarget: () => ({
        kind: "existing",
        nodeId: "area-notes",
        noteUid,
        revision: "R1",
        source: "page",
        intent: "append",
        readOnly: false,
      }),
      refreshFromServer,
    });
    vi.mocked(apiSummarizeNoteFromMessage).mockClear();
    vi.mocked(apiSummarizeNoteFromMessage).mockResolvedValueOnce({
      mode: "memory",
      markdown: "## 方便记忆\n\n**关键概念**：速度 ──> 位移变化率",
      revision: "R2",
      commit: "commit-2",
      snapshot: {
        nodeId: "area-notes",
        noteUid,
        label: "Note",
        revision: "R2",
        markdown: "Base\n\n## 方便记忆\n\n**关键概念**：速度 ──> 位移变化率\n",
        assets: [],
        canWrite: true,
        linkSourceId: null,
        savedAt: "2026-01-01T00:00:00.000Z",
        history: { available: true, lastCommit: "commit-2", pending: false },
      },
    });
    vi.mocked(apiGetSession).mockResolvedValue({
      session: {
        id: "s1",
        title: "S1",
        created_at: "2026-01-01T00:00:00Z",
        messages: [{
          id: "answer-1",
          role: "assistant",
          content: "Answer body",
          ts: "2026-01-01T00:00:00Z",
          status: "complete",
          tool_results: [],
          images: [],
        }],
      },
    } as Awaited<ReturnType<typeof apiGetSession>>);

    renderChatPanel("desktop", {
      activeTab: {
        id: "note-tab-1",
        title: "Note",
        type: "note",
        noteScope: scope,
        noteNodeId: "area-notes",
        noteUid,
      },
    });
    await sendMessage("Explain this");
    await act(async () => {
      getCallbacks().onChunk("Answer body");
      getCallbacks().onDone({});
    });

    const button = await waitFor(() => {
      const element = document.querySelector('[data-testid^="summarize-to-note-"]');
      expect(element).not.toBeNull();
      return element as HTMLButtonElement;
    });
    expect(button).toHaveTextContent("总结至笔记");
    expect(document.querySelector('[data-testid^="write-answer-to-note-"]')).toBeNull();
    fireEvent.click(button);

    expect(await screen.findByTestId("summarize-to-note-1-detailed")).toHaveTextContent("详细总结");
    expect(screen.getByTestId("summarize-to-note-1-classic")).toHaveTextContent("经典总结");
    expect(screen.getByTestId("summarize-to-note-1-memory")).toHaveTextContent("方便记忆总结");
    fireEvent.click(screen.getByTestId("summarize-to-note-1-memory"));

    await waitFor(() => {
      expect(apiSummarizeNoteFromMessage).toHaveBeenCalledWith(
        scope,
        expect.objectContaining({
          sessionId: "s-new",
          answerId: "answer-1",
          mode: "memory",
          target: {
            kind: "existing",
            nodeId: "area-notes",
            noteUid,
            baseRevision: "R1",
          },
        }),
      );
    });
    expect(flush).toHaveBeenCalled();
    expect(refreshFromServer).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(screen.getByTestId("summarize-to-note-applied-1")).toHaveTextContent("已总结并写入笔记（方便记忆总结）");
    });
  });

  it("shows an error when summarize-to-note fails without claiming success", async () => {
    const scope: NoteScope = { userId: "test-user", mapId: "map-1" };
    const noteUid = "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced";
    registerActiveNoteChatProvider({
      tabId: "note-tab-1",
      scope,
      flush: async () => true,
      getTarget: () => ({
        kind: "existing",
        nodeId: "area-notes",
        noteUid,
        revision: "R1",
        source: "page",
        intent: "append",
        readOnly: false,
      }),
      refreshFromServer: vi.fn(async () => true),
    });
    vi.mocked(apiSummarizeNoteFromMessage).mockClear();
    vi.mocked(apiSummarizeNoteFromMessage).mockRejectedValueOnce(new Error("总结模型暂时不可用"));
    vi.mocked(apiGetSession).mockResolvedValue({
      session: {
        id: "s1",
        title: "S1",
        created_at: "2026-01-01T00:00:00Z",
        messages: [{
          id: "answer-1",
          role: "assistant",
          content: "Answer body",
          ts: "2026-01-01T00:00:00Z",
          status: "complete",
          tool_results: [],
          images: [],
        }],
      },
    } as Awaited<ReturnType<typeof apiGetSession>>);

    renderChatPanel("desktop", {
      activeTab: {
        id: "note-tab-1",
        title: "Note",
        type: "note",
        noteScope: scope,
        noteNodeId: "area-notes",
        noteUid,
      },
    });
    await sendMessage("Explain this");
    await act(async () => {
      getCallbacks().onChunk("Answer body");
      getCallbacks().onDone({});
    });

    const button = await waitFor(() => {
      const element = document.querySelector('[data-testid^="summarize-to-note-"]');
      expect(element).not.toBeNull();
      return element as HTMLButtonElement;
    });
    fireEvent.click(button);
    fireEvent.click(await screen.findByTestId("summarize-to-note-1-classic"));

    await waitFor(() => {
      expect(screen.getByTestId("summarize-to-note-error-1")).toHaveTextContent("总结模型暂时不可用");
    });
    expect(screen.queryByTestId("summarize-to-note-applied-1")).not.toBeInTheDocument();
  });
});
