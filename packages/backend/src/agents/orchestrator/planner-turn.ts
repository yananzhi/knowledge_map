/**
 * planner-turn.ts — 父 LLM 独立 turn（Plan/Review 决策点，S6）。
 *
 * Orchestrator 在 Plan/Review 决策点唤醒父 LLM 开一个 planner turn：
 * - 直接调 streamText（不复用 chatStream/executeAgentFlow——它们强耦合主 chat SSE +
 *   session 历史 + title/guidance，planner turn 都不需要）
 * - 隔离上下文：只看 systemPrompt（含 TaskBatch 摘要）+ 编排工具集
 * - 不进主 chat SSE、不进 session 历史（设计文档 §2.3：planner turn 仅 Debug 可见）
 * - childSpan trace（挂在 Orchestrator 根 span 下）
 *
 * 模式参考 runner.ts：streamText + stepCountIs + fullStream 消费 + raw-log + onTiming。
 * 但 planner turn 不需要分桶计时（那是子 agent 的事），只消费 text + tool-calls。
 */

import { streamText, stepCountIs, type ToolSet } from "ai";
import { appendTraceLog, childSpan } from "../trace.js";
import { runSpan } from "../trace-span-als.js";
import { extractCacheUsage } from "../usage-cache.js";
import { hashAssembly } from "../assembly-hash.js";
import { logWarn } from "../../services/logger.js";
import { DEFAULT_MAX_OUTPUT_TOKENS } from "../../services/chat-service.js";
import { TaskBatchService } from "../../services/task-batch-service.js";
import { buildDownstreamSkillSection, type DownstreamSkillExtra } from "../skills/skill-snapshot.js";
import { classifySkills, resolveSkillInstructions } from "../skills/subagent-activation/classifier.js";
import type { SkillSnapshot } from "@knowledge-world/shared";
import { makeOrchestrationTools } from "./orchestration-tools.js";
import type { OrchestrationToolContext, PlannerPhase } from "./types.js";
import type { TraceSpanContext } from "../trace.js";
import type { LanguageModelV3 } from "@ai-sdk/provider";

