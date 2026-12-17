// Recon: load app, dump state, take overview screenshot.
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
page.on("pageerror", (e) => errors.push("pageerror: " + String(e).slice(0, 200)));
page.on("console", (m) => {
  if (m.type() === "error") errors.push("console: " + m.text().slice(0, 200));
});

await page.goto("http://127.0.0.1:5174/", { waitUntil: "networkidle", timeout: 30000 });
await page.waitForTimeout(3000);

const state = await page.evaluate(() => ({
  title: document.title,
  lang: document.documentElement.lang,
  localStorage: Object.keys(localStorage),
  headings: [...document.querySelectorAll("h1,h2")].map((e) => e.textContent?.trim().slice(0, 60)),
  buttons: [...document.querySelectorAll("button")].map((e) => (e.getAttribute("aria-label") || e.textContent || "").trim().slice(0, 40)).filter(Boolean).slice(0, 40),
  svgCount: document.querySelectorAll("svg").length,
  bodyTextLen: document.body.innerText.length,
  bodyTextHead: document.body.innerText.slice(0, 800),
}));
console.log(JSON.stringify(state, null, 2).slice(0, 4000));
await page.screenshot({ path: path.join(OUT, "00-overview.png") });
console.log("saved 00-overview.png, errors:", JSON.stringify(errors.slice(0, 10)));
await browser.close();
