/**
 * SettingsPanel.add-repeat-save.test.tsx — 复现导入后二次保存 409 的 BUG。
 *
 * 场景（对应用户反馈）：
 * 1. 导入或新增一个 LLM 配置（填 name/base_url/api_key）→ 点保存 → 首次成功。
 * 2. 不离开表单，继续填 proxy_url → 再点保存 → 期望走 PUT 更新，但实际仍走 POST 新增 → 409 "already exists"。
 *
 * 根因：handleSave 在 view==="add" 成功后未将 view 切为 "edit" / 未同步 editOriginalName，
 * 导致第二次保存仍命中 apiAddLLMConfig 分支。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import { SettingsPanel } from "./SettingsPanel.js";

let nextConfig: Record<string, unknown> = {};
let capturedAddCalls: Array<{ userId: string; name: string; config: Record<string, unknown> }> = [];
let capturedUpdateCalls: Array<{ userId: string; name: string; config: Record<string, unknown>; newName?: string }> = [];

// 记录已存在的 name，用于模拟后端 409 行为
const existingNames = new Set<string>();

vi.mock("../../services/api/index.js", () => ({
  apiGetConfig: vi.fn(() => Promise.resolve(nextConfig)),
  apiUpdateConfig: vi.fn(() => Promise.resolve({ success: true })),
  apiReseed: vi.fn(() => Promise.resolve({ reseeded: false })),
  apiAddLLMConfig: vi.fn((userId: string, name: string, config: Record<string, unknown>) => {
    capturedAddCalls.push({ userId, name, config: { ...config } });
    // 模拟后端写盘后，下次 loadConfig 能读到它（即使重复也记录，便于断言 bug）
    const llms = (nextConfig.llms as Record<string, unknown>) ?? {};
    (nextConfig as any).llms = { ...llms, [name]: { ...config, api_key: config.api_key ?? "sk-mock" } };
    existingNames.add(name);
    return Promise.resolve({ success: true });
  }),
  apiUpdateLLMConfig: vi.fn((userId: string, name: string, config: Record<string, unknown>, newName?: string) => {
    capturedUpdateCalls.push({ userId, name, config: { ...config }, newName });
    const llms = (nextConfig.llms as Record<string, unknown>) ?? {};
    const target = newName ?? name;
    const next = { ...llms };
    if (newName && newName !== name) delete (next as any)[name];
    (next as any)[target] = { ...config, api_key: (llms as any)[name]?.api_key ?? config.api_key ?? "sk-mock" };
    (nextConfig as any).llms = next;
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
  existingNames.clear();
  nextConfig = {
    _version: 12,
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

async function openAddForm() {
  renderPanel();
  const addBtn = await screen.findByText(/添加 LLM 配置|Add LLM Config/);
  fireEvent.click(addBtn);
  const custom = await screen.findAllByText(/自定义配置|custom/i);
  fireEvent.click(custom[0]);
  await waitFor(() => expect(screen.getByTestId("model-input")).toBeInTheDocument());
}

describe("SettingsPanel 二次保存 409 回归", () => {
  it("新增后二次保存应走更新而非再次新增（否则 409）", async () => {
    await openAddForm();

    // 第一次：填 name / base_url / api_key 后保存
    fireEvent.change(screen.getByPlaceholderText(/deepseek-work/), { target: { value: "open go muse-spark-1.2-contributor" } });
    // base_url
    const baseInput = screen.getAllByPlaceholderText(/https/)[0] as HTMLInputElement;
    fireEvent.change(baseInput, { target: { value: "https://opencode.ai/zen/go/v1" } });
    // api_key — 找到 password input
    const apiKeyInput = document.querySelector('input[type="password"]') as HTMLInputElement;
    fireEvent.change(apiKeyInput, { target: { value: "sk-test-123" } });

    const saveBtn = screen.getByText(/^保存$|^Save$/);
    fireEvent.click(saveBtn);
    await waitFor(() => expect(capturedAddCalls.length).toBe(1));
    expect(capturedAddCalls[0].name).toBe("open go muse-spark-1.2-contributor");
    // 第一次保存后 UI 显示保存成功
    await waitFor(() => expect(screen.getByText(/已保存|Saved/i)).toBeInTheDocument());

    // 第二次：不离开表单，先展开高级设置，再填 proxy_url 后再保存
    // （proxy 输入框在 4814205 后收进"高级设置"折叠区，默认不渲染）
    fireEvent.click(screen.getByTestId("advanced-settings-toggle"));
    const proxyInput = screen.getByPlaceholderText("http://127.0.0.1:7890") as HTMLInputElement;
    fireEvent.change(proxyInput, { target: { value: "http://127.0.0.1:7890" } });

    fireEvent.click(saveBtn);

    // 等待第二次保存完成 — 若仍走 add，会 reject 并显示保存失败 / 409
    await waitFor(() => expect(capturedAddCalls.length + capturedUpdateCalls.length).toBe(2), { timeout: 2000 });

    // 期望：第二次走 update，而不是再次 add
    expect(capturedAddCalls.length).toBe(1);
    expect(capturedUpdateCalls.length).toBe(1);
    expect(capturedUpdateCalls[0].name).toBe("open go muse-spark-1.2-contributor");
    expect(capturedUpdateCalls[0].config.proxy_url).toBe("http://127.0.0.1:7890");

    // UI 不应显示 409 错误
    await waitFor(() => expect(screen.getByText(/已保存|Saved/i)).toBeInTheDocument());
    expect(screen.queryByText(/already exists|409/)).not.toBeInTheDocument();
  });

  it("导入配置文件后二次保存同样应走更新而非新增", async () => {
    await openAddForm();

    // 模拟导入文件：与用户操作一致，在 add 视图下通过 file input 导入
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    const imported = JSON.stringify({
      _format: "kw-llm-config",
      _version: 1,
      name: "open go muse-spark-1.2-contributor",
      config: {
        protocol: "openai-responses",
        provider: "muse",
        model: "muse-spark-1.2-contributor",
        api_key: "",
        base_url: "https://opencode.ai/zen/go/v1",
      },
    });
    const fakeFile = { name: "muse.kw-llm.json", type: "application/json", text: async () => imported } as unknown as File;
    Object.defineProperty(fileInput, "files", { value: [fakeFile] });
    fireEvent.change(fileInput);
    await waitFor(() => expect(screen.getByText(/已导入|imported/i)).toBeInTheDocument());

    // 导入后 name 已回填，补填 api_key 后首次保存
    const apiKeyInput = document.querySelector('input[type="password"]') as HTMLInputElement;
    fireEvent.change(apiKeyInput, { target: { value: "sk-imported-key" } });
    // base_url 已由导入填好，确认一下
    expect((screen.getAllByPlaceholderText(/https/)[0] as HTMLInputElement).value).toBe("https://opencode.ai/zen/go/v1");

    const saveBtn = screen.getByText(/^保存$|^Save$/);
    fireEvent.click(saveBtn);
    await waitFor(() => expect(capturedAddCalls.length).toBe(1));

    // 第二次：先展开高级设置，再填 proxy 再保存
    fireEvent.click(screen.getByTestId("advanced-settings-toggle"));
    const proxyInput = screen.getByPlaceholderText("http://127.0.0.1:7890") as HTMLInputElement;
    fireEvent.change(proxyInput, { target: { value: "http://127.0.0.1:7890" } });
    fireEvent.click(saveBtn);

    await waitFor(() => expect(capturedAddCalls.length + capturedUpdateCalls.length).toBe(2), { timeout: 2000 });

    expect(capturedAddCalls.length).toBe(1);
    expect(capturedUpdateCalls.length).toBe(1);
    expect(screen.queryByText(/already exists|409/)).not.toBeInTheDocument();
  });
});