/** planner turn system prompt（含阶段 + TaskBatch 摘要提示） */
export function buildPlannerSystemPrompt(
  phase: PlannerPhase,
  opts?: {
    existingRootIds?: ReadonlyArray<string>;
    parentNodeId?: string;
    /** S10 B1 快照（下游 base 尾部拼常驻+继承块；缺席 ⇒ 与旧字节一致）。 */
    skillSnapshot?: SkillSnapshot;
    /** S12 B2 补激活（拼在继承块之后；缺席/空 ⇒ 不拼块）。 */
    extraActivated?: ReadonlyArray<DownstreamSkillExtra>;
  },
): string {
  const phaseInstruction = phase === "plan"
    ? `你现在是 Plan 阶段。请用 write_subtask_spec 把用户请求拆解为顶层子任务（按页面为主粒度），然后用 dispatch_pending 触发派发。`
    : `你现在是 Review 阶段。所有子任务已完成。请用 read_subtask_result 读各子任务报告，决定 accept/retry/replan/delegate-review。全部 accept 后用 finalize_batch 结束批次。审核铁律：page-gen/animation-gen 子任务零交付（报告中"交付节点 0 个"）却 status=completed，不得 accept——判 retry（重做）或 replan（改 spec）；零交付 accept 即整页静默丢失事故。（注：artifacts.files 恒为空是已知上报口径，只看交付节点数。）
重跑铁律：failed 任务修好（改 spec / 补父节点）后，必须调 retry_task 把它打回 pending 才会重跑——只改 spec 不重跑（write_subtask_spec 不碰状态）。修完逐个 retry，再调 dispatch_pending 触发重派。
能力缺失铁律：failureCode=capability_missing 表示当前执行路径没有任务要求的能力，属于不可重试失败；不得对它调用 retry_task，也不得只改同一 generic spec 后重试。保留原失败报告与失败任务，不要覆盖或删除现场。若能明确由另一条已支持的执行路径完成，可新建任务重新编排（例如确属地图操作时交给 main-agent）；否则在批次总结中向用户说明该能力缺口。`;
  // V1 Loop 实证：planner 看不到地图，"基于常识假设 science 存在"导致首个子任务 get_node 父节点
  // 失败后空手返回 completed。parentId 必须用调用方注入的现有顶层节点（唯一真相来源）。
  const existingRootsSection = !opts || opts.existingRootIds === undefined
    ? `- 现有顶层节点未知（未注入）：parentId 优先用 math；需要新学科父节点时，先写一个建父节点的 page-gen task（nodeId=学科名），子页 dependsOn 它。禁止假设任何学科根已存在。`
    : opts.existingRootIds.length === 0
      ? `- 地图根下暂无顶层节点：第一个 task 建学科父节点（如 math），其余子页 dependsOn 它。禁止假设任何学科根已存在。`
      : `- 现有顶层节点（唯一真相来源，你看不到地图）：${opts.existingRootIds.join("、")}`;
  // E-plumbing：用户选中的挂载父（调用方保证已存在，可信）——优先级高于现有①②：
  // page-gen 的 inputs.parentId 直接填它，禁止自建父 hub。自建父 hub 即违规（挂载断言会抓）。
  // 无选中时本节缺席（旧路：按顶层/同批自定）。
  const physicsTeaching = opts?.skillSnapshot?.inherited.some((skill) => skill.name === "physics-station-teaching") ?? false;
  const trustedParentSection = !opts?.parentNodeId
    ? ""
    : `- 用户选中的挂载父节点（已存在，可信，直接用）：${opts.parentNodeId}。` +
      (physicsTeaching
        ? `若该节点就是精讲知识点，子页面直接挂其下；若它是学科或主题，则先在其下创建具体知识点，允许在该知识点下创建精讲子页面，并让子页面依赖知识点任务。所有新节点必须位于选中节点的子树中。`
        : `所有 page-gen 子任务的 inputs.parentId 一律填它，禁止自建父 hub（如按主题另起父节点），禁止挂到别的父下。`);
  // A1+A3+B2：page-gen 必填字段 + 依赖排序 + 风格规格（仅 Plan 阶段需要）
  const pageGenConstraints = phase === "plan" ? `

=== page-gen 子任务必填字段（硬约束，缺一不可）===
每个 type: "page-gen" 的子任务，write_subtask_spec 的 inputs **必须**填全：
- parentId：新节点挂载到哪个父节点的 node-id（不能空，空则子 agent 会乱挂位置）。**不要填字符串 "null"/"undefined"/"none"**——这些是伪 null，会挂到不存在的节点。顶层任务用 write_subtask_spec 的顶层 parentId 字段（省略或 null），但 inputs.parentId 必须填实际父节点 node-id（如 science / math / root）。
- nodeId：新节点 ID，必须匹配 /^[a-z][a-z0-9]*(-[a-z][a-z0-9]*)*$/（kebab-case）。规则：小写字母/数字/连字符；**每个连字符段必须以字母开头**，数字只能跟在字母后（math2、grade4-vocab 合法）。**章节序号不能单独成段**：liq-atm-01-why-pressure / math-2 非法，应写 liq-atm-n01-why-pressure（数字段加 n 前缀）或 liq-atm-why-pressure。格式非法会在写入时被直接拒绝。
- htmlFilename：HTML 文件名，固定为 "\${nodeId}.html"
- constraints.node_type：页面类型，讲解页填 "page:intro"、练习页填 "page:exercise"、测验页填 "page:quiz"（V2 实证：不填则子 agent 全按默认 intro 建，题页会错体裁）。介绍页为主时全填 page:intro 即可。
- constraints.difficulty：**题页必填**，四选一 —— "basic"（基础，一步到位）/ "intermediate"（中等，两步小综合）/ "advanced"（难，多步推理+易错题）/ "challenge"（挑战，跨领域应用+易错题）。它决定这一页出多难的题；不填子 agent 只能自己猜，猜出来多半是最简单那档。介绍页不分难度，留空即可。
缺 parentId、parentId 伪 null、或 nodeId 格式非法，write_subtask_spec 会直接拒绝（工具返回 error，并给出可照抄的合法 ID），你在 Plan 阶段需重写 spec。

=== 练习/测验页的难度分册（默认四页递进）===
用户请求里写了难度（如"难度=中等""要难一点的题"）→ 所有题页都按那一档拆，constraints.difficulty 填对应值。
用户请求里写了"四级都要"或**完全没提难度**（最常见）→ **每个主题拆 4 个题页**，难度逐页递增，不要合并成一页：
- node_id：{概念slug}-exercise-basic、{概念slug}-exercise-intermediate、{概念slug}-exercise-advanced、{概念slug}-exercise-challenge（难度逐页升高；数字段首非法，勿用 -2 风格后缀）
- 四页都填 constraints.node_type="page:exercise"，constraints.difficulty 依次填 "basic" / "intermediate" / "advanced" / "challenge"
- 四页挂同一个 inputs.parentId，彼此之间不配 dependsOn（可并行）
**默认就是拆四页**：把一个主题的练习压成一页题，子 agent 没有难度信号就只能出最简单那几道——这是"出的题偏简单"的直接成因。

=== 顶层 parentId（任务树父子关系，Bug 3 防护）===
write_subtask_spec 的顶层 parentId 参数控制**任务树嵌套关系**（TaskNode.parentId），与 inputs.parentId（页面挂载父节点）是不同概念：
- 顶层子任务（直接挂 root）：**省略**顶层 parentId 或传 null。不要传字符串 "null"/"undefined"/"none"——这些是伪 null，会被工具拒绝。
- 嵌套子任务（挂到另一个子任务下，如 dispatch_child 派生的）：传父任务的 taskId。
- 绝大多数 planner 创建的子任务都是顶层子任务（省略 parentId 即可）。嵌套关系由 dispatch_child 工具运行时建立（page-gen 派 animation-gen），planner 不需要手动建嵌套。
- dependsOn 控制执行顺序（等依赖完成才跑），与 parentId（任务树结构）是独立概念。依赖另一个子任务的动画任务仍是顶层子任务（省略 parentId），配 dependsOn 即可。

=== 节点层级与依赖（A3）===
- 主页面/索引页（如"太阳系行星知识地图"主页）：parentId 必须指向确认存在的节点，优先级：①下面列出的现有顶层节点；②本批次内其他子任务的 nodeId（先写建父页的 task 并配 dependsOn）。禁止"基于常识"假设 science 等学科存在——不存在的 parentId 会让首个运行的子任务 get_node 失败后空手返回 completed，造成整页静默丢失。
${existingRootsSection}
- 各内容子页（如各行星页）：parentId 指向主页面的 nodeId，且必须配 dependsOn: ["主页 taskId"]，保证主页面先生成、子页挂到主页节点下而非散落到 root 顶层。${trustedParentSection ? `\n${trustedParentSection}` : ""}
- 禁止单独建"确保父节点/占位/检查"类 task（如 explore 空 inputs 去看父节点在不在）：page-gen 子任务遇到缺失父节点会自动创建（page-gen 流程第 2 步），你只管让所有 page-gen 的 parentId 指向同一个父 ID 即可。V1 实证：ensure 类 task 必失败（空 inputs 无东西可读），白白污染失败清单。
- 节点 ID 用 kebab-case，不要用大写、空格、中文。
- 依赖多个前置页的子页，dependsOn 列全部前置 taskId。

=== 风格一致性（B2）===
同批次多个 page-gen 子任务视觉风格必须一致。Plan 阶段请定一份统一风格规格，写入每个 page-gen 子任务的 inputs.constraints.styleSpec（自然语言），覆盖：
- 配色方案（主色/背景色/强调色，给具体 hex 或语义描述）
- 必用的 CSS 类（框架提供 .example/.tip/.real-world/.counter-intuitive/.prerequisites 等，子 agent 会用）
- 布局结构（如"每个页面顶部有参数卡片，主体分介绍段落+趣味知识+相邻纯文本提示"，相邻页面的关联用纯文本提示而非跳转链接）
所有子 agent 拿同一份 styleSpec，保证多页面风格不跑偏。
若已有同批基准页（如主页面），可让后续子页配 inputs.constraints.styleReferenceNodeId 指向基准节点 ID，子 agent 生成前会 get_node 读基准页 HTML 作为风格参考。

=== acceptanceCriteria 措辞约束（重要）===
page-gen 子任务的 acceptanceCriteria **不要写"跳转链接 / 可点击跳转 / 点击打开子页 / 卡片跳转到详情页"等要求**——page-gen 页面在 iframe 沙箱渲染，**无法实现跨节点跳转**（宿主未提供跳转接口）。若验收标准要求跳转，page-gen 子 agent 会自造 navigateTo 等无效函数，生成坏按钮。
- 索引页/主页要关联子页面：改写"用纯文本提示相关子页面"（如"页面含三个朝代卡片，每个卡片用纯文本标注朝代名，不生成可跳转按钮"）。
- 子页要关联兄弟/父页：改写"底部用纯文本提示相邻知识点"（如"底部纯文本提示'返回主页用顶部返回按钮'，不生成跳转到兄弟页的链接"）。
- "返回主页"可用框架已有的 goBack()（page-gen-spec 已注入），不算跨节点跳转，可保留。` : "";
  const mainAgentConstraints = phase === "plan" ? `

=== 主 Agent 交接任务 ===
- 删除、移动或建立节点引用等 page-gen 没有的操作，分别写成 type: "main-agent" 的任务，不要派 generic 或 page-gen 冒充节点管理。
- 每个交接任务只执行一个工具操作；inputs.constraints.verification 必须写 { tool: 工具名, args: 完整参数对象 }。主 Agent 仅能执行这组指定写操作，回执会核对工具结果；其他能力可按工具名与参数指定。
- 例如删除：inputs: { constraints: { verification: { tool: "delete_node", args: { node_id: "intro10" } } } }。删除不能填 force；若有引用需要用户确认。
- 移动用 move_node，args 填 node_id 和 new_parent_id；创建引用用 create_link_node，args 填 parent_id、target_id 和固定合法的 link_id。
- 用 dependsOn 连接页面与交接任务：先完成并交付新页面，再删除旧页面；交接之后也可以安排其他子任务依赖它。不要把主 Agent 任务写进 page-gen 的验收要求里。
- explore 子任务必须在 inputs.nodeId 填要读取的节点 ID；只在 description 写节点名无法定位文件。修订规格时保留必要的 dependsOn，不要重跑已交付页面。
` : "";
  const base = `你是长程任务编排的父 LLM（planner）。你通过编排工具操作任务树，**看不到任何 HTML**，只看任务树 + 结构化报告。

${phaseInstruction}${pageGenConstraints}${mainAgentConstraints}

可用工具：
- read_task_batch: 读任务树状态（只读摘要，不含 HTML）
- write_subtask_spec: 创建/更新子任务规格（Plan 阶段用）
- retry_task: 把 completed/failed 子任务打回 pending 重跑（Review 阶段修完后用，再调 dispatch_pending 触发）
- dispatch_pending: 通知 Orchestrator 开始派发 pending 子任务
- read_subtask_result: 读某子任务结果报告（Review 阶段用）
- request_review: 派审核子 Agent（review-v2）深审某子任务结果（审核开关关闭时会被跳过）
- finalize_batch: 审核通过，结束批次（Review 阶段用）

原则：
- 拆解粒度以页面为主，难动画可留给 page-gen 运行时 dispatch_child（后续步支持）
- 每个子任务的 description 要具体可执行（给子 agent 的核心指令）
- Review 时优先看报告自审，需要细审才委派审核子 Agent（request_review）`;
  // S10/S12：下游 base 尾部拼快照块（B1 常驻+继承 + B2 补激活）。无快照 ⇒ 零字节变化。
  return base + buildDownstreamSkillSection(opts?.skillSnapshot, opts?.extraActivated);
}

