/**
 * build-hook.ts — 组装"节点级视觉审核钩子"的**唯一**实现（S5/D1）。
 *
 * 为什么必须抽出来：主 Agent 路径（`chat-send-routes.ts`）与批量路径
 * （`background-batch.ts` / `unified-batch.ts`）都要这个钩子。
 * 若各写一份，门禁逻辑会**漂移**——两边对"什么时候该跳过"的判断一旦不一致，
 * 就会出现"主 Agent 不跑但批量跑"这类只在某条路径上复现的问题。
 *
 * 本模块只做**组装**；门禁判定在 `hook.ts` 的 `decideHook`（纯函数，已单测覆盖 9 种形态）。
 */

import path from "node:path";
import fse from "fs-extra";
import type { ConfigService } from "../../../services/config-service.js";
import { logWarn } from "../../../services/logger.js";
import type { LLMConfig } from "../../../services/llm/llm.js";
import { connectionModel } from "@knowledge-world/shared";
import { findHtmlFiles, pickBoundOrDerivedPrimary } from "../../../services/map/html-files.js";

/** 钩子签名（agent-flow 与 orchestrator 共用）。 */
export type VisualReviewHook = (opts: {
  readonly nodeId: string;
  readonly htmlPath?: string;
  readonly taskId?: string;
  readonly nodeType?: string;
  readonly generationPath?: "main-agent-simple" | "main-agent-single-file" | "page-gen-subagent";
  readonly signal?: AbortSignal;
}) => Promise<string>;

/**
 * 安全地把钩子挂进 `runOrchestrator` 的入参 —— **永不抛**。
 *
 * 为什么必须有这一层：批量入口的 `runOrchestrator({ ... })` 是**启动批次**的地方，
 * 那里若 `await buildVisualReviewHook(...)` 抛出（例如动态 import 失败），
 * **整批都起不来**。而视觉审核是**附加能力**：它挂了不该让主功能失败。
 *
 * 同时它也让两条批量路径的注入收敛成**一行**——避免两处复制粘贴后各自漂移。
 */
export async function visualReviewField(
  input: BuildHookInput,
): Promise<{ visualReview?: VisualReviewHook }> {
  try {
    const hook = await buildVisualReviewHook(input);
    return hook !== undefined ? { visualReview: hook } : {};
  } catch (err) {
    // 禁止空吞：组装失败必须留痕，但**绝不**影响批次启动
    logWarn("visual-review: 批量启动时组装钩子抛错，本批次跳过视觉审核", {
      userId: input.userId,
      err: err instanceof Error ? err.message : String(err),
    });
    return {};
  }
}

export interface BuildHookInput {
  readonly userId: string;
  /** 共享配置键（V1 = "settings"）；缺省同 userId。 */
  readonly configUserId?: string;
  readonly dataDir: string;
  readonly configService: ConfigService;
  /**
   * **真正的修复实现**（改页面文件的那个）。
   *
   * ⚠️ 必须显式提供才允许自动修复。**缺席即强制 `noAutoFix`**——
   * 曾经这里无条件注入一个 `async () => ({ok:true})` 的桩，于是批量路径
   * （`noAutoFix:false`，注释还写着"允许自动修复"）会**进入修复循环**：
   * 桩瞬间返回成功、一个文件都没改，而 `fixedFindings` 却把问题记成"已修复"，
   * **报告直接说谎**（审查发现的高危项）。
   * 宁可如实说"不自动修"，也不能报一个不存在的修复。
   */
  readonly runFix?: (problem: string, signal?: AbortSignal) => Promise<{ ok: true } | { ok: false; detail: string }>;
  /** 调用方**额外**要求禁止自动修复（主 Agent 路径用；即使给了 runFix 也不修）。 */
  readonly noAutoFix?: boolean;
  /** 缺省用 `logWarn` 兜底。 */
  readonly warn?: (obj: Record<string, unknown>, msg: string) => void;
}

/**
 * 纯函数：是否必须**禁止自动修复**。
 *
 * ## 这条规则是 S5 审查抓到的**高危 bug** 的修复本体
 * 早先这里无条件注入 `runFix: async () => ({ok:true})` 的桩，于是批量路径
 * （`noAutoFix:false`，注释还写着"允许自动修复"）会**进入修复循环**：
 * 桩瞬间返回成功、**一个文件都没改**，而 `fixedFindings` 把问题记成"已修复"
 * —— **报告直接说谎**。
 *
 * 现在的契约：**没有真修复实现就绝不自动修**。宁可如实说"不修"，
 * 也不能报一个不存在的修复。
 *
 * 抽成独立导出函数是为了**能直接单测**：原实现埋在 `buildVisualReviewHook` 体内，
 * 要验证它就得走完"截图 → critic → 修复"全链路（需浏览器 + 视觉模型）。
 */
export function shouldDisableAutoFix(input: Pick<BuildHookInput, "runFix" | "noAutoFix">): boolean {
  if (input.runFix === undefined) return true; // 没实现 ⇒ 绝不假装能修
  return input.noAutoFix === true;
}

/**
 * 解析"用户实际看到的那一页"的绝对路径。
 *
 * ⚠️ **必须用 `pickBoundOrDerivedPrimary`**（V14 的唯一事实来源），
 * **不能**用 `findPrimaryHtmlFile`：后者只按 `{nodeId}.html` > 字母序第一派生，
 * **无视 `node.json` 的 `primary_html_file` 绑定** ⇒ 节点显式绑定到别的页面时
 * 会截到用户根本看不到的那一页（S5 审查发现的**高危项**）。
 *
 * 抽成独立导出函数是为了**能直接单测**：原实现埋在返回的闭包里，
 * 要验证"截的是哪一页"就得配视觉模型 + 启浏览器，成本高到一直没补上回归用例。
 *
 * @returns 绝对路径；找不到任何页面 ⇒ `null`
 */
