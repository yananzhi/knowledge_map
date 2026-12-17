/**
 * capture-page.test.ts — S1 端到端验收（里程碑 M1）。
 *
 * 验收目标（主设计 §18.3 S1 通过标准）：
 *  · 对真实 seed 页产出「整页 1 张 + 每容器静态帧 + 交互 filmstrip 素材」
 *  · 每个容器都能拿到**交互前**的代码
 *  · 0 尺寸容器被跳过、纯文字页不报错
 *  · 失败路径（文件不存在）走返回值而非抛异常
 *
 * 全程**不调任何 LLM** —— 这一层可在无模型下完整验收。
 *
 * 注意：本文件不进 smoke manifest（起真实 chromium + 真实页面），按项目约定落 Smoke Slow。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { createHash } from "node:crypto";
import { removeDirWithRetry } from "../../../_test-utils.js";
import { capturePage } from "./capture-page.js";

const TEST_DIR = path.join(process.cwd(), "data-test", "visual-review-capture-page");
const SEED = path.join(
  process.cwd(),
  "seed",
  "nodes",
  "math-number-big-intro-b",
  "math-number-big-intro.html",
);

const sha = (b: Buffer): string => createHash("sha256").update(b).digest("hex");

async function writePage(name: string, html: string): Promise<string> {
  const p = path.join(TEST_DIR, name);
  await fse.outputFile(p, html);
  return p;
}

describe("capture-page（S1 端到端）", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("文件不存在 → ok:false（走返回值，不抛）", async () => {
    const out = await capturePage({ filePath: path.join(TEST_DIR, "nope.html") });
    assert.equal(out.ok, false);
    assert.equal(out.ok === false && out.reason, "file-missing");
  });

  it("纯文字页 → 整页 1 张、0 个容器，不报错（无容器是合法态）", async () => {
    const filePath = await writePage("plain.html", "<!DOCTYPE html><html><body><p>纯文字</p></body></html>");
    const out = await capturePage({ filePath });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.ok(out.ok === true && out.fullPage.length > 0, "整页截图必须非空");
    assert.deepEqual(out.ok === true ? out.targets : [1], [], "无容器应返回空列表");
  });

  it("真实 seed 页面：整页 + 4 个容器的静态帧 + 交互素材齐全", async () => {
    // stubRemoteRequests：种子页拉 jsdelivr CDN，真打外网则 `load` 导航遇 CDN 慢即 15s 超时红。
    // 桩只影响公式字体渲染，本用例断言的是采集完整性（帧数/素材），与公式像素无关。
    const out = await capturePage({ filePath: SEED, frameCount: 2, maxButtons: 2, interactionSettleMs: 250, stubRemoteRequests: true });
    assert.equal(out.ok, true, JSON.stringify(out).slice(0, 400));
    if (!out.ok) return;

    // ① 整页
    assert.ok(out.fullPage.length > 0);

    // ② 4 个容器全部发现
    assert.equal(out.targets.length, 4, `seed 页应有 4 个容器，实际 ${out.targets.length}`);

    // ③ 每个未跳过的容器都要有代码 + 至少 1 帧
    const usable = out.targets.filter((c) => !c.target.skip);
    assert.ok(usable.length >= 4, "本页不应有 0 尺寸容器");
    for (const c of usable) {
      assert.ok(c.code !== null, `容器 ${c.target.id} 必须拿到代码`);
      assert.ok(c.code!.html.includes(`id="${c.target.id}"`), "代码应是该容器自身的子树");
      assert.ok(c.staticFrames.length >= 1, `容器 ${c.target.id} 应至少 1 帧`);
    }

    // ④ 至少一个容器拿到交互素材（实测本页多数是交互驱动型）
    const withSteps = out.targets.filter((c) => c.steps.length > 0);
    assert.ok(withSteps.length >= 1, "应至少有一个容器采到交互步骤");
    const allSteps = withSteps.flatMap((c) => c.steps);
    const stepHashes = new Set(allSteps.map((s) => sha(s.png)));
    assert.ok(stepHashes.size >= 2, "交互步骤的画面应有变化（证明采到了交互驱动的变化）");
  });

  it("【关键】每个容器的代码都是**交互前**抽取的（容器内状态未被点击推进）", async () => {
    const filePath = await writePage(
      "code-before.html",
      `<!DOCTYPE html><html><body>
        <div class="animation-container" id="anim-c" data-viz-intent="计数">
          <span id="v">0</span><button id="b">加一</button>
          <script>document.getElementById('b').onclick=function(){
            var s=document.getElementById('v');
            s.textContent=String(Number(s.textContent)+1); };</script>
        </div>
      </body></html>`,
    );
    const out = await capturePage({ filePath, frameCount: 1, interactionSettleMs: 120, maxButtons: 1 });
    assert.equal(out.ok, true);
    if (!out.ok) return;

    const c = out.targets[0];
    assert.ok(c.steps.length >= 1, "应采到交互步骤");
    assert.match(c.code!.html, />0</, "代码应是交互前的初始态（值为 0）");
    assert.ok(!/>1</.test(c.code!.html), "代码不得是点击后的运行态（值为 1）");
  });

  it("0 尺寸容器被跳过且给出原因（不产出空图）", async () => {
    const filePath = await writePage(
      "zero.html",
      `<!DOCTYPE html><html><head><style>.animation-container{padding:0;margin:0;min-height:0}</style></head><body>
         <div class="animation-container" id="anim-zero" style="width:0;height:0;overflow:hidden"></div>
       </body></html>`,
    );
    const out = await capturePage({ filePath });
    assert.equal(out.ok, true);
    if (!out.ok) return;
    assert.equal(out.targets.length, 1);
    assert.equal(out.targets[0].target.skip, true);
    assert.deepEqual(out.targets[0].staticFrames, [], "跳过的容器不应产出帧");
    assert.equal(out.targets[0].code, null);
  });

  it("网络策略生效：非白名单外链被拦并记录", async () => {
    const filePath = await writePage(
      "net.html",
      `<!DOCTYPE html><html><body>
         <img src="https://evil.example.com/beacon.png" alt="">
         <div class="animation-container" id="anim-a"><span>x</span></div>
       </body></html>`,
    );
    const out = await capturePage({ filePath, frameCount: 1 });
    assert.equal(out.ok, true);
    if (!out.ok) return;
    assert.ok(
      out.blocked.some((b) => b.url.includes("evil.example.com")),
      `应拦下外链，实际 ${JSON.stringify(out.blocked)}`,
    );
  });
});
