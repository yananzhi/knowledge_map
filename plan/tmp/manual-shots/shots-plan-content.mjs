import { chromium } from "playwright";
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
await page.goto("http://127.0.0.1:5174/", { waitUntil: "networkidle", timeout: 30000 });
await page.waitForTimeout(2500);
await page.keyboard.press("Escape");
const cur = page.getByText("新会话", { exact: true });
if ((await cur.count()) > 0) {
  await cur.first().click({ timeout: 5000 });
  await page.waitForTimeout(1200);
}
const target = page.getByText("分数学习计划与路线");
console.log("target count:", await target.count());
if ((await target.count()) > 1) {
  await target.nth(1).click({ timeout: 5000 });
  await page.waitForTimeout(2000);
} else {
  await page.keyboard.press("Escape");
}
await page.getByRole("button", { name: "学习计划" }).first().click();
await page.waitForTimeout(1500);
const drawer = page.locator('[role="dialog"]').last();
if ((await drawer.count()) === 0) {
  await page.screenshot({ path: "plan/tmp/manual-shots/out/141-plan-fallback.png" });
  console.log("no dialog, fallback saved");
} else {
  await drawer.screenshot({ path: "packages/frontend/public/manual/img/v2-plan-panel.png" });
  console.log("saved v2-plan-panel.png");
}
await browser.close();
