/**
 * SkillEditorModal.kind.test.tsx — S7 类型步 + kind 感知表单组件测。
 *
 * 设计：docs/全面skill化/7. Skill系统重构/1-UI设计.md §1–§2。
 * harness 照 SkillsSection.test.tsx（假 transport 注入 api 层，经 SkillsSection 渲染弹框）。
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import { SkillsSection } from "./SkillsSection.js";
import { setDefaultTransport } from "../../services/api/transport.js";
import type { Transport } from "../../services/transport.js";
import type { SkillListEntry, SkillSystemUsage } from "../../services/api/skills.js";
import i18n from "../../i18n/index.js";

const SYS_MINE: SkillListEntry = {
  name: "greet", title: "称呼习惯", description: "", version: 1,
  source: "user-file", kind: "system", rank: 100, effective: true, reason: null,
  effectiveSource: "user-file", instructionsChars: 86, filePath: "/x/SKILL.md", oversized: false,
};
const DEM_MINE: SkillListEntry = {
  name: "my-drill", title: "口算训练", description: "用户要口算训练时用。", version: 1,
  source: "user-file", kind: "on-demand", rank: 100, effective: true, reason: null,
  effectiveSource: "user-file", instructionsChars: 50, filePath: "/x/SKILL.md", oversized: false,
};
const USAGE: SkillSystemUsage = { count: 1, countCap: 50, chars: 86, warnChars: 20000 };
const SYS_RAW = '---\nname: greet\ntitle: "称呼习惯"\nload: system\nversion: 1\n---\n叫用户早上好';

interface FakeOpts {
  list?: {
    skills: SkillListEntry[];
    superseded: unknown[];
    userRootMissing: boolean;
    systemUsage?: SkillSystemUsage;
    systemLastChanged?: string | null;
  };
  read?: Record<string, unknown>;
}

function installTransport(opts: FakeOpts = {}): Array<[string, Record<string, unknown>]> {
  const calls: Array<[string, Record<string, unknown>]> = [];
  const transport = {
    request: vi.fn(async (channel: string, params: Record<string, unknown>) => {
      calls.push([channel, params]);
      if (channel === "skills:list") {
        return opts.list ?? {
          skills: [SYS_MINE, DEM_MINE], superseded: [], userRootMissing: false,
          systemUsage: USAGE, systemLastChanged: null,
        };
      }
      if (channel === "skills:read") {
        return opts.read ?? { ...SYS_MINE, raw: SYS_RAW, instructions: "叫用户早上好" };
      }
      return {};
    }),
  } as unknown as Transport;
  setDefaultTransport(transport);
  return calls;
}

async function openCreateAtTypeStep(): Promise<void> {
  render(<SkillsSection />);
  await waitFor(() => expect(screen.getByText("口算训练")).toBeTruthy());
  fireEvent.click(screen.getByText(/新建 Skill/));
  await screen.findByText(/这是一个什么样的 Skill/);
}

describe("SkillEditorModal 类型步（S7）", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
  });

  it("新建先类型步：无默认选中，下一步置灰直到选中", async () => {
    installTransport();
    await openCreateAtTypeStep();
    expect(screen.getByTestId("skill-kind-system")).toBeTruthy();
    expect(screen.getByTestId("skill-kind-ondemand")).toBeTruthy();
    expect((screen.getByTestId("skill-kind-next") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByLabelText(/名称/)).toBeNull();
    fireEvent.click(screen.getByTestId("skill-kind-system"));
    expect(screen.getByTestId("skill-kind-system").getAttribute("aria-pressed")).toBe("true");
    expect((screen.getByTestId("skill-kind-next") as HTMLButtonElement).disabled).toBe(false);
  });

  it("系统流程：无何时使用、计数 /1000，保存 raw 含 load:system 且无 description 行", async () => {
    const calls = installTransport();
    await openCreateAtTypeStep();
    fireEvent.click(screen.getByTestId("skill-kind-system"));
    fireEvent.click(screen.getByTestId("skill-kind-next"));
    await waitFor(() => expect(screen.getByLabelText(/名称/)).toBeTruthy());
    expect(screen.queryByLabelText(/何时使用/)).toBeNull();
    expect(screen.getByText(/每次对话、每次建页都会注入全文/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/名称/), { target: { value: "称呼" } });
    fireEvent.change(screen.getByLabelText(/指令正文/), { target: { value: "叫用户早上好" } });
    fireEvent.click(screen.getByTestId("skill-editor-save"));
    await waitFor(() => expect(calls.some(([c]) => c === "skills:create")).toBe(true));
    const raw = String(calls.find(([c]) => c === "skills:create")![1].raw);
    expect(raw).toContain("\nload: system\n");
    expect(raw).not.toContain("description:");
  });

  it("按需流程：三字段齐全，raw 含 load: on-demand + description 行", async () => {
    const calls = installTransport();
    await openCreateAtTypeStep();
    fireEvent.click(screen.getByTestId("skill-kind-ondemand"));
    fireEvent.click(screen.getByTestId("skill-kind-next"));
    await waitFor(() => expect(screen.getByLabelText(/何时使用/)).toBeTruthy());
    fireEvent.change(screen.getByLabelText(/名称/), { target: { value: "口算" } });
    fireEvent.change(screen.getByLabelText(/何时使用/), { target: { value: "口算时用。" } });
    fireEvent.change(screen.getByLabelText(/指令正文/), { target: { value: "## 正文" } });
    fireEvent.click(screen.getByTestId("skill-editor-save"));
    await waitFor(() => expect(calls.some(([c]) => c === "skills:create")).toBe(true));
    const raw = String(calls.find(([c]) => c === "skills:create")![1].raw);
    expect(raw).toContain("\nload: on-demand\n");
    expect(raw).toContain("description:");
  });

  it("重选类型：回到类型步，已填标题保留", async () => {
    installTransport();
    await openCreateAtTypeStep();
    fireEvent.click(screen.getByTestId("skill-kind-system"));
    fireEvent.click(screen.getByTestId("skill-kind-next"));
    await waitFor(() => expect(screen.getByLabelText(/名称/)).toBeTruthy());
    fireEvent.change(screen.getByLabelText(/名称/), { target: { value: "别丢我" } });
    fireEvent.click(screen.getByTestId("skill-kind-reselect"));
    await screen.findByText(/这是一个什么样的 Skill/);
    fireEvent.click(screen.getByTestId("skill-kind-ondemand"));
    fireEvent.click(screen.getByTestId("skill-kind-next"));
    await waitFor(() => expect(screen.getByLabelText(/名称/)).toBeTruthy());
    expect((screen.getByLabelText(/名称/) as HTMLInputElement).value).toBe("别丢我");
    expect(screen.getByLabelText(/何时使用/)).toBeTruthy();
  });

  it("编辑系统 Skill：radio 回显 system；切按需后 description 现身且必填", async () => {
    const calls = installTransport();
    render(<SkillsSection />);
    await waitFor(() => expect(screen.getByText("称呼习惯")).toBeTruthy());
    fireEvent.click(screen.getByLabelText("greet actions"));
    fireEvent.click(screen.getByText("编辑"));
    const sysRadio = (await screen.findByTestId("skill-kind-system")) as HTMLInputElement;
    // radio 元素先挂载、checked 等异步 skills:read 回来才翻转——必须等状态，不能只等元素
    // （高负载下两者 gap 拉大，此处曾 flaky 红）。
    await waitFor(() => expect(sysRadio.checked).toBe(true));
    await waitFor(() => expect(screen.queryByLabelText(/何时使用/)).toBeNull());
    // 切到按需 → description 现身且为空 ⇒ 保存 disabled
    fireEvent.click(screen.getByTestId("skill-kind-ondemand"));
    await waitFor(() => expect(screen.getByLabelText(/何时使用/)).toBeTruthy());
    expect((screen.getByTestId("skill-editor-save") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/何时使用/), { target: { value: "打招呼时用。" } });
    fireEvent.click(screen.getByTestId("skill-editor-save"));
    await waitFor(() => expect(calls.some(([c]) => c === "skills:write")).toBe(true));
    const raw = String(calls.find(([c]) => c === "skills:write")![1].raw);
    expect(raw).toContain("\nload: on-demand\n");
  });

  it("系统正文超 1000 字 → 保存 disabled", async () => {
    installTransport();
    await openCreateAtTypeStep();
    fireEvent.click(screen.getByTestId("skill-kind-system"));
    fireEvent.click(screen.getByTestId("skill-kind-next"));
    await waitFor(() => expect(screen.getByLabelText(/名称/)).toBeTruthy());
    fireEvent.change(screen.getByLabelText(/名称/), { target: { value: "t" } });
    fireEvent.change(screen.getByLabelText(/指令正文/), { target: { value: "x".repeat(1001) } });
    expect((screen.getByTestId("skill-editor-save") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/指令正文/), { target: { value: "x".repeat(1000) } });
    expect((screen.getByTestId("skill-editor-save") as HTMLButtonElement).disabled).toBe(false);
  });

  it("选了类型后取消 → 视为未保存改动，弹确认框", async () => {
    installTransport();
    await openCreateAtTypeStep();
    fireEvent.click(screen.getByTestId("skill-kind-system"));
    fireEvent.click(screen.getByTestId("skill-kind-next"));
    await waitFor(() => expect(screen.getByLabelText(/名称/)).toBeTruthy());
    fireEvent.click(screen.getByText("取消"));
    await waitFor(() => expect(screen.getByText(/放弃未保存的修改/)).toBeTruthy());
  });
});
