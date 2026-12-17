// Batch2: element/cropped shots for manual clarity + node/page/dep-graph/mobile.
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
await page.waitForTimeout(500);

// A. sidebar rail crop (fixed left strip)
await safe("20-rail", async () => {
  await save("20-sidebar-rail.png", { clip: { x: 0, y: 0, width: 72, height: 1000 } });
});

// B. settings → add → preset form (OpenCode Go)
await safe("21-preset", async () => {
  await page.getByRole("button", { name: "设置" }).first().click();
  await page.waitForTimeout(1200);
  await page.getByRole("button", { name: /添加 LLM 配置/ }).first().click();
  await page.waitForTimeout(1000);
  await page.getByText("OpenCode Go").first().click();
  await page.waitForTimeout(1200);
  await (await drawerEl().elementHandle())?.screenshot?.call
    ? await drawerEl().screenshot({ path: path.join(OUT, "21-preset-form-opencode.png") })
    : await save("21-preset-form-opencode.png");
  console.log("saved 21-preset-form-opencode.png");
});

// C. custom form + advanced
await safe("22-custom", async () => {
  await page.getByRole("button", { name: /返回/ }).first().click();
  await page.waitForTimeout(800);
  await page.getByText(/自定义配置/).first().click();
  await page.waitForTimeout(1200);
  await drawerEl().screenshot({ path: path.join(OUT, "22-custom-form.png") });
  console.log("saved 22-custom-form.png");
  const advTexts = await page.getByText(/高级|更多|展开/).allTextContents();
  console.log("adv candidates:", JSON.stringify(advTexts.slice(0, 10)));
  const adv = page.getByText(/高级设置|高级选项|更多设置/);
  if ((await adv.count()) > 0) {
    await adv.first().click();
    await page.waitForTimeout(800);
    await drawerEl().screenshot({ path: path.join(OUT, "23-custom-advanced.png") });
    console.log("saved 23-custom-advanced.png");
  }
  await page.keyboard.press("Escape");
  await page.waitForTimeout(500);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(500);
});

// D. fresh page: node select → guidance
await safe("24-guidance", async () => {
  await page.reload({ waitUntil: "networkidle" });
  await page.waitForTimeout(2500);
  const target = page.locator("g.node", { hasText: "分数的认识" }).first();
  await target.click({ timeout: 10000 });
  await page.waitForTimeout(2000);
  await save("24-node-selected.png");
});

// E. chat panel element (right region crop)
await safe("25-chat", async () => {
  await save("25-chat-panel.png", { clip: { x: 1600 - 460, y: 0, width: 460, height: 1000 } });
});

// F. right-click menu on node
await safe("26-ctxmenu", async () => {
  const target = page.locator("g.node", { hasText: "分数的认识" }).first();
  await target.click({ button: "right", timeout: 10000 });
  await page.waitForTimeout(1000);
  await save("26-node-context-menu.png");
  await page.keyboard.press("Escape");
});

// G. open page via 📄 icon
await safe("27-page", async () => {
  const doc = page.locator("text=📄").first();
  await doc.click({ timeout: 10000 });
  await page.waitForTimeout(2500);
  await save("27-page-opened.png");
  await page.keyboard.press("Escape");
});

// H. dep-graph page/panel
await safe("28-dep", async () => {
  await page.getByRole("button", { name: "内置依赖树" }).first().click();
  await page.waitForTimeout(2000);
  await save("28-dep-graph.png");
  await page.keyboard.press("Escape");
});

// I. history drawer element re-shot
await safe("29-history", async () => {
  await page.getByRole("button", { name: "历史管理" }).first().click();
  await page.waitForTimeout(1200);
  await drawerEl().screenshot({ path: path.join(OUT, "29-history-drawer.png") });
  console.log("saved 29-history-drawer.png");
  await page.keyboard.press("Escape");
});

// J. import modal element re-shot
await safe("30-import", async () => {
  await page.getByRole("button", { name: "导入知识节点" }).first().click();
  await page.waitForTimeout(1200);
  await drawerEl().screenshot({ path: path.join(OUT, "30-import-drawer.png") });
  console.log("saved 30-import-drawer.png");
  await page.keyboard.press("Escape");
});

// K. Mobile: new context
await safe("31-mobile", async () => {
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
    hasTouch: true,
    isMobile: true,
  });
  const m = await ctx.newPage();
  await m.goto("http://127.0.0.1:5174/", { waitUntil: "networkidle", timeout: 30000 });
  await m.waitForTimeout(2500);
  await m.screenshot({ path: path.join(OUT, "31-mobile-map.png") });
  console.log("saved 31-mobile-map.png");
  const more = m.getByText(/更多/);
  if ((await more.count()) > 0) {
    await more.last().click();
    await m.waitForTimeout(1200);
    await m.screenshot({ path: path.join(OUT, "32-mobile-more.png") });
    console.log("saved 32-mobile-more.png");
  }
  await ctx.close();
});

await browser.close();
console.log("batch2 done");
