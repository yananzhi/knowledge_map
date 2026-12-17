/**
 * orchestration-tools.ts — 父 LLM 专属编排工具集（S6）。
 *
 * 父 LLM 在 planner turn（Plan/Review 决策点）里用这 6 个工具操作 TaskBatch：
 * - read_task_batch: 读任务树状态（只读摘要，不含 HTML）
 * - write_subtask_spec: 创建/更新子任务规格
 * - dispatch_pending: 通知 Orchestrator 开始串行派发 pending 子任务
 * - read_subtask_result: 读某子任务结果报告（文本，非 HTML）
 * - request_review: 派通用子 Agent（review-v2）深审某子任务结果
 * - finalize_batch: 审核通过，结束批次
 *
 * 设计要点：
 * - 走 AgentToolDef 模式（与 makePlanTools/makeHtmlTools 一致），planner turn 单独构建
 * - 不混入 createAgentTools（普通 agent turn 零改动）
 * - 父 LLM 看不到任何 HTML，只看任务树 + 结构化报告（上下文不爆的根本保证）
 * - 工具 execute 通过 OrchestrationToolContext 拿 batchId/model/taskService，不捕获外部 scope
 */

import { z } from "zod";
import { getGenericSkill, listGenericSkills, validateGenericTools } from "../sub-agent/generic-skills.js";
import { isPseudoNullString } from "../sub-agent/page-gen-input-validation.js";
import { TaskBatchService } from "../../services/task-batch-service.js";
import { ConfigService } from "../../services/config-service.js";
import { MapService } from "../../services/map-service.js";
import { logWarn } from "../../services/logger.js";
import { sharedSettingsScopeFor } from "../../services/knowledge-maps/paths.js";
import { sanitizeId } from "../../services/node-id-utils.js";
import { childSpan } from "../trace.js";
import { isValidNodeId } from "../path-guard.js";
import { runSubAgent } from "../sub-agent/registry.js";
import type { SubAgentRunInput, SubAgentRunResult } from "../sub-agent/types.js";
import type { TaskNode, SubTaskSpec } from "@knowledge-world/shared";
import type { AgentToolDef, ToolResult } from "../tools/types.js";
import type { OrchestrationToolContext } from "./types.js";
import { validateHandoffTaskGraph } from "./task-graph-validation.js";
import { hasHandoffVerification } from "./handoff-verifier.js";

// ---------------------------------------------------------------------------
// Review 开关门（P2：补"开关关不掉批量审核"的漏）
// ---------------------------------------------------------------------------

/** 任务树节点的 review 属性判定：老 review 类型，或 generic(review-v2)。 */
function isReviewTask(task: {
  readonly type: string;
  readonly spec: { readonly inputs: { readonly constraints?: Readonly<Record<string, unknown>> } };
}): boolean {
  if (task.type === "review") return true;
  return task.type === "generic" && task.spec.inputs.constraints?.skill === "review-v2";
}

/**
 * review 派发门禁：`review_animation_mode=off` 时 review 类任务成功态跳过。
 *
 * @returns 跳过原因（应跳过）/ null（放行）。配置读不到时 fail-open 放行
 * （readConfig 本身永不抛，缺席回落 auto）。
 * 调用方：request_review（planner 主动派）+ dispatchSubAgent（任务树派发）。
 */
/** 读用户审核开关档（读不到回落 auto；P3 台账 mode 字段同源）。 */
export async function readReviewAnimationMode(dataDir: string, userId: string): Promise<"off" | "auto" | "always"> {
  const shared = sharedSettingsScopeFor(dataDir, userId);
  return (await new ConfigService(shared.dataDir).readConfig(shared.dirKey)).content_gen?.review_animation_mode ?? "auto";
}

export async function shouldSkipReviewDispatch(
  dataDir: string,
  userId: string,
  task: {
    readonly type: string;
    readonly spec: { readonly inputs: { readonly constraints?: Readonly<Record<string, unknown>> } };
  },
): Promise<string | null> {
  if (!isReviewTask(task)) return null;
  const mode = await readReviewAnimationMode(dataDir, userId);
  if (mode !== "off") return null;
  return "审核已关闭（review_animation_mode=off），跳过 review 子任务（不消耗 LLM）。如需深审请在设置里打开页面审核。";
}

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

/**
 * 为非法 nodeId 生成一个可照抄的合法建议（纯数字段加 `n` 前缀，规则同 sanitizeId）。
 *
 * 只用于错误提示，**绝不静默改写 spec**——nodeId 是用户可见标识，会被父节点的
 * parentId、html URL、后续 dependsOn 引用；偷偷改名会让任务树与报告对不上。
 *
 * @returns 合法建议 ID；清洗后仍不合法（如纯数字/空串）时返回 null。
 */
