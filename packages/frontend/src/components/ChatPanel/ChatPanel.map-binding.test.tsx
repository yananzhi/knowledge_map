/**
 * ChatPanel 会话—地图硬绑定（前端半）。
 *
 * 后端会话按图隔离且文件自带 map_id；前端 last-session 指针必须同样按图分桶，
 * 否则切图重载后会拿旧图的 sessionId 去新图里查（注定 404 还洗掉指针），
 * 极端下同 ID 会话还会串图展示。本文件锁定：
 * 1. 有地图时读写分桶 key，不碰 legacy 全局 key；
 * 2. 升级时一次性领养 legacy 值；
 * 3. 归属不符的会话拒绝渲染（fail-loud 防线，与后端 readSession 呼应）。
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import { DeviceContext, type DeviceType } from "../../contexts/DeviceContext.js";
import { ChatPanel, _clearRemountCache } from "./ChatPanel.js";
import { apiGetSession } from "../../services/api/index.js";
import { _resetSessionHandoff } from "../../services/session-hint.js";
import type { StreamCallbacks } from "../../services/transport.js";

function makeSession(id: string, content: string, map_id?: string) {
  return {
    id,
    title: id,
    created_at: "2026-01-01T00:00:00Z",
    ...(map_id ? { map_id } : {}),
    messages: [{ id: "m1", role: "assistant", content, ts: "2026-01-01T00:00:00Z", status: "complete" }],
  };
}

const STORE: Record<string, unknown> = {
  "s-a": makeSession("s-a", "map-a home session", "map-a"),
  "s-foreign": makeSession("s-foreign", "map-b intruder session", "map-b"),
  "s-legacy": makeSession("s-legacy", "legacy session without map", undefined),
};

vi.mock("../../services/api/index.js", () => ({
  apiAbortChat: vi.fn(() => Promise.resolve({ aborted: true })),
  apiGetSessionCacheStats: vi.fn(() => Promise.resolve(null)),
  apiSendMessage: vi.fn((_userId: string, _message: string, _callbacks: StreamCallbacks) => new Promise<void>(() => {})),
  apiListSessions: vi.fn(() => Promise.resolve({ sessions: [] })),
  apiGetSession: vi.fn((_userId: string, sessionId: string) =>
    Promise.resolve({ session: STORE[sessionId] ?? null }),
  ),
  apiGetChatRevision: vi.fn(async (): Promise<number> => 0),
  apiGetTurnStatus: vi.fn(async () => ({ status: "idle" as const })),
  apiCreateSession: vi.fn(() => Promise.resolve({ session: { id: "session-new", messages: [], created_at: "2026-01-03T00:00:00Z" } })),
  apiActivateSession: vi.fn(() => Promise.resolve({ success: true })),
  apiDeleteSession: vi.fn(() => Promise.resolve({ success: true })),
  apiUpdateSessionTitle: vi.fn(() => Promise.resolve({ success: true })),
  apiGetGuidance: vi.fn(() => Promise.resolve({ words: [], is_fallback: false })),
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

// 本文件是唯一“有地图”的 ChatPanel 测试：其它文件不 mock 此模块，
// useMapsOptional 返回 null，走 legacy 全局行为（零回归由它们覆盖）。
vi.mock("../../contexts/MapContext.js", () => ({
  useMapsOptional: () => ({ currentMapId: "map-a" }),
}));

vi.mock("../SessionList/SessionList.js", () => ({
  SessionList: () => React.createElement("div", { "data-testid": "session-list" }, "SessionList"),
}));

vi.mock("../ToolResultCard/ToolResultCard.js", () => ({
  ToolResultCard: () => React.createElement("div", { "data-testid": "tool-result-card" }),
}));

vi.mock("./MessageContent.js", () => ({
  MessageContent: (props: { content: string }) => React.createElement("div", { "data-testid": "msg" }, props.content),
}));

function renderChatPanel() {
  return render(
    React.createElement(
      DeviceContext.Provider,
      { value: "desktop" as DeviceType },
      React.createElement(ChatPanel),
    ),
  );
}

const HOST = window.location.hostname;
const LEGACY_KEY = `study_ai_last_session_${HOST}`;
const MAP_A_KEY = `study_ai_last_session_${HOST}_map-a`;

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  localStorage.clear();
  _clearRemountCache();
  _resetSessionHandoff();
  vi.clearAllMocks();
  window.history.replaceState({}, "", "/");
});

afterEach(() => {
  vi.useRealTimers();
  _clearRemountCache();
  _resetSessionHandoff();
  window.history.replaceState({}, "", "/");
});

describe("ChatPanel map binding", () => {
  it("有地图时从分桶 key 恢复，不读 legacy", async () => {
    localStorage.setItem(LEGACY_KEY, "s-foreign");
    localStorage.setItem(MAP_A_KEY, "s-a");

    renderChatPanel();

    await waitFor(() => {
      expect(screen.getByText("map-a home session")).toBeInTheDocument();
    });
    expect(apiGetSession).toHaveBeenCalledWith("test-user", "s-a");
    expect(screen.queryByText("map-b intruder session")).not.toBeInTheDocument();
  });

  it("分桶空时领养 legacy 值并透写", async () => {
    localStorage.setItem(LEGACY_KEY, "s-a");

    renderChatPanel();

    await waitFor(() => {
      expect(screen.getByText("map-a home session")).toBeInTheDocument();
    });
    expect(localStorage.getItem(MAP_A_KEY)).toBe("s-a");
  });

  it("归属不符的会话拒绝渲染并清指针", async () => {
    localStorage.setItem(MAP_A_KEY, "s-foreign");

    renderChatPanel();

    await waitFor(() => {
      expect(apiGetSession).toHaveBeenCalledWith("test-user", "s-foreign");
    });
    // 给 loadSession 的后置清理留一个节拍。
    await waitFor(() => {
      expect(localStorage.getItem(MAP_A_KEY)).toBe(null);
    });
    expect(screen.queryByText("map-b intruder session")).not.toBeInTheDocument();
  });

  it("无 map_id 的老会话照常渲染（向后兼容）", async () => {
    localStorage.setItem(MAP_A_KEY, "s-legacy");

    renderChatPanel();

    await waitFor(() => {
      expect(screen.getByText("legacy session without map")).toBeInTheDocument();
    });
  });
});
