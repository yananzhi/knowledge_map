import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import "@testing-library/jest-dom";
import { DebugPage } from "./DebugPage.js";
import { AppDialogHost } from "../components/AppDialog/index.js";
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
  apiRunSelfcheck: vi.fn(),
  apiRepairSelfcheck: vi.fn(),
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
  vi.mocked(api.apiRunSelfcheck).mockReset();
  vi.mocked(api.apiRepairSelfcheck).mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  window.history.replaceState({}, "", "/");
  sessionStorage.removeItem("kw-debug-token");
});

describe("DebugPage - 自检 Section", () => {
  it("点击运行自检 ⇒ 调 apiRunSelfcheck 并显示摘要 + Session 提示", async () => {
    vi.mocked(api.apiRunSelfcheck).mockResolvedValue({
      sessionId: "s_selfcheck_1",
      summary: { total: 2, byLevel: { info: 0, warn: 1, error: 1 }, withToolHint: 1, withoutFix: 0 },
      probeErrors: 0,
    });
    render(<DebugPage />);
    await act(async () => {});

    await userEvent.click(screen.getByRole("button", { name: "运行自检" }));
    expect(api.apiRunSelfcheck).toHaveBeenCalledWith("testtok", "default");
    expect(await screen.findByText(/共 2 条/)).toBeInTheDocument();
    // 交接链接必须带 ?session=<报告会话>，否则主界面会恢复「上次看的会话」而看不到报告
    const link = screen.getByRole("link", { name: "打开这个会话" });
    expect(link).toHaveAttribute("href", "/?session=s_selfcheck_1");
    expect(link.getAttribute("href")).not.toContain("token");
  });

  it("自检失败 ⇒ 显示错误，不断整页", async () => {
    vi.mocked(api.apiRunSelfcheck).mockRejectedValue(new Error("boom"));
    render(<DebugPage />);
    await act(async () => {});

    await userEvent.click(screen.getByRole("button", { name: "运行自检" }));
    expect(await screen.findByText(/自检失败：boom/)).toBeInTheDocument();
  });
});

const SUMMARY = { total: 1, byLevel: { info: 0, warn: 1, error: 0 }, withToolHint: 1, withoutFix: 0 };

/** 造一份带 toolHint 的报告（认领 / 归档两类），用于验证按钮接线。 */
function orphanResult(tool: "adopt_page" | "archive_page") {
  return {
    sessionId: "s_selfcheck_1",
    summary: SUMMARY,
    probeErrors: 0,
    report: {
      version: 1,
      summary: SUMMARY,
      findings: [
        {
          checkId: "A4",
          level: "warn" as const,
          title: "孤儿页：页面未登记（认领即可，无损）",
          detail: "孤儿页（认领类）：节点 demo 磁盘顶层有 1 个未登记页面：weird.html。",
          evidence: { nodeId: "demo", diskFile: "weird.html", route: "/api/pages/default/demo/weird.html" },
          fix: {
            fixability: "A" as const,
            toolHint:
              tool === "adopt_page"
                ? { tool, args: { nodeId: "demo", filenames: ["weird.html"], setPrimary: true } }
                : { tool, args: { nodeId: "demo", filenames: ["demo-bak.html"] } },
            recheck: { probe: "A4", expect: "节点 demo 磁盘顶层 html 与 html_files 差值为 0" },
          },
        },
      ],
    },
  };
}

