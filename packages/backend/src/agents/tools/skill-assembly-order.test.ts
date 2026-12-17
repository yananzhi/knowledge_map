/**
 * skill-assembly-order.test.ts — M9 新增字节锁（§3.4）：工具 key 顺序 + 三元组金标。
 *
 * 与 tool-order-snapshot.test.ts 的分工：那个文件是"不改一行仍全绿"的红线物证
 * （只含 S0–S4），本文件覆盖更多形状（S0–S5 / S7 / **M13 新增 S8–S9**——
 * 三元组的 toolsHash 对换序失明，只有本文件的顺序锁能抓换序）。
 * 每个形状同时断言 key 序列（顺序敏感）与 hashAssembly 三元组（锁描述/schema 漂移；
 * 2026-09-19 S1 起 tools 投影读 `inputSchema`，schema 漂移至此才真正被锁住，此前恒为盲区）。
 * system 用各形状真实拼装表达式（run1 接 manifest + 协议；runN 用 buildNextRunSystem）。
 *
 * ⚠️ 已知覆盖缺口（M9 遗留，M13 未补）：文件原头部声称"含 run3 S6"，但 `SHAPES` 从来没有 S6，
 * `shapeInput` 遇 S6 会 throw。M13 未凭空造 S6（缺乏"run3 与 run2-batch 的工具集差异"的实证），
 * 改为把 M13 真正新增的形状 S8/S9（html-authoring 执行轮）纳入并如实改掉本句措辞。
 * （2026-09-21 S13：systemFor 的 S6 死分支已删；run3 锁仍缺，待 run2-batch 与 run3 工具集差异有实证再补）
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import type { LLMConfig } from "../../services/llm/llm.js";
import { createAgentTools } from "./index.js";
import { hashAssembly, type AssemblyHash } from "../assembly-hash.js";
import { BASE_SYSTEM_PROMPT } from "../context.js";
import { buildNextRunSystem } from "../runtime/skill-loop.js";
import { createSkillRegistry } from "../skills/loader.js";
import { BATCH_SKILL } from "../skills/batch/definition.js";
import { LEARNING_SKILL } from "../skills/learning/definition.js";
import { RECAP_SKILL } from "../skills/recap/definition.js";
import { HTML_AUTHORING_SKILL } from "../skills/html-authoring/definition.js";
import { QUIZ_SKILL } from "../skills/quiz/definition.js";
import { SKILL_ACTIVATE_PROTOCOL, SKILL_ACTIVATE_LEARNING_APPEND } from "../skills/skill-protocol.js";
import { ACTIVATE_SKILL_TOOL_NAME } from "../skills/activate-skill-tool.js";

const USER = "m9-order-user";
const DATA_DIR = path.join(process.cwd(), "data-test-m9-order-nonexistent");

const LLM_CONFIG: LLMConfig = {
  protocol: "openai",
  provider: "mock",
  model: "mock-model",
  api_key: "mock-key",
  base_url: "http://mock",
  max_tokens: 4096,
};

/**
 * M13：BASE 由 25 件降为 20 件——html 组只剩 `get_node` 常驻，
 * 其余 5 件改由 `html-authoring` 槽位在 runN 懒加载（见 S8/S9）。
 * 2026-09-19（§12.12-M3）：map 组 +1（`combine_pages`）⇒ BASE 21 件。
 * B3：quiz 组 2 件改由 `quiz` 槽位在 runN 懒加载 ⇒ BASE 19 件。
 * 2026-10-01（内置依赖树）：+knowledge 组 2 件（`get_learning_prerequisites` /
 *   `search_knowledge`）常驻 ⇒ BASE 21 件。前置关系必须走工具，禁止 LLM 推测。
 * 2026-10-30（V15 软链接）：map 组 +1（`create_link_node`，紧跟 `delete_node`）⇒ BASE 22 件。
 * key 数：S0=22/S1=23/S2=31/S3=34/S4=23/S5=26/S7=22/S8=28/S9=28/S10=24。
 */
