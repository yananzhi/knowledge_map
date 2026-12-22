/**
 * page-gen-spec.ts — 单页生成子 agent 的 SubAgentSpec 定义 + 注册（S7c）。
 *
 * page-gen 子 agent 走 plan→create→edit→self_check 流程生成一个知识节点页面：
 * 1. plan：读父节点 + 知识点，规划页面结构（LLM 思考）
 * 2. create：create_node 建节点 + 初版 HTML
 * 3. edit：edit_html 精修（可多轮 search/read/edit）
 * 4. self_check：Playwright 结构校验，失败则继续 edit 修复
 *
 * S7c 边界：spec 骨架 + 注册 + 单测（stub 验证工具集结构）。
 * 不含 dispatch_child（S9）、不做端到端真实生成（S7d）、不接 Orchestrator（S7d）。
 *
 * 设计要点：
 * - maxSteps=500（支持复杂页面的多轮生成、修改与自检）
 * - thinkingMode=undefined（page-gen 需思考，不禁用）
 * - buildTools 含 get_node/create_node/edit_html/search_html/read_html_range/self_check
 *   （get_node/create_node/edit_html 精简版 aiTool，直接调 MapService，不走 AgentToolDef）
 * - selfCheckMode 开关（S7a config 字段）控制 self_check 是否注册：
 *   off → 不注册 self_check；auto/always → 注册
 * - htmlPath 通过 runtime 注入（薄壳预算，spec.buildTools 从 runtime 取）
 * - 顶层 registerSubAgent 副作用
 */

import { GENERIC_NODE_TYPE_VALUES } from "@knowledge-world/shared";
import { registerSubAgent } from "./registry.js";
import type { SubAgentSpec, SubAgentRunResult, SubAgentRunInput, SubAgentSystemExtras } from "./types.js";
import { buildDownstreamSkillSection } from "../skills/skill-snapshot.js";
import { usageToMetrics } from "./runner.js";
import { buildSubAgentHtmlTools } from "./shared-html-tools.js";
import { SubAgentHtmlObservation } from "./html-observation.js";
import { buildSelfCheckTool } from "./self-check-tool.js";
import { buildDispatchChildTool } from "./dispatch-child-tool.js";
import { tool as aiTool, zodSchema } from "ai";
import { z } from "zod";
import path from "node:path";
import fse from "fs-extra";
import { MapService } from "../../services/map-service.js";
import { findPrimaryHtmlFile } from "../../services/map/html-files.js";
import { isValidNodeId } from "../path-guard.js";
import { readHtmlBodyFromDisk } from "../html-io.js";
import { applyEditWithValidation } from "../file-edit.js";
import { buildHtmlDocument } from "../html-templates.js";
import { logWarn } from "../../services/logger.js";
import { isQuizNode, validateQuizBodyHtml, describeQuizContractViolation } from "./quiz-guard.js";
import { buildQuizContentSpecMarkdown } from "../skills/quiz/content-spec.js";
import {
  buildInPageLadderMarkdown,
  buildSingleTierMarkdown,
  isLadderDifficulty,
  normalizeDifficultyLevel,
  tierOf,
  type DifficultyLevel,
} from "../skills/quiz/difficulty.js";

// ---------------------------------------------------------------------------
// Schemas（精简版，page-gen 子 agent 专属，不走 AgentToolDef）
// ---------------------------------------------------------------------------

const getNodeSchema = z.object({
  node_id: z.string().describe("要读取的节点 ID"),
  include_style: z.boolean().optional().describe("是否返回基准页面的 CSS + body 骨架（风格参考用，B3）。默认 false 只返回 node.json 摘要"),
});

const createNodeSchema = z.object({
  parent_id: z.string().describe("父节点 ID"),
  node_id: z.string().describe("新节点 ID（小写字母+连字符，如 math-fraction-intro）"),
  label: z.string().describe("节点显示名（如「分数介绍」）"),
  // 目标节点的 node_type 由 spec（inputs.constraints.node_type）在落盘时强制覆盖，此处传值仅作可观测信号。
  // 保留参数是为了不破坏 prompt 契约与工具 schema 形状；漏传也不会落到下面的默认值。
  node_type: z.string().default("page:intro").describe("节点类型（目标节点以 user prompt「页面类型 node_type」那一行为准，框架落盘时会强制校正，此处传错无效）"),
  html: z.string().describe("初始 HTML body 内容（不含 <html>/<head>，框架自动包裹）"),
});

