/**
 * SettingsPanel.vision.test.tsx — 图片支持声明(vision)开关测试（2026-09-28 chat images）。
 *
 *  V1 全协议显示开关（与 openai-responses 限定的 openai_store 不同）
 *  V2 勾选后保存 → add payload 含 vision:true
 *  V3 不勾选保存 → add payload 不含 vision 字段（缺席=未知→放行）
 *  V4 编辑已有 vision:true 配置 → checkbox 回填为勾选 + 列表行显示徽标
 *
 *  V5–V9（2026-10-05）三态往返：`vision` 在盘上是**三态**（true / false / 缺席），
 *  但勾选框只有两态。修复前 `false` 会在保存时被 PUT 全量替换抹掉，语义从
 *  "拒收图片"静默翻回"放行"。以下用例锁死三态往返与"取消勾 ≠ false"。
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
  fireEvent.change(screen.getByPlaceholderText(/deepseek-work/), { target: { value: "vision-test" } });
}

/** 打开编辑表单，盘上 vision 为给定值（undefined = 字段缺席）。 */
async function openEditFormWithVision(visionValue: boolean | undefined) {
  nextConfig.llms = {
    "vision-edit": {
      protocol: "openai",
      provider: "x",
      model: "m",
      base_url: "https://x",
      api_key: "sk-x",
      ...(visionValue !== undefined ? { vision: visionValue } : {}),
    },
  };
  renderPanel();
  const editButtons = await screen.findAllByText(/^编辑$|^Edit$/);
  fireEvent.click(editButtons[0]);
  await waitFor(() => expect(screen.getByTestId("model-input")).toBeInTheDocument());
  fireEvent.click(screen.getByTestId("advanced-settings-toggle"));
  await waitFor(() => expect(screen.getByTestId("advanced-settings-body")).toBeInTheDocument());
}

async function saveEditForm() {
  fireEvent.click(screen.getByText(/^保存$|^Save$/));
  await waitFor(() => expect(capturedUpdateCalls.length).toBe(1));
  return capturedUpdateCalls[0].config;
}

