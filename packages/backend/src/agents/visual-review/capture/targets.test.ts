/**
 * targets.test.ts — S1.4 可视化容器发现与动画分类。
 *
 * 覆盖正交维度：
 *  D3 容器发现（6 个取值）：0 个 / 1 个 / 多个 / 带意图属性 / 不带 / 0 尺寸
 *  D4 动画分类（5 个取值）：WAAPI / SMIL / canvas / 无动画 / 多类混合
 * 外加："有按钮"作为交互信号、按钮选择器与 index、纯文字页合法。
 *
 * ⚠️ 本阶段的教训（主设计 §7.5.2 实测）：真实页面 4 个容器里 3 个是
 * "静止探测无动画、但有按钮"的交互驱动型 ⇒ 只按动画分类会漏采。
 *
 * 注意：本文件不进 smoke manifest（起真实 chromium），按项目约定落 Smoke Slow。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  classifyTarget,
  discoverTargets,
  needsInteraction,
  type RawTargetProbe,
} from "./targets.js";
import { openBrowserSession } from "./browser.js";

/** 构造原始探测数据的便捷函数。 */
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

describe("targets / classifyTarget（纯函数）", () => {
  // --- D4 动画分类：三类独立 ---

  it("D4：无任何动画 → animations 为空（静态示意图）", () => {
    const t = classifyTarget(raw({ id: "a" }));
    assert.deepEqual(t.animations, []);
    assert.equal(t.skip, false);
  });

  it("D4：只探测到 WAAPI/CSS 动画", () => {
    assert.deepEqual(classifyTarget(raw({ id: "a", waapiCount: 2 })).animations, ["waapi"]);
  });

  it("D4【关键】：只探测到 SMIL 也要命中（getAnimations 看不见它）", () => {
    assert.deepEqual(classifyTarget(raw({ id: "a", smilCount: 1 })).animations, ["smil"]);
  });

  it("D4：只探测到 canvas", () => {
    assert.deepEqual(classifyTarget(raw({ id: "a", canvasCount: 1 })).animations, ["canvas"]);
  });

  it("D4：多类混合 → 全部命中且顺序稳定", () => {
    const t = classifyTarget(raw({ id: "a", waapiCount: 1, smilCount: 2, canvasCount: 3 }));
    assert.deepEqual(t.animations, ["waapi", "smil", "canvas"]);
  });

  // --- D3 容器发现 ---

  it("D3：意图/类型属性缺失时为 null（老页面）", () => {
    const t = classifyTarget(raw({ id: "a" }));
    assert.equal(t.intent, null);
    assert.equal(t.kind, null);
  });

  it("D3：意图/类型属性被原样带出", () => {
    const t = classifyTarget(
      raw({ id: "a", intent: "两条光线平行射入", kind: "static-diagram" }),
    );
    assert.equal(t.intent, "两条光线平行射入");
    assert.equal(t.kind, "static-diagram");
  });

  it("D3【边界】：任一维退化的容器被跳过，且给出可解释原因", () => {
    const t = classifyTarget(raw({ id: "a", width: 0, height: 0 }));
    assert.equal(t.skip, true);
    assert.match(t.skipReason ?? "", /退化/);
    assert.match(t.skipReason ?? "", /0×0/);
  });

  it("D3【审查修复 K1】：**单边**为 0 也要跳过（曾用 && 漏判，随后截图会抛错）", () => {
    // 旧实现判 `width===0 && height===0`，于是"宽 0 高 200"不跳过 →
    // 零面积元素截图抛错 → 放大成整次采集崩溃。父级 display:none/width:0 时很常见。
    assert.equal(classifyTarget(raw({ id: "a", width: 0, height: 200 })).skip, true);
    assert.equal(classifyTarget(raw({ id: "a", width: 800, height: 0 })).skip, true);
    // 正常尺寸不受影响
    assert.equal(classifyTarget(raw({ id: "a", width: 800, height: 200 })).skip, false);
    assert.equal(classifyTarget(raw({ id: "a", width: 1, height: 1 })).skip, false);
  });

  // --- 交互信号 ---

  it("有可交互元素 → needsInteraction 为真，且 index 按文档序递增", () => {
    const t = classifyTarget(
      raw({
        id: "a",
        buttons: [
          { selector: "#a #b1", label: "开始" },
          { selector: "#a button", label: "重置" },
        ],
      }),
    );
    assert.equal(needsInteraction(t), true);
    assert.deepEqual(
      t.buttons.map((b) => b.index),
      [0, 1],
    );
    assert.equal(t.buttons[0].selector, "#a #b1");
  });

  it("无按钮 + 无动画 → 既不需要交互采集，也没有动画帧（纯静态图）", () => {
    const t = classifyTarget(raw({ id: "a" }));
    assert.equal(needsInteraction(t), false);
    assert.deepEqual(t.animations, []);
  });

  it("无动画但有按钮 → 需要交互采集（CSS transition 静止时探测不到，这正是真实页面的多数形态）", () => {
    const t = classifyTarget(raw({ id: "a", buttons: [{ selector: "#a button", label: "点我" }] }));
    assert.deepEqual(t.animations, [], "静止时确实探测不到动画");
    assert.equal(needsInteraction(t), true, "但有按钮 ⇒ 必须交互采集");
  });
});

