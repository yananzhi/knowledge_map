/**
 * variants.test.ts — 可视化风格三档（显式动图 / 显式示意图 / auto 自选）。
 *
 * 覆盖用户需求：
 *  1. 用户消息点名动图 → 动图提示词；点名示意图 → 示意图提示词；
 *  2. 用户啥都没说 → auto，由 LLM 按章节内容自选（决策规则进提示词）；
 *  3. 旧行为兼容：env 缺省（undefined）仍按 diagram 求值。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  HTML_AUTHORING_RUNN_VARIANTS,
  INTRO_ITEMS_AUTO,
  detectPageStyleIntent,
  resolveEffectivePageStyle,
  resolveIntroItems,
  resolveRunNVariants,
} from "./variants.js";

describe("P2 审核开关 variant（always 强制 / off 门禁）", () => {
  it("always 不限生成模式：一律注入强制审核块（调 review_page）", () => {
    for (const mode of ["simple", "single-file"] as const) {
      const runN = resolveRunNVariants(HTML_AUTHORING_RUNN_VARIANTS, {
        introGenerationMode: mode,
        reviewAnimationMode: "always",
        pageGenerationStyle: "diagram",
      });
      assert.ok(runN.includes("自动审核模式已启用"), `${mode} 应有强制块`);
      assert.ok(runN.includes("review_page"), `${mode} 强制块应调 review_page`);
      assert.ok(!runN.includes("review_animation"), `${mode} 不得再提已下线的 review_animation`);
    }
  });

  it("off 注入关闭档行为（禁主动派 + 复习/判分区分），无强制块", () => {
    const runN = resolveRunNVariants(HTML_AUTHORING_RUNN_VARIANTS, {
      introGenerationMode: "simple",
      reviewAnimationMode: "off",
      pageGenerationStyle: "diagram",
    });
    assert.ok(runN.includes("禁止"), "off 应有门禁");
    assert.ok(runN.includes("明确要求"), "off 应说明显式要求例外");
    assert.ok(runN.includes("复习"), "off 应区分复习/判分");
    assert.ok(!runN.includes("自动审核模式已启用"), "off 不应有强制块");
  });

  it("auto 两段都不注入", () => {
    const runN = resolveRunNVariants(HTML_AUTHORING_RUNN_VARIANTS, {
      introGenerationMode: "simple",
      reviewAnimationMode: "auto",
      pageGenerationStyle: "diagram",
    });
    assert.ok(!runN.includes("自动审核模式已启用"), "auto 无强制块");
    assert.ok(!runN.includes("关闭档审核行为"), "auto 无关闭段");
  });
});

describe("detectPageStyleIntent（用户消息显式意图）", () => {
  it("点名动图/动画 → animation", () => {
    assert.equal(detectPageStyleIntent("给我做个动图讲解光的传播"), "animation");
    assert.equal(detectPageStyleIntent("想要一个动画演示小球滑动"), "animation");
    assert.equal(detectPageStyleIntent("做个可交互的页面"), "animation");
  });

  it("点名示意图/静态 → diagram", () => {
    assert.equal(detectPageStyleIntent("画个示意图就行"), "diagram");
    assert.equal(detectPageStyleIntent("静态图就好，生成快点"), "diagram");
  });

  it("否定动图 → diagram（不要动画，静态图就好）", () => {
    assert.equal(detectPageStyleIntent("不要动画，静态图就好"), "diagram");
    assert.equal(detectPageStyleIntent("别做动图，太慢了"), "diagram");
  });

  it("啥都没说 → null", () => {
    assert.equal(detectPageStyleIntent("介绍一下分数"), null);
    assert.equal(detectPageStyleIntent(""), null);
    assert.equal(detectPageStyleIntent(undefined), null);
  });

  it("两边都点名 → both（交给 auto 裁决）", () => {
    assert.equal(detectPageStyleIntent("动图和示意图都要"), "both");
  });
});

describe("resolveEffectivePageStyle（显式优先，无要求走 auto）", () => {
  it("显式动图压过全局 diagram 设置", () => {
    assert.deepEqual(resolveEffectivePageStyle("来个动图", "diagram"), { style: "animation", fallback: "diagram" });
  });

  it("显式示意图压过全局 animation 设置", () => {
    assert.deepEqual(resolveEffectivePageStyle("示意图就行", "animation"), { style: "diagram", fallback: "animation" });
  });

  it("无要求 → auto，fallback 取全局设置", () => {
    assert.deepEqual(resolveEffectivePageStyle("介绍一下分数", "diagram"), { style: "auto", fallback: "diagram" });
    assert.deepEqual(resolveEffectivePageStyle("介绍一下分数", "animation"), { style: "auto", fallback: "animation" });
    assert.deepEqual(resolveEffectivePageStyle("介绍一下分数", undefined), { style: "auto", fallback: "diagram" });
  });
});

describe("auto 档提示词（含决策规则 + fallback 占位符）", () => {
  it("INTRO_ITEMS_AUTO 教按内容自选，不默认全做动图", () => {
    assert.ok(INTRO_ITEMS_AUTO.item1.includes("按需选择"), "item1 应含自选说明");
    assert.ok(INTRO_ITEMS_AUTO.item1.includes("不要默认全做动图"), "item1 应压住动图默认");
  });

  it("runN auto 含自选决策规则 + fallback 已替换 + 无残留占位符", () => {
    const runN = resolveRunNVariants(HTML_AUTHORING_RUNN_VARIANTS, {
      introGenerationMode: "simple",
      reviewAnimationMode: "off",
      pageGenerationStyle: "auto",
      pageGenerationStyleFallback: "diagram",
    });
    assert.ok(runN.includes("按内容自选"), "auto 风格钉子在");
    assert.ok(runN.includes("时序变化"), "决策规则在（动图侧）");
    assert.ok(runN.includes("静态关系"), "决策规则在（示意图侧）");
    assert.ok(runN.includes("偏向静态示意图"), "fallback diagram 已替换");
    assert.ok(!runN.includes("{{PAGE_GEN_"), "占位符无残留");
    assert.ok(!runN.includes("3倍以上"), "永不要求 3x 内容");
  });

  it("runN auto + fallback animation 偏向动图", () => {
    const runN = resolveRunNVariants(HTML_AUTHORING_RUNN_VARIANTS, {
      pageGenerationStyle: "auto",
      pageGenerationStyleFallback: "animation",
    });
    assert.ok(runN.includes("偏向动图"), "fallback animation 已替换");
  });

  it("显式 animation 档不受 auto 规则污染", () => {
    const runN = resolveRunNVariants(HTML_AUTHORING_RUNN_VARIANTS, {
      introGenerationMode: "simple",
      reviewAnimationMode: "off",
      pageGenerationStyle: "animation",
    });
    assert.ok(runN.includes("互动可视化"), "animation item1 在");
    assert.ok(runN.includes("动图为主"), "animation 风格钉子在");
    assert.ok(!runN.includes("按内容自选"), "animation 不应含 auto 自选规则");
    assert.ok(!runN.includes("用 SVG 或 CSS 绘制示意图"), "animation 不用 diagram item1");
  });

  it("旧行为兼容：env 缺省仍按 diagram 求值", () => {
    const runN = resolveRunNVariants(HTML_AUTHORING_RUNN_VARIANTS, {});
    assert.ok(runN.includes("用 SVG 或 CSS 绘制示意图"), "缺省 diagram item1");
    assert.ok(runN.includes("示意图为主"), "缺省 diagram 风格钉子在");
    assert.ok(!runN.includes("动画可能有 bug"), "缺省不用 animation item1");
    assert.ok(!runN.includes("{{PAGE_GEN_"), "占位符无残留");
  });

  it("resolveIntroItems 兼容旧两参调用", () => {
    assert.ok(resolveIntroItems("1. {{PAGE_GEN_ITEM1}}", "diagram").includes("示意图"));
    assert.ok(resolveIntroItems("1. {{PAGE_GEN_ITEM1}}", "animation").includes("互动可视化"));
  });
});
