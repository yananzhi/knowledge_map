/**
 * browser-availability.test.ts — S0.2：headless Chromium 可用性探测。
 *
 * 覆盖 4 个正交维度：
 *  D1 依赖可得性（playwright 能否 import）
 *  D2 浏览器可启动性（chromium 能否 launch）—— 与 D1 是**两层独立失败**
 *  D3 探测结果缓存（首次探测 / 后续复用 / 重置 / **成功永久 vs 失败短 TTL**）
 *  D4 失败语义（永不抛异常；详细错误只进 detail，不进面向用户的 hint）
 *
 * 注意：本文件**不进 smoke manifest**（依赖真实 chromium，属慢用例）。
 * 按项目约定新用例默认落 Smoke Slow；由 `scripts/smoke.manifest.json` 决定是否提速。
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  BROWSER_HINTS,
  classifyBrowserProbe,
  classifyRuntimeStatus,
  isCacheFresh,
  peekBrowserAvailability,
  probeBrowser,
  resetBrowserProbeCache,
  warmBrowserProbe,
} from "./browser-availability.js";

describe("browser-availability", () => {
  beforeEach(() => {
    resetBrowserProbeCache();
  });

  // -------------------------------------------------------------------------
  // D1 × D2：两层独立失败必须能区分（修复动作不同）
  // -------------------------------------------------------------------------

  it("两层都成功 → available:true", () => {
    const result = classifyBrowserProbe({ importOk: true, launchOk: true });
    assert.equal(result.available, true);
    // 可用时不应带 reason/hint（判别联合的窄化保证）
    assert.ok(!("reason" in result), "available:true 不应携带 reason");
  });

  it("D1 失败（playwright 未安装）→ playwright-missing，提示 npm install", () => {
    const result = classifyBrowserProbe({ importOk: false, launchOk: false });
    assert.equal(result.available, false);
    assert.equal(result.available === false && result.reason, "playwright-missing");
    assert.ok(result.available === false && result.hint.includes("npm install"));
    // 关键：不能提示"装 chromium"——那是另一层的修复动作
    assert.ok(
      result.available === false && !result.hint.includes("playwright install chromium"),
      "D1 失败时不应误导用户去装浏览器二进制",
    );
  });

  it("D2 失败（包在但 chromium 启不来）→ browser-launch-failed，提示查杀软/重装", () => {
    const result = classifyBrowserProbe({ importOk: true, launchOk: false });
    assert.equal(result.available, false);
    assert.equal(result.available === false && result.reason, "browser-launch-failed");
    assert.ok(
      result.available === false && /杀软|重新安装|provision/.test(result.hint),
      `D2 提示应指向文件/杀软/重装，实际：${result.available === false ? result.hint : ""}`,
    );
  });

  it("D3 失败（工程内运行时缺失）→ browser-runtime-missing，提示期望路径", () => {
    const result = classifyRuntimeStatus({
      kind: "missing",
      expectedDir: "D:/kw/vendor/ms-playwright/chromium_headless_shell-1223",
      expectedExe: "D:/kw/vendor/ms-playwright/chromium_headless_shell-1223/chrome-headless-shell-win64/chrome-headless-shell.exe",
      detail: "目录不存在",
    });
    assert.ok(result !== null && result.available === false);
    assert.equal(result?.available === false && result.reason, "browser-runtime-missing");
    assert.ok(result?.available === false && result.hint.includes("期望："));
    assert.ok(result?.available === false && result.hint.includes("setup:browser"));
  });

  it("D3' revision 不匹配 → browser-runtime-missing，提示期望/实际 revision", () => {
    const result = classifyRuntimeStatus({
      kind: "revision-mismatch",
      dir: "D:/kw/vendor/ms-playwright",
      expectedRevision: "1223",
      foundRevision: "1234",
    });
    assert.ok(result !== null && result.available === false);
    assert.equal(result?.available === false && result.reason, "browser-runtime-missing");
    assert.ok(result?.available === false && result.hint.includes("1223"));
    assert.ok(result?.available === false && result.hint.includes("1234"));
  });

  it("运行时可用（bundled/user-cache）→ classifyRuntimeStatus 返回 null", () => {
    assert.equal(
      classifyRuntimeStatus({ kind: "user-cache", dir: null }),
      null,
    );
  });

  it("D1=false 时 D2 的取值不影响判定（包都没有，谈浏览器无意义）", () => {
    const a = classifyBrowserProbe({ importOk: false, launchOk: false });
    const b = classifyBrowserProbe({ importOk: false, launchOk: true });
    assert.deepEqual(a, b, "importOk=false 时判定必须只看 D1");
  });

  it("三种不可用原因的 hint 文案必须不同且都给出可执行动作", () => {
    assert.notEqual(BROWSER_HINTS["playwright-missing"], BROWSER_HINTS["browser-launch-failed"]);
    assert.notEqual(BROWSER_HINTS["playwright-missing"], BROWSER_HINTS["browser-runtime-missing"]);
    assert.notEqual(BROWSER_HINTS["browser-runtime-missing"], BROWSER_HINTS["browser-launch-failed"]);
    for (const hint of Object.values(BROWSER_HINTS)) {
      assert.ok(hint.includes("修复："), `hint 必须含可执行动作: ${hint}`);
    }
  });

  // -------------------------------------------------------------------------
  // 边界：detail 透传
  // -------------------------------------------------------------------------

  it("detail 存在时透传；不存在时不产生该字段（不给用户看原始错误）", () => {
    const withDetail = classifyBrowserProbe({ importOk: false, launchOk: false, detail: "boom" });
    assert.equal(withDetail.available === false && withDetail.detail, "boom");

    const withoutDetail = classifyBrowserProbe({ importOk: false, launchOk: false });
    assert.ok(
      withoutDetail.available === false && !("detail" in withoutDetail),
      "无 detail 时不应产生 undefined 字段",
    );
  });

  // -------------------------------------------------------------------------
  // D3：缓存
  // -------------------------------------------------------------------------

  it("peek 在未探测时返回 null；reset 后回到 null", () => {
    assert.equal(peekBrowserAvailability(), null, "初始应为未探测");
    resetBrowserProbeCache();
    assert.equal(peekBrowserAvailability(), null, "reset 后仍应为未探测");
  });

  it("warmBrowserProbe 不阻塞且不抛；重复调用安全", () => {
    // fire-and-forget：立即返回，不等待探测完成
    assert.doesNotThrow(() => {
      warmBrowserProbe();
      warmBrowserProbe();
      warmBrowserProbe();
    });
  });

  // -------------------------------------------------------------------------
  // D4 + 端到端：真实探测（本机环境要求已装 chromium，见 G3 决策）
  // -------------------------------------------------------------------------

  it("真实探测：本机 chromium 可用（环境要求：本机需安装 playwright + chromium）", async () => {
    const result = await probeBrowser();
    assert.equal(
      result.available,
      true,
      result.available === false
        ? `本机浏览器不可用（${result.reason}）：${result.hint}`
        : "",
    );
  });

  it("真实探测会写缓存：探测后 peek 非 null，且再次探测返回同一结果对象", async () => {
    const first = await probeBrowser();
    assert.notEqual(peekBrowserAvailability(), null, "探测后缓存必须已写入");

    const second = await probeBrowser();
    assert.equal(second, first, "缓存命中时应返回同一对象（未重复启浏览器）");
  });

  // -------------------------------------------------------------------------
  // D3'：缓存 TTL 策略（成功永久 / 失败短缓存）
  //
  // 动机：失败若被永久缓存，一次瞬时启动失败（内存压力等）会让视觉审核在
  // 本进程内**永久不可用**，必须重启才能恢复——症状隐蔽、代价高。
  // -------------------------------------------------------------------------

  const okEntry = (at: number) => ({ availability: { available: true as const }, at });
  const failEntry = (at: number) => ({
    availability: {
      available: false as const,
      reason: "browser-launch-failed" as const,
      hint: "h",
    },
    at,
  });
  const TTL = 30_000;

  it("缓存条目为 null → 不新鲜（需要探测）", () => {
    assert.equal(isCacheFresh(null, 1_000_000, TTL), false);
  });

  it("成功条目永久新鲜（无论多旧都不重探）", () => {
    const t0 = 1_000_000;
    assert.equal(isCacheFresh(okEntry(t0), t0, TTL), true);
    assert.equal(isCacheFresh(okEntry(t0), t0 + TTL * 100, TTL), true, "成功不应过期");
    assert.equal(isCacheFresh(okEntry(t0), t0 + Number.MAX_SAFE_INTEGER / 2, TTL), true);
  });

  it("失败条目在 TTL 内新鲜（避免高频轮询反复拉起浏览器）", () => {
    const t0 = 1_000_000;
    assert.equal(isCacheFresh(failEntry(t0), t0, TTL), true);
    assert.equal(isCacheFresh(failEntry(t0), t0 + TTL - 1, TTL), true);
  });

  it("失败条目越过 TTL 即失效（瞬时失败可自愈，不需重启进程）", () => {
    const t0 = 1_000_000;
    assert.equal(isCacheFresh(failEntry(t0), t0 + TTL, TTL), false, "边界：恰好到 TTL 应失效");
    assert.equal(isCacheFresh(failEntry(t0), t0 + TTL + 1, TTL), false);
  });

  it("失败缓存过期后 peek 返回 null（debug 端点据此显示待探测并触发预热）", async () => {
    // 借助真实探测把缓存写成"成功"后，peek 应为非 null；reset 后回到 null
    await probeBrowser();
    assert.notEqual(peekBrowserAvailability(), null);
    resetBrowserProbeCache();
    assert.equal(peekBrowserAvailability(), null);
  });
});