function suggestLegalNodeId(raw: string): string | null {
  const sanitized = sanitizeId(raw);
  return isValidNodeId(sanitized) ? sanitized : null;
}

/** parentId refine：拒绝 "null"/"undefined"/空串等伪 null 字符串。
 *  LLM 误把 null 写成字符串 "null" 时，原 schema（z.string().nullable()）会原样通过，
 *  导致挂到不存在的 "null" 节点下（Bug 2）。 */
const parentIdRefine = (v: string | null | undefined): boolean => {
  if (v == null) return true; // null/undefined 合法（顶层任务）
  return !isPseudoNullString(v);
};

/** backend SubAgentRunResult（readonly）→ shared TaskNode.result（mutable）结构转换。
 *  两者字段对齐，但 readonly vs mutable 类型不兼容，需显式提取。 */
export function toTaskResult(r: SubAgentRunResult): NonNullable<TaskNode["result"]> {
  return {
    status: r.status,
    ...(r.failureCode ? { failureCode: r.failureCode } : {}),
    report: r.report,
    artifacts: {
      updatedNodeIds: [...r.artifacts.updatedNodeIds],
      files: [...r.artifacts.files],
    },
    metrics: {
      steps: r.metrics.steps,
      durationMs: r.metrics.durationMs,
      ...(r.metrics.tokens ? { tokens: { ...r.metrics.tokens } } : {}),
    },
    ...(r.decompositionRequest ? {
      decompositionRequest: {
        reason: r.decompositionRequest.reason,
        suggestedChildType: r.decompositionRequest.suggestedChildType,
        suggestedChildSpec: { ...r.decompositionRequest.suggestedChildSpec } as Record<string, unknown>,
      },
    } : {}),
  };
}

const writeSubtaskSpecSchema = z.object({
  taskId: z.string().describe("子任务 ID（如 page-1）"),
  type: z.enum(["page-gen", "animation-gen", "review", "explore", "generic", "main-agent"]).describe("执行者类型"),
  description: z.string().describe("任务描述（给子 agent 的核心指令）"),
  acceptanceCriteria: z.array(z.string()).default([]).describe("验收标准"),
  parentId: z.string().nullable().default(null).refine(parentIdRefine, "parentId 不能是 \"null\"/\"undefined\"/空串等伪 null 字符串；顶层任务请省略或传 null").describe("父任务 ID（任务树父子关系，非页面挂载）。顶层子任务省略或传 null（自动挂 root）；嵌套子任务传父任务 taskId。不要传字符串 'null'。与 inputs.parentId（页面挂载父节点 node-id）是不同概念"),
  inputs: z.object({
    nodeId: z.string().optional(),
    parentId: z.string().optional().refine(parentIdRefine, "inputs.parentId 不能是 \"null\"/\"undefined\"/空串等伪 null 字符串；page-gen 任务必填合法父节点 node-id（应已存在或是本批次其他任务的 nodeId，派发时全量校验，不满足则该任务标 failed 不派发）"),
    htmlFilename: z.string().optional(),
    constraints: z.record(z.unknown()).optional(),
  }).default({}),
  dependsOn: z.array(z.string()).optional().describe("依赖的其他 taskId"),
});

const readSubtaskResultSchema = z.object({
  taskId: z.string().describe("要读结果的子任务 ID"),
});

const requestReviewSchema = z.object({
  taskId: z.string().describe("要深审的子任务 ID"),
  problem: z.string().describe("审核关注点（如「检查动画是否有 bug」）"),
});

// ---------------------------------------------------------------------------
// Tool factory
// ---------------------------------------------------------------------------

