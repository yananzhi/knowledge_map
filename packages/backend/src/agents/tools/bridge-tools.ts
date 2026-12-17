/**
 * bridge-tools.ts — Bridge 三工具（C5，run2-learning 懒加载）。
 *
 * 独立工厂，不进 makeLearningTools：工具定义变动独立于学习工具集。
 *（Phase6：hash 已重锚 run1/run2-learning 生产装配；58 录制冻结到最终重录）。
 * freeze →（用户确认，下 turn）→ confirm 起批量；list 供跨 turn 续接。
 */
import { jsonSchema } from "ai";
import { TaskBatchService } from "../../services/task-batch-service.js";
import { runBatchInBackground } from "../orchestrator/unified-batch.js";
import { PHYSICS_GROUPS_INPUT_SCHEMA, validatePhysicsGroups, validatePhysicsOutlines } from "../skills/physics-station/outline.js";
import {
  createBuildDecision,
  listPendingDecisions,
  confirmBuildDecision,
} from "../learning-to-batch.js";
import type { ToolContext } from "./context.js";
import type { AgentToolDef } from "./types.js";
import type { ToolResult } from "./types.js";

export const FREEZE_PLAN_TOOL_NAME = "freeze_plan_for_build";
export const LIST_DECISIONS_TOOL_NAME = "list_pending_decisions";
export const CONFIRM_BUILD_TOOL_NAME = "confirm_plan_build";

