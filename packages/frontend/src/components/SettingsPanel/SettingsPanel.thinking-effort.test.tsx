/**
 * SettingsPanel.thinking-effort.test.tsx — 思考强度下拉测试（2026-10 LLM 时延实验）。
 *
 *  T1 deepseek-v4.1-flash → 下拉可见，选项含 off 不含 max
 *  T2 muse-spark-1.3-contributor → 下拉可见，选项含 max 不含 off
 *  T3 未知模型 / 非 openai 系协议 → 下拉隐藏
 *  T4 选中档位保存 → payload 含 thinking_effort
 *  T5 默认（空）保存 → payload 不含该字段（缺席=后端按 catalog 默认）
 *  T6 编辑回填：盘上值回填到下拉 + 列表行显示 thinking 标记
 *  T7 非法组合（先选 off 再把模型改成 muse）→ 保存被拦，不发请求
 *  T8 muse + 非 responses 协议 → 显示协议警告
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import { SettingsPanel } from "./SettingsPanel.js";

let nextConfig: Record<string, unknown> = {};
let capturedAddCalls: Array<{ userId: string; name: string; config: Record<string, unknown> }> = [];
let capturedUpdateCalls: Array<{ userId: string; name: string; config: Record<string, unknown> }> = [];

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
  apiTestConnectivity: vi.fn(() => Promise.resolve({ ok: true, msg: "" })),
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
  nextConfig = {
    _version: 14,
    active_llm: undefined,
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

/** 打开新增表单并设好协议/模型名，停在表单（未展开高级区）。 */
async function openAddForm(protocol: string, model: string) {
  renderPanel();
  const addBtn = await screen.findByText(/添加 LLM 配置|Add LLM Config/);
  fireEvent.click(addBtn);
  const custom = await screen.findAllByText(/自定义配置|custom/i);
  fireEvent.click(custom[0]);
  await waitFor(() => expect(screen.getByTestId("model-input")).toBeInTheDocument());
  fireEvent.change(screen.getByDisplayValue(/OpenAI|openai/), { target: { value: protocol } });
  fireEvent.change(screen.getByPlaceholderText(/deepseek-work/), { target: { value: "thinking-test" } });
  fireEvent.change(screen.getByTestId("model-input"), { target: { value: model } });
}

async function expandAdvanced() {
  fireEvent.click(screen.getByTestId("advanced-settings-toggle"));
  await waitFor(() => expect(screen.getByTestId("advanced-settings-body")).toBeInTheDocument());
}

async function fillApiKeyAndSave() {
  fireEvent.change(screen.getAllByPlaceholderText(/sk-\.\.\.|sk-/)[0], { target: { value: "sk-test" } });
  fireEvent.click(screen.getByText(/^保存$|^Save$/));
}

function selectOptions(): string[] {
  const select = screen.getByTestId("thinking-effort-select") as HTMLSelectElement;
  return Array.from(select.options).map((o) => o.value);
}

