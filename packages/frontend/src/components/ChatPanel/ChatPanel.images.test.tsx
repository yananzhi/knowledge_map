/**
 * ChatPanel 图片附件测试（2026-09-28 chat images）。
 *
 *  I1 选图 → rail 缩略图出现
 *  I2 × 删除 → rail 消失
 *  I3 粘贴图片 → rail 出现
 *  I4 发送携带 images + 乐观气泡含图 + rail 清空
 *  I5 历史消息 images → 经附件路由渲染
 *  I6 非图片文件 → 状态提示且不进 rail
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom";
import userEvent from "@testing-library/user-event";
import React from "react";
import { DeviceContext, type DeviceType } from "../../contexts/DeviceContext.js";
import { ChatPanel, _clearRemountCache } from "./ChatPanel.js";
import type { StreamCallbacks } from "../../services/transport.js";

let capturedSendArgs: unknown[] | null = null;

vi.mock("../../services/api/index.js", () => ({
  apiAbortChat: vi.fn(() => Promise.resolve({ aborted: true })),
  apiGetSessionCacheStats: vi.fn(() => Promise.resolve(null)),
  apiSendMessage: vi.fn((...args: unknown[]) => {
    capturedSendArgs = args;
    return Promise.resolve();
  }),
  apiListSessions: vi.fn(() =>
    Promise.resolve({
      sessions: [
        { id: "session-a", title: "Session A", created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z", message_count: 1, archived: false },
      ],
    }),
  ),
  apiGetSession: vi.fn(() =>
    Promise.resolve({
      session: {
        id: "session-a",
        title: "Session A",
        created_at: "2026-01-01T00:00:00Z",
        messages: [
          {
            role: "user",
            content: "历史看图",
            ts: "2026-01-01T00:00:00Z",
            images: [{ id: "att_0123456789abcdef", mediaType: "image/png", bytes: 100, name: "old.png" }],
          },
          { role: "assistant", content: "收到", ts: "2026-01-01T00:00:01Z" },
        ],
      },
    }),
  ),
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
  ToolResultCard: (props: { display: string }) =>
    React.createElement("div", { "data-testid": "tool-result-card" }, props.display),
}));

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

const PNG_BYTES = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
function pngFile(name = "pic.png"): File {
  return new File([PNG_BYTES], name, { type: "image/png" });
}

describe("ChatPanel image attachments", () => {
  beforeEach(() => {
    _clearRemountCache();
    capturedSendArgs = null;
    localStorage.clear();
    vi.clearAllMocks();
  });

  it("I1: 选图 → rail 缩略图出现", async () => {
    const user = userEvent.setup();
    renderChatPanel();
    await waitForLoad();
    await user.click(screen.getByRole("button", { name: "添加图片" }));
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    expect(fileInput).toBeTruthy();
    await user.upload(fileInput, pngFile());
    await waitFor(() => {
      expect(screen.getByRole("group", { name: "待发送图片" })).toBeInTheDocument();
    });
    expect(screen.getByAltText("pic.png")).toBeInTheDocument();
  });

  it("I2: × 删除 → rail 消失", async () => {
    const user = userEvent.setup();
    renderChatPanel();
    await waitForLoad();
    await user.click(screen.getByRole("button", { name: "添加图片" }));
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    await user.upload(fileInput, pngFile());
    await waitFor(() => screen.getByRole("group", { name: "待发送图片" }));
    await user.click(screen.getByRole("button", { name: "移除图片 pic.png" }));
    expect(screen.queryByRole("group", { name: "待发送图片" })).toBeNull();
  });

  it("I3: 粘贴图片 → rail 出现", async () => {
    renderChatPanel();
    await waitForLoad();
    const textarea = screen.getByPlaceholderText(/输入消息/);
    fireEvent.paste(textarea, {
      clipboardData: { files: [pngFile("pasted.png")] },
    });
    await waitFor(() => {
      expect(screen.getByRole("group", { name: "待发送图片" })).toBeInTheDocument();
    });
    expect(screen.getByAltText("pasted.png")).toBeInTheDocument();
  });

  it("I4: 发送携带 images + 乐观气泡含图 + rail 清空", async () => {
    const user = userEvent.setup();
    renderChatPanel();
    await waitForLoad();
    await user.click(screen.getByRole("button", { name: "添加图片" }));
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    await user.upload(fileInput, pngFile());
    await waitFor(() => screen.getByRole("group", { name: "待发送图片" }));

    const textarea = screen.getByPlaceholderText(/输入消息/);
    await user.type(textarea, "看看");
    fireEvent.change(textarea, { target: { value: "看看" } });
    await user.click(screen.getByRole("button", { name: "发送消息" }));

    await waitFor(() => {
      expect(capturedSendArgs).toBeTruthy();
    });
    // 第 9 个位置参数 = images（见 apiSendMessage 签名）
    const images = capturedSendArgs![8] as Array<{ mediaType: string; data: string; name: string }>;
    expect(images.length).toBe(1);
    expect(images[0].mediaType).toBe("image/png");
    expect(images[0].name).toBe("pic.png");
    expect(typeof images[0].data).toBe("string");
    // rail 已清空（图片随消息发出）
    expect(screen.queryByRole("group", { name: "待发送图片" })).toBeNull();
  });

  it("I5: 历史消息 images → 经附件路由渲染", async () => {
    // ChatPanel 按 LS 会话指针恢复会话：预置指针才会加载 session-a 的历史
    localStorage.setItem("study_ai_last_session_localhost", "session-a");
    renderChatPanel();
    await waitFor(() => {
      expect(screen.getByText("历史看图")).toBeInTheDocument();
    });
    const img = screen.getByAltText("old.png") as HTMLImageElement;
    expect(img.src).toContain("/api/chat/test-user/attachments/att_0123456789abcdef");
  });

  it("I6: 非图片文件 → 状态提示且不进 rail", async () => {
    renderChatPanel();
    await waitForLoad();
    // user-event.upload 会按 accept 过滤 txt（与真实浏览器行为一致但测不到分支），
    // 这里用 fireEvent 直写 files，精确覆盖“类型门”分支。
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    Object.defineProperty(fileInput, "files", {
      value: [new File(["hello"], "a.txt", { type: "text/plain" })],
      configurable: true,
    });
    fireEvent.change(fileInput);
    await waitFor(() => {
      expect(screen.getByText(/不支持的图片格式/)).toBeInTheDocument();
    });
    expect(screen.queryByRole("group", { name: "待发送图片" })).toBeNull();
  });
});
