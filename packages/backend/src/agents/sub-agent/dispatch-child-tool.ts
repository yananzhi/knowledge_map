/**
 * dispatch-child-tool.ts — 嵌套派发工具（S9b-1）。
 *
 * allowNesting=true 的子 agent（page-gen）调用 dispatch_child(childSpec) 运行时派生
 * 一个子任务（如 page-gen 派 animation-gen 生成难动画）。设计文档 §7。
 *
 * 工具 execute 流程（设计文档 §7.1）：
 * 1. 深度检查：沿 input.taskId 的 parentId 上溯到 root 数 depth，depth+1 > maxNestingDepth 拒绝
 * 2. spec-hash 缓存查找：算 childSpec 的确定性 hash，在任务树里找同 parentId + 同 hash 的
 *    completed child，命中 → 直接返回缓存 result（S10 resume 幂等的关键）
 * 3. 建 child 节点：withBatchWrite 临界区 read→add child TaskNode→write
 * 4. 直调 runSubAgent：构造 childInput → await runSubAgent。**不进 Orchestrator 派发池 semaphore**
 *    （防死锁：父占派发池槽位等 child，child 不需派发池槽位就能跑，只受 LLM fetch 闸限）
 * 5. 回填 result：withBatchWrite 临界区 read→标 child completed/failed + 写 result→write
 * 6. 返回 result.report 给父 LLM（作为 tool-result）
 *
 * 红线（设计文档 §7.2 死锁防护）：本工具 execute 内部**不得发起任何 LLM 调用**——
 * 父 agent 在 dispatch_child await 期间不调 LLM（天然释放 LLM fetch 闸给 child），但若
 * execute 内部发起了 LLM 调用，fetch 闸被占住，外层父链死锁。runSubAgent 本身调 LLM
 * （child 的 LLM），这是合法的——child 拿自己的 fetch 闸。禁止的是 execute 内部除
 * runSubAgent 之外的 LLM 调用（如手写 streamText）。
 *
 * S9 不实现 suspended 状态：父保持 running 在 dispatchSubAgent 槽位里阻塞等 child，
 * 语义等价设计文档 §7.2"释放 LLM 槽位"（await 时不调 LLM）。S10 resume 重跑 running
 * 父依赖 spec-hash 缓存命中保证幂等。
 */

import crypto from "node:crypto";
import { tool as aiTool, zodSchema, type ToolSet } from "ai";
import { z } from "zod";
import { TaskBatchService } from "../../services/task-batch-service.js";
import { logWarn } from "../../services/logger.js";
import { runSubAgent, getSubAgentSpec, listRegisteredSubAgentTypes } from "./registry.js";
import { toTaskResult } from "../orchestrator/orchestration-tools.js";
import { currentSpan } from "../trace-span-als.js";
import { childSpan } from "../trace.js";
import { guardConfig } from "../guard-config.js";
import type { TaskNode, TaskSubAgentType } from "@knowledge-world/shared";
import { getGenericSkill, listGenericSkills, validateGenericTools } from "./generic-skills.js";
import { validatePageGenTaskInputs } from "./page-gen-input-validation.js";
import type { SubAgentParentSkills, SubAgentRunInput, SubAgentSpec } from "./types.js";

// ---------------------------------------------------------------------------
// spec-hash：childSpec 的确定性 hash（S10 resume 幂等的关键）
// ---------------------------------------------------------------------------

/** 递归 stable stringify：对象 key 排序后序列化，保证相同内容相同输出。 */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const pairs = keys.map(k => `${JSON.stringify(k)}:${stableStringify(obj[k])}`);
  return `{${pairs.join(",")}}`;
}

/**
 * 算 childSpec 的确定性 hash（16 hex = 64 bit，够防碰撞）。
 * 输入 = SubTaskSpec 全字段（type/description/acceptanceCriteria/inputs/dependsOn/config）。
 * 无字段需排除——attempt/timestamp 本不在 SubTaskSpec 里。
 */
export function specHash(childSpec: unknown): string {
  return crypto.createHash("sha256").update(stableStringify(childSpec)).digest("hex").slice(0, 16);
}

// ---------------------------------------------------------------------------
// 深度计算：沿 parentId 上溯到 root
// ---------------------------------------------------------------------------

