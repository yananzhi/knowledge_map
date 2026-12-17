// Batch10: wrongbook via node ctx menu; mobile chat/page views via coords.
import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, "out");
fs.mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
async function save(name, opts = {}) {
  const p = path.join(OUT, name);
  await page.screenshot({ path: p, ...opts });
  console.log(`saved ${name} ${Math.round(fs.statSync(p).size / 1024)}KB`);
}
async function safe(name, fn) {
  try {
    await fn();
  } catch (e) {
    console.log(`${name} FAIL ${(e?.message ?? e).split("\n")[0].slice(0, 200)}`);
  }
}

await page.goto("http://127.0.0.1:5174/", { waitUntil: "networkidle", timeout: 30000 });
await page.waitForTimeout(2500);
await page.keyboard.press("Escape");

await safe("110-wb", async () => {
  await page.keyboard.press("Control+k");
  await page.waitForTimeout(1000);
  await page.getByPlaceholder(/搜索节点或内容/).fill("大数的认识错题本");
  await page.waitForTimeout(1500);
  await page.keyboard.press("Enter");
  await page.waitForTimeout(2000);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(500);
  const wb = page.locator("g.node", { hasText: "错题本" }).first();
  console.log("wb nodes:", await page.locator("g.node", { hasText: "错题本" }).count());
  await wb.click({ button: "right", timeout: 8000 });
  await page.waitForTimeout(1000);
  await save("110-wb-menu.png");
  const open = page.getByText(/打开错题本|打开页面|进入页面/);
  console.log("open items:", await open.count());
  if ((await open.count()) > 0) {
    await open.first().click({ timeout: 5000 });
    await page.waitForTimeout(2500);
    await save("111-wrongbook.png", { clip: { x: 180, y: 40, width: 960, height: 700 } });
  }
});

await safe("112-mobile", async () => {
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
    hasTouch: true,
    isMobile: true,
  });
  const m = await ctx.newPage();
  await m.goto("http://127.0.0.1:5174/", { waitUntil: "networkidle", timeout: 30000 });
  await m.waitForTimeout(2500);
  await m.touchscreen.tap(195, 810); // 对话 tab
  await m.waitForTimeout(1500);
  await m.screenshot({ path: path.join(OUT, "112-mobile-chat.png") });
  console.log("saved 112-mobile-chat.png");
  await m.touchscreen.tap(292, 810); // 页面 tab
  await m.waitForTimeout(1500);
  await m.screenshot({ path: path.join(OUT, "113-mobile-pages.png") });
  console.log("saved 113-mobile-pages.png");
  await ctx.close();
});

await browser.close();
console.log("batch10 done");
