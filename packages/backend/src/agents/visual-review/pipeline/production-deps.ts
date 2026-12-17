/**
 * production-deps.ts — 组装**生产版**依赖（S4）。
 *
 * 为什么单独一层：`agent-flow.ts` / `orchestrator.ts` 只需知道"怎么调一个节点级审核"，
 * 不该知道截图要开浏览器、critic 要选哪个模型。把组装放在这里，
 * 接线点就只 import `runVisualReviewForNode` + `buildProductionDeps`，
 * 也让单元测试能整块替换成假依赖（零浏览器）。
 */

import { createModel, type LLMConfig } from "../../../services/llm/llm.js";
import { logWarn } from "../../../services/logger.js";
import { capturePage } from "../capture/capture-page.js";
import { resolveCriticLlm, type CriticLlmSource } from "../critic/critic-llm.js";
import { runCritic } from "../critic/run-critic.js";
import { prepareImages } from "./prepare-images.js";
import type { VisualReviewDeps } from "./run-visual-review.js";

/** 修复动作：由调用方注入（主 Agent 与批量各有各的修复入口）。 */
export type FixRunner = (problem: string, signal?: AbortSignal) => Promise<{ ok: true } | { ok: false; detail: string }>;

export interface ProductionDepsInput {
  /** 用户配置里的 LLM 表 + `content_gen.visual_review_llm`。 */
  readonly llmSource: CriticLlmSource;
  /** 修复入口（由接线点提供）。 */
  readonly runFix: FixRunner;
}

/**
 * 组装生产依赖。
 *
 * `resolveCritic` / `resolveModel` 都包了 try/catch：配置读不出来时**返回不可用**
 * 而不是抛——门禁层会把"不可用"变成 `skipped`，而不是让整轮页面生成失败。
 */
export function buildProductionDeps(input: ProductionDepsInput): VisualReviewDeps {
  return {
    capturePage,
    prepareImages,
    resolveCritic: () => resolveCriticLlm(input.llmSource),
    resolveModel: (config: LLMConfig) => createModel(config),
    runCritic,
    runFix: async (problem, signal) => {
      try {
        return await input.runFix(problem, signal);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        logWarn("visual-review: 修复入口抛错", { err: detail });
        return { ok: false, detail };
      }
    },
  };
}
