/**
 * ChatPanel.ask-remount.test.tsx — ask_user 挂起卡片在"重挂载/热重载/SSE 丢失"下的存活。
 *
 * 背景（2026-09-16 Dev 环境死锁复盘，设计文档见
 * plan/tmp/2026-09-16-ask-user-poll-keepalive.md）：
 *   turn parked 在 ask_user(timeout_mode=none) + 占着整 turn 写锁；
 *   第二条消息撞锁 60s lock_timeout；第一观感"锁没释放"，
 *   实为"卡片丢了、无处应答"叠加"新消息撞锁"。
 *
 * 用例映射（每例一条独立路径）：
 *   T1 [R1] in-app remount（_remountCache）恢复卡片 —— 回归锁，常绿。
 *   T2 [R2×P-ask×O-parked] 轮询耗尽保留卡片 —— 缺陷复现，红→绿。
 *   T3 [R2×P-none×O-gone] 无 ask 照旧放弃+清卡 —— 回归锁，常绿。
 *   T4 [R2×P-ask→O-done] keepalive 后 assistant 落盘 → done+清卡 —— 红→绿。
 *   T5 [R4×P-ask] 活跃流 onError 转轮询、卡片保留 —— 红→绿。
 *   T6 [R3] F5 fresh-mount（loadSession）重建卡片 —— 回归锁，常绿。
 *   T7 [D4×parked] 挂起态提交成功 → 清卡+轮询等收尾 —— 红→绿。
 *   T8 [D5] 挂起轮询中 Stop → abort+清卡+无复活轮询 —— 新行为。
 *   T9 [race-2] R4 查询在 flight 中 Stop → 不启动轮询 —— 回归锁（修复前空过）。
 *   T10 [D2-失败] pending-ask 查询失败 → 视为 P-none 照旧放弃 —— 回归锁，常绿。
 *   T11 [idem-1] 重复 tool_call_start 幂等，无双卡 —— 回归锁，常绿。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act, waitFor, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom";
import userEvent from "@testing-library/user-event";
import React from "react";
import { DeviceContext, type DeviceType } from "../../contexts/DeviceContext.js";
import { ChatPanel, _clearRemountCache } from "./ChatPanel.js";
import {
  apiGetSession,
  apiGetPendingAsk,
  apiSubmitAskResponse,
  apiAbortChat,
  apiSendMessage,
} from "../../services/api/index.js";
import type { StreamCallbacks } from "../../services/transport.js";

let capturedCallbacks: StreamCallbacks | null = null;

const PENDING_ASK = {
  ask_id: "m-test-ask-001",
  question: "立体几何你想先从哪个方向入手？",
  options: ["从零开始系统学", "只补证明"],
  allow_free_text: true,
  option_mode: "single",
  required: true,
  timeout_mode: "none",
};

const USER_ONLY_MESSAGES = [
  { role: "user", content: "我想系统学一下立体几何", ts: "2026-01-01T00:00:00Z" },
];

function sessionPayload(messages: unknown[]) {
  return {
    session: {
      id: "s1",
      title: "S1",
      created_at: "2026-01-01T00:00:00Z",
      messages,
    },
  };
}

vi.mock("../../services/api/index.js", () => ({
  apiAbortChat: vi.fn(() => Promise.resolve({ aborted: true })),
  apiGetSessionCacheStats: vi.fn(() => Promise.resolve(null)),
  apiSendMessage: vi.fn((_u: string, _m: string, cb: StreamCallbacks) => {
    capturedCallbacks = cb;
    return new Promise<void>(() => {});
  }),
  apiListSessions: vi.fn(() => Promise.resolve({ sessions: [] })),
  apiGetSession: vi.fn(() => Promise.resolve(sessionPayload(USER_ONLY_MESSAGES))),
  apiCreateSession: vi.fn(() => Promise.resolve({ session: { id: "s-new", messages: [], created_at: "2026-01-01T00:00:00Z" } })),
  apiActivateSession: vi.fn(() => Promise.resolve({ success: true })),
  apiDeleteSession: vi.fn(() => Promise.resolve({ success: true })),
  apiUpdateSessionTitle: vi.fn(() => Promise.resolve({ success: true })),
  apiGetChatRevision: vi.fn(() => Promise.resolve(0)),
  apiGetTurnStatus: vi.fn(() => Promise.resolve({ status: "running" })),
  apiGetPendingAsk: vi.fn(() => Promise.resolve({ ask: PENDING_ASK })),
  apiSubmitAskResponse: vi.fn(() => Promise.resolve({ ok: true })),
  apiGetBatchProgress: vi.fn(() => Promise.resolve(null)),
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
  SessionList: (_props: Record<string, unknown>) =>
    React.createElement("div", { "data-testid": "session-list" }, "SessionList"),
}));

vi.mock("../ToolResultCard/ToolResultCard.js", () => ({
  ToolResultCard: (props: { display: string }) =>
    React.createElement("div", { "data-testid": "tool-result-card" }, props.display),
}));

function renderChatPanel(device: DeviceType = "desktop") {
  return render(
    React.createElement(
      DeviceContext.Provider,
      { value: device },
      React.createElement(ChatPanel, {}),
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

/** 发送消息并驱动一条 ask_user tool_call_start，等挂起卡片出现。 */
async function driveAskUserCard() {
  await sendMessage("我想系统学一下立体几何");
  act(() => {
    getCallbacks().onToolCallStart!(askToolStartArgs() as never);
  });
  await waitFor(() => {
    expect(screen.getByText(/立体几何你想先从哪个方向入手/)).toBeInTheDocument();
  });
}

