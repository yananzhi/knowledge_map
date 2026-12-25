import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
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
      connections = [body as unknown as PublicLlmConnection];
      return { ok: true };
    }
    return { ok: true };
  });
  render(<LlmConnectionManager userId="u1" onChanged={vi.fn()} />);
  await screen.findByText("Config A");
}

async function openConnectionEditor() {
  const card = screen.getByText("Config A").closest("article");
  if (!card) throw new Error("card not found");
  fireEvent.click(within(card).getByLabelText("编辑"));
  await waitFor(() => expect(screen.getByRole("button", { name: "保存" })).toBeInTheDocument());
}

function editorModelRow(model: string): HTMLElement {
  const row = Array.from(document.querySelectorAll(".kw-model-entry")).find(item => item.textContent?.includes(model));
  if (!row) throw new Error(`editor row not found: ${model}`);
  return row as HTMLElement;
}

beforeEach(() => {
  connectionRequest.mockReset();
  connectionProbe.mockReset();
  modelMetadataRequest.mockReset();
  modelMetadataRequest.mockResolvedValue({});
});

describe("LlmConnectionManager 模型级代理", () => {
  it("连接级高级设置不再有代理；模型参数里的代理编辑后保存到该模型", async () => {
    await renderManager(connection([
      { model: "model-a", proxy_url: "http://127.0.0.1:7890" },
      { model: "model-b" },
    ]));
    await openConnectionEditor();

    fireEvent.click(screen.getByRole("button", { name: "编辑连接" }));
    fireEvent.click(screen.getByText("高级连接设置"));
    expect(screen.queryByLabelText("代理地址")).not.toBeInTheDocument();

    fireEvent.click(within(editorModelRow("model-b")).getByRole("button", { name: "参数" }));
    const proxy = screen.getByLabelText("代理地址");
    expect(proxy).toHaveValue("");
    fireEvent.change(proxy, { target: { value: "http://127.0.0.1:8888" } });
    fireEvent.click(screen.getByRole("button", { name: "应用模型参数" }));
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

  it("内联添加模型：拉取列表使用 picker 代理，代理同时写入新添加的模型", async () => {
    connectionProbe.mockResolvedValue({ ok: true, models: ["model-new"] });
    await renderManager(connection([{ model: "model-a" }]));
    await openConnectionEditor();

    fireEvent.click(screen.getByRole("button", { name: "添加模型" }));
    fireEvent.change(screen.getByLabelText("代理地址"), { target: { value: "http://127.0.0.1:7890" } });
    fireEvent.click(screen.getByRole("button", { name: "获取模型列表" }));

    await waitFor(() => expect(connectionProbe).toHaveBeenCalledWith("u1", "list-models", expect.objectContaining({
      proxy_url: "http://127.0.0.1:7890",
      base_url: "https://gateway.example/v1",
    })));

    const checkbox = await screen.findByRole("checkbox", { name: "model-new" });
    fireEvent.click(checkbox);
    fireEvent.click(screen.getByRole("button", { name: /添加所选模型/ }));

    fireEvent.click(within(editorModelRow("model-new")).getByRole("button", { name: "参数" }));
    expect(screen.getByLabelText("代理地址")).toHaveValue("http://127.0.0.1:7890");
    fireEvent.click(screen.getByRole("button", { name: "应用模型参数" }));
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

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

    await waitFor(() => expect(screen.getByRole("button", { name: "保存" })).toBeInTheDocument());
    fireEvent.click(within(editorModelRow("model-x")).getByRole("button", { name: "参数" }));
    expect(screen.getByLabelText("代理地址")).toHaveValue("http://127.0.0.1:7890");
  });
});
