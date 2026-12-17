// Batch3: custom form+advanced, ctx menus (root/page), page open, quiz, dep reload, map reset.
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
const drawerEl = () => page.locator('[role="dialog"], div[class*="Drawer"], div[class*="drawer"]').last();

await page.goto("http://127.0.0.1:5174/", { waitUntil: "networkidle", timeout: 30000 });
await page.waitForTimeout(2500);
await page.keyboard.press("Escape");

// A. custom form + advanced (direct)
await safe("40-custom", async () => {
  await page.getByRole("button", { name: "设置" }).first().click();
  await page.waitForTimeout(1200);
  await page.getByRole("button", { name: /添加 LLM 配置/ }).first().click();
  await page.waitForTimeout(1000);
  await page.getByText(/自定义配置/).first().click();
  await page.waitForTimeout(1200);
  await drawerEl().screenshot({ path: path.join(OUT, "40-custom-form.png") });
  console.log("saved 40-custom-form.png");
  const adv = page.getByText(/高级设置/);
  if ((await adv.count()) > 0) {
    await adv.first().click();
    await page.waitForTimeout(800);
    await drawerEl().screenshot({ path: path.join(OUT, "41-custom-advanced.png") });
    console.log("saved 41-custom-advanced.png");
  } else console.log("41 SKIP no 高级设置");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(400);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(400);
  await page.keyboard.press("Escape");
});

// B. map reset view + overview
await safe("42-map", async () => {
  await page.reload({ waitUntil: "networkidle" });
  await page.waitForTimeout(2500);
  const recenter = page.getByRole("button", { name: /回到当前视图中心/ });
  if ((await recenter.count()) > 0) {
    await recenter.first().click();
    await page.waitForTimeout(1200);
  }
  await save("42-map-overview.png");
});

// C. root ctx menu (cropped right area where menu appears)
await safe("43-rootmenu", async () => {
  const root = page.locator("g.node", { hasText: "知识地图" }).first();
  await root.click({ button: "right", timeout: 10000 });
  await page.waitForTimeout(1000);
  await save("43-root-menu.png", { clip: { x: 500, y: 100, width: 700, height: 700 } });
  await page.keyboard.press("Escape");
});

// D. page-node ctx menu: find node with page (大数的认识介绍)
await safe("44-pagenodemenu", async () => {
  // expand search to find the page node: use Ctrl+K search for 大数
  await page.keyboard.press("Control+k");
  await page.waitForTimeout(1000);
  await page.keyboard.type("大数的认识介绍");
  await page.waitForTimeout(1500);
  await save("44-search-page-node.png");
  // click first result to center/select
  const firstHit = page.locator('[role="option"], li[class*="result"], div[class*="result"]').first();
  if ((await firstHit.count()) > 0) {
    await firstHit.click();
    await page.waitForTimeout(1500);
  }
  await page.keyboard.press("Escape");
  await page.waitForTimeout(500);
  // now right-click the centered node (any g.node near center)
  const nodes = page.locator("g.node");
  const n = await nodes.count();
  console.log("node count:", n);
  // right-click last visible leaf-ish node
  await nodes.nth(Math.max(0, n - 1)).click({ button: "right", timeout: 10000 });
  await page.waitForTimeout(1000);
  await save("45-some-node-menu.png");
  await page.keyboard.press("Escape");
});

// E. dep-graph reload with long wait
await safe("46-dep", async () => {
  await page.getByRole("button", { name: "内置依赖树" }).first().click();
  await page.waitForTimeout(12000);
  await save("46-dep-graph-loaded.png");
});

await browser.close();
console.log("batch3 done");