/** 算 task 的嵌套深度（root=0，顶层=1，子任务=2…）。读任务树只读，不持锁。 */
async function computeDepth(
  taskService: TaskBatchService,
  userId: string,
  batchId: string,
  taskId: string,
): Promise<number> {
  const batch = await taskService.readBatch(userId, batchId);
  let depth = 0;
  let currentId: string | null = taskId;
  const visited = new Set<string>(); // 防环
  while (currentId !== null && !visited.has(currentId)) {
    visited.add(currentId);
    const node: TaskNode | undefined = batch.tasks[currentId];
    if (!node) break;
    if (node.parentId === null) {
      // currentId 是 root（root 深度 0，但 root 自身不计入子任务深度）
      // 当 currentId === taskId 且其 parentId===null，说明 taskId 就是 root，depth=0
      break;
    }
    depth++;
    currentId = node.parentId;
  }
  return depth;
}

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

const childSpecSchema = z.object({
  type: z.enum(["page-gen", "animation-gen", "review", "explore", "generic"]).describe("子 agent 类型"),
  description: z.string().describe("子任务描述（给子 agent 的核心指令）"),
  acceptanceCriteria: z.array(z.string()).default([]).describe("验收标准"),
  inputs: z.object({
    nodeId: z.string().optional(),
    parentId: z.string().optional(),
    htmlFilename: z.string().optional(),
    constraints: z.record(z.unknown()).optional(),
  }).default({}),
  dependsOn: z.array(z.string()).optional(),
  config: z.record(z.unknown()).optional(),
});

const dispatchChildSchema = z.object({
  childSpec: childSpecSchema.describe("子任务规格"),
});

// ---------------------------------------------------------------------------
// Tool factory
// ---------------------------------------------------------------------------

/**
 * 构建 dispatch_child 工具。仅当 input.batchId 存在时返回 { dispatch_child }，
 * 否则返回 {}（非嵌套子 agent 不注册此工具）。
 *
 * @param input 父子 agent 的 SubAgentRunInput（取 batchId/taskId/ctx/model 等）
 * @param _spec 父子 agent 的 spec（保留参数，当前未用，未来 spec 级 override 用）
 * @param parentSkills S13 父级激活集合（B1+本任务 B2），透给子组装；缺席 ⇒ 子回落读 batch 快照
 */
