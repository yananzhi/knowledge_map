/**
 * critic-llm.test.ts — S2.4：critic LLM 解析 + 能力门（fail-closed）+ 首败熔断。
 *
 * 覆盖 D1（8 个取值）与 D2（5 个取值）。全部纯函数，零依赖、极快。
 *
 * 本文件是纯逻辑，可进 smoke manifest（无 chromium、无网络）。
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { LLMConfig } from "../../../services/llm/llm.js";
import {
  CRITIC_UNAVAILABLE_HINTS,
  breakerKey,
  declaresVision,
  isBreakerOpen,
  isUsableForVision,
  isVisionCapabilityError,
  openBreaker,
  resetCriticBreaker,
  resolveCriticLlm,
} from "./critic-llm.js";

/** 造一个 LLM 配置。 */
function llm(over: Partial<LLMConfig> = {}): LLMConfig {
  return {
    protocol: "openai",
    provider: "opencode-go",
    model: "deepseek-v4.1-flash",
    api_key: "sk-test",
    base_url: "https://opencode.ai/zen/go/v1",
    ...over,
  };
}

describe("critic-llm / D1 能力门（fail-closed）", () => {
  beforeEach(() => resetCriticBreaker());

  it("① 显式指定 + vision:true + 有 key → 用它", () => {
    const r = resolveCriticLlm(
      { llms: { mine: llm({ vision: true }) }, visualReviewLlm: "mine" },
      "auto",
    );
    assert.equal(r.ok, true);
    assert.equal(r.ok === true && r.name, "mine");
  });

  it("② 显式指定但 vision!==true → 跳过（不悄悄换模型）", () => {
    const r = resolveCriticLlm(
      { llms: { mine: llm({ vision: false }), other: llm({ vision: true }) }, visualReviewLlm: "mine" },
      "auto",
    );
    assert.equal(r.ok, false);
    assert.equal(r.ok === false && r.reason, "named-llm-lacks-vision");
    assert.match(r.ok === false ? r.hint : "", /支持图片/);
  });

  it("③ 显式指定了不存在的名字 → 跳过并说明", () => {
    const r = resolveCriticLlm({ llms: { a: llm({ vision: true }) }, visualReviewLlm: "ghost" }, "auto");
    assert.equal(r.ok, false);
    assert.equal(r.ok === false && r.reason, "named-llm-not-found");
  });

  it("④ 未指定 + 唯一 vision:true → 自动选它", () => {
    const r = resolveCriticLlm({ llms: { only: llm({ vision: true }) }, visualReviewLlm: undefined }, "auto");
    assert.equal(r.ok, true);
    assert.equal(r.ok === true && r.name, "only");
  });

  it("⑤ 未指定 + 多个 vision:true → 按名字排序取首个（确定性，不依赖对象键序）", () => {
    // 刻意让插入序与字典序相反，锁"排序而非键序"
    const llms = { zeta: llm({ vision: true }), alpha: llm({ vision: true }) };
    const r1 = resolveCriticLlm({ llms, visualReviewLlm: undefined }, "auto");
    const r2 = resolveCriticLlm({ llms: { alpha: llm({ vision: true }), zeta: llm({ vision: true }) }, visualReviewLlm: undefined }, "auto");
    assert.equal(r1.ok === true && r1.name, "alpha");
    assert.equal(r2.ok === true && r2.name, "alpha", "两次结果必须一致");
  });

  it("⑥ 未指定 + 没有任何 vision:true → 跳过并提示去勾选", () => {
    const r = resolveCriticLlm(
      { llms: { a: llm({ vision: false }), b: llm() }, visualReviewLlm: undefined },
      "auto",
    );
    assert.equal(r.ok, false);
    assert.equal(r.ok === false && r.reason, "no-vision-capable-llm");
    assert.match(r.ok === false ? r.hint : "", /勾选/);
  });

  it("⑦【关键】vision 缺席（老配置）→ **跳过**，不得当放行", () => {
    const r = resolveCriticLlm({ llms: { legacy: llm() }, visualReviewLlm: undefined }, "auto");
    assert.equal(r.ok, false, "缺席 = 未知 ⇒ fail-closed");
    assert.equal(
      declaresVision(llm()),
      false,
      "declaresVision 只在严格 true 时为真",
    );
  });

  it("⑧ 声明了 vision 但没 key → missing-api-key（与「未声明」给出不同修复动作）", () => {
    const r = resolveCriticLlm(
      { llms: { nokey: llm({ vision: true, api_key: "" }) }, visualReviewLlm: undefined },
      "auto",
    );
    assert.equal(r.ok, false);
    assert.equal(r.ok === false && r.reason, "missing-api-key");
    assert.notEqual(
      CRITIC_UNAVAILABLE_HINTS["missing-api-key"],
      CRITIC_UNAVAILABLE_HINTS["no-vision-capable-llm"],
    );
  });

  it("mode=off → 直接不可用（兜底门）", () => {
    const r = resolveCriticLlm({ llms: { a: llm({ vision: true }) }, visualReviewLlm: undefined }, "off");
    assert.equal(r.ok, false);
    assert.equal(r.ok === false && r.reason, "mode-off");
  });

  it("空 llms → no-llm-configured", () => {
    const r = resolveCriticLlm({ llms: {}, visualReviewLlm: undefined }, "auto");
    assert.equal(r.ok, false);
    assert.equal(r.ok === false && r.reason, "no-llm-configured");
  });

  it("llms 为 undefined → 不崩，归为 no-llm-configured", () => {
    const r = resolveCriticLlm({ llms: undefined, visualReviewLlm: undefined }, "auto");
    assert.equal(r.ok, false);
    assert.equal(r.ok === false && r.reason, "no-llm-configured");
  });

  it("每个不可用原因都有非空且含可执行动作的 hint", () => {
    for (const [reason, hint] of Object.entries(CRITIC_UNAVAILABLE_HINTS)) {
      assert.ok(hint.length > 0, `${reason} 的 hint 不能为空`);
    }
    assert.match(CRITIC_UNAVAILABLE_HINTS["no-vision-capable-llm"], /修复/);
    assert.match(CRITIC_UNAVAILABLE_HINTS["named-llm-not-found"], /修复/);
  });

  it("isUsableForVision：能力与 key 都齐备才算可用", () => {
    assert.equal(isUsableForVision(llm({ vision: true })), true);
    assert.equal(isUsableForVision(llm({ vision: true, api_key: "" })), false);
    assert.equal(isUsableForVision(llm({ vision: false })), false);
    assert.equal(isUsableForVision(llm()), false);
    assert.equal(isUsableForVision(undefined), false);
  });
});

