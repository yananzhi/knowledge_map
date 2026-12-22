/**
 * SkillsSection.test.tsx — M10 组件测（TC-UI-M10-1/2/3/4/7/9/11/17；关键项）。
 *
 * 用假 transport 注入 api 层（`setDefaultTransport`），断言渲染与调用形状。
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import { SkillsSection } from "./SkillsSection.js";
import { setDefaultTransport } from "../../services/api/transport.js";
import type { Transport } from "../../services/transport.js";
import type { SkillListEntry } from "../../services/api/skills.js";
import i18n from "../../i18n/index.js";

const BUILTIN: SkillListEntry = {
  name: "batch", title: "批量建页", description: "一次批量生成多个页面。", version: 1,
  source: "ts-builtin", kind: "on-demand", rank: 0, effective: true, reason: null,
  effectiveSource: "ts-builtin", instructionsChars: 100, filePath: null, oversized: false,
};
const MINE: SkillListEntry = {
  name: "my-drill", title: "口算训练", description: "用户要口算训练时用。", version: 1,
  source: "user-file", kind: "on-demand", rank: 100, effective: true, reason: null,
  effectiveSource: "user-file", instructionsChars: 50, filePath: "/x/SKILL.md", oversized: false,
};
const SHADOWED: SkillListEntry = {
  name: "batch", title: "我的批量", description: "我的批量说明", version: 1,
  source: "user-file", kind: "on-demand", rank: 100, effective: false,
  reason: 'protected builtin skill "batch"', effectiveSource: "ts-builtin",
  instructionsChars: 10, filePath: "/y/SKILL.md", oversized: false,
};

interface FakeOpts {
  list?: { skills: SkillListEntry[]; superseded: unknown[]; userRootMissing: boolean };
  read?: Record<string, unknown>;
  fail?: Error;
}

function installTransport(opts: FakeOpts = {}): Array<[string, Record<string, unknown>]> {
  const calls: Array<[string, Record<string, unknown>]> = [];
  const transport = {
    request: vi.fn(async (channel: string, params: Record<string, unknown>) => {
      calls.push([channel, params]);
      if (opts.fail && channel === "skills:list") throw opts.fail;
      if (channel === "skills:list") {
        return opts.list ?? { skills: [BUILTIN, MINE], superseded: [], userRootMissing: false };
      }
      if (channel === "skills:read") {
        return opts.read ?? { ...MINE, raw: '---\nname: my-drill\ndescription: "用户要口算训练时用。"\nversion: 1\n---\n正文', instructions: "正文" };
      }
      return {};
    }),
  } as unknown as Transport;
  setDefaultTransport(transport);
  return calls;
}

describe("SkillsSection（M10 UI）", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
  });

  it("TC-UI-M10-1/17（S6 修订）：「我的」行 + 未生效行 + 内置只读区", async () => {
    installTransport({ list: { skills: [BUILTIN, SHADOWED, MINE], superseded: [], userRootMissing: false } });
    render(<SkillsSection />);
    await waitFor(() => expect(screen.getByText("my-drill")).toBeTruthy());
    // S6 反转：内置进只读区（名称可见）+「我的」里被顶掉的那一行 ⇒ batch 出现 2 次
    expect(screen.getAllByText("batch").length).toBe(2);
    expect(screen.getByText("内置 Skill")).toBeTruthy();
    expect(screen.getAllByText("我的").length).toBe(2); // SHADOWED + MINE 两行
    // 未生效行：显示 shadowed 文案 + reason（superseded 为空也必须判定为未生效）
    expect(screen.getByText(/内置 Skill 占用此名字/)).toBeTruthy();
    expect(screen.getByText(/protected builtin skill/)).toBeTruthy();
  });

  it("内置进只读区：显名称+i18n标签+查看+开关，列表不直接暴露原文案，无「复制为我的」", async () => {
    installTransport({ list: { skills: [BUILTIN], superseded: [], userRootMissing: true } });
    render(<SkillsSection />);
    // Wait for the async list to land: the empty-state can render while the
    // builtin section is still empty (loading race under smoke's parallel load).
    await waitFor(() => {
      expect(screen.getByText(/你还没有自己的 Skill/)).toBeTruthy();
      expect(screen.getByTestId("builtin-row-batch")).toBeTruthy();
    });
    // 内置区：名称可见（S6 反转），但 description 原文案不在列表直接渲染（要点"查看"才读全文）
    expect(screen.getByText("批量建页")).toBeTruthy(); // i18n 通用标签
    expect(screen.queryByText("一次批量生成多个页面。")).toBeNull();
    expect(screen.queryByLabelText("batch actions")).toBeNull(); // 内置行无 ⋯ 菜单
    expect(screen.queryByText("复制为我的")).toBeNull();
    expect(screen.getByTestId("builtin-view-batch")).toBeTruthy();
    expect(screen.getByTestId("builtin-toggle-batch")).toBeTruthy();
  });

  it("需求1：内置行点「查看」→ 调 skills:read(source=ts-builtin) → 只读框展示何时使用+正文", async () => {
    const calls = installTransport({
      list: { skills: [BUILTIN], superseded: [], userRootMissing: true },
      read: {
        ...BUILTIN,
        title: "批量建页",
        description: "一次批量生成多个页面时用。",
        instructions: "## 批量流程\n先分解再后台跑",
      },
    });
    render(<SkillsSection />);
    await waitFor(() => expect(screen.getByTestId("builtin-view-batch")).toBeTruthy());
    fireEvent.click(screen.getByTestId("builtin-view-batch"));
    // 先占位加载态（detail null），再展示全文
    await waitFor(() => expect(screen.getByTestId("builtin-view-dialog")).toBeTruthy());
    await waitFor(() => expect(screen.getByTestId("builtin-view-description")).toBeTruthy());
    const read = calls.find(([c]) => c === "skills:read")!;
    expect(read[1]._url).toBe("/api/skills/default/batch?source=ts-builtin");
    expect(screen.getByTestId("builtin-view-description").textContent).toBe("一次批量生成多个页面时用。");
    expect(screen.getByTestId("builtin-view-instructions").textContent).toContain("先分解再后台跑");
    // 只读：框里没有保存/编辑入口，关框回到列表
    expect(screen.queryByTestId("skill-editor-save")).toBeNull();
    fireEvent.click(screen.getByTestId("builtin-view-close"));
    await waitFor(() => expect(screen.queryByTestId("builtin-view-dialog")).toBeNull());
  });

  it("TC-UI-M10-4/11：我的行菜单有编辑/删除；删除二次确认后才调 DELETE", async () => {
    const calls = installTransport();
    render(<SkillsSection />);
    await waitFor(() => expect(screen.getByText("my-drill")).toBeTruthy());
    fireEvent.click(screen.getByLabelText("my-drill actions"));
    expect(screen.getByText("编辑")).toBeTruthy();
    fireEvent.click(screen.getByText("删除"));
    // 二次确认（此时还没发请求）
    expect(screen.getByText(/确定删除 Skill/)).toBeTruthy();
    expect(calls.some(([c]) => c === "skills:delete")).toBe(false);
    fireEvent.click(screen.getByText("删除", { selector: "button:last-of-type" }));
    await waitFor(() => expect(calls.some(([c]) => c === "skills:delete")).toBe(true));
    expect(calls.find(([c]) => c === "skills:delete")?.[1]._url).toBe("/api/skills/default/my-drill");
  });

  it("TC-UI-M10-2：无「我的」Skill → 空态文案 + 新建按钮可用", async () => {
    installTransport({ list: { skills: [BUILTIN], superseded: [], userRootMissing: true } });
    render(<SkillsSection />);
    await waitFor(() => expect(screen.getByText(/你还没有自己的 Skill/)).toBeTruthy());
    expect(screen.getByRole("button", { name: /新建 Skill/ })).toBeTruthy();
  });

  it("TC-UI-M10-7：编辑器三字段有任一为空 → 保存 disabled（不发请求）", async () => {
    const calls = installTransport();
    render(<SkillsSection />);
    await waitFor(() => expect(screen.getByText("口算训练")).toBeTruthy());
    fireEvent.click(screen.getByText(/新建 Skill/));
    fireEvent.click(screen.getByTestId("skill-kind-ondemand"));
    fireEvent.click(screen.getByText("下一步"));
    const saveBtn = await screen.findByTestId("skill-editor-save");
    expect((saveBtn as HTMLButtonElement).disabled).toBe(true);
    // 只填名称 → 仍 disabled
    fireEvent.change(screen.getByLabelText(/名称/), { target: { value: "abc" } });
    expect((screen.getByTestId("skill-editor-save") as HTMLButtonElement).disabled).toBe(true);
    expect(calls.some(([c]) => c === "skills:create")).toBe(false);
  });

  it("TC-UI-M10-9：编辑器填写完整 → 保存调 POST（只送 title）+ 显示「下一轮对话生效」toast", async () => {
    const calls = installTransport();
    render(<SkillsSection />);
    await waitFor(() => expect(screen.getByText("口算训练")).toBeTruthy());
    fireEvent.click(screen.getByText(/新建 Skill/));
    fireEvent.click(screen.getByTestId("skill-kind-ondemand"));
    fireEvent.click(screen.getByText("下一步"));
    fireEvent.change(screen.getByLabelText(/名称/), { target: { value: "new-skill" } });
    fireEvent.change(screen.getByLabelText(/何时使用/), { target: { value: "用户要新技能时用。" } });
    fireEvent.change(screen.getByLabelText(/指令正文/), { target: { value: "## 正文" } });
    const saveBtn = screen.getByTestId("skill-editor-save") as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(false);
    fireEvent.click(saveBtn);
    await waitFor(() => expect(calls.some(([c]) => c === "skills:create")).toBe(true));
    const create = calls.find(([c]) => c === "skills:create")!;
    expect(create[1].title).toBe("new-skill");
    // 前端**不写** name：ID 由服务端生成并盖章（写了就等于前端假装知道 ID）
    expect(create[1].name).toBeUndefined();
    expect(String(create[1].raw)).not.toContain("\nname:");
    expect(String(create[1].raw)).toContain('title: "new-skill"');
    await waitFor(() => expect(screen.getByText(/已保存，下一轮对话生效/)).toBeTruthy());
  });

  it("新建：中文展示名原样送出，不被任何 kebab 规则吞掉", async () => {
    const calls = installTransport();
    render(<SkillsSection />);
    await waitFor(() => expect(screen.getByText("口算训练")).toBeTruthy());
    fireEvent.click(screen.getByText(/新建 Skill/));
    fireEvent.click(screen.getByTestId("skill-kind-ondemand"));
    fireEvent.click(screen.getByText("下一步"));
    fireEvent.change(screen.getByLabelText(/名称/), { target: { value: "分数闯关 🎯" } });
    fireEvent.change(screen.getByLabelText(/何时使用/), { target: { value: "出分数题时用。" } });
    fireEvent.change(screen.getByLabelText(/指令正文/), { target: { value: "## 正文" } });
    fireEvent.click(screen.getByTestId("skill-editor-save"));
    await waitFor(() => expect(calls.some(([c]) => c === "skills:create")).toBe(true));
    const create = calls.find(([c]) => c === "skills:create")!;
    expect(create[1].title).toBe("分数闯关 🎯");
    expect(String(create[1].raw)).toContain('title: "分数闯关 🎯"');
    // 新建态 ID 未知 → 弹框里给的是"保存后自动生成"而不是一个假 ID
    expect(screen.queryByText(/ID：分数/)).toBeNull();
  });

  it("TC-UI-M10-4/5：「我的」行可编辑：展示名可改、ID 只读展示", async () => {
    installTransport();
    render(<SkillsSection />);
    await waitFor(() => expect(screen.getByText("口算训练")).toBeTruthy());
    fireEvent.click(screen.getByLabelText("my-drill actions"));
    fireEvent.click(screen.getByText("编辑"));
    const titleInput = (await screen.findByLabelText(/名称/)) as HTMLInputElement;
    // 老文件没有 title ⇒ 展示名回落 ID
    await waitFor(() => expect(titleInput.value).toBe("my-drill"));
    expect(titleInput.readOnly).toBe(false); // 展示名可改（旧 D5「改名=删+建」作废）
    expect(screen.getByText(/ID：my-drill/)).toBeTruthy();
    expect((screen.getByLabelText(/指令正文/) as HTMLTextAreaElement).value).toBe("正文");
  });

  /**
   * 编辑器弹框的定位前提：它不能留在**带 transform 的祖先**子树里。
   *
   * SettingsPanel 根节点有 `transform: translateX(...)`（滑入动画）。CSS 规范里
   * transform/filter/perspective 会让该元素成为后代 `position: fixed` 的**包含块**，
   * 于是弹框的 `top/left: 50%` 是相对 380px 宽的面板居中，而不是相对视口 —— 实测
   * 1440x900 下弹框 x=-62（左侧 62px 出屏）。jsdom 没有布局，量不到坐标，但
   * 「祖先链里有没有包含块」这个**结构性前提**是可断言的。
   */
  it("编辑器弹框不得留在带 transform 的设置面板子树内（否则 fixed 以面板为包含块而错位）", async () => {
    installTransport();
    const { container } = render(
      <div data-testid="transformed-panel" style={{ transform: "translateX(0)" }}>
        <SkillsSection />
      </div>,
    );
    await waitFor(() => expect(screen.getByText("my-drill")).toBeTruthy());
    fireEvent.click(screen.getByText(/新建 Skill/));
    const dialog = await screen.findByRole("dialog");

    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(container.querySelector('[role="presentation"]')).toBeNull();
    expect(document.body.contains(dialog)).toBe(true);
  });
});
