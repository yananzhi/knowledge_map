/**
 * ChatPanel.visual-review-banner-layout.test.tsx — 视觉审核横幅「撑满整列」的回归守卫。
 *
 * 现场（用户真机截图）：`html_validation_warning` 送来的视觉审核报告是一整块长文本，
 * ChatPanel 用 `flexShrink: 0` 的块直接把它铺出来，**没给 maxHeight、没给 overflow**
 * （ChatPanel.tsx:1922-1965）⇒ 它永远拿满内容高度。整列里唯一能压的是
 * `flex:1; minHeight:0` 的 Messages（:2014），于是报告越长 Messages 越扁，
 * 超过整列高度后把输入区顶出容器，被根的 `overflow:hidden` 裁掉。
 *
 * 真 Chromium 实测（plan/tmp/layout-probe/，1440×900 窗口）：
 *   报告 1042 字 → 横幅 704px / Messages 87px
 *   报告 2904 字 → 横幅 1815px / Messages 24px / 输入框 bottom 1949 > 视口 900 ⇒ 输入框不可见
 *
 * jsdom 不做排版、量不到高度，所以这里锁的是**布局契约**：
 * 报告正文必须装在「封顶 + 内部滚动」的容器里，长串必须可断行。
 * 真实像素由 plan/tmp/layout-probe/{replica.html,probe.mjs} 覆盖。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, fireEvent, within } from "@testing-library/react";
import "@testing-library/jest-dom";
import userEvent from "@testing-library/user-event";
import React from "react";
import { DeviceContext, type DeviceType } from "../../contexts/DeviceContext.js";
import { ChatPanel, _clearRemountCache } from "./ChatPanel.js";
import type { StreamCallbacks } from "../../services/transport.js";

let capturedCallbacks: StreamCallbacks | null = null;

vi.mock("../../services/api/index.js", () => ({
  apiAbortChat: vi.fn(() => Promise.resolve({ aborted: true })),
  apiGetSessionCacheStats: vi.fn(() => Promise.resolve(null)),
  apiSendMessage: vi.fn((_userId: string, _message: string, callbacks: StreamCallbacks) => {
    capturedCallbacks = callbacks;
    return new Promise<void>(() => {});
  }),
  apiListSessions: vi.fn(() => Promise.resolve({ sessions: [] })),
  apiGetSession: vi.fn(() => Promise.resolve({ session: null })),
  apiCreateSession: vi.fn(() =>
    Promise.resolve({ session: { id: "session-new", messages: [], created_at: "2026-01-03T00:00:00Z" } }),
  ),
  apiActivateSession: vi.fn(() => Promise.resolve({ success: true })),
  apiDeleteSession: vi.fn(() => Promise.resolve({ success: true })),
  apiUpdateSessionTitle: vi.fn(() => Promise.resolve({ success: true })),
  apiGetChatRevision: vi.fn(() => Promise.resolve(0)),
  apiGetTurnStatus: vi.fn(() => Promise.resolve({ status: "idle" })),
  apiGetGuidance: vi.fn(() => Promise.resolve({ words: [], is_fallback: true })),
  apiGetPendingAsk: vi.fn(() => Promise.resolve({ ask: null })),
  apiGetConfig: vi.fn(() =>
    Promise.resolve({
      _version: 4,
      privacyPolicyAccepted: false,
      active_llm: "test-llm",
      llms: { "test-llm": { protocol: "openai" as const, provider: "test", model: "test-model", base_url: "http://test" } },
    }),
  ),
}));

vi.mock("../../services/config.js", () => ({
  getUserId: () => "test-user",
  isDesktopMode: () => false,
}));

vi.mock("../SessionList/SessionList.js", () => ({
  SessionList: () => React.createElement("div", { "data-testid": "session-list" }, "SessionList"),
}));

vi.mock("../ToolResultCard/ToolResultCard.js", () => ({
  ToolResultCard: () => React.createElement("div", { "data-testid": "tool-result-card" }),
}));

/** 视觉审核报告正文末尾的哨兵：用来证明"封顶/滚动"没把文字吞掉 */
const REPORT_TAIL = "【长报告正文末尾标记】";

/**
 * 一张真机量级的长报告：仿 renderVisualReviewReport()（hook.ts:234）的 issues-remain 形态，
 * 一条 finding 的 observed 就能写几百字（critic 会写叙事式判词）。
 */