const BASE = [
  "create_node", "update_mastery", "update_status", "search_nodes", "move_node",
  "add_relation", "delete_node", "create_link_node", "update_node", "merge_nodes", "combine_pages",
  "add_intermediate_node",
  "get_node", "record_progress",
  "lookup_manual", "get_profile", "update_student_profile", "set_concept_mastery",
  "clear_concept_mastery", "ask_user",
  "get_learning_prerequisites", "search_knowledge",
];
const LEARNING_TOOLS = [
  "decompose_learning_goal", "probe_concept_mastery", "assess_probe_answers",
  "create_learning_plan", "update_learning_plan", "advance_learning_plan",
  "get_learning_plan", "list_learning_plans",
];
const BRIDGE_TOOLS = ["freeze_plan_for_build", "list_pending_decisions", "confirm_plan_build"];
const BATCH_TOOLS = ["start_batch", "query_batch", "cancel_batch", "list_batches", "resume_batch_handoff"];
/** M13：html 链 6 件（`html-authoring` 槽位装配结果，序即装配序）。
 *  P2：审核位由 `review_page` 顶替 `review_animation`（同槽位，序不变）。
 *  P1-5：`insert_html` 插在 `edit_html` 之后（写工具相邻）。 */
const HTML_CHAIN_TOOLS = ["search_html", "read_html_range", "edit_html", "insert_html", "explore_html", "review_page"];
/** B3：quiz 2 件（`quiz` 槽位装配结果，序即装配序）。 */
const QUIZ_TOOLS = ["evaluate_quiz_answers", "extract_quiz_questions"];

const EXPECTED_KEYS: Record<string, readonly string[]> = {
  S0: BASE,
  S1: [...BASE, ACTIVATE_SKILL_TOOL_NAME],
  S2: [...BASE, ...LEARNING_TOOLS, ACTIVATE_SKILL_TOOL_NAME],
  S3: [...BASE, ...LEARNING_TOOLS, ...BRIDGE_TOOLS, ACTIVATE_SKILL_TOOL_NAME],
  // M13：`off` 的删工具门已搬进槽位工厂 ⇒ BASE 里本就没有 review_animation ⇒ 本式恒等（同 S1）
  S4: [...BASE, ACTIVATE_SKILL_TOOL_NAME].filter((k) => k !== "review_animation"),
  // S5 run2-batch（23 件）：BASE + 4 batch 句柄，无 activate_skill（withActivateSkillTool:false）。
  S5: [...BASE, ...BATCH_TOOLS],
  S7: BASE,
  // M13 S8：runN-html-authoring（toolGroups:["html-authoring"]）⇒ BASE + 6 件，无 activate_skill
  S8: [...BASE, ...HTML_CHAIN_TOOLS],
  // P2 S9：恒等于 S8（三档全注册 review_page，门禁在 description）
  S9: [...BASE, ...HTML_CHAIN_TOOLS],
  // B3 S10：runN-quiz（toolGroups:["quiz"]）⇒ BASE + 2 件，无 activate_skill
  S10: [...BASE, ...QUIZ_TOOLS],
};

function manifestSection(): string {
  const registry = createSkillRegistry();
  registry.register(BATCH_SKILL);
  registry.register(LEARNING_SKILL);
  registry.register(RECAP_SKILL);
  return registry.buildManifestSection();
}

function systemFor(shape: string): string {
  if (shape === "S2" || shape === "S3") return buildNextRunSystem(BASE_SYSTEM_PROMPT, [LEARNING_SKILL]);
  if (shape === "S5") return buildNextRunSystem(BASE_SYSTEM_PROMPT, [BATCH_SKILL]);
  if (shape === "S7") return buildNextRunSystem(BASE_SYSTEM_PROMPT, [RECAP_SKILL]);
  // M13：html-authoring 执行轮（runN 追加该 Skill 的 instructions）
  if (shape === "S8" || shape === "S9") return buildNextRunSystem(BASE_SYSTEM_PROMPT, [HTML_AUTHORING_SKILL]);
  // B3：quiz 执行轮（runN 追加该 Skill 的 instructions）
  if (shape === "S10") return buildNextRunSystem(BASE_SYSTEM_PROMPT, [QUIZ_SKILL]);
  return `${BASE_SYSTEM_PROMPT}\n\n${manifestSection()}${SKILL_ACTIVATE_PROTOCOL}${SKILL_ACTIVATE_LEARNING_APPEND}`;
}

const MESSAGES = [{ role: "user", content: "order-lock" }];