describe("targets / discoverTargets（真实浏览器）", () => {
  /** 一个覆盖三类动画 + 交互驱动 + 0 尺寸的最小 fixture 页。 */
  const FIXTURE = `<!DOCTYPE html><html><head><style>
    .animation-container { padding: 8px; margin: 8px 0; min-height: 40px; }
    @keyframes mv { from { transform: translateX(0) } to { transform: translateX(50px) } }
    #anim-waapi .dot { animation: mv 2s linear infinite; width: 10px; height: 10px; background: red; }
  </style></head><body>
    <div class="animation-container" id="anim-static"
         data-viz-intent="三条水平线" data-viz-kind="static-diagram">
      <svg viewBox="0 0 100 40" width="100" height="40">
        <line x1="0" y1="10" x2="100" y2="10" stroke="#333"/></svg>
    </div>

    <div class="animation-container" id="anim-waapi" data-viz-intent="圆点右移">
      <div class="dot"></div>
    </div>

    <div class="animation-container" id="anim-smil" data-viz-intent="圆点往返">
      <svg viewBox="0 0 100 40" width="100" height="40">
        <circle id="smil-dot" cx="10" cy="20" r="5" fill="blue">
          <animate attributeName="cx" values="10;90;10" dur="2s" repeatCount="indefinite"/>
        </circle></svg>
    </div>

    <div class="animation-container" id="anim-canvas" data-viz-intent="画布动画">
      <canvas id="cv" width="100" height="40"></canvas>
      <script>(function(){ var x=0, c=document.getElementById('cv').getContext('2d');
        function loop(){ x=(x+2)%100; c.clearRect(0,0,100,40); c.fillRect(x,10,8,8); requestAnimationFrame(loop); }
        loop(); })();</script>
    </div>

    <div class="animation-container" id="anim-interactive" data-viz-intent="点击后变色">
      <span id="state">未点</span>
      <button id="go">点我</button>
      <button>无id按钮</button>
      <script>(function(){ document.getElementById('go').onclick=function(){
        document.getElementById('state').textContent='已点'; }; })();</script>
    </div>

    <!-- 注意：必须显式清掉 padding/min-height，否则样式表里的
         padding:8px 与 min-height:40px 会让它实际是 16x40，测不出"0 尺寸" -->
    <div class="animation-container" id="anim-zero"
         style="width:0;height:0;padding:0;margin:0;min-height:0;overflow:hidden"></div>
  </body></html>`;

  it("D3：0 个容器是合法态（纯文字页不报错，返回空数组）", async () => {
    const session = await openBrowserSession();
    try {
      await session.page.setContent("<p>纯文字，没有任何可视化</p>", { waitUntil: "load" });
      const targets = await discoverTargets(session.page);
      assert.deepEqual(targets, []);
    } finally {
      await session.close();
    }
  });

  it("D3+D4：真实页面上一并把三类动画、交互信号、意图属性、0 尺寸都识别出来", async () => {
    const session = await openBrowserSession();
    try {
      await session.page.setContent(FIXTURE, { waitUntil: "load" });
      await session.page.waitForTimeout(300);

      const targets = await discoverTargets(session.page);
      const byId = new Map(targets.map((t) => [t.id, t]));

      assert.equal(targets.length, 6, `应发现 6 个容器，实际 ${targets.length}`);

      // 静态示意图：无动画、无按钮
      assert.deepEqual(byId.get("anim-static")?.animations, []);
      assert.equal(needsInteraction(byId.get("anim-static")!), false);
      assert.equal(byId.get("anim-static")?.intent, "三条水平线");
      assert.equal(byId.get("anim-static")?.kind, "static-diagram");

      // WAAPI
      assert.deepEqual(byId.get("anim-waapi")?.animations, ["waapi"]);

      // SMIL —— getAnimations() 看不到，必须靠独立探测
      assert.deepEqual(byId.get("anim-smil")?.animations, ["smil"]);

      // canvas
      assert.deepEqual(byId.get("anim-canvas")?.animations, ["canvas"]);

      // 交互驱动型：静止时无动画（transition/JS 改 DOM），但有按钮
      const inter = byId.get("anim-interactive")!;
      assert.deepEqual(inter.animations, [], "该容器靠 onclick 改文本，静止时无 Web Animation");
      assert.equal(needsInteraction(inter), true, "有按钮 ⇒ 必须交互采集");
      assert.equal(inter.buttons.length, 2);

      // 0 尺寸容器被跳过
      const zero = byId.get("anim-zero")!;
      assert.equal(zero.skip, true);
      assert.match(zero.skipReason ?? "", /退化/);
    } finally {
      await session.close();
    }
  });

  it("按钮选择器：有 id 用精确选择器，无 id 用容器作用域 + index 消歧", async () => {
    const session = await openBrowserSession();
    try {
      await session.page.setContent(FIXTURE, { waitUntil: "load" });
      const targets = await discoverTargets(session.page);
      const inter = targets.find((t) => t.id === "anim-interactive")!;

      assert.equal(inter.buttons[0].selector, "#anim-interactive #go", "有 id ⇒ 精确选择器");
      assert.equal(inter.buttons[0].label, "点我");
      assert.match(inter.buttons[1].selector, /^#anim-interactive /, "无 id ⇒ 容器作用域");
      assert.equal(inter.buttons[1].index, 1, "必须靠 index 消歧");

      // 两个选择器都真的能定位到元素（证明可用）
      assert.equal(await session.page.locator(inter.buttons[0].selector).count(), 1);
      assert.ok(await session.page.locator(inter.buttons[1].selector).count() >= 1);
    } finally {
      await session.close();
    }
  });

  it("真实 seed 页面：4 个容器全部发现，且多数是交互驱动型（静止探测会低估）", async () => {
    const seed = "seed/nodes/math-number-big-intro-b/math-number-big-intro.html";
    // stubRemoteRequests：种子页拉 cdn.jsdelivr.net 的 katex/MathJax。真打外网时
    // `waitUntil: "load"` 会一直等这两个子资源，CDN 不可达即 20s 超时红（确定性，非 flake）。
    // 桩只影响公式字体渲染；本用例断言的是容器发现，与公式像素无关。
    const session = await openBrowserSession({ stubRemoteRequests: true });
    try {
      const out = await session.page.goto(`file://${process.cwd()}/${seed}`, {
        waitUntil: "load",
        timeout: 20_000,
      });
      assert.ok(out !== null, "seed 页面应能加载");
      await session.page.waitForTimeout(500);

      const targets = await discoverTargets(session.page);
      assert.equal(targets.length, 4, `seed 页应有 4 个容器，实际 ${targets.length}`);

      const interactive = targets.filter(needsInteraction);
      const withAnim = targets.filter((t) => t.animations.length > 0);
      assert.ok(
        interactive.length >= 2,
        `应至少 2 个容器带按钮（交互驱动型），实际 ${interactive.length}`,
      );
      assert.ok(
        interactive.length >= withAnim.length,
        "交互驱动型的数量应不少于'静止可探测动画'的数量——这正是静止探测低估的证据",
      );
    } finally {
      await session.close();
    }
  });
});
