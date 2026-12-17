/**
 * SettingsPanel.guided-learning.test.tsx — Phase6 重写（旧引导式开关已删）。
 *
 * 保留覆盖：
 * - checkbox 不再渲染（残留 true 配置皆然）
 * - 旧 config（残留字段 / 无 content_gen）不崩
 * - 改其他字段时不再透传旧开关（四字段 payload）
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

describe("SettingsPanel 旧引导式开关已删除（Phase6）", () => {
  it("guided_learning=false → checkbox 不渲染", async () => {
    renderPanel();
    await waitForPanelLoaded();
    expect(screen.queryByTestId("guided-learning-checkbox")).not.toBeInTheDocument();
  });

  it("guided_learning=true（旧用户残留）→ checkbox 同样不渲染", async () => {
    (nextConfig as { content_gen: { guided_learning: boolean } }).content_gen.guided_learning = true;
    renderPanel();
    await waitForPanelLoaded();
    expect(screen.queryByTestId("guided-learning-checkbox")).not.toBeInTheDocument();
  });

  it("旧 config 无两开关字段时不崩", async () => {
    (nextConfig as { content_gen: Record<string, unknown> }).content_gen = {
      intro_generation_mode: "simple",
      review_animation_mode: "auto",
      page_generation_style: "diagram",
      self_check_mode: "auto",
    };
    renderPanel();
    await waitForPanelLoaded();
  });

  it("config 完全无 content_gen 字段时不崩", async () => {
    (nextConfig as Record<string, unknown>).content_gen = undefined;
    renderPanel();
    await waitForPanelLoaded();
  });

  it("改 intro_mode 时不再透传旧开关（四字段 payload）", async () => {
    (nextConfig as { content_gen: { guided_learning: boolean } }).content_gen.guided_learning = true;
    renderPanel();
    await waitForPanelLoaded();
    fireEvent.click(screen.getByText("单文件生成"));
    await waitFor(() => expect(capturedContentGenCalls.length).toBeGreaterThan(0));
    const last = capturedContentGenCalls[capturedContentGenCalls.length - 1];
    expect("guided_learning" in last.contentGen).toBe(false);
    expect("batch_mode" in last.contentGen).toBe(false);
    expect(last.contentGen.intro_generation_mode).toBe("single-file");
  });
});