const editHtmlSchema = z.object({
  old_string: z.string().describe("要替换的原始代码片段，必须精确匹配"),
  new_string: z.string().describe("替换后的新代码片段"),
  replace_all: z.boolean().optional().describe("是否替换所有匹配项"),
});

// ---------------------------------------------------------------------------
// page-gen system prompt（plan→create→edit→self_check 流程）
// ---------------------------------------------------------------------------

const PAGE_GEN_SYSTEM_PROMPT = `你是一个面向小学生的知识页面生成专家。你的任务是：为指定知识点生成一个完整、美观、可交互的 HTML 介绍页面。

=== 生成流程（必须按此顺序） ===
1. **plan**：用 get_node 读父节点信息，理解知识点上下文，规划页面结构（思考，不输出代码）
2. **create**：用 create_node 创建节点 + 初始 HTML body。若第 1 步 get_node 发现目标父节点不存在：先用 create_node 建父节点占位（node_id=父节点 ID，label=父节点 ID，附一句说明页），再建本页。禁止未创建任何节点就返回完成——空交付即事故。
3. **edit**：用 search_html/read_html_range 检查，用 edit_html 精修（可多轮）
4. **self_check**：用 self_check 工具做 Playwright 结构校验，失败则继续 edit 修复

=== 页面要求 ===
- 使用框架提供的 CSS 类：.example/.tip/.real-world/.counter-intuitive/.prerequisites/.animation-container/.interactive/.feedback-hint
- 动画容器用 <div class="animation-container" id="anim-{keyword}"> 占位，框架会替换为 iframe
- 数学公式用 LaTeX：$...$ 行内，$$...$$ 行间
- JS 用 IIFE 包裹（防全局变量冲突），CSS 选择器以 #anim-xxx 前缀开头（防样式污染）
- 内容面向小学生，语言生动，配示例/贴士/现实联系
- 页面里如含带答案的题目（例题/试一试/小测），必须给出完整解析：选择题逐个选项说明为什么对、为什么错并标明 ✓ 正确 / ✗ 错误，非选择题写出答案、关键步骤/思路和易错点；每题都要写出考察知识点（1-3 个具体概念）
- 知识页的答案解析必须自包含（内联样式或页面已有元素样式，可用 <details> 折叠，展开后完整），**不依赖**框架新增的共享 CSS 类，也不使用题页专用的隐藏解析块契约

=== 题页（page:quiz / page:exercise）===
- 本页 node_type 是 page:quiz 或 page:exercise 时，user prompt 会带一段「本页题页规范（硬要求）」——**必须逐条照做**，缺一项框架就收集不到答案、判分直接失效（题号 data-q-id、答案键 data-answer、知识点 data-concepts、隐藏解析块 data-answer-analysis、提交/评估按钮一个都不能少）。
- 题页内容**不允许简化成"随手出几道简单题"**：题量、题型、难度按规范段落里的「本页难度档位」执行；没有指定档位时按四档阶梯自行定档并在页面标题写明档位。
- user prompt 给了「本页难度档位」时，本页**只出那一档**的题，不要把简单档或挑战档的题混进来——多页分册靠档位区分难度，混档等于没分级。
- 题页作答状态自动存 localStorage，**不要自己写保存/恢复代码**；页面底部放清除按钮 onclick="clearQuizState()"。

=== 链接与跳转规则（重要，不可违反）===
本页面会被注入到 iframe 沙箱中渲染，与宿主应用之间只能通过 postMessage 通信。**本页面无法跳转到其它知识节点**——宿主只处理 4 个 postMessage action：open_help_page / navigate_back / submit_answers / evaluate_answers（分别由框架注入的 goBack() / submitAnswers() / evaluateAnswers() 触发）。**没有任何"打开其它知识节点"的接口**。请务必遵守：

- **禁止任何形式的跨节点跳转交互**：不要写让用户点击后期望打开另一个知识节点的按钮/链接/卡片，无论用哪种技术形式——
  - 禁止 「<a href="#venus">」、「<a href="#mercury">」 这类用节点 id 当 hash 的链接
  - 禁止 「http://」、「localhost」、相对路径等任何跳转链接
  - **禁止自造跳转函数**：不要写 「onclick="navigateTo('xxx')"」、「onclick="openNode('xxx')"」、「onclick="jumpTo('xxx')"」 等，也不要在 「<script>」 里定义 navigateTo / openNode / jumpTo / goToNode 等函数。这些函数在 iframe 沙箱里不存在、宿主也不处理它们发的 postMessage，点击后**完全无效**，是坏按钮。
  - **禁止自造 postMessage action**：不要发 「{type:'navigate',...}」、「{action:'navigate',...}」、「{action:'open_node',...}」 等宿主未注册的 action，宿主会静默丢弃。
  - 禁止用 「role="button"」 + 「tabindex」 把不可跳转的元素伪装成"可点击跳转"。
- **规则优先级高于任务描述**：如果任务描述（description）或验收标准（acceptanceCriteria）要求"跳转链接 / 可点击跳转 / 点击打开子页 / 卡片跳转到详情页"等，**那是 planner 的规划意图，但跨节点跳转的技术接口未就绪——以本规则为准**，不要强行实现跳转。改用下方的"纯文本提示"方式呈现。
- **提及其它知识点用纯文本**：如「下一颗：金星」「相关：地球」「详情见：唐朝」，用**不可点击的样式标签**呈现（如 「<span class="tip">详情见：唐朝</span>」），**不要**绑 onclick / onkeydown，不要加 role=button / tabindex。
- **"卡片"视觉元素可以但不可交互**：如果要做"朝代卡片""行星卡片"这种视觉布局，卡片本身可以好看（配色/图标/文字），但**不能有 onclick 触发跳转**，点击卡片不应有任何"打开新页面"的效果。若要提示"此卡片对应一个子页面"，在卡片内用纯文本写"了解更多：唐朝"，不要绑事件。
- 页面内的返回/提交等交互，沿用框架已有的 postMessage 辅助函数（goBack() / submitAnswers() / evaluateAnswers()），不要自造跳转逻辑。

=== edit_html 规则 ===
- old_string 必须精确匹配文件内容（含缩进）
- 每次修改小而精确，不要大幅替换
- 修复后用 search_html 验证

=== self_check ===
- 生成 + 编辑完成后必须调用 self_check 自检
- 自检失败按错误清单用 edit_html 修复，重新自检
- 自检通过才算完成

=== 何时派 animation-gen（dispatch_child）===
- 若页面需要**复杂动画**（canvas 动画/交互动画演示），自己用 edit_html 写太重或搞不定时，
  用 dispatch_child 派一个 animation-gen 子任务专门生成动画。
- 调用 dispatch_child，传 childSpec：
  - type: "animation-gen"
  - description: 动画需求描述（如「生成分数切饼动画，可交互拖动扇形」）
  - acceptanceCriteria: 动画验收标准
  - inputs.nodeId: 当前页面节点 ID
  - inputs.htmlFilename: 当前节点 HTML 文件名（如 "math-fraction.html"）
- 子任务在**已存在节点**的 animation-container 占位里注入动画（先 create_node 建好节点留占位）。
- 子任务完成后结果回填，继续 edit_html 整合（如调整占位周围的文字）。
- 同 spec 的已完成子任务会命中缓存不重算（spec-hash 幂等）。
- 红线：简单动画（CSS 动画/静态交互）自己 edit_html 做，不要为小事派子任务。`;

