import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import "@testing-library/jest-dom";
import { DebugPage } from "./DebugPage.js";
import * as api from "../services/api/index.js";

vi.mock("../services/api/index.js", () => ({
  debugApi: {
    process: vi.fn(),
    turns: vi.fn(),
    locks: vi.fn(),
    dataVersion: vi.fn(),
    llmConfig: vi.fn(),
    batches: vi.fn(),
    // M7-T9：会话缓存命中率（默认空；需要行的用例自行 mockResolvedValue）
    cacheHit: vi.fn(),
    pauseBatch: vi.fn(),
    stepBatch: vi.fn(),
    resumeBatch: vi.fn(),
    rerunTask: vi.fn(),
  },
  apiAbortChat: vi.fn(() => Promise.resolve({ aborted: true })),
  getDefaultBaseUrl: () => "http://localhost:3001",
}));

beforeEach(() => {
  window.history.replaceState({}, "", "/debug?token=testtok");
  sessionStorage.removeItem("kw-debug-token");
  const m = vi.mocked(api.debugApi);
  // mockReset clears any leftover once-implementations (mockRejectedValueOnce /
  // mockResolvedValueOnce) from a previous test that were never consumed.
  m.process.mockReset().mockResolvedValue({
    build: { commit: "abc", version: "1.0.0", buildTime: "t" },
    platform: "test",
    arch: "x64",
    nodeVersion: "20",
    pid: 1,
    cwd: "/",
    dataDir: "/data",
    startedAt: 0,
    env: { enableDebugCommits: false, enableReplayApi: false },
  });
  m.turns.mockReset().mockResolvedValue({ turns: [], lastCompleted: null });
  m.locks.mockReset().mockResolvedValue([]);
  m.dataVersion.mockReset().mockResolvedValue({
    currentDataVersion: 4,
    detectedDataVersion: 4,
    currentFormatVersion: 1,
    migrationFailed: false,
  });
  m.llmConfig.mockReset().mockResolvedValue({
    userId: "default",
    protocol: "anthropic",
    provider: "x",
    model: "m",
    baseUrl: "",
    maxTokens: 4096,
    apiKeySet: false,
    apiKeyRedacted: "",
  });
  m.batches.mockReset().mockResolvedValue([]);
  m.cacheHit.mockReset().mockResolvedValue({ sessions: [], unattributed_files: 0 });
  vi.mocked(api.apiAbortChat).mockReset().mockResolvedValue({ aborted: true });
});

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  window.history.replaceState({}, "", "/");
  sessionStorage.removeItem("kw-debug-token");
});

describe("DebugPage - standalone scroll container", () => {
  it("standalone debug page root is a viewport-bounded scroll container (tall content must scroll)", async () => {
    render(<DebugPage />);
    await act(async () => {});

    const shell = document.body.firstElementChild?.firstElementChild as HTMLElement | null;
    expect(shell).not.toBeNull();
    expect(shell!).toHaveStyle({ height: "100vh", overflowY: "auto" });
  });

  it("no-token branch renders inside the same scrollable container", async () => {
    window.history.replaceState({}, "", "/debug"); // no ?token=
    sessionStorage.removeItem("kw-debug-token");

    render(<DebugPage />);
    expect(screen.getByText(/未提供 debug token/)).toBeInTheDocument();

    const shell = document.body.firstElementChild?.firstElementChild as HTMLElement | null;
    expect(shell).not.toBeNull();
    expect(shell!).toHaveStyle({ height: "100vh", overflowY: "auto" });
  });
});

