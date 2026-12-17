// Batch4: responses-stateless, page/quiz/wrongbook via search-click, tabbar, then live LLM turn.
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

// A. responses protocol → stateless switch
await safe("50-stateless", async () => {
  await page.getByRole("button", { name: "设置" }).first().click();
  await page.waitForTimeout(1200);
  await page.getByRole("button", { name: /添加 LLM 配置/ }).first().click();
  await page.waitForTimeout(1000);
  await page.getByText(/自定义配置/).first().click();
  await page.waitForTimeout(1200);
  // change protocol to Responses: find the protocol select/combobox
  const proto = page.locator("select").first();
  if ((await proto.count()) > 0) {
    const opts = await proto.locator("option").allTextContents();
    console.log("protocol options:", JSON.stringify(opts));
    const target = opts.findIndex((o) => /Response/i.test(o));
    if (target >= 0) {
      await proto.selectOption({ index: target });
      await page.waitForTimeout(1000);
    }
  }
  const adv = page.getByText(/高级设置/);
  if ((await adv.count()) > 0) {
    await adv.first().click();
    await page.waitForTimeout(600);
  }
  await drawerEl().screenshot({ path: path.join(OUT, "50-responses-stateless.png") });
  console.log("saved 50-responses-stateless.png");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);
  await page.keyboard.press("Escape");
});

// B. open intro page via 正文命中 click
await safe("51-page", async () => {
  await page.keyboard.press("Control+k");
  await page.waitForTimeout(1000);
  await page.keyboard.type("大数的认识介绍");
  await page.waitForTimeout(1500);
  // click the 正文命中 result (the one with snippet, has 📄 icon)
  const hits = page.locator("div", { hasText: "返回知识地图" });
  const snippetHit = page.getByText(/返回知识地图/).first();
  await snippetHit.click({ timeout: 8000 });
  await page.waitForTimeout(2500);
  // content area crop (center, exclude sidebars): x 400..1140
  await save("51-page-viewer.png", { clip: { x: 380, y: 30, width: 760, height: 940 } });
  // tab bar crop (top strip)
  await save("52-tabbar.png", { clip: { x: 60, y: 0, width: 1080, height: 60 } });
});

// C. open quiz page via search
await safe("53-quiz", async () => {
  await page.keyboard.press("Control+k");
  await page.waitForTimeout(1000);
  await page.keyboard.type("全面测验");
  await page.waitForTimeout(1500);
  const hit = page.getByText(/全面测验/).nth(1);
  await hit.click({ timeout: 8000 });
  await page.waitForTimeout(2500);
  await save("53-quiz-top.png", { clip: { x: 380, y: 30, width: 760, height: 700 } });
});

// D. wrongbook
await safe("54-wrongbook", async () => {
  await page.keyboard.press("Control+k");
  await page.waitForTimeout(1000);
  await page.keyboard.type("错题本");
  await page.waitForTimeout(1500);
  const hit = page.getByText(/错题本/).nth(1);
  await hit.click({ timeout: 8000 });
  await page.waitForTimeout(2500);
  await save("54-wrongbook.png", { clip: { x: 380, y: 30, width: 760, height: 700 } });
});

// E. LIVE TURN: new session + send 我想学分数
await safe("55-turn", async () => {
  await page.reload({ waitUntil: "networkidle" });
  await page.waitForTimeout(2500);
  const newBtn = page.getByRole("button", { name: "新建会话" });
  if ((await newBtn.count()) > 0) {
    await newBtn.first().click();
    await page.waitForTimeout(1200);
  }
  const input = page.getByPlaceholder(/输入消息/);
  await input.click();
  await input.fill("我想学分数");
  await page.waitForTimeout(500);
  await page.getByRole("button", { name: /发送消息/ }).click();
  console.log("turn sent at", new Date().toISOString());
  await page.waitForTimeout(8000);
  await save("55-turn-early.png", { clip: { x: 1140, y: 0, width: 460, height: 1000 } });
  // poll for completion: stop button gone AND no spinner text
  let done = false;
  for (let i = 0; i < 24; i++) {
    await page.waitForTimeout(15000);
    const stopCount = await page.getByRole("button", { name: /停止|终止|取消/ }).count();
    const bodyText = await page.locator("body").innerText();
    const working = /正在|思考|生成中|执行中|\.\.\./.test(bodyText.slice(-500));
    console.log(`poll ${i}: stop=${stopCount} workingHint=${working}`);
    await save(`56-turn-poll${i}.png`, { clip: { x: 1140, y: 0, width: 460, height: 1000 } });
    if (stopCount === 0 && !working && i >= 1) {
      done = true;
      break;
    }
  }
  console.log("turn done:", done);
  await save("57-turn-final-chat.png", { clip: { x: 1140, y: 0, width: 460, height: 1000 } });
  await save("58-turn-final-full.png");
  const chatText = await page.locator("body").innerText();
  fs.writeFileSync(path.join(OUT, "59-turn-final-text.txt"), chatText.slice(0, 6000));
});

await browser.close();
console.log("batch4 done");
