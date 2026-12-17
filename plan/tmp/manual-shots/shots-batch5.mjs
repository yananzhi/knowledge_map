// Batch5: clean page/quiz/wrongbook/tabbar shots (explicit drawer close first).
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

async function closeDrawers() {
  // click any visible drawer X
  const xs = page.locator('button[aria-label="关闭"], button:has-text("×")');
  const n = await xs.count();
  for (let i = 0; i < Math.min(n, 3); i++) {
    try {
      await xs.nth(i).click({ timeout: 2000 });
      await page.waitForTimeout(400);
    } catch {}
  }
  await page.keyboard.press("Escape");
  await page.waitForTimeout(400);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(400);
}

async function openViaSearch(keyword, pickNth = 1) {
  await page.keyboard.press("Control+k");
  await page.waitForTimeout(1000);
  // clear previous input
  await page.keyboard.press("Control+a");
  await page.keyboard.type(keyword);
  await page.waitForTimeout(1500);
  const hit = page.getByText(new RegExp(keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))).nth(pickNth);
  await hit.click({ timeout: 8000 });
  await page.waitForTimeout(2500);
}

await safe("60-close", async () => {
  await closeDrawers();
  await save("60-clean-map.png");
});

await safe("61-page", async () => {
  await openViaSearch("大数的认识介绍", 1);
  await save("61-page-viewer.png", { clip: { x: 330, y: 30, width: 810, height: 940 } });
  await save("62-tabbar.png", { clip: { x: 60, y: 0, width: 1080, height: 60 } });
});

await safe("63-quiz", async () => {
  await openViaSearch("全面测验", 1);
  await save("63-quiz-top.png", { clip: { x: 330, y: 30, width: 810, height: 700 } });
});

await safe("64-wrongbook", async () => {
  await openViaSearch("错题本", 0);
  await save("64-wrongbook.png", { clip: { x: 330, y: 30, width: 810, height: 700 } });
});

await browser.close();
console.log("batch5 done");
