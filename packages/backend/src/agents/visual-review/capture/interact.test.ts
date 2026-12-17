/**
 * interact.test.ts — S1.6 交互动画采集。
 *
 * 覆盖正交维度 D6（6 个取值）+ 高危边界：
 *  · 无按钮 → 空结果（不是错误）
 *  · 1 个 / 多个按钮 → 各点一次、逐步截图
 *  · 幂等按钮（点了不变）→ 合法结果，不报错
 *  · **点击触发导航 / 抛异常 → 容错继续**，不炸整轮
 *  · `reset` 在每次点击前被调用（防状态污染）
 *  · 超过 `maxButtons` 的按钮计入 `skippedCount`（不静默丢弃）
 *  · 无 id 按钮**必须用 index 消歧**（否则永远只点到第一个）—— 对应 targets 的 `:is()` 作用域修复
 *
 * 注意：本文件不进 smoke manifest（起真实 chromium），按项目约定落 Smoke Slow。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { captureInteractionSteps, emptyCapture } from "./interact.js";
import { discoverTargets, type TargetButton } from "./targets.js";
import { openBrowserSession } from "./browser.js";

const sha = (b: Buffer): string => createHash("sha256").update(b).digest("hex");

const FIXTURE = `<!DOCTYPE html><html><head><style>
  .animation-container { padding: 8px; margin: 8px 0; border: 1px solid #ccc; }
</style></head><body>
  <div class="animation-container" id="anim-counter">
    <span id="val">0</span>
    <button id="inc">加一</button>
    <button id="reset">重置</button>
  </div>

  <div class="animation-container" id="anim-two-noid">
    <span id="v2">A</span>
    <button>切到B</button>
    <button>切到C</button>
  </div>

  <div class="animation-container" id="anim-navigates">
    <p>点我会跳走</p>
    <button id="nav">跳转</button>
  </div>

  <div class="animation-container" id="anim-static">
    <span>没有按钮的静态图</span>
  </div>

  <div class="animation-container" id="anim-many">
    <button>1</button><button>2</button><button>3</button>
    <button>4</button><button>5</button><button>6</button><button>7</button>
  </div>

  <script>
    (function () {
      var n = 0;
      document.getElementById('inc').onclick = function () {
        n++; document.getElementById('val').textContent = String(n);
      };
      document.getElementById('reset').onclick = function () {
        n = 0; document.getElementById('val').textContent = '0';
      };
      var noid = document.querySelectorAll('#anim-two-noid button');
      noid[0].onclick = function () { document.getElementById('v2').textContent = 'B'; };
      noid[1].onclick = function () { document.getElementById('v2').textContent = 'C'; };
      document.getElementById('nav').onclick = function () { location.href = 'about:blank'; };
    })();
  </script>
</body></html>`;

type Page = import("playwright").Page;

async function withPage(html: string, fn: (page: Page) => Promise<void>): Promise<void> {
  const session = await openBrowserSession();
  try {
    await session.page.setContent(html, { waitUntil: "load" });
    await session.page.waitForTimeout(150);
    await fn(session.page);
  } finally {
    await session.close();
  }
}

/** 取某容器的按钮列表（走真实探测，顺带验证 targets 的作用域正确性）。 */
async function buttonsOf(page: Page, targetId: string): Promise<TargetButton[]> {
  const targets = await discoverTargets(page);
  const t = targets.find((x) => x.id === targetId);
  assert.ok(t, `未发现容器 ${targetId}`);
  return [...t.buttons];
}

describe("interact / 纯逻辑", () => {
  it("emptyCapture 返回空结果且 skippedCount 为 0", () => {
    const c = emptyCapture();
    assert.deepEqual(c.steps, []);
    assert.deepEqual(c.failures, []);
    assert.equal(c.skippedCount, 0);
  });
});