describe("SettingsPanel 思考强度下拉", () => {
  it("T1: deepseek → 下拉可见，含 off 和 xhigh（SDK chat 上限，无 max）", async () => {
    await openAddForm("openai", "deepseek-v4.1-flash");
    await expandAdvanced();
    const opts = selectOptions();
    expect(opts).toContain("off");
    expect(opts).toContain("xhigh");
    expect(opts).not.toContain("max");
    expect(opts[0]).toBe("");
  });

  it("T2: muse → 下拉可见，含 max 不含 off", async () => {
    await openAddForm("openai-responses", "muse-spark-1.3-contributor");
    await expandAdvanced();
    const opts = selectOptions();
    expect(opts).toContain("max");
    expect(opts).not.toContain("off");
    expect(opts).not.toContain("xhigh");
  });

  it("T3: 未知模型 / 非 openai 系协议 → 下拉隐藏", async () => {
    await openAddForm("openai", "deepseek-chat");
    await expandAdvanced();
    expect(screen.queryByTestId("thinking-effort-select")).not.toBeInTheDocument();
  });

  it("T3b: catalog 模型但协议为 anthropic → 下拉隐藏", async () => {
    await openAddForm("anthropic", "deepseek-v4.1-flash");
    await expandAdvanced();
    expect(screen.queryByTestId("thinking-effort-select")).not.toBeInTheDocument();
  });

  it("T4: 选中档位保存 → payload 含 thinking_effort", async () => {
    await openAddForm("openai", "deepseek-v4.1-flash");
    await expandAdvanced();
    fireEvent.change(screen.getByTestId("thinking-effort-select"), { target: { value: "off" } });
    await fillApiKeyAndSave();
    await waitFor(() => expect(capturedAddCalls.length).toBe(1));
    expect(capturedAddCalls[0].config.thinking_effort).toBe("off");
  });

  it("T5: 默认保存 → payload 不含该字段", async () => {
    await openAddForm("openai", "deepseek-v4.1-flash");
    await fillApiKeyAndSave();
    await waitFor(() => expect(capturedAddCalls.length).toBe(1));
    expect("thinking_effort" in capturedAddCalls[0].config).toBe(false);
  });

  it("T6: 编辑回填 + 列表行显示 thinking 标记", async () => {
    nextConfig.llms = {
      "ds-thinking": {
        protocol: "openai",
        provider: "opengo",
        model: "deepseek-v4.1-flash",
        base_url: "https://opencode.ai/zen/go/v1",
        api_key: "sk-x",
        thinking_effort: "high",
      },
    };
    renderPanel();
    await waitFor(() => expect(screen.getByText(/thinking: high/)).toBeInTheDocument());
    const editButtons = await screen.findAllByText(/^编辑$|^Edit$/);
    fireEvent.click(editButtons[0]);
    await waitFor(() => expect(screen.getByTestId("model-input")).toBeInTheDocument());
    await expandAdvanced();
    expect((screen.getByTestId("thinking-effort-select") as HTMLSelectElement).value).toBe("high");
  });

  it("T7: 非法组合（off + 改模型为 muse）→ 保存被拦，不发请求", async () => {
    await openAddForm("openai", "deepseek-v4.1-flash");
    await expandAdvanced();
    fireEvent.change(screen.getByTestId("thinking-effort-select"), { target: { value: "off" } });
    // 把模型改成 muse：off 对 muse 非法（网关 400），前端必须先拦
    fireEvent.change(screen.getByTestId("model-input"), { target: { value: "muse-spark-1.3-contributor" } });
    await fillApiKeyAndSave();
    // 报错且不发请求：等一个 tick 确认无调用（用 findByText 等错误文案出现更稳）
    await screen.findByText(/不支持所选思考强度|not supported for the current/i);
    expect(capturedAddCalls.length).toBe(0);
  });

  it("T8: muse + chat 协议 → 显示 responses-only 警告", async () => {
    await openAddForm("openai", "muse-spark-1.3-contributor");
    await expandAdvanced();
    // 下拉仍显示（非阻塞），但有红色协议警告
    expect(screen.getByTestId("thinking-effort-select")).toBeInTheDocument();
    await screen.findByText(/只支持 openai-responses|only supports the openai-responses/i);
  });

  it("P0-1 T9: gpt-6-luna → 下拉可见，含 off 不含 max（chat 上限 xhigh）", async () => {
    await openAddForm("openai", "gpt-6-luna");
    await expandAdvanced();
    const opts = selectOptions();
    expect(opts).toContain("off");
    expect(opts).toContain("xhigh");
    expect(opts).not.toContain("max");
  });

  it("P0-1 T10: 网关前缀写法 deepseek/xxx → 下拉可见（归一化命中）", async () => {
    await openAddForm("openai", "deepseek/deepseek-v4.1-flash");
    await expandAdvanced();
    const opts = selectOptions();
    expect(opts).toContain("off");
    expect(opts).toContain("low");
  });

  it("T11: gpt-6.2-sol + responses → 含 max；切回 chat → max 消失", async () => {
    await openAddForm("openai-responses", "gpt-6.2-sol");
    await expandAdvanced();
    expect(selectOptions()).toContain("max");
    fireEvent.change(screen.getByDisplayValue(/OpenAI|openai/), { target: { value: "openai" } });
    await waitFor(() => expect(selectOptions()).not.toContain("max"));
  });
});
