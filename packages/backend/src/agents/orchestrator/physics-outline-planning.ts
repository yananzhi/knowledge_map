import path from "node:path";
import { rename } from "node:fs/promises";
import fse from "fs-extra";
import type { LanguageModelV3 } from "@ai-sdk/provider";
import { LearningPlanService } from "../../services/learning-plan-service.js";
import { MapService } from "../../services/map-service.js";
import { topoOrder, type PrebuildSidecar } from "../../services/learning-prebuild-service.js";
import { extractJSONObject } from "../llm-text-utils.js";
import { validatePhysicsOutline, type PhysicsOutline } from "../skills/physics-station/outline.js";
import { runSubAgentLoop } from "../sub-agent/runner.js";
import { physicsOutlineSpec } from "../sub-agent/physics-outline-spec.js";

/** Incrementally freeze each knowledge-point outline before materializing any page tasks. */
export async function preparePhysicsOutlines(args: {
  dataDir: string; userId: string; batchId: string; model: LanguageModelV3;
  sessionId: string; signal?: AbortSignal;
}): Promise<boolean> {
  const sidecarPath = path.join(args.dataDir, args.userId, "tasks", `${args.batchId}.prebuild.json`);
  const sidecar = await fse.readJson(sidecarPath) as PrebuildSidecar;
  if (!sidecar.physics_deep_teaching || sidecar.slots.length > 0) return false;
  const plans = new LearningPlanService(new MapService(args.dataDir));
  const plan = await plans.getPlan(args.userId, sidecar.plan_id);
  if (!plan || plan.prebuild?.batch_id !== args.batchId) throw new Error("精讲计划与批次不匹配，停止生成纲要");
  const ordered = topoOrder(plan.concepts);
  const selected = sidecar.scope === "first" ? ordered.slice(0, 1) : ordered;
  const outlines: Record<string, PhysicsOutline> = { ...sidecar.physics_outlines };
  const map = await new MapService(args.dataDir).readFullMap(args.userId);
  const used = new Set([
    ...Object.keys(map.nodes),
    ...Object.values(sidecar.physics_groups ?? {}).map((group) => group.id),
    ...Object.values(outlines).flatMap((outline) => outline.children.map((child) => child.id)),
  ]);
  for (const concept of selected) {
    if (outlines[concept.id]) continue;
    if (args.signal?.aborted) throw new Error("精讲纲要生成已取消");
    let error = "";
    let result: PhysicsOutline | undefined;
    for (let attempt = 0; attempt < 2 && !result; attempt++) {
      const response = await runSubAgentLoop({
        type: "generic", taskId: `outline-${concept.id}`, batchId: args.batchId,
        ctx: { userId: args.userId, dataDir: args.dataDir, sessionId: args.sessionId },
        model: args.model, maxOutputTokens: 8192,
        ...(args.signal ? { abortSignal: args.signal } : {}), inputs: {},
        description: `仅为知识点「${concept.concept}」规划有序精讲子节点，所属学习目标是「${plan.goal_concept}」。相邻知识点：${ordered.filter((entry) => entry.id !== concept.id).map((entry) => entry.concept).join("、") || "无"}。不要把其他知识点当成子节点。已使用的节点 ID：${[...used].join("、") || "无"}。${error ? `上次结果无效：${error}。请修正。` : ""}`,
      }, physicsOutlineSpec);
      const checked = validatePhysicsOutline(extractJSONObject<unknown>(response.report));
      if (!checked.success) { error = checked.errors.join("；"); continue; }
      if (checked.outline.concept !== concept.concept) { error = "concept 与指定知识点不一致"; continue; }
      if (checked.outline.children.some((child) => used.has(child.id))) { error = "节点 ID 与其他知识点重复"; continue; }
      result = checked.outline;
    }
    if (!result) throw new Error(`知识点「${concept.concept}」的精讲纲要生成失败：${error}`);
    outlines[concept.id] = result;
    for (const child of result.children) used.add(child.id);
    const tempPath = `${sidecarPath}.${process.pid}.tmp`;
    await fse.writeJson(tempPath, { ...sidecar, physics_outlines: outlines }, { spaces: 2 });
    await rename(tempPath, sidecarPath);
  }
  return true;
}
