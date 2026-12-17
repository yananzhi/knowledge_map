/**
 * SettingsPanel.batch-mode.test.tsx — Phase6 重写（旧长程模式开关已删）。
 *
 * - 旧开关 UI 不渲染（沿 B4/C6 断言保留）
 * - 旧 config（含 batch_mode / 无 content_gen）不崩
 * - 全量 payload 为四字段，不再透传旧开关（防重置 bug 契约保留在 self_check 上）
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import { SettingsPanel } from "./SettingsPanel.js";

let capturedContentGenCalls: Array<{ userId: string; contentGen: Record<string, unknown> }> = [];
let nextConfig: Record<string, unknown> = {};

vi.mock("../../services/api/index.js", () => ({
  apiGetConfig: vi.fn(() => Promise.resolve(nextConfig)),
  apiUpdateConfig: vi.fn(() => Promise.resolve({ success: true })),
  apiReseed: vi.fn(() => Promise.resolve({ reseeded: false })),
  apiAddLLMConfig: vi.fn(() => Promise.resolve({ success: true })),
  apiUpdateLLMConfig: vi.fn(() => Promise.resolve({ success: true })),
  apiDeleteLLMConfig: vi.fn(() => Promise.resolve({ success: true })),
  apiSetActiveLLM: vi.fn(() => Promise.resolve({ success: true })),
  apiTestConnectivity: vi.fn(() => Promise.resolve({ ok: true, msg: "" })),
  apiUpdateContentGen: vi.fn((userId: string, contentGen: Record<string, unknown>) => {
    capturedContentGenCalls.push({ userId, contentGen: { ...contentGen } });
    return Promise.resolve();
  }),
  apiGetBuildInfo: vi.fn(() => Promise.resolve(null)),
  apiGetDebugToken: vi.fn(() => ""),
  getDefaultBaseUrl: () => "http://localhost:5173",
}));

vi.mock("../../contexts/DeploymentModeContext.js", () => ({
  useDeploymentMode: () => "server",
}));

vi.mock("../../contexts/DeviceContext.js", () => ({
  useIsMobile: () => false,
}));

beforeEach(() => {
  capturedContentGenCalls = [];
  nextConfig = {
    _version: 4,
    active_llm: "test-llm",
    llms: { "test-llm": { protocol: "openai", provider: "test", model: "m", base_url: "http://x" } },
    content_gen: {
      intro_generation_mode: "simple",
      review_animation_mode: "auto",
      page_generation_style: "diagram",
      self_check_mode: "auto",
    },
  };
  vi.clearAllMocks();
});

function renderPanel() {
  return render(React.createElement(SettingsPanel, { open: true, onClose: () => {} }));
}

async function waitForPanelLoaded() {
  await waitFor(() => {
    expect(screen.getByText("单文件生成")).toBeInTheDocument();
  });
}

describe("SettingsPanel 旧开关 UI 已删除（Phase6）", () => {
  it("batch 开关按钮不再渲染", async () => {
    renderPanel();
    await waitForPanelLoaded();
    expect(screen.queryByTestId("batch-mode-off")).not.toBeInTheDocument();
    expect(screen.queryByTestId("batch-mode-on")).not.toBeInTheDocument();
  });

  it("guided 开关不再渲染", async () => {
    renderPanel();
    await waitForPanelLoaded();
    expect(screen.queryByTestId("guided-learning-checkbox")).not.toBeInTheDocument();
  });

  it("残留 batch_mode 的旧 config 不崩", async () => {
    (nextConfig as { content_gen: Record<string, unknown> }).content_gen = {
      intro_generation_mode: "simple",
      review_animation_mode: "auto",
      page_generation_style: "diagram",
      batch_mode: true,
      guided_learning: true,
    };
    renderPanel();
    await waitForPanelLoaded();
  });

  it("旧 config 完全无 content_gen 字段时不崩", async () => {
    (nextConfig as Record<string, unknown>).content_gen = undefined;
    renderPanel();
    await waitForPanelLoaded();
  });
});

describe("SettingsPanel 全量 payload（Phase6 四字段，不含旧开关）", () => {
  it("改 intro_mode 时 self_check_mode 原值保留且不透传旧开关", async () => {
    (nextConfig as { content_gen: { self_check_mode: string } }).content_gen.self_check_mode = "always";
    renderPanel();
    await waitForPanelLoaded();

    // 点 intro_mode 的"单文件生成"按钮
    fireEvent.click(screen.getByText("单文件生成"));
    await waitFor(() => expect(capturedContentGenCalls.length).toBeGreaterThan(0));
    const last = capturedContentGenCalls[capturedContentGenCalls.length - 1];
    expect(last.contentGen.self_check_mode).toBe("always");
    expect(last.contentGen.intro_generation_mode).toBe("single-file");
    expect("batch_mode" in last.contentGen).toBe(false);
    expect("guided_learning" in last.contentGen).toBe(false);
  });

  it("改 review_animation_mode 时 self_check_mode 原值保留且不透传旧开关", async () => {
    (nextConfig as { content_gen: { self_check_mode: string } }).content_gen.self_check_mode = "off";
    renderPanel();
    await waitForPanelLoaded();

    fireEvent.click(screen.getByText("始终"));
    await waitFor(() => expect(capturedContentGenCalls.length).toBeGreaterThan(0));
    const last = capturedContentGenCalls[capturedContentGenCalls.length - 1];
    expect(last.contentGen.self_check_mode).toBe("off");
    expect(last.contentGen.review_animation_mode).toBe("always");
    expect("batch_mode" in last.contentGen).toBe(false);
    expect("guided_learning" in last.contentGen).toBe(false);
  });

  it("改 page_generation_style 时 self_check_mode 原值保留且不透传旧开关", async () => {
    renderPanel();
    await waitForPanelLoaded();

    fireEvent.click(screen.getByText("动图为主"));
    await waitFor(() => expect(capturedContentGenCalls.length).toBeGreaterThan(0));
    const last = capturedContentGenCalls[capturedContentGenCalls.length - 1];
    expect(last.contentGen.self_check_mode).toBe("auto");
    expect(last.contentGen.page_generation_style).toBe("animation");
    expect("batch_mode" in last.contentGen).toBe(false);
    expect("guided_learning" in last.contentGen).toBe(false);
  });
});
