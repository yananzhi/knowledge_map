/**
 * html-authoring-slot.test.ts — M13：把 html 链从 BASE 摘出、改由 Skill 槽位懒加载。
 *
 * 覆盖 TC-M13-1/2/3/5（设计文档 §6）：
 *  · TC-M13-1 槽位 `"html-authoring"` 解析出 5 件、序即装配序；
 *  · TC-M13-2 BASE 不再常驻 html 链 5 件，但 `get_node` 必须留常驻；
 *  · TC-M13-3 BASE_SYSTEM_PROMPT 删掉 6 段 HTML 域提示词后为 6098 字符（8790−2686−6换行；介绍页要求段留 BASE 见 D-M13-2）；
 *  · TC-M13-5 P2 新语义：三档全注册（门禁下沉到 description，不再删 key）。
 *
 * 归属说明（为什么单独立文件而不是塞进 tool-slots.test.ts / tool-order-snapshot.test.ts）：
 *  · `tool-slots.test.ts` 是 M11-D1 的"槽位形态"锁，本文件是 M13 的"搬迁"锁，关注点不同；
 *  · `tool-order-snapshot.test.ts` 是**字节锁**，它的 BASE 常量在 T9 统一回锚，
 *    这里只做"搬迁语义"断言，避免同一期望值在两处维护。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { loadSkillToolGroups } from "./tool-slots.js";
import { BASE_SYSTEM_PROMPT } from "../context-prompts.js";
import { createAgentTools } from "../tools/index.js";
import type { ToolContext } from "../tools/context.js";

const USER = "m13-slot-user";
const DATA_DIR = path.join(process.cwd(), "data-test-m13-nonexistent");

/** html 链的 6 件（`get_node` 不在内——它留 BASE，见 D-M13-3）。
 *  P2：审核位由 `review_page` 顶替 `review_animation`（同槽位，序不变）。
 *  P1-5：`insert_html` 插在 `edit_html` 之后（写工具相邻）。 */
const HTML_CHAIN = [
  "search_html",
  "read_html_range",
  "edit_html",
  "insert_html",
  "explore_html",
  "review_page",
] as const;

/** 最小 LOAD_CTX（本槽位只读 ctx.reviewAnimationMode；其余字段不消费）。 */
function loadCtx(reviewAnimationMode?: "off" | "auto" | "always") {
  return {
    toolCtx: {
      userId: USER,
      dataDir: DATA_DIR,
      ...(reviewAnimationMode ? { reviewAnimationMode } : {}),
    } as unknown as ToolContext,
  };
}

/** BASE 工具集（`introGenerationMode` 不传 ⇒ 无 `plan_intro_page`，与字节锁同形状）。 */
function baseToolKeys(): string[] {
  const tools = createAgentTools(
    USER,
    DATA_DIR,
    undefined, // introGenerationMode
    undefined, // llmConfig
    undefined, // introModelOverride
    undefined, // quizEvalModelOverride
    undefined, // rawLog
    undefined, // abortSignal
    undefined, // reviewModelOverride
    undefined, // reviewAnimationMode
    undefined, // learningModelOverride
    undefined, // selectedNodeId
  );
  return Object.keys(tools);
}

