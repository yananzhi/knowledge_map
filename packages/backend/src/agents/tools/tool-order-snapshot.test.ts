/**
 * tool-order-snapshot.test.ts — M2 改动 1：工具序快照锁（TC1）。
 *
 * 目的：`createAgentTools` 的 key 顺序即 AI SDK 序列化序，也就是 prompt 前缀的一部分。
 * 本文件把 5 种调用形状下的**全量 key 顺序**写死（deepStrictEqual，顺序敏感），
 * 让未来任何无意的 spread 顺序调整 / 工厂增删 / append 位置变化当场变红。
 *
 * 只锁死，不排序、不改装配：`tools/index.ts` 零改动（M2 红线）。
 * 快照值由执行人跑实际序 + 人工核对 spread 链（index.ts 七组顺序 + 条件追加
 * ；P2 起无 `off` 删门，三档全注册）后写死。
 *
 * 注意：整数形工具名会被 JS 引擎排到对象最前，快照必然变红——那是对的，
 * 此时应改名（工具名必须字母+下划线），而不是改本快照。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import type { LLMConfig } from "../../services/llm/llm.js";
import { createAgentTools } from "./index.js";
import { ACTIVATE_SKILL_TOOL_NAME } from "../skills/activate-skill-tool.js";

const USER = "m2-order-user";
/** 纯 key 快照不需要 IO：与 guided-learning-hash.test.ts 同款「不存在的 dataDir」写法。 */
const DATA_DIR = path.join(process.cwd(), "data-test-tool-order-nonexistent");

const LLM_CONFIG: LLMConfig = {
  protocol: "openai",
  provider: "mock",
  model: "mock-model",
  api_key: "mock-key",
  base_url: "http://mock",
  max_tokens: 4096,
};

/**
 * 基线 spread 序（map **12** + html **1** + meta 2 + plan 0 + profile 4 + ask 1 + knowledge 2 = 22）。
 *
 * M13：html 组由 6 件降为 1 件——`get_node` 留常驻（通用节点读取器），
 * 其余 5 件（search_html / read_html_range / edit_html / explore_html / review_page；
 * P2 审核位替换）改由 `html-authoring` 槽位在 runN 懒加载，见 S8/S9。
 *
 * B3：quiz 组 2 件（evaluate_quiz_answers / extract_quiz_questions）
 * 改由 `quiz` 槽位在 runN 懒加载，见 S10。
 *
 * 2026-10-01（内置依赖树）：knowledge 组 2 件常驻（`get_learning_prerequisites` /
 * `search_knowledge`）—— 前置关系必须由内置依赖树工具给出，禁止 LLM 自行推测。
 *
 * 2026-09-19（§12.12-M3）：map 组 10 → 11，新增 `combine_pages`（紧跟 `merge_nodes`）——
 * 「合并」两义拆成两个工具：merge_nodes 只整理结构、combine_pages 把各源页内容整合成一页。
 *
 * 2026-10-30（V15 软链接）：map 组 11 → 12，新增 `create_link_node`（紧跟 `delete_node`）——
 * 前置引用快捷方式：link 显示目标同页、进度记目标、删 link 不碰目标。
 */
const BASE = [
  "create_node",
  "update_mastery",
  "update_status",
  "search_nodes",
  "move_node",
  "add_relation",
  "delete_node",
  "create_link_node",
  "update_node",
  "merge_nodes",
  "combine_pages",
  "add_intermediate_node",
  "get_node",
  "record_progress",
  "lookup_manual",
  "get_profile",
  "update_student_profile",
  "set_concept_mastery",
  "clear_concept_mastery",
  "ask_user",
  // 内置依赖树查询（常驻）：任何"学 X 要先会什么"都必须走工具，不许 LLM 推测
  "get_learning_prerequisites",
  "search_knowledge",
];

/** loadLearningTools 懒加载 8 位（run2-learning）。 */
const LEARNING_TOOLS = [
  "decompose_learning_goal",
  "probe_concept_mastery",
  "assess_probe_answers",
  "create_learning_plan",
  "update_learning_plan",
  "advance_learning_plan",
  "get_learning_plan",
  "list_learning_plans",
];

/** loadBridgeTools 懒加载 3 位（run2-learning，独立工厂）。 */
const BRIDGE_TOOLS = ["freeze_plan_for_build", "list_pending_decisions", "confirm_plan_build"];