/** 对话历史单条（角色 + 文本；调用方从会话读取，此处只做拼接） */
export interface PlannerHistoryMessage {
  readonly role: string;
  readonly content: string;
}

/** 安全上限：历史总字符超限时截最早、保最新并标记（先全量透传看效果，过滤以后再加） */
const MAX_HISTORY_CHARS = 100_000;

/**
 * Plan 阶段用户提示词 = 原请求置顶 + 全量对话历史附后。
 * 无历史时原样返回（老批次/单测行为不变）。
 */
export function buildPlanUserPrompt(
  userRequest: string,
  history: ReadonlyArray<PlannerHistoryMessage> = [],
): string {
  if (history.length === 0) return userRequest;
  let kept = [...history];
  let omitted = 0;
  let total = kept.reduce((n, m) => n + m.content.length, 0);
  while (kept.length > 0 && total > MAX_HISTORY_CHARS) {
    total -= kept[0].content.length;
    kept = kept.slice(1);
    omitted++;
  }
  const marker = omitted > 0 ? `（已省略最早 ${omitted} 条消息）\n` : "";
  const lines = kept.map((m) => `【${m.role}】${m.content}`);
  return `${userRequest}\n\n=== 本次对话历史（理解需求的背景，任务以首句请求为准）===\n${marker}${lines.join("\n")}`;
}

