// Explore UI: dump all interactive elements to find selectors for
// settings / history / delete-node / export-node / import-node.
//
// Run: node plan/tmp/electron-e2e-explore/explore-ui.mjs

import { chromium } from "playwright";
import { spawn, execSync } from "node:child_process";
import path from "node:path";
import fs from "node:fs";
import http from "node:http";

const PROJECT_ROOT = path.resolve(import.meta.dirname, "../../..");
const EXE = path.join(PROJECT_ROOT, "dist-electron/win-unpacked/KnowledgeWorld.exe");
const DATA_DIR = path.join(PROJECT_ROOT, "plan/tmp/electron-e2e-explore/data-explore");
fs.mkdirSync(DATA_DIR, { recursive: true });
const CDP_PORT = 9260;
const cleanEnv = { ...process.env }; delete cleanEnv.ELECTRON_RUN_AS_NODE;

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function waitForCdp(port, timeoutMs = 60000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    function attempt() {
      const req = http.get(`http://127.0.0.1:${port}/json/version`, (res) => { let b=""; res.on("data",c=>b+=c); res.on("end",()=>{try{resolve(JSON.parse(b))}catch{resolve(b)}}); });
      req.on("error", () => { if (Date.now()-start>timeoutMs) reject(new Error("CDP timeout")); else setTimeout(attempt, 400); });
      req.setTimeout(2000, () => { req.destroy(); setTimeout(attempt, 400); });
    }
    attempt();
  });
}

let exeProc, browser;
try {
  exeProc = spawn(EXE, [`--remote-debugging-port=${CDP_PORT}`], { env: { ...cleanEnv, DATA_DIR }, stdio: ["ignore","pipe","pipe"] });
  exeProc.stderr.on("data", () => {}); // silence
  await waitForCdp(CDP_PORT);
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`);
  let pages = []; let waited = 0;
  while (pages.length === 0 && waited < 30000) { await sleep(500); waited += 500; pages = browser.contexts().flatMap(c=>c.pages()); }
  const page = pages[0];
  await sleep(5000); // render

  console.log("\n========= ALL BUTTONS WITH title =========");
  const titled = await page.evaluate(() => {
    return [...document.querySelectorAll("button[title], a[title]")].map(b => ({
      title: b.getAttribute("title"),
      tag: b.tagName.toLowerCase(),
      text: (b.textContent || "").trim().slice(0, 40),
    }));
  });
  for (const b of titled) console.log(`  [${b.tag}] title="${b.title}" text="${b.text}"`);

  console.log("\n========= NODES WITH data-node-id =========");
  const nodes = await page.evaluate(() => {
    return [...document.querySelectorAll("[data-node-id]")].map(n => ({
      id: n.getAttribute("data-node-id"),
      tag: n.tagName.toLowerCase(),
    })).slice(0, 10);
  });
  for (const n of nodes) console.log(`  <${n.tag} data-node-id="${n.id}">`);

  console.log("\n========= TEXT containing 导出/删除/删除节点/导出节点 =========");
  const matches = await page.evaluate(() => {
    const results = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node; const keywords = ["导出", "删除", "导出节点", "删除节点", "export", "delete"];
    while (node = walker.nextNode()) {
      const t = node.textContent || "";
      for (const k of keywords) {
        if (t.includes(k)) {
          const el = node.parentElement;
          results.push({ keyword: k, text: t.trim().slice(0, 60), tag: el?.tagName?.toLowerCase(), title: el?.getAttribute("title"), className: el?.className?.toString?.()?.slice(0,40) });
          break;
        }
      }
    }
    return results;
  });
  for (const m of matches) console.log(`  keyword="${m.keyword}" text="${m.text}" <${m.tag}> title="${m.title}" class="${m.className}"`);

  console.log("\n========= TAB BAR / PAGE TABS =========");
  const tabs = await page.evaluate(() => {
    return [...document.querySelectorAll("[class*=tab i], [role=tab], [data-tab]")].slice(0,20).map(t => ({
      tag: t.tagName.toLowerCase(), text:(t.textContent||"").trim().slice(0,30), cls:t.className?.toString?.()?.slice(0,60)
    }));
  });
  for (const t of tabs) console.log(`  <${t.tag}> text="${t.text}" class="${t.cls}"`);

  // Try clicking settings to see what appears
  console.log("\n========= CLICK SETTINGS, dump modal =========");
  await page.click('button[title="设置"]').catch(e => console.log("  settings click failed:", e.message));
  await sleep(1500);
  const settingsText = await page.evaluate(() => document.body.innerText.slice(0, 800));
  console.log("  after settings click, body (800 chars):\n" + settingsText);
  await page.screenshot({ path: path.join(PROJECT_ROOT, "plan/tmp/electron-e2e-explore/shots/explore-settings.png") }).catch(()=>{});
  // close modal (Esc)
  await page.keyboard.press("Escape").catch(()=>{}); await sleep(500);

  console.log("\n========= CLICK HISTORY =========");
  await page.click('button[title="历史管理"]').catch(e => console.log("  history click failed:", e.message));
  await sleep(1500);
  const histText = await page.evaluate(() => document.body.innerText.slice(0, 800));
  console.log("  after history click, body (800 chars):\n" + histText);
  await page.screenshot({ path: path.join(PROJECT_ROOT, "plan/tmp/electron-e2e-explore/shots/explore-history.png") }).catch(()=>{});
  await page.keyboard.press("Escape").catch(()=>{}); await sleep(500);

  console.log("\n[explore] DONE");
  process.exitCode = 0;
} catch (err) {
  console.error("[explore] FAILED:", err?.message ?? err);
  if (err?.stack) console.error(err.stack);
  process.exitCode = 1;
} finally {
  try { if (browser) await browser.close(); } catch {}
  if (exeProc) { try { exeProc.kill(); } catch {} }
  try { execSync('taskkill /im KnowledgeWorld.exe /F', { stdio: "ignore" }); } catch {}
}
