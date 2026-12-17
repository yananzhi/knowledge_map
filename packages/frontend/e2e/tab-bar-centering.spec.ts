import { test, expect } from "@playwright/test";
import path from "node:path";
import fse from "fs-extra";
import { resolveUserDataDir } from "./e2e-data-paths.js";

/**
 * tab-bar-centering.spec.ts — TabBar 标签文字的垂直居中守卫（真实浏览器子像素测量）。
 *
 * 为什么用真实浏览器：jsdom 没有布局引擎，`getBoundingClientRect` 恒为 0，
 * 「字形是否居中」这类断言只能在真浏览器里量（Range API 量的是字形盒，而非行盒）。
 *
 * 历史（2026-10-10 重写）：
 *   老版本有两处与代码/数据脱节，长期红且没人发现（`npm test:e2e` 曾因缺 `run`
 *   而空转）：
 *   1) 用 `bar.querySelectorAll(":scope > div")` 把 `[data-testid="tab-bar"]` 的
 *      **每个直接子 div** 都当 tab 取 `spans[0]`。TabBar 桌面态在这层还有内层滚动
 *      容器和 `[data-testid="tab-bar-actions"]`，它们的 `spans[0]` 是 undefined，
 *      于是 `textSpan.childNodes[0]` 抛 `Cannot read properties of undefined`。
 *      现在改用稳定锚点 `[data-testid="tab-item"]`（见 TabBar.tsx）。
 *   2) 靠点 dev seed 里的 `math-qe-basics` 开第二个 tab；那份 seed 早已漂移掉，
 *      点击是空操作 → 永远只有 1 个 tab。现在本用例**自带 fixture**：在专用用户下
 *      建一个「带页」叶子节点，点它稳定开出第二个 tab（即带关闭按钮的那个）。
 *
 * Preconditions: 后端 3001 已起（beforeAll 直接调后端 API 建 fixture）；前端 5173
 * 由 playwright webServer 拉起。
 */

const USER = "e2etabbar";
const BACKEND_PORT = process.env.BACKEND_PORT ?? "3001";
const MAP_API = `http://127.0.0.1:${BACKEND_PORT}/api/map/${USER}`;
const PAGE_NODE = "tabbar-page";

/** 建一个可开页的叶子节点（幂等：已存在则忽略）。 */
async function ensurePageNode(): Promise<void> {
  // 先 GET 一次：触发后端为该用户首次 seed（root → 各学科），否则 parentId=math 不存在。
  const seed = await fetch(MAP_API);
  if (!seed.ok) throw new Error(`GET map failed: ${seed.status}`);

  const res = await fetch(`${MAP_API}/nodes`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ parentId: "math", node: { id: PAGE_NODE, label: "标签栏测量页" } }),
  });
  // 409/400 = 已存在，重复跑时容忍
  if (!res.ok && res.status !== 409 && res.status !== 400) {
    throw new Error(`create node ${PAGE_NODE} failed: ${res.status}`);
  }

  // 落一个 html 文件，并把它**登记进 node.json**——只把文件写到磁盘不够：
  // 节点的 pages 由 node.json 的 html_files / primary_html_file 决定，
  // 不登记就仍是「无页节点」，点击不会开出 preview tab（实测踩过）。
  const dir = path.join(resolveUserDataDir(USER), "nodes", PAGE_NODE);
  await fse.ensureDir(dir);
  await fse.writeFile(path.join(dir, `${PAGE_NODE}.html`), "<h1>标签栏测量页</h1>", "utf-8");

  const nodeJsonPath = path.join(dir, "node.json");
  const nodeJson = (await fse.readJson(nodeJsonPath)) as {
    html_files?: string[];
    primary_html_file?: string | null;
  };
  nodeJson.html_files = [`${PAGE_NODE}.html`];
  nodeJson.primary_html_file = `${PAGE_NODE}.html`;
  await fse.writeJson(nodeJsonPath, nodeJson, { spaces: 2 });
}

test.beforeAll(async () => {
  await ensurePageNode();
});

test("tab glyph is vertically centered in TabBar", async ({ page }) => {
  await page.goto(`/?user=${USER}`);
  await page.waitForSelector('[data-testid="tab-bar"]', { timeout: 20000 });

  // 开第二个 tab：点击带页节点的「📄 页面指示器」→ 打开 preview tab
  // （带关闭按钮的那一个）。注意：点节点本体只会选中（见 jsdom 用例
  // "clicking node body does NOT fire onNodePageOpen"），只有点 📄 才开页。
  // 先断言指示器真的渲染出来了，避免静默 no-op。
  const indicator = page.locator(`svg g[data-node-id="${PAGE_NODE}"] .page-indicator-hit`);
  await indicator.waitFor({ state: "visible", timeout: 20000 });
  await indicator.click();
  await expect(page.locator('[data-testid="tab-item"]')).toHaveCount(2, { timeout: 20000 });

  // Use evaluate for sub-pixel precision via getBoundingClientRect + Range API
  const result = await page.locator("[data-testid='tab-bar']").evaluate((bar) => {
    const barRect = bar.getBoundingClientRect();
    const tabDivs = Array.from(bar.querySelectorAll('[data-testid="tab-item"]'));

    return tabDivs.map((tabDiv, i) => {
      // 只取**直接子** span：title span 是第 1 个；关闭按钮 span 是第 2 个
      // （needsRefresh 的圆点是嵌在 title span 里的，用 :scope > 排除掉）。
      const spans = tabDiv.querySelectorAll(":scope > span");
      const textSpan = spans[0] as HTMLElement | undefined;
      const closeSpan = spans[1] as HTMLElement | undefined;

      // 量整段文本的字形盒（老代码取 childNodes[0]，空文本节点时会 undefined 崩）
      const range = document.createRange();
      range.selectNodeContents(textSpan as HTMLElement);
      const glyphRect = range.getBoundingClientRect();

      const glyphTop = glyphRect.y - barRect.y;
      const glyphBottom = (barRect.y + barRect.height) - (glyphRect.y + glyphRect.height);

      let closeOffset: number | null = null;
      if (closeSpan) {
        const closeRect = closeSpan.getBoundingClientRect();
        const closeTop = closeRect.y - barRect.y;
        const closeBottom = (barRect.y + barRect.height) - (closeRect.y + closeRect.height);
        closeOffset = Math.abs(closeTop - closeBottom);
      }

      return {
        tab: i,
        text: textSpan?.textContent ?? "",
        glyphTop,
        glyphBottom,
        glyphOffset: Math.abs(glyphTop - glyphBottom),
        closeOffset,
      };
    });
  });

  // 每个 tab 都必须真的量到了（防「选择器失配 → 空数组 → 断言空转」这种假绿）
  expect(result.length).toBe(2);
  for (const m of result) {
    expect(m.text.trim().length).toBeGreaterThan(0);
    expect(m.glyphOffset).toBeLessThan(2);
    if (m.closeOffset !== null) {
      expect(m.closeOffset).toBeLessThan(2);
    }
  }
  // 至少一个 tab 带关闭按钮，否则 closeOffset 分支从未被覆盖
  expect(result.some((m) => m.closeOffset !== null)).toBe(true);
});