describe("M13 html-authoring 槽位（懒加载 html 链）", () => {
  it("TC-M13-1 槽位解析出 6 件 html 链，数组序 = 装配序", () => {
    const keys = Object.keys(loadSkillToolGroups(["html-authoring"], loadCtx()));
    assert.deepEqual(keys, [...HTML_CHAIN]);
  });

  it("TC-M13-2 BASE 不再常驻 html 链 6 件；get_node 必须留常驻", () => {
    const keys = baseToolKeys();
    for (const name of HTML_CHAIN) {
      assert.ok(!keys.includes(name), `${name} 不应再常驻 BASE（M13 已改为槽位懒加载）`);
    }
    assert.ok(keys.includes("get_node"), "get_node 是通用节点读取器，必须留 BASE（D-M13-3）");
    // BASE 的其余部分：map 12 + get_node 1 + meta 2 + profile 4 + ask 1 = 20
    // （map 组 2026-09-19 由 10 增为 11：新增 combine_pages；B3 quiz 2 件移出 BASE）
    // 2026-10-01（88026f7e「内置依赖树」）：knowledge 组 2 件常驻
    // （`get_learning_prerequisites` / `search_knowledge`）⇒ 19 + 2 = 21。
    // 2026-10-30（V15 软链接）：map 组 11 → 12（新增 create_link_node）⇒ 21 + 1 = 22。
    assert.equal(keys.length, 22, `BASE 应为 22 件，实际 ${keys.length}`);
  });

  it("TC-M13-3 BASE_SYSTEM_PROMPT 删掉 HTML 域提示词 + T11 条件段搬迁后的字符数，且保留段仍在", () => {
    // D-M13-9(a)（2026-09-21）：推荐模式段搬回 BASE（Core 引导）⇒ BASE 6098 + 352 = 6450。
    // T11（2026-09-21）：介绍页要求段搬进 runN variants ⇒ 6450 − 456 = 5994。
    // 推荐模式回 BASE 常驻（kept）；介绍页要求段进 runN（moved）。
    // B3：考试规范段（61 行）+ 速览 quiz 两行搬进 quiz Skill ⇒ 实测 3583（以实测锁值为准）。
    // 2026-10-01（88026f7e）：「内置依赖树」一节写进 BASE，**该提交漏更新本锚点**
    // （HEAD 实测 3583 + 777 = 4360）。
    // 2026-10-04：该节「图里没有」分支由「禁止顺手编前置」反转为「按自己判断给出前置并推进」
    // ⇒ +132，实测 4492（以实测锁值为准）。
    // 2026-12-24（V19）：节点类型说明移除 page:exercise、page:quiz 改为测验/练习统一类型 ⇒ +5，实测 4497。
    assert.equal(
      [...BASE_SYSTEM_PROMPT].length,
      4497,
      "BASE 文字（T0 实测 6098；D-M13-9(a) +352；T11 −456；B3 考试规范段搬出；2026-10-01 依赖树节 +777；2026-10-04 未收录分支反转 +132；V19 节点类型说明调整 +5 ⇒ 实测 4497）",
    );
    // 反向断言：本刀不动的段必须一字不少地留着
    const moved = [
      "### HTML 修复工具链",
      "### HTML 内容规范",
      "### 主页面模板提供的 CSS 类",
      "### 多页面创建策略",
      "### HTML内容保留规则",
      "### 介绍页面（page:intro）内容要求",
      "### 考试/练习页面（page:quiz）内容规范",
    ];
    for (const a of moved) {
      assert.ok(!BASE_SYSTEM_PROMPT.includes(a), `「${a}」应已搬出 BASE（进 Skill instructions 或 runN variants）`);
    }
    // 反向断言：本刀不动的段必须一字不少地留着
    const kept = [
      "### create_node — 创建知识节点",
      "### 常规工具速览",
      "### 语言守则",
      "### 运行限制",
      "### 节点类型说明",
      "### merge_nodes / add_intermediate_node",
      "### lookup_manual",
      // D-M13-9(a)（2026-09-21）：推荐模式段是 create_node 的 Core 引导，已搬回 BASE，不再属于 html 域。
      "### 创建知识点+介绍页面的推荐模式",
      // 2026-10-01（88026f7e）：内置依赖树一节常驻 BASE（引导式学习的前置探测契约，不得再被搬走）。
      "### 前置知识必须查内置依赖树",
    ];
    for (const a of kept) {
      assert.ok(BASE_SYSTEM_PROMPT.includes(a), `「${a}」本刀不搬，必须保留`);
    }
  });

  it("TC-M13-5 P2 新语义：三档全注册 review_page（off 门禁在 description，不删工具）", () => {
    for (const mode of ["auto", "always", "off"] as const) {
      const keys = Object.keys(loadSkillToolGroups(["html-authoring"], loadCtx(mode)));
      assert.deepEqual(keys, [...HTML_CHAIN], `${mode} 下 6 件齐全`);
      assert.ok(keys.includes("review_page"), `${mode} 下 review_page 应在席`);
      assert.ok(keys.includes("insert_html"), `${mode} 下 insert_html 应在席（P1-5）`);
    }
    const offTools = loadSkillToolGroups(["html-authoring"], loadCtx("off"));
    assert.ok(
      String(offTools.review_page.description).includes("禁止主动调用"),
      "off 的门禁应在 description 里",
    );
    const autoTools = loadSkillToolGroups(["html-authoring"], loadCtx("auto"));
    assert.ok(
      !String(autoTools.review_page.description).includes("禁止主动调用"),
      "auto 不应有门禁",
    );
  });
});
