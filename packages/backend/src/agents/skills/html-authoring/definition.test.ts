/**
 * definition.test.ts — html-authoring 定义锁（TC-M13-9/10）。
 *
 * 两件事：
 *  ① **反重叠**（TC-M13-9）：Skill instructions 里**不得**出现 review 子代理的 K1 方法论措辞
 *     （那是 `sub-agent/review-spec.ts` 的职责，两处存必然"改一处漏一处"）；
 *  ② **逐字搬运锁**（TC-M13-10）：从 BASE / SINGLE_FILE 搬来的 7 段必须一字不差地留在 instructions 里。
 *
 * ② 为什么用"总字符数 + 段落标题 + 每段首句"而不是整段复制一份金标：
 *    整段复制 = 同一份 3.2KB 文本存两处，将来改 Skill 要改两处，反而制造新的"改一处漏一处"。
 *    **总字符数**足以抓住任何标点/空白/换行漂移（这是"逐字搬运"真正会犯的错），
 *    标题与首句只用于让失败信息可读。**这是刻意的字节锁：改动 Skill 内容时请同步更新该常量。**
 *
 * ⚠️ K1 锚点清单是 **2026-09-18 实测**得出的（见 `plan/tmp/2026-09-18-m13-implement.log.md` T5）：
 *    `postToHost` / `checkAnswers` **不可作锚点**——它们合法地出现在搬来的 `### HTML 内容规范` 里；
 *    `data-answer` / `data-explanation` 可作锚点，因为它们所在的「考试/练习页面规范」本刀留在 BASE。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { HTML_AUTHORING_SKILL, HTML_AUTHORING_SKILL_NAME } from "./definition.js";

/** review 子代理 K1 独有措辞（禁出现在本 Skill）——逐条实测过"当前不在 instructions 里"。 */
const K1_ANCHORS = [
  "CSS 作用域泄漏",
  "零尺寸容器",
  "requestAnimationFrame",
  "审核优先原则",
  "=== 动画审核检查清单 ===",
  "=== 出题审核检查清单 ===",
  "考试页面绝对禁止项",
  "=== 输出格式（必须遵守） ===",
  "editsApplied",
] as const;

/** 从 BASE_SYSTEM_PROMPT（6 段）与 SINGLE_FILE_INTRO_PROMPT（K2 1 段）逐字搬来的段落标题。
 * D-M13-9(a)（2026-09-21）：推荐模式段是 create_node 的 Core 引导，已搬回 BASE，此处剔除。 */
const MIGRATED_HEADINGS = [
  "### HTML 修复工具链",
  "### HTML 内容规范",
  "### 主页面模板提供的 CSS 类",
  "### 多页面创建策略",
  "### HTML内容保留规则",
  "### 动画/交互审核与修复",
] as const;

/**
 * Skill instructions 总字符数锁。
 *
 * 变更历史：
 *   · 4012 —— M13 T5~T8 逐字搬运完成时的基线（TC-M13-10）。
 *   · 4421 —— 2026-09-19 新增 `### 更新已有页面（选工具 + 文件名硬规则）` 一段
 *     （bug: update_node 隐式新建页面导致绑定漂移，§12.6 阶段 5）。
 *     **搬来的 7 段文字一字未动**，只在 MIGRATED-END 之后追加了新段落。
 *   · 4069 —— 2026-09-21 D-M13-9(a)：推荐模式段正文搬回 BASE（352 字符，逐字比对 pre-M13 原文一致），
 *     Skill 内只留"已搬回"标记注释（不在 instructions 里）。4421 − 352 = 4069。
 *   · 4080 —— B3：quiz 分工，"出一页练习/选项重复"一路让给 quiz Skill（manifest + 何时用/不要用改述）。
 *   · 4077 —— P2：K2 改教 review_page（review_animation 下线）：工具链 1 行 + 审核段
 *     calls/focus/选档 3 处改述，其余逐字未动（MIGRATED 标题全在）。
 *   · 4084 —— P4：何时用加"审核"触发词（R-T2 真机暴露选路缺口：manifest 无审核字样，
 *     "审核一下这页" 激活不了 Skill；manifest description 同步加）。
 */
const INSTRUCTIONS_CHARS = 4084;

