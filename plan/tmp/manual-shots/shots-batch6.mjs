// Batch6: capture persisted tabs + wrongbook + stats/tabbar crops.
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
await page.waitForTimeout(500);

// list tabs
await safe("70-tabs", async () => {
  const tabs = await page.locator('[role="tab"]').allTextContents();
  console.log("tabs:", JSON.stringify(tabs.map((t) => t.trim().slice(0, 30))));
  await save("70-tabbar.png", { clip: { x: 60, y: 0, width: 1080, height: 60 } });
});

await safe("71-intro", async () => {
  await page.getByRole("tab", { name: /大数的认识介绍/ }).click({ timeout: 8000 });
  await page.waitForTimeout(1500);
  await save("71-page-intro.png", { clip: { x: 330, y: 40, width: 810, height: 800 } });
  await save("72-page-intro-full.png");
});

await safe("73-quiz", async () => {
  await page.getByRole("tab", { name: /全面测验|测验/ }).click({ timeout: 8000 });
  await page.waitForTimeout(1500);
  await save("73-quiz-page.png", { clip: { x: 330, y: 40, width: 810, height: 700 } });
});

await safe("74-wrongbook", async () => {
  await page.keyboard.press("Control+k");
  await page.waitForTimeout(1000);
  await page.getByPlaceholder(/搜索节点或内容/).fill("错题本");
  await page.waitForTimeout(1500);
  await save("74-wb-search.png");
  const res = page.locator("body").getByText("错题本", { exact: false });
  const n = await res.count();
  console.log("wb matches:", n);
  if (n > 1) await res.nth(1).click({ timeout: 8000 });
  else if (n > 0) await res.first().click({ timeout: 8000 });
  await page.waitForTimeout(2500);
  await save("75-wrongbook.png", { clip: { x: 330, y: 40, width: 810, height: 700 } });
});

await safe("76-stats", async () => {
  await page.keyboard.press("Escape");
  await save("76-stats-row.png", { clip: { x: 1140, y: 930, width: 460, height: 70 } });
});

await browser.close();
console.log("batch6 done");