interface ShapeOptions {
  skillBatch?: boolean;
  loadLearningTools?: boolean;
  loadBridgeTools?: boolean;
  reviewAnimationMode?: "off" | "auto" | "always";
  /** M9 新写法：按 Skill 名载入（S5 run2-batch 用）。 */
  loadSkills?: readonly string[];
  /** M9 新写法：false = 执行轮不保留 activate_skill（S5 用）。 */
  withActivateSkillTool?: boolean;
  /** M13 新写法：直接声明槽位（走 M11-D1 的 toolGroups 通道，与生产 runN 同路径）。 */
  toolGroups?: readonly string[];
}

function buildShape(opts: ShapeOptions): Record<string, unknown> {
  const skillBatch = opts.skillBatch
    ? {
        batchJobDeps: { userId: USER, dataDir: DATA_DIR, llmConfig: LLM_CONFIG },
        ...(opts.loadLearningTools ? { loadLearningTools: true } : {}),
        ...(opts.loadBridgeTools ? { loadBridgeTools: true } : {}),
        ...(opts.loadSkills ? { loadSkills: opts.loadSkills } : {}),
        ...(opts.toolGroups ? { toolGroups: opts.toolGroups } : {}),
        ...(opts.withActivateSkillTool === false ? { withActivateSkillTool: false } : {}),
      }
    : undefined;
  return createAgentTools(
    USER, DATA_DIR,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    opts.reviewAnimationMode, undefined, undefined,
    skillBatch,
    opts.skillBatch ? true : undefined,
  ) as unknown as Record<string, unknown>;
}

function shapeInput(shape: string): ShapeOptions {
  switch (shape) {
    case "S0": return {};
    case "S1": return { skillBatch: true };
    case "S2": return { skillBatch: true, loadLearningTools: true };
    case "S3": return { skillBatch: true, loadLearningTools: true, loadBridgeTools: true };
    case "S4": return { skillBatch: true, reviewAnimationMode: "off" };
    case "S5": return { skillBatch: true, loadSkills: ["batch"], withActivateSkillTool: false };
    case "S7": return {};
    // M13：html-authoring 执行轮（叶子 ⇒ 不保留 activate_skill）
    case "S8": return { skillBatch: true, toolGroups: ["html-authoring"], withActivateSkillTool: false };
    case "S9": return { skillBatch: true, toolGroups: ["html-authoring"], withActivateSkillTool: false, reviewAnimationMode: "off" };
    // B3：quiz 执行轮（叶子 ⇒ 不保留 activate_skill）
    case "S10": return { skillBatch: true, toolGroups: ["quiz"], withActivateSkillTool: false };
    default: throw new Error(`未知形状: ${shape}`);
  }
}

