/**
 * skill-snapshot.ts — B1 Skill 快照构建（重构 S9，纯函数 + node:crypto，无 LLM）。
 *
 * 设计：docs/全面skill化/7. Skill系统重构/2-系统设计.md §4.1。
 * 调用点在 start_batch / confirm_plan_build / advance(prebuild) 的 execute 里，
 * 读调用时刻的 live 状态（registry + activations + turn 常驻块）冻结。
 * 叶子模块：只依赖 node:crypto 与类型，不反向依赖 agent-flow/tools/orchestrator。
 */
import { createHash } from "node:crypto";
import type { SkillSnapshot } from "@knowledge-world/shared";
import type { SkillRegistry } from "./loader.js";
import type { SkillActivation } from "./types.js";

export interface SkillSnapshotInput {
  /** turn registry（S4 分区后：仅含启用的按需；注册序 = 内置在前、文件在后）。 */
  readonly registry: SkillRegistry;
  /** 本 turn 到调用时刻的激活记录（读 live 数组；重复激活去重保首序）。 */
  readonly activations: ReadonlyArray<SkillActivation>;
  /** turn 常驻块全文（S5 冻结；无系统 Skill 时为空串）。 */
  readonly alwaysSection: string;
}

/**
 * 清单版本：manifest 按 name 排序后 JSON 序列化（无空格 UTF-8）的 sha256 前 12 位。
 * 只写 trace 供人核对，不做任何门控、不参与回放判定（GATE-1 定案 b，代码注释即契约）。
 */
export function manifestVersionOf(
  manifest: ReadonlyArray<{ readonly name: string; readonly description: string }>,
): string {
  const canonical = JSON.stringify(
    [...manifest].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
  );
  return createHash("sha256").update(canonical, "utf8").digest("hex").slice(0, 12);
}

/** B2 补激活项（S12 分类器产出；S10 只拼 A+B1，本字段预留）。 */
export interface DownstreamSkillExtra {
  readonly name: string;
  readonly instructions: string;
}

/**
 * 下游拼块（S10：planner 与 page-gen 共用；拼在下游 base 尾部）。
 * 形状 = 常驻块 + 继承块（B1）+ 补激活块（B2，S12 才有）。
 * 快照缺席、或常驻/继承/补激活三空 ⇒ 返回 ""（老批次/无 Skill 批次字节零漂移）。
 */
export function buildDownstreamSkillSection(
  snapshot: SkillSnapshot | undefined,
  extra?: ReadonlyArray<DownstreamSkillExtra>,
): string {
  if (!snapshot) return "";
  const parts: string[] = [];
  if (snapshot.always.length > 0) {
    parts.push(`## 常驻要求（本批次冻结）\n${snapshot.always}`);
  }
  if (snapshot.inherited.length > 0) {
    const blocks = snapshot.inherited.map((i) => `### ${i.name}\n${i.instructions}`);
    parts.push(`## 本批次继承的 Skill（创建时刻冻结）\n${blocks.join("\n\n")}`);
  }
  const extras = (extra ?? []).filter((e) => e.instructions.length > 0);
  if (extras.length > 0) {
    const blocks = extras.map((e) => `### ${e.name}\n${e.instructions}`);
    parts.push(`## 本任务补激活的 Skill（分类器追补）\n${blocks.join("\n\n")}`);
  }
  if (parts.length === 0) return "";
  return `\n\n${parts.join("\n\n")}`;
}

/**
 * 冻结一份快照。fail-open：激活名在 registry 里查不到（年久记录/未知名）就跳过，
 * 绝不编造 instructions；registry 为空则 manifest/inherited 为空（仍是一份合法快照）。
 */
export function buildSkillSnapshot(input: SkillSnapshotInput): SkillSnapshot {
  const manifest = input.registry.list().map((d) => ({
    name: d.manifest.name,
    description: d.manifest.description,
  }));
  const seen = new Set<string>();
  const inherited: Array<{ name: string; instructions: string }> = [];
  for (const activation of input.activations) {
    const name = activation?.skill;
    if (typeof name !== "string" || name.length === 0 || seen.has(name)) continue;
    seen.add(name);
    const def = input.registry.get(name);
    if (!def) continue;
    inherited.push({ name: def.manifest.name, instructions: def.instructions });
  }
  return {
    version: 1,
    always: input.alwaysSection,
    inherited,
    manifest,
    manifestVersion: manifestVersionOf(manifest),
  };
}