export async function resolveNodeHtmlPath(
  dataDir: string,
  userId: string,
  nodeId: string,
): Promise<string | null> {
  const nodeDir = path.join(dataDir, userId, "nodes", nodeId);
  const files = await findHtmlFiles(nodeDir);
  // 读不到 node.json 也要能继续（回落派生规则）——它只是"绑定"的来源
  const nodeJson = (await fse.readJson(path.join(nodeDir, "node.json")).catch(() => ({}))) as {
    primary_html_file?: string | null;
  };
  const file = pickBoundOrDerivedPrimary(nodeJson, files, nodeId);
  return file === null ? null : path.join(nodeDir, file);
}

/**
 * 组装钩子。
 *
 * @returns `undefined` = 本用户关掉了功能（或组装失败）⇒ 调用方**零开销**跳过
 */
export async function buildVisualReviewHook(input: BuildHookInput): Promise<VisualReviewHook | undefined> {
  const warn = input.warn ?? ((obj, msg) => logWarn(msg, obj));
  try {
    const userConfig = await input.configService.readConnections(input.configUserId ?? input.userId);
    const contentGen = userConfig.content_gen;
    const visualReviewMode = contentGen?.visual_review_mode ?? "auto";
    const reviewAnimationMode = contentGen?.review_animation_mode ?? "auto";
    // 关了就不组装：连一次动态 import 的代价都省掉
    if (visualReviewMode === "off" || reviewAnimationMode === "off") return undefined;

    const { buildProductionDeps } = await import("./production-deps.js");
    const { renderVisualReviewReport, runVisualReviewForNode } = await import("./hook.js");

    // 配置里的 LLM 条目 `api_key` 可选，运行期 `LLMConfig` 要求必填 → 补空串，
    // 让"没配 key"走能力门的 `missing-api-key`（给出正确修复指引），
    // 而不是抛在类型/运行边界上。空串与缺失都落同一分支，不会掩盖问题。
    const llms: Record<string, LLMConfig> = Object.create(null);
    const selected = contentGen?.visual_review_model;
    let selectedKey = selected ? JSON.stringify([selected.config_id, selected.model]) : undefined;
    for (const [id, connection] of Object.entries(userConfig.llms)) {
      for (const row of connection.models) {
        const model = connectionModel(connection, row.model);
        if (!model) continue;
        const key = `${connection.name} · ${row.model}`;
        llms[key] = { ...model, api_key: model.api_key ?? "" };
        if (selected?.config_id === id && selected.model === row.model) selectedKey = key;
        if (!selected && contentGen?.visual_review_llm === connection.name && row.model === connection.default_model) selectedKey = key;
      }
    }

    const deps = buildProductionDeps({
      llmSource: { llms, visualReviewLlm: selectedKey ?? contentGen?.visual_review_llm },
      // **没有真修复实现时绝不假装能修**（见 `runFix` 字段的注释）
      runFix:
        input.runFix ??
        (async () => ({ ok: false as const, detail: "未提供修复实现" })),
    });
    // 没给修复实现 ⇒ 强制不自动修（否则会进修复循环并谎报"已修复"）
    const noAutoFix = shouldDisableAutoFix(input);

    return async (opts) => {
      // ⚠️ 批量路径的钩子**只有 nodeId**（orchestrator 的调用契约如此），
      // 所以这里必须自己把"用户实际看到的那一页"解析出来——传空串会让截图必然失败。
      // 主 Agent 路径已带 htmlPath，直接用，省一次目录扫描。
      let htmlPath = opts.htmlPath;
      if (htmlPath === undefined || htmlPath.length === 0) {
        // ⚠️ 批量路径的钩子**只有 nodeId**（orchestrator 的调用契约如此），
        // 所以这里必须自己把"用户实际看到的那一页"解析出来——传空串会让截图必然失败。
        const resolved = await resolveNodeHtmlPath(input.dataDir, input.userId, opts.nodeId);
        if (resolved === null) {
          // "还没生成页面" 与 "目录/IO 异常" 在这里会坍缩成同一个结果，
          // 必须留痕，否则批量路径会静默地什么都不做（审查发现的静默 no-op）
          logWarn("visual-review: 找不到该节点的主页面，跳过视觉审核", {
            userId: input.userId,
            nodeId: opts.nodeId,
          });
          return "";
        }
        htmlPath = resolved;
      }

      const out = await runVisualReviewForNode(
        {
          userId: input.userId,
          dataDir: input.dataDir,
          nodeId: opts.nodeId,
          ...(opts.nodeType !== undefined ? { nodeType: opts.nodeType } : {}),
          htmlPath,
          visualReviewMode,
          reviewAnimationMode,
          // 主 Agent 路径**没有** page-gen 那套 self_check ⇒ not-applicable 才放行
          selfCheck: "not-applicable",
          ...(opts.generationPath !== undefined ? { generationPath: opts.generationPath } : {}),
          ...(noAutoFix ? { noAutoFix: true } : {}),
          ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
        },
        deps,
      );
      return out.result !== undefined ? renderVisualReviewReport(out.result) : "";
    };
  } catch (err) {
    // 组装失败绝不能影响主流程（§17.8.7：审核是附加能力，不是关键路径）
    warn({ userId: input.userId, err }, "visual-review: 组装钩子失败，本次跳过");
    return undefined;
  }
}