describe("SettingsPanel vision 开关", () => {
  it("V1: openai / anthropic / google 协议的高级设置里都显示 vision 开关", async () => {
    for (const protocol of ["openai", "anthropic", "google"]) {
      const { unmount } = renderPanel();
      const addBtn = await screen.findByText(/添加 LLM 配置|Add LLM Config/);
      fireEvent.click(addBtn);
      const custom = await screen.findAllByText(/自定义配置|custom/i);
      fireEvent.click(custom[0]);
      await waitFor(() => expect(screen.getByTestId("model-input")).toBeInTheDocument());
      fireEvent.change(screen.getByDisplayValue(/OpenAI|openai/), { target: { value: protocol } });
      fireEvent.click(screen.getByTestId("advanced-settings-toggle"));
      await waitFor(() => expect(screen.getByTestId("advanced-settings-body")).toBeInTheDocument());
      expect(screen.getByTestId("vision-checkbox")).toBeInTheDocument();
      unmount();
    }
  });

  it("V2: 勾选后保存 → add payload 含 vision:true", async () => {
    await openAddFormWithProtocol("openai");
    fireEvent.click(screen.getByTestId("advanced-settings-toggle"));
    await waitFor(() => expect(screen.getByTestId("advanced-settings-body")).toBeInTheDocument());
    const checkbox = screen.getByTestId("vision-checkbox") as HTMLInputElement;
    fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(true);

    fireEvent.change(screen.getAllByPlaceholderText(/sk-\.\.\.|sk-/)[0], { target: { value: "sk-test" } });
    fireEvent.click(screen.getByText(/^保存$|^Save$/));

    await waitFor(() => expect(capturedAddCalls.length).toBe(1));
    expect(capturedAddCalls[0].config.vision).toBe(true);
  });

  it("V3: 不勾选保存 → add payload 不含 vision 字段", async () => {
    await openAddFormWithProtocol("openai");
    fireEvent.change(screen.getAllByPlaceholderText(/sk-\.\.\.|sk-/)[0], { target: { value: "sk-test" } });
    fireEvent.click(screen.getByText(/^保存$|^Save$/));

    await waitFor(() => expect(capturedAddCalls.length).toBe(1));
    expect("vision" in capturedAddCalls[0].config).toBe(false);
  });

  it("V4: 编辑已有 vision:true 配置 → 回填勾选 + 列表行显示徽标", async () => {
    nextConfig.llms = {
      "seeing": {
        protocol: "openai",
        provider: "x",
        model: "vision-model",
        base_url: "https://x",
        api_key: "sk-x",
        vision: true,
      },
    };
    renderPanel();
    // 列表行徽标。**用 testid 而不是 `getByText(/图片/)`**：后者是模糊匹配，
    // 面板里任何别处提到"图片"（例如视觉审核的说明文案）都会让它误命中多个元素。
    await waitFor(() => expect(screen.getByTestId("vision-badge-seeing")).toBeInTheDocument());
    const editButtons = await screen.findAllByText(/^编辑$|^Edit$/);
    fireEvent.click(editButtons[0]);
    await waitFor(() => expect(screen.getByTestId("model-input")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("advanced-settings-toggle"));
    await waitFor(() => expect(screen.getByTestId("advanced-settings-body")).toBeInTheDocument());
    expect((screen.getByTestId("vision-checkbox") as HTMLInputElement).checked).toBe(true);
  });

  // --- V5–V9：三态往返（2026-10-05 修复"false 被 PUT 抹掉"） ---

  it("V5: 盘上 vision:false → 未勾选且保存后仍写回 false（核心修复：不被全量替换抹掉）", async () => {
    await openEditFormWithVision(false);
    expect((screen.getByTestId("vision-checkbox") as HTMLInputElement).checked).toBe(false);

    const payload = await saveEditForm();
    expect(payload.vision).toBe(false);
    expect("vision" in payload).toBe(true);
  });

  it("V6: 盘上 vision 缺席 → 保存后仍不含该字段（既有兼容语义不变：未知→放行）", async () => {
    await openEditFormWithVision(undefined);
    expect((screen.getByTestId("vision-checkbox") as HTMLInputElement).checked).toBe(false);

    const payload = await saveEditForm();
    expect("vision" in payload).toBe(false);
  });

  it("V7: 盘上 vision:false → 用户勾选 → 保存写 true（用户意图覆盖）", async () => {
    await openEditFormWithVision(false);
    fireEvent.click(screen.getByTestId("vision-checkbox"));

    const payload = await saveEditForm();
    expect(payload.vision).toBe(true);
  });

  it("V8: 盘上 vision:true → 用户取消勾选 → 保存不含该字段（回未声明，不是 false）", async () => {
    await openEditFormWithVision(true);
    const checkbox = screen.getByTestId("vision-checkbox") as HTMLInputElement;
    expect(checkbox.checked).toBe(true);
    fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(false);

    const payload = await saveEditForm();
    expect("vision" in payload).toBe(false);
  });

  it("V9: 盘上 vision:false → 勾选后又取消 → 保存不含该字段（一旦交互即以勾选框为准）", async () => {
    await openEditFormWithVision(false);
    const checkbox = screen.getByTestId("vision-checkbox");
    fireEvent.click(checkbox);
    fireEvent.click(checkbox);

    const payload = await saveEditForm();
    expect("vision" in payload).toBe(false);
  });

  it("V10: 盘上 vision:true → 原样保存仍写 true（三态往返的 true 分支）", async () => {
    await openEditFormWithVision(true);
    const payload = await saveEditForm();
    expect(payload.vision).toBe(true);
  });

  it("V11: 编辑过 vision:false 的配置后改用「添加 → 自定义配置」→ 新配置不得带 vision:false（三态标志不得跨表单泄漏）", async () => {
    // 泄漏场景：enterEdit 把 visionExplicitFalse 置 true 后，用户放弃编辑去新建
    // 另一个 LLM。新建表单的勾选框是未勾选（默认两态外观），若第三态标志残留，
    // 保存时就会把 false 写给一个**从未配置过 vision 的新模型** —— 正是 S0 方案
    // §0.1 明确要避免的"静默关掉用户发图功能"。
    await openEditFormWithVision(false);
    await waitFor(() => expect(screen.getByTestId("vision-checkbox")).toBeInTheDocument());
    fireEvent.click(screen.getByText(/返回|^Back$/));

    const addBtn = await screen.findByText(/添加 LLM 配置|Add LLM Config/);
    fireEvent.click(addBtn);
    const custom = await screen.findAllByText(/自定义配置|custom/i);
    fireEvent.click(custom[0]);
    await waitFor(() => expect(screen.getByTestId("model-input")).toBeInTheDocument());
    fireEvent.change(screen.getByDisplayValue(/OpenAI|openai/), { target: { value: "openai" } });
    fireEvent.change(screen.getByPlaceholderText(/deepseek-work/), { target: { value: "brand-new-llm" } });

    // 新建表单里勾选框必须是未勾选（视觉上与"未声明"不可区分）
    fireEvent.click(screen.getByTestId("advanced-settings-toggle"));
    await waitFor(() => expect(screen.getByTestId("advanced-settings-body")).toBeInTheDocument());
    expect((screen.getByTestId("vision-checkbox") as HTMLInputElement).checked).toBe(false);

    fireEvent.change(screen.getAllByPlaceholderText(/sk-\.\.\.|sk-/)[0], { target: { value: "sk-test" } });
    fireEvent.click(screen.getByText(/^保存$|^Save$/));
    await waitFor(() => expect(capturedAddCalls.length).toBe(1));

    expect("vision" in capturedAddCalls[0].config).toBe(false);
  });
});
