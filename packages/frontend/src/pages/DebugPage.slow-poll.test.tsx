/**
 * 慢 cacheHit 不卡住快区（回归：曾用单个 Promise.all 等 7 个接口，
 * 生产 cacheHit 35s+ 时整页转圈约 60s，标题先出、内容全空）。
 *
 * 期望：快接口各自更新，快区不因 cacheHit 挂起而白屏。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act } from "@testing-library/react";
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
  m.process.mockReset().mockResolvedValue({
    build: { commit: "abc", version: "1.0.0", buildTime: "t" },
    platform: "test",
    arch: "x64",
    nodeVersion: "20",
    pid: 1,
    cwd: "/",
    dataDir: "/data",
    startedAt: 0,
    uptimeSec: 0,
    env: { enableDebugCommits: false, enableReplayApi: false, dataDirEnvSet: false },
  });
  m.turns.mockReset().mockResolvedValue({ turns: [], count: 0, lastCompleted: null });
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
  // cacheHit 永远挂起：模拟生产 35s+ 的慢查询（测试里等不到它 resolve）。
  m.cacheHit.mockReset().mockReturnValue(new Promise(() => {}));
});

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  window.history.replaceState({}, "", "/");
  sessionStorage.removeItem("kw-debug-token");
});

describe("慢 cacheHit 不卡住快区", () => {
  it("cacheHit 挂起时进程基础信息仍应渲染", async () => {
    render(<DebugPage />);
    await act(async () => { await new Promise((r) => setTimeout(r, 100)); });

    // 快接口已回：进程表应出现 commit（不因 cacheHit 挂起而停留 Skeleton）。
    expect(screen.getByText("abc")).toBeInTheDocument();
    // 慢区保持占位，不炸整页。
    expect(screen.getByText(/尚无派生数据/)).toBeInTheDocument();
    expect(screen.queryByText(/后端调试接口不可达/)).not.toBeInTheDocument();
  });
});
