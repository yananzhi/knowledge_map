/**
 * SkillsSection.toggle.test.tsx — S6 开关/徽标/用量条组件测。
 *
 * 设计：docs/全面skill化/7. Skill系统重构/1-UI设计.md §4。
 * harness 照 SkillsSection.test.tsx（假 transport 注入 api 层）。
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen, waitFor, fireEvent, within } from "@testing-library/react";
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
const DISABLED_MINE: SkillListEntry = {
  ...DEM_MINE, effective: false, reason: "disabled", effectiveSource: null,
};
const BUILTIN_ON: SkillListEntry = {
  name: "batch", title: "batch", description: "一次批量生成多个页面。", version: 1,
  source: "ts-builtin", kind: "on-demand", rank: 0, effective: true, reason: null,
  effectiveSource: "ts-builtin", instructionsChars: 100, filePath: null, oversized: false,
};
const BUILTIN_OFF: SkillListEntry = {
  ...BUILTIN_ON, effective: false, reason: "disabled", effectiveSource: null,
};

const USAGE: SkillSystemUsage = { count: 1, countCap: 50, chars: 120, warnChars: 20000 };

interface FakeOpts {
  list?: {
    skills: SkillListEntry[];
    superseded: unknown[];
    userRootMissing: boolean;
    systemUsage?: SkillSystemUsage;
    systemLastChanged?: string | null;
  };
}

function installTransport(opts: FakeOpts = {}): Array<[string, Record<string, unknown>]> {
  const calls: Array<[string, Record<string, unknown>]> = [];
  const transport = {
    request: vi.fn(async (channel: string, params: Record<string, unknown>) => {
      calls.push([channel, params]);
      if (channel === "skills:list") {
        return opts.list ?? {
          skills: [BUILTIN_ON, SYS_MINE, DEM_MINE],
          superseded: [],
          userRootMissing: false,
          systemUsage: USAGE,
          systemLastChanged: "2026-10-10T00:00:00.000Z",
        };
      }
      return {};
    }),
  } as unknown as Transport;
  setDefaultTransport(transport);
  return calls;
}

describe("SkillsSection 开关/徽标/用量条（S6）", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
  });

  it("kind 徽标：系统/按需分色分字", async () => {
    installTransport();
    render(<SkillsSection />);
    await waitFor(() => expect(screen.getByTestId("skill-kind-greet")).toBeTruthy());
    expect(screen.getByTestId("skill-kind-greet").textContent).toBe("系统");
    expect(screen.getByTestId("skill-kind-my-drill").textContent).toBe("按需");
  });

  it("用户 Skill 停用：菜单项 → PATCH → toast → 重拉", async () => {
    const calls = installTransport();
    render(<SkillsSection />);
    await waitFor(() => expect(screen.getByText("口算训练")).toBeTruthy());
    fireEvent.click(screen.getByLabelText("my-drill actions"));
    fireEvent.click(screen.getByTestId("skill-toggle-my-drill"));
    await waitFor(() => expect(calls.some(([c]) => c === "skills:setEnabled")).toBe(true));
    const patch = calls.find(([c]) => c === "skills:setEnabled")!;
    expect(patch[1]._url).toBe("/api/skills/default/my-drill/enabled");
    expect(patch[1]._method).toBe("PATCH");
    expect(patch[1].enabled).toBe(false);
    await waitFor(() => expect(screen.getByText(/已更新，下一轮对话生效/)).toBeTruthy());
    expect(calls.filter(([c]) => c === "skills:list").length).toBeGreaterThanOrEqual(2);
  });

  it("停用行：显「已停用」+ 原描述可见（不套被顶掉文案），菜单变「启用」", async () => {
    installTransport({
      list: { skills: [DISABLED_MINE], superseded: [], userRootMissing: false, systemUsage: USAGE, systemLastChanged: null },
    });
    render(<SkillsSection />);
    await waitFor(() => expect(screen.getByText("口算训练")).toBeTruthy());
    expect(screen.getAllByText(/已停用/).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("用户要口算训练时用。")).toBeTruthy();
    expect(screen.queryByText(/占用此名字/)).toBeNull();
    fireEvent.click(screen.getByLabelText("my-drill actions"));
    expect(screen.getByTestId("skill-toggle-my-drill").textContent).toBe("启用");
  });

  it("内置停用走危险确认：取消不发请求，确认才 PATCH", async () => {
    const calls = installTransport();
    render(<SkillsSection />);
    await waitFor(() => expect(screen.getByTestId("builtin-toggle-batch")).toBeTruthy());
    fireEvent.click(screen.getByTestId("builtin-toggle-batch"));
    const box = await screen.findByTestId("disable-builtin-confirm");
    expect(within(box).getByText(/停用内置 Skill：batch/)).toBeTruthy();
    expect(within(box).getByText(/非高级用户不要动/)).toBeTruthy();
    expect(within(box).getByText(/批量建页能力不可用/)).toBeTruthy();
    // 取消 → 不发请求
    fireEvent.click(within(box).getByText("取消"));
    expect(calls.some(([c]) => c === "skills:setEnabled")).toBe(false);
    // 再开 → 确认 → PATCH enabled=false
    fireEvent.click(screen.getByTestId("builtin-toggle-batch"));
    const box2 = await screen.findByTestId("disable-builtin-confirm");
    fireEvent.click(within(box2).getByText("停用", { selector: "button" }));
    await waitFor(() => expect(calls.some(([c]) => c === "skills:setEnabled")).toBe(true));
    const patch = calls.find(([c]) => c === "skills:setEnabled")!;
    expect(patch[1]._url).toBe("/api/skills/default/batch/enabled");
    expect(patch[1].enabled).toBe(false);
  });

  it("内置启用直接执行（无确认框）", async () => {
    const calls = installTransport({
      list: { skills: [BUILTIN_OFF], superseded: [], userRootMissing: true, systemUsage: USAGE, systemLastChanged: null },
    });
    render(<SkillsSection />);
    await waitFor(() => expect(screen.getByTestId("builtin-toggle-batch")).toBeTruthy());
    expect(screen.getByTestId("builtin-toggle-batch").textContent).toBe("启用");
    fireEvent.click(screen.getByTestId("builtin-toggle-batch"));
    await waitFor(() => expect(calls.some(([c]) => c === "skills:setEnabled")).toBe(true));
    expect(screen.queryByTestId("disable-builtin-confirm")).toBeNull();
    expect(calls.find(([c]) => c === "skills:setEnabled")![1].enabled).toBe(true);
  });

  it("用量条：计数/字数/最后变更；超标红；缺字段隐藏", async () => {
    installTransport();
    const { unmount } = render(<SkillsSection />);
    const bar = await screen.findByTestId("system-usage-bar");
    expect(bar.textContent).toContain("1 / 50 条");
    expect(bar.textContent).toContain("120 字");
    expect(bar.textContent).toContain("最后变更");
    unmount();

    // 超标 → 红色警告
    installTransport({
      list: {
        skills: [SYS_MINE], superseded: [], userRootMissing: false,
        systemUsage: { count: 30, countCap: 50, chars: 25000, warnChars: 20000 },
        systemLastChanged: null,
      },
    });
    render(<SkillsSection />);
    const bar2 = await screen.findByTestId("system-usage-bar");
    expect(bar2.textContent).toContain("偏大");
    expect(bar2.textContent).not.toContain("最后变更"); // count>0 但时间为 null → 不显示
  });

  it("用量缺字段（老后端）→ 用量条隐藏，不炸", async () => {
    installTransport({ list: { skills: [DEM_MINE], superseded: [], userRootMissing: false } });
    render(<SkillsSection />);
    await waitFor(() => expect(screen.getByText("口算训练")).toBeTruthy());
    expect(screen.queryByTestId("system-usage-bar")).toBeNull();
  });

  it("开关失败 → toast 报错且仍重拉", async () => {
    const calls: Array<[string, Record<string, unknown>]> = [];
    const transport = {
      request: vi.fn(async (channel: string, params: Record<string, unknown>) => {
        calls.push([channel, params]);
        if (channel === "skills:list") {
          return { skills: [DEM_MINE], superseded: [], userRootMissing: false, systemUsage: USAGE, systemLastChanged: null };
        }
        if (channel === "skills:setEnabled") throw new Error("Request failed: 500 boom");
        return {};
      }),
    } as unknown as Transport;
    setDefaultTransport(transport);
    render(<SkillsSection />);
    await waitFor(() => expect(screen.getByText("口算训练")).toBeTruthy());
    fireEvent.click(screen.getByLabelText("my-drill actions"));
    fireEvent.click(screen.getByTestId("skill-toggle-my-drill"));
    await waitFor(() => expect(screen.getByText(/boom/)).toBeTruthy());
    expect(calls.filter(([c]) => c === "skills:list").length).toBeGreaterThanOrEqual(2);
  });
});