describe("DebugPage - 自检修复按钮（认领 / 归档）", () => {
  it("认领按钮 ⇒ 确认框含①②③ ⇒ 按 toolHint 参数调 repair ⇒ 显示回执并重跑自检", async () => {
    const confirmSpy = vi.spyOn(window, "confirm");
    vi.mocked(api.apiRunSelfcheck).mockResolvedValue(orphanResult("adopt_page"));
    vi.mocked(api.apiRepairSelfcheck).mockResolvedValue({
      ok: true,
      display: "认领 1 个：weird.html。修前快照 abc123（可回退）。复检通过：重跑 A4：节点 demo 差值为 0",
      updatedNodes: ["demo"],
      data: { recheck_passed: true },
    });
    render(<><AppDialogHost /><DebugPage /></>);
    await act(async () => {});

    await userEvent.click(screen.getByRole("button", { name: "运行自检" }));
    await userEvent.click(await screen.findByRole("button", { name: "认领（登记为页面）" }));

    // 零容忍确认：确认框必须同时给出错在哪 / 方案 / 修复后效果，且不触发原生 confirm
    expect(confirmSpy).not.toHaveBeenCalled();
    const dialogMessage = (await screen.findByTestId("app-dialog-message")).textContent ?? "";
    expect(dialogMessage).toContain("① 错在哪");
    expect(dialogMessage).toContain("② 修复方案");
    expect(dialogMessage).toContain("③ 修复后效果");
    expect(dialogMessage).toContain("可回退");
    await userEvent.click(screen.getByTestId("app-dialog-confirm"));

    expect(api.apiRepairSelfcheck).toHaveBeenCalledWith("testtok", "default", {
      action: "adopt",
      nodeId: "demo",
      filenames: ["weird.html"],
      setPrimary: true,
    });
    expect(await screen.findByText(/修复回执：认领 1 个/)).toBeInTheDocument();
    expect(api.apiRunSelfcheck).toHaveBeenCalledTimes(2);
    confirmSpy.mockRestore();
  });

  it("归档按钮 ⇒ action=archive 且不带 setPrimary", async () => {
    vi.mocked(api.apiRunSelfcheck).mockResolvedValue(orphanResult("archive_page"));
    vi.mocked(api.apiRepairSelfcheck).mockResolvedValue({ ok: true, display: "归档 1 个", updatedNodes: [], data: {} });
    render(<><AppDialogHost /><DebugPage /></>);
    await act(async () => {});

    await userEvent.click(screen.getByRole("button", { name: "运行自检" }));
    await userEvent.click(await screen.findByRole("button", { name: "归档（移入 archive/）" }));
    await userEvent.click(await screen.findByTestId("app-dialog-confirm"));

    expect(api.apiRepairSelfcheck).toHaveBeenCalledWith("testtok", "default", {
      action: "archive",
      nodeId: "demo",
      filenames: ["demo-bak.html"],
    });
  });

  it("确认框取消 ⇒ 一个字节都不动（不调 repair）", async () => {
    vi.mocked(api.apiRunSelfcheck).mockResolvedValue(orphanResult("adopt_page"));
    render(<><AppDialogHost /><DebugPage /></>);
    await act(async () => {});

    await userEvent.click(screen.getByRole("button", { name: "运行自检" }));
    await userEvent.click(await screen.findByRole("button", { name: "认领（登记为页面）" }));
    await userEvent.click(await screen.findByTestId("app-dialog-cancel"));

    expect(api.apiRepairSelfcheck).not.toHaveBeenCalled();
    expect(api.apiRunSelfcheck).toHaveBeenCalledTimes(1);
  });

  it("后端拒绝（非孤儿 / 展示页）⇒ 显示可读理由，页面不崩", async () => {
    vi.mocked(api.apiRunSelfcheck).mockResolvedValue(orphanResult("archive_page"));
    vi.mocked(api.apiRepairSelfcheck).mockRejectedValue(
      new Error("拒绝归档当前展示页 \"demo.html\"（归档的意义是清理不是换页）"),
    );
    render(<><AppDialogHost /><DebugPage /></>);
    await act(async () => {});

    await userEvent.click(screen.getByRole("button", { name: "运行自检" }));
    await userEvent.click(await screen.findByRole("button", { name: "归档（移入 archive/）" }));
    await userEvent.click(await screen.findByTestId("app-dialog-confirm"));

    expect(await screen.findByText(/修复失败：拒绝归档当前展示页/)).toBeInTheDocument();
  });

  it("无 toolHint 的 finding ⇒ 只显示 manualGuide，不给按钮", async () => {
    const manual = orphanResult("adopt_page");
    manual.report.findings[0] = {
      ...manual.report.findings[0],
      title: "孤儿页：展示页文件名非法，需人工改名",
      fix: {
        fixability: "B",
        manualGuide: "把非法文件名改成合法名（推荐规范名 demo.html）并同步登记。",
        recheck: { probe: "A4", expect: "差值为 0" },
      },
    };
    vi.mocked(api.apiRunSelfcheck).mockResolvedValue(manual);
    render(<DebugPage />);
    await act(async () => {});

    await userEvent.click(screen.getByRole("button", { name: "运行自检" }));

    expect(await screen.findByText(/需人工：把非法文件名改成合法名/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "认领（登记为页面）" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "归档（移入 archive/）" })).not.toBeInTheDocument();
  });
});
