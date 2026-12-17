/**
 * code.test.ts + image-encode.test.ts 合并说明：本文件覆盖 S1.7（抽代码）与 S1.8（图像编码）。
 *
 * D7 代码抽取（4 个取值）：交互前/后取值、含 style/script、容器不存在、体积可报告
 * D8 图像编码（5 个取值）：长边超限缩放 / 不放大 / 超预算降质 / 全超限取最小 / 非整数缩放取整
 *
 * 注意：本文件不进 smoke manifest（起真实 chromium），按项目约定落 Smoke Slow。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_LONG_EDGE,
  DEFAULT_QUALITIES,
  encodeForModel,
  estimateBytesFromDataUrl,
  targetDimensions,
} from "../image-encode.js";
import { estimateCodeTokens, extractContainerCode } from "./code.js";
import { openBrowserSession } from "./browser.js";

// ---------------------------------------------------------------------------
// S1.7 代码抽取
// ---------------------------------------------------------------------------

const CODE_FIXTURE = `<!DOCTYPE html><html><head><style>
  .animation-container { padding: 8px; }
</style></head><body>
  <div class="animation-container" id="anim-a" data-viz-intent="数字逐级变大">
    <style>#anim-a .num { color: red; }</style>
    <div class="anim-scene"><span class="num" id="n">1</span></div>
    <button id="go">变大</button>
    <script>
      window.step = 0;
      window.next = function () {
        window.step = (window.step || 0) + 1;
        document.getElementById('n').textContent = String(window.step * 10);
      };
      document.getElementById('go').onclick = function () { window.next(); };
      // 模拟真实页面的 IIFE：初始化时就改一次 DOM
      document.getElementById('n').setAttribute('data-inited', '1');
    </script>
  </div>
</body></html>`;

describe("code / extractContainerCode（真实浏览器）", () => {
  it("抽出容器完整 outerHTML，含作者写的 <style> 与 <script> 原文", async () => {
    const session = await openBrowserSession();
    try {
      await session.page.setContent(CODE_FIXTURE, { waitUntil: "load" });
      const code = await extractContainerCode(session.page, "anim-a");
      assert.ok(code !== null);
      assert.equal(code!.targetId, "anim-a");
      assert.ok(code!.html.startsWith('<div class="animation-container" id="anim-a"'));
      assert.match(code!.html, /#anim-a \.num \{ color: red; \}/, "应含作者写的样式原文");
      assert.match(code!.html, /window\.next = function/, "应含作者写的脚本原文");
      assert.match(code!.html, /data-viz-intent="数字逐级变大"/, "应含意图声明");
      assert.equal(code!.chars, code!.html.length);
    } finally {
      await session.close();
    }
  });

  it("容器不存在 → 返回 null（不抛）", async () => {
    const session = await openBrowserSession();
    try {
      await session.page.setContent(CODE_FIXTURE, { waitUntil: "load" });
      assert.equal(await extractContainerCode(session.page, "anim-nope"), null);
    } finally {
      await session.close();
    }
  });

  it("【关键】抽取时机会影响结果：交互前 = 初始态，交互后 = 运行态", async () => {
    const session = await openBrowserSession();
    try {
      await session.page.setContent(CODE_FIXTURE, { waitUntil: "load" });

      const before = await extractContainerCode(session.page, "anim-a");
      // 脚本在初始化时就改过 DOM（data-inited），所以"交互前"也已是运行态的一部分
      assert.match(before!.html, /data-inited="1"/, "IIFE 初始化即改 DOM，作者源码里没有这一项");

      await session.page.click("#anim-a #go");
      await session.page.waitForTimeout(80);
      const after = await extractContainerCode(session.page, "anim-a");

      assert.match(before!.html, />1</, "交互前应是初始值 1");
      assert.match(after!.html, />10</, "交互后应是 10");
      assert.ok(before!.chars !== after!.chars || before!.html !== after!.html, "两态必须可区分");
      // 结论：审核要对照的是**作者意图 + 初始可见态**，所以必须在交互前取
    } finally {
      await session.close();
    }
  });

  it("代码体积与 token 估算可报告（供上游决定是否说明截断）", async () => {
    const session = await openBrowserSession();
    try {
      await session.page.setContent(CODE_FIXTURE, { waitUntil: "load" });
      const code = await extractContainerCode(session.page, "anim-a");
      assert.ok(code!.chars > 100);
      assert.equal(estimateCodeTokens(code!.chars), Math.round(code!.chars / 3.5));
    } finally {
      await session.close();
    }
  });
});

// ---------------------------------------------------------------------------
// S1.8 图像编码
// ---------------------------------------------------------------------------

describe("image-encode / targetDimensions（纯函数）", () => {
  it("长边超限 → 等比缩到长边", () => {
    assert.deepEqual(targetDimensions(2000, 1000, 1000), { width: 1000, height: 500 });
    assert.deepEqual(targetDimensions(1000, 2000, 1000), { width: 500, height: 1000 });
  });

  it("【边界】不放大：长边已在上限内则原样返回", () => {
    assert.deepEqual(targetDimensions(800, 600, 1568), { width: 800, height: 600 });
    assert.deepEqual(targetDimensions(1568, 100, 1568), { width: 1568, height: 100 });
  });

  it("【边界】极端窄图不会算出 0 尺寸（每边至少 1px）", () => {
    const d = targetDimensions(10_000, 1, 100);
    assert.equal(d.width, 100);
    assert.ok(d.height >= 1, `高度必须 >=1，实际 ${d.height}`);
  });

  it("【边界】宽高为 0 时原样返回（不除零）", () => {
    assert.deepEqual(targetDimensions(0, 0, 100), { width: 0, height: 0 });
  });
});

describe("image-encode / estimateBytesFromDataUrl（纯函数）", () => {
  it("按 base64 长度反推字节数", () => {
    const payload = Buffer.alloc(300, 1).toString("base64");
    assert.equal(estimateBytesFromDataUrl(`data:image/png;base64,${payload}`), 300);
  });

  it("无前缀的裸 base64 也能算", () => {
    const payload = Buffer.alloc(120, 2).toString("base64");
    assert.equal(estimateBytesFromDataUrl(payload), 120);
  });
});

describe("image-encode / encodeForModel（真实浏览器 canvas）", () => {
  /** 造一张指定尺寸的 PNG。 */
  async function makePng(page: import("playwright").Page, w: number, h: number, noise = false): Promise<Buffer> {
    const dataUrl = (await page.evaluate(
      ({ w, h, noise }) => {
        const cv = document.createElement("canvas");
        cv.width = w; cv.height = h;
        const ctx = cv.getContext("2d")!;
        ctx.fillStyle = "#fff";
        ctx.fillRect(0, 0, w, h);
        if (noise) {
          // 加噪点让 JPEG 不能压得太小（用于测质量阶梯）
          for (let i = 0; i < 20000; i++) {
            ctx.fillStyle = `rgb(${i % 255},${(i * 7) % 255},${(i * 13) % 255})`;
            ctx.fillRect((i * 17) % w, (i * 29) % h, 3, 3);
          }
        } else {
          ctx.fillStyle = "#3366cc";
          ctx.fillRect(0, 0, w, h);
        }
        return cv.toDataURL("image/png");
      },
      { w, h, noise },
    )) as string;
    return Buffer.from(dataUrl.split(",")[1], "base64");
  }

  it("大图被缩到长边上限（默认 1568），且输出为 JPEG", async () => {
    const session = await openBrowserSession();
    try {
      const png = await makePng(session.page, 2400, 1200);
      const out = await encodeForModel(session.page, png);
      assert.ok(out !== null);
      assert.equal(Math.max(out!.width, out!.height), DEFAULT_LONG_EDGE);
      assert.equal(out!.height, 784, "等比：1200 × (1568/2400) = 784");
      assert.match(out!.dataUrl, /^data:image\/jpeg;base64,/);
      assert.equal(out!.exhausted, false);
      assert.equal(out!.quality, DEFAULT_QUALITIES[0], "首档就应满足预算");
    } finally {
      await session.close();
    }
  });

  it("【边界】小图不放大", async () => {
    const session = await openBrowserSession();
    try {
      const png = await makePng(session.page, 200, 100);
      const out = await encodeForModel(session.page, png);
      assert.deepEqual({ w: out!.width, h: out!.height }, { w: 200, h: 100 });
    } finally {
      await session.close();
    }
  });

  it("超字节预算 → 沿质量阶梯降质，直到塞进预算", async () => {
    const session = await openBrowserSession();
    try {
      const png = await makePng(session.page, 1200, 900, true);
      // 先看首档多大，再把预算设成比它小，逼迫降档
      const first = await encodeForModel(session.page, png, { maxBytes: Number.MAX_SAFE_INTEGER });
      assert.ok(first !== null);
      const squeezed = await encodeForModel(session.page, png, {
        maxBytes: Math.floor(first!.bytes * 0.6),
      });
      assert.ok(squeezed !== null);
      assert.ok(squeezed!.bytes <= Math.floor(first!.bytes * 0.6), "应塞进预算");
      assert.ok(squeezed!.quality < first!.quality, "应降到更低质量档");
      assert.equal(squeezed!.exhausted, false);
    } finally {
      await session.close();
    }
  });

  it("【边界】预算极小（所有档都超）→ 取最小且标记 exhausted，不失败", async () => {
    const session = await openBrowserSession();
    try {
      const png = await makePng(session.page, 800, 600, true);
      const out = await encodeForModel(session.page, png, { maxBytes: 10 });
      assert.ok(out !== null, "全超限也必须返回结果，不能失败");
      assert.equal(out!.exhausted, true);
      assert.equal(out!.quality, DEFAULT_QUALITIES[DEFAULT_QUALITIES.length - 1]);
      assert.ok(out!.bytes > 0);
    } finally {
      await session.close();
    }
  });
});
