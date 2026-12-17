// Batch11: wrongbook via reload-clean click on 📕 icon (fallback: JS dispatch).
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

// reload for clean overlay-free state (view-state restores center)
await page.reload({ waitUntil: "networkidle" });
await page.waitForTimeout(3000);

const count = await page.locator('text=📕').count();
console.log("red-book icons:", count);
let opened = false;
if (count > 0) {
  try {
    await page.locator("text=📕").first().click({ timeout: 8000 });
    opened = true;
  } catch (e) {
    console.log("native click failed, JS fallback:", String(e).split("\n")[0].slice(0, 120));
    await page.evaluate(() => {
      const els = [];
      document.querySelectorAll("g.node text").forEach((t) => {
        if (t.textContent?.includes("📕")) els.push(t);
      });
      const t = els[0];
      if (t) t.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    opened = true;
  }
  await page.waitForTimeout(2500);
  const p = path.join(OUT, "114-wrongbook.png");
  await page.screenshot({ path: p, clip: { x: 180, y: 40, width: 960, height: 700 } });
  console.log(`saved 114-wrongbook.png ${Math.round(fs.statSync(p).size / 1024)}KB`);
  const full = path.join(OUT, "115-wb-full.png");
  await page.screenshot({ path: full });
  console.log(`saved 115-wb-full.png ${Math.round(fs.statSync(full).size / 1024)}KB`);
}
await browser.close();
console.log("batch11 done, opened=", opened);
