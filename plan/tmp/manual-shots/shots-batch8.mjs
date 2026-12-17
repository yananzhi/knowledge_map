// Batch8: quiz via chat probe link, wrongbook via centered-node ctx menu, intro re-clip.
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

// A. open 分数 session, click probe quiz link
await safe("90-quiz", async () => {
  // session switcher: click ▾ or session title area
  const sw = page.getByText(/分数学习计划与路线|新会话/).first();
  await sw.click({ timeout: 8000 });
  await page.waitForTimeout(1200);
  await save("90-session-list.png", { clip: { x: 1140, y: 0, width: 460, height: 500 } });
  const sess = page.getByText(/分数学习计划与路线/);
  if ((await sess.count()) > 1) {
    await sess.nth(1).click({ timeout: 5000 });
    await page.waitForTimeout(2000);
  } else {
    await page.keyboard.press("Escape");
  }
  // find and click the probe link
  const link = page.getByText(/点击打开摸底测验/);
  if ((await link.count()) > 0) {
    await link.first().click({ timeout: 8000 });
    await page.waitForTimeout(2500);
    await save("91-quiz-probe.png", { clip: { x: 250, y: 40, width: 890, height: 700 } });
    await save("92-quiz-probe-full.png");
  } else {
    console.log("90: no probe link found, chat dump:");
    const t = await page.locator("body").innerText();
    console.log(t.slice(0, 600));
  }
});

// B. wrongbook: search-center then ctx-menu open
await safe("93-wb", async () => {
  await page.keyboard.press("Control+k");
  await page.waitForTimeout(1000);
  await page.getByPlaceholder(/搜索节点或内容/).fill("大数的认识错题本");
  await page.waitForTimeout(1500);
  await page.keyboard.press("Enter");
  await page.waitForTimeout(2000);
  await page.keyboard.press("Escape");
  // right-click a centered node: pick middle node
  const nodes = page.locator("g.node");
  const n = await nodes.count();
  console.log("wb candidate nodes:", n);
  // screenshot map first to see centering
  await save("93-wb-centered.png");
});

// C. intro re-clip with corrected offset
await safe("94-intro", async () => {
  await page.keyboard.press("Control+k");
  await page.waitForTimeout(1000);
  await page.getByPlaceholder(/搜索节点或内容/).fill("大数的认识介绍");
  await page.waitForTimeout(1500);
  await page.keyboard.press("ArrowDown");
  await page.waitForTimeout(300);
  await page.keyboard.press("Enter");
  await page.waitForTimeout(2500);
  await save("94-intro-reclick.png", { clip: { x: 250, y: 40, width: 890, height: 800 } });
});

await browser.close();
console.log("batch8 done");