/** remount（unmount→重渲染）：模拟热重载/desktop↔mobile 切换。 */
function remount(device: DeviceType = "desktop") {
  renderChatPanel(device);
}

/** 推进虚拟时间（轮询步长 2s，耗尽上限约 61.5s）。 */
async function advancePolling(steps: number) {
  for (let i = 0; i < steps; i++) {
    await act(async () => {
      vi.advanceTimersByTime(2000);
    });
  }
}

const CARD_TEXT = /立体几何你想先从哪个方向入手/;

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  localStorage.clear();
  capturedCallbacks = null;
  _clearRemountCache();
  Element.prototype.scrollIntoView = vi.fn();
  // mock 实例在文件内单例：不清 calls 会跨用例污染（T9 的 not-called 断言即受害）。
  // clearAllMocks 只清调用历史，不删实现；实现随后逐项重设。
  vi.clearAllMocks();
  vi.mocked(apiGetSession).mockResolvedValue(sessionPayload(USER_ONLY_MESSAGES) as never);
  vi.mocked(apiGetPendingAsk).mockResolvedValue({ ask: PENDING_ASK } as never);
  vi.mocked(apiSubmitAskResponse).mockResolvedValue({ ok: true } as never);
  vi.mocked(apiAbortChat).mockResolvedValue({ aborted: true } as never);
});

afterEach(() => {
  vi.useRealTimers();
  capturedCallbacks = null;
  _clearRemountCache();
});

describe("ChatPanel ask 卡片：T1 R1 in-app remount 不丢卡片", () => {
  it("unmount→remount 后挂起卡片仍在（_remountCache 恢复）", async () => {
    const { unmount } = renderChatPanel("desktop");
    await driveAskUserCard();
    unmount();

    remount("desktop");
    expect(screen.getByText(CARD_TEXT)).toBeInTheDocument();
  });
});

describe("ChatPanel ask 卡片：T2 R2 轮询耗尽保留卡片", () => {
  it("后端 ask 仍挂起时，60s 轮询耗尽后卡片必须保留（none 档一直等用户）", async () => {
    const { unmount } = renderChatPanel("desktop");
    await driveAskUserCard();
    unmount();

    remount("desktop");
    expect(screen.getByText(CARD_TEXT)).toBeInTheDocument();

    // 走完 30 次 × 2s 轮询上限：修复前调 completeCurrentMessage("timeout") 清卡；
    // 期望：后端有挂起 ask → 重置继续等，卡片保留。
    await advancePolling(40);

    expect(screen.getByText(CARD_TEXT)).toBeInTheDocument();
  });
});

