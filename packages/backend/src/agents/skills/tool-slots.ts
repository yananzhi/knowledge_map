/**
 * tool-slots.ts — Skill 工具槽位装配表（M11-D1：Skill 声明的 `toolGroups` 在此解析成工具）。
 *
 * 一行 = 一个引擎绑定。新增引擎只在此加 1 行 + 在需要它的 `definition.ts` 声明槽位名；
 * 主循环（`agent-flow.ts`）与工具工厂（`tools/index.ts`）都不需要改。
 *
 * 与 M9 `assembly-table.ts` 的分工：
 *  · 本文件 = "某个槽位名对应哪个工厂"（能力绑定，按引擎维度）；
 *  · `assembly-table.ts` = "某个 Skill 用哪些槽位 + 装配点/协议/写白名单"（Skill 维度）。
 * `assembly-table` 的表项 loader 由此处派生 ⇒ 加 Skill 只写 definition + 表项。
 */
import { makeLearningTools } from "../tools/learning-tools.js";
import { makeBridgeTools } from "../tools/bridge-tools.js";
import { makeBatchJobTools } from "../orchestrator/batch-job-tools.js";
import { makeSkillAuthoringTools } from "../tools/skill-authoring-tools.js";
import { makeHtmlChainTools } from "../tools/html-tools.js";
import { makeQuizTools } from "../tools/quiz-tools.js";
import { makeContentSearchTools } from "../tools/search-tools.js";
import { makePhysicsOrderTools } from "./physics-station/order-tool.js";
import type { AgentToolDef } from "../tools/types.js";
import type { SkillToolFactory, SkillToolLoadCtx, SkillToolSlot } from "./types.js";

/**
 * 槽位 → 工厂 绑定（唯一收口）。
 * 槽位名即 `SkillDefinition.toolGroups` 里写的字符串；新增引擎在此加一行。
 */
export const SKILL_TOOL_SLOTS: Readonly<Record<string, SkillToolFactory>> = {
  "physics-order": (ctx: SkillToolLoadCtx) => makePhysicsOrderTools(ctx.toolCtx),
  /** learning 引擎 8 件（decompose/probe/assess/create/update/advance/get/list）。 */
  "learning": (ctx: SkillToolLoadCtx) => makeLearningTools(ctx.toolCtx),
  /** bridge 引擎 3 件（freeze/list_decisions/confirm）。 */
  "bridge": (ctx: SkillToolLoadCtx) => makeBridgeTools(ctx.toolCtx),
  /** batch 后台任务句柄 4 件（start/query/cancel/list）。 */
  "batch-job": (ctx: SkillToolLoadCtx) => {
    if (!ctx.batchJobDeps) {
      throw new Error('skill tool slot: 槽位 "batch-job" 需要 batchJobDeps（接线缺失，拒绝静默少载工具）');
    }
    return makeBatchJobTools(ctx.batchJobDeps);
  },
  /** 用户 Skill 创建/修改 3 件（list_skills / read_user_skill / save_user_skill）。 */
  "skill-authoring": (ctx: SkillToolLoadCtx) => makeSkillAuthoringTools(ctx.toolCtx),
  /**
   * M13：html 链 5 件（search_html / read_html_range / edit_html / explore_html / review_page（P2 审核位替换））。
   * `get_node` **不在此槽位**——它留 BASE 常驻（见 `tools/html-tools.ts` 的 `makeCoreHtmlTools`）。
   * `reviewAnimationMode === "off"` 的P2 开关新语义：三档全注册，门禁在工具 description 里（老 D-M13-4 删门已随之下线）。
   */
  "html-authoring": (ctx: SkillToolLoadCtx) => makeHtmlChainTools(ctx.toolCtx),
  /**
   * B3：quiz 2 件（evaluate_quiz_answers / extract_quiz_questions 整组搬）。
   * 判分引擎（quiz-evaluate/extract/wrongbook）随工具走——execute 闭包内调用，
   * 本文件不直接依赖引擎模块。
   */
  "quiz": (ctx: SkillToolLoadCtx) => makeQuizTools(ctx.toolCtx),
  /**
   * 跨节点正文检索 1 件（search_content）。首批挂 recap（总结回顾需按内容定位页面）；
   * mode 固定 all、Top 8 固定（召回实验结论，不暴露旋钮）。
   */
  "content-search": (ctx: SkillToolLoadCtx) => makeContentSearchTools(ctx.toolCtx),
};

/** 已知槽位名清单（错误文案与诊断用；顺序即声明顺序）。 */
export function knownToolSlots(): readonly string[] {
  return Object.keys(SKILL_TOOL_SLOTS);
}

/**
 * 按声明序装配槽位；未知槽位**大声拒绝**（禁止静默少载工具）。
 * 零工具情形：`groups` 缺席或为空 ⇒ 返回 `{}`（`Object.assign` 无操作）。
 */
export function loadSkillToolGroups(
  groups: readonly SkillToolSlot[] | undefined,
  ctx: SkillToolLoadCtx,
): Record<string, AgentToolDef> {
  const out: Record<string, AgentToolDef> = {};
  for (const slot of groups ?? []) {
    const factory = SKILL_TOOL_SLOTS[slot];
    if (!factory) {
      throw new Error(
        `skill tool slot: 未知槽位 "${slot}"（装配表无绑定，拒绝静默少载工具；` +
          `已知槽位：${knownToolSlots().join("、")}）`,
      );
    }
    Object.assign(out, factory(ctx));
  }
  return out;
}