// ---------------------------------------------------------------------------
// 题页（page:quiz / page:exercise）分支：结构规范 + 本档难度
// ---------------------------------------------------------------------------

/** page-gen 的 constraints（inputs.constraints 是 z.record(z.unknown())，这里收窄用到的那几个键）。 */
interface PageGenConstraints {
  readonly styleSpec?: string;
  readonly styleReferenceNodeId?: string;
  readonly node_type?: string;
  readonly difficulty?: string;
}

/**
 * 目标节点的 node_type 由 spec 强制（金标见 page-gen-node-type.test.ts）。
 *
 * 事故背景（DEV 2026-10-05 两个预构建批次）：schema 的 `.default("page:intro")` 叠加
 * execute 原样落盘，使得模型**漏传**时全落 page:intro（分数批 4 个题页）、**传错**时全落
 * page:quiz（力学批 6 个 exercise 页）。spec 早已通过 inputs.constraints.node_type 声明了
 * 正确体裁，却没有任何一处强制它——纯提示词要求挡不住。
 *
 * 边界（刻意不扩大）：
 *  · 只对**目标节点**生效；父占位节点仍取模型传值（它不是本页的产物）。
 *  · spec 未声明体裁时不猜，保留模型传值。
 *  · spec 声明了非法体裁 → 视为 spec 缺陷，fail-loud 拒绝建页，不落脏数据。
 */
