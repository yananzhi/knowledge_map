// Batch7: keyboard-driven search-open (Enter select) for intro/quiz/wrongbook + tabstrip dump.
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

async function openFirst(keyword) {
  await page.keyboard.press("Control+k");
  await page.waitForTimeout(1000);
  await page.getByPlaceholder(/搜索节点或内容/).fill(keyword);
  await page.waitForTimeout(1500);
  await page.keyboard.press("Enter");
  await page.waitForTimeout(2500);
}

await safe("80-intro", async () => {
  await openFirst("大数的认识介绍");
  await save("80-page-intro.png", { clip: { x: 330, y: 40, width: 810, height: 800 } });
});

await safe("81-quiz", async () => {
  await openFirst("全面测验");
  await save("81-quiz-page.png", { clip: { x: 330, y: 40, width: 810, height: 700 } });
});

await safe("82-wb", async () => {
  await openFirst("错题本");
  await save("82-wrongbook.png", { clip: { x: 330, y: 40, width: 810, height: 700 } });
});

await safe("83-tabstrip", async () => {
  const dump = await page.evaluate(() => {
    const top = document.elementFromPoint(600, 20);
    const chain = [];
    let el = top;
    for (let i = 0; i < 6 && el; i++) {
      chain.push(el.tagName + "." + (el.className?.baseVal ?? el.className ?? "").toString().slice(0, 80));
      el = el.parentElement;
    }
    const strip = document.body.innerHTML.slice(0, 0);
    return { chain };
  });
  console.log(JSON.stringify(dump));
  await save("83-tabstrip.png", { clip: { x: 60, y: 0, width: 1080, height: 70 } });
});

await browser.close();
console.log("batch7 done");
