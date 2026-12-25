/**
 * SettingsPanel.visualReviewUi.test.tsx — S5.4 / S5.6：设置页视觉审核 UI。
 *
 * 上一轮此文件（另一个文件名）整片失败，三个坑已定位（写在这里避免重犯）：
 *  1. 必须 `open: true` —— SettingsPanel 只在打开时才加载配置，否则状态全停在默认值
 *  2. mock 必须提供 `apiGetBuildInfo` —— 打开时会拉构建信息（关于区）
 *  3. 等待标志要选**依赖配置**的；三态按钮在配置加载前就已渲染（默认 auto），
 *     拿它当等待标志会跑在 setLlms 之前
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import { SettingsPanel } from "./SettingsPanel.js";
import i18n from "../../i18n/index.js";

let nextConfig: Record<string, unknown> = {};
let captured: Array<{ userId: string; contentGen: Record<string, unknown> }> = [];
let capturedAutoCompactionUpdates: Array<{ userId: string; enabled: boolean }> = [];
let autoCompactionSave: () => Promise<void> = () => Promise.resolve();
let mobile = false;

vi.mock("../../services/api/index.js", () => ({
  apiGetConfig: vi.fn(() => Promise.resolve(nextConfig)),
  apiUpdateConfig: vi.fn(() => Promise.resolve({ success: true })),
  apiUpdateAutoCompaction: vi.fn((userId: string, enabled: boolean) => {
    capturedAutoCompactionUpdates.push({ userId, enabled });
    return autoCompactionSave();
  }),
  apiReseed: vi.fn(() => Promise.resolve({ reseeded: false })),
  apiAddLLMConfig: vi.fn(() => Promise.resolve({ success: true })),
  apiUpdateLLMConfig: vi.fn(() => Promise.resolve({ success: true })),
  apiDeleteLLMConfig: vi.fn(() => Promise.resolve({ success: true })),
  apiSetActiveLLM: vi.fn(() => Promise.resolve({ success: true })),
  apiTestConnectivity: vi.fn(() => Promise.resolve({ ok: true, msg: "" })),
  apiListLlmModels: vi.fn(() => Promise.resolve({ ok: true, models: [] })),
  apiGetBuildInfo: vi.fn(() => Promise.resolve(null)),
  apiGetDebugToken: vi.fn(() => ""),
  getDefaultBaseUrl: () => "http://localhost:5173",
  apiUpdateContentGen: vi.fn((userId: string, contentGen: Record<string, unknown>) => {
    captured.push({ userId, contentGen });
    return Promise.resolve({ success: true });
  }),
}));

// ⚠️ 这四个 mock 缺一不可（上一轮 13 个用例全超时的根因）：
// `useIsMobile()` 在没有 DeviceContext provider 时会抛 ⇒ 面板整个渲染不出来，
// 表现为"等不到任何 testid"而不是报错。
vi.mock("../../contexts/DeploymentModeContext.js", () => ({ useDeploymentMode: () => "server" }));
vi.mock("../../contexts/DeviceContext.js", () => ({ useIsMobile: () => mobile }));

afterEach(() => {
  mobile = false;
  autoCompactionSave = () => Promise.resolve();
  window.history.replaceState({}, "", "/");
});

function llmsWith(visionTrue: string[], others: Record<string, boolean | undefined> = {}) {
  const out: Record<string, unknown> = {};
  for (const n of visionTrue) out[n] = { protocol: "openai", provider: "p", model: n, api_key: "sk", base_url: "u", vision: true };
  for (const [n, v] of Object.entries(others)) out[n] = { protocol: "openai", provider: "p", model: n, api_key: "sk", base_url: "u", ...(v === undefined ? {} : { vision: v }) };
  return out;
}

function cfg(contentGen: Record<string, unknown> = {}, llms: Record<string, unknown> = {}) {
  return {
    llms,
    active_llm: undefined,
    content_gen: {
      intro_generation_mode: "simple",
      review_animation_mode: "auto",
      page_generation_style: "diagram",
      self_check_mode: "auto",
      visual_review_mode: "auto",
      ...contentGen,
    },
  };
}

async function renderWith(config: Record<string, unknown>) {
  nextConfig = config;
  captured = [];
  capturedAutoCompactionUpdates = [];
  render(React.createElement(SettingsPanel, { open: true, onClose: () => {} }));
  // 等**提示文案**：它的内容由 reviewMode 决定 ⇒ 它出现即说明配置已加载。
  // ⚠️ 不能等选择器——视觉审核关闭 / 动画关闭时选择器**按设计就不渲染**。
  // 也不能等三态按钮——它在配置加载前就已渲染（默认 auto）。
  await waitFor(() => expect(screen.getByTestId("visual-review-hint")).toBeInTheDocument());
}

describe("S5.4 视觉审核三态开关", () => {
  it("自动压缩开关默认关闭并持久化用户选择", async () => {
    await renderWith(cfg());
    const toggle = screen.getByTestId("auto-compaction-toggle") as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    fireEvent.click(toggle);
    await waitFor(() => expect(capturedAutoCompactionUpdates).toEqual([{ userId: "default", enabled: true }]));
  });

  it.each([false, true])("自动压缩使用当前用户并在保存期间禁用开关（mobile=%s）", async isMobile => {
    mobile = isMobile;
    window.history.replaceState({}, "", "/?user=alice");
    let finish: (() => void) | undefined;
    autoCompactionSave = () => new Promise<void>(resolve => { finish = resolve; });
    await renderWith({ ...cfg(), auto_compaction_enabled: true });
    const toggle = screen.getByTestId("auto-compaction-toggle");
    expect(toggle).toBeChecked();
    fireEvent.click(toggle);
    await waitFor(() => expect(capturedAutoCompactionUpdates).toEqual([{ userId: "alice", enabled: false }]));
    expect(toggle).toBeDisabled();
    fireEvent.click(toggle);
    expect(capturedAutoCompactionUpdates).toHaveLength(1);
    finish?.();
    await waitFor(() => expect(toggle).toBeEnabled());
    expect(toggle).not.toBeChecked();
  });

  it("保存失败回退自动压缩开关并显示错误", async () => {
    autoCompactionSave = () => Promise.reject(new Error("offline"));
    await renderWith(cfg());
    const toggle = screen.getByTestId("auto-compaction-toggle");
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).not.toBeChecked());
    expect(toggle).toBeEnabled();
    expect(screen.getByRole("alert")).toHaveTextContent(i18n.t("settings.autoCompaction.saveFailed"));
  });

  it("三个档位按钮都在", async () => {
    await renderWith(cfg());
    for (const m of ["off", "auto", "always"]) expect(screen.getByTestId(`visual-review-mode-${m}`)).toBeInTheDocument();
  });

  it("点击 always → PUT 带上 visual_review_mode='always'", async () => {
    await renderWith(cfg());
    fireEvent.click(screen.getByTestId("visual-review-mode-always"));
    await waitFor(() => expect(captured.length).toBe(1));
    expect(captured[0].contentGen.visual_review_mode).toBe("always");
    expect(captured[0].userId).toBe("default");
  });

  it("【关键】PUT 必须带全部 content_gen 字段（后端是全量替换）", async () => {
    await renderWith(
      cfg({ intro_generation_mode: "single-file", review_animation_mode: "always", page_generation_style: "animation", self_check_mode: "off" }),
    );
    fireEvent.click(screen.getByTestId("visual-review-mode-off"));
    await waitFor(() => expect(captured.length).toBe(1));
    const sent = captured[0].contentGen;
    // 少传任何一个都会把它重置成 zod 默认值——那正是 S0 审查抓到的静默重置 bug
    expect(sent.intro_generation_mode).toBe("single-file");
    expect(sent.review_animation_mode).toBe("always");
    expect(sent.page_generation_style).toBe("animation");
    expect(sent.self_check_mode).toBe("off");
    expect(sent.visual_review_mode).toBe("off");
  });
});

describe("S5.4 模型选择器（决策 D-5）", () => {
  it("候选只含 vision===true 的配置（与后端能力门同口径）", async () => {
    await renderWith(cfg({}, llmsWith(["good-b", "good-a"], { noflag: undefined, novision: false })));
    const sel = screen.getByTestId("visual-review-llm-select") as HTMLSelectElement;
    const values = Array.from(sel.options).map((o) => o.value).filter((v) => v.length > 0);
    expect(values).toEqual(["good-a", "good-b"]);
    expect(values).not.toContain("noflag");
    expect(values).not.toContain("novision");
  });

  it("默认选中「自动挑选」（空值）", async () => {
    await renderWith(cfg({}, llmsWith(["a"])));
    expect((screen.getByTestId("visual-review-llm-select") as HTMLSelectElement).value).toBe("");
  });

  it("选择某个模型 → PUT 带上 visual_review_llm", async () => {
    await renderWith(cfg({}, llmsWith(["muse"])));
    fireEvent.change(screen.getByTestId("visual-review-llm-select"), { target: { value: "muse" } });
    await waitFor(() => expect(captured.length).toBe(1));
    expect(captured[0].contentGen.visual_review_llm).toBe("muse");
  });

  it("【关键】没有可用候选时明示，不给空下拉框", async () => {
    await renderWith(cfg({}, llmsWith([], { onlytext: false })));
    expect(screen.getByTestId("visual-review-no-model")).toBeInTheDocument();
    expect(screen.queryByTestId("visual-review-llm-select")).not.toBeInTheDocument();
  });

  it("盘上已指定模型 → 回显选中", async () => {
    await renderWith(cfg({ visual_review_llm: "b" }, llmsWith(["a", "b"])));
    expect((screen.getByTestId("visual-review-llm-select") as HTMLSelectElement).value).toBe("b");
  });

  it("视觉审核关闭时不显示选择器", async () => {
    await renderWith(cfg({ visual_review_mode: "off" }, llmsWith(["a"])));
    expect(screen.queryByTestId("visual-review-llm-picker")).not.toBeInTheDocument();
  });
});

describe("S5.6 动画关闭时置灰 + 解释（决策 D-3）", () => {
  it("review_animation_mode='off' → 三个档位都 disabled", async () => {
    await renderWith(cfg({ review_animation_mode: "off" }));
    for (const m of ["off", "auto", "always"]) expect(screen.getByTestId(`visual-review-mode-${m}`)).toBeDisabled();
  });

  it("置灰时给出解释文案（不是静默变灰）", async () => {
    await renderWith(cfg({ review_animation_mode: "off" }));
    expect(screen.getByText(/动画审核已关闭/)).toBeInTheDocument();
  });

  it("动画开启时档位可用", async () => {
    await renderWith(cfg({ review_animation_mode: "auto" }));
    expect(screen.getByTestId("visual-review-mode-auto")).not.toBeDisabled();
  });
});

describe("S5.4 文案不与动画审核三态冲突（回归锁）", () => {
  it("【关键】视觉审核三档文案与动画审核三档不重复", async () => {
    await renderWith(cfg());
    // 若复用 settings.off/auto/always，getByText 会命中多个元素（上一轮就是这么红的）
    expect(screen.getByText("不检查")).toBeInTheDocument();
    expect(screen.getByText("按需检查")).toBeInTheDocument();
    expect(screen.getByText("每次检查")).toBeInTheDocument();
  });
});
