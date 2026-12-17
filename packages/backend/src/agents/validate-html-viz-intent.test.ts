/**
 * validate-html-viz-intent.test.ts — S6.3：`data-viz-intent` 的**条件阻断**校验。
 *
 * 用户决策（三项）：
 *  1. 要**可程序发现**（模型忘了写不能没人知道）
 *  2. **阻断**（不是只提醒 —— 只提醒会被忽略，是唯一可靠驱动）
 *  3. **按 `visual_review_mode` 条件化**（off 档不要求，否则误伤关掉功能的用户）
 *
 * 注意：本文件起真实 chromium，**不进 smoke manifest**（按项目约定落 Smoke Slow）。
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { removeDirWithRetry } from "../_test-utils.js";
import { validateHtmlWithPlaywright } from "./validate-html.js";

const TEST_DIR = path.join(process.cwd(), "data-test", "validate-html-viz-intent");

/** 造一个页面：`containers` 里每项是 `data-viz-intent` 的值（null = 不写该属性）。 */
function page(containers: (string | null)[]): string {
  const body = containers
    .map((intent, i) => {
      const attr = intent === null ? "" : ` data-viz-intent="${intent}"`;
      return `<div class="animation-container" id="anim-${i}"${attr}><div class="anim-scene"><span>x</span></div></div>`;
    })
    .join("\n");
  return `<!DOCTYPE html><html><head><style>
    .animation-container { padding: 8px; min-height: 60px; }
  </style></head><body>${body}</body></html>`;
}

async function write(name: string, html: string): Promise<string> {
  const p = path.join(TEST_DIR, name);
  await fse.outputFile(p, html);
  return p;
}

describe("S6.3 / data-viz-intent 条件阻断", () => {
  before(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
  });
  after(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("【默认不要求】不传 opts ⇒ 缺属性也通过（不误伤既存页面）", async () => {
    const p = await write("no-opt.html", page([null]));
    const r = await validateHtmlWithPlaywright(p);
    assert.equal(r.passed, true, `不该失败：${JSON.stringify(r.domErrors)}`);
  });

  it("【显式 false】同样不要求", async () => {
    const p = await write("false.html", page([null]));
    const r = await validateHtmlWithPlaywright(p, { requireVizIntent: false });
    assert.equal(r.passed, true);
  });

  it("【核心·阻断】requireVizIntent:true + 缺属性 ⇒ **passed=false** 且给出可执行提示", async () => {
    const p = await write("required-missing.html", page([null]));
    const r = await validateHtmlWithPlaywright(p, { requireVizIntent: true });
    assert.equal(r.passed, false, "用户决策：阻断，不是提醒");
    const joined = r.domErrors.join("\n");
    assert.match(joined, /anim-0/, "要指出是哪个容器");
    assert.match(joined, /data-viz-intent/, "要说清缺什么");
    assert.match(joined, /判据|看懂什么/, "要说清为什么（否则模型容易当装饰跳过）");
  });

  it("【核心】写了属性 ⇒ 即使要求也通过", async () => {
    const p = await write("required-ok.html", page(["这张图展示分数的大小关系"]));
    const r = await validateHtmlWithPlaywright(p, { requireVizIntent: true });
    assert.equal(r.passed, true, `不该失败：${JSON.stringify(r.domErrors)}`);
  });

  it("【边界】全空白属性视同缺失（不能靠空格糊弄）", async () => {
    const p = await write("blank.html", page(["   "]));
    const r = await validateHtmlWithPlaywright(p, { requireVizIntent: true });
    assert.equal(r.passed, false);
  });

  it("【边界】多容器：只报缺的那些", async () => {
    const p = await write("mixed.html", page(["有声明", null, "也有声明"]));
    const r = await validateHtmlWithPlaywright(p, { requireVizIntent: true });
    assert.equal(r.passed, false);
    const joined = r.domErrors.join("\n");
    assert.match(joined, /anim-1/);
    assert.ok(!joined.includes("anim-0"), "有声明的容器不该被报");
    assert.ok(!joined.includes("anim-2"), "有声明的容器不该被报");
  });

  it("【边界】空容器不重复报（zero-size 已经报过，不该再报缺声明）", async () => {
    // 空容器：无子元素 ⇒ 上面那条 zero-size 负责；本条不该也来插一脚
    const html = `<!DOCTYPE html><html><head><style>.animation-container{padding:0;margin:0;min-height:0}</style></head><body>
      <div class="animation-container" id="anim-empty" style="width:0;height:0;overflow:hidden"></div>
    </body></html>`;
    const p = await write("empty.html", html);
    const r = await validateHtmlWithPlaywright(p, { requireVizIntent: true });
    assert.equal(r.passed, false, "零尺寸本身就该失败");
    const joined = r.domErrors.join("\n");
    assert.match(joined, /zero size/, "应报零尺寸");
    assert.ok(!joined.includes("data-viz-intent"), "空容器不该再报缺声明（避免重复噪声）");
  });

  it("【边界】页面没有容器 ⇒ 不因本项失败（纯文字页是合法态）", async () => {
    const p = await write("no-container.html", "<!DOCTYPE html><html><body><p>纯文字</p></body></html>");
    const r = await validateHtmlWithPlaywright(p, { requireVizIntent: true });
    assert.equal(r.passed, true, `无容器不该被本项判失败：${JSON.stringify(r.domErrors)}`);
  });
});
