// Batch9: final page clips (x=180), mobile sheet scrolled, tab strip.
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

async function searchType(keyword) {
  await page.keyboard.press("Control+k");
  await page.waitForTimeout(1000);
  await page.getByPlaceholder(/搜索节点或内容/).fill(keyword);
  await page.waitForTimeout(1500);
}

await safe("100-intro", async () => {
  await searchType("大数的认识介绍");
  await page.getByText(/返回知识地图/).first().click({ timeout: 8000 });
  await page.waitForTimeout(2500);
  await save("100-page-intro.png", { clip: { x: 180, y: 40, width: 960, height: 800 } });
});

await safe("101-quiz", async () => {
  await searchType("全面测验");
  await page.getByText(/全面测验/).nth(1).click({ timeout: 8000 });
  await page.waitForTimeout(2500);
  await save("101-quiz-page.png", { clip: { x: 180, y: 40, width: 960, height: 700 } });
});

await safe("102-wb", async () => {
  await searchType("大数的认识错题本");
  // try clicking second match (first is input echo/title)
  const m = page.getByText(/大数的认识错题本/);
  const n = await m.count();
  console.log("wb matches:", n);
  await m.nth(Math.min(1, n - 1)).click({ timeout: 8000 });
  await page.waitForTimeout(2500);
  await save("102-wrongbook.png", { clip: { x: 180, y: 40, width: 960, height: 700 } });
});

await safe("103-tabs", async () => {
  await save("103-tabstrip-wide.png", { clip: { x: 60, y: 0, width: 1080, height: 80 } });
  await save("104-with-tabs-full.png");
});

// mobile sheet scrolled
await safe("105-mmobile", async () => {
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
    hasTouch: true,
    isMobile: true,
  });
  const m = await ctx.newPage();
  await m.goto("http://127.0.0.1:5174/", { waitUntil: "networkidle", timeout: 30000 });
  await m.waitForTimeout(2500);
  const more = m.getByText(/更多/);
  await more.last().click();
  await m.waitForTimeout(1200);
  // scroll sheet to bottom
  const sheet = m.locator("div").filter({ hasText: /切换配色/ }).last();
  await sheet.evaluate((el) => {
    let p = el;
    while (p && p.scrollHeight <= p.clientHeight + 20) p = p.parentElement;
    if (p) p.scrollTo(0, p.scrollHeight);
  });
  await m.waitForTimeout(800);
  await m.screenshot({ path: path.join(OUT, "105-mobile-more-bottom.png") });
  console.log("saved 105-mobile-more-bottom.png");
  // mobile chat view
  await m.keyboard.press("Escape");
  const chat = m.getByText("对话", { exact: true });
  if ((await chat.count()) > 0) {
    await chat.first().click();
    await m.waitForTimeout(1500);
    await m.screenshot({ path: path.join(OUT, "106-mobile-chat.png") });
    console.log("saved 106-mobile-chat.png");
  }
  await ctx.close();
});

await browser.close();
console.log("batch9 done");