/** planner turn 运行结果 */
export interface PlannerTurnResult {
  readonly text: string;
  readonly stepCount: number;
  readonly durationMs: number;
  /** dispatch_pending 是否被调用（Plan 阶段触发派发） */
  readonly dispatchTriggered: boolean;
  /** finalize_batch 是否被调用（Review 阶段结束批次） */
  readonly finalizeTriggered: boolean;
}

/** 跑一个 planner turn。
 *  @param phase plan/review
 *  @param toolCtx 编排工具上下文（含 batchId/model/...）
 *  @param model 父 LLM model
 *  @param parentSpan Orchestrator 根 span（planner turn 用 childSpan 挂下）
 *  @param userPrompt 用户原始请求（Plan 阶段）或 Review 提示（Review 阶段） */
export async function runPlannerTurn(
  phase: PlannerPhase,
  toolCtx: OrchestrationToolContext,
  model: LanguageModelV3,
  parentSpan: TraceSpanContext,
  userPrompt: string,
  options?: {
    maxSteps?: number; maxOutputTokens?: number; abortSignal?: AbortSignal;
    existingRootIds?: ReadonlyArray<string>; parentNodeId?: string;
    /**
     * S12：分类器任务描述（调用方传 batch 原始 userRequest，避免把 planner userPrompt
     * 里附的 100KB 对话历史塞进小调用）。缺席 ⇒ 用 userPrompt 前 2000 字回落。
     */
    taskDescription?: string;
  },
): Promise<PlannerTurnResult> {
  const startTime = Date.now();
  const maxSteps = options?.maxSteps ?? 10;
  const maxOutputTokens = options?.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;

  // 状态追踪：工具 execute 通过回调通知
  let dispatchTriggered = false;
  let finalizeTriggered = false;
  const ctxWithCallbacks: OrchestrationToolContext = {
    ...toolCtx,
    parentTraceCtx: parentSpan,
    onDispatchPending: () => { dispatchTriggered = true; },
    onFinalize: () => { finalizeTriggered = true; },
  };

  // AgentToolDef 是项目自定义类型（execute 返回 ToolResult），streamText 期望 ToolSet。
  // chat-service 用 Record<string, any> 绕过——这里同样用类型断言（项目既有模式）。
  const tools = makeOrchestrationTools(ctxWithCallbacks) as unknown as ToolSet;
  // S10 B1：按 batchId 读快照（老批次/读失败 ⇒ 无快照，fail-open，prompt 与旧字节一致）。
  let skillSnapshot: SkillSnapshot | undefined;
  try {
    skillSnapshot = (await new TaskBatchService(toolCtx.dataDir).readBatch(toolCtx.userId, toolCtx.batchId)).skillSnapshot;
  } catch (err) {
    logWarn("planner-turn: 快照读取失败，按无快照继续", {
      userId: toolCtx.userId, batchId: toolCtx.batchId, err: err instanceof Error ? err.message : String(err),
    });
  }
  // S12 B2：仅 Plan 阶段跑分类器（Review 不跑，GATE-1 定案 c）。与 turn 同模型
  // （toolCtx.model），失败 ⇒ 空（fail-open 只带 B1）。主 run system 此后冻结。
  let extraActivated: DownstreamSkillExtra[] = [];
  if (phase === "plan" && skillSnapshot && skillSnapshot.manifest.length > 0) {
    try {
      const names = await classifySkills({
        model,
        taskDescription: options?.taskDescription ?? userPrompt.slice(0, 2000),
        acceptanceCriteria: [],
        manifest: skillSnapshot.manifest,
        inheritedNames: skillSnapshot.inherited.map((i) => i.name),
        ...(options?.abortSignal ? { abortSignal: options.abortSignal } : {}),
      });
      extraActivated = await resolveSkillInstructions({
        names,
        dataDir: toolCtx.dataDir,
        userId: toolCtx.userId,
        manifest: skillSnapshot.manifest,
        exclude: new Set(skillSnapshot.inherited.map((i) => i.name)),
      });
    } catch (err) {
      logWarn("planner-turn: B2 分类链失败，fail-open 只带 B1", {
        userId: toolCtx.userId, batchId: toolCtx.batchId, err: err instanceof Error ? err.message : String(err),
      });
      extraActivated = [];
    }
  }
  const systemPrompt = buildPlannerSystemPrompt(phase, {
    existingRootIds: options?.existingRootIds,
    ...(options?.parentNodeId ? { parentNodeId: options.parentNodeId } : {}),
    ...(skillSnapshot ? { skillSnapshot } : {}),
    ...(extraActivated.length > 0 ? { extraActivated } : {}),
  });
  const span = childSpan(parentSpan, `planner-${phase}`);

  return runSpan(span, async () => {
    // M7-T1：planner 行进主 agent 文件（toolCtx.sessionId = 批次 parentSessionId；缺省 legacy）
    const plog = (record: Record<string, unknown>): Promise<void> =>
      appendTraceLog(toolCtx.dataDir, toolCtx.userId, parentSpan.traceId, record,
        toolCtx.sessionId ? { agentId: toolCtx.sessionId, kind: "main", sessionId: toolCtx.sessionId } : undefined);
    await plog({
      event: "planner_turn_start",
      phase,
      span_id: span.spanId,
      parent_span_id: parentSpan.spanId,
    });
    // S12：快照激活落盘（B1 常有、快照在即记；B2 仅 Plan 阶段有。空数组也记 = 可观测的"判过且无"）。
    if (skillSnapshot) {
      await plog({
        event: "planner_skill_activate",
        phase,
        source: "B1",
        skills: skillSnapshot.inherited.map((i) => i.name),
        manifest_version: skillSnapshot.manifestVersion,
      });
      if (phase === "plan") {
        await plog({
          event: "planner_skill_activate",
          phase,
          source: "B2",
          skills: extraActivated.map((e) => e.name),
          manifest_version: skillSnapshot.manifestVersion,
        });
      }
    }

    let fullText = "";
    let stepCount = 0;

    try {
      const result = streamText({
        model,
        system: systemPrompt,
        prompt: userPrompt,
        tools,
        // finalize_batch writes the durable terminal state itself; do not ask the
        // planner for an extra conversational turn after that commit.
        stopWhen: [stepCountIs(maxSteps), () => finalizeTriggered],
        maxOutputTokens,
        abortSignal: options?.abortSignal,
      });

      for await (const part of result.fullStream) {
        switch (part.type) {
          case "text-delta":
            fullText += (part as { text: string }).text;
            break;
          case "tool-call": {
            stepCount; // tool-call 计入步数（finish-step 收尾时 +1）
            await plog({
              event: "planner_tool_call",
              phase,
              tool_name: (part as { toolName: string }).toolName,
              tool_call_id: (part as { toolCallId: string }).toolCallId,
            });
            break;
          }
          case "finish-step":
            stepCount++;
            break;
          case "error": {
            const errPart = part as { error?: unknown };
            throw errPart.error instanceof Error
              ? errPart.error
              : new Error(`planner turn stream error: ${String(errPart.error ?? "unknown")}`);
          }
          default:
            break;
        }
      }

      const text = fullText || (await result.text) || "";
      const durationMs = Date.now() - startTime;

      // M7-T4：planner turn 收尾写 step_finish（与主流程同构字段，经 plog 进主 agent 文件）。
      // usage 取失败（拒/异常）则不写行（无 usage 不硬造，usage_recorded 保持 false 语义）。
      let plannerUsage: unknown = null;
      try {
        plannerUsage = await result.usage;
      } catch {
        plannerUsage = null;
      }
      if (plannerUsage) {
        const cacheReading = extractCacheUsage(plannerUsage);
        const plannerAssembly = hashAssembly({
          system: systemPrompt,
          tools: tools as unknown as Record<string, unknown>,
          messages: [{ role: "user", content: userPrompt }],
        });
        const pu = plannerUsage as {
          inputTokens?: { total?: number } | number;
          outputTokens?: { total?: number } | number;
          totalTokens?: number;
        };
        await plog({
          event: "step_finish",
          phase,
          step_number: stepCount,
          finish_reason: "stop",
          usage_input: typeof pu.inputTokens === "number" ? pu.inputTokens : pu.inputTokens?.total,
          usage_output: typeof pu.outputTokens === "number" ? pu.outputTokens : pu.outputTokens?.total,
          usage_total: pu.totalTokens,
          usage_raw_keys: typeof plannerUsage === "object" && plannerUsage !== null
            ? Object.keys(plannerUsage) : [],
          usage_inputTokens: JSON.parse(JSON.stringify(pu.inputTokens ?? null)),
          usage_outputTokens: JSON.parse(JSON.stringify(pu.outputTokens ?? null)),
          usage_cache_read: cacheReading.cacheRead,
          usage_input_total: cacheReading.inputTotal,
          usage_cache_source: cacheReading.source,
          assembly_system_hash: plannerAssembly.systemHash,
          assembly_tools_hash: plannerAssembly.toolsHash,
          assembly_prefix_hash: plannerAssembly.prefixHash,
        });
      }

      await plog({
        event: "planner_turn_end",
        phase,
        steps: stepCount,
        durationMs,
        dispatchTriggered,
        finalizeTriggered,
      });

      return { text, stepCount, durationMs, dispatchTriggered, finalizeTriggered };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      logWarn("planner-turn: failed", { phase, err: errMsg });
      await plog({
        event: "planner_turn_end",
        phase,
        status: "failed",
        error: errMsg,
        steps: stepCount,
        durationMs: Date.now() - startTime,
      });
      // re-throw：让 orchestrator 的 catch 块标 batch=failed + 发 batch_done status=failed。
      // 修复前曾吞异常返回 { dispatchTriggered: false } 的伪正常结果，导致 orchestrator
      // 走正常流程结束但 batch.status 停在 "planning"、root.status 停在 "running"，
      // 批次假死（实证 batch-32510：planner authorization failed 后批次卡 planning 不结束）。
      throw err instanceof Error ? err : new Error(String(err));
    }
  });
}
