/**
 * SettingsPanel.model-list.test.tsx — Model 列表获取按钮 + 自定义下拉的 TDD 测试。
 *
 * 覆盖正交维度：
 * - 按钮在 Base URL 为空时禁用（含 hint 文案），可用时为白底蓝边描边样式
 * - 点击后调 apiListLlmModels 传协议/base_url/key
 * - 成功 → 自定义下拉(models-dropdown)渲染 + 成功消息 + 可继续手动输入自定义值
 * - 输入查询只排序不过滤：全部候选保留，最优匹配置顶
 * - 点击下拉项回填输入框并收起
 * - 成功但空列表 → 提示手动输入，无下拉
 * - 失败 → 错误消息，仍可手动输入
 * - 编辑模式传 configName（use_config_name）
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import { SettingsPanel } from "./SettingsPanel.js";

let nextConfig: Record<string, unknown> = {};
let listModelsResult: { ok: boolean; models: string[]; error?: string };
let capturedListModelsCalls: Array<{ userId: string; llmConfig: Record<string, unknown>; configName?: string }> = [];
// 可控延迟返回：置为 () => Promise 后 apiListLlmModels 用它，用于竞态/时序测试。
let listModelsFactory: (() => Promise<{ ok: boolean; models: string[]; error?: string }>) | null = null;

vi.mock("../../services/api/index.js", () => ({
  apiGetConfig: vi.fn(() => Promise.resolve(nextConfig)),
  apiUpdateConfig: vi.fn(() => Promise.resolve({ success: true })),
  apiReseed: vi.fn(() => Promise.resolve({ reseeded: false })),
  apiAddLLMConfig: vi.fn(() => Promise.resolve({ success: true })),
  apiUpdateLLMConfig: vi.fn(() => Promise.resolve({ success: true })),
  apiDeleteLLMConfig: vi.fn(() => Promise.resolve({ success: true })),
  apiSetActiveLLM: vi.fn(() => Promise.resolve({ success: true })),
  apiTestConnectivity: vi.fn(() => Promise.resolve({ ok: true, msg: "" })),
  apiListLlmModels: vi.fn((userId: string, llmConfig: Record<string, unknown>, configName?: string) => {
    capturedListModelsCalls.push({ userId, llmConfig: { ...llmConfig }, configName });
    if (listModelsFactory) return listModelsFactory();
    return Promise.resolve(listModelsResult);
  }),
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
  capturedListModelsCalls = [];
  listModelsResult = { ok: true, models: ["model-a", "model-b"] };
  listModelsFactory = null;
  nextConfig = {
    _version: 4,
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

async function openAddForm() {
  renderPanel();
  // 等 loadConfig 完成，list 视图渲染出入口按钮
  const addBtn = await screen.findByText(/添加 LLM 配置|Add LLM Config/);
  fireEvent.click(addBtn);
  const custom = await screen.findAllByText(/自定义配置|custom/i);
  fireEvent.click(custom[0]);
  await waitFor(() => expect(screen.getByTestId("model-input")).toBeInTheDocument());
}

async function fillBaseUrl(url: string) {
  const inputs = screen.getAllByPlaceholderText(/https/);
  const baseUrlInput = inputs.find((el) => (el as HTMLInputElement).placeholder?.includes("https://api.deepseek.com"));
  fireEvent.change(baseUrlInput!, { target: { value: url } });
}

describe("SettingsPanel Model 列表获取", () => {
  it("Base URL 为空时按钮禁用并显示 hint", async () => {
    await openAddForm();
    const btn = screen.getByTestId("fetch-models-button") as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(screen.getByText(/模型下拉需先填写 API地址|Enter Base URL first/i)).toBeInTheDocument();
  });

  it("点击后调 apiListLlmModels 传协议/base_url/api_key", async () => {
    await openAddForm();
    const baseInputs = screen.getAllByPlaceholderText("https://api.deepseek.com");
    fireEvent.change(baseInputs[0], { target: { value: "https://api.deepseek.com" } });
    fireEvent.change(screen.getByTestId("model-input"), { target: { value: "deepseek-v4-pro" } });
    fireEvent.click(screen.getByTestId("fetch-models-button"));

    await waitFor(() => expect(capturedListModelsCalls.length).toBe(1));
    const call = capturedListModelsCalls[0];
    expect(call.userId).toBe("default");
    expect(call.llmConfig.protocol).toBe("openai");
    expect(call.llmConfig.base_url).toBe("https://api.deepseek.com");
    expect(call.llmConfig.model).toBe("deepseek-v4-pro");
  });

  it("成功时渲染自定义下拉项与成功消息", async () => {
    await openAddForm();
    fireEvent.change(screen.getAllByPlaceholderText("https://api.deepseek.com")[0], { target: { value: "https://api.deepseek.com" } });
    fireEvent.click(screen.getByTestId("fetch-models-button"));

    await waitFor(() => expect(screen.getByTestId("model-list-msg")).toHaveTextContent("2"));
    const dropdown = screen.getByTestId("models-dropdown");
    expect(dropdown.querySelectorAll('[data-testid="model-option"]')).toHaveLength(2);
    // 容器可滚动(参考实现:maxHeight 180 + overflowY auto)
    expect(dropdown).toHaveStyle({ maxHeight: "180px", overflowY: "auto" });
  });

  it("获取按钮可用时为白底蓝边描边样式(参考实现)", async () => {
    await openAddForm();
    const btn = screen.getByTestId("fetch-models-button");
    // Base URL 为空 → 禁用灰态
    expect(btn).toHaveStyle({ backgroundColor: "rgb(245, 245, 245)" });
    fireEvent.change(screen.getAllByPlaceholderText("https://api.deepseek.com")[0], { target: { value: "https://api.deepseek.com" } });
    // 填了 Base URL → 白底 + 蓝边 + 蓝字
    expect(btn).toHaveStyle({ backgroundColor: "#fff", color: "#4a90d9", border: "1px solid #4a90d9" });
  });

  it("输入查询只排序不过滤：全部候选保留，最优匹配置顶", async () => {
    listModelsResult = { ok: true, models: ["deepseek-chat", "deepseek-reasoner", "chatglm-pro"] };
    await openAddForm();
    fireEvent.change(screen.getAllByPlaceholderText("https://api.deepseek.com")[0], { target: { value: "https://api.deepseek.com" } });
    fireEvent.click(screen.getByTestId("fetch-models-button"));

    await waitFor(() => expect(screen.getByTestId("models-dropdown")).toBeInTheDocument());
    fireEvent.change(screen.getByTestId("model-input"), { target: { value: "chat" } });

    const rows = screen.getAllByTestId("model-option");
    expect(rows).toHaveLength(3); // 不过滤：不匹配的 deepseek-reasoner 仍在
    expect(rows[0]).toHaveTextContent("chatglm-pro");       // 前缀匹配置顶
    expect(rows[1]).toHaveTextContent("deepseek-chat");     // 分隔符边界次之
    expect(rows[2]).toHaveTextContent("deepseek-reasoner"); // 不匹配保留末尾，原序不变

    // 全不匹配的查询也只影响分组，不减少候选
    fireEvent.change(screen.getByTestId("model-input"), { target: { value: "zzz" } });
    expect(screen.getAllByTestId("model-option").map((r) => r.textContent)).toEqual([
      "deepseek-chat",
      "deepseek-reasoner",
      "chatglm-pro",
    ]);
  });

  it("点击下拉项回填输入框并收起下拉", async () => {
    await openAddForm();
    fireEvent.change(screen.getAllByPlaceholderText("https://api.deepseek.com")[0], { target: { value: "https://api.deepseek.com" } });
    fireEvent.click(screen.getByTestId("fetch-models-button"));

    await waitFor(() => expect(screen.getByTestId("models-dropdown")).toBeInTheDocument());
    fireEvent.click(screen.getAllByTestId("model-option")[1]);
    expect((screen.getByTestId("model-input") as HTMLInputElement).value).toBe("model-b");
    expect(screen.queryByTestId("models-dropdown")).not.toBeInTheDocument();
    expect(screen.queryByTestId("model-list-msg")).not.toBeInTheDocument();
  });

  it("成功但空列表时提示手动输入且无下拉", async () => {
    listModelsResult = { ok: true, models: [] };
    await openAddForm();
    fireEvent.change(screen.getAllByPlaceholderText("https://api.deepseek.com")[0], { target: { value: "https://api.deepseek.com" } });
    fireEvent.click(screen.getByTestId("fetch-models-button"));

    await waitFor(() => expect(screen.getByTestId("model-list-msg")).toBeInTheDocument());
    expect(screen.getByText(/未获取到可用模型|No models returned/i)).toBeInTheDocument();
    expect(screen.queryByTestId("models-dropdown")).not.toBeInTheDocument();
  });

  it("失败时显示错误消息,仍可手动输入 model", async () => {
    listModelsResult = { ok: false, error: "Invalid API key" };
    await openAddForm();
    fireEvent.change(screen.getAllByPlaceholderText("https://api.deepseek.com")[0], { target: { value: "https://api.deepseek.com" } });
    fireEvent.click(screen.getByTestId("fetch-models-button"));

    await waitFor(() => expect(screen.getByText(/Invalid API key|获取模型列表失败|Failed to fetch models/i)).toBeInTheDocument());
    // 手动输入仍可用
    fireEvent.change(screen.getByTestId("model-input"), { target: { value: "my-custom-model" } });
    expect((screen.getByTestId("model-input") as HTMLInputElement).value).toBe("my-custom-model");
  });

  it("编辑模式传 configName（use_config_name 解析 key）", async () => {
    nextConfig = {
      _version: 4,
      active_llm: "saved-llm",
      llms: {
        "saved-llm": { protocol: "openai", provider: "x", model: "m", base_url: "https://api.deepseek.com", api_key: "sk-x" },
      },
      content_gen: { intro_generation_mode: "simple", review_animation_mode: "auto", page_generation_style: "diagram" },
    };
    renderPanel();
    fireEvent.click(await screen.findByText(/编辑|Edit/i));
    await waitFor(() => expect(screen.getByTestId("model-input")).toBeInTheDocument());
    fireEvent.change(screen.getAllByPlaceholderText("https://api.deepseek.com")[0], { target: { value: "https://api.deepseek.com" } });
    fireEvent.click(screen.getByTestId("fetch-models-button"));
    await waitFor(() => expect(capturedListModelsCalls.length).toBe(1));
    expect(capturedListModelsCalls[0].configName).toBe("saved-llm");
  });

  it("切换协议后清空已获取的下拉（避免跨协议下拉误导）", async () => {
    await openAddForm();
    fireEvent.change(screen.getAllByPlaceholderText("https://api.deepseek.com")[0], { target: { value: "https://api.deepseek.com" } });
    fireEvent.click(screen.getByTestId("fetch-models-button"));
    await waitFor(() => expect(screen.getByTestId("models-dropdown")).toBeInTheDocument());
    expect(screen.getAllByTestId("model-option")).toHaveLength(2);

    const protocolSelect = document.querySelector("select") as HTMLSelectElement;
    fireEvent.change(protocolSelect, { target: { value: "anthropic" } });
    expect(screen.queryByTestId("models-dropdown")).not.toBeInTheDocument();
    expect(screen.queryByTestId("model-list-msg")).not.toBeInTheDocument();
  });

it("fetch 进行中重复点击不发起第二次请求（disabled + ref 锁双重防线）", async () => {
    await openAddForm();
    fireEvent.change(screen.getAllByPlaceholderText("https://api.deepseek.com")[0], { target: { value: "https://api.deepseek.com" } });
    const btn = screen.getByTestId("fetch-models-button");
    // disabled 属性在 jsdom/浏览器中已拦截二次点击；ref 锁兜住同一 tick 内
    // 的编程式/无障碍复入。正回归：任何一次 fetch 至多一次请求。
    fireEvent.click(btn);
    fireEvent.click(btn);
    await waitFor(() => expect(capturedListModelsCalls.length).toBe(1));
  });

  it("获取列表成功后不覆盖用户已手输的 model 值", async () => {
    await openAddForm();
    fireEvent.change(screen.getByTestId("model-input"), { target: { value: "my-custom-model" } });
    fireEvent.change(screen.getAllByPlaceholderText("https://api.deepseek.com")[0], { target: { value: "https://api.deepseek.com" } });
    fireEvent.click(screen.getByTestId("fetch-models-button"));
    await waitFor(() => expect(screen.getByTestId("models-dropdown")).toBeInTheDocument());
    expect((screen.getByTestId("model-input") as HTMLInputElement).value).toBe("my-custom-model");
  });

  it("协议下拉包含 openai-responses 选项", async () => {
    await openAddForm();
    const protocolSelect = document.querySelector("select") as HTMLSelectElement;
    const options = Array.from(protocolSelect.querySelectorAll("option")).map((o) => o.value);
    expect(options).toContain("openai-responses");
    expect(options).toContain("openai");
    expect(options).toContain("anthropic");
    expect(options).toContain("google");
  });

  it("选择 openai-responses 协议显示 Base URL 不带后缀的提示", async () => {
    await openAddForm();
    const protocolSelect = document.querySelector("select") as HTMLSelectElement;
    fireEvent.change(protocolSelect, { target: { value: "openai-responses" } });
    expect(screen.getByTestId("base-url-responses-hint")).toBeInTheDocument();
    const baseInput = screen.getByPlaceholderText("https://opencode.ai/zen/go/v1") as HTMLInputElement;
    expect(baseInput.value).toBe("");
  });

  it("openai-responses 协议下获取模型列表携带该协议", async () => {
    await openAddForm();
    const protocolSelect = document.querySelector("select") as HTMLSelectElement;
    fireEvent.change(protocolSelect, { target: { value: "openai-responses" } });
    fireEvent.change(screen.getAllByPlaceholderText("https://opencode.ai/zen/go/v1")[0], { target: { value: "https://opencode.ai/zen/go/v1" } });
    fireEvent.change(screen.getByTestId("model-input"), { target: { value: "muse-spark-1.2-contributor" } });
    fireEvent.click(screen.getByTestId("fetch-models-button"));
    await waitFor(() => expect(capturedListModelsCalls.length).toBe(1));
    expect(capturedListModelsCalls[0].llmConfig.protocol).toBe("openai-responses");
    expect(capturedListModelsCalls[0].llmConfig.base_url).toBe("https://opencode.ai/zen/go/v1");
  });

  it("在途 fetch 完成时若发生协议切换，旧数据不得回填（竞态防护）", async () => {
    await openAddForm();
    fireEvent.change(screen.getAllByPlaceholderText("https://api.deepseek.com")[0], { target: { value: "https://api.deepseek.com" } });
    let resolveLater: (v: { ok: boolean; models: string[]; error?: string }) => void = () => {};
    listModelsFactory = () => new Promise((res) => { resolveLater = res; });
    fireEvent.click(screen.getByTestId("fetch-models-button"));
    await waitFor(() => expect(capturedListModelsCalls.length).toBe(1));

    // fetch 未返回时切换协议 → 列表应清空
    const protocolSelect = document.querySelector("select") as HTMLSelectElement;
    fireEvent.change(protocolSelect, { target: { value: "anthropic" } });
    expect(screen.queryByTestId("models-dropdown")).not.toBeInTheDocument();

    // 旧请求此刻才返回 → 结果必须被丢弃，不得把旧协议的模型回填到新协议视图
    resolveLater({ ok: true, models: ["stale-model-a", "stale-model-b"] });
    await waitFor(() => {
      expect(capturedListModelsCalls.length).toBe(1);
    });
    // 给 setState 微任务机会
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId("models-dropdown")).not.toBeInTheDocument();
    expect(screen.queryByTestId("model-list-msg")).not.toBeInTheDocument();
  });

  it("导入配置文件后清空已获取的 model 列表（跨协议/跨 base_url 防误导）", async () => {
    await openAddForm();
    // 先以 openai 协议取出列表
    fireEvent.change(screen.getAllByPlaceholderText("https://api.deepseek.com")[0], { target: { value: "https://api.deepseek.com" } });
    fireEvent.click(screen.getByTestId("fetch-models-button"));
    await waitFor(() => expect(screen.getByTestId("models-dropdown")).toBeInTheDocument());

    // 导入一个 openai-responses 配置文件 → 旧列表必须清空，防止下拉误导
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    const imported = JSON.stringify({
      _format: "kw-llm-config",
      _version: 1,
      name: "muse",
      config: {
        protocol: "openai-responses",
        provider: "muse",
        model: "muse-spark-1.2-contributor",
        api_key: "",
        base_url: "https://opencode.ai/zen/go/v1",
      },
    });
    // jsdom 的 File 无 .text()，用带 text() 的伪文件对象模拟选中。
    const fakeFile = { name: "muse.kw-llm.json", type: "application/json", text: async () => imported } as unknown as File;
    Object.defineProperty(fileInput, "files", { value: [fakeFile] });
    fireEvent.change(fileInput);

    await waitFor(() => expect(screen.getByText(/已导入|imported/i)).toBeInTheDocument());
    expect(screen.queryByTestId("models-dropdown")).not.toBeInTheDocument();
    expect(screen.queryByTestId("model-list-msg")).not.toBeInTheDocument();
  });

  // ---- 审查补充:重复 id / 异常路径 / 选后再取 / 在途选择 / StrictMode 正回归 ----

  it("重复模型 id 在入口去重:排序重排后不出现幻影重复行(React key 冲突防护)", async () => {
    // 后端透传 /models 响应不去重;重复 id + 重排曾导致 React 重复 key → 渲染出 4 行幻影
    listModelsResult = { ok: true, models: ["gpt-4", "gpt-4", "gpt-4o"] };
    await openAddForm();
    fireEvent.change(screen.getAllByPlaceholderText("https://api.deepseek.com")[0], { target: { value: "https://api.deepseek.com" } });
    fireEvent.click(screen.getByTestId("fetch-models-button"));

    await waitFor(() => expect(screen.getByTestId("models-dropdown")).toBeInTheDocument());
    expect(screen.getAllByTestId("model-option").map((r) => r.textContent)).toEqual(["gpt-4", "gpt-4o"]);

    // 输入触发重排:仍是 2 行,无幻影重复
    fireEvent.change(screen.getByTestId("model-input"), { target: { value: "4o" } });
    expect(screen.getAllByTestId("model-option").map((r) => r.textContent)).toEqual(["gpt-4o", "gpt-4"]);

    // 清回空查询再重排一次(回到原序),行数仍不得变化
    fireEvent.change(screen.getByTestId("model-input"), { target: { value: "" } });
    expect(screen.getAllByTestId("model-option").map((r) => r.textContent)).toEqual(["gpt-4", "gpt-4o"]);
  });

  it("apiListLlmModels 抛异常(reject)时显示失败消息且无下拉", async () => {
    listModelsFactory = () => Promise.reject(new Error("network down"));
    await openAddForm();
    fireEvent.change(screen.getAllByPlaceholderText("https://api.deepseek.com")[0], { target: { value: "https://api.deepseek.com" } });
    fireEvent.click(screen.getByTestId("fetch-models-button"));

    await waitFor(() => expect(screen.getByText(/network down/)).toBeInTheDocument());
    expect(screen.queryByTestId("models-dropdown")).not.toBeInTheDocument();
    // 输入框仍可手动输入
    fireEvent.change(screen.getByTestId("model-input"), { target: { value: "manual-model" } });
    expect((screen.getByTestId("model-input") as HTMLInputElement).value).toBe("manual-model");
  });

  it("点击下拉项后可再次获取:epoch 递增不阻碍后续请求", async () => {
    await openAddForm();
    fireEvent.change(screen.getAllByPlaceholderText("https://api.deepseek.com")[0], { target: { value: "https://api.deepseek.com" } });
    fireEvent.click(screen.getByTestId("fetch-models-button"));
    await waitFor(() => expect(screen.getByTestId("models-dropdown")).toBeInTheDocument());

    fireEvent.click(screen.getAllByTestId("model-option")[0]);
    expect((screen.getByTestId("model-input") as HTMLInputElement).value).toBe("model-a");
    expect(screen.queryByTestId("models-dropdown")).not.toBeInTheDocument();

    // 选中后再次点击获取 → 新请求正常发出且下拉重新出现
    fireEvent.click(screen.getByTestId("fetch-models-button"));
    expect(await screen.findByTestId("models-dropdown")).toBeInTheDocument();
    expect(capturedListModelsCalls.length).toBe(2);
  });

  it("fetch 在途时点击下拉项:回填选中值,旧响应返回后被丢弃不重开下拉", async () => {
    await openAddForm();
    fireEvent.change(screen.getAllByPlaceholderText("https://api.deepseek.com")[0], { target: { value: "https://api.deepseek.com" } });
    // 第一次获取(立即成功)展示下拉
    fireEvent.click(screen.getByTestId("fetch-models-button"));
    await waitFor(() => expect(screen.getByTestId("models-dropdown")).toBeInTheDocument());

    // 第二次获取挂起;在途期间点击下拉项回填
    let resolveLater: (v: { ok: boolean; models: string[]; error?: string }) => void = () => {};
    listModelsFactory = () => new Promise((res) => { resolveLater = res; });
    fireEvent.click(screen.getByTestId("fetch-models-button"));
    await waitFor(() => expect(capturedListModelsCalls.length).toBe(2));
    fireEvent.click(screen.getAllByTestId("model-option")[1]);
    expect((screen.getByTestId("model-input") as HTMLInputElement).value).toBe("model-b");
    expect(screen.queryByTestId("models-dropdown")).not.toBeInTheDocument();

    // 在途响应此刻返回 → 结果被丢弃:不得重开下拉,也不得覆盖已选值
    resolveLater({ ok: true, models: ["stale-x", "stale-y"] });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId("models-dropdown")).not.toBeInTheDocument();
    expect((screen.getByTestId("model-input") as HTMLInputElement).value).toBe("model-b");
    // 按钮从加载态恢复(disabled 解除)
    expect((screen.getByTestId("fetch-models-button") as HTMLButtonElement).disabled).toBe(false);
  });

  it("再次获取失败时保留上一次成功列表(既有行为:失败不清空最后可用候选)", async () => {
    await openAddForm();
    fireEvent.change(screen.getAllByPlaceholderText("https://api.deepseek.com")[0], { target: { value: "https://api.deepseek.com" } });
    fireEvent.click(screen.getByTestId("fetch-models-button"));
    await waitFor(() => expect(screen.getByTestId("models-dropdown")).toBeInTheDocument());

    // 第二次获取失败 → 错误消息出现,上一次的候选列表仍可继续选用
    listModelsResult = { ok: false, error: "boom" };
    fireEvent.click(screen.getByTestId("fetch-models-button"));
    await waitFor(() => expect(screen.getByText(/boom/)).toBeInTheDocument());
    expect(screen.getAllByTestId("model-option").map((r) => r.textContent)).toEqual(["model-a", "model-b"]);
    fireEvent.click(screen.getAllByTestId("model-option")[0]);
    expect((screen.getByTestId("model-input") as HTMLInputElement).value).toBe("model-a");
  });

  it("超长模型 id 行渲染省略号样式并带 title 完整提示", async () => {
    const longId = "vendor/" + "x".repeat(300) + "-preview";
    listModelsResult = { ok: true, models: [longId] };
    await openAddForm();
    fireEvent.change(screen.getAllByPlaceholderText("https://api.deepseek.com")[0], { target: { value: "https://api.deepseek.com" } });
    fireEvent.click(screen.getByTestId("fetch-models-button"));

    const row = await screen.findByTestId("model-option");
    expect(row).toHaveTextContent(longId);
    expect(row).toHaveAttribute("title", longId);
    expect(row).toHaveStyle({ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" });
  });

  it("StrictMode 双挂载下获取→输入排序→点击回填均正常", async () => {
    // 应用入口(index.tsx)使用 React.StrictMode:双调用渲染/Effect 下交互不得异常
    render(React.createElement(React.StrictMode, null,
      React.createElement(SettingsPanel, { open: true, onClose: () => {} })));
    const addBtn = await screen.findByText(/添加 LLM 配置|Add LLM Config/);
    fireEvent.click(addBtn);
    const custom = await screen.findAllByText(/自定义配置|custom/i);
    fireEvent.click(custom[0]);
    await waitFor(() => expect(screen.getByTestId("model-input")).toBeInTheDocument());

    fireEvent.change(screen.getAllByPlaceholderText("https://api.deepseek.com")[0], { target: { value: "https://api.deepseek.com" } });
    fireEvent.click(screen.getByTestId("fetch-models-button"));
    await waitFor(() => expect(screen.getByTestId("models-dropdown")).toBeInTheDocument());

    fireEvent.change(screen.getByTestId("model-input"), { target: { value: "b" } });
    expect(screen.getAllByTestId("model-option")[0]).toHaveTextContent("model-b");

    fireEvent.click(screen.getAllByTestId("model-option")[0]);
    expect((screen.getByTestId("model-input") as HTMLInputElement).value).toBe("model-b");
    expect(screen.queryByTestId("models-dropdown")).not.toBeInTheDocument();
  });
});
