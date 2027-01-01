import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import type { PublicLlmConnection } from "../../services/api/llm-connections.js";
import { LlmConnectionManager } from "./LlmConnectionManager.js";

const { connectionRequest, connectionProbe, modelMetadataRequest } = vi.hoisted(() => ({
  connectionRequest: vi.fn(),
  connectionProbe: vi.fn(),
  modelMetadataRequest: vi.fn(),
}));

vi.mock("../../services/api/llm-connections.js", () => ({
  connectionRequest,
  connectionProbe,
  modelMetadataRequest,
}));

function connection(models: PublicLlmConnection["models"]): PublicLlmConnection {
  return {
    id: "conn-1",
    name: "Config A",
    base_url: "https://gateway.example/v1",
    provider: "custom",
    protocol: "openai",
    default_model: models[0].model,
    models,
    has_api_key: true,
  };
}

async function renderManager(initial: PublicLlmConnection) {
  let connections = [initial];
  connectionRequest.mockImplementation(async (_userId: string, suffix = "", method = "GET", body: Record<string, unknown> = {}) => {
    if (method === "GET" && suffix === "") return { active_llm: null, connections };
    if (method === "PUT" && suffix.startsWith("/")) {
      connections = [{ ...initial, ...body }];
      return { ok: true };
    }
    return { ok: true };
  });
  render(<LlmConnectionManager userId="u1" onChanged={vi.fn()} />);
  fireEvent.click(await screen.findByRole("button", { name: "管理配置" }));
}

beforeEach(() => {
  connectionRequest.mockReset();
  connectionProbe.mockReset();
  modelMetadataRequest.mockReset();
  modelMetadataRequest.mockResolvedValue({});
});

