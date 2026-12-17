/**
 * SkillReview.test.tsx — 显式审核三键（取消/审核/保存）+ 行内"检查"。
 *
 * 覆盖（mock transport，不碰后端）：
 *   Modal：保存键直存不调审核；审核键有冲突→弹框（双方名字+冲突节）且未保存，
 *   保存键变"直接保存"；返回修改→框消失但仍是直接保存，点保存落盘不再审核；
 *   坚持保存→落盘；审核干净→无问题框+保存键变"保存"；审核接口挂→失败框且不存；
 *   改稿后保存键回到跳过文案。
 *   Section：行菜单检查→内联面板渲染结论；干净显示无问题；接口挂→toast 且无面板。
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen, waitFor, fireEvent, within } from "@testing-library/react";
import { SkillsSection } from "./SkillsSection.js";
import { SkillReviewBox } from "./SkillReviewBox.js";
import { DeviceContext } from "../../contexts/DeviceContext.js";
import { setDefaultTransport } from "../../services/api/transport.js";
import type { Transport } from "../../services/transport.js";
import type { SkillListEntry, SkillReviewResult } from "../../services/api/skills.js";
import i18n from "../../i18n/index.js";

const MINE: SkillListEntry = {
  name: "my-drill", title: "口算训练", description: "用户要口算训练时用。", version: 1,
  source: "user-file", kind: "on-demand", rank: 100, effective: true, reason: null,
  effectiveSource: "user-file", instructionsChars: 50, filePath: "/x/SKILL.md", oversized: false,
};

const DIRTY: SkillReviewResult = {
  conflicts: [{ a: "新草稿", b: "my-drill", topic: "口算", why: "触发撞车", suggestion: "合并" }],
  ambiguities: [],
  unexecutable: [],
  surfaces: ["chat"],
  conceptsVersion: 1,
};

const CLEAN: SkillReviewResult = {
  conflicts: [],
  ambiguities: [],
  unexecutable: [],
  surfaces: ["chat"],
  conceptsVersion: 1,
};

interface FakeOpts {
  review?: SkillReviewResult;
  reviewFail?: Error;
}

function installTransport(opts: FakeOpts = {}): Array<[string, Record<string, unknown>]> {
  const calls: Array<[string, Record<string, unknown>]> = [];
  const transport = {
    request: vi.fn(async (channel: string, params: Record<string, unknown>) => {
      calls.push([channel, params]);
      if (channel === "skills:list") {
        return { skills: [MINE], superseded: [], userRootMissing: false };
      }
      if (channel === "skills:read") {
        return { ...MINE, raw: "raw", instructions: "口算正文" };
      }
      if (channel === "skills:review") {
        if (opts.reviewFail) throw opts.reviewFail;
        return opts.review ?? CLEAN;
      }
      return {};
    }),
  } as unknown as Transport;
  setDefaultTransport(transport);
  return calls;
}

async function openCreateDialog(): Promise<void> {
  render(<SkillsSection />);
  await waitFor(() => expect(screen.getByText("口算训练")).toBeTruthy());
  fireEvent.click(screen.getByText(/新建 Skill/));
  await screen.findByRole("dialog");
  fireEvent.click(screen.getByTestId("skill-kind-ondemand"));
  fireEvent.click(screen.getByText("下一步"));
}

function fillFullDraft(title: string): void {
  fireEvent.change(screen.getByLabelText(/名称/), { target: { value: title } });
  fireEvent.change(screen.getByLabelText(/何时使用/), { target: { value: "用户要新技能时用。" } });
  fireEvent.change(screen.getByLabelText(/指令正文/), { target: { value: "## 正文" } });
}

function clickSave(): void {
  fireEvent.click(screen.getByTestId("skill-editor-save"));
}

function clickReview(): void {
  fireEvent.click(screen.getByTestId("skill-editor-review"));
}

function saveLabel(): string {
  return (screen.getByTestId("skill-editor-save") as HTMLButtonElement).textContent ?? "";
}

describe("显式审核三键", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
  });

  it("保存键直存：不调审核直接落盘", async () => {
    const calls = installTransport({ review: DIRTY });
    await openCreateDialog();
    fillFullDraft("直存草稿");
    // 未审时保存键是跳过文案
    expect(saveLabel()).toContain("跳过审核直接保存");
    clickSave();
    await waitFor(() => expect(calls.some(([c]) => c === "skills:create")).toBe(true));
    expect(calls.some(([c]) => c === "skills:review")).toBe(false);
    expect(screen.queryByTestId("skill-review-box")).toBeNull();
  });

  it("审核有冲突 → 弹框（含冲突节+双方名字），且未调用保存；保存键变直接保存", async () => {
    const calls = installTransport({ review: DIRTY });
    await openCreateDialog();
    fillFullDraft("新草稿");
    clickReview();
    const box = await screen.findByTestId("skill-review-box");
    expect(within(box as HTMLElement).getByText("冲突")).toBeTruthy();
    expect(within(box as HTMLElement).getByText(/新草稿.*my-drill/)).toBeTruthy();
    expect(calls.some(([c]) => c === "skills:create")).toBe(false);
    expect(saveLabel()).toContain("直接保存");
  });

  it("返回修改 → 框消失但仍是直接保存；点保存落盘不再审核", async () => {
    const calls = installTransport({ review: DIRTY });
    await openCreateDialog();
    fillFullDraft("新草稿");
    clickReview();
    await screen.findByTestId("skill-review-box");
    fireEvent.click(screen.getByTestId("skill-review-back"));
    await waitFor(() => expect(screen.queryByTestId("skill-review-box")).toBeNull());
    expect(calls.some(([c]) => c === "skills:create")).toBe(false);
    // 已审过（未通过）→ 底部保存键仍是直接保存
    expect(saveLabel()).toContain("直接保存");
    clickSave();
    await waitFor(() => expect(calls.some(([c]) => c === "skills:create")).toBe(true));
    expect(calls.filter(([c]) => c === "skills:review").length).toBe(1);
  });

  it("坚持保存 → 落盘", async () => {
    const calls = installTransport({ review: DIRTY });
    await openCreateDialog();
    fillFullDraft("新草稿");
    clickReview();
    await screen.findByTestId("skill-review-box");
    fireEvent.click(screen.getByTestId("skill-review-force-save"));
    await waitFor(() => expect(calls.some(([c]) => c === "skills:create")).toBe(true));
  });

  it("审核干净 → 无问题框，保存键变保存；点保存落盘不再审核", async () => {
    const calls = installTransport({ review: CLEAN });
    await openCreateDialog();
    fillFullDraft("干净草稿");
    clickReview();
    const box = await screen.findByTestId("skill-review-box");
    expect(within(box as HTMLElement).getByText("无问题")).toBeTruthy();
    expect(saveLabel()).toBe("保存");
    clickSave();
    await waitFor(() => expect(calls.some(([c]) => c === "skills:create")).toBe(true));
    expect(calls.filter(([c]) => c === "skills:review").length).toBe(1);
  });

  it("审核接口挂了 → 失败框且不存，保存键仍是跳过", async () => {
    const calls = installTransport({ reviewFail: new Error("no llm") });
    await openCreateDialog();
    fillFullDraft("无模型草稿");
    clickReview();
    const box = await screen.findByTestId("skill-review-box");
    expect(within(box as HTMLElement).getByText("审核失败")).toBeTruthy();
    expect(calls.some(([c]) => c === "skills:create")).toBe(false);
    expect(saveLabel()).toContain("跳过审核直接保存");
  });

  it("改稿后保存键回到跳过：审核→改稿→框消失、键回跳过", async () => {
    const calls = installTransport({ review: DIRTY });
    await openCreateDialog();
    fillFullDraft("放行草稿");
    clickReview();
    await screen.findByTestId("skill-review-box");
    expect(saveLabel()).toContain("直接保存");
    // 改稿（标题+1字）→ 框消失、保存键回到跳过
    fireEvent.change(screen.getByLabelText(/名称/), { target: { value: "放行草稿2" } });
    await waitFor(() => expect(screen.queryByTestId("skill-review-box")).toBeNull());
    expect(saveLabel()).toContain("跳过审核直接保存");
    // 直接保存不再审核（review 通道仍只调过 1 次）
    clickSave();
    await waitFor(() => expect(calls.some(([c]) => c === "skills:create")).toBe(true));
    expect(calls.filter(([c]) => c === "skills:review").length).toBe(1);
  });
});

describe("S16 行内检查", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
  });

  async function openRowMenu(): Promise<void> {
    render(
      <DeviceContext.Provider value={{ isMobile: false } as never}>
        <SkillsSection />
      </DeviceContext.Provider>,
    );
    await waitFor(() => expect(screen.getByText("口算训练")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "my-drill actions" }));
  }

  it("检查 → 内联面板渲染结论（含双方名字）", async () => {
    installTransport({ review: DIRTY });
    await openRowMenu();
    fireEvent.click(screen.getByTestId("skill-check-my-drill"));
    const panel = await screen.findByTestId("skill-review-panel");
    expect(within(panel as HTMLElement).getByText("冲突")).toBeTruthy();
    expect(within(panel as HTMLElement).getByText(/my-drill/)).toBeTruthy();
    fireEvent.click(within(panel as HTMLElement).getByText("关闭"));
    await waitFor(() => expect(screen.queryByTestId("skill-review-panel")).toBeNull());
  });

  it("检查干净 → 面板显示无问题", async () => {
    installTransport({ review: CLEAN });
    await openRowMenu();
    fireEvent.click(screen.getByTestId("skill-check-my-drill"));
    const panel = await screen.findByTestId("skill-review-panel");
    expect(within(panel as HTMLElement).getByText("无问题")).toBeTruthy();
  });

  it("检查接口挂了 → toast 且无面板", async () => {
    installTransport({ reviewFail: new Error("boom") });
    await openRowMenu();
    fireEvent.click(screen.getByTestId("skill-check-my-drill"));
    await waitFor(() => expect(screen.getByRole("status")).toBeTruthy());
    expect(screen.queryByTestId("skill-review-panel")).toBeNull();
  });
});

describe("S16 SkillReviewBox 渲染", () => {
  const t = (key: string): string => key;

  it("三节渲染 + 空态", () => {
    const { container, rerender } = render(<SkillReviewBox result={DIRTY} t={t} />);
    expect(container.textContent).toContain("新草稿");
    expect(container.textContent).toContain("my-drill");
    rerender(<SkillReviewBox result={CLEAN} t={t} />);
    expect(container.textContent).toContain("settings.skills.reviewNone");
  });
});
