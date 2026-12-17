// REAL batch run for manual screenshots: 3 intro pages via batch skill.
import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, "out");
fs.mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
async function chatShot(name) {
  const p = path.join(OUT, name);
  await page.screenshot({ path: p, clip: { x: 1140, y: 0, width: 460, height: 1000 } });
  console.log(`saved ${name} ${Math.round(fs.statSync(p).size / 1024)}KB`);
}

await page.goto("http://127.0.0.1:5174/", { waitUntil: "networkidle", timeout: 30000 });
await page.waitForTimeout(2500);
await page.keyboard.press("Escape");
const newBtn = page.getByRole("button", { name: "新建会话" });
if ((await newBtn.count()) > 0) {
  await newBtn.first().click();
  await page.waitForTimeout(1500);
}
const input = page.getByPlaceholder(/输入消息/);
await input.click();
await input.fill("用批量任务为勾股定理、直角三角形、平方根三个主题各生成一个介绍页（只要介绍页，不要练习题）");
await page.waitForTimeout(500);
await page.getByRole("button", { name: /发送消息/ }).click();
console.log("batch request sent at", new Date().toISOString());

let savedMid = false;
for (let i = 0; i < 30; i++) {
  await page.waitForTimeout(30000);
  const bodyText = await page.locator("body").innerText();
  const stopCount = await page.getByRole("button", { name: /停止|终止/ }).count();
  const terminal = /已完成|终态|全部验收通过|批次结束|已全部|3\/3|100%/.test(bodyText);
  const progress = /Batch|批次|生成中|执行中|running|pending|completed/i.test(bodyText);
  console.log(`poll ${i}: stop=${stopCount} progress=${progress} terminal=${terminal}`);
  if (progress && !savedMid && i >= 2) {
    await chatShot("140-batch-mid.png");
    await page.screenshot({ path: path.join(OUT, "141-batch-mid-full.png") });
    savedMid = true;
  }
  if ((stopCount === 0 && terminal) || (stopCount === 0 && i >= 6 && savedMid && /完成|结束/.test(bodyText.slice(-800)))) {
    console.log("terminal reached at poll", i);
    break;
  }
}
await chatShot("142-batch-final-chat.png");
await page.screenshot({ path: path.join(OUT, "143-batch-final-full.png") });
const t = await page.locator("body").innerText();
fs.writeFileSync(path.join(OUT, "144-batch-final-text.txt"), t.slice(0, 8000));
await browser.close();
console.log("batch-real done");
