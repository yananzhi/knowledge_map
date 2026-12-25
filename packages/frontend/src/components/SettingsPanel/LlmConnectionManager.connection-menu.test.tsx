/**
 * LlmConnectionManager.connection-menu.test.tsx — 卡片「更多」菜单关闭行为回归测试。
 *
 * BUG：每张 LLM 配置卡片的「⋯」菜单是独立原生 <details>，没有互斥/点击外部/Esc/操作后关闭。
 * 打开 A 的菜单后再打开 B 的菜单，A 的菜单不会消失且无法通过点击外部等方式关闭。
 */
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

function connection(id: string, name: string): PublicLlmConnection {
  return {
    id,
    name,
    base_url: `https://${id}.example/v1`,
    provider: "custom",
    protocol: "openai",
    default_model: `${id}-model`,
    models: [{ model: `${id}-model` }],
    has_api_key: true,
  };
}

function cardOf(name: string): HTMLElement {
  const card = screen.getByText(name).closest("article");
  if (!card) throw new Error(`card not found: ${name}`);
  return card;
}

async function renderManager() {
  const connections = [connection("a", "Config A"), connection("b", "Config B")];
  let activeId: string | null = "b";
  connectionRequest.mockImplementation(async (_userId: string, suffix = "", method = "GET", body: Record<string, unknown> = {}) => {
    if (suffix === "/active" && method === "PUT") {
      activeId = (body.id as string | null) ?? null;
    }
    if (suffix.endsWith("/export")) {
      return { _format: "kw-llm-config", _version: 1, name: "Config A", config: {} };
    }
    return { active_llm: activeId, connections };
  });
  render(<LlmConnectionManager userId="u1" onChanged={vi.fn()} />);
  await screen.findByText("Config A");
}

beforeEach(() => {
  connectionRequest.mockReset();
  connectionProbe.mockReset();
});

describe("LlmConnectionManager 卡片更多菜单", () => {
  it("打开 B 的菜单时自动关闭 A 的菜单，同一时间只保留一个菜单", async () => {
    await renderManager();
    const cardA = cardOf("Config A");
    const cardB = cardOf("Config B");
    const triggerA = within(cardA).getByLabelText("更多");
    const triggerB = within(cardB).getByLabelText("更多");

    expect(triggerA).toHaveAttribute("aria-expanded", "false");
    expect(within(cardA).queryByRole("menu")).not.toBeInTheDocument();

    fireEvent.click(triggerA);
    expect(triggerA).toHaveAttribute("aria-expanded", "true");
    expect(within(cardA).getByRole("menu")).toBeInTheDocument();

    fireEvent.click(triggerB);
    expect(triggerB).toHaveAttribute("aria-expanded", "true");
    expect(within(cardB).getByRole("menu")).toBeInTheDocument();
    expect(triggerA).toHaveAttribute("aria-expanded", "false");
    expect(within(cardA).queryByRole("menu")).not.toBeInTheDocument();
  });

  it("点击菜单外部区域时关闭菜单", async () => {
    await renderManager();
    const cardA = cardOf("Config A");
    const triggerA = within(cardA).getByLabelText("更多");

    fireEvent.click(triggerA);
    expect(within(cardA).getByRole("menu")).toBeInTheDocument();

    fireEvent.pointerDown(document.body);
    expect(triggerA).toHaveAttribute("aria-expanded", "false");
    expect(within(cardA).queryByRole("menu")).not.toBeInTheDocument();
  });

  it("按 Esc 关闭菜单并把焦点还给触发按钮", async () => {
    await renderManager();
    const cardA = cardOf("Config A");
    const triggerA = within(cardA).getByLabelText("更多");

    fireEvent.click(triggerA);
    expect(within(cardA).getByRole("menu")).toBeInTheDocument();
    triggerA.focus();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(triggerA).toHaveAttribute("aria-expanded", "false");
    expect(within(cardA).queryByRole("menu")).not.toBeInTheDocument();
    expect(triggerA).toHaveFocus();
  });

  it("点击菜单内操作项后关闭菜单", async () => {
    await renderManager();
    const cardA = cardOf("Config A");
    const triggerA = within(cardA).getByLabelText("更多");

    fireEvent.click(triggerA);
    fireEvent.click(within(cardA).getByText("设为全局默认"));

    await waitFor(() => expect(connectionRequest).toHaveBeenCalledWith("u1", "/active", "PUT", { id: "a" }));
    expect(triggerA).toHaveAttribute("aria-expanded", "false");
    expect(within(cardA).queryByRole("menu")).not.toBeInTheDocument();
  });

  it("再次点击同一触发按钮可关闭菜单", async () => {
    await renderManager();
    const cardA = cardOf("Config A");
    const triggerA = within(cardA).getByLabelText("更多");

    fireEvent.click(triggerA);
    expect(within(cardA).getByRole("menu")).toBeInTheDocument();

    fireEvent.click(triggerA);
    expect(triggerA).toHaveAttribute("aria-expanded", "false");
    expect(within(cardA).queryByRole("menu")).not.toBeInTheDocument();
  });
});