describe("ChatPanel ask 卡片：T3 无 ask 照旧放弃", () => {
  it("后端无挂起 ask 时，轮询耗尽后清卡片、回到空闲（现有行为）", async () => {
    vi.mocked(apiGetPendingAsk).mockResolvedValue({ ask: null } as never);
    const { unmount } = renderChatPanel("desktop");
    await driveAskUserCard();
    unmount();

    remount("desktop");
    expect(screen.getByText(CARD_TEXT)).toBeInTheDocument();
    await advancePolling(40);

    expect(screen.queryByText(CARD_TEXT)).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText(/输入消息/)).not.toBeDisabled();
  });
});

describe("ChatPanel ask 卡片：T4 keepalive 后收尾", () => {
  it("keepalive 期间 assistant 落盘 → done+清卡", async () => {
    // 前 35 次轮询无 assistant（触发至少一次 keepalive 重置），之后落盘。
    let calls = 0;
    vi.mocked(apiGetSession).mockImplementation(() => {
      calls++;
      const done = calls >= 36;
      return Promise.resolve(
        sessionPayload(
          done
            ? [...USER_ONLY_MESSAGES, { role: "assistant", content: "好的，从零开始系统学", ts: "2026-01-01T00:01:00Z" }]
            : USER_ONLY_MESSAGES,
        ) as never,
      );
    });
    const { unmount } = renderChatPanel("desktop");
    await driveAskUserCard();
    unmount();

    remount("desktop");
    await advancePolling(45);

    // 判别式断言：必须是 poll 看到 assistant 落盘走 done 收尾（内容渲染），
    // 且轮询越过了旧的 30 次上限（keepalive 重置生效），而不只是"卡片没了"。
    expect(screen.getByText(/好的，从零开始系统学/)).toBeInTheDocument();
    expect(vi.mocked(apiGetSession).mock.calls.length).toBeGreaterThan(31);
    expect(screen.queryByText(CARD_TEXT)).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText(/输入消息/)).not.toBeDisabled();
  });
});

describe("ChatPanel ask 卡片：T5 R4 活跃流 onError 转轮询", () => {
  it("SSE 出错但后端 ask 仍在 → 不清卡，转入轮询等收尾", async () => {
    renderChatPanel("desktop");
    await driveAskUserCard();

    act(() => {
      getCallbacks().onError!("boom", "provider_error");
    });

    // 修复前：completeCurrentMessage("error") 同步清卡，此处即红。
    await waitFor(() => {
      expect(screen.getByText(CARD_TEXT)).toBeInTheDocument();
    });
    // 转入轮询：apiGetSession 被调用。
    await waitFor(() => {
      expect(vi.mocked(apiGetSession)).toHaveBeenCalled();
    });
  });
});

describe("ChatPanel ask 卡片：T6 R3 F5 重建卡片", () => {
  it("fresh-mount（无 remount cache）经 loadSession 恢复重建卡片", async () => {
    localStorage.setItem(`study_ai_last_session_${window.location.hostname}`, "s1");
    renderChatPanel("desktop");

    await waitFor(() => {
      expect(screen.getByText(CARD_TEXT)).toBeInTheDocument();
    });
  });
});

describe("ChatPanel ask 卡片：T7 挂起态提交", () => {
  it("SSE 已死时提交成功 → 清卡+轮询等收尾（不再卡'提交中'）", async () => {
    const { unmount } = renderChatPanel("desktop");
    await driveAskUserCard();
    unmount();

    // 新实例无 SSE（sseAlive=false）：提交成功后等不到 tool_call_end。
    remount("desktop");
    fireEvent.click(screen.getByText("从零开始系统学"));
    fireEvent.click(screen.getByRole("button", { name: "提交" }));

    await waitFor(() => {
      expect(vi.mocked(apiSubmitAskResponse)).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.objectContaining({ ask_id: PENDING_ASK.ask_id }),
      );
    });
    // 修复前：卡片停留"提交中"（等永远等不到的 tool_call_end），此处红。
    await waitFor(() => {
      expect(screen.queryByText(CARD_TEXT)).not.toBeInTheDocument();
    });
  });
});