/** S0：默认基线序（无 skillBatch，reviewAnimationMode 缺省）。 */
const SNAPSHOT_S0 = BASE;
/** S1：skillBatch 接线开（registry 缺省新建）→ 基线 + 尾部 activate_skill。 */
const SNAPSHOT_S1 = [...BASE, ACTIVATE_SKILL_TOOL_NAME];
/** S2：S1 + loadLearningTools → 8 学习工具在 ask_user 之后、activate_skill 之前。 */
const SNAPSHOT_S2 = [...BASE, ...LEARNING_TOOLS, ACTIVATE_SKILL_TOOL_NAME];
/** S3：S2 + loadBridgeTools → 3 bridge 工具在 8 学习工具之后、activate_skill 之前。 */
const SNAPSHOT_S3 = [...BASE, ...LEARNING_TOOLS, ...BRIDGE_TOOLS, ACTIVATE_SKILL_TOOL_NAME];
/**
 * S4：`reviewAnimationMode: "off"` 的 BASE 形状。
 *
 * M13 语义变更（设计文档 D-M13-4）：`off` 的删工具门**已随 html 链搬进槽位工厂**
 * （`makeHtmlChainTools`）⇒ 这条变**恒等**。
 * P2：`off` 不再删工具（三档全注册 review_page），S9 亦恒等于 S8。
 */
const SNAPSHOT_S4 = SNAPSHOT_S1.filter((k) => k !== "review_animation");

/** M13：html 链 6 件（`html-authoring` 槽位的装配结果，序即装配序）。
 *  P2：审核位由 `review_page` 顶替 `review_animation`（同槽位，序不变）。
 *  P1-5：`insert_html` 插在 `edit_html` 之后（写工具相邻，见 skills/html-authoring/tool-names.ts）。 */
const HTML_CHAIN_TOOLS = [
  "search_html",
  "read_html_range",
  "edit_html",
  "insert_html",
  "explore_html",
  "review_page",
];

/** S8：runN-html-authoring（`toolGroups: ["html-authoring"]`，默认 auto）→ BASE + 6 件，无 activate_skill。 */
const SNAPSHOT_S8 = [...BASE, ...HTML_CHAIN_TOOLS];
/** S9：S8 + `reviewAnimationMode: "off"` → P2 起恒等于 S8（三档全注册，门禁在 description）。 */
const SNAPSHOT_S9 = [...BASE, ...HTML_CHAIN_TOOLS];

/** B3：quiz 2 件（`quiz` 槽位的装配结果，序即装配序）。 */
const QUIZ_TOOLS = ["evaluate_quiz_answers", "extract_quiz_questions"];

/** S10：runN-quiz（`toolGroups: ["quiz"]`）→ BASE + 2 件，无 activate_skill。 */
const SNAPSHOT_S10 = [...BASE, ...QUIZ_TOOLS];

interface ShapeOptions {
  skillBatch?: boolean;
  loadLearningTools?: boolean;
  loadBridgeTools?: boolean;
  reviewAnimationMode?: "off" | "auto" | "always";
  /** M13：直接声明槽位（走 M11-D1 的 `toolGroups` 通道，与生产 runN 同路径）。 */
  toolGroups?: readonly string[];
}

function toolKeys(opts: ShapeOptions): string[] {
  const skillBatch = opts.skillBatch
    ? {
        batchJobDeps: { userId: USER, dataDir: DATA_DIR, llmConfig: LLM_CONFIG },
        ...(opts.loadLearningTools ? { loadLearningTools: true } : {}),
        ...(opts.loadBridgeTools ? { loadBridgeTools: true } : {}),
        // M13：槽位通道（生产 runN 走的就是它，见 agent-flow.ts 的 toolGroups passthrough）。
        // 同时建模生产的 `withActivateSkillTool`：html-authoring 是叶子（chainContinues 缺席）
        // ⇒ `isRun1 || chainContinues` = false ⇒ 执行轮不保留 activate_skill。
        ...(opts.toolGroups ? { toolGroups: opts.toolGroups, withActivateSkillTool: false } : {}),
      }
    : undefined;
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
    opts.reviewAnimationMode,
    undefined, // learningModelOverride
    undefined, // selectedNodeId
    skillBatch,
    opts.skillBatch ? true : undefined, // skillLearning（与 skillBatch 同开）
  );
  return Object.keys(tools);
}

