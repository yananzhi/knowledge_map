import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import "@testing-library/jest-dom";
import type { PublicLlmConnection } from "../../services/api/llm-connections.js";
import { AppDialogHost } from "../AppDialog/index.js";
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

function connection(
  id: string,
  name: string,
  models: PublicLlmConnection["models"],
  defaultModel: string,
): PublicLlmConnection {
  return {
    id,
    name,
    base_url: "https://gateway.example/v1",
    provider: "custom",
    protocol: "openai",
    default_model: defaultModel,
    models,
    has_api_key: true,
  };
}

let connections: PublicLlmConnection[] = [];

async function renderManager(initial: PublicLlmConnection[]) {
  connections = initial;
  connectionRequest.mockImplementation(async (_userId: string, suffix = "", method = "GET", body: Record<string, unknown> = {}) => {
    if (method === "GET" && suffix === "") {
      return { active_llm: null, connections };
    }
    if (method === "PUT" && suffix.startsWith("/") && suffix !== "/active") {
      const id = decodeURIComponent(suffix.slice(1));
      connections = connections.map(item => item.id === id ? { ...item, ...body } as PublicLlmConnection : item);
      return { ok: true };
    }
    return { ok: true };
  });
  render(<><AppDialogHost /><LlmConnectionManager userId="u1" onChanged={vi.fn()} /></>);
  fireEvent.click(await screen.findByRole("button", { name: "管理配置" }));
}

function card() {
  return screen.getByRole("article", { name: "Config A" });
}

function modelRow(model: string) {
  const row = within(card()).getByText(model).closest(".kw-connection-model-row");
  if (!row) throw new Error(`row not found: ${model}`);
  return row as HTMLElement;
}

function modelOption(model: string, name: string) {
  const row = within(modelRow(model));
  fireEvent.click(row.getByRole("button", { name: /更多模型操作/ }));
  return row.getByRole("menuitem", { name });
}

beforeEach(() => {
  connectionRequest.mockReset();
  connectionProbe.mockReset();
  modelMetadataRequest.mockReset();
  modelMetadataRequest.mockResolvedValue({});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("LlmConnectionManager 卡片模型列表与独立操作", () => {
  it("卡片展示连接下全部模型并标记默认模型", async () => {
    await renderManager([connection("conn-1", "Config A", [
      { model: "model-a" },
      { model: "model-b" },
      { model: "model-c" },
    ], "model-b")]);

    expect(within(card()).getByText("model-a")).toBeInTheDocument();
    expect(within(card()).getByText("model-b")).toBeInTheDocument();
    expect(within(card()).getByText("model-c")).toBeInTheDocument();
    expect(modelRow("model-b")).toHaveAttribute("data-default", "true");
    expect(within(modelRow("model-b")).getByText("默认")).toBeInTheDocument();
    expect(modelRow("model-a")).toHaveAttribute("data-default", "false");
  });

  it("设为默认：立即 PUT 更新 default_model", async () => {
    await renderManager([connection("conn-1", "Config A", [
      { model: "model-a" },
      { model: "model-b" },
    ], "model-a")]);

    fireEvent.click(modelOption("model-b", "设为默认"));

    await waitFor(() => expect(connectionRequest).toHaveBeenCalledWith("u1", "/conn-1", "PUT", expect.objectContaining({
      default_model: "model-b",
      models: expect.arrayContaining([expect.objectContaining({ model: "model-a" }), expect.objectContaining({ model: "model-b" })]),
    })));
    await waitFor(() => expect(modelRow("model-b")).toHaveAttribute("data-default", "true"));
    expect(within(modelRow("model-a")).queryByText("默认")).not.toBeInTheDocument();
  });

  it("删除非默认模型：确认后立即移除该模型", async () => {
    const nativeConfirm = vi.spyOn(window, "confirm");
    await renderManager([connection("conn-1", "Config A", [
      { model: "model-a" },
      { model: "model-b" },
      { model: "model-c" },
    ], "model-a")]);

    fireEvent.click(modelOption("model-c", "移除"));
    expect(await screen.findByTestId("app-dialog")).toBeInTheDocument();
    expect(screen.getByTestId("app-dialog-message")).toHaveTextContent("移除此模型");
    fireEvent.click(screen.getByTestId("app-dialog-confirm"));

    await waitFor(() => expect(connectionRequest).toHaveBeenCalledWith("u1", "/conn-1", "PUT", expect.objectContaining({
      default_model: "model-a",
      models: [expect.objectContaining({ model: "model-a" }), expect.objectContaining({ model: "model-b" })],
    })));
    await waitFor(() => expect(within(card()).queryByText("model-c")).not.toBeInTheDocument());
    expect(nativeConfirm).not.toHaveBeenCalled();
  });

  it("删除默认模型：自动从剩余模型中选一个新的默认模型", async () => {
    const nativeConfirm = vi.spyOn(window, "confirm");
    await renderManager([connection("conn-1", "Config A", [
      { model: "model-a" },
      { model: "model-b" },
      { model: "model-c" },
    ], "model-b")]);

    fireEvent.click(modelOption("model-b", "移除"));
    fireEvent.click(await screen.findByTestId("app-dialog-confirm"));

    await waitFor(() => expect(connectionRequest).toHaveBeenCalledWith("u1", "/conn-1", "PUT", expect.objectContaining({
      default_model: "model-a",
    })));
    await waitFor(() => expect(modelRow("model-a")).toHaveAttribute("data-default", "true"));
    expect(nativeConfirm).not.toHaveBeenCalled();
  });

  it("只剩最后一个模型时禁止删除", async () => {
    await renderManager([connection("conn-1", "Config A", [{ model: "only-model" }], "only-model")]);
    expect(modelOption("only-model", "移除")).toBeDisabled();
  });

  it("测试按钮使用该模型的配置并展示结果", async () => {
    connectionProbe.mockResolvedValue({ ok: true });
    await renderManager([connection("conn-1", "Config A", [
      { model: "model-a" },
      { model: "model-b", max_tokens: 1000, proxy_url: "http://127.0.0.1:7890" },
    ], "model-a")]);

    fireEvent.click(within(modelRow("model-b")).getByRole("button", { name: "测试" }));

    await waitFor(() => expect(connectionProbe).toHaveBeenCalledWith("u1", "test-llm", expect.objectContaining({
      model: "model-b",
      max_tokens: 1000,
      base_url: "https://gateway.example/v1",
      proxy_url: "http://127.0.0.1:7890",
      use_config_id: "conn-1",
    })));
    await waitFor(() => expect(within(modelRow("model-b")).getByText("测试通过")).toBeInTheDocument());
  });

  it("参数按钮打开该模型的参数弹窗", async () => {
    await renderManager([connection("conn-1", "Config A", [
      { model: "model-a" },
      { model: "model-b", context_window_tokens: 128000 },
    ], "model-a")]);

    fireEvent.click(within(modelRow("model-b")).getByRole("button", { name: "参数" }));

    expect(screen.getByLabelText("模型 ID")).toHaveValue("model-b");
    expect(screen.getByLabelText(/上下文窗口/)).toHaveValue("128K");
  });

  it("复制参数按钮打开参数面板并清空模型 ID", async () => {
    await renderManager([connection("conn-1", "Config A", [
      { model: "model-a" },
      { model: "model-b", context_window_tokens: 128000 },
    ], "model-a")]);

    fireEvent.click(modelOption("model-b", "复制参数"));

    expect(screen.getByLabelText("模型 ID")).toHaveValue("");
    expect(screen.getByLabelText(/上下文窗口/)).toHaveValue("128K");
  });
});
