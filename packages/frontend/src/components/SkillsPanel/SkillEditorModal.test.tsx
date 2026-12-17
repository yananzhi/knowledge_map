/**
 * SkillEditorModal.test.tsx — S8（Phase1 批次0）：SkillEditorModal 测试缺口回补。
 *
 * 5 个用例（均通过"打开新建弹框"操作；installTransport 复用 SkillsSection.test.tsx 写法）：
 *   ① 409 同名新建的错误呈现（SkillEditorModal.tsx:83 把 409 映射到 conflictBuiltin；
 *      断言 409 时弹框内出现错误文案且草稿不丢）；
 *   ② 未保存离开确认（confirmDiscard，Modal.tsx:265，已有 requestClose 逻辑；
 *      改标题后点取消 → 确认框 → 点"取消"留在弹框 → 再点确认才关闭）；
 *   ③ Tab 插空格（Modal.tsx:221-231；在 instructions 里按 Tab → 插入两空格且焦点不跳）；
 *   ④ 焦点归还（Modal.tsx:58-61 打开聚焦名称；断言打开后 title input 获得焦点）；
 *   ⑤ 移动端全屏（isMobile 时 width 100%/height 100%；用 DeviceContext.Provider 注入 mobile）。
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import { SkillsSection } from "./SkillsSection.js";
import { DeviceContext } from "../../contexts/DeviceContext.js";
import { setDefaultTransport } from "../../services/api/transport.js";
import type { Transport } from "../../services/transport.js";
import type { SkillListEntry } from "../../services/api/skills.js";
import i18n from "../../i18n/index.js";

const MINE: SkillListEntry = {
  name: "my-drill", title: "口算训练", description: "用户要口算训练时用。", version: 1,
  source: "user-file", kind: "on-demand", rank: 100, effective: true, reason: null,
  effectiveSource: "user-file", instructionsChars: 50, filePath: "/x/SKILL.md", oversized: false,
};

interface FakeOpts {
  list?: { skills: SkillListEntry[]; superseded: unknown[]; userRootMissing: boolean };
  read?: Record<string, unknown>;
  fail?: Error;
  createFail?: Error;
}

function installTransport(opts: FakeOpts = {}): Array<[string, Record<string, unknown>]> {
  const calls: Array<[string, Record<string, unknown>]> = [];
  const transport = {
    request: vi.fn(async (channel: string, params: Record<string, unknown>) => {
      calls.push([channel, params]);
      if (opts.fail && channel === "skills:list") throw opts.fail;
      if (channel === "skills:list") {
        return opts.list ?? { skills: [MINE], superseded: [], userRootMissing: false };
      }
      if (channel === "skills:read") {
        return opts.read ?? { ...MINE, raw: '---\nname: my-drill\ndescription: "用户要口算训练时用。"\nversion: 1\n---\n正文', instructions: "正文" };
      }
      if (channel === "skills:create") {
        if (opts.createFail) throw opts.createFail;
        return {};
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
  // S7：新建先过类型步（本文件用按需形态覆盖既有行为）
  fireEvent.click(screen.getByTestId("skill-kind-ondemand"));
  fireEvent.click(screen.getByText("下一步"));
}

function fillFullDraft(title: string): void {
  fireEvent.change(screen.getByLabelText(/名称/), { target: { value: title } });
  fireEvent.change(screen.getByLabelText(/何时使用/), { target: { value: "用户要新技能时用。" } });
  fireEvent.change(screen.getByLabelText(/指令正文/), { target: { value: "## 正文" } });
}

describe("SkillEditorModal（S8 缺口回补）", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
  });

  it("① 409 同名新建 → 弹框内出现错误文案且草稿不丢", async () => {
    installTransport({
      createFail: new Error('Request failed: 409 {"error":"已存在","code":"ALREADY_EXISTS"}'),
    });
    await openCreateDialog();
    fillFullDraft("new-skill");
    fireEvent.click(screen.getByTestId("skill-editor-save"));
    // 409 映射到 conflictBuiltin（SkillEditorModal.tsx:83）
    await waitFor(() => expect(screen.getByText(/无法占用/)).toBeTruthy());
    // 草稿不丢：弹框还在，标题输入值还在
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect((screen.getByLabelText(/名称/) as HTMLInputElement).value).toBe("new-skill");
  });

  it("② 改标题后点取消 → 确认框；点取消留在弹框，再点确认才关闭", async () => {
    installTransport();
    await openCreateDialog();
    fireEvent.change(screen.getByLabelText(/名称/), { target: { value: "改过的标题" } });
    fireEvent.click(screen.getByText("取消"));
    // 确认框出现（Modal.tsx:265 confirmDiscard）
    await waitFor(() => expect(screen.getByText(/放弃未保存的修改/)).toBeTruthy());
    // 点确认框里的"取消"（第二个"取消"）→ 留在弹框
    const cancels = screen.getAllByText("取消");
    expect(cancels.length).toBe(2);
    fireEvent.click(cancels[1]);
    await waitFor(() => expect(screen.queryByText(/放弃未保存的修改/)).toBeNull());
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect((screen.getByLabelText(/名称/) as HTMLInputElement).value).toBe("改过的标题");
    // 再点取消 → 确认框再出现 → 点"确认"才关闭
    fireEvent.click(screen.getByText("取消"));
    await waitFor(() => expect(screen.getByText(/放弃未保存的修改/)).toBeTruthy());
    fireEvent.click(screen.getByText("确认"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("③ instructions 里按 Tab → 插入两空格且焦点不跳", async () => {
    installTransport();
    await openCreateDialog();
    const ta = screen.getByLabelText(/指令正文/) as HTMLTextAreaElement;
    fireEvent.change(ta, { target: { value: "ab" } });
    ta.selectionStart = ta.selectionEnd = 2;
    ta.focus();
    fireEvent.keyDown(ta, { key: "Tab" });
    // Modal.tsx:228 在光标处插入两空格
    expect(ta.value).toBe("ab  ");
    // preventDefault 阻止焦点跳走
    expect(document.activeElement).toBe(ta);
  });

  it("④ 打开新建弹框后 title input 获得焦点", async () => {
    installTransport();
    await openCreateDialog();
    const titleInput = screen.getByLabelText(/名称/);
    // Modal.tsx:59 setTimeout(...,0) 聚焦，需 waitFor
    await waitFor(() => expect(document.activeElement).toBe(titleInput));
  });

  it("⑤ 移动端 isMobile → 弹框 width/height 100% 全屏", async () => {
    installTransport();
    render(
      <DeviceContext.Provider value="mobile">
        <SkillsSection />
      </DeviceContext.Provider>,
    );
    await waitFor(() => expect(screen.getByText("口算训练")).toBeTruthy());
    fireEvent.click(screen.getByText(/新建 Skill/));
    const dialog = await screen.findByRole("dialog");
    // SkillEditorModal.tsx:138-139 isMobile 分支
    expect(dialog.style.width).toBe("100%");
    expect(dialog.style.height).toBe("100%");
  });
});
