// Batch1: static UI screenshots (zh-CN), element shots preferred.
import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, "out");
fs.mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
const errors = [];
page.on("pageerror", (e) => errors.push("pageerror: " + String(e).slice(0, 160)));

async function shot(name, el = null) {
  const p = path.join(OUT, name);
  if (el) await el.screenshot({ path: p });
  else await page.screenshot({ path: p });
  const kb = Math.round(fs.statSync(p).size / 1024);
  console.log(`saved ${name} ${kb}KB`);
}

await page.goto("http://127.0.0.1:5174/", { waitUntil: "networkidle", timeout: 30000 });
await page.waitForTimeout(2500);

// Dismiss any auto-opened drawer first: press Escape, then close via X if present.
await page.keyboard.press("Escape");
await page.waitForTimeout(800);

// 1. Left sidebar close-up (element shot of nav rail)
const rail = page.locator("aside, nav").first();
await shot("01-sidebar-rail.png", rail).catch((e) => console.log("01 FAIL", String(e).slice(0, 160)));

// 2. Open Settings
await page.getByRole("button", { name: "设置" }).first().click();
await page.waitForTimeout(1500);
await shot("02-settings-overview.png");
// 2b. LLM list area (scroll top of drawer)
const drawer = page.locator('[role="dialog"], .drawer, aside[class*="drawer"], div[class*="SettingsPanel"]').last();
await shot("03-settings-drawer.png", drawer).catch((e) => console.log("03 FAIL", String(e).slice(0, 160)));

// 3. Click add LLM config
const addBtn = page.getByRole("button", { name: /添加 LLM 配置/ });
if ((await addBtn.count()) > 0) {
  await addBtn.first().click();
  await page.waitForTimeout(1200);
  await shot("04-settings-add-llm.png");
  // 3b. Advanced section if present
  const adv = page.getByText(/高级|更多设置|Advanced/);
  if ((await adv.count()) > 0) {
    await adv.first().click();
    await page.waitForTimeout(800);
    await shot("05-settings-advanced.png");
  } else console.log("05 SKIP: no advanced toggle found");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(800);
} else console.log("04 SKIP: no add button");
await page.keyboard.press("Escape");
await page.waitForTimeout(800);

// 4. History panel
await page.getByRole("button", { name: "历史管理" }).first().click();
await page.waitForTimeout(1200);
await shot("06-history-panel.png");
await page.keyboard.press("Escape");
await page.waitForTimeout(600);

// 5. Profile panel
await page.getByRole("button", { name: "我的画像" }).first().click();
await page.waitForTimeout(1200);
await shot("07-profile-panel.png");
await page.keyboard.press("Escape");
await page.waitForTimeout(600);

// 6. Learning plan panel
await page.getByRole("button", { name: "学习计划" }).first().click();
await page.waitForTimeout(1200);
await shot("08-plan-panel.png");
await page.keyboard.press("Escape");
await page.waitForTimeout(600);

// 7. Skill panel
await page.getByRole("button", { name: "Skill 管理" }).first().click();
await page.waitForTimeout(1200);
await shot("09-skill-panel.png");
await page.keyboard.press("Escape");
await page.waitForTimeout(600);

// 8. Import modal
await page.getByRole("button", { name: "导入知识节点" }).first().click();
await page.waitForTimeout(1200);
await shot("10-import-modal.png");
await page.keyboard.press("Escape");
await page.waitForTimeout(600);

// 9. Search (Ctrl+K)
await page.keyboard.press("Control+k");
await page.waitForTimeout(1200);
await shot("11-search.png");
await page.keyboard.press("Escape");
await page.waitForTimeout(600);

// 10. Using manual entry (说明书入口) — just log its presence
console.log("manual btn count:", await page.getByRole("button", { name: "使用说明书" }).count());

// 11. Select a map node → guidance buttons in chat
const node = page.locator("g.node, .node, [data-node-id]").first();
if ((await node.count()) > 0) {
  await node.click();
  await page.waitForTimeout(1500);
  await shot("12-node-selected-guidance.png");
} else console.log("12 SKIP: no map node selector hit");

console.log("errors:", JSON.stringify(errors.slice(0, 8)));
await browser.close();
