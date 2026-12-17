import { test, expect } from "@playwright/test";
import fse from "fs-extra";
import path from "node:path";

/** 真后端 + 真模型：界面输入精讲，验内置 Skill 及实际知识地图父子关系。 */
const base = process.env.PHYSICS_E2E_BASE ?? "http://127.0.0.1:5313";
const dataDir = process.env.PHYSICS_E2E_DATA_DIR;
const user = "e2ephysicsdeep";

test.describe("物理精讲真实 UI", () => {
  test.setTimeout(1_200_000);
  test.skip(!dataDir, "此用例需要隔离的 PHYSICS_E2E_DATA_DIR 和专用服务");
  test("自然语言精讲产生知识点下的子节点", async ({ page }) => {
    if (!dataDir) throw new Error("请设置隔离的 PHYSICS_E2E_DATA_DIR");
    const configSource = path.resolve(process.cwd(), "../backend/data/default/config.json");
    const configTarget = path.join(dataDir, user, "config.json");
    await fse.ensureDir(path.dirname(configTarget));
    await fse.copy(configSource, configTarget);
    await page.goto(`${base}/?user=${user}`);
    const skills = await page.evaluate(async (id) => (await fetch(`/api/skills/${id}`)).json(), user);
    expect(skills.skills).toEqual(expect.arrayContaining([expect.objectContaining({ name: "physics-station-teaching", source: "ts-builtin", effective: true })]));
    const input = page.locator("textarea").first();
    await input.waitFor({ state: "visible", timeout: 30_000 });
    await input.fill("请精讲浮力，并在知识地图中建好讲解子节点和页面。");
    await page.locator('button[aria-label="发送消息"]').click();
    await expect(page.locator(".tool-result-card", { hasText: "physics-station-teaching" }).first()).toBeVisible({ timeout: 360_000 });
    await expect.poll(async () => page.evaluate(async (id) => {
      const response = await fetch(`/api/map/${id}`);
      if (!response.ok) return false;
      const map = await response.json() as { nodes?: Record<string, { label: string; children: string[]; html_files: string[] }> };
      return Object.values(map.nodes ?? {}).some((node) => node.label.includes("浮力")
        && node.children.filter((child) => (map.nodes?.[child]?.html_files.length ?? 0) > 0).length >= 2);
    }, user), { timeout: 900_000, intervals: [10_000] }).toBe(true);
  });
});
