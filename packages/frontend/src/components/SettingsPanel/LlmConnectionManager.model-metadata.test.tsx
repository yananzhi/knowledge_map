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

function connection(model: string, extra: { max_tokens?: number } = {}): PublicLlmConnection {
  return {
    id: "conn-1",
    name: "Config A",
    base_url: "https://opencode.ai/zen/go/v1",
    provider: "opencode-go",
    protocol: "openai",
    default_model: model,
    models: [{ model, ...extra }],
    has_api_key: true,
  };
}

async function openModelParameters(source: PublicLlmConnection) {
  connectionRequest.mockResolvedValue({ active_llm: null, connections: [source] });
  render(<LlmConnectionManager userId="u1" onChanged={vi.fn()} />);
  fireEvent.click(await screen.findByRole("button", { name: "管理配置" }));
  const paramsButton = await screen.findByRole("button", { name: "参数" });
  fireEvent.click(paramsButton);
}

beforeEach(() => {
  connectionRequest.mockReset();
  connectionProbe.mockReset();
  modelMetadataRequest.mockReset();
});

describe("LlmConnectionManager 模型参数自动匹配", () => {
  it("修改代理后更换模型 ID，不沿用上个 ID 自动匹配的参数", async () => {
    modelMetadataRequest.mockResolvedValueOnce({ max_tokens: 8000 }).mockResolvedValue({ max_tokens: 12000 });
    await openModelParameters(connection("first"));
    await waitFor(() => expect(screen.getByLabelText(/最大输出/)).toHaveValue("8K"));
    fireEvent.change(screen.getByLabelText("模型代理"), { target: { value: "custom" } });
    fireEvent.change(screen.getByLabelText("代理地址"), { target: { value: "localhost" } });
    fireEvent.change(screen.getByLabelText("端口"), { target: { value: "8080" } });
    fireEvent.change(screen.getByLabelText("模型 ID"), { target: { value: "second" } });
    await waitFor(() => expect(screen.getByLabelText(/最大输出/)).toHaveValue("12K"));
    expect(screen.getByLabelText("代理地址")).toHaveValue("localhost");
    expect(screen.getByLabelText("端口")).toHaveValue("8080");
  });

  it("新建配置时首个模型也按 ID 补全空参数", async () => {
    connectionRequest.mockResolvedValue({ active_llm: null, connections: [] });
    modelMetadataRequest.mockResolvedValue({ context_window_tokens: 128000, vision: true });
    render(<LlmConnectionManager userId="u1" onChanged={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "添加 LLM 配置" }));
    fireEvent.click(screen.getByRole("button", { name: "自定义网关" }));
    fireEvent.change(screen.getByLabelText("首个模型 ID"), { target: { value: "first" } });
    fireEvent.click(screen.getByText("模型参数"));
    await waitFor(() => expect(screen.getByLabelText(/上下文窗口/)).toHaveValue("128K"));
    expect(screen.getByLabelText(/图片输入/)).toHaveValue("true");
  });

  it("打开参数面板时按模型 ID 匹配并自动填入空字段", async () => {
    modelMetadataRequest.mockResolvedValue({ context_window_tokens: 1000000, max_tokens: 384000, vision: true });
    await openModelParameters(connection("deepseek-v4.1-flash"));

    await waitFor(() => expect(screen.getByLabelText(/上下文窗口/)).toHaveValue("1M"));
    expect(screen.getByLabelText(/最大输出/)).toHaveValue("384K");
    expect(screen.getByLabelText(/图片输入/)).toHaveValue("true");
    expect(modelMetadataRequest).toHaveBeenCalledWith("u1", "deepseek-v4.1-flash", {
      base_url: "https://opencode.ai/zen/go/v1",
      provider: "opencode-go",
      protocol: "openai",
    });
  });

  it("不覆盖用户已填写的值", async () => {
    modelMetadataRequest.mockResolvedValue({ context_window_tokens: 1000000, max_tokens: 384000, vision: true });
    await openModelParameters(connection("deepseek-v4.1-flash", { max_tokens: 50000 }));

    await waitFor(() => expect(screen.getByLabelText(/上下文窗口/)).toHaveValue("1M"));
    expect(screen.getByLabelText(/最大输出/)).toHaveValue("50K");
    expect(screen.getByLabelText(/图片输入/)).toHaveValue("true");
  });

  it("匹配不到或请求失败时保持静默，不显示错误", async () => {
    modelMetadataRequest.mockResolvedValue({});
    await openModelParameters(connection("muse-ember-1.1"));
    await waitFor(() => expect(modelMetadataRequest).toHaveBeenCalled());
    expect(screen.getByLabelText(/上下文窗口/)).toHaveValue("");
    expect(screen.getByLabelText(/最大输出/)).toHaveValue("");
    expect(screen.getByLabelText(/图片输入/)).toHaveValue("");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("请求抛错时同样静默", async () => {
    modelMetadataRequest.mockRejectedValue(new Error("offline"));
    await openModelParameters(connection("muse-ember-1.1"));
    await waitFor(() => expect(modelMetadataRequest).toHaveBeenCalled());
    expect(screen.getByLabelText(/上下文窗口/)).toHaveValue("");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