const LONG_REPORT =
  "**视觉审核**：发现 1 个未解决的问题：\n" +
  "- [medium] 交互拼图 step 2/3 点击「急刹车」后，画面里四名乘客仍直立站在车厢内（与初始帧、与 step 1/3 的姿态基本一致），" +
  "顶部没有出现刹车时应有的红色「惯性！往前扑」文字；按钮下方提示反而变成了「先点『发车』让车跑起来，再点『急刹车』才有效果哦。」。" +
  "对照代码，这句提示只在 state==='idle' 的分支出现（doBrake 的 else 分支），即点击刹车时车并未处于 running 状态，" +
  "因此 doBrake 里 speed=max(speed,6)、state='braking'、tilt 增大到 1.15 的刹车逻辑完全没有执行。也就是说，" +
  "这组 3 步采集里从头到尾都没有出现「急刹车 → 乘客向前扑倒 → 红色惯性文字」这一核心画面（应为：点击「急刹车」后应能看到车减速停下、" +
  "乘客上半身因惯性向前扑倒，并出现红色「惯性！往前扑」提示文字）。" +
  REPORT_TAIL;

function renderChatPanel() {
  return render(
    React.createElement(
      DeviceContext.Provider,
      { value: "desktop" as DeviceType },
      React.createElement(ChatPanel, {}),
    ),
  );
}

async function waitForLoad() {
  await waitFor(() => {
    expect(screen.queryByTestId("session-list")).toBeTruthy();
  }, { timeout: 3000 });
}

/** 发一条消息拿到流回调（与 validation-warning.test.tsx 同法），再灌入警告事件 */
async function sendMessageAndCollectCallbacks() {
  const user = userEvent.setup();
  const textarea = screen.getByPlaceholderText(/输入消息/);
  fireEvent.change(textarea, { target: { value: "生成页面" } });
  await user.click(screen.getByRole("button", { name: "发送消息" }));
  await waitFor(() => {
    expect(capturedCallbacks).not.toBeNull();
  });
}

async function emitWarning(errors: string[]) {
  capturedCallbacks!.onValidationWarning!({ node_id: "n1", errors });
  await waitFor(() => {
    expect(screen.getByTestId("validation-warning-banner")).toBeInTheDocument();
  });
}

describe("视觉审核横幅布局契约（长报告不得撑满整列）", () => {
  beforeEach(() => {
    _clearRemountCache();
    capturedCallbacks = null;
    localStorage.clear();
    vi.clearAllMocks();
  });

  it("长报告：正文装在 maxHeight 封顶 + overflowY:auto 的滚动容器里（不再撑满整列）", async () => {
    renderChatPanel();
    await waitForLoad();
    await sendMessageAndCollectCallbacks();
    await emitWarning([LONG_REPORT]);

    const scroll = screen.queryByTestId("validation-warning-scroll");
    expect(scroll, "报告正文必须装在一个可滚动的封顶容器里").not.toBeNull();
    expect(scroll!.style.maxHeight).not.toBe("");
    expect(scroll!.style.overflowY).toBe("auto");
  });

  it("长报告：正文容器能断长串（JS 错误栈 / 长 URL 不许横向溢出）", async () => {
    renderChatPanel();
    await waitForLoad();
    await sendMessageAndCollectCallbacks();
    await emitWarning([LONG_REPORT]);

    const scroll = screen.getByTestId("validation-warning-scroll");
    expect(scroll.style.wordBreak).toBe("break-word");
    expect(parseFloat(scroll.style.minWidth)).toBe(0);
  });

  it("封顶之后文字仍在 DOM 里（滚动不等于丢信息）", async () => {
    renderChatPanel();
    await waitForLoad();
    await sendMessageAndCollectCallbacks();
    await emitWarning([LONG_REPORT]);

    expect(screen.getByText(new RegExp(REPORT_TAIL))).toBeInTheDocument();
  });

  it("封顶之后 ✕ 仍能关闭整块横幅", async () => {
    const user = userEvent.setup();
    renderChatPanel();
    await waitForLoad();
    await sendMessageAndCollectCallbacks();
    await emitWarning([LONG_REPORT]);

    const banner = screen.getByTestId("validation-warning-banner");
    await user.click(within(banner).getByRole("button", { name: "关闭" }));
    await waitFor(() => {
      expect(screen.queryByTestId("validation-warning-banner")).toBeNull();
    });
  });

  it("多个节点的报告累积（真机就是累积的）时同样封顶", async () => {
    renderChatPanel();
    await waitForLoad();
    await sendMessageAndCollectCallbacks();
    await emitWarning([LONG_REPORT]);
    capturedCallbacks!.onValidationWarning!({ node_id: "n2", errors: ["第二条短报告"] });
    await waitFor(() => {
      expect(screen.getByText(/第二条短报告/)).toBeInTheDocument();
    });

    const scroll = screen.getByTestId("validation-warning-scroll");
    expect(scroll.style.maxHeight).not.toBe("");
    expect(scroll.style.overflowY).toBe("auto");
    // 累积语义不变：两条都在
    expect(screen.getByText(new RegExp(REPORT_TAIL))).toBeInTheDocument();
    expect(screen.getByText(/第二条短报告/)).toBeInTheDocument();
  });
});