// ---------------------------------------------------------------------------
// GOLDEN_TRIPLES（2026-10-01 因 BASE +2 件 knowledge 工具由 M9_DUMP_ORDER=1 重 dump 后 bake；
// key 数：S0=21/S1=22/S2=30/S3=33/S4=22/S5=25/S7=21/S8=26/S9=25/S10=23；2026-09-19 M3 起 BASE 20→21：map 组+combine_pages）
//
// 历史（M13）：**S8 的 toolsHash 曾等于 M13 之前的 S0/S7 toolsHash**（旧 BASE 25 件的 hash），
// 那是"搬走的 html 链 5 件（名字 + description）逐字节未变"的自证。
//
// 2026-09-19 绑定漂移修复（§12.6 阶段 5）**有意**改了工具字节 ⇒ 全部形状重新 bake：
//   · `map-tools.ts` 的 `update_node.description` / `merge_nodes.description`
//   · `tools-schemas.ts` 的 `html_filename` 描述 + 新增 `switch_display_page`
//   · `merge_nodes` 新增 `keep_pages`
// `systemHash` 未变（未动 BASE）；S8/S9 因 html-authoring instructions 追加一段而变。
// 2026-09-19 S1（T13）：`assembly-hash.ts` tools 投影改读 `inputSchema` ⇒ 全部形状的
// `toolsHash`/`prefixHash` 重新 bake（`systemHash` 逐形状不变，可对照上版验证未动 BASE）。
// 2026-09-21 Phase3 重锚（D-M13-9a + T11 + S2 + B-2）：BASE 字节变（推荐模式搬回 +352、
// 介绍页要求段搬出 −456）⇒ 全部 systemHash 变；combine_pages description + inputSchema
// （形状②）⇒ 全部 toolsHash 变。交叉自洽已验：S1==S4 tools、S0==S7 tools、S0==S1 system、S2==S3 system。
// ⚠️ 录制语义已与旧录制不一致（hash 门抓不到）⇒ 见
// `plan/tmp/2026-09-19-binding-drift-leftovers.md` §1 的全量重录待办。
// 2026-09-21 HTML 链接报告（A：create_node/update_node/edit_html description 各加一句
// 终态贴链接指引）⇒ 全部 toolsHash 变（systemHash 逐形状不变，已对照验证未动 BASE）。
// 2026-09-22 B2（review彻底单源）：`review_animation` description 瘦身为参数表+指针
// （K2单源收进Skill，步数自methodology取）⇒ 仅 S8 toolsHash/prefixHash 变。
// B3（quiz 整组搬进 Skill）：BASE 文字 −考试规范段（→ quiz instructions）− 速览 quiz 两行；
// BASE 工具 −2 件 ⇒ 全部形状 systemHash/toolsHash/prefixHash 重 bake。
// 自证：S10（BASE19 + quiz 2）的 toolsHash == B3 之前 S0/S7 的 toolsHash（key 集合相同，
// 只是装配位置从 BASE 常驻换成 runN 槽位；L1 toolsHash 对 key 序失明，只看集合+描述/schema）。
// 交叉自洽：S1==S4 tools、S0==S7 tools、S0==S1 system、S2==S3 system、S8==S9 system。
// B6 修A：learning instructions +2 句（续学回落）⇒ S2/S3 仅 systemHash 变（tools/prefix 不变）。
// 2026-09-23 search_content：recap instructions 追加 search→get_node 链路 + toolGroups ["content-search"]
// ⇒ 仅 S7 systemHash/prefixHash 变（S7 形状不载槽位，toolsHash 仍 ==S0；recap 真实 run2 = BASE19+search_content，
// 见 canary 新金标，不再 ==S0/S7）。
// 2026-09-24 create_learning_plan description 补 tasks 形状文档 ⇒ 仅 S2/S3 toolsHash/prefixHash 变
//（systemHash 不变；keys 逐位未动，由本测试 key 断言自证；交叉：canary learning run2 == S3 新金标）。
// ---------------------------------------------------------------------------
// 交叉自洽待 canary 重 bake 后验：首步 toolsHash == order S1/S4；batch run2 ==S5、
// learning run2 ==S3；recap run2 = BASE19 + search_content（2026-09-23 起不再 ==S0/S7，见 canary）。
// 2026-10-03 隐式前置探测（契约反转）：BASE_SYSTEM_PROMPT 末条口径反转（未收录→可自推）
//   + LEARNING_SKILL instructions 新增「前置知识必须查内置依赖树（隐式探测）」一节
//   ⇒ **全部形状 systemHash 变**（S0/S1/S4 同值；S2/S3 同值；S8/S9 同值；S5/S7/S10 各自）
//   + S2/S3/S5/S7/S8/S9/S10 的 prefixHash 变（prefix 含 system）。
//   **toolsHash 未变**——本次没动任何工具 description/inputSchema，工具序锁的 key 断言也逐位通过。
//   自证方式：重 bake 后逐一核对了文档要求的交叉自洽（全 True）：
//     S1==S4 tools、S0==S7 tools、S0==S1 system、S0==S4 system、S2==S3 system、S8==S9 system
//   ⇒ 说明只有"文字"变了，装配结构（谁在哪个形状里、key 序）零漂移。
// 2026-10-05 D1 出题难度阶梯：BATCH_SKILL instructions 加「批量出题先问难度（start_batch 前）」节，
//   QUIZ_SKILL instructions 的「6. 题型与难度」换成四档阶梯 + 加「出题前先确认难度」节
//   ⇒ **仅 S5 / S10 的 systemHash + prefixHash 变**（prefix 含 system）。
//   **toolsHash 全部未变**，key 序列逐位通过（本次只改提示词文案，没碰任何工具 description/
//   inputSchema）—— 这正是「改 prompt 文案 ⇒ 只动 system/prefix」的预期边界。
//   交叉：canary batch run2 新 systemHash == S5 新金标。
// 2026-10-10 说明书 2.0：lookup_manual description 增补 5 个新域触发场景
//   （学习计划/长程任务/画像/Skill/依赖图）
//   ⇒ **仅 toolsHash + prefixHash 变**（prefix 含 tools），systemHash 全同、key 序逐位通过。
//   自证：S1==S4 tools、S0==S7 tools、S0==S1 system 等交叉关系保持；
//   canary batch/learning run2 新 toolsHash == S5/S3 新金标。
// 2026-10-10 Skill 重构 S10：SKILL_ACTIVATE_PROTOCOL 末尾加前移句
//   ⇒ **仅 S0/S1/S4（run1 形状）的 systemHash + prefixHash 变**（prefix 含 system），
//   toolsHash 全同、key 序逐位通过、S2/S3/S5/S7/S8/S9/S10 金标逐字未动（协议是 run1 专属）。
//   自证：S0==S1==S4 system、S1==S4 tools 等交叉关系保持。
// 2026-10-10 Skill 重构 S11：前移句收紧（同 canary 注释）⇒ S0/S1/S4 systemHash 再变
//   （7d6a2c78→e29615d0）+ prefixHash 变；toolsHash 全同、其余形状逐字未动。
// 2026-10-11 P1 工具双预算：`read_html_range` description 加字符预算说明
//   ⇒ **仅 S8/S9 的 toolsHash + prefixHash 变**（唯一含 read_html_range 的形状）；
//   systemHash 全同、key 序逐位通过、S8==S9 system 交叉保持（M9_DUMP_ORDER=1 dump 核对）。
// 2026-10-11 P2 新审核链路：html 链审核位 review_animation→review_page（key 换名 +
//   description/scheme 全换）+ html-authoring instructions K2 改述 ⇒ **仅 S8/S9 全变**
//   （system/tools/prefix）；其余形状逐字未动。S8==S9 system 交叉保持；S8≠S9 tools
//   是因为 review_page description 按档拼（off 档多门禁前缀）——预期内。
// 2026-10-11 P4：manifest/instructions 加"审核"触发词 ⇒ **仅 S8/S9 system+prefix 变**，
//   toolsHash 全同（工具未动）、S8==S9 system 交叉保持。
// 2026-10-13 P1-5 insert_html：html 链 5→6 件（`insert_html` 插在 `edit_html` 之后）
//   ⇒ **仅 S8/S9 的 toolsHash + prefixHash 变**（systemHash 全同——Skill instructions 未动；
//   key 序逐位通过；S8==S9 system 交叉保持；S8≠S9 tools 是因为 review_page description 按档拼）。
// 2026-10-13 ask_user 空卡教训（dev 上与 P1-5 insert_html 叠加）：description 加硬要求
//   options 与 allow_free_text 至少其一为真 ⇒ **全部形状 toolsHash + prefixHash 变**
//   （ask_user 是 BASE 常驻，全部形状都含它）；systemHash 逐形状未动、key 序逐位通过。
//   交叉自洽（已验）：S1==S4 tools、S0==S7 tools、S0==S1 system、S2==S3 system、S8==S9 system；
//   其中 S0–S5/S7/S10 与临时分支 79de96d9 的 bake 值逐字相同（这些形状的工具集 dev 未动）；
//   S8/S9 为 insert_html+ask_user 双重叠加后的 dev 特有值（M9_DUMP_ORDER=1 在 dev 上实跑）。
// 2026-10-30（V15 review C1 名单制）：`delete_node.force` 由 `boolean` 拓为
//   `boolean | string[]`（inputSchema 变）⇒ **全部形状 toolsHash + prefixHash 变**
//   （systemHash 逐形状未动，已对照验证未动 BASE；交叉 S1==S4/S0==S7 tools、
//   S0==S1/S2==S3/S8==S9 system；dev 实跑 M9_DUMP_ORDER=1 核对）。
// 2026-10-30 引用卡片选路修复（线上事故：用户说"建引用卡片"，Agent 建了真页面）：
//   `create_link_node` description 加触发词（引用卡片/指路卡/快捷方式）+ 不建页禁令，
//   `create_node` description 加指向 create_link_node 的互斥句 ⇒ **全部形状 toolsHash + prefixHash 变**
//   （create_node/create_link_node 为 BASE 常驻；systemHash 逐形状与旧金标逐字相同，
//   未动 BASE/system；交叉 S1==S4/S0==S7 tools、S0==S1/S2==S3/S8==S9 system；
//   dev 实跑 M9_DUMP_ORDER=1 核对；S8≠S9 tools 系 review_page 按档拼描述，预期内）。
// ---------------------------------------------------------------------------

