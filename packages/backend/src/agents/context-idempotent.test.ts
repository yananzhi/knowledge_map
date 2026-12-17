/**
 * context-idempotent.test.ts — M2 改动 2：buildSystemPrompt 幂等锁（TC2）。
 *
 * 目的：同一 `AgentContext` 调两次，输出字节必须完全一致；且调用不得污染入参。
 * 现在应已一致——本文件把它锁死，防止未来引入 `Date.now()` / 随机 / 累加拼接
 * 这类非幂电源（会让同内容的 system 前缀每 turn 漂移，直接打掉大模型 KV 缓存）。
 *
 * 入参纠偏（设计 §2.2）：`buildSystemPrompt` 收的是纯数据 `AgentContext`
 * （selected_node/recent_actions/map_summary/profile_summary/plans_summary/active_page），
 * **不含 MapService**；含 service 的是 `ToolContext`。故 fixture 手写纯 JSON，
 * 无需 mock service、无需 IO、无需数据目录。
 *
 * 零生产改动（M2 红线）：本文件只断言，不改 `context.ts`。若红了说明组装函数
 * 藏了非幂电源——修生产，禁止放宽断言。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildSystemPrompt, type AgentContext } from "./context.js";

// ---------------------------------------------------------------------------
// 三档 fixture
// ---------------------------------------------------------------------------

/** 档 1：空上下文（无选中节点、无画像、无地图、无历史、无活跃页）。 */
const EMPTY_CTX: AgentContext = {
  selected_node: null,
  recent_actions: [],
  map_summary: { subjects: [] },
  profile_summary: null,
  plans_summary: [],
  active_page: null,
};

/** 档 2：满上下文（7 条 recent_actions、双学科统计、inferred 标记、page 型 active_page）。 */
const FULL_CTX: AgentContext = {
  selected_node: {
    id: "math-fraction",
    label: "分数",
    status: "mastered",
    children: ["math-fraction-add", "math-fraction-sub"],
    level: "primary",
    grade: "三年级",
    tags: ["重点", "计算"],
    mastery: "能做简单加减",
    last_topic: "同分母加法",
    node_type: "page:intro",
    html_files: ["fraction-intro.html"],
  },
  recent_actions: Array.from({ length: 7 }, (_, i) => ({
    action: "open_node",
    detail: `动作-${i + 1}`,
    ts: `2026-09-15T10:0${i}:00.000Z`,
  })),
  map_summary: {
    subjects: [
      {
        id: "math",
        label: "数学",
        total_children: 4,
        status_count: { unvisited: 1, mastered: 2, need_review: 1 },
      },
      {
        id: "chinese",
        label: "语文",
        total_children: 2,
        status_count: { unvisited: 0, mastered: 0, need_review: 2 },
      },
    ],
  },
  profile_summary: {
    // preferred_difficulty 故意只放在 inferred_student：命中「（AI推断）」渲染分支。
    student: {
      level: "primary",
      grade: "三年级",
      self_description: "喜欢看动画学数学",
      effective_explanations: ["画图讲解", "生活中的例子"],
      struggle_topics: ["通分"],
      common_mistakes: ["分子分母直接相加"],
    },
    inferred_student: {
      level: "middle",
      preferred_difficulty: "中等",
      inferred_at: "2026-09-01T00:00:00.000Z",
    },
    subjects: [
      { name: "数学", stats: { node_count: 5, learned_count: 3, weak_count: 1, quizzes: 2 } },
      { name: "语文", stats: { node_count: 0, learned_count: 0, weak_count: 0, quizzes: 0 } },
    ],
  },
  plans_summary: [],
  active_page: {
    tabId: "tab-page-1",
    title: "分数的意义",
    type: "page",
    nodeId: "math-fraction",
    htmlFile: "fraction-intro.html",
  },
};

/**
 * 档 3：边界上下文（未知 active_page type + 空白 title + 空 student + children ≥ 10）。
 * children ≥ 10 触发「建议 merge_nodes/add_intermediate_node」整理提示分支。
 */
