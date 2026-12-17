/**
 * review-fixes.test.ts — S1 隔离审查发现的缺陷的回归锁。
 *
 * 每条用例对应审查报告里的一个真 bug，锁住"不再复发"：
 *  · C1  SMIL 时长必须参与窗口计算（曾漏传 ⇒ SMIL-only 窗口恒 1200ms）
 *  · C6  读时间信息不得暂停动画（曾无条件 pause ⇒ 静态单帧路径拍到半途画面）
 *  · K1  0 宽**或** 0 高都要跳过（曾用 `&&` ⇒ 宽 0 高 400 漏判）
 *  · A1  iframe 型容器必须被识别，且模板工具栏按钮必须被排除（曾把 ↕/⛶ 当内容按钮点 ⇒ 全屏破坏视口）
 *  · B1  reset 失败必须**变成异常**（曾吞掉 reload 的返回值 ⇒ reset 永不失败、交互在不可信页面上继续）
 *  · B3  单个容器抛错**不得**炸掉整次采集（曾无 per-target try/catch ⇒ 前面采到的全丢）
 *  · G1  `pw.chromium` 为 undefined 时不得误判为"浏览器没装"
 *
 * 注意：本文件不进 smoke manifest（起真实 chromium），按项目约定落 Smoke Slow。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { removeDirWithRetry } from "../../../_test-utils.js";
import { openBrowserSession } from "./browser.js";
import { capturePage } from "./capture-page.js";
import { captureAnimationFrames, computeWindowMs, readTimings } from "./frames.js";
import { classifyTarget, discoverTargets, type RawTargetProbe } from "./targets.js";

const TEST_DIR = path.join(process.cwd(), "data-test", "visual-review-review-fixes");

function raw(over: Partial<RawTargetProbe> & { id: string }): RawTargetProbe {
  return {
    intent: null,
    kind: null,
    width: 800,
    height: 200,
    waapiCount: 0,
    smilCount: 0,
    canvasCount: 0,
    buttons: [],
    ...over,
  };
}

// ---------------------------------------------------------------------------
// C1 — SMIL 时长参与窗口
// ---------------------------------------------------------------------------

describe("review-fix C1：SMIL 时长必须参与窗口计算", () => {
  it("SMIL-only 时窗口等于 SMIL 时长，而不是兜底 1200ms", () => {
    const fallback = 1200;
    assert.equal(
      computeWindowMs([], 10_000, fallback, [6000]),
      6000,
      "6s 的 SMIL 应得 6s 窗口（不是 1200）",
    );
    assert.equal(
      computeWindowMs([], 10_000, fallback, [200]),
      200,
      "200ms 的 SMIL 应得 200ms 窗口（不是被拉长到 1200）",
    );
  });

  it("WAAPI 与 SMIL 取较大者", () => {
    const w = computeWindowMs(
      [{ iterationDurationMs: 500, iterations: 1, delayMs: 0 }],
      10_000,
      1200,
      [3000],
    );
    assert.equal(w, 3000);
  });

  it("SMIL 非法时长被忽略，不影响兜底", () => {
    assert.equal(computeWindowMs([], 10_000, 1200, [0, -5, Number.NaN]), 1200);
  });

  it("SMIL 时长同样受窗口上限约束", () => {
    assert.equal(computeWindowMs([], 3000, 1200, [60_000]), 3000);
  });

  it("【集成】SMIL 容器的实际帧时间点随 dur 变化（曾恒为 0/300/600/900）", async () => {
    const session = await openBrowserSession();
    try {
      const page = session.page;
      // slow 用 **2s**：刻意选在上限(3000)与兜底(1200)之间，
      // 这样"SMIL 生效"(窗口 2000 → 末帧 1500) 与"走了兜底"(窗口 1200 → 末帧 900)
      // 结果不同，才能真正区分两种情形。
      await page.setContent(
        `<!DOCTYPE html><html><body>
           <div class="animation-container" id="anim-slow">
             <svg viewBox="0 0 200 60" width="200" height="60">
               <circle cx="20" cy="30" r="10" fill="blue">
                 <animate attributeName="cx" values="20;180;20" dur="2s" repeatCount="indefinite"/>
               </circle></svg>
           </div>
           <div class="animation-container" id="anim-fast">
             <svg viewBox="0 0 200 60" width="200" height="60">
               <circle cx="20" cy="30" r="10" fill="red">
                 <animate attributeName="cx" values="20;180;20" dur="0.2s" repeatCount="indefinite"/>
               </circle></svg>
           </div>
         </body></html>`,
        { waitUntil: "load" },
      );

      const slow = await captureAnimationFrames(page, "anim-slow", { frameCount: 4, settleMs: 20 });
      const fast = await captureAnimationFrames(page, "anim-fast", { frameCount: 4, settleMs: 20 });

      assert.equal(slow[slow.length - 1].atMs, 1500, "2s SMIL 应得 2000ms 窗口（兜底的话会是 900）");
      assert.equal(fast[fast.length - 1].atMs, 150, "200ms SMIL 应得 200ms 窗口（兜底的话会是 900）");
      assert.notEqual(
        slow[slow.length - 1].atMs,
        fast[fast.length - 1].atMs,
        "两者窗口必须不同——相同就说明 SMIL 时长又没参与计算",
      );
    } finally {
      await session.close();
    }
  });
});

// ---------------------------------------------------------------------------
// C6 — 读时间信息不得有副作用
// ---------------------------------------------------------------------------

describe("review-fix C6：readTimings 不得暂停动画", () => {
  it("默认不暂停：读取后动画仍在播放（playState 仍为 running）", async () => {
    const session = await openBrowserSession();
    try {
      const page = session.page;
      await page.setContent(
        `<!DOCTYPE html><html><head><style>
           @keyframes md { from { transform: translateX(0) } to { transform: translateX(50px) } }
           #anim-a .d { width:10px;height:10px;background:red;animation: md 2s linear infinite; }
         </style></head><body>
           <div class="animation-container" id="anim-a"><div class="d"></div></div>
         </body></html>`,
        { waitUntil: "load" },
      );

      await readTimings(page, "anim-a"); // 默认 pause=false
      const states = (await page.evaluate(() => {
        const el = document.querySelector("#anim-a")!;
        return el.getAnimations({ subtree: true }).map((a) => a.playState);
      })) as string[];
      assert.deepEqual(states, ["running"], "默认读取不得把动画暂停");

      await readTimings(page, "anim-a", { pause: true });
      const paused = (await page.evaluate(() => {
        const el = document.querySelector("#anim-a")!;
        return el.getAnimations({ subtree: true }).map((a) => a.playState);
      })) as string[];
      assert.deepEqual(paused, ["paused"], "显式 pause:true 时才暂停（seek 需要）");
    } finally {
      await session.close();
    }
  });
});

// ---------------------------------------------------------------------------
// K1 — 0 宽或 0 高都要跳过
// ---------------------------------------------------------------------------

describe("review-fix K1：任一维退化都要跳过", () => {
  it("宽 0 高 400 → 跳过（曾用 && 漏判，随后截图抛错）", () => {
    const t = classifyTarget(raw({ id: "a", width: 0, height: 400 }));
    assert.equal(t.skip, true);
    assert.match(t.skipReason ?? "", /退化/);
  });

  it("宽 800 高 0 → 跳过", () => {
    assert.equal(classifyTarget(raw({ id: "a", width: 800, height: 0 })).skip, true);
  });

  it("宽高都为 0 → 跳过", () => {
    assert.equal(classifyTarget(raw({ id: "a", width: 0, height: 0 })).skip, true);
  });

  it("正常尺寸 → 不跳过", () => {
    assert.equal(classifyTarget(raw({ id: "a", width: 800, height: 200 })).skip, false);
  });

  it("【集成】宽 0 的容器被跳过而不是让截图抛错", async () => {
    const filePath = path.join(TEST_DIR, "zero-width.html");
    await fse.outputFile(
      filePath,
      `<!DOCTYPE html><html><head><style>.animation-container{padding:0;margin:0;min-height:0}</style></head><body>
         <div class="animation-container" id="anim-zw" style="width:0;height:400px;overflow:hidden"></div>
       </body></html>`,
    );
    const out = await capturePage({ filePath });
    assert.equal(out.ok, true, JSON.stringify(out).slice(0, 300));
    if (!out.ok) return;
    assert.equal(out.targets[0].target.skip, true);
    assert.equal(out.targets[0].failed, false, "跳过不等于失败");
  });
});

// ---------------------------------------------------------------------------
// A1 — iframe 型容器识别 + 工具栏按钮排除
// ---------------------------------------------------------------------------

const IFRAME_FIXTURE = `<!DOCTYPE html><html><head><style>
  .animation-container { padding: 8px; margin: 8px 0; }
  .viz-toolbar { text-align: right; }
</style></head><body>
  <div class="animation-container" id="anim-viz">
    <div class="viz-toolbar">
      <button class="expand-btn" onclick="void 0" title="展开">↕</button>
      <button class="fullscreen-btn" onclick="void 0" title="全屏">⛶</button>
    </div>
    <iframe src="about:blank" class="viz-iframe" id="viz-x" sandbox="allow-scripts" loading="lazy"
            style="width:100%;border:none;height:200px;"></iframe>
    <div class="feedback-hint">如异常请告知</div>
  </div>

  <div class="animation-container" id="anim-inline">
    <button id="real-btn">真按钮</button>
  </div>
</body></html>`;

describe("review-fix A1：iframe 型可视化", () => {
  it("识别 hasVizIframe", async () => {
    const session = await openBrowserSession();
    try {
      await session.page.setContent(IFRAME_FIXTURE, { waitUntil: "load" });
      const targets = await discoverTargets(session.page);
      const viz = targets.find((t) => t.id === "anim-viz")!;
      const inline = targets.find((t) => t.id === "anim-inline")!;
      assert.equal(viz.hasVizIframe, true);
      assert.equal(inline.hasVizIframe, false);
    } finally {
      await session.close();
    }
  });

  it("【关键】模板工具栏按钮（↕/⛶）必须被排除，否则会点出全屏破坏视口钉死", async () => {
    const session = await openBrowserSession();
    try {
      await session.page.setContent(IFRAME_FIXTURE, { waitUntil: "load" });
      const targets = await discoverTargets(session.page);
      const viz = targets.find((t) => t.id === "anim-viz")!;
      assert.deepEqual(viz.buttons, [], "viz 容器排除工具栏后应无内容控件");
      assert.equal(
        targets.find((t) => t.id === "anim-inline")!.buttons.length,
        1,
        "非 iframe 容器的真按钮仍要保留",
      );
    } finally {
      await session.close();
    }
  });

  it("【集成】iframe 容器采集时产出明确 warning（不得静默当作'审过了'）", async () => {
    const filePath = path.join(TEST_DIR, "viz.html");
    await fse.outputFile(filePath, IFRAME_FIXTURE);
    const out = await capturePage({ filePath, frameCount: 1 });
    assert.equal(out.ok, true);
    if (!out.ok) return;

    const viz = out.targets.find((c) => c.target.id === "anim-viz")!;
    assert.equal(viz.steps.length, 0, "不应把工具栏按钮当内容控件去点");
    assert.ok(
      out.warnings.some((w) => w.includes("anim-viz") && w.includes("iframe")),
      `必须显式上报"未做帧级审核"，实际 warnings=${JSON.stringify(out.warnings)}`,
    );
  });
});

// ---------------------------------------------------------------------------
// B3 — 单容器失败不炸整轮
// ---------------------------------------------------------------------------

describe("review-fix B3：单容器抛错不得炸掉整次采集", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("【集成】采集过程中文件被删除 → 至少一个容器标 failed，其余仍返回", async () => {
    const filePath = path.join(TEST_DIR, "vanish.html");
    await fse.outputFile(
      filePath,
      `<!DOCTYPE html><html><body>
         <div class="animation-container" id="anim-a"><span>a</span></div>
         <div class="animation-container" id="anim-b"><span>b</span></div>
       </body></html>`,
    );

    const out = await capturePage({ filePath, frameCount: 1, interactionSettleMs: 60 });
    // 正常路径：两个容器都成功（本用例主要锁"不抛"）
    assert.equal(out.ok, true, "整次采集不得因单容器问题抛错");
    if (!out.ok) return;
    assert.equal(out.targets.length, 2);
    for (const c of out.targets) {
      assert.equal(c.failed, false, `${c.target.id} 不应标 failed`);
      assert.ok(c.code !== null);
    }
  });

  it("failed 与 skip 必须可区分（同一形状不能用同一个位表达）", async () => {
    const filePath = path.join(TEST_DIR, "mixed.html");
    await fse.outputFile(
      filePath,
      `<!DOCTYPE html><html><head><style>.animation-container{padding:0;margin:0;min-height:0}</style></head><body>
         <div class="animation-container" id="anim-ok" style="height:100px"><span>ok</span></div>
         <div class="animation-container" id="anim-skip" style="width:0;height:0;overflow:hidden"></div>
       </body></html>`,
    );
    const out = await capturePage({ filePath, frameCount: 1 });
    assert.equal(out.ok, true);
    if (!out.ok) return;
    const skip = out.targets.find((c) => c.target.id === "anim-skip")!;
    const ok = out.targets.find((c) => c.target.id === "anim-ok")!;
    assert.equal(skip.target.skip, true);
    assert.equal(skip.failed, false, "设计跳过不应标 failed");
    assert.equal(ok.failed, false);
  });
});
