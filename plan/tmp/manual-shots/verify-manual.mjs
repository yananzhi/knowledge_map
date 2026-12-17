// Phase6: verify manual chapters render, images load, sizes fit container.
import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, "verify");
fs.mkdirSync(OUT, { recursive: true });

const LANGS = ["zh-CN", "zh-TW", "en-US"];
const PAGES = ["quick-start", "chat-guide", "map-guide", "page-guide", "learning-plan",
  "batch-tasks", "user-profile", "skill-manage", "dep-graph", "settings-guide",
  "import-export", "history-guide", "mobile-guide", "faq"];

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1000, height: 900 } });
const problems = [];

for (const lang of LANGS) {
  // index nav check
  await page.goto(`http://127.0.0.1:5174/manual/${lang}/index.html`, { waitUntil: "networkidle" });
  await page.waitForTimeout(600);
  const navCount = await page.locator(".manual-nav-item[data-page]").count();
  console.log(`${lang}/index nav items: ${navCount}`);
  if (navCount !== 16) problems.push(`${lang}/index: nav=${navCount}, want 16`);
  await page.screenshot({ path: path.join(OUT, `${lang}-index.png`) });

  for (const pg of PAGES) {
    const url = `http://127.0.0.1:5174/manual/${lang}/${pg}.html`;
    const resp = await page.goto(url, { waitUntil: "networkidle" });
    if (!resp || resp.status() !== 200) {
      problems.push(`${lang}/${pg}: HTTP ${resp?.status()}`);
      continue;
    }
    await page.waitForTimeout(400);
    const imgs = await page.evaluate(() => [...document.querySelectorAll("img")].map((img) => ({
      src: img.getAttribute("src"),
      ok: img.complete && img.naturalWidth > 0,
      natW: img.naturalWidth,
      natH: img.naturalHeight,
      dispW: Math.round(img.getBoundingClientRect().width),
    })));
    for (const im of imgs) {
      if (!im.ok) problems.push(`${lang}/${pg}: BROKEN ${im.src}`);
      else if (im.dispW > 760) problems.push(`${lang}/${pg}: OVERFLOW ${im.src} dispW=${im.dispW}`);
      else if (im.dispW > im.natW * 1.1) problems.push(`${lang}/${pg}: UPSCALE-BLUR ${im.src} disp=${im.dispW} nat=${im.natW}`);
    }
    console.log(`${lang}/${pg}: ${imgs.length} imgs ok`);
    await page.screenshot({ path: path.join(OUT, `${lang}-${pg}.png`), fullPage: true });
  }
}
console.log("PROBLEMS:", problems.length ? "\n" + problems.join("\n") : "none");
await browser.close();
if (problems.length > 0) process.exitCode = 2;
