/**
 * generic-spec.ts — Skill 驱动的通用子 Agent（P2）。
 *
 * 与 review/explore/page-gen 四个硬编码 spec 的区别：本 spec 的行为全由
 * `inputs.constraints` 参数化，不内置任何任务知识：
 * - skill：必填，系统 Skill 名（当前仅 "review-v2"；未知 fail-loud）。
 * - tools：allowlist 子集，缺席 = 全量 [search_bounded, read_bounded,
 *   read_visual_report, edit_html]。
 * - maxSteps：缺席 = 6。
 * - focus/trigger：自由串，原样进 user prompt（review-v2 读 focus）。
 *
 * runtime 握手：{ htmlPath, nodeDir, reviewState }（review 兼容形）。
 * - tool/orchestrator 正常路径由调用方填 runtime（可直接复用 review 的解析结果）。
 * - 缺席时 buildTools 从 inputs.nodeId + inputs.filename 同步自举（filename 必填，
 *   与 review-spec 同约束——buildTools 是同步的，做不了异步发现）。
 * - dispatch_child 路径走 buildRuntime（异步，支持 filename 缺席时的
 *   findPrimaryHtmlFile 发现 + 存在性校验，失败直接退回不建必死节点）。
 *
 * 首个用户：review-v2 审核（review_page 工具 + orchestrator review 派发）。
 * 长程 page-gen/animation-gen 迁过来只是换 Skill + allowlist 的事（二期）。
 */

import path from "node:path";
import fse from "fs-extra";
import { registerSubAgent } from "./registry.js";
import type { SubAgentSpec, SubAgentRunInput, SubAgentRunResult } from "./types.js";
import { usageToMetrics } from "./runner.js";
import { GENERIC_TOOL_NAMES, getGenericSkill, listGenericSkills, validateGenericTools, type GenericToolName } from "./generic-skills.js";
import { buildBoundedHtmlTools, createReadBudget } from "./bounded-html-tools.js";
import { buildEditHtmlTool } from "./edit-html-tool.js";
import { SubAgentHtmlObservation } from "./html-observation.js";
import { readHtmlBodyFromDisk } from "../html-io.js";
import { readVisualReviewReport } from "../visual-review/pipeline/store.js";
import { findPrimaryHtmlFile } from "../../services/map-service.js";

// ---------------------------------------------------------------------------
// Skill 注册表（系统 Skill 静态单源；用户自定义 Skill 需 registry 透传，二期）
// ---------------------------------------------------------------------------

function skillOf(input: { inputs: { constraints?: Readonly<Record<string, unknown>> } }): { name: string; instructions: string } {
  const skill = input.inputs.constraints?.skill;
  if (typeof skill !== "string" || skill.length === 0) {
    throw new Error(
      "generic subagent: inputs.constraints.skill 缺失（当前可用：review-v2）。" +
        "派 generic 子任务必须声明用哪个 Skill。",
    );
  }
  const def = getGenericSkill(skill);
  if (!def) {
    throw new Error(
      `generic subagent: unknown skill "${skill}"（available：${listGenericSkills().join(", ")}）。`,
    );
  }
  return { name: skill, instructions: def.instructions };
}

// ---------------------------------------------------------------------------
// 通用基座 prompt（短；任务知识全在 Skill 里）
// ---------------------------------------------------------------------------

const GENERIC_BASE_PROMPT = `你是一个通用子 Agent，一次只做 inputs 里指定的这一件事。
规则：
- 只用给你注册的工具，不编造工具、不读职责外的文件。
- 工具输出可能被截断（预算保护）：读到截断注记就缩小范围重读，不得抱怨。
- 步数有限：最后一步必须停工具、按 Skill 的输出格式写最终报告。
- 报告只写结论与证据（行号/位置），不贴大段代码。

以下是本任务的 Skill（必须逐条遵守）：`;

// ---------------------------------------------------------------------------
// constraints 解析
// ---------------------------------------------------------------------------

const DEFAULT_MAX_STEPS = 6;

function maxStepsOf(input: { inputs: { constraints?: Readonly<Record<string, unknown>> } }): number {
  const v = input.inputs.constraints?.maxSteps;
  if (v === undefined) return DEFAULT_MAX_STEPS;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1) {
    throw new Error(`generic subagent: constraints.maxSteps 非法（${JSON.stringify(v)}），须为 ≥1 整数。`);
  }
  return v;
}

function toolsOf(input: { inputs: { constraints?: Readonly<Record<string, unknown>> } }): readonly GenericToolName[] {
  const v = input.inputs.constraints?.tools;
  if (v === undefined) return GENERIC_TOOL_NAMES;
  const error = validateGenericTools(v);
  if (error) throw new Error(error);
  return v as GenericToolName[];
}

// ---------------------------------------------------------------------------
// runtime 解析（review 兼容形）
// ---------------------------------------------------------------------------

interface GenericRuntime {
  htmlPath: string;
  nodeDir: string;
  reviewState: { editsApplied: number };
}

interface RuntimeInput {
  runtime?: Readonly<Record<string, unknown>>;
  inputs: { nodeId?: string; filename?: string };
  ctx: { userId: string; dataDir: string; nodeId?: string };
}

/**
 * 同步自举（buildTools/resultParser 用）：只拼路径，不碰磁盘。
 * filename 必填——buildTools 是同步的，做不了 findPrimaryHtmlFile 发现。
 */