describe("DebugPage - boundary / exception / poll lifecycle", () => {
  function renderShell(): HTMLElement {
    const container = document.body.firstElementChild as HTMLElement | null;
    return container!.firstElementChild as HTMLElement;
  }

  it("boundary: border-box keeps the 100vh box exactly viewport-sized despite Shell padding", async () => {
    render(<DebugPage />);
    await act(async () => {});

    const shell = renderShell();
    // Border-box is the load-bearing detail: a content-box of height:100vh +
    // padding "16px 20px" would total 100vh+32px and be clipped by
    // #root's overflow:hidden at the bottom.
    expect(shell.style.height).toBe("100vh");
    expect(shell.style.boxSizing).toBe("border-box");
    expect(shell.style.padding).toBe("16px 20px");
    expect(shell.style.overflowY).toBe("auto");
  });

  it("boundary: tall content still lives inside the same bounded scroll container", async () => {
    vi.mocked(api.debugApi.turns).mockResolvedValueOnce({
      turns: Array.from({ length: 20 }, (_, i) => ({
        traceId: `trace-${i}`,
        userId: "default",
        sessionId: null,
        userMessagePreview: `msg ${i}`,
        startedAt: 0,
        phase: "waiting_llm",
        roundIndex: i,
        currentToolName: "tool",
        lastToolDurationMs: 500,
        lockAcquiredAt: null,
        elapsedSec: 10,
        lockHoldSec: null,
        timeline: [],
      })),
      lastCompleted: null,
    });
    render(<DebugPage />);
    await act(async () => {});

    expect(screen.getByText(/运行中的 Turn（20）/)).toBeInTheDocument();
    const shell = renderShell();
    // The parent #root is overflow:hidden; only the Shell may scroll.
    // (jsdom computes no real layout, so true scrollability is asserted via
    // the CSS contract: fixed 100vh height + overflow-y auto.)
    expect(shell.style.height).toBe("100vh");
    expect(shell.style.overflowY).toBe("auto");
  });

  it("exception: full poll failure renders banner but Shell still owns the scroll container", async () => {
    vi.mocked(api.debugApi.process).mockRejectedValueOnce(new Error("backend down"));
    render(<DebugPage />);
    await act(async () => {});

    expect(screen.getByText(/后端调试接口不可达/)).toBeInTheDocument();
    const shell = renderShell();
    expect(shell.style.height).toBe("100vh");
    expect(shell.style.overflowY).toBe("auto");
  });

  it("exception: llmConfig failure is tolerated via .catch(() => null), Shell scroll intact", async () => {
    vi.mocked(api.debugApi.llmConfig).mockRejectedValueOnce(new Error("no llm config"));
    render(<DebugPage />);
    await act(async () => {});

    expect(screen.queryByText(/后端调试接口不可达/)).not.toBeInTheDocument();
    expect(screen.getAllByText("加载中…").length).toBeGreaterThan(0);
    const shell = renderShell();
    expect(shell.style.height).toBe("100vh");
    expect(shell.style.overflowY).toBe("auto");
  });

  it("no-token branch never calls the debug API (early return, no poll scheduled)", () => {
    window.history.replaceState({}, "", "/debug");
    sessionStorage.removeItem("kw-debug-token");

    render(<DebugPage />);
    expect(api.debugApi.process).not.toHaveBeenCalled();
    expect(api.debugApi.turns).not.toHaveBeenCalled();
  });

  it("1.5s poll + 1s now-timer run on schedule and both intervals are cleared on unmount", async () => {
    vi.useFakeTimers();
    try {
      window.history.replaceState({}, "", "/debug?token=testtok");
      sessionStorage.removeItem("kw-debug-token");

      const { unmount } = render(<DebugPage />);
      await act(async () => {});
      // Immediate poll on mount only.
      expect(api.debugApi.process).toHaveBeenCalledTimes(1);

      // 1s now-timer advances the "更新于 X 前" counter.
      act(() => { vi.advanceTimersByTime(1000); });
      expect(screen.getByText(/更新于 1s 前/)).toBeInTheDocument();

      // 1.5s poll interval fires a second poll.
      act(() => { vi.advanceTimersByTime(1500); });
      await act(async () => {});
      expect(api.debugApi.process).toHaveBeenCalledTimes(2);

      // Unmount must clear BOTH intervals: advancing 10s schedules nothing.
      unmount();
      const callsAfterUnmount = vi.mocked(api.debugApi.process).mock.calls.length;
      act(() => { vi.advanceTimersByTime(10000); });
      await act(async () => {});
      expect(vi.mocked(api.debugApi.process).mock.calls.length).toBe(callsAfterUnmount);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("DebugPage - recent completed + terminate", () => {
  function runningTurn(overrides: Record<string, unknown> = {}) {
    return {
      traceId: "tr_run_1",
      userId: "default",
      sessionId: "s-kill",
      session_title: "分数会话",
      userMessagePreview: "给我出一道题",
      startedAt: Date.now() - 60_000,
      phase: "executing_tool",
      roundIndex: 2,
      currentToolName: "ask_user",
      lastToolDurationMs: null,
      lockAcquiredAt: Date.now() - 60_000,
      elapsedSec: 60,
      lockHoldSec: 60,
      timeline: [],
      ...overrides,
    };
  }

  function completedEntry(traceId: string, sessionTitle: string) {
    return {
      traceId,
      userId: "default",
      sessionId: "s-1",
      session_title: sessionTitle,
      userMessagePreview: "出一道分数题",
      startedAt: 1000,
      phase: "done",
      roundIndex: 1,
      currentToolName: null,
      lastToolDurationMs: 10,
      lockAcquiredAt: 1000,
      elapsedSec: 5,
      lockHoldSec: 4,
      timeline: [],
      finishedAt: 6000,
    };
  }

  it("recentCompleted 区渲染最近完成（标题+题面）", async () => {
    vi.mocked(api.debugApi.turns).mockResolvedValueOnce({
      turns: [],
      lastCompleted: null,
      recentCompleted: [completedEntry("tr_new_1", "分数会话"), completedEntry("tr_old_1", "小数会话")],
    });
    render(<DebugPage />);
    await act(async () => {});

    expect(screen.getByText(/最近完成的 Turn（2）/)).toBeInTheDocument();
    expect(screen.getByText("会话：分数会话")).toBeInTheDocument();
    expect(screen.getByText("会话：小数会话")).toBeInTheDocument();
  });

  it("recentCompleted 为空时显示空态", async () => {
    vi.mocked(api.debugApi.turns).mockResolvedValueOnce({ turns: [], lastCompleted: null, recentCompleted: [] });
    render(<DebugPage />);
    await act(async () => {});

    expect(screen.getByText(/最近完成的 Turn（0）/)).toBeInTheDocument();
  });

  it("执行中行有终止按钮：二次确认后调 abort", async () => {
    vi.mocked(api.debugApi.turns).mockResolvedValue({ turns: [runningTurn()], lastCompleted: null, recentCompleted: [] });
    render(<DebugPage />);
    await act(async () => {});

    await userEvent.click(screen.getByRole("button", { name: "终止" }));
    await userEvent.click(screen.getByRole("button", { name: "确认终止" }));
    expect(api.apiAbortChat).toHaveBeenCalledWith("default", "s-kill");
  });

  it("无 sessionId 的行不渲染终止按钮", async () => {
    vi.mocked(api.debugApi.turns).mockResolvedValue({
      turns: [runningTurn({ traceId: "tr_nosess", sessionId: null })],
      lastCompleted: null,
      recentCompleted: [],
    });
    render(<DebugPage />);
    await act(async () => {});

    expect(screen.queryByRole("button", { name: "终止" })).toBeNull();
  });
});