describe("ChatPanel ask 卡片：T8 挂起轮询中 Stop", () => {
  it("R4 挂起态点停止 → abort 后端 turn + 清卡 + 无残留轮询", async () => {
    renderChatPanel("desktop");
    await driveAskUserCard();
    act(() => {
      getCallbacks().onError!("boom", "provider_error");
    });
    await waitFor(() => {
      expect(screen.getByText(CARD_TEXT)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "停止生成" }));
    await waitFor(() => {
      expect(vi.mocked(apiAbortChat)).toHaveBeenCalled();
    });
    expect(screen.queryByText(CARD_TEXT)).not.toBeInTheDocument();

    const polled = vi.mocked(apiGetSession).mock.calls.length;
    await advancePolling(5);
    expect(vi.mocked(apiGetSession).mock.calls.length).toBe(polled);
  });
});

describe("ChatPanel ask 卡片：T9 race-2 查询在 flight 中 Stop", () => {
  it("pending-ask 查询未返回前 Stop → resolve 后不启动轮询", async () => {
    let resolveAsk!: (v: unknown) => void;
    vi.mocked(apiGetPendingAsk).mockReturnValue(
      new Promise((r) => {
        resolveAsk = r;
      }) as never,
    );
    renderChatPanel("desktop");
    await driveAskUserCard();
    act(() => {
      getCallbacks().onError!("boom", "provider_error");
    });
    // 查询在 flight 中：点停止。
    fireEvent.click(screen.getByRole("button", { name: "停止生成" }));
    await act(async () => {
      resolveAsk({ ask: PENDING_ASK });
    });
    await advancePolling(5);

    expect(vi.mocked(apiGetSession)).not.toHaveBeenCalled();
  });
});

describe("ChatPanel ask 卡片：T10 pending-ask 查询失败", () => {
  it("查询失败视为无 ask，照旧放弃（fail-safe）", async () => {
    vi.mocked(apiGetPendingAsk).mockRejectedValue(new Error("net down"));
    const { unmount } = renderChatPanel("desktop");
    await driveAskUserCard();
    unmount();

    remount("desktop");
    await advancePolling(40);

    expect(screen.queryByText(CARD_TEXT)).not.toBeInTheDocument();
  });
});

describe("ChatPanel ask 卡片：T11 重复 tool_call_start 幂等", () => {
  it("同一 ask 重复 start 事件不产生双卡", async () => {
    renderChatPanel("desktop");
    await driveAskUserCard();
    act(() => {
      getCallbacks().onToolCallStart!(askToolStartArgs() as never);
    });
    expect(screen.getAllByText(CARD_TEXT)).toHaveLength(1);
  });
});

describe("ChatPanel ask 卡片：T12 keepalive 非法 ask_id", () => {
  it("pending-ask 缺 ask_id 时视为 P-none，耗尽后照旧放弃（不得保留不可提交的卡）", async () => {
    vi.mocked(apiGetPendingAsk).mockResolvedValue({ ask: { ...PENDING_ASK, ask_id: "" } } as never);
    const { unmount } = renderChatPanel("desktop");
    await driveAskUserCard();
    unmount();

    remount("desktop");
    expect(screen.getByText(CARD_TEXT)).toBeInTheDocument();
    await advancePolling(40);

    expect(screen.queryByText(CARD_TEXT)).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText(/输入消息/)).not.toBeDisabled();
  });
});

describe("ChatPanel ask 卡片：T13 fetch-throw 后卡片存活", () => {
  it("SSE 建连失败抛错、后端 ask 仍挂起时 → 不清卡，转入轮询等收尾", async () => {
    let rejectSend!: (e: unknown) => void;
    vi.mocked(apiSendMessage).mockImplementationOnce((_u: string, _m: string, cb: StreamCallbacks) => {
      capturedCallbacks = cb;
      return new Promise<void>((_, rej) => {
        rejectSend = rej;
      });
    });
    renderChatPanel("desktop");
    await sendMessage("我想系统学一下立体几何");
    act(() => {
      getCallbacks().onToolCallStart!(askToolStartArgs() as never);
    });
    await waitFor(() => {
      expect(screen.getByText(CARD_TEXT)).toBeInTheDocument();
    });

    await act(async () => {
      rejectSend(new Error("net down"));
    });

    await waitFor(() => {
      expect(vi.mocked(apiGetSession)).toHaveBeenCalled();
    });
    expect(screen.getByText(CARD_TEXT)).toBeInTheDocument();
  });
});

