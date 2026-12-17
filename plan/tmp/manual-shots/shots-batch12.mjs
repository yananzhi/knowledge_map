// Batch12: inject wrongbook tab via localStorage, screenshot viewer.
import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, "out");

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
await page.goto("http://127.0.0.1:5174/", { waitUntil: "networkidle", timeout: 30000 });
await page.waitForTimeout(2000);

const before = await page.evaluate(() => ({
  tabs: localStorage.getItem("knowledge-world:ui:default:tabs"),
  active: localStorage.getItem("knowledge-world:ui:default:activeTabId"),
}));
console.log("tabs before:", (before.tabs || "").slice(0, 600));
console.log("active before:", before.active);

await page.evaluate(() => {
  const raw = localStorage.getItem("knowledge-world:ui:default:tabs");
  let tabs = [];
  try {
    tabs = JSON.parse(raw || "[]");
  } catch {}
  if (!tabs.find((t) => t.type === "wrongbook" && t.wrongbookNodeId === "math-number-big-b-wrongbook")) {
    tabs.push({
      id: "wrongbook-math-number-big-b-wrongbook",
      type: "wrongbook",
      title: "大数的认识错题本",
      wrongbookNodeId: "math-number-big-b-wrongbook",
    });
  }
  localStorage.setItem("knowledge-world:ui:default:tabs", JSON.stringify(tabs));
  localStorage.setItem("knowledge-world:ui:default:activeTabId", "wrongbook-math-number-big-b-wrongbook");
});
await page.reload({ waitUntil: "networkidle" });
await page.waitForTimeout(3000);
const p = path.join(OUT, "116-wrongbook.png");
await page.screenshot({ path: p, clip: { x: 180, y: 40, width: 960, height: 700 } });
console.log(`saved 116-wrongbook.png ${Math.round(fs.statSync(p).size / 1024)}KB`);
const full = path.join(OUT, "117-wb-full.png");
await page.screenshot({ path: full });
console.log(`saved 117-wb-full.png ${Math.round(fs.statSync(full).size / 1024)}KB`);
await browser.close();
console.log("batch12 done");