describe("critic-llm / D2 首败熔断", () => {
  beforeEach(() => resetCriticBreaker());

  it("打开熔断后 isBreakerOpen 为真", () => {
    const c = llm();
    assert.equal(isBreakerOpen(c), false);
    openBreaker(c);
    assert.equal(isBreakerOpen(c), true);
  });

  it("【关键】不同 (provider, model) 互不影响", () => {
    const a = llm({ provider: "p1", model: "m1" });
    const b = llm({ provider: "p2", model: "m2" });
    const sameProviderOtherModel = llm({ provider: "p1", model: "m2" });
    openBreaker(a);
    assert.equal(isBreakerOpen(a), true);
    assert.equal(isBreakerOpen(b), false, "换 provider 应重试");
    assert.equal(isBreakerOpen(sameProviderOtherModel), false, "换 model 应重试");
  });

  it("重复打开是幂等的", () => {
    const c = llm();
    openBreaker(c);
    openBreaker(c);
    openBreaker(c);
    assert.equal(isBreakerOpen(c), true);
  });

  it("reset 后清空（测试隔离）", () => {
    const c = llm();
    openBreaker(c);
    resetCriticBreaker();
    assert.equal(isBreakerOpen(c), false);
  });

  it("breakerKey 由 provider + model 组成", () => {
    assert.equal(breakerKey(llm({ provider: "p", model: "m" })), "p::m");
  });
});

describe("critic-llm / isVisionCapabilityError（熔断判据）", () => {
  it("识别能力缺失类错误（审查修复 A2：只用具体短语，且补了词序变体与中文）", () => {
    for (const msg of [
      "This model does not support image input",
      "unsupported image content",
      "image is not supported",
      "images are not supported",
      "this model is text-only",
      "only text input is supported",
      "模型不支持图片输入",
      "当前模型仅支持文本输入",
      "该模型无法处理图片",
    ]) {
      assert.equal(isVisionCapabilityError(new Error(msg)), true, `应识别: ${msg}`);
    }
  });

  it("【审查修复 A2】不再把过宽的词当能力缺失（曾误熔断可恢复错误）", () => {
    for (const msg of [
      "insufficient balance for vision model",
      "vision 通道限流",
      "multimodal request timeout",
      "invalid content type: application/json",
      "gpt-500-preview not found",
    ]) {
      assert.equal(isVisionCapabilityError(new Error(msg)), false, `不应熔断: ${msg}`);
    }
  });

  it("【关键】瞬时故障**不得**被判为能力缺失（否则一次抖动永久废掉功能）", () => {
    for (const msg of [
      "request timed out",
      "ECONNRESET",
      "socket hang up",
      "fetch failed",
      "429 rate limit exceeded",
      "503 Service Unavailable",
      "502 Bad Gateway",
    ]) {
      assert.equal(isVisionCapabilityError(new Error(msg)), false, `误判为能力缺失: ${msg}`);
    }
  });

  it("未知错误不熔断（保守：宁可不熔断也不误熔断）", () => {
    assert.equal(isVisionCapabilityError(new Error("something weird happened")), false);
    assert.equal(isVisionCapabilityError("plain string error"), false);
  });

  it("瞬时词优先：同时含能力词与超时词时判为瞬时", () => {
    assert.equal(
      isVisionCapabilityError(new Error("image input check timed out")),
      false,
      "含 timeout ⇒ 瞬时，不熔断",
    );
  });
});