describe("ChatPanel ask 卡片：T14 提交时 pending-ask 查询失败", () => {
  it("GET 抛错 → 卡片保留、可重试（显示提交失败，不吞卡）", async () => {
    renderChatPanel("desktop");
    await driveAskUserCard();
    vi.mocked(apiGetPendingAsk).mockRejectedValue(new Error("net down"));
    fireEvent.click(screen.getByText("从零开始系统学"));
    fireEvent.click(screen.getByRole("button", { name: "提交" }));

    await waitFor(() => {
      expect(screen.getByText(/提交失败，请重试/)).toBeInTheDocument();
    });
    expect(screen.getByText(CARD_TEXT)).toBeInTheDocument();
    expect(vi.mocked(apiSubmitAskResponse)).not.toHaveBeenCalled();
  });
});

describe("ChatPanel ask 卡片：T15 R4 轮询收尾", () => {
  it("onError 转轮询后 assistant 落盘 → done+清卡+内容渲染", async () => {
    vi.mocked(apiGetSession).mockResolvedValue(
      sessionPayload([
        ...USER_ONLY_MESSAGES,
        { role: "assistant", content: "好的，从零开始系统学", ts: "2026-01-01T00:01:00Z" },
      ]) as never,
    );
    renderChatPanel("desktop");
    await driveAskUserCard();
    act(() => {
      getCallbacks().onError!("boom", "provider_error");
    });

    await waitFor(() => {
      expect(screen.getByText(/好的，从零开始系统学/)).toBeInTheDocument();
    });
    expect(screen.queryByText(CARD_TEXT)).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText(/输入消息/)).not.toBeDisabled();
  });
});

describe("ChatPanel ask 卡片：T16 R2 keepalive 在 flight 中 Stop", () => {
  it("give-up 查询未返回前 Stop → resolve 后不复活轮询、不恢复卡片", async () => {
    let resolveAsk!: (v: unknown) => void;
    const { unmount } = renderChatPanel("desktop");
    await driveAskUserCard();
    unmount();

    remount("desktop");
    vi.mocked(apiGetPendingAsk).mockReturnValue(
      new Promise((r) => {
        resolveAsk = r;
      }) as never,
    );
    await advancePolling(35);

    fireEvent.click(screen.getByRole("button", { name: "停止生成" }));
    expect(screen.queryByText(CARD_TEXT)).not.toBeInTheDocument();
    await act(async () => {
      resolveAsk({ ask: PENDING_ASK });
    });
    const polled = vi.mocked(apiGetSession).mock.calls.length;
    await advancePolling(5);

    expect(vi.mocked(apiGetSession).mock.calls.length).toBe(polled);
    expect(screen.queryByText(CARD_TEXT)).not.toBeInTheDocument();
  });
});

describe("ChatPanel ask 卡片：T17 R4 复用 reconnecting 文案", () => {
  it("onError 转轮询时状态栏显示既有“重新连接中”文案（不新增 key）", async () => {
    renderChatPanel("desktop");
    await driveAskUserCard();
    act(() => {
      getCallbacks().onError!("boom", "provider_error");
    });

    await waitFor(() => {
      expect(screen.getByText(/重新连接中/)).toBeInTheDocument();
    });
    expect(screen.getByText(CARD_TEXT)).toBeInTheDocument();
  });
});

describe("ChatPanel ask 卡片：T18 pending-ask question 非法", () => {
  it("question 为空 → 视为 P-none，耗尽后照旧放弃（D6 empty-1）", async () => {
    vi.mocked(apiGetPendingAsk).mockResolvedValue({ ask: { ...PENDING_ASK, question: "" } } as never);
    const { unmount } = renderChatPanel("desktop");
    await driveAskUserCard();
    unmount();

    remount("desktop");
    await advancePolling(40);

    expect(screen.queryByText(CARD_TEXT)).not.toBeInTheDocument();
  });
});