export function makeOrchestrationTools(ctx: OrchestrationToolContext): Record<string, AgentToolDef> {
  const taskService = new TaskBatchService(ctx.dataDir);

  return {
    // 1. read_task_batch — 读任务树状态（只读摘要，不含 HTML）
    read_task_batch: {
      description: "读取当前批次的任务树状态（只读摘要，不含 HTML）。返回各任务的 id/type/status/spec 概要 + completed 任务的 report 摘要。",
      inputSchema: z.object({}),
      readOnly: true,
      silent: true,
      execute: async (): Promise<ToolResult> => {
        try {
          const batch = await taskService.readBatch(ctx.userId, ctx.batchId);
          const summary = Object.values(batch.tasks).map(t => ({
            id: t.id,
            parentId: t.parentId,
            type: t.type,
            status: t.status,
            attempt: t.attempt,
            description: t.spec.description,
            dependsOn: t.spec.dependsOn ?? [],
            inputs: t.spec.inputs,
            ...(t.handoff ? { handoff: { state: t.handoff.state, reason: t.handoff.reason, nextAttemptAt: t.handoff.nextAttemptAt } } : {}),
            ...(t.result?.failureCode ? { failureCode: t.result.failureCode } : {}),
            ...(t.attemptHistory?.length ? { previousAttempts: t.attemptHistory.map((entry) => ({
              attempt: entry.attempt, status: entry.result.status, failureCode: entry.result.failureCode,
              reportPreview: entry.result.report.slice(0, 200),
            })) } : {}),
            ...(t.result ? { reportPreview: t.result.report.slice(0, 200) } : {}),
          }));
          return {
            success: true,
            result: "success",
            display: `批次 ${ctx.batchId}：${summary.length} 个任务，状态=${batch.status}`,
            detail: JSON.stringify({ batchStatus: batch.status, tasks: summary }, null, 2),
          };
        } catch (err) {
          return { success: false, result: "error", display: `读批次失败: ${err instanceof Error ? err.message : String(err)}` };
        }
      },
      toModelOutput: async ({ output }) => ({ type: "text" as const, value: output.detail ?? output.display ?? "" }),
    },

    // 2b. retry_task — Review 阶段显式重试（R3-V1-R4 实证缺口）。
    // review 只能 write_subtask_spec 改规格（状态不动）+ finalize，失败任务在 run 内
    // 永无复活通道——review 修完 spec 也白修（R3-V1-R4：6 个 parentId 修好了，任务仍 failed）。
    // 本工具补齐 review 承诺的 retry：failed/completed → pending（attempt+1，结果清空）。
    // batch.status 不动（review 循环自会重派；与外部 rerun 路由不同——路由因"无运行中
    // Orchestrator"才翻 running，run 内翻反而干扰 W13 的 reviewing/running 条件）。
    // I5：命名式显式动作，与 rerun 同 spirit（禁的是静默自动复活，见 R1）。
    // 2. write_subtask_spec — 创建/更新子任务规格（序号保留，2b 为 review 配套）
    retry_task: {
      description: "把一个 completed/failed 子任务打回 pending 重跑（attempt+1，结果清空）。spec 改完必须调它才会重跑——只改 spec 不重跑。修好失败任务后逐个调，然后调 dispatch_pending 触发重派。",
      inputSchema: z.object({
        taskId: z.string().min(1).describe("要重跑的子任务 ID"),
      }),
      silent: true,
      execute: async (rawArgs: Record<string, unknown>): Promise<ToolResult> => {
        const parsed = z.object({ taskId: z.string().min(1) }).safeParse(rawArgs);
        if (!parsed.success) {
          return { success: false, result: "error", display: "参数校验失败: taskId 不能为空" };
        }
        try {
          let retried = false;
          await taskService.withBatchWrite(ctx.userId, ctx.batchId, async () => {
            const batch = await taskService.readBatch(ctx.userId, ctx.batchId);
            const task = batch.tasks[parsed.data.taskId];
            if (!task) {
              throw new Error(`子任务 ${parsed.data.taskId} 不存在`);
            }
            if (task.result?.failureCode === "capability_missing") {
              throw new Error(`任务 ${task.id} 的 failureCode=capability_missing 表示当前执行器不具备所需能力，不可原规格重试；请保留失败报告，改派到具备该能力的执行路径或向用户说明`);
            }
            const unexecutedHandoff = task.type === "main-agent" && task.status === "failed" && task.handoff?.state === "failed" && !task.handoff.attemptId;
            if (task.type === "main-agent" && !unexecutedHandoff) {
              throw new Error(`主 Agent 交接任务 ${task.id} 不可直接重试；请先核对结果并创建新任务`);
            }
            if (task.type === "page-gen" && task.status === "completed" &&
                task.result?.status === "completed" && task.result.artifacts.updatedNodeIds.length > 0 &&
                Object.values(batch.tasks).some((item) => item.type === "main-agent")) {
              throw new Error(`页面任务 ${task.id} 已交付，交接批次不能直接重跑并覆盖已交付页面`);
            }
            if (task.type === "generic") {
              const skill = task.spec.inputs.constraints?.skill;
              if (typeof skill !== "string" || !getGenericSkill(skill)) {
                throw new Error(`能力缺失：generic skill 未注册；请先修改任务规格，可用：${listGenericSkills().join("、")}`);
              }
              const toolError = validateGenericTools(task.spec.inputs.constraints?.tools);
              if (toolError) throw new Error(`能力缺失：${toolError}；请先修改任务规格`);
            }
            if (task.status !== "completed" && task.status !== "failed") {
              throw new Error(`子任务 ${parsed.data.taskId} 当前状态为 ${task.status}，仅 completed/failed 可重试`);
            }
            batch.tasks[parsed.data.taskId] = {
              ...task,
              status: "pending",
              ...(unexecutedHandoff && task.handoff ? { handoff: { ...task.handoff, state: "pending", reason: undefined } } : {}),
              ...(task.result ? { attemptHistory: [...(task.attemptHistory ?? []), {
                attempt: task.attempt, result: task.result, ...(task.completedAt ? { completedAt: task.completedAt } : {}),
              }] } : {}),
              result: undefined,
              startedAt: undefined,
              completedAt: undefined,
              attempt: unexecutedHandoff ? task.attempt : task.attempt + 1,
            };
            await taskService.writeBatch(ctx.userId, batch);
            retried = true;
          });
          return {
            success: true,
            result: "success",
            display: `子任务 ${parsed.data.taskId} 已打回 pending（重跑排队，调 dispatch_pending 触发派发）`,
          };
        } catch (err) {
          return { success: false, result: "error", display: `重试失败: ${err instanceof Error ? err.message : String(err)}` };
        }
      },
      toModelOutput: async ({ output }) => ({ type: "text" as const, value: output.display ?? "" }),
    },
    write_subtask_spec: {
      description: "创建或更新一个子任务规格（写 TaskBatch）。Plan 阶段用此工具拆解根任务为顶层子任务。",
      inputSchema: writeSubtaskSpecSchema,
      silent: true,
      execute: async (rawArgs: Record<string, unknown>): Promise<ToolResult> => {
        const parsed = writeSubtaskSpecSchema.safeParse(rawArgs);
        if (!parsed.success) {
          // P1：参数校验拒绝记 rawArgs（线上 9/19 拒绝不可定位的教训：工具层未持久化被拒入参）。
          logWarn("orchestration-tools: write_subtask_spec 参数校验拒绝", {
            userId: ctx.userId, batchId: ctx.batchId,
            taskId: typeof rawArgs.taskId === "string" ? rawArgs.taskId : undefined,
            issues: parsed.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; "),
            rawArgs,
          });
          return { success: false, result: "error", display: `参数校验失败: ${parsed.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ")}` };
        }
        const args = parsed.data;
        if (args.type === "generic") {
          const skill = args.inputs.constraints?.skill;
          if (typeof skill !== "string" || !getGenericSkill(skill)) {
            return { success: false, result: "error", display: `generic 任务需要有效的 inputs.constraints.skill；当前可用：${listGenericSkills().join("、")}。` };
          }
          const toolError = validateGenericTools(args.inputs.constraints?.tools);
          if (toolError) return { success: false, result: "error", display: toolError };
        }
        if (args.type === "main-agent" && !hasHandoffVerification(args.inputs.constraints?.verification)) {
          logWarn("orchestration-tools: 主 Agent 交接验证参数缺失", { userId: ctx.userId, batchId: ctx.batchId, taskId: args.taskId });
          return { success: false, result: "error", display: "主 Agent 任务必须填写 inputs.constraints.verification，例如 { tool: \"delete_node\", args: { node_id: \"old\" } }。" };
        }
        try {
          // B-fix 收进锁（W1）：与派发写回/终态翻转同队，防 torn + 丢更新。
          // 转移守卫：终态拒绝（plan 拆解 + review 重规划都允许，非终态即放行）。
          let refused = "";
          let rejected = "";
          let fallbackNote = "";
          await taskService.withBatchWrite(ctx.userId, ctx.batchId, async () => {
            const batch = await taskService.readBatch(ctx.userId, ctx.batchId);
            if (batch.status === "completed" || batch.status === "failed") {
              refused = `批次已终态（status=${batch.status}），拒绝写入子任务规格`;
              logWarn("orchestration-tools: write_subtask_spec 终态拒绝", {
                userId: ctx.userId, batchId: ctx.batchId, taskId: args.taskId, status: batch.status,
              });
              return;
            }
            // P1：page-gen inputs.parentId 缺省时，先看顶层 parentId 是否误填的节点 id。
            // planner 高频混用两种 parentId（线上 9/19 拒绝）。顶层是具体字符串、不是任务、
            // 且是已存在地图节点 → 回退采用（任务树仍挂 root）；否则 fail-fast 拒绝 + 可照抄示例。
            // 边界（既有回归锁定）：顶层 null/缺省不猜（BUG 1）；伪 null 走 schema 拒绝；
            // 未来任务名不偷（保 child-first 嵌套顺序自由，不乱挂）。
            let effectiveInputs = args.inputs;
            if (args.type === "page-gen" && (!args.inputs.parentId || isPseudoNullString(args.inputs.parentId))) {
              const top = args.parentId;
              let adopted: string | null = null;
              if (top != null && !isPseudoNullString(top) && !batch.tasks[top]) {
                try {
                  const node = await new MapService(ctx.dataDir).readNode(ctx.userId, top);
                  if (node) adopted = top;
                } catch {
                  adopted = null;
                }
              }
              if (adopted) {
                effectiveInputs = { ...args.inputs, parentId: adopted };
                fallbackNote = `（inputs.parentId 缺省，已按顶层 parentId 回退为 ${adopted}；任务树挂 root）`;
                logWarn("orchestration-tools: write_subtask_spec inputs.parentId 回退采用顶层 parentId", {
                  userId: ctx.userId, batchId: ctx.batchId, taskId: args.taskId, adopted,
                });
              } else {
                // Bug 1 延续：fail-fast 拒绝，让 planner LLM 在 Plan 阶段就收到反馈重写 spec
                //（静默通过会在 orchestrator 执行 page-gen 时直接 failed，更贵）。
                rejected =
                  `page-gen 子任务的 inputs.parentId 必填（挂载父节点 node-id，如 science / math / root）。` +
                  `当前值: ${JSON.stringify(args.inputs.parentId) ?? "undefined"}。` +
                  `修正示例：inputs: { parentId: "science", nodeId: "<新节点id>", htmlFilename: "<节点id>.html" }，` +
                  `顶层 parentId 省略或 null（任务树挂 root）。不要把节点 id 填到顶层 parentId，也不要填 "null"/"undefined" 字符串。`;
                logWarn("orchestration-tools: write_subtask_spec inputs.parentId 缺省拒绝", {
                  userId: ctx.userId, batchId: ctx.batchId, taskId: args.taskId,
                  topParentId: args.parentId ?? null, rawArgs,
                });
                return;
              }
            }
            // A2c：nodeId 格式写时 fail-fast（batch-91470 生产事故，2026-11-04）。
            // 用户要求按 1→8 顺序拆 8 节，planner 写成 liq-atm-01-why-pressure …（章节序号
            // 作为连字符段）。NODE_ID_RE 要求每段以字母开头，-01- 非法。旧链路只校验
            // parentId，nodeId 非法要拖到派发守卫才标 failed：8 个任务在 15:14:25 同一秒
            // 内秒败（attempt=0），planner 等整批跑完进 Review 读报告才重写，白等约 9 分钟。
            // 与 Bug 1 同策略：写入即拒 + 给出可照抄的合法 ID，让 planner 在同一 Plan turn 内改。
            // 缺 nodeId 仍由派发守卫兜底（允许先写 spec 后补；FB 收敛用例依赖该行为）。
            if (args.type === "page-gen" && effectiveInputs.nodeId && !isValidNodeId(effectiveInputs.nodeId)) {
              const badNodeId = effectiveInputs.nodeId;
              const suggestion = suggestLegalNodeId(badNodeId);
              rejected =
                `page-gen 子任务的 inputs.nodeId 格式非法：${JSON.stringify(badNodeId)} 不匹配 ` +
                `^[a-z][a-z0-9]*(-[a-z][a-z0-9]*)*$——要求全小写、每个连字符段以字母开头（01 这类数字段、大写、下划线均非法）。` +
                (suggestion ? `建议改为 ${JSON.stringify(suggestion)}；` : "") +
                `或去掉数字段（如 liq-atm-why-pressure）。修正后重新调用 write_subtask_spec。`;
              logWarn("orchestration-tools: write_subtask_spec nodeId 格式非法拒绝", {
                userId: ctx.userId, batchId: ctx.batchId, taskId: args.taskId,
                nodeId: badNodeId, suggestion,
              });
              return;
            }
            // 顶层子任务（planner 不传 parentId = null）默认挂到 root 下。
            // 否则子任务 parentId=null 不进 root.childIds，allTopLevelDone 永远 false，
            // 子任务全完成后批次仍停在 running 不收敛（前端显示"执行中"假死）。
            // 回退采用时顶层是节点名（非任务），任务树同样挂 root。
            //
            // 注（V1-R3 教训）：parentId 存在性不在此校验——写时要求"父先写"会打乱
            // planner 的自然书写顺序（子先写、父后写是合法的），曾逼 planner 20 步烧空。
            // 存在性收敛到派发时 A2 守卫（全量可见、无顺序问题），见 orchestrator.ts。
            const effectiveParentId = fallbackNote ? batch.rootTaskId : (args.parentId ?? batch.rootTaskId);
            // 自依赖边防御（batch-36536 事故）：dependsOn 含自身 taskId 会让
            // dispatch 拓扑谓词永远判未就绪，批次 planning 假死。写入即剥离 + 告警，
            // 其余依赖原样保留（与 buildPrebuildTasks 组装侧同规则）。
            const existing = batch.tasks[args.taskId];
            const hasHandoff = Object.values(batch.tasks).some((task) => task.type === "main-agent");
            const rawDependsOn = args.dependsOn ?? (hasHandoff ? existing?.spec.dependsOn : undefined) ?? [];
            const dependsOn = rawDependsOn.filter((d) => d !== args.taskId);
            if (dependsOn.length !== rawDependsOn.length) {
              logWarn("orchestration-tools: write_subtask_spec 剥离自依赖边", {
                userId: ctx.userId, batchId: ctx.batchId, taskId: args.taskId,
                stripped: rawDependsOn.filter((d) => d === args.taskId),
              });
            }
            const spec: SubTaskSpec = {
              type: args.type,
              description: args.description,
              acceptanceCriteria: args.acceptanceCriteria,
              inputs: effectiveInputs,
              ...(dependsOn.length > 0 ? { dependsOn } : {}),
            };
            const now = new Date().toISOString();
            if (existing && (existing.type === "main-agent" || args.type === "main-agent") && existing.status !== "pending") {
              rejected = `主 Agent 任务 ${args.taskId} 已开始执行，不能修改规格；请创建新任务。`;
              return;
            }
            const task: TaskNode = existing
              ? { ...existing, spec, type: args.type, parentId: effectiveParentId,
                  handoff: args.type === "main-agent" ? existing.handoff ?? { operationId: `${ctx.batchId}/${args.taskId}`, state: "pending" } : undefined }
              : {
                  id: args.taskId,
                  parentId: effectiveParentId,
                  type: args.type,
                  spec,
                  status: "pending",
                  childIds: [],
                  attempt: 0,
                  createdAt: now,
                  ...(args.type === "main-agent" ? { handoff: { operationId: `${ctx.batchId}/${args.taskId}`, state: "pending" as const } } : {}),
                };
            batch.tasks[args.taskId] = task;
            // 更新父任务的 childIds（父存在且未包含）
            if (batch.tasks[effectiveParentId]) {
              const parent = batch.tasks[effectiveParentId];
              if (parent && !parent.childIds.includes(args.taskId)) {
                parent.childIds = [...parent.childIds, args.taskId];
              }
            }
            await taskService.writeBatch(ctx.userId, batch);
          });
          if (refused) {
            return { success: false, result: "error", display: refused };
          }
          if (rejected) {
            return { success: false, result: "error", display: rejected };
          }
          return { success: true, result: "success", display: `子任务 ${args.taskId} 已写入（type=${args.type}）${fallbackNote}` };
        } catch (err) {
          logWarn("orchestration-tools: write_subtask_spec 写入失败", {
            userId: ctx.userId, batchId: ctx.batchId,
            taskId: typeof rawArgs.taskId === "string" ? rawArgs.taskId : undefined,
            err: err instanceof Error ? err.message : String(err), rawArgs,
          });
          return { success: false, result: "error", display: `写入子任务失败: ${err instanceof Error ? err.message : String(err)}` };
        }
      },
      toModelOutput: async ({ output }) => ({ type: "text" as const, value: output.display ?? "" }),
    },

    // 3. dispatch_pending — 通知 Orchestrator 开始串行派发 pending 子任务
    dispatch_pending: {
      description: "通知 Orchestrator 开始串行派发所有 pending 子任务。Plan 阶段写完规格后调用此工具触发执行。",
      inputSchema: z.object({}),
      silent: true,
      execute: async (): Promise<ToolResult> => {
        try {
          const batch = await taskService.readBatch(ctx.userId, ctx.batchId);
          const error = validateHandoffTaskGraph(batch);
          if (error) return { success: false, result: "error", display: `无法派发：${error}。请修正任务规格后重试。` };
        } catch (err) {
          return { success: false, result: "error", display: `无法检查任务依赖：${err instanceof Error ? err.message : String(err)}` };
        }
        ctx.onDispatchPending?.();
        return { success: true, result: "success", display: "已通知 Orchestrator 开始派发 pending 子任务" };
      },
      toModelOutput: async ({ output }) => ({ type: "text" as const, value: output.display ?? "" }),
    },

    // 4. read_subtask_result — 读某子任务结果报告（文本，非 HTML）
    read_subtask_result: {
      description: "读取某子任务的结果报告（文本，非 HTML）。Review 阶段用此工具看 completed 子任务的报告。",
      inputSchema: readSubtaskResultSchema,
      readOnly: true,
      silent: true,
      execute: async (rawArgs: Record<string, unknown>): Promise<ToolResult> => {
        const parsed = readSubtaskResultSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return { success: false, result: "error", display: `参数校验失败: ${parsed.error.issues.map(i => i.message).join("; ")}` };
        }
        try {
          const batch = await taskService.readBatch(ctx.userId, ctx.batchId);
          const task = batch.tasks[parsed.data.taskId];
          if (!task) {
            return { success: false, result: "error", display: `子任务 ${parsed.data.taskId} 不存在` };
          }
          if (!task.result) {
            return { success: true, result: "success", display: `子任务 ${parsed.data.taskId} 状态=${task.status}（无结果报告）` };
          }
          // V1：display 附交付节点计数（review 铁律卡零交付 accept 的依据；files 恒为空不列）
          const arts = task.result.artifacts;
          return {
            success: true,
            result: "success",
            display: `子任务 ${parsed.data.taskId} 报告（status=${task.result.status}，交付节点 ${arts.updatedNodeIds.length} 个）`,
            detail: task.result.report,
            data: {
              status: task.result.status,
              artifacts: task.result.artifacts,
              metrics: task.result.metrics,
            },
          };
        } catch (err) {
          return { success: false, result: "error", display: `读子任务结果失败: ${err instanceof Error ? err.message : String(err)}` };
        }
      },
      toModelOutput: async ({ output }) => ({ type: "text" as const, value: output.detail ?? output.display ?? "" }),
    },

    // 5. request_review — 派通用子 Agent（review-v2）深审某子任务结果
    request_review: {
      description: "派一个审核子 Agent（review-v2：动态图 JS + 示意图 LaTeX + 视觉报告）深审某子任务的结果。Review 阶段需要细审时用。审核开关关闭时此调用会被跳过。",
      inputSchema: requestReviewSchema,
      silent: true,
      execute: async (rawArgs: Record<string, unknown>): Promise<ToolResult> => {
        const parsed = requestReviewSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return { success: false, result: "error", display: `参数校验失败: ${parsed.error.issues.map(i => i.message).join("; ")}` };
        }
        try {
          const batch = await taskService.readBatch(ctx.userId, ctx.batchId);
          const targetTask = batch.tasks[parsed.data.taskId];
          if (!targetTask) {
            return { success: false, result: "error", display: `子任务 ${parsed.data.taskId} 不存在` };
          }
          // P2 门禁：off 档成功态跳过（不建子任务、不烧 LLM）。
          const skip = await shouldSkipReviewDispatch(ctx.dataDir, ctx.userId, {
            type: "review",
            spec: { inputs: {} },
          });
          if (skip !== null) {
            return { success: true, result: "success", display: skip };
          }
          // P3 台账 mode 字段：门禁已过，此处必非 off，读值透传。
          const reviewMode = await readReviewAnimationMode(ctx.dataDir, ctx.userId);
          // 派 review 子 agent（P2 起走 generic + review-v2，不再走老 review 类型）
          // B-fix 注意：runSubAgent 是分钟级长任务，禁入锁（I2）。回填才进锁（W11），锁内重读防 stale 覆盖。
          const reviewTaskId = `review-${parsed.data.taskId}-${Date.now()}`;
          const span = ctx.parentTraceCtx ? childSpan(ctx.parentTraceCtx, reviewTaskId) : undefined;
          const subInput: SubAgentRunInput = {
            taskId: reviewTaskId,
            type: "generic",
            description: parsed.data.problem,
            inputs: {
              nodeId: targetTask.spec.inputs.nodeId,
              filename: targetTask.spec.inputs.htmlFilename,
              constraints: { skill: "review-v2", focus: "all", trigger: "orchestrator", mode: reviewMode },
            },
            ctx: {
              userId: ctx.userId,
              dataDir: ctx.dataDir,
              nodeId: targetTask.spec.inputs.nodeId,
              ...(span ? { parentTraceCtx: span } : {}),
              // M7-T1：会话归属透传（父 = 主 agent = 会话）
              ...(ctx.sessionId ? { sessionId: ctx.sessionId, parentAgentId: ctx.sessionId } : {}),
            },
            model: ctx.subAgentModelOverride ?? ctx.model,
            maxOutputTokens: ctx.maxOutputTokens,
            abortSignal: ctx.abortSignal,
            rawLog: ctx.rawLog,
            llmConfigMeta: ctx.llmConfigMeta,
          };
          const result = await runSubAgent(subInput);
          // review 结果作为新子任务写回 TaskBatch（B-fix W11：锁内重读+写，防 stale 覆盖）
          const now = new Date().toISOString();
          await taskService.withBatchWrite(ctx.userId, ctx.batchId, async () => {
            const fresh = await taskService.readBatch(ctx.userId, ctx.batchId);
            const freshTarget = fresh.tasks[parsed.data.taskId];
            if (!freshTarget) {
              throw new Error(`子任务 ${parsed.data.taskId} 不存在（回填时已被删除）`);
            }
            const reviewTask: TaskNode = {
              id: reviewTaskId,
              parentId: parsed.data.taskId,
              type: "generic",
              spec: {
                type: "generic",
                description: parsed.data.problem,
                acceptanceCriteria: [],
                inputs: {
                  ...freshTarget.spec.inputs,
                  constraints: { skill: "review-v2", focus: "all", trigger: "orchestrator", mode: reviewMode },
                },
              },
              status: result.status === "completed" ? "completed" : "failed",
              result: toTaskResult(result),
              childIds: [],
              attempt: 0,
              createdAt: now,
              startedAt: now,
              completedAt: now,
            };
            fresh.tasks[reviewTaskId] = reviewTask;
            if (freshTarget.childIds && !freshTarget.childIds.includes(reviewTaskId)) {
              freshTarget.childIds.push(reviewTaskId);
            }
            await taskService.writeBatch(ctx.userId, fresh);
          });
          return {
            success: result.status !== "failed",
            result: result.status !== "failed" ? "success" : "error",
            display: `review 子代理 ${reviewTaskId} 完成（status=${result.status}）`,
            detail: result.report,
          };
        } catch (err) {
          return { success: false, result: "error", display: `request_review 失败: ${err instanceof Error ? err.message : String(err)}` };
        }
      },
      toModelOutput: async ({ output }) => ({ type: "text" as const, value: output.detail ?? output.display ?? "" }),
    },

    // 6. finalize_batch — 审核通过，结束批次
    finalize_batch: {
      description: "审核通过，结束批次（Batch→completed）。Review 阶段所有子任务 accept 后调用此工具。",
      inputSchema: z.object({
        summary: z.string().optional().describe("批次最终总结（给用户看的报告，不含 HTML）"),
      }),
      silent: true,
      execute: async (rawArgs: Record<string, unknown>): Promise<ToolResult> => {
        const parsed = z.object({ summary: z.string().optional() }).safeParse(rawArgs);
        if (!parsed.success) {
          return { success: false, result: "error", display: `参数校验失败: ${parsed.error.issues.map(i => i.message).join("; ")}` };
        }
        // B2 终态守卫（compare-and-swap）：abort 已触发直接拒绝，不写 completed；
        // 只允许 running/reviewing 收尾，禁 failed→completed（堵 abort/finalize 落盘竞态）
        // 与 planning 空规划误收尾。终态判定以落盘为准，不依赖内存。
        if (ctx.abortSignal?.aborted) {
          return { success: false, result: "error", display: "finalize_batch 被拒：任务已取消（abort），批次将以 failed 结算" };
        }
        try {
          // B2 终态 CAS：临界区内重读 + 条件 + 写，防止 cancel/finalize 落盘交错
          // 把 failed 翻回 completed。终态判定以临界区内重读为准。
          const outcome = await taskService.withBatchWrite(ctx.userId, ctx.batchId, async () => {
            const batch = await taskService.readBatch(ctx.userId, ctx.batchId);
            if (batch.status !== "running" && batch.status !== "reviewing") {
              return { ok: false as const, status: batch.status };
            }
            batch.status = "completed";
            // root 占位同步终态（失败路径已标 root failed，对称；否则 root 恒 running 污染进度统计）
            const root = batch.tasks[batch.rootTaskId];
            if (root && root.status !== "completed" && root.status !== "failed") {
              root.status = "completed";
            }
            await taskService.writeBatch(ctx.userId, batch);
            return { ok: true as const };
          });
          if (!outcome.ok) {
            return { success: false, result: "error", display: `finalize_batch 被拒：批次状态=${outcome.status}（仅 running/reviewing 可收尾）` };
          }
        } catch (err) {
          return { success: false, result: "error", display: `finalize_batch 失败: ${err instanceof Error ? err.message : String(err)}` };
        }
        // 通知回调在临界区外：completed 已落盘，其抛错不得翻转成功结果
        try {
          ctx.onFinalize?.();
        } catch { /* 通知失败不影响已落盘终态 */ }
        return { success: true, result: "success", display: `批次 ${ctx.batchId} 已完成` };
      },
      toModelOutput: async ({ output }) => ({ type: "text" as const, value: output.display ?? "" }),
    },
  };
}