describe("LlmConnectionManager 模型级代理", () => {
  it("配置级代理可以只用于模型调用，关闭后保留地址，强制直连和单独代理不受影响", async () => {
    const proxy = { enabled: true, url: "https://localhost:443", for_list: true, for_models: true };
    await renderManager({ ...connection([{ model: "a" }, { model: "b", proxy_url: null },
      { model: "c", proxy_url: "http://localhost:7891" }]), proxy });
    expect(screen.getByText("跟随配置 · 443")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "编辑连接" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "获取模型列表" }));
    expect(screen.getByRole("checkbox", { name: /模型调用/ })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await screen.findByText("模型列表 · 直连");
    expect(screen.getByText("跟随配置 · 443")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "编辑连接" }));
    fireEvent.click(screen.getByRole("switch"));
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await screen.findByText("跟随配置 · 直连");
    expect(screen.getByText("强制直连")).toBeVisible();
    expect(screen.getByText("自定义代理 · 7891")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "编辑连接" }));
    fireEvent.click(screen.getByRole("switch"));
    expect(screen.getByLabelText("端口")).toHaveValue("443");
    expect(screen.getByLabelText("代理协议")).toHaveValue("https");
    expect(screen.getByRole("checkbox", { name: "获取模型列表" })).not.toBeChecked();
  });

  it("创建前即可走代理获取列表，首个模型可强制直连，切换后保留端口", async () => {
    connectionProbe.mockResolvedValue({ ok: true, models: ["first"] });
    await renderManager(connection([{ model: "existing" }]));
    fireEvent.click(screen.getByRole("button", { name: "添加 LLM 配置" }));
    fireEvent.click(screen.getByRole("button", { name: "自定义网关" }));
    const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
    fill("配置名称", "New");
    fill("API地址", "https://new.example/v1");
    fill("API密钥", "test-only");
    const toggle = screen.getByRole("switch", { name: "使用代理" });
    const list = screen.getByRole("button", { name: "获取模型列表" });
    fireEvent.click(toggle);
    expect(screen.getByLabelText("端口")).toHaveFocus();
    expect(list).toBeDisabled();
    fill("端口", "65536");
    expect(list).toBeDisabled();
    fill("端口", "7890");
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    expect(screen.getByLabelText("端口")).toHaveValue("7890");
    fireEvent.click(list);
    await waitFor(() => expect(connectionProbe).toHaveBeenCalledWith("u1", "list-models",
      expect.objectContaining({ proxy_url: "http://127.0.0.1:7890" })));
    fill("首个模型 ID", "first");
    fill("模型代理", "direct");
    fireEvent.click(screen.getByRole("button", { name: "测试连通性" }));
    await screen.findByText("测试通过");
    expect(connectionProbe).toHaveBeenLastCalledWith("u1", "test-llm", expect.objectContaining({ proxy_url: undefined }));
    fireEvent.click(screen.getByRole("button", { name: "创建配置" }));
    await waitFor(() => expect(connectionRequest).toHaveBeenCalledWith("u1", "", "POST", expect.objectContaining({
      proxy: { url: "http://127.0.0.1:7890", enabled: true, for_list: true, for_models: true },
      models: [expect.objectContaining({ model: "first", proxy_url: null })],
    })));
  });

  it("关闭配置级代理时，也能单独为模型设置代理", async () => {
    await renderManager(connection([
      { model: "model-a", proxy_url: "http://127.0.0.1:7890" },
      { model: "model-b" },
    ]));
    fireEvent.click(screen.getByRole("button", { name: "编辑连接" }));
    expect(screen.queryByLabelText("代理地址")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));

    fireEvent.click(screen.getAllByRole("button", { name: "参数" })[1]);
    fireEvent.change(screen.getByLabelText("模型代理"), { target: { value: "custom" } });
    expect(screen.getByLabelText("代理地址")).toHaveValue("127.0.0.1");
    fireEvent.change(screen.getByLabelText("端口"), { target: { value: "8888" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(connectionRequest).toHaveBeenCalledWith("u1", "/conn-1", "PUT", expect.objectContaining({
      models: [
        expect.objectContaining({ model: "model-a", proxy_url: "http://127.0.0.1:7890" }),
        expect.objectContaining({ model: "model-b", proxy_url: "http://127.0.0.1:8888" }),
      ],
    })));
    const body = connectionRequest.mock.calls.find(call => call[2] === "PUT")?.[3] as Record<string, unknown>;
    expect("proxy_url" in body).toBe(false);
  });

  it("批量添加模型：自定义调用代理不会改变获取列表的线路", async () => {
    connectionProbe.mockResolvedValue({ ok: true, models: ["model-new"] });
    await renderManager({ ...connection([{ model: "model-a" }]),
      proxy: { enabled: true, for_list: true, for_models: false, url: "http://localhost:8080" } });

    fireEvent.click(screen.getByRole("button", { name: "添加模型" }));
    await screen.findByRole("checkbox", { name: "model-new" });
    fireEvent.change(screen.getByLabelText("模型代理"), { target: { value: "custom" } });
    fireEvent.change(screen.getByLabelText("端口"), { target: { value: "7890" } });
    fireEvent.click(screen.getByRole("button", { name: "获取模型列表" }));

    await waitFor(() => expect(connectionProbe).toHaveBeenLastCalledWith("u1", "list-models", expect.objectContaining({
      proxy_url: "http://localhost:8080",
      base_url: "https://gateway.example/v1",
    })));

    const checkbox = await screen.findByRole("checkbox", { name: "model-new" });
    fireEvent.click(checkbox);
    fireEvent.click(screen.getByRole("button", { name: "添加 1 个模型" }));

    await waitFor(() => expect(connectionRequest).toHaveBeenCalledWith("u1", "/conn-1", "PUT", expect.objectContaining({
      models: expect.arrayContaining([
        expect.objectContaining({ model: "model-new", proxy_url: "http://127.0.0.1:7890" }),
      ]),
    })));
  });

  it("导入 v2 导出文件：连接级代理迁移到模型并可继续编辑保存", async () => {
    await renderManager(connection([{ model: "existing" }]));
    const imported = JSON.stringify({
      _format: "kw-llm-config",
      _version: 2,
      name: "Imported Gateway",
      config: {
        name: "Imported Gateway",
        protocol: "openai",
        provider: "custom",
        base_url: "https://imported.example/v1",
        proxy_url: "http://127.0.0.1:7890",
        default_model: "model-x",
        models: [{ model: "model-x" }],
      },
    });
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    const fakeFile = { name: "imported.kw-llm.json", type: "application/json", text: async () => imported } as unknown as File;
    Object.defineProperty(fileInput, "files", { value: [fakeFile], configurable: true });
    fireEvent.change(fileInput);

    await screen.findByRole("button", { name: "创建配置" });
    expect(screen.getByLabelText("模型代理")).toHaveValue("custom");
    expect(screen.getAllByLabelText("端口").map(input => input.getAttribute("value"))).toEqual(["7890", "7890"]);
  });
});