function resolveGenericRuntimeSync(input: RuntimeInput): GenericRuntime {
  const rt = input.runtime as Partial<GenericRuntime> | undefined;
  if (rt?.htmlPath && rt.nodeDir && rt.reviewState) return rt as GenericRuntime;
  const nodeId = input.inputs.nodeId ?? "";
  const filename = input.inputs.filename ?? "";
  if (!nodeId || !filename) {
    throw new Error(
      "generic subagent: runtime 缺失且无法自举（需 inputs.nodeId + inputs.filename）。" +
        "派 review-v2 子任务时必须给出要审查哪个节点的哪个 HTML 文件。",
    );
  }
  const nodeDir = path.join(input.ctx.dataDir, input.ctx.userId, "nodes", nodeId);
  const resolved: GenericRuntime = {
    htmlPath: path.join(nodeDir, filename),
    nodeDir,
    reviewState: { editsApplied: 0 },
  };
  input.runtime = resolved as unknown as Readonly<Record<string, unknown>>;
  return resolved;
}

// ---------------------------------------------------------------------------
// Spec
// ---------------------------------------------------------------------------

export const genericSpec: SubAgentSpec = {
  type: "generic",
  readOnly: false,
  allowNesting: false,
  // callType 缺席 → runner 按 type 映射 SUBAGENT_GENERIC（已预留）。
  // toolNameForTiming 缺席 → "subagent_generic"（父工具名已在 timeline segment 上）。

  maxSteps: (input) => maxStepsOf(input),

  buildSystemPrompt: (input) => {
    const { instructions } = skillOf(input);
    return `${GENERIC_BASE_PROMPT}\n${instructions}`;
  },

  buildUserPrompt: (input) => {
    const nodeId = input.inputs.nodeId ?? "";
    const filename = input.inputs.filename ?? "";
    const constraints = input.inputs.constraints ?? {};
    const focus = typeof constraints.focus === "string" ? constraints.focus : "all";
    const maxSteps = maxStepsOf(input);
    const criteria = input.acceptanceCriteria && input.acceptanceCriteria.length > 0
      ? `\n验收标准：\n${input.acceptanceCriteria.map((c) => `- ${c}`).join("\n")}`
      : "";
    return `任务：${input.description}

目标节点：${nodeId}
HTML 文件：${filename}
focus：${focus}（最多${maxSteps}步）${criteria}

请按 Skill 执行并输出最终报告。`;
  },

  buildTools: (input) => {
    const rt = resolveGenericRuntimeSync(input);
    const allowed = toolsOf(input);
    const userId = input.ctx.userId;
    const dataDir = input.ctx.dataDir;
    const nodeId = input.inputs.nodeId ?? input.ctx.nodeId ?? "";
    const htmlFile = input.inputs.filename ?? path.basename(rt.htmlPath);
    const htmlObs = new SubAgentHtmlObservation();

    const tools: Record<string, ReturnType<typeof buildEditHtmlTool>> = {};
    if (allowed.includes("search_bounded") || allowed.includes("read_bounded") || allowed.includes("read_visual_report")) {
      const bounded = buildBoundedHtmlTools({
        getBodyContent: async () => readHtmlBodyFromDisk(rt.htmlPath),
        // runner 每 run 只调一次 buildTools ⇒ 此容器即全轮预算。
        readBudget: createReadBudget(),
        getVisualReport: () => readVisualReviewReport(dataDir, userId, nodeId),
        onRead: () => htmlObs.recordFile(userId, nodeId, rt.htmlPath),
      });
      for (const name of ["search_bounded", "read_bounded", "read_visual_report"] as const) {
        if (allowed.includes(name)) tools[name] = bounded[name] as never;
      }
    }
    if (allowed.includes("edit_html")) {
      tools.edit_html = buildEditHtmlTool({
        htmlPath: rt.htmlPath,
        nodeDir: rt.nodeDir,
        nodeId,
        htmlFile,
        userId,
        dataDir,
        onEditApplied: () => { rt.reviewState.editsApplied++; },
        observation: htmlObs,
        observationNodeId: nodeId,
      }) as never;
    }
    return tools as never;
  },

  resultParser: ({ text, usage, input, stepCount, durationMs }): SubAgentRunResult => {
    const rt = resolveGenericRuntimeSync(input);
    const nodeId = input.inputs.nodeId ?? "";
    const htmlFile = input.inputs.filename ?? "";
    const edited = rt.reviewState.editsApplied > 0;
    return {
      status: "completed",
      report: text,
      artifacts: {
        updatedNodeIds: edited ? [nodeId] : [],
        files: edited ? [htmlFile] : [],
      },
      metrics: { steps: stepCount, durationMs, tokens: usageToMetrics(usage) },
    };
  },

  buildRuntime: async ({ inputs, ctx }) => {
    const nodeId = inputs.nodeId ?? "";
    if (!nodeId) {
      throw new Error("generic subagent: 缺 inputs.nodeId（要审查的页面节点 ID），派了必失败。");
    }
    let filename = inputs.filename ?? "";
    if (!filename) {
      const nodeDir = path.join(ctx.dataDir, ctx.userId, "nodes", nodeId);
      const found = await findPrimaryHtmlFile(nodeDir, nodeId);
      if (!found) {
        throw new Error(`generic subagent: 节点「${nodeId}」没有 HTML 文件，派了必失败。`);
      }
      filename = found;
    }
    const nodeDir = path.join(ctx.dataDir, ctx.userId, "nodes", nodeId);
    const htmlPath = path.join(nodeDir, filename);
    if (!(await fse.pathExists(htmlPath))) {
      throw new Error(`generic subagent: HTML 文件「${filename}」不存在，派了必失败。`);
    }
    return { htmlPath, nodeDir, reviewState: { editsApplied: 0 } };
  },
};

registerSubAgent(genericSpec);
