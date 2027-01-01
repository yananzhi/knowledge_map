import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import "@testing-library/jest-dom";
import type { LlmConnection } from "@knowledge-world/shared";
import { LlmConnectionManager } from "./LlmConnectionManager.js";
import type { PublicLlmConnection } from "../../services/api/llm-connections.js";

const { connectionRequest, connectionProbe, modelMetadataRequest } = vi.hoisted(() => ({
  connectionRequest: vi.fn(), connectionProbe: vi.fn(), modelMetadataRequest: vi.fn(),
}));
vi.mock("../../services/api/llm-connections.js", () => ({ connectionRequest, connectionProbe, modelMetadataRequest }));

const defaults = {
  model: "gpt-6-luna", context_window_tokens: 128000, max_tokens: 8192, vision: false,
  thinking_effort: "high", proxy_url: "http://127.0.0.1:8080",
} satisfies LlmConnection["models"][number];
const source: PublicLlmConnection = {
  name: "Gateway", protocol: "openai", base_url: "https://example.org/v1", provider: "custom",
  id: "c1", has_api_key: true, default_model: defaults.model, models: [{ model: "first" }, defaults],
};

beforeEach(() => {
  vi.resetAllMocks();
  let saved = source;
  connectionRequest.mockImplementation(async (_user: string, path: string, method: string, value: LlmConnection) => {
    if (method === "PUT" && path === "/c1") saved = { ...saved, ...value };
    return { connections: [saved], active_llm: "c1" };
  });
  connectionProbe.mockResolvedValue({ ok: true, models: ["first", "other", "other", "gpt-5.6-luna"] });
  modelMetadataRequest.mockResolvedValue({ vision: true, max_tokens: 4000 });
});

async function add() {
  render(<LlmConnectionManager userId="u" onChanged={vi.fn()} />);
  fireEvent.click(await screen.findByRole("button", { name: "管理配置" }));
  fireEvent.click(screen.getByRole("button", { name: "添加模型" }));
  return within(screen.getByRole("dialog", { name: "添加模型" }));
}

describe("在已有配置下添加模型", () => {
  it("先改代理再填兼容的模型 ID，仍沿用默认模型的思考档位", async () => {
    const dialog = await add();
    fireEvent.click(dialog.getByRole("button", { name: "手动输入 ID" }));
    fireEvent.click(dialog.getByText("模型参数"));
    fireEvent.change(dialog.getByLabelText("模型代理"), { target: { value: "direct" } });
    fireEvent.change(dialog.getByLabelText("模型 ID"), { target: { value: "gpt-5.6-luna" } });
    expect(dialog.getByLabelText("思考档位")).toHaveValue("high");
  });

  it("批量选择只提交一次，按默认模型独立复制，跳过目标不支持的思考档位", async () => {
    const dialog = await add();
    expect(await dialog.findByRole("checkbox", { name: "first" })).toBeDisabled();
    fireEvent.click(dialog.getByRole("checkbox", { name: "other" }));
    fireEvent.click(dialog.getByRole("checkbox", { name: "gpt-5.6-luna" }));
    fireEvent.click(dialog.getByRole("button", { name: "添加 2 个模型" }));
    await screen.findByText("other");
    const { proxy_url: _proxy, ...params } = defaults;
    const { thinking_effort: _effort, ...rest } = params;
    expect(connectionRequest.mock.calls.filter(call => call[2] === "PUT")).toEqual([[
      "u", "/c1", "PUT", expect.objectContaining({
        default_model: defaults.model,
        models: [...source.models, { ...rest, model: "other" }, { ...params, model: "gpt-5.6-luna" }],
      }),
    ]]);
    expect(connectionProbe).toHaveBeenCalledWith("u", "list-models", expect.objectContaining({
      use_config_id: "c1", proxy_url: undefined,
    }));
  });

  it("列表失败仍能手动输入，继承值可覆盖，元数据不能覆盖已填字段", async () => {
    connectionProbe.mockRejectedValue(new Error("offline"));
    const dialog = await add();
    await dialog.findByText(/offline/);
    fireEvent.click(dialog.getByRole("button", { name: "手动输入 ID" }));
    fireEvent.click(dialog.getByText("模型参数"));
    const id = dialog.getByLabelText("模型 ID");
    expect(id).toHaveValue("");
    expect(dialog.getByLabelText(/上下文窗口/)).toHaveValue("128K");
    fireEvent.change(id, { target: { value: "first" } });
    expect(dialog.getByRole("button", { name: "添加模型" })).toBeDisabled();
    fireEvent.change(id, { target: { value: "gpt-5.6-luna" } });
    fireEvent.change(dialog.getByLabelText(/最大输出/), { target: { value: "12K" } });
    await waitFor(() => expect(modelMetadataRequest).toHaveBeenCalled());
    expect(dialog.getByLabelText(/图片输入/)).toHaveValue("false");
    fireEvent.click(dialog.getByRole("button", { name: "添加模型" }));
    await waitFor(() => expect(connectionRequest).toHaveBeenCalledWith("u", "/c1", "PUT", expect.objectContaining({
      models: [...source.models, { ...defaults, proxy_url: undefined, model: "gpt-5.6-luna", max_tokens: 12000 }],
    })));
  });
});