export function makeBridgeTools(ctx: ToolContext): Record<string, AgentToolDef> {
  const { userId } = ctx;
  const plans = ctx.learningPlanService;
  if (!plans) throw new Error("bridge-tools: 学习计划服务不可用");

  async function notAvailable(): Promise<ToolResult> {
    return { success: false, result: "error", display: "学习计划服务不可用" };
  }

  return {
    [FREEZE_PLAN_TOOL_NAME]: {
      description:
        "冻结学习计划快照并建页确认单：用户确认计划后要一次建多页时先调本工具（不要直接起批量）。返回确认单 id 与页数；把摘要发给用户确认（改计划要重冻）。用户说开始建/确认后，下 turn 调 confirm_plan_build。",
      inputSchema: jsonSchema({
        type: "object" as const,
        properties: {
          plan_id: { type: "string" as const },
          scope: { type: "string" as const, enum: ["full", "first"], description: "full 全量一次建完，first 只建首概念全部页" },
          slugs: { type: "object" as const, description: "概念名到英文意译映射（可选，缺省服务端回落）" },
          physics_groups: PHYSICS_GROUPS_INPUT_SCHEMA,
        },
        required: ["plan_id", "scope"],
      }),
      execute: async (rawArgs): Promise<ToolResult> => {
        if (!plans) return notAvailable();
        const planId = String(rawArgs.plan_id ?? "").trim();
        const scope = String(rawArgs.scope ?? "").trim();
        if (!planId) return { success: false, result: "error", display: "缺少必要参数：plan_id" };
        if (scope !== "full" && scope !== "first") {
          return { success: false, result: "error", display: "scope 须为 full（全量）或 first（只建第一批），请先向用户确认再调用" };
        }
        try {
          const checkedOutlines = rawArgs.physics_outlines === undefined ? undefined : validatePhysicsOutlines(rawArgs.physics_outlines);
          const checkedGroups = rawArgs.physics_groups === undefined ? undefined : validatePhysicsGroups(rawArgs.physics_groups);
          if (checkedGroups && !checkedGroups.success) return { success: false, result: "error", display: `物理板块信息无效：${checkedGroups.errors.join("；")}` };
          if (checkedOutlines && !checkedOutlines.success) {
            return { success: false, result: "error", display: `物理精讲纲要无效：${checkedOutlines.errors.join("；")}` };
          }
          const snapshot = ctx.getSkillSnapshot?.();
          const physicsActive = snapshot?.inherited.some((skill) => skill.name === "physics-station-teaching") ?? false;
          if (checkedOutlines && snapshot && !physicsActive) {
            return { success: false, result: "error", display: "物理精讲 Skill 未激活或已停用，不能使用物理精讲纲要。" };
          }
          const decision = await createBuildDecision(
            ctx.dataDir, userId, plans, planId, scope,
            (rawArgs.slugs ?? undefined) as Record<string, string> | undefined,
            !physicsActive && checkedOutlines?.success ? checkedOutlines.outlines : undefined,
            physicsActive,
            checkedGroups?.success ? checkedGroups.groups : undefined,
          );
          const plan = await plans.getPlan(userId, planId);
          return {
            success: true,
            result: "success",
            display: `计划「${plan?.goal ?? planId}」已冻结（${scope === "full" ? "全量" : "第一批"}，确认单 ${decision.id}）：请向用户确认是否开始建页，用户确认后再调 confirm_plan_build。冻结后改计划须重冻。`,
            data: { decision_id: decision.id, plan_id: planId, scope },
          };
        } catch (err) {
          return { success: false, result: "error", display: err instanceof Error ? err.message : "冻结失败" };
        }
      },
    },

    [LIST_DECISIONS_TOOL_NAME]: {
      description: "列出待确认的建页确认单（跨 turn 续接：用户说开始建/确认时先查）。无待确认时返回空。",
      inputSchema: jsonSchema({ type: "object" as const, properties: {} }),
      readOnly: true,
      silent: true,
      execute: async (): Promise<ToolResult> => {
        if (!plans) return notAvailable();
        try {
          const pending = await listPendingDecisions(ctx.dataDir, userId);
          if (pending.length === 0) {
            return { success: true, result: "success", display: "当前没有待确认的建页确认单" };
          }
          return {
            success: true,
            result: "success",
            display: pending.map((d) => `${d.id}：计划 ${d.plan_id}（${d.scope}，冻结于${d.snapshot.frozen_at}）`).join("\n"),
            data: { decisions: pending.map((d) => ({ id: d.id, plan_id: d.plan_id, scope: d.scope })) },
          };
        } catch (err) {
          return { success: false, result: "error", display: err instanceof Error ? err.message : "查询失败" };
        }
      },
    },

    [CONFIRM_BUILD_TOOL_NAME]: {
      description:
        "确认起批量：用户确认后凭确认单 id 启动预构建（后台跑即时返回）。计划在冻结后被改过会报 stale（重调 freeze 再确认）。成功先回用户一句“已在后台生成”，不要干等。",
      inputSchema: jsonSchema({
        type: "object" as const,
        properties: {
          decision_id: { type: "string" as const },
        },
        required: ["decision_id"],
      }),
      execute: async (rawArgs): Promise<ToolResult> => {
        if (!plans) return notAvailable();
        const decisionId = String(rawArgs.decision_id ?? "").trim();
        if (!decisionId) return { success: false, result: "error", display: "缺少必要参数：decision_id" };
        try {
          const snapshot = ctx.getSkillSnapshot?.();
          const decision = (await listPendingDecisions(ctx.dataDir, userId)).find((item) => item.id === decisionId);
          if (snapshot && !snapshot.manifest.some((skill) => skill.name === "physics-station-teaching")) {
            if (decision?.physics_outlines || decision?.physics_deep_teaching) return { success: false, result: "error", display: "物理精讲 Skill 已停用，不能启动先前冻结的精讲建页。" };
          }
          if (decision?.physics_deep_teaching && !decision.physics_outlines && !snapshot?.inherited.some((skill) => skill.name === "physics-station-teaching")) {
            return { success: false, result: "error", display: "请先激活物理精讲 Skill，再确认已冻结的精讲建页。" };
          }
          // B7：统一后台不需要 plan_id/scope（reconciler 与 followup 凭 sidecar 自举）；
          // 决策存在性/新鲜度由 confirmBuildDecision 内快照双重校验负责。
          const out = await confirmBuildDecision(
            {
              dataDir: ctx.dataDir,
              userId,
              plans,
              mapService: ctx.mapService,
              taskService: new TaskBatchService(ctx.dataDir),
              sessionId: ctx.rawLog?.sessionId ?? "",
              ...(ctx.selectedNodeId !== undefined && ctx.selectedNodeId !== null
                ? { selectedNodeId: ctx.selectedNodeId }
                : {}),
              // 与 advance(prebuild) 同构：无外部 runner 时默认走统一后台（否则 batch 烂在 running 无人跑）。
              ...(ctx.prebuildRunner ? { runner: ctx.prebuildRunner } : {}),
              llmConfig: ctx.llmConfig,
              /* 旧确认单仍使用快照预构建，需要原后台 runner。 */
              ...(!ctx.prebuildRunner && !decision?.physics_deep_teaching ? { runner: ({ batchId, userRequest }: { batchId: string; userRequest: string }) =>
                runBatchInBackground({
                  userId,
                  dataDir: ctx.dataDir,
                  userRequest,
                  parentSessionId: ctx.rawLog?.sessionId ?? "",
                  sessionId: ctx.rawLog?.sessionId ?? "",
                  batchId,
                  llmConfig: ctx.llmConfig,
                }) } : {}),
              // S9 B1：执行时刻冻结快照（读 live 激活集；缺席即不带，下游 fail-open）。
              ...(ctx.getSkillSnapshot ? { skillSnapshot: ctx.getSkillSnapshot() } : {}),
            },
            decisionId,
          );
          return {
            success: true,
            result: "success",
            display: decision?.physics_deep_teaching && !decision.physics_outlines
              ? `精讲预构建已启动（batch_id=${out.batch_id}），后台先逐个知识点规划纲要，再生成页面；页面总数将在规划完成后确定。请通过 query_batch 查询实际状态。`
              : `预构建已启动（batch_id=${out.batch_id}，共 ${out.task_count} 页，后台逐页生成）：后续用 query_batch 传该 batch_id 查进度，全部 completed 后再向用户汇报；面板对应条目显示生成中，建完一页亮一页；失败的页不阻塞，最后会汇总提醒。`,
            data: { batch_id: out.batch_id, task_count: out.task_count },
          };
        } catch (err) {
          return { success: false, result: "error", display: err instanceof Error ? err.message : "确认启动失败" };
        }
      },
    },
  };
}