export function buildDispatchChildTool(
  input: SubAgentRunInput,
  _spec?: SubAgentSpec,
  parentSkills?: SubAgentParentSkills,
): ToolSet {
  // batchId 缺失 → 不注册（非嵌套场景或调用方未透传 batchId）
  if (!input.batchId) return {};

  const { batchId, taskId } = input;
  const { userId, dataDir } = input.ctx;
  const taskService = new TaskBatchService(dataDir);

  return {
    dispatch_child: aiTool({
      description: "派生一个子任务（嵌套）。用于运行时委派难子问题给专门的子 agent（如 page-gen 派 animation-gen 生成难动画）。子任务完成后结果回填，继续当前流程。同 spec 的已完成子任务会命中缓存不重算。",
      inputSchema: zodSchema(dispatchChildSchema),
      execute: async (args: z.infer<typeof dispatchChildSchema>): Promise<string> => {
        const childSpec = args.childSpec;
        const maxNestingDepth = guardConfig.agentFlow.maxNestingDepth;

        if (childSpec.type === "page-gen") {
          const { missingFields, invalidFields } = validatePageGenTaskInputs(childSpec.inputs);
          if (missingFields.length > 0 || invalidFields.length > 0) {
            const problems = [
              ...(missingFields.length > 0 ? [`缺少必填 inputs：${missingFields.join("、")}`] : []),
              ...(invalidFields.length > 0
                ? [`node ID 格式非法：${invalidFields.join("、")}（每个连字符段须以字母开头）`]
                : []),
            ];
            return `❌ 派 page-gen ${problems.join("；")}。请补齐 parentId（挂载父节点 ID）和 nodeId（新页面 ID）后重调 dispatch_child。`;
          }
        }

        // 0. animation-gen 前置校验：缺 nodeId/htmlFilename 必死（animationGenRuntimeOf
        //    自举失败 → child attempt=0 直接 failed，进失败清单骚扰用户）。
        //    线上事故：父传空 inputs，建了必死节点。不建节点直接退回，让父当轮补参重调。
        if (childSpec.type === "animation-gen") {
          const missing: string[] = [];
          if (!childSpec.inputs.nodeId) missing.push("inputs.nodeId（当前页面节点 ID）");
          if (!childSpec.inputs.htmlFilename) missing.push("inputs.htmlFilename（当前节点 HTML 文件名，如 \"math-fraction.html\"）");
          if (missing.length > 0) {
            return `❌ 派 animation-gen 缺少必填 inputs：${missing.join("、")}。animation-gen 编辑已存在节点的占位容器，没有这两个定位不到文件，派了必失败。请补上后重调 dispatch_child（type/description/acceptanceCriteria 保持原样）。`;
          }
        }

        // 0b. review 前置校验：同上。review 的 runtime（htmlPath/nodeDir/reviewState）
        //     由 review-spec 从 inputs.nodeId + inputs.htmlFilename 自举，缺这两个
        //     会抛错 → child 秒挂进失败清单（DEV 事故 batch-16580_8wi457 即此：
        //     两个 review 孙任务 3ms/5ms 秒挂 "htmlPath/nodeDir/reviewState missing"）。
        if (childSpec.type === "review") {
          const missing: string[] = [];
          if (!childSpec.inputs.nodeId) missing.push("inputs.nodeId（要审查的页面节点 ID）");
          if (!childSpec.inputs.htmlFilename) missing.push("inputs.htmlFilename（要审查的 HTML 文件名，如 \"math-fraction.html\"）");
          if (missing.length > 0) {
            return `❌ 派 review 缺少必填 inputs：${missing.join("、")}。review 要读盘上的 HTML 做审查，没有这两个定位不到文件，派了必失败。请补上后重调 dispatch_child（type/description/acceptanceCriteria 保持原样）。`;
          }
        }

        // 0b2. generic 前置校验：运行时与派发入口使用同一份 skill 注册表。
        if (childSpec.type === "generic") {
          const skill = childSpec.inputs.constraints?.skill;
          if (typeof skill !== "string" || !getGenericSkill(skill)) {
            const available = listGenericSkills().join("、");
            logWarn("dispatch_child: generic skill 校验拒绝", {
              userId, batchId, taskId, skill: typeof skill === "string" ? skill : null,
            });
            return `❌ 派 generic 的 inputs.constraints.skill 缺失或未知（当前可用：${available}）。请使用 inputs: { nodeId, htmlFilename, constraints: { skill: "review-v2" } } 补齐后重调 dispatch_child。`;
          }
          const toolError = validateGenericTools(childSpec.inputs.constraints?.tools);
          if (toolError) return `❌ ${toolError}。请修正后重调 dispatch_child。`;
        }

        // 0b3. 注册表校验：type 未注册 → 建了也必死（runtime 查不到 spec，子任务 3ms
        //      秒挂 "SubAgentRunner: type \"x\" not registered"，并把整个批次记成失败）。
        //      注册是 import 副作用驱动的，而 page-gen-agent 只 import page-gen-spec，
        //      老 "review"（已由 generic + review-v2 取代）就属于"已下线但工具仍放行"
        //      的情况——线上 9 页批次断言 1!==0 即此。这里当场拦下，不产出必死节点。
        //      红线：只加校验、不动 schema/description —— 改 schema 会再次触发录制
        //      sidecar 基线漂移（见 plan/tmp/2026-10-15 真机基线记录）。
        const childSpecDef = getSubAgentSpec(childSpec.type);
        if (!childSpecDef) {
          if (childSpec.type === "review") {
            return "❌ 老 review 类型已下线（不再注册）：改由 generic + inputs.constraints.skill=\"review-v2\" 承担。"
              + "请改用 dispatch_child({ type: \"generic\", inputs: { nodeId, htmlFilename, constraints: { skill: \"review-v2\" } }, description, acceptanceCriteria }) 重派。";
          }
          return `❌ 子 agent 类型 "${childSpec.type}" 未注册（当前可用：${listRegisteredSubAgentTypes().join("、")}）。`
            + "派了必失败，请改用已注册类型重调 dispatch_child。";
        }

        // 0c. 方向 A：按 spec 装配 runtime。多数 spec 能从 inputs 自举（上面 0/0b 的前置
        //     校验只挡"自举所需定位信息本身就缺"）；explore 的 bodyContent 是预读正文、
        //     推不出来，必须由 spec.buildRuntime 真去读盘。
        //     放在建节点之前：装配失败（文件不存在等）→ 退回让父补参，不产出必死节点。
        //     红线：buildRuntime 只读盘/纯计算，不得发 LLM 调用（父在 await 期间不调 LLM，
        //     execute 内新增 LLM 调用会导致父链死锁）。
        let childRuntime: Readonly<Record<string, unknown>> | undefined;
        {
          // childSpecDef 已在 0b3 注册表校验里解析（未注册在那儿就 return 了）
          if (childSpecDef.buildRuntime) {
            try {
              const built = await childSpecDef.buildRuntime({
                inputs: childSpec.inputs,
                ctx: {
                  userId,
                  dataDir,
                  ...(childSpec.inputs.nodeId ? { nodeId: childSpec.inputs.nodeId } : {}),
                },
              });
              if (built) childRuntime = built;
            } catch (err) {
              return `❌ 派 ${childSpec.type} 装配 runtime 失败：${err instanceof Error ? err.message : String(err)}。请补齐 inputs 后重调 dispatch_child（type/description/acceptanceCriteria 保持原样）。`;
            }
          }
        }

        // 1. 深度检查（execute 入口，超限不调 runSubAgent）
        try {
          const depth = await computeDepth(taskService, userId, batchId, taskId);
          if (depth + 1 > maxNestingDepth) {
            return `❌ 嵌套深度超限：当前深度 ${depth}，派子任务将达 ${depth + 1}，上限 ${maxNestingDepth}。请改用其它方式（如直接 edit_html 实现，或放弃此动画）。`;
          }
        } catch (err) {
          return `❌ 深度检查失败: ${err instanceof Error ? err.message : String(err)}`;
        }

        // 2. spec-hash 缓存查找（同 parentId + 同 hash 的 completed child）
        const hash = specHash(childSpec);
        let cachedReport: string | null = null;
        try {
          const batch = await taskService.readBatch(userId, batchId);
          for (const node of Object.values(batch.tasks)) {
            if (node.parentId === taskId && node.status === "completed" && node.result) {
              // 算这个已有 child 的 spec 的 hash，比对
              if (specHash({
                type: node.type,
                description: node.spec.description,
                acceptanceCriteria: node.spec.acceptanceCriteria,
                inputs: node.spec.inputs,
                ...(node.spec.dependsOn ? { dependsOn: node.spec.dependsOn } : {}),
                ...(node.spec.config ? { config: node.spec.config } : {}),
              }) === hash) {
                cachedReport = node.result.report;
                break;
              }
            }
          }
        } catch {
          // 读失败不阻断，降级为重派
        }
        if (cachedReport !== null) {
          return `✅ 命中缓存（spec-hash 匹配的已完成子任务），直接返回结果：\n${cachedReport}`;
        }

        // 3. 建 child 节点（withBatchWrite 临界区）
        const childTaskId = `${taskId}-child-${hash.slice(0, 8)}`;
        const now = new Date().toISOString();
        try {
          await taskService.withBatchWrite(userId, batchId, async () => {
            const batch = await taskService.readBatch(userId, batchId);
            const childNode: TaskNode = {
              id: childTaskId,
              parentId: taskId,
              type: childSpec.type as TaskSubAgentType,
              spec: {
                type: childSpec.type as TaskSubAgentType,
                description: childSpec.description,
                acceptanceCriteria: childSpec.acceptanceCriteria,
                inputs: {
                  ...(childSpec.inputs.nodeId ? { nodeId: childSpec.inputs.nodeId } : {}),
                  ...(childSpec.inputs.parentId ? { parentId: childSpec.inputs.parentId } : {}),
                  ...(childSpec.inputs.htmlFilename ? { htmlFilename: childSpec.inputs.htmlFilename } : {}),
                  ...(childSpec.inputs.constraints ? { constraints: childSpec.inputs.constraints } : {}),
                },
                ...(childSpec.dependsOn ? { dependsOn: childSpec.dependsOn } : {}),
                ...(childSpec.config ? { config: childSpec.config } : {}),
              },
              status: "running",
              childIds: [],
              attempt: 0,
              createdAt: now,
              startedAt: now,
            };
            batch.tasks[childTaskId] = childNode;
            // 更新父 childIds
            const parent = batch.tasks[taskId];
            if (parent && !parent.childIds.includes(childTaskId)) {
              parent.childIds = [...parent.childIds, childTaskId];
            }
            await taskService.writeBatch(userId, batch);
          });
        } catch (err) {
          return `❌ 建子任务节点失败: ${err instanceof Error ? err.message : String(err)}`;
        }

        // 4. 直调 runSubAgent（不进派发池 semaphore，防死锁）
        // child 的 parentTraceCtx：从 ALS 取当前 span，childSpan 挂下
        const parentSpan = currentSpan();
        const childTrace = parentSpan ? childSpan(parentSpan, childTaskId) : undefined;
        // M7-T1：嵌套归属——父 agent = 当前 span 的 taskId（`ag_${taskId}`），
        // 会话沿父 ctx 透传；ALS 丢失时回落父 ctx 自带的 parentAgentId。
        const nestedParentAgentId = parentSpan?.taskId
          ? `ag_${parentSpan.taskId}`
          : input.ctx.parentAgentId ?? undefined;

        const childInput: SubAgentRunInput = {
          taskId: childTaskId,
          type: childSpec.type as TaskSubAgentType,
          description: childSpec.description,
          ...(childSpec.acceptanceCriteria.length > 0 ? { acceptanceCriteria: childSpec.acceptanceCriteria } : {}),
          inputs: {
            ...(childSpec.inputs.nodeId ? { nodeId: childSpec.inputs.nodeId } : {}),
            ...(childSpec.inputs.parentId ? { parentId: childSpec.inputs.parentId } : {}),
            ...(childSpec.inputs.htmlFilename ? { filename: childSpec.inputs.htmlFilename } : {}),
            ...(childSpec.inputs.constraints ? { constraints: childSpec.inputs.constraints } : {}),
          },
          ctx: {
            userId,
            dataDir,
            ...(childSpec.inputs.nodeId ? { nodeId: childSpec.inputs.nodeId } : {}),
            ...(childTrace ? { parentTraceCtx: childTrace } : {}),
            // M7-T1：会话沿父 ctx 透传；父 agent 见上
            ...(input.ctx.sessionId ? { sessionId: input.ctx.sessionId } : {}),
            ...(nestedParentAgentId ? { parentAgentId: nestedParentAgentId } : {}),
          },
          batchId, // 透传，供孙级 dispatch_child 用
          // S13 子继承：父集合透给子组装（缺席 ⇒ 子回落读 batch 快照）
          ...(parentSkills ? { parentSkills } : {}),
          model: input.model,
          ...(input.maxOutputTokens !== undefined ? { maxOutputTokens: input.maxOutputTokens } : {}),
          ...(input.abortSignal ? { abortSignal: input.abortSignal } : {}),
          ...(input.rawLog ? { rawLog: input.rawLog } : {}),
          ...(input.llmConfigMeta ? { llmConfigMeta: input.llmConfigMeta } : {}),
          // child 的 runtime：由 spec.buildRuntime 装配（方向 A，见上面步骤 0c）。
          // 未提供 buildRuntime 的 spec 走自举（page-gen 回落默认；review/animation-gen
          // 从 inputs.nodeId + inputs.htmlFilename 拼路径）。
          ...(childRuntime ? { runtime: childRuntime } : {}),
        };

        let childResult;
        try {
          childResult = await runSubAgent(childInput);
        } catch (err) {
          childResult = {
            status: "failed" as const,
            report: `子任务执行异常: ${err instanceof Error ? err.message : String(err)}`,
            artifacts: { updatedNodeIds: [], files: [] },
            metrics: { steps: 0, durationMs: 0 },
          };
        }

        // 5. 回填 result（withBatchWrite 临界区）
        const completedAt = new Date().toISOString();
        try {
          await taskService.withBatchWrite(userId, batchId, async () => {
            const batch = await taskService.readBatch(userId, batchId);
            const existing = batch.tasks[childTaskId];
            if (existing) {
              batch.tasks[childTaskId] = {
                ...existing,
                status: childResult.status === "failed" ? "failed" : "completed",
                result: toTaskResult(childResult),
                completedAt,
              };
            }
            await taskService.writeBatch(userId, batch);
          });
        } catch {
          // 回填失败不阻断父（父仍拿到 childResult.report）
        }

        // 6. 返回 result.report 给父 LLM
        const statusLabel = childResult.status === "failed" ? "失败" : "完成";
        return `${childResult.status === "failed" ? "⚠️" : "✅"} 子任务 ${childTaskId}（${childSpec.type}）${statusLabel}：\n${childResult.report}`;
      },
    }),
  };
}