describe("M2 工具序快照锁（TC1）", () => {
  it("S0 默认基线序 22 位精确相等（M13：html 组 6→1；B3：quiz 2 件移出；2026-10-01：+knowledge 2 件；V15：+create_link_node）", () => {
    assert.deepStrictEqual(toolKeys({}), SNAPSHOT_S0);
  });

  it("S1 skillBatch 接线：基线 + 尾部 activate_skill", () => {
    const keys = toolKeys({ skillBatch: true });
    assert.deepStrictEqual(keys, SNAPSHOT_S1);
    assert.equal(keys[keys.length - 1], ACTIVATE_SKILL_TOOL_NAME, "activate_skill 必须在末位");
  });

  it("S2 + loadLearningTools：8 学习工具插在 activate_skill 之前", () => {
    const keys = toolKeys({ skillBatch: true, loadLearningTools: true });
    assert.deepStrictEqual(keys, SNAPSHOT_S2);
    assert.equal(keys[keys.length - 1], ACTIVATE_SKILL_TOOL_NAME, "activate_skill 仍须在末位");
  });

  it("S3 + loadBridgeTools：3 bridge 工具插在 activate_skill 之前", () => {
    const keys = toolKeys({ skillBatch: true, loadLearningTools: true, loadBridgeTools: true });
    assert.deepStrictEqual(keys, SNAPSHOT_S3);
    assert.equal(keys[keys.length - 1], ACTIVATE_SKILL_TOOL_NAME, "activate_skill 仍须在末位");
  });

  it("S4 reviewAnimationMode=off：BASE 层恒等（删工具门已搬进槽位工厂，见 D-M13-4/S9）", () => {
    const keys = toolKeys({ skillBatch: true, reviewAnimationMode: "off" });
    assert.deepStrictEqual(keys, SNAPSHOT_S4);
    assert.ok(!SNAPSHOT_S1.includes("review_animation"), "M13 后 BASE 里本就没有 review_animation");
    assert.deepStrictEqual(keys, SNAPSHOT_S1, "off 不再改变 BASE 形状（槽位级断言见 S9）");
  });

  it("S8 runN-html-authoring：toolGroups 声明 ⇒ BASE + 6 件，且不保留 activate_skill", () => {
    const keys = toolKeys({ skillBatch: true, toolGroups: ["html-authoring"] });
    assert.deepStrictEqual(keys, SNAPSHOT_S8);
    assert.ok(!keys.includes(ACTIVATE_SKILL_TOOL_NAME), "html-authoring 执行轮不保留 activate_skill");
    // 六件必须落在 BASE 之后（槽位 Object.assign 在 BASE spread 之后）
    assert.deepStrictEqual(keys.slice(SNAPSHOT_S0.length), HTML_CHAIN_TOOLS);
  });

  it("S9 runN-html-authoring + off：三档全注册 review_page（P2 开关新语义，恒等于 S8）", () => {
    const keys = toolKeys({ skillBatch: true, toolGroups: ["html-authoring"], reviewAnimationMode: "off" });
    assert.deepStrictEqual(keys, SNAPSHOT_S9);
    assert.ok(keys.includes("review_page"), "off 也必须注册 review_page（门禁在 description）");
    assert.ok(!keys.includes("review_animation"), "老工具已下线");
  });

  it("S10 runN-quiz：toolGroups 声明 ⇒ BASE + 2 件，且不保留 activate_skill", () => {
    const keys = toolKeys({ skillBatch: true, toolGroups: ["quiz"] });
    assert.deepStrictEqual(keys, SNAPSHOT_S10);
    assert.ok(!keys.includes(ACTIVATE_SKILL_TOOL_NAME), "quiz 执行轮不保留 activate_skill");
    // 两件必须落在 BASE 之后（槽位 Object.assign 在 BASE spread 之后）
    assert.deepEqual(keys.slice(SNAPSHOT_S0.length), QUIZ_TOOLS);
  });

  it("工具名不得为整数形（整数 key 会被 JS 重排到最前，快照变红时应改名而非改快照）", () => {
    const all = [...SNAPSHOT_S0, ...SNAPSHOT_S1, ...SNAPSHOT_S2, ...SNAPSHOT_S3, ...SNAPSHOT_S8, ...SNAPSHOT_S9, ...SNAPSHOT_S10];
    for (const name of all) {
      assert.ok(!/^\d+$/.test(name), `工具名不得为整数形（会被对象 key 重排），实际：${name}`);
    }
  });
});
