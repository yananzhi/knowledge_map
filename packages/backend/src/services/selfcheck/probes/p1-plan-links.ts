/**
 * selfcheck/probes/p1-plan-links.ts — P1 学习计划引用探针（L0 纯读）。
 *
 * 查什么：learning-plan.json 里各条目存的 `node_id` 直链是否还指得上——
 *  - 节点已消失（改名/合并/删除后未跟上）→ 悬空引用，读时按名也救不回来的才算真断；
 *  - 节点仍在但无可开页面（页被删/归档）→ 面板按钮点了没反应。
 *
 * 不查什么：`node_id` 为空的条目（宁缺毋滥的合法状态，读时按名自动重解析）。
 *
 * 修（第二层，探针不管执行）：C 类手册——按 finding 定位到计划条目，在知识地图
 * 找到正确节点后调 updatePlan 重写该条目的 node_id（或清空走读时自动重解析），
 * 改后重跑 P1 复检。rename-id / merge / combine 的常规路径已有数据层 remap 跟进，
 * 这里兜的是历史脏数据与意外路径。
 */

import { MapService } from "../../map-service.js";
import {
  LearningPlanService,
  buildPlanLinkSnapshot,
  isPlanLinkOpenable,
} from "../../learning-plan-service.js";
import { registerProbe } from "../registry.js";
import type { ProbeContext, SelfcheckFinding, SelfcheckProbe } from "../types.js";

export const P1_PROBE_ID = "P1";

export async function runP1Probe(ctx: ProbeContext): Promise<SelfcheckFinding[]> {
  const mapService = new MapService(ctx.dataDir);
  const planService = new LearningPlanService(mapService);
  let plans;
  try {
    plans = await planService.readAllPlans(ctx.userId);
  } catch {
    return [];
  }
  if (plans.length === 0) return [];
  let snapshot;
  try {
    const fullMap = await mapService.readFullMap(ctx.userId);
    snapshot = buildPlanLinkSnapshot(fullMap.nodes);
  } catch {
    // map 不可读时 fail-open（与 resolvePlanLinks 同语：原样返回，不误报）
    return [];
  }

  const findings: SelfcheckFinding[] = [];
  const push = (
    kind: "dangling" | "unopenable",
    planId: string,
    planGoal: string,
    entryDesc: string,
    nodeId: string,
  ): void => {
    const reason =
      kind === "dangling"
        ? `节点「${nodeId}」已不在知识地图里（改名/合并/删除后引用没跟上）`
        : `节点「${nodeId}」仍在，但它自己和后代都没有可开页面（面板按钮点了没反应）`;
    findings.push({
      checkId: P1_PROBE_ID,
      level: "warn",
      title: kind === "dangling" ? "学习计划引用悬空：节点已消失" : "学习计划引用无页：点了打不开",
      detail:
        `学习计划「${planGoal}」（${planId}）的${entryDesc}存的直链 node_id="${nodeId}"，` +
        `${reason}。读时按名重解析也救不回来，需要人工看一眼。` +
        `下一步：先经用户确认，再调 updatePlan 重写该条目的 node_id（或清空走读时自动重解析），改后重跑 P1 复检。`,
      evidence: {
        nodeId,
        extra: { planId, planGoal, entry: entryDesc, kind },
      },
      fix: {
        fixability: "C",
        manualGuide:
          `在学习计划「${planGoal}」中找到${entryDesc}（存量直链 ${nodeId}）：` +
          `先在知识地图按名搜索到正确节点，经用户确认后调 updatePlan 重写该条目的 node_id` +
          `（拿不准就清空，读时按名自动重解析）；改后重跑 P1，应为 0 失效引用。`,
        recheck: { probe: P1_PROBE_ID, expect: "该计划引用全部有效（无悬空/无页直链）" },
      },
    });
  };

  for (const plan of plans) {
    const check = (entryDesc: string, nodeId: string | undefined): void => {
      // 空着是合法状态（宁缺毋滥），不报
      if (nodeId === undefined) return;
      if (!snapshot.ids.has(nodeId)) {
        push("dangling", plan.id, plan.goal, entryDesc, nodeId);
      } else if (!isPlanLinkOpenable(snapshot, nodeId)) {
        push("unopenable", plan.id, plan.goal, entryDesc, nodeId);
      }
    };
    for (const c of plan.concepts) {
      check(`概念「${c.concept}」`, c.node_id);
      for (const t of c.tasks) check(`概念「${c.concept}」的任务（${t.target_concept}）`, t.node_id);
    }
    for (const pre of plan.prerequisites) check(`前置「${pre.concept}」`, pre.node_id);
    for (const app of plan.applications) check(`应用「${app.title}」`, app.node_id);
    for (const ext of plan.extensions) check(`向外连接「${ext.title}」`, ext.node_id);
  }
  return findings;
}

export const P1_PROBE: SelfcheckProbe = {
  id: P1_PROBE_ID,
  category: "计划",
  level: "warn",
  title: "学习计划引用失效",
  readOnly: true,
  run: runP1Probe,
};

export function registerP1Probe(): void {
  registerProbe(P1_PROBE);
}