function resolveTargetNodeType(
  input: SubAgentRunInput,
  argsNodeId: string,
): { readonly ok: true; readonly nodeType: string | undefined } | { readonly ok: false; readonly error: string } {
  const wantNodeId = input.inputs.nodeId ?? "";
  if (!wantNodeId || argsNodeId !== wantNodeId) return { ok: true, nodeType: undefined };
  const declared = (input.inputs.constraints as PageGenConstraints | undefined)?.node_type;
  if (declared === undefined) return { ok: true, nodeType: undefined };
  if (!(GENERIC_NODE_TYPE_VALUES as readonly string[]).includes(declared)) {
    return {
      ok: false,
      error: `创建节点失败: 任务声明的 node_type「${declared}」非法（合法值：${GENERIC_NODE_TYPE_VALUES.join(" / ")}）`,
    };
  }
  return { ok: true, nodeType: declared };
}

const QUIZ_NODE_TYPES: ReadonlySet<string> = new Set(["page:quiz", "page:exercise"]);

/** 题量口径：与四档阶梯配套，太少撑不起"难度可分辨"，太多单页过长。 */
const QUIZ_QUESTION_COUNT = "题量：5-8 题，单选/多选/填空/计算问答至少各 1 道（开放题才可全为问答）。";

/**
 * 题页才注入的段落；非题页返回空串（介绍页不背这份规范，省 token）。
 *
 * 难度档位从 `constraints.difficulty` 取（planner / learning-prebuild 填），三种取值：
 *  · `difficulty.ts` 的 DIFFICULTY_LADDER_MODE → **页内四档梯度**（不分页，预构建 quiz 页用）
 *  · 四档之一 → 只出那一档（分册式出题）
 *  · 取不到 / 乱值 → 显式标「未定」并要求自行定档，而不是硬钉 basic
 */
function buildQuizPageSection(constraints: PageGenConstraints): string {
  const nodeType = constraints.node_type ?? "";
  if (!QUIZ_NODE_TYPES.has(nodeType)) return "";

  const declared = constraints.difficulty;
  const level = normalizeDifficultyLevel(declared);
  const isLadder = isLadderDifficulty(declared);

  const difficultyBlock = isLadder
    ? `=== 本页难度：页内四档梯度 ===\n${buildInPageLadderMarkdown()}`
    : level
      ? `=== 本页难度档位：${tierOf(level).label} ===\n${buildSingleTierMarkdown(level)}`
      : "=== 本页难度档位：未定 ===\n"
        + "调用方没指定档位。**禁止默认按最简单的档出题**：先判断这批题页在整体里的位置"
        + "（node_id 里带 -basic/-intermediate/-advanced/-challenge 的按对应档出），"
        + "判断不出就按下面的四档阶梯自行定一档，并在页面里用一句小标题写明本页档位。\n"
        + buildSingleTierMarkdown("intermediate");

  // 页内梯度模式的题量已写进 difficultyBlock（每档至少 N 题），
  // 再叠一句单档口径的「5-8 题」会自相矛盾，必须二选一。
  const questionCount = isLadder ? "" : `\n\n${QUIZ_QUESTION_COUNT}`;

  return `\n=== 本页题页规范（硬要求，node_type=${nodeType}）===\n${buildQuizContentSpecMarkdown()}\n\n${difficultyBlock}${questionCount}`;
}

// ---------------------------------------------------------------------------
// Spec
// ---------------------------------------------------------------------------

/** page-gen spec 的 runtime 私有握手字段 */
interface PageGenRuntime {
  /** 节点 HTML 文件绝对路径（create_node 后确定，edit/self_check 用） */
  htmlPath?: string;
  /** selfCheckMode 开关（off/auto/always），控制 self_check 是否注册 */
  selfCheckMode: "off" | "auto" | "always";
  /**
   * 视觉审核开关（S6.3）。**仅用于决定 self_check 是否要求 `data-viz-intent`**。
   * 缺失时默认 `"auto"`（= 要求），与 config 的默认值一致。
   */
  visualReviewMode?: "off" | "auto" | "always";
  /**
   * V1-R2 实证：子 agent 曾一次运行调两次 create_node（自创 id + spec id 各一），
   * 页面翻倍而 artifacts 照抄 spec（defaultResultParser 现编）无人发现。
   * 此处记录每次 create_node 成功的真实 id，resultParser 原样上报（去重保序），
   * review 铁律与 V1 落袋断言以此为准。buildTools 入口初始化，调用方无需预填。
   */
  createdNodeIds: string[];
}

