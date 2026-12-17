/**
 * SettingsPanel.openai-store.test.tsx — Responses 协议无状态模式(openai_store=false)开关的 TDD 测试。
 *
 * 覆盖正交维度：
 * - F1 条件渲染:仅 openai-responses 协议显示开关,其他协议不显示
 * - F2 保存 payload:勾选 → openai_store=false;取消勾选 → 字段移除(PUT 全量替换语义)
 * - F3 编辑回填:cfg.openai_store===false → checked
 * - F4 连通性 payload 与保存路径一致
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import { SettingsPanel } from "./SettingsPanel.js";

let nextConfig: Record<string, unknown> = {};
let capturedAddCalls: Array<{ userId: string; name: string; config: Record<string, unknown> }> = [];
let capturedUpdateCalls: Array<{ userId: string; name: string; config: Record<string, unknown> }> = [];
let capturedTestCalls: Array<{ userId: string; llmConfig: Record<string, unknown>; configName?: string }> = [];

vi.mock("../../services/api/index.js", () => ({
  apiGetConfig: vi.fn(() => Promise.resolve(nextConfig)),
  apiUpdateConfig: vi.fn(() => Promise.resolve({ success: true })),
  apiReseed: vi.fn(() => Promise.resolve({ reseeded: false })),
  apiAddLLMConfig: vi.fn((userId: string, name: string, config: Record<string, unknown>) => {
    capturedAddCalls.push({ userId, name, config: { ...config } });
    return Promise.resolve({ success: true });
  }),
  apiUpdateLLMConfig: vi.fn((userId: string, name: string, config: Record<string, unknown>) => {
    capturedUpdateCalls.push({ userId, name, config: { ...config } });
    return Promise.resolve({ success: true });
  }),
  apiDeleteLLMConfig: vi.fn(() => Promise.resolve({ success: true })),
  apiSetActiveLLM: vi.fn(() => Promise.resolve({ success: true })),
  apiTestConnectivity: vi.fn((userId: string, llmConfig: Record<string, unknown>, configName?: string) => {
    capturedTestCalls.push({ userId, llmConfig: { ...llmConfig }, configName });
    return Promise.resolve({ ok: true, msg: "" });
  }),
  apiListLlmModels: vi.fn(() => Promise.resolve({ ok: true, models: [] })),
  apiUpdateContentGen: vi.fn(() => Promise.resolve({ success: true })),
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
  capturedAddCalls = [];
  capturedUpdateCalls = [];
  capturedTestCalls = [];
  nextConfig = {
    _version: 12,
    active_llm: "test-llm",
    llms: {},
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

async function openAddFormWithProtocol(protocol: string) {
  renderPanel();
  const addBtn = await screen.findByText(/添加 LLM 配置|Add LLM Config/);
  fireEvent.click(addBtn);
  const custom = await screen.findAllByText(/自定义配置|custom/i);
  fireEvent.click(custom[0]);
  await waitFor(() => expect(screen.getByTestId("model-input")).toBeInTheDocument());
  fireEvent.change(screen.getByDisplayValue(/OpenAI|openai/), { target: { value: protocol } });
  // handleSave 有配置名前置校验，必须填写才能触发 apiAddLLMConfig
  fireEvent.change(screen.getByPlaceholderText(/deepseek-work/), { target: { value: "muse-test" } });
}

async function expandAdvanced() {
  fireEvent.click(screen.getByTestId("advanced-settings-toggle"));
  await waitFor(() => expect(screen.getByTestId("advanced-settings-body")).toBeInTheDocument());
}

async function enterEditOf(name: string) {
  renderPanel();
  const editButtons = await screen.findAllByText(/^编辑$|^Edit$/);
  // 第一个配置卡片的编辑按钮
  fireEvent.click(editButtons[0]);
  await waitFor(() => expect(screen.getByTestId("model-input")).toBeInTheDocument());
  expect(name.length).toBeGreaterThan(0);
}

describe("SettingsPanel 无状态模式开关(openai_store)", () => {
  it("默认收起高级设置：body 不渲染", async () => {
    await openAddFormWithProtocol("openai-responses");
    expect(screen.getByTestId("advanced-settings-toggle")).toBeInTheDocument();
    expect(screen.queryByTestId("advanced-settings-body")).not.toBeInTheDocument();
  });

  it("F1a: protocol=openai-responses 时展开高级设置显示开关", async () => {
    await openAddFormWithProtocol("openai-responses");
    await expandAdvanced();
    expect(screen.getByTestId("openai-store-checkbox")).toBeInTheDocument();
  });

  it("F1b: protocol=openai(chat completions) 时展开高级设置也不显示开关", async () => {
    await openAddFormWithProtocol("openai");
    await expandAdvanced();
    expect(screen.queryByTestId("openai-store-checkbox")).not.toBeInTheDocument();
  });

  it("F1c: protocol=anthropic 时展开高级设置也不显示开关", async () => {
    await openAddFormWithProtocol("anthropic");
    await expandAdvanced();
    expect(screen.queryByTestId("openai-store-checkbox")).not.toBeInTheDocument();
  });

  it("F2a: 勾选后保存 → add payload 含 openai_store=false", async () => {
    await openAddFormWithProtocol("openai-responses");
    await expandAdvanced();
    const checkbox = screen.getByTestId("openai-store-checkbox") as HTMLInputElement;
    fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(true);

    fireEvent.change(screen.getAllByPlaceholderText(/sk-\.\.\.|sk-/)[0], { target: { value: "sk-test" } });
    const saveBtn = screen.getByText(/^保存$|^Save$/);
    fireEvent.click(saveBtn);

    await waitFor(() => expect(capturedAddCalls.length).toBe(1));
    expect(capturedAddCalls[0].config.openai_store).toBe(false);
  });

  it("F2b: 不勾选保存 → add payload 不含 openai_store 字段", async () => {
    await openAddFormWithProtocol("openai-responses");
    await expandAdvanced();
    fireEvent.change(screen.getAllByPlaceholderText(/sk-\.\.\.|sk-/)[0], { target: { value: "sk-test" } });
    fireEvent.click(screen.getByText(/^保存$|^Save$/));

    await waitFor(() => expect(capturedAddCalls.length).toBe(1));
    expect(capturedAddCalls[0].config.openai_store).toBeUndefined();
    expect("openai_store" in capturedAddCalls[0].config).toBe(false);
  });

  it("F3: 编辑已有 openai_store=false 配置 → checkbox 回填为勾选", async () => {
    nextConfig.llms = {
      muse: {
        protocol: "openai-responses",
        provider: "opengo",
        model: "muse-spark-1.2-contributor",
        api_key: "masked",
        base_url: "https://opencode.ai/zen/go/v1",
        openai_store: false,
      },
    };
    await enterEditOf("muse");
    await expandAdvanced();
    const checkbox = screen.getByTestId("openai-store-checkbox") as HTMLInputElement;
    expect(checkbox.checked).toBe(true);
  });

  it("F2c: 编辑态取消勾选保存 → update payload 不含 openai_store(全量替换语义下字段被移除)", async () => {
    nextConfig.llms = {
      muse: {
        protocol: "openai-responses",
        provider: "opengo",
        model: "muse-spark-1.2-contributor",
        api_key: "masked",
        base_url: "https://opencode.ai/zen/go/v1",
        openai_store: false,
      },
    };
    await enterEditOf("muse");
    await expandAdvanced();
    const checkbox = screen.getByTestId("openai-store-checkbox") as HTMLInputElement;
    fireEvent.click(checkbox); // 取消勾选
    fireEvent.click(screen.getByText(/^保存$|^Save$/));

    await waitFor(() => expect(capturedUpdateCalls.length).toBe(1));
    expect("openai_store" in capturedUpdateCalls[0].config).toBe(false);
  });

  it("F4: 勾选后测试连通性 payload 携带 openai_store=false", async () => {
    await openAddFormWithProtocol("openai-responses");
    await expandAdvanced();
    fireEvent.click(screen.getByTestId("openai-store-checkbox") as HTMLInputElement);
    fireEvent.change(screen.getAllByPlaceholderText(/sk-\.\.\.|sk-/)[0], { target: { value: "sk-test" } });

    const testBtn = screen.getByText(/测试连通性|Test Connectivity/);
    fireEvent.click(testBtn);

    await waitFor(() => expect(capturedTestCalls.length).toBe(1));
    expect(capturedTestCalls[0].llmConfig.openai_store).toBe(false);
  });

  it("F5: 勾选后切走协议再保存 → 不发送 openai_store(防 statelessMode 残留)", async () => {
    await openAddFormWithProtocol("openai-responses");
    await expandAdvanced();
    fireEvent.click(screen.getByTestId("openai-store-checkbox") as HTMLInputElement);
    // 模拟 enterAddFromPreset 直接 setProtocol 绕过 handleProtocolChange 的路径
    fireEvent.change(screen.getByDisplayValue(/OpenAI Responses/), { target: { value: "google" } });
    fireEvent.change(screen.getAllByPlaceholderText(/sk-\.\.\.|sk-/)[0], { target: { value: "sk-test" } });
    fireEvent.click(screen.getByText(/^保存$|^Save$/));

    await waitFor(() => expect(capturedAddCalls.length).toBe(1));
    expect(capturedAddCalls[0].config.protocol).toBe("google");
    expect("openai_store" in capturedAddCalls[0].config).toBe(false);
  });
});
