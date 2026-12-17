/**
 * viz-intent-requirement.test.ts — S6.1 / S6.2：意图声明要求的**唯一出处**与条件化。
 *
 * ## 本文件在 S6.2 搬迁后改了断言方向
 * 原来断言"要求写在 `INTRO_ITEMS_*` / `VIZ_STYLE_*_NOTE` 里"。
 * 但那样 `visual_review_mode = "off"` 时提示词**仍会**要求标属性 ⇒ 违背
 * S5 通过标准的"`off` 档 = 提示词无痕"。
 *
 * 现在要求**只在**条件变体 `VISUAL_SELF_CHECK_NOTE` 里，所以断言反过来：
 *  · 变体里**有**完整要求
 *  · 那三处常量里**没有**（这才叫无痕）
 *  · `when` 在 off / 缺席时**不触发**
 *
 * 本文件只钉文本与求值，不涉及 LLM。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { INTRO_ITEMS_ANIMATION, INTRO_ITEMS_DIAGRAM } from "./context-prompts.js";
import {
  HTML_AUTHORING_RUNN_VARIANTS,
  VISUAL_SELF_CHECK_NOTE,
  VIZ_STYLE_ANIMATION_NOTE,
  VIZ_STYLE_AUTO_NOTE,
  VIZ_STYLE_DIAGRAM_NOTE,
  resolveRunNVariants,
} from "./skills/html-authoring/variants.js";

const SELF = HTML_AUTHORING_RUNN_VARIANTS.find((v) => v.id === "visual-self-check")!;
/** 要求曾经散落的那四处（搬迁后都该是干净的）。 */
const FORMER_HOMES: ReadonlyArray<[string, string]> = [
  ["INTRO_ITEMS_DIAGRAM.item1", INTRO_ITEMS_DIAGRAM.item1],
  ["INTRO_ITEMS_ANIMATION.item1", INTRO_ITEMS_ANIMATION.item1],
  ["VIZ_STYLE_DIAGRAM_NOTE", VIZ_STYLE_DIAGRAM_NOTE],
  ["VIZ_STYLE_ANIMATION_NOTE", VIZ_STYLE_ANIMATION_NOTE],
  ["VIZ_STYLE_AUTO_NOTE", VIZ_STYLE_AUTO_NOTE],
];

describe("S6.2 意图声明要求只在条件变体里", () => {
  it("变体存在且是**条件段**", () => {
    assert.ok(SELF !== undefined, "应有 visual-self-check 变体");
    assert.equal(SELF.when({}), false, "env 空 ⇒ 不该出现");
  });

  it("变体里有完整要求（属性名 + 两种 kind + 可核对）", () => {
    assert.match(VISUAL_SELF_CHECK_NOTE, /data-viz-intent/);
    assert.match(VISUAL_SELF_CHECK_NOTE, /data-viz-kind/);
    assert.match(VISUAL_SELF_CHECK_NOTE, /"diagram"/);
    assert.match(VISUAL_SELF_CHECK_NOTE, /"animation"/);
    assert.match(VISUAL_SELF_CHECK_NOTE, /可核对/);
  });

  it("【核心·S5 通过标准】visualReviewMode 缺席 / off ⇒ 变体不出现", () => {
    assert.equal(SELF.when({ visualReviewMode: undefined }), false);
    assert.equal(SELF.when({ visualReviewMode: "off" }), false);
  });

  it("auto / always ⇒ 出现", () => {
    assert.equal(SELF.when({ visualReviewMode: "auto" }), true);
    assert.equal(SELF.when({ visualReviewMode: "always" }), true);
  });

  it("【K1 反重叠】与 always-review 互斥", () => {
    const both = {
      visualReviewMode: "always" as const,
      reviewAnimationMode: "always" as const,
      introGenerationMode: "single-file" as const,
    };
    assert.equal(SELF.when(both), false, "always-review 已占位 ⇒ 本段让位");
    // P2：always-review 不再限 single-file ⇒ simple+always 同样让位；auto 才出现。
    assert.equal(SELF.when({ ...both, introGenerationMode: "simple" }), false);
    assert.equal(SELF.when({ ...both, reviewAnimationMode: "auto" }), true);
  });

  it("【核心·无痕】五处旧住址都**不再**提 data-viz-intent", () => {
    for (const [name, text] of FORMER_HOMES) {
      assert.ok(!text.includes("data-viz-intent"), `${name} 不该再提要求（否则 off 档不无痕）`);
      assert.ok(!text.includes("data-viz-kind"), `${name} 不该再提要求`);
    }
  });

  it("【集成】off 档下整份 variants 输出里没有任何意图声明要求", () => {
    const off = resolveRunNVariants(HTML_AUTHORING_RUNN_VARIANTS, { visualReviewMode: "off" });
    assert.ok(!off.includes("data-viz-intent"), "off 档必须无痕");
    assert.ok(!off.includes("会自动做一次视觉检查"));
  });

  it("【集成】auto 档下要求出现且**只出现一次**（不重复堆叠）", () => {
    const auto = resolveRunNVariants(HTML_AUTHORING_RUNN_VARIANTS, { visualReviewMode: "auto" });
    assert.ok(auto.includes("data-viz-intent"), "auto 档应出现");
    assert.equal(auto.split("data-viz-intent").length - 1, 1, "同一要求不应重复出现");
  });

  it("措辞从属化：用「附加」而非另起主标题（不与 K1 anchor 争主语）", () => {
    assert.match(VISUAL_SELF_CHECK_NOTE, /^### 附加/);
  });
});

describe("S6.1 原有要求未被破坏（常量回归）", () => {
  it("容器类名仍在", () => {
    assert.match(INTRO_ITEMS_DIAGRAM.item1, /animation-container/);
    assert.match(INTRO_ITEMS_ANIMATION.item1, /animation-container/);
    assert.match(INTRO_ITEMS_ANIMATION.item1, /interactive/);
  });

  it("三档风格钉子语义未串（diagram 档不说动图要求、animation 档不说静态）", () => {
    assert.ok(!VIZ_STYLE_DIAGRAM_NOTE.includes("尽量做动图"));
    assert.ok(!VIZ_STYLE_ANIMATION_NOTE.includes("一律用静态示意图"));
  });

  it("两种模式的 item1 不雷同", () => {
    assert.notEqual(INTRO_ITEMS_DIAGRAM.item1, INTRO_ITEMS_ANIMATION.item1);
  });

  it("auto 档的占位符仍在（求值时会替换）", () => {
    assert.match(VIZ_STYLE_AUTO_NOTE, /\{\{PAGE_GEN_FALLBACK\}\}/);
  });
});