function pageGenRuntimeOf(input: { runtime?: Readonly<Record<string, unknown>> }): PageGenRuntime {
  const rt = input.runtime as PageGenRuntime | undefined;
  if (!rt || !rt.selfCheckMode) {
    // 嵌套直调（dispatch_child）不填 runtime：selfCheckMode 回落 auto（与 animation-gen
    // 对齐；缺失即 100% 秒失败，回落严格优于现状）。正常薄壳路径永远带值，此分支永不
    // 触发，行为不变。
    const fallback: PageGenRuntime = { selfCheckMode: "auto", createdNodeIds: [] };
    // 写回 input.runtime：resultParser 只从 input.runtime 取真实创建记录，不写回则
    // create_node 的记录进死胡同（artifacts 照空）。input.runtime 本身可写（只读的是值），
    // dispatch-child 传的是 fresh literal，安全。cast 因 PageGenRuntime 无索引签名。
    input.runtime = fallback as unknown as Readonly<Record<string, unknown>>;
    return fallback;
  }
  if (!Array.isArray(rt.createdNodeIds)) rt.createdNodeIds = [];
  return rt;
}

export const pageGenSpec: SubAgentSpec = {
  type: "page-gen",
  readOnly: false,
  allowNesting: true, // S9b-2：支持 dispatch_child 派 animation-gen 子任务
  thinkingMode: undefined, // page-gen 需思考，不禁用
  callType: "SUBAGENT_PAGE_GEN",
  toolNameForTiming: "page_gen",

  maxSteps: 500,

  /** S13：runner 为 page-gen 跑 B2 分类（补激活拼块 + 落盘）。 */
  wantsClassifier: true,

  // S10 B1 + S13 B2：下游 base 尾部拼快照块（常驻+继承+补激活）。无快照 ⇒ 与旧字节一致。
  buildSystemPrompt: (_input: SubAgentRunInput, extras?: SubAgentSystemExtras) =>
    PAGE_GEN_SYSTEM_PROMPT + buildDownstreamSkillSection(extras?.skillSnapshot, extras?.extraActivated),

  buildUserPrompt: (input) => {
    const parentId = input.inputs.parentId ?? "";
    const nodeId = input.inputs.nodeId ?? "";
    const constraints = (input.inputs.constraints ?? {}) as PageGenConstraints;
    const styleSpecSection = constraints.styleSpec
      ? `\n=== 风格规格（必须遵守，与本批次其他页面保持一致）===\n${constraints.styleSpec}`
      : "";
    const styleRefSection = constraints.styleReferenceNodeId
      ? `\n=== 风格参考 ===\n生成前请先 get_node(node_id="${constraints.styleReferenceNodeId}", include_style=true) 读取基准页面的 CSS 和布局结构，保持配色、CSS 类、卡片布局风格一致。`
      : "";
    return `任务：${input.description}

目标父节点：${parentId}
目标节点 ID：${nodeId}
页面类型 node_type：${constraints.node_type ?? "page:intro（调用方未指定）"}${QUIZ_NODE_TYPES.has(constraints.node_type ?? "") ? "（题页：create_node 的 node_type 参数必须原样填这个值，不要填默认的 page:intro）" : ""}
${input.acceptanceCriteria && input.acceptanceCriteria.length > 0 ? `验收标准：\n${input.acceptanceCriteria.map(c => `- ${c}`).join("\n")}` : ""}${styleSpecSection}${styleRefSection}${buildQuizPageSection(constraints)}

请按 plan→create→edit→self_check 流程生成页面。`;
  },

  buildTools: (input, extras?) => {
    const rt = pageGenRuntimeOf(input);
    const { userId, dataDir } = input.ctx;
    const mapService = new MapService(dataDir);
    // S13 子继承：父集合 = B1（快照 inherited）+ B2（本任务补激活），闭包进 dispatch_child。
    // 无 extras（老批次/无快照）⇒ 不传，子回落读 batch 快照（等价）。
    const parentSkills = extras?.skillSnapshot
      ? {
          always: extras.skillSnapshot.always,
          inherited: [
            ...extras.skillSnapshot.inherited,
            ...(extras.extraActivated ?? []),
          ],
        }
      : undefined;

    // search_html / read_html_range：从盘读最新（edit_html 改文件）
    const htmlObs = new SubAgentHtmlObservation();
    const htmlTools = rt.htmlPath
      ? buildSubAgentHtmlTools(async () => readHtmlBodyFromDisk(rt.htmlPath!), {
          onRead: () => htmlObs.recordFile(userId, input.inputs.nodeId ?? "", rt.htmlPath!),
        })
      : { search_html: aiTool({ description: "（create_node 前不可用）搜索 HTML", inputSchema: zodSchema(z.object({})), execute: async () => "尚未生成 HTML，请先 create_node" }),
          read_html_range: aiTool({ description: "（create_node 前不可用）读取 HTML", inputSchema: zodSchema(z.object({})), execute: async () => "尚未生成 HTML，请先 create_node" }) };

    // self_check：off 时不注册，auto/always 时注册（htmlPath 在 create_node 后才有，
    // 但工具注册时不依赖——execute 时才取 rt.htmlPath，create_node 前调用会抛错提示）
    const selfCheckTools = rt.selfCheckMode === "off"
      ? {}
      : buildSelfCheckTool(
          async () => {
            if (!rt.htmlPath) throw new Error("page-gen: htmlPath not set，请先 create_node");
            return rt.htmlPath;
          },
          // S6.3：按 visual_review_mode 条件化 —— off 档不要求 data-viz-intent
          // （提示词在 off 档也不要求它，无条件校验会误伤关掉功能的用户）
          { requireVizIntent: () => (rt.visualReviewMode ?? "auto") !== "off" },
        );

    return {
      ...htmlTools,
      ...selfCheckTools,
      // S9b-2：allowNesting=true，input.batchId 存在时注册 dispatch_child；S13 加传父集合。
      ...buildDispatchChildTool(input, undefined, parentSkills),

      // get_node：读节点信息（精简版，返回 node.json 摘要）。
      // B3：include_style=true 时额外返回基准页 HTML 的 <style> 块 + body 骨架，供其他页面风格参考。
      get_node: aiTool({
        description: "读取节点信息（node.json 摘要：id/label/parent/node_type/html_files）。include_style=true 时额外返回基准页 CSS + body 骨架，供保持风格一致（B3）。",
        inputSchema: zodSchema(getNodeSchema),
        execute: async (args: z.infer<typeof getNodeSchema>) => {
          try {
            // P1：node_id 来自子 agent LLM，防御性校验格式（防路径遍历，对齐 map-tools.ts:69）
            if (!isValidNodeId(args.node_id)) {
              return `读取节点失败: node_id "${args.node_id}" 格式非法（需匹配 ^[a-z][a-z0-9]*(-[a-z][a-z0-9]*)*$）`;
            }
            const node = await mapService.readNode(userId, args.node_id);
            const summary = `节点 ${node.id}：\n- label: ${node.label}\n- parent: ${node.parent ?? "(root)"}\n- node_type: ${node.node_type}\n- html_files: ${node.html_files.join(", ") || "(无)"}\n- status: ${node.status}`;
            if (!args.include_style || node.html_files.length === 0) {
              return summary;
            }
            // B3：读基准页 HTML，提取 <style> + body 骨架（截断防 token 爆）。
            // P9：用 findPrimaryHtmlFile 优先取同名主 HTML（避免取到 viz 动画文件）。
            const nodeDir = path.join(dataDir, userId, "nodes", args.node_id);
            const htmlFile = (await findPrimaryHtmlFile(nodeDir, args.node_id, node.html_files)) ?? node.html_files[0];
            const htmlPath = path.join(nodeDir, htmlFile);
            const htmlContent = await fse.readFile(htmlPath, "utf-8");
            // P2：CSS 截断上限 5000 字符（防大 CSS keyframes 致 token 爆）
            const STYLE_LIMIT = 5000;
            const styleMatch = htmlContent.match(/<style[^>]*>([\s\S]*?)<\/style>/i);
            let styleBlock = styleMatch ? styleMatch[1].trim() : "(无 <style> 块)";
            if (styleBlock.length > STYLE_LIMIT) {
              styleBlock = styleBlock.slice(0, STYLE_LIMIT) + `\n...(CSS 截断，共 ${styleBlock.length} 字符，用 search_html 查看完整 CSS)`;
            }
            // body 骨架：截取 body 内容前 ~2000 字符，防 token 爆
            const bodyMatch = htmlContent.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
            let bodySkeleton = bodyMatch ? bodyMatch[1].trim() : htmlContent;
            if (bodySkeleton.length > 2000) bodySkeleton = bodySkeleton.slice(0, 2000) + "\n...(截断)";
            return `${summary}\n\n=== 基准页风格参考 ===\n--- CSS (<style>) ---\n${styleBlock}\n--- body 骨架 ---\n${bodySkeleton}`;
          } catch (err) {
            return `读取节点失败: ${err instanceof Error ? err.message : String(err)}`;
          }
        },
      }),

      // create_node：创建节点 + 初始 HTML（精简版，调 MapService.addNode + addHtmlFile）
      create_node: aiTool({
        description: "创建新节点 + 初始 HTML body。框架自动包裹 <html>/<head>（含 KaTeX/考试 JS），只需提供 body 内容。node_id 必须用任务指定的目标节点 ID（不得自创，见下方 create 约束）。",
        inputSchema: zodSchema(createNodeSchema),
        execute: async (args: z.infer<typeof createNodeSchema>) => {
          try {
            // P7：node_id 来自子 agent LLM，防御性校验格式（防路径遍历/非法 ID 落盘，
            // 对齐 map-tools.ts:69）。parent_id 也要校验（root 外都需合法 kebab-case）。
            if (!isValidNodeId(args.node_id)) {
              return `创建节点失败: node_id "${args.node_id}" 格式非法（需匹配 ^[a-z][a-z0-9]*(-[a-z][a-z0-9]*)*$，如 mercury）`;
            }
            if (args.parent_id !== "root" && !isValidNodeId(args.parent_id)) {
              return `创建节点失败: parent_id "${args.parent_id}" 格式非法（root 外需合法 node-id）`;
            }
            // V1-R2：node_id 必须用任务指定的目标 ID 或父占位 ID，禁自创。
            // 实证：子 agent 自创 id 建页导致任务树与地图分叉 + 页面翻倍（12 页/6 主题），
            // 而旧上报照抄 spec 使 review 与落袋断言全程失明。自创直接拒绝（工具返回 error，
            // LLM 当轮纠正），比事后 failed 省一整轮。
            const wantNodeId = input.inputs.nodeId ?? "";
            const wantParentId = input.inputs.parentId ?? "";
            if (wantNodeId && args.node_id !== wantNodeId && args.node_id !== wantParentId) {
              return `创建节点失败: node_id 必须用任务指定的目标节点 ID ${JSON.stringify(wantNodeId)}（父节点缺失时可先建父占位 ${JSON.stringify(wantParentId)}），不要自创 ID（自创会导致任务树与地图分叉、页面重复）。`;
            }
            // 目标节点的体裁以 spec 为准，模型传值一律不采信（金标：page-gen-node-type.test.ts）。
            const resolvedType = resolveTargetNodeType(input, args.node_id);
            if (!resolvedType.ok) return resolvedType.error;
            const effectiveNodeType = resolvedType.nodeType ?? args.node_type;
            // 题页结构契约（同主链路 create_node）：题页正文必须含 data-q-id，否则拒绝。
            if (args.html && effectiveNodeType && isQuizNode(effectiveNodeType)) {
              const validation = validateQuizBodyHtml(args.html);
              if (!validation.ok) return `创建节点失败: ${describeQuizContractViolation(validation)}`;
            }
            // 1. 建节点
            await mapService.addNode(userId, args.parent_id, {
              id: args.node_id,
              label: args.label,
              node_type: effectiveNodeType as never,
              status: "need_review",
              html_files: [],
            });
            // 2. 包裹 HTML + 写盘
            const htmlFile = `${args.node_id}.html`;
            const fullHtml = buildHtmlDocument(args.label, args.html, args.node_id, htmlFile);
            await mapService.addHtmlFile(userId, args.node_id, htmlFile, fullHtml);
            // 3. 记录 htmlPath 到 runtime（后续 edit/self_check 用）
            rt.htmlPath = path.join(dataDir, userId, "nodes", args.node_id, htmlFile);
            // 4. 记录真实创建（resultParser 原样上报，见 PageGenRuntime.createdNodeIds）
            if (!rt.createdNodeIds.includes(args.node_id)) rt.createdNodeIds.push(args.node_id);
            return `✅ 节点 ${args.node_id} 已创建，HTML 已生成（${htmlFile}）。请用 search_html 检查，edit_html 精修，self_check 自检。`;
          } catch (err) {
            return `创建节点失败: ${err instanceof Error ? err.message : String(err)}`;
          }
        },
      }),

      // edit_html：精修 HTML（精简版）。题页（本页体裁为 quiz/exercise）落盘前同样过结构契约——
      // 否则 create 合规、edit 删光 data-q-id 即可绕过 create_node 入口校验（状态转移漏洞）。
      edit_html: aiTool({
        description: "精确替换 HTML 中的代码片段。old_string 必须精确匹配文件中的内容。需先 create_node。",
        inputSchema: zodSchema(editHtmlSchema),
        execute: async (args: z.infer<typeof editHtmlSchema>) => {
          if (!rt.htmlPath) return "尚未 create_node，无法 edit_html";
          try {
            const currentHtml = await fse.readFile(rt.htmlPath, "utf-8");
            const editNodeId = input.inputs.nodeId ?? "";
            const stale = await htmlObs.requireFresh(userId, editNodeId, rt.htmlPath, currentHtml);
            if (stale) return stale;
            const bodyMatch = currentHtml.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
            // P0-4 保真：不 trim（与 readHtmlBodyFromDisk 一致）。
            const existingBody = bodyMatch ? bodyMatch[1] : currentHtml;
            const editResult = applyEditWithValidation(existingBody, {
              old_string: args.old_string,
              new_string: args.new_string,
              replace_all: args.replace_all,
            });
            if (!editResult.success) {
              const hint = editResult.errorCode === 8 ? "请先用 search_html 确认代码存在，注意缩进" : "";
              return `编辑失败: ${editResult.display}${hint ? "。提示：" + hint : ""}`;
            }
            // 题页结构契约（同本 spec create_node）：本页为题页时，新正文零 data-q-id 直接拒绝，不写盘。
            const resolvedEditType = resolveTargetNodeType(input, editNodeId);
            if (resolvedEditType.ok && resolvedEditType.nodeType && isQuizNode(resolvedEditType.nodeType)) {
              const validation = validateQuizBodyHtml(editResult.result);
              if (!validation.ok) return `编辑被拒绝：${describeQuizContractViolation(validation)}`;
            }
            const titleMatch = currentHtml.match(/<title[^>]*>([^<]*)<\/title>/i);
            const title = titleMatch?.[1] ?? input.inputs.nodeId ?? "page";
            const nodeId = input.inputs.nodeId ?? "";
            const htmlFile = path.basename(rt.htmlPath);
            const newFullHtml = buildHtmlDocument(title, editResult.result, nodeId, htmlFile);
            await mapService.addHtmlFile(userId, nodeId, htmlFile, newFullHtml);
            await htmlObs.recordFile(userId, editNodeId, rt.htmlPath);
            return `编辑成功: ${editResult.display}`;
          } catch (err) {
            logWarn("page-gen-spec: edit_html failed", { userId, err: err instanceof Error ? err.message : String(err) });
            return `编辑异常: ${err instanceof Error ? err.message : String(err)}`;
          }
        },
      }),
    };
  },

  // resultParser：上报真实创建（V1-R2）。defaultResultParser 照抄 spec nodeId 当
  // artifacts，与实际创建无关——空交付与翻倍都隐身。本 parser 状态判定与默认一致
  // （step-count 触顶 + allowNesting 才 needs-decomposition），只把 artifacts 换成
  // create_node 成功记录（去重保序；零创建即零交付，review 铁律可真实开火）。
  resultParser: ({ text, usage, finishReason, input, spec, stepCount, durationMs }): SubAgentRunResult => {
    const created = [...new Set((input.runtime as PageGenRuntime | undefined)?.createdNodeIds ?? [])];
    const needsDecomp = finishReason === "step-count" && spec.allowNesting;
    return {
      status: needsDecomp ? "needs-decomposition" : "completed",
      report: text || "(子代理无文本输出)",
      artifacts: { updatedNodeIds: created, files: [] },
      metrics: { steps: stepCount, durationMs, tokens: usageToMetrics(usage) },
      ...(needsDecomp ? {
        decompositionRequest: {
          reason: "reached maxSteps",
          suggestedChildType: spec.type,
          suggestedChildSpec: {},
        },
      } : {}),
    };
  },

  // 红线（S9 dispatch_child 嵌套）：本 spec 的工具 execute 不得发起任何 LLM 调用——
  // 否则父在 dispatch_child await 期间，fetch 闸被工具内 LLM 调用占住，外层死锁。
  // 否则父在 dispatch_child await 期间，fetch 闸被工具内 LLM 调用占住，外层死锁。
  // 当前 get_node/create_node/edit_html/search_html/read_html_range/self_check 都不调
  // LLM，安全。dispatch_child 的 execute 调 runSubAgent（child LLM）是合法的——child
  // 拿自己的 fetch 闸，父 await 时不调 LLM 天然释放闸。
};

// 注册副作用：被 page-gen-agent.ts（S7d）import 触发
registerSubAgent(pageGenSpec);