const EDGE_CTX: AgentContext = {
  selected_node: {
    id: "science",
    label: "科学",
    status: "need_review",
    children: Array.from({ length: 10 }, (_, i) => `science-topic-${i + 1}`),
  },
  recent_actions: [{ action: "open_node", detail: "打开 科学", ts: "2026-09-15T10:09:00.000Z" }],
  map_summary: { subjects: [] },
  profile_summary: { student: {}, inferred_student: null, subjects: [] },
  plans_summary: [],
  active_page: { tabId: "weird-tab", title: "   ", type: "unknown-type", url: "https://example.com/x?y=1" },
};

const FIXTURES: ReadonlyArray<{ name: string; ctx: AgentContext }> = [
  { name: "空上下文", ctx: EMPTY_CTX },
  { name: "满上下文", ctx: FULL_CTX },
  { name: "边界上下文", ctx: EDGE_CTX },
];

// ---------------------------------------------------------------------------
// 参数矩阵
// ---------------------------------------------------------------------------

interface PromptParams {
  introGenerationMode?: "simple" | "single-file";
  reviewAnimationMode?: "off" | "auto" | "always";
  pageGenerationStyle?: "diagram" | "animation";
}

const MATRIX: ReadonlyArray<{ name: string; params: PromptParams }> = [
  { name: "默认参数", params: {} },
  {
    name: "single-file+always+animation（回归组）",
    params: { introGenerationMode: "single-file", reviewAnimationMode: "always", pageGenerationStyle: "animation" },
  },
];

function build(ctx: AgentContext, params: PromptParams): string {
  return buildSystemPrompt(ctx, params.introGenerationMode, params.reviewAnimationMode, params.pageGenerationStyle);
}

describe("M2 buildSystemPrompt 幂等锁（TC2）", () => {
  for (const fixture of FIXTURES) {
    for (const combo of MATRIX) {
      it(`${fixture.name} × ${combo.name}：两次调用字节一致且不污染入参`, () => {
        const snapshot = structuredClone(fixture.ctx);

        const out1 = build(fixture.ctx, combo.params);
        const out2 = build(structuredClone(fixture.ctx), combo.params);
        const out3 = build(fixture.ctx, combo.params);

        assert.equal(out1, out2, "同内容两次调用（第二次深拷贝入参）必须字节一致");
        assert.equal(out1, out3, "同一对象连续两次调用必须字节一致");
        assert.deepStrictEqual(fixture.ctx, snapshot, "调用不得污染 AgentContext（防原地排序/裁剪）");
      });
    }
  }

  it("recent_actions 截断确定性：只渲染最后 5 条，且两次一致", () => {
    const out1 = build(FULL_CTX, {});
    const out2 = build(structuredClone(FULL_CTX), {});

    assert.equal(out1, out2);
    // 7 条 → slice(-5) 保留「动作-3..动作-7」，前两条不出现。
    assert.ok(!out1.includes("动作-1"), "第 1 条应被截断");
    assert.ok(!out1.includes("动作-2"), "第 2 条应被截断");
    for (const i of [3, 4, 5, 6, 7]) {
      assert.ok(out1.includes(`动作-${i}`), `第 ${i} 条应被渲染`);
    }
  });

  it("满上下文的确定性分支确实走到（防 fixture 空转）", () => {
    const out = build(FULL_CTX, {});
    assert.ok(out.includes("（AI推断）"), "inferred 标记分支应命中");
    assert.ok(out.includes("**学生画像**"), "画像段应渲染");
    assert.ok(out.includes("数学") && out.includes("语文"), "双学科统计应渲染");
    assert.ok(out.includes("学习页面"), "page 型 active_page 应渲染");

    const edge = build(EDGE_CTX, {});
    assert.ok(edge.includes("未命名页面"), "空白 title 应回退为未命名页面");
    assert.ok(edge.includes("10个子节点"), "children ≥ 10 应渲染数量与整理建议");
  });
});
