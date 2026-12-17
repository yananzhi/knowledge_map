/**
 * SkillsPanel.test.tsx — Skill 管理独立面板（2026-09-18：从设置面板移出，左侧栏独立入口）。
 *
 * 锁两件事：
 * ① 关闭时不挂载内容体 —— 不在应用启动时白拉一次 `/api/skills`，
 *    也不让编辑器 Modal（portal 到 body）在面板关闭后变成孤儿浮层；
 * ② 打开时内容体挂载并拉一次列表。
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { SkillsPanel } from "./SkillsPanel.js";
import { setDefaultTransport } from "../../services/api/transport.js";
import type { Transport } from "../../services/transport.js";
import i18n from "../../i18n/index.js";

/** 记录 channel 的假 transport（列表返回空 → 走空态）。 */
function installTransport(): string[] {
  const calls: string[] = [];
  const transport = {
    request: vi.fn(async (channel: string) => {
      calls.push(channel);
      if (channel === "skills:list") return { skills: [], superseded: [], userRootMissing: true };
      return {};
    }),
  } as unknown as Transport;
  setDefaultTransport(transport);
  return calls;
}

describe("SkillsPanel（Skill 管理独立面板）", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
  });

  it("关闭：壳在（标题可见）但内容体不挂载，且不请求 skills:list", async () => {
    const calls = installTransport();
    render(<SkillsPanel open={false} onClose={() => {}} />);

    expect(screen.getByText("Skill 管理")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /新建 Skill/ })).toBeNull();

    await new Promise((r) => setTimeout(r, 50));
    expect(calls).toEqual([]);
  });

  it("打开：内容体挂载并拉一次 skills:list", async () => {
    const calls = installTransport();
    render(<SkillsPanel open onClose={() => {}} />);

    await waitFor(() => expect(calls).toContain("skills:list"));
    expect(screen.getByRole("button", { name: /新建 Skill/ })).toBeTruthy();
    expect(screen.getByText(/你还没有自己的 Skill/)).toBeTruthy();
  });

  it("「用对话创建」入口：点击回调 Layout 提供的 onCreateByChat（只预填，不自己发请求）", async () => {
    installTransport();
    const onCreateByChat = vi.fn();
    render(<SkillsPanel open onClose={() => {}} onCreateByChat={onCreateByChat} />);

    const button = await screen.findByRole("button", { name: "用对话创建" });
    button.click();
    expect(onCreateByChat).toHaveBeenCalledTimes(1);
  });

  it("未提供 onCreateByChat 时不渲染该入口（SkillsSection 可独立渲染）", async () => {
    installTransport();
    render(<SkillsPanel open onClose={() => {}} />);

    await waitFor(() => expect(screen.getByRole("button", { name: /新建 Skill/ })).toBeTruthy());
    expect(screen.queryByRole("button", { name: "用对话创建" })).toBeNull();
  });
});