// 2026-11-05：batch manifest 和交接恢复工具变更，更新相关形态的三元组。
const GOLDEN_TRIPLES: Record<string, AssemblyHash> = {
  S0: {"systemHash":"67b96a2079ff93765a622bac07e0b0422ff9fcad0445abb6095cd15279650300","toolsHash":"97e6e60fd6b435ac88521c78ccca219a0eeeccc7e4a5c572a3da404f5e62ea37","prefixHash":"01c8280d0b325423ee4f05f4fef42f993e492d3b79118f4d19239b9a406743fd"} as AssemblyHash,
  S1: {"systemHash":"67b96a2079ff93765a622bac07e0b0422ff9fcad0445abb6095cd15279650300","toolsHash":"81962376e9688adf84ae23c86c47844f2365491674aacc5f7a255a5987160e37","prefixHash":"cbb03415a5be84bd55b44666cfb1129e89f816f15d6c924cc747d5f66db9e71e"} as AssemblyHash,
  S2: {"systemHash":"08cd7e01b8444e6529634647ff38bdb8df07b5c88f33a52b829ff8e7d2da11e9","toolsHash":"72bd40f84c65323d7bcb81eaf96f17ac3e31f5bb1056f316450091cfda89415c","prefixHash":"e3f4f6d04c280ce3c46df7f0043493f234b980a2a2321d334fb67bce6d251036"} as AssemblyHash,
  S3: {"systemHash":"08cd7e01b8444e6529634647ff38bdb8df07b5c88f33a52b829ff8e7d2da11e9","toolsHash":"2e8d1b30381703d97c91efa93239ae1983cefb3c0041628b3187e71f539c43ee","prefixHash":"a685867a8e91a7058412473e670b79f63b8cd32c6c6b393102b6cf5569095be3"} as AssemblyHash,
  S4: {"systemHash":"67b96a2079ff93765a622bac07e0b0422ff9fcad0445abb6095cd15279650300","toolsHash":"81962376e9688adf84ae23c86c47844f2365491674aacc5f7a255a5987160e37","prefixHash":"cbb03415a5be84bd55b44666cfb1129e89f816f15d6c924cc747d5f66db9e71e"} as AssemblyHash,
  S5: {"systemHash":"245b97f7f08e83caefb019edf6e4f2196ae425d4e008be14f310dc5acef57698","toolsHash":"b643cb50341c2561aa7d6f553cea2f30d28bf67c1fecb41f711772763e2cfebc","prefixHash":"e2f4b0dcaa3d1c6e93aad15465f2401508cbf6c184e7857f272cddceb4b40ecd"} as AssemblyHash,
  S7: {"systemHash":"b263c594a1c24f21b844486133d4993c06df92b42dbda29e3669d411be39adbe","toolsHash":"97e6e60fd6b435ac88521c78ccca219a0eeeccc7e4a5c572a3da404f5e62ea37","prefixHash":"9f720f7306a532a4e1274562478beb1afd235c3cd8405775c68ec3c775dd1871"} as AssemblyHash,
  S8: {"systemHash":"cb5e6a46b2a7be2d952d6baa56cf355167801e7a706a6ef629f7370478c0df2c","toolsHash":"108d4a26390644abe7e53a3c2774e632c328bb251ad1465f90a85d1d0ea655ff","prefixHash":"802e4c4638d1897b5accf2a5e307c6ed9a709d4a490f03e4d13c1ada5967247d"} as AssemblyHash,
  S9: {"systemHash":"cb5e6a46b2a7be2d952d6baa56cf355167801e7a706a6ef629f7370478c0df2c","toolsHash":"b0cef937728b3a1ae555d8bd5e97ae040b58cafb420f133c45d9723cf2580720","prefixHash":"88588d4f8cc0c85423a130929360f14e6c492f877d1a56ab36083d80816280b1"} as AssemblyHash,
  S10: {"systemHash":"2fbf4f4a75f65be76f48cfc0be6bc13aee4bff3d5ae05343af4ac1696314846d","toolsHash":"cf411096326094c3660bd7b3e695f90a07e08220488a842cf32db5056f034a80","prefixHash":"4562340a96f6231e7337c6aed383ec2388d8f1aebb4cf407b4e85a6ca3c0c00c"} as AssemblyHash,
};
