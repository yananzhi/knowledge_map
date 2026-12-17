/**
 * frames.test.ts — S1.5 静止态多帧采集。
 *
 * 覆盖正交维度 D5（6 个取值）+ 高危边界：
 *  · `infinite` 动画（实测坑：`activeDuration` 是 Infinity，直接 seek 会抛）
 *  · 有限次动画 / 时长超上限截断 / 时长算不出走兜底 / 时长非法（0、NaN）
 *  · WAAPI 与 SMIL 各自可 seek；无声明式动画退化为单帧
 *  · **帧字节互异**证明"真的在动"（必须用整段哈希，PNG 头恒同）
 *
 * 注意：本文件不进 smoke manifest（起真实 chromium），按项目约定落 Smoke Slow。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  DEFAULT_WINDOW_MS,
  captureAnimationFrames,
  computeWindowMs,
  frameTimes,
  hasDeclarativeAnimation,
  readTimings,
  type RawAnimationTiming,
} from "./frames.js";
import { openBrowserSession } from "./browser.js";

const sha = (b: Buffer): string => createHash("sha256").update(b).digest("hex");

const t = (over: Partial<RawAnimationTiming> = {}): RawAnimationTiming => ({
  iterationDurationMs: 1000,
  iterations: 1,
  delayMs: 0,
  ...over,
});

describe("frames / computeWindowMs（纯函数）", () => {
  it("有限次动画：窗口 = 单次时长 × 次数 + 延迟", () => {
    assert.equal(computeWindowMs([t({ iterationDurationMs: 1000, iterations: 2, delayMs: 250 })], 3000), 2250);
  });

  it("【关键】infinite 按 1 次计，窗口有限（否则会算成 Infinity）", () => {
    const w = computeWindowMs([t({ iterationDurationMs: 2000, iterations: "infinite" })], 3000);
    assert.equal(w, 2000);
    assert.ok(Number.isFinite(w), "窗口必须有限");
  });

  it("多动画取最大窗口", () => {
    const w = computeWindowMs(
      [t({ iterationDurationMs: 500, iterations: 1 }), t({ iterationDurationMs: 1500, iterations: 1 })],
      5000,
    );
    assert.equal(w, 1500);
  });

  it("超过上限则截断到上限（防长动画拖死采集）", () => {
    assert.equal(computeWindowMs([t({ iterationDurationMs: 60_000 })], 3000), 3000);
  });

  it("【边界】无有效时长 → 走兜底窗口，且同样受上限约束", () => {
    assert.equal(computeWindowMs([], 3000), DEFAULT_WINDOW_MS);
    assert.equal(computeWindowMs([], 500), 500, "兜底也不得超过上限");
  });

  it("【边界】非法时长（0 / 负数 / NaN）被忽略，不影响窗口", () => {
    const w = computeWindowMs(
      [
        t({ iterationDurationMs: 0 }),
        t({ iterationDurationMs: -5 }),
        t({ iterationDurationMs: Number.NaN }),
        t({ iterationDurationMs: 800 }),
      ],
      3000,
    );
    assert.equal(w, 800);
  });

  it("【边界】窗口至少为 1ms（不得为 0，否则所有帧取到同一时刻）", () => {
    assert.ok(computeWindowMs([], 3000, 0) >= 1);
  });
});

describe("frames / frameTimes（纯函数）", () => {
  it("4 帧落在 4 个不同相位上（i/n，**不含右端点**）", () => {
    assert.deepEqual(frameTimes(2000, 4), [0, 500, 1000, 1500]);
  });

  it("1 帧只取 t=0", () => {
    assert.deepEqual(frameTimes(3000, 1), [0]);
  });

  it("【关键·防采样混叠】周期性窗口下首末帧不得同相位", () => {
    // 若用等距含端点（i/(n-1)），t=0 与 t=window 是同一相位，首末帧像素完全相同。
    // 实测踩过：`slide 2s linear infinite` 4 帧只剩 3 种。
    const times = frameTimes(2000, 4);
    assert.notEqual(times[0] % 2000, times[times.length - 1] % 2000, "首末帧不得同相位");
    assert.equal(new Set(times).size, times.length, "所有时间点应互不相同");
  });

  it("【边界】frameCount<=0 时按 1 帧处理（不产生空数组/除零）", () => {
    assert.deepEqual(frameTimes(1000, 0), [0]);
    assert.deepEqual(frameTimes(1000, -3), [0]);
  });

  it("所有时间点都落在 [0, window) 内", () => {
    for (const t of frameTimes(1000, 5)) {
      assert.ok(t >= 0 && t < 1000, `时间点越界: ${t}`);
    }
  });
});

describe("frames / hasDeclarativeAnimation（纯函数）", () => {
  it("有 WAAPI 或 SMIL 任一即为真", () => {
    assert.equal(hasDeclarativeAnimation({ waapi: [t()], smil: [] }), true);
    assert.equal(hasDeclarativeAnimation({ waapi: [], smil: [2000] }), true);
    assert.equal(hasDeclarativeAnimation({ waapi: [], smil: [] }), false);
  });
});

// ---------------------------------------------------------------------------
// 真实浏览器
// ---------------------------------------------------------------------------

const FIXTURE = `<!DOCTYPE html><html><head><style>
  .animation-container { padding: 8px; margin: 8px 0; }
  @keyframes slide { from { transform: translateX(0) } to { transform: translateX(200px) } }
  @keyframes spin  { from { transform: rotate(0deg) } to { transform: rotate(360deg) } }
  #anim-infinite .dot { width: 20px; height: 20px; background: red; animation: slide 2s linear infinite; }
  #anim-finite   .dot { width: 20px; height: 20px; background: blue; animation: slide 1s linear 3; }
  #anim-static   .box { width: 40px; height: 40px; background: green; }
</style></head><body>
  <div class="animation-container" id="anim-infinite"><div class="dot"></div></div>
  <div class="animation-container" id="anim-finite"><div class="dot"></div></div>
  <div class="animation-container" id="anim-static"><div class="box"></div></div>
  <div class="animation-container" id="anim-smil">
    <svg viewBox="0 0 200 60" width="200" height="60">
      <circle id="smil-dot" cx="20" cy="30" r="10" fill="purple">
        <animate attributeName="cx" values="20;180;20" dur="2s" repeatCount="indefinite"/>
      </circle>
    </svg>
  </div>
</body></html>`;

async function withPage(fn: (page: import("playwright").Page) => Promise<void>): Promise<void> {
  const session = await openBrowserSession();
  try {
    await session.page.setContent(FIXTURE, { waitUntil: "load" });
    await session.page.waitForTimeout(200);
    await fn(session.page);
  } finally {
    await session.close();
  }
}

describe("frames / captureAnimationFrames（真实浏览器）", () => {
  it("容器不存在 → 空数组（不抛）", async () => {
    await withPage(async (page) => {
      assert.deepEqual(await captureAnimationFrames(page, "anim-nope"), []);
    });
  });

  it("无声明式动画 → 退化为**单帧**（不硬凑多帧）", async () => {
    await withPage(async (page) => {
      const frames = await captureAnimationFrames(page, "anim-static", { frameCount: 4 });
      assert.equal(frames.length, 1);
      assert.equal(frames[0].atMs, 0);
      assert.ok(frames[0].png.length > 0);
    });
  });

  it("【关键】infinite 动画可采集且**不抛 non-finite**（实测坑 2）", async () => {
    await withPage(async (page) => {
      const frames = await captureAnimationFrames(page, "anim-infinite", { frameCount: 4 });
      assert.equal(frames.length, 4);
      assert.deepEqual(frames.map((f) => f.atMs), [0, 500, 1000, 1500], "窗口为单次时长 2000ms，取 4 个相位");
      // 帧字节必须互异 —— 证明真的在动（PNG 头恒同，不能用头部当指纹）
      const hashes = new Set(frames.map((f) => sha(f.png)));
      assert.equal(hashes.size, 4, "4 帧应互不相同（真的在动，且无采样混叠）");
    });
  });

  it("有限次动画：窗口 = 1s × 3 = 3000ms", async () => {
    await withPage(async (page) => {
      const frames = await captureAnimationFrames(page, "anim-finite", { frameCount: 4 });
      assert.deepEqual(frames.map((f) => f.atMs), [0, 750, 1500, 2250]);
      const hashes = new Set(frames.map((f) => sha(f.png)));
      assert.equal(
        hashes.size,
        4,
        "4 帧应互不相同 —— 若用含端点等距采样，0/1000/2000/3000 全落在迭代边界，会退化成 1 种",
      );
    });
  });

  it("【关键】SMIL 动画可确定性 seek（getAnimations 看不见它，实测坑 1）", async () => {
    await withPage(async (page) => {
      const probe = await readTimings(page, "anim-smil");
      assert.ok(probe !== null);
      assert.equal(probe!.waapi.length, 0, "SMIL 不出现在 getAnimations 里");
      assert.deepEqual(probe!.smil, [2000], "dur=2s 应被解析为 2000ms");

      const frames = await captureAnimationFrames(page, "anim-smil", { frameCount: 4 });
      assert.equal(frames.length, 4);
      const hashes = new Set(frames.map((f) => sha(f.png)));
      assert.ok(hashes.size >= 3, `SMIL 帧应随时间变化，实际 ${hashes.size} 种`);
    });
  });

  it("signal 已 aborted → 抛 AbortError", async () => {
    await withPage(async (page) => {
      const controller = new AbortController();
      controller.abort();
      await assert.rejects(
        () => captureAnimationFrames(page, "anim-infinite", { signal: controller.signal }),
        (err: unknown) => err instanceof Error && err.name === "AbortError",
      );
    });
  });
});