describe("M13 html-authoring 定义", () => {
  it("manifest 合法：kebab-case 名 / 非空 description / version 1", () => {
    assert.equal(HTML_AUTHORING_SKILL.manifest.name, HTML_AUTHORING_SKILL_NAME);
    assert.equal(HTML_AUTHORING_SKILL_NAME, "html-authoring");
    assert.match(HTML_AUTHORING_SKILL.manifest.name, /^[a-z]+(-[a-z]+)*$/);
    assert.ok(HTML_AUTHORING_SKILL.manifest.description.trim().length > 0);
    assert.equal(HTML_AUTHORING_SKILL.manifest.version, 1);
  });

  it("toolGroups 只声明单槽位 html-authoring（get_node 不在内，它留 BASE）", () => {
    assert.deepEqual(HTML_AUTHORING_SKILL.toolGroups, ["html-authoring"]);
  });

  it("TC-M13-9 反重叠：instructions 不含 review 子代理 K1 的检查清单/输出格式措辞", () => {
    for (const anchor of K1_ANCHORS) {
      assert.ok(
        !HTML_AUTHORING_SKILL.instructions.includes(anchor),
        `instructions 不得出现 K1 锚点「${anchor}」——那是 review-spec.ts 的职责（两处存必然改一处漏一处）`,
      );
    }
    // 反向：K2（派发策略）必须在——否则"review 并入 html-authoring"没落地
    assert.ok(HTML_AUTHORING_SKILL.instructions.includes("review_page"), "K2 应含 review_page 派发说明");
    assert.ok(HTML_AUTHORING_SKILL.instructions.includes("focus"), "K2 应含 focus 选档说明");
    assert.ok(!HTML_AUTHORING_SKILL.instructions.includes("review_animation"), "K2 不得再教已下线的 review_animation");
  });

  it("TC-M13-10 逐字搬运锁：搬迁段齐全 + instructions 总字符数不变", () => {
    for (const h of MIGRATED_HEADINGS) {
      assert.ok(
        HTML_AUTHORING_SKILL.instructions.includes(h),
        `搬来的段落「${h}」不见了——逐字搬运被破坏`,
      );
    }
    const actual = [...HTML_AUTHORING_SKILL.instructions].length;
    assert.equal(
      actual,
      INSTRUCTIONS_CHARS,
      `instructions 字符数变了（${actual} vs 锁定的 ${INSTRUCTIONS_CHARS}）：` +
        "若不是有意改 Skill 内容，说明发生标点/空白/换行漂移（逐字搬运被破坏）。" +
        "有意改动请同步更新 INSTRUCTIONS_CHARS 与 plan/tmp/2026-09-18-m13-baseline.md。",
    );
  });

  it("介绍页风格段不在静态 instructions（T11 已搬进 runN variants，见 variants.ts）", () => {
    for (const a of ["### 介绍页面（page:intro）内容要求", "{{PAGE_GEN_ITEM1}}", "{{PAGE_GEN_ITEM5}}"]) {
      assert.ok(!HTML_AUTHORING_SKILL.instructions.includes(a), `「${a}」依赖占位符替换，不得进静态 instructions（走 runN variants 求值）`);
    }
  });

  it("T11：介绍页要求段在 runN variants（含占位符原文，求值时替换）", async () => {
    const { HTML_AUTHORING_RUNN_VARIANTS, resolveRunNVariants } = await import("./variants.js");
    const req = HTML_AUTHORING_RUNN_VARIANTS.find((v) => v.id === "intro-requirements");
    assert.ok(req, "intro-requirements variant 在席");
    assert.ok(req.text.includes("{{PAGE_GEN_ITEM1}}"), "variant 保留占位符原文");
    const resolved = resolveRunNVariants(HTML_AUTHORING_RUNN_VARIANTS, { pageGenerationStyle: "diagram" });
    assert.ok(resolved.includes("用 SVG 或 CSS 绘制示意图"), "diagram 缺省替换生效");
    assert.ok(!resolved.includes("{{PAGE_GEN_ITEM"), "占位符已替换");
  });

  it("B2 单源：review_page description 只留参数表（K2 住 Skill）", async () => {
    const { makeHtmlChainTools } = await import("../../tools/html-tools.js");
    const tools = makeHtmlChainTools({ userId: "u", dataDir: "d" } as never);
    assert.equal(tools.review_animation, undefined, "review_animation 已下线");
    const desc = String(tools.review_page.description);
    for (const bad of ["使用场景", "出题后检查", "生成页面后主动审查", "什么不该派", "失败怎么重试", "返回后怎么转述"]) {
      assert.ok(!desc.includes(bad), `description 不得复述 K2「${bad}」——那是 Skill 的职责`);
    }
    assert.ok(desc.includes("html-authoring Skill"), "description 应指回 Skill");
    for (const f of ["diagram", "latex", "visual", "all"]) {
      assert.ok(desc.includes(f), `参数表应含 focus 档 ${f}`);
    }
  });
});
