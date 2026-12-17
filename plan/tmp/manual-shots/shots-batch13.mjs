// Batch13: collapse chat panel, then click 📕 icon.
import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, "out");

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
await page.goto("http://127.0.0.1:5174/", { waitUntil: "networkidle", timeout: 30000 });
await page.waitForTimeout(2500);
await page.keyboard.press("Escape");

// center wrongbook node
await page.keyboard.press("Control+k");
await page.waitForTimeout(1000);
await page.getByPlaceholder(/搜索节点或内容/).fill("大数的认识错题本");
await page.waitForTimeout(1500);
await page.keyboard.press("Enter");
await page.waitForTimeout(2000);
await page.keyboard.press("Escape");
await page.waitForTimeout(500);

// collapse chat panel to uncover right-edge icons
const collapse = page.getByRole("button", { name: /收起聊天面板/ });
if ((await collapse.count()) > 0) {
  await collapse.first().click();
  await page.waitForTimeout(1000);
  console.log("chat collapsed");
} else console.log("no collapse button");

const count = await page.locator("text=📕").count();
console.log("red-book icons:", count);
try {
  await page.locator("text=📕").first().click({ timeout: 8000 });
  console.log("click ok");
} catch (e) {
  console.log("click FAIL:", String(e).split("\n")[0].slice(0, 200));
}
await page.waitForTimeout(2500);
const p = path.join(OUT, "118-wrongbook.png");
await page.screenshot({ path: p, clip: { x: 180, y: 40, width: 960, height: 700 } });
console.log(`saved 118-wrongbook.png ${Math.round(fs.statSync(p).size / 1024)}KB`);
const full = path.join(OUT, "119-wb-full.png");
await page.screenshot({ path: full });
console.log(`saved 119-wb-full.png ${Math.round(fs.statSync(full).size / 1024)}KB`);
await browser.close();
console.log("batch13 done");
