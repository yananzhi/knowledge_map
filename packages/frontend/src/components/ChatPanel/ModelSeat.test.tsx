/**
 * ModelSeat.test.tsx — 聊天框模型座位测试（P0-4）。
 *
 *  M1 trigger 显示 `配置名 · 档位`；无档位模型只显示配置名
 *  M2 菜单：模型区 + 档位区（按当前模型 levels 过滤）；无 levels 则无档位区
 *  M3 选模型 → POST {llm_name, thinking_effort:null} + onChanged
 *  M4 选档位 → POST {thinking_effort}；默认行 → null
 *  M5 跟随全局行 → POST {llm_name:null, thinking_effort:null}
 *  E4 流式中行禁用
 *  M6 stale/vision 横幅；错误码映射
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import { ModelSeat } from "./ModelSeat.js";
import type { EffectiveModel, LlmCatalogEntry } from "../../services/api/index.js";

let setModelImpl: (u: string, s: string, p: Record<string, unknown>) => Promise<unknown> =
  async () => ({ success: true, session: {}, effective_model: EFF_GPT });
let capturedPatch: Record<string, unknown> | null = null;

const EFF_DS: EffectiveModel = {
  llm_name: "ds", model: "deepseek-v4.1-flash", protocol: "openai",
  thinking_effort: "high", vision: true, from_session: true, stale_override: null,
};
const EFF_GPT: EffectiveModel = {
  llm_name: "gpt", model: "gpt-6-luna", protocol: "openai",
  thinking_effort: null, vision: null, from_session: true, stale_override: null,
};

const CATALOG: LlmCatalogEntry[] = [
  {
    name: "ds", provider: "opengo", model: "deepseek-v4.1-flash", protocol: "openai",
    levels: ["off", "minimal", "low", "medium", "high", "xhigh"], responses_levels: [],
    default_level: "low",
    requires_responses: false, vision: true, thinking_effort: null, is_active: true,
  },
  {
    name: "gpt", provider: "opengo", model: "gpt-6-luna", protocol: "openai",
    levels: ["off", "minimal", "low", "medium", "high", "xhigh"], responses_levels: [],
    default_level: "omit",
    requires_responses: false, vision: null, thinking_effort: null, is_active: false,
  },
  {
    name: "old", provider: "d", model: "deepseek-chat", protocol: "openai",
    levels: [], responses_levels: [], default_level: "omit",
    requires_responses: false, vision: null, thinking_effort: null, is_active: false,
  },
  {
    name: "gpt-resp", provider: "huanvel", model: "gpt-6.2-sol", protocol: "openai-responses",
    levels: ["off", "minimal", "low", "medium", "high", "xhigh"],
    responses_levels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
    default_level: "omit",
    requires_responses: false, vision: true, thinking_effort: null, is_active: false,
  },
];

vi.mock("../../services/api/index.js", () => ({
  apiSetSessionModel: vi.fn((u: string, s: string, p: Record<string, unknown>) => {
    capturedPatch = p;
    return setModelImpl(u, s, p);
  }),
  apiCreateSession: vi.fn(async () => ({
    session: { id: "s_new", messages: [], created_at: "2026-01-03T00:00:00Z" },
  })),
}));

vi.mock("../../services/config.js", () => ({
  getUserId: () => "user1",
}));

beforeEach(() => {
  capturedPatch = null;
  setModelImpl = async () => ({ success: true, session: {}, effective_model: EFF_GPT });
  vi.clearAllMocks();
});

function renderSeat(overrides: Partial<React.ComponentProps<typeof ModelSeat>> = {}) {
  const onChanged = vi.fn();
  const props: React.ComponentProps<typeof ModelSeat> = {
    catalog: CATALOG,
    activeLlmName: "ds",
    effective: EFF_DS,
    sessionId: "s_1",
    streaming: false,
    sessionHasImages: false,
    onChanged,
    ...overrides,
  };
  render(React.createElement(ModelSeat, props));
  return { onChanged };
}

describe("ModelSeat", () => {
  it("returns keyboard focus to the effort control when Escape closes its list", () => {
    renderSeat({ catalog: [{ ...CATALOG[0], config_id: "primary" }], effective: null });
    const trigger = screen.getByTestId("model-seat-effort-trigger");
    fireEvent.click(trigger);
    const option = screen.getByTestId("model-seat-effort-default");
    option.focus();
    fireEvent.keyDown(option, { key: "Escape" });
    expect(screen.queryByTestId("model-seat-menu")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it("M1: 合并胶囊分模型区/档位区，两区各自带 aria-expanded 箭头状态", () => {
    renderSeat();
    const modelTrigger = screen.getByTestId("model-seat-trigger");
    const effortTrigger = screen.getByTestId("model-seat-effort-trigger");
    expect(modelTrigger).toHaveTextContent("ds");
    expect(effortTrigger).toHaveTextContent("high");
    expect(modelTrigger).toHaveAttribute("aria-expanded", "false");
    expect(effortTrigger).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(modelTrigger);
    expect(modelTrigger).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(effortTrigger);
    expect(modelTrigger).toHaveAttribute("aria-expanded", "false");
    expect(effortTrigger).toHaveAttribute("aria-expanded", "true");
  });

  it("M1b: 无档位模型只显示模型区，不显示档位区", () => {
    renderSeat({
      effective: { ...EFF_DS, llm_name: "old", model: "deepseek-chat", thinking_effort: null },
    });
    expect(screen.getByTestId("model-seat-trigger")).toHaveTextContent("old");
    expect(screen.queryByTestId("model-seat-effort-trigger")).not.toBeInTheDocument();
  });

  it("M1c: 现代目录（带 config_id）在桌面宽度显示模型名 + 配置标签 + 默认状态", () => {
    const modern = { ...CATALOG[0], config_id: "cfg-1" };
    renderSeat({
      catalog: [modern, { ...CATALOG[1], config_id: "cfg-2" }],
      effective: {
        llm_name: "ds", config_id: "cfg-1", model: "deepseek-v4.1-flash", protocol: "openai",
        thinking_effort: "high", vision: true, from_session: true, stale_override: null,
      },
    });
    const trigger = screen.getByTestId("model-seat-trigger");
    expect(trigger).toHaveTextContent("deepseek-v4.1-flash");
    expect(trigger).toHaveTextContent("ds");
    expect(trigger).toHaveTextContent("跟随默认");
    expect(screen.getByTestId("model-seat-effort-trigger")).toHaveTextContent("high");
  });

  it("M2: 菜单含模型区 + 档位区（按 levels 过滤）", () => {
    renderSeat();
    fireEvent.click(screen.getByTestId("model-seat-trigger"));
    expect(screen.getByTestId("model-seat-menu")).toBeInTheDocument();
    expect(screen.getByTestId("model-seat-model-ds")).toBeInTheDocument();
    expect(screen.getByTestId("model-seat-model-gpt")).toBeInTheDocument();
    expect(screen.getByTestId("model-seat-effort-xhigh")).toBeInTheDocument();
    expect(screen.queryByTestId("model-seat-effort-max")).not.toBeInTheDocument();
  });

  it("M2b: 无 levels 模型 → 无档位区", () => {
    renderSeat({
      effective: { ...EFF_DS, llm_name: "old", model: "deepseek-chat", thinking_effort: null },
    });
    fireEvent.click(screen.getByTestId("model-seat-trigger"));
    expect(screen.queryByTestId("model-seat-effort-default")).not.toBeInTheDocument();
  });

  it("M3: 选模型 → 清档位 + onChanged", async () => {
    const { onChanged } = renderSeat();
    fireEvent.click(screen.getByTestId("model-seat-trigger"));
    fireEvent.click(screen.getByTestId("model-seat-model-gpt"));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(capturedPatch).toEqual({ llm_name: "gpt", thinking_effort: null });
    expect(onChanged).toHaveBeenCalledWith(EFF_GPT);
  });

  it("M4: 选档位 → 只带 thinking_effort", async () => {
    const { onChanged } = renderSeat();
    fireEvent.click(screen.getByTestId("model-seat-trigger"));
    fireEvent.click(screen.getByTestId("model-seat-effort-low"));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(capturedPatch).toEqual({ thinking_effort: "low" });
  });

  it("M5: 跟随全局行 → 双 null", async () => {
    renderSeat();
    fireEvent.click(screen.getByTestId("model-seat-trigger"));
    fireEvent.click(screen.getByTestId("model-seat-follow-global"));
    await waitFor(() => expect(capturedPatch).toEqual({ llm_name: null, thinking_effort: null }));
  });

  it("E4: 流式中行禁用", () => {
    renderSeat({ streaming: true });
    fireEvent.click(screen.getByTestId("model-seat-trigger"));
    expect((screen.getByTestId("model-seat-model-gpt") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId("model-seat-effort-low") as HTMLButtonElement).disabled).toBe(true);
  });

  it("M6: stale/vision 横幅", () => {
    renderSeat({
      effective: { ...EFF_DS, stale_override: "gone", vision: false },
      sessionHasImages: true,
    });
    expect(screen.getByTestId("model-seat-stale-banner")).toHaveTextContent("gone");
    expect(screen.getByTestId("model-seat-vision-banner")).toBeInTheDocument();
  });

  it("M6b: 后端错误码映射为本地文案", async () => {
    setModelImpl = async () => {
      throw new Error('Request failed: 400 {"error":"unsupported-effort"}');
    };
    renderSeat();
    fireEvent.click(screen.getByTestId("model-seat-trigger"));
    fireEvent.click(screen.getByTestId("model-seat-effort-low"));
    await screen.findByText(/不支持所选档位|does not support the selected effort/);
  });

  it("M7: 无会话时展示全局且可点开；首次切换自动建会话", async () => {
    const onSessionCreated = vi.fn();
    const { onChanged } = renderSeat({ effective: null, sessionId: null, onSessionCreated });
    // 全局 ds（catalog thinking_effort 缺席 → catalog 默认 low）
    expect(screen.getByTestId("model-seat-trigger")).toHaveTextContent("ds");
    expect(screen.getByTestId("model-seat-effort-trigger")).toHaveTextContent("low");
    expect((screen.getByTestId("model-seat-trigger") as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByTestId("model-seat-trigger"));
    fireEvent.click(screen.getByTestId("model-seat-model-gpt"));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(onSessionCreated).toHaveBeenCalledWith("s_new");
    expect(capturedPatch).toEqual({ llm_name: "gpt", thinking_effort: null });
  });

  it("M7b: 无可用模型时 trigger 禁用", () => {
    renderSeat({ catalog: [], effective: null, sessionId: null, activeLlmName: null });
    expect((screen.getByTestId("model-seat-trigger") as HTMLButtonElement).disabled).toBe(true);
  });

  it("M7c: responses 条目 → 档位区含 max", () => {
    renderSeat({
      effective: {
        llm_name: "gpt-resp", model: "gpt-6.2-sol", protocol: "openai-responses",
        thinking_effort: null, vision: true, from_session: true, stale_override: null,
      },
    });
    fireEvent.click(screen.getByTestId("model-seat-trigger"));
    expect(screen.getByTestId("model-seat-effort-max")).toBeInTheDocument();
  });

  it("M8: 409 只重试一次，重试成功则生效", async () => {
    let calls = 0;
    setModelImpl = async () => {
      calls++;
      if (calls === 1) throw new Error('Request failed: 409 {"error":"streaming-locked"}');
      return { success: true, session: {}, effective_model: EFF_GPT };
    };
    const { onChanged } = renderSeat();
    fireEvent.click(screen.getByTestId("model-seat-trigger"));
    fireEvent.click(screen.getByTestId("model-seat-model-gpt"));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1), { timeout: 5000 });
    expect(calls).toBe(2);
  });
});