describe("interact / captureInteractionSteps（真实浏览器）", () => {
  it("无按钮 → 不采集、不报错（静态示意图的正常形态）", async () => {
    await withPage(FIXTURE, async (page) => {
      const c = await captureInteractionSteps(page, "anim-static", []);
      assert.deepEqual(c.steps, []);
      assert.deepEqual(c.failures, []);
    });
  });

  it("多按钮逐个点击，每步一帧且帧互异（真的在推进）", async () => {
    await withPage(FIXTURE, async (page) => {
      const buttons = await buttonsOf(page, "anim-counter");
      assert.equal(buttons.length, 2);

      const c = await captureInteractionSteps(page, "anim-counter", buttons, { settleMs: 120 });
      assert.equal(c.failures.length, 0, `不应有失败：${JSON.stringify(c.failures)}`);
      assert.equal(c.steps.length, 2);
      // 第 1 步点"加一" → 0 变 1；第 2 步点"重置" → 回到 0
      assert.equal(await page.textContent("#val"), "0", "最后一步是重置 → 应回到 0");
      const hashes = new Set(c.steps.map((s) => sha(s.png)));
      assert.equal(hashes.size, 2, "两步画面应不同（1 vs 0）");
    });
  });

  it("【关键】无 id 的多个按钮必须靠 index 消歧（否则永远只点第一个）", async () => {
    await withPage(FIXTURE, async (page) => {
      const buttons = await buttonsOf(page, "anim-two-noid");
      assert.equal(buttons.length, 2);
      assert.equal(buttons[0].index, 0);
      assert.equal(buttons[1].index, 1);

      const c = await captureInteractionSteps(page, "anim-two-noid", buttons, { settleMs: 100 });
      assert.equal(c.steps.length, 2, "两个按钮都应被点到");
      // 第二步点的是"切到C"，所以最终值应是 C
      assert.equal(await page.textContent("#v2"), "C", "index 消歧失效的话这里会是 B");
      assert.notEqual(sha(c.steps[0].png), sha(c.steps[1].png), "B 与 C 的画面应不同");
    });
  });

  it("【容错】点击触发导航 → 记入 failures，不抛、不中断整轮", async () => {
    await withPage(FIXTURE, async (page) => {
      const buttons = await buttonsOf(page, "anim-navigates");
      const c = await captureInteractionSteps(page, "anim-navigates", buttons, { settleMs: 80 });
      // 导航后原容器消失 → 截图必然失败 → 应落在 failures 而不是抛异常
      assert.equal(c.steps.length, 0);
      assert.equal(c.failures.length, 1, `应记录 1 条失败，实际 ${JSON.stringify(c.failures)}`);
      assert.equal(c.failures[0].label, "跳转");
    });
  });

  it("reset 在每次点击前被调用（防状态污染）", async () => {
    await withPage(FIXTURE, async (page) => {
      const buttons = await buttonsOf(page, "anim-counter");
      let resetCalls = 0;
      const c = await captureInteractionSteps(page, "anim-counter", buttons, {
        settleMs: 80,
        reset: async () => {
          resetCalls++;
          await page.evaluate(() => {
            const s = document.getElementById("val");
            if (s) s.textContent = "0";
          });
        },
      });
      assert.equal(resetCalls, 2, "每个按钮点击前都应 reset 一次");
      assert.equal(c.steps.length, 2);
    });
  });

  it("reset 抛错 → 记为该按钮失败并继续，不炸整轮", async () => {
    await withPage(FIXTURE, async (page) => {
      const buttons = await buttonsOf(page, "anim-counter");
      let calls = 0;
      const c = await captureInteractionSteps(page, "anim-counter", buttons, {
        settleMs: 60,
        reset: async () => {
          calls++;
          if (calls === 1) throw new Error("reset boom");
        },
      });
      assert.equal(c.failures.length, 1);
      assert.match(c.failures[0].error, /reset 失败.*reset boom/);
      assert.equal(c.steps.length, 1, "第 2 个按钮仍应被采集");
    });
  });

  it("超过 maxButtons 的按钮计入 skippedCount，不静默丢弃", async () => {
    await withPage(FIXTURE, async (page) => {
      const buttons = await buttonsOf(page, "anim-many");
      assert.ok(buttons.length >= 6, `夹具应有 7 个按钮，实际 ${buttons.length}`);
      const c = await captureInteractionSteps(page, "anim-many", buttons, {
        settleMs: 40,
        maxButtons: 2,
      });
      assert.equal(c.steps.length, 2);
      assert.equal(c.skippedCount, buttons.length - 2, "被跳过的数量必须可上报");
    });
  });

  it("signal 已 aborted → 抛 AbortError", async () => {
    await withPage(FIXTURE, async (page) => {
      const controller = new AbortController();
      controller.abort();
      const buttons = await buttonsOf(page, "anim-counter");
      await assert.rejects(
        () => captureInteractionSteps(page, "anim-counter", buttons, { signal: controller.signal }),
        (err: unknown) => err instanceof Error && err.name === "AbortError",
      );
    });
  });

  it("真实 seed 页面：交互采集能拿到逐步帧（静止探测不到的动画）", async () => {
    const seed = "seed/nodes/math-number-big-intro-b/math-number-big-intro.html";
    // stubRemoteRequests：种子页拉 cdn.jsdelivr.net 的 katex/MathJax。真打外网时
    // `waitUntil: "load"` 会一直等这两个子资源，CDN 不可达即 20s 超时红（确定性，非 flake）。
    // 桩只影响公式字体渲染；本用例断言的是交互帧采集，与公式像素无关。
    const session = await openBrowserSession({ stubRemoteRequests: true });
    try {
      await session.page.goto(`file://${process.cwd()}/${seed}`, { waitUntil: "load", timeout: 20_000 });
      await session.page.waitForTimeout(400);

      const targets = await discoverTargets(session.page);
      // 取第一个带按钮的容器
      const withButtons = targets.find((t) => t.buttons.length > 0);
      assert.ok(withButtons, "seed 页应有带按钮的容器");

      const c = await captureInteractionSteps(session.page, withButtons!.id, withButtons!.buttons, {
        settleMs: 250,
        maxButtons: 3,
      });
      assert.ok(c.steps.length >= 1, `应至少采到 1 步，failures=${JSON.stringify(c.failures)}`);
      const hashes = new Set(c.steps.map((s) => sha(s.png)));
      assert.ok(
        hashes.size >= 2,
        `逐步画面应有变化（证明交互驱动型动画被采到），实际 ${hashes.size} 种`,
      );
    } finally {
      await session.close();
    }
  });
});
