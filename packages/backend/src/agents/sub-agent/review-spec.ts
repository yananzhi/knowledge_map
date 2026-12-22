/**
 * review-spec.ts — 读写 HTML 审核子 agent 的 SubAgentSpec 定义 + 注册（S4）。
 *
 * 把原 review-animation-agent.ts 的 system prompt / maxSteps 映射 / 工具集构造 / resultParser
 * 抽成 spec，注册进通用 SubAgentRunner。review-animation-agent.ts 改薄壳调 runSubAgent。
 *
 * 设计要点：
 * - reviewType（animation/quiz/full-page）经 inputs.constraints.reviewType 传，
 *   buildSystemPrompt/buildUserPrompt/maxSteps 据此参数化
 * - edit_html 工具含闭包状态（editsApplied 计数），通过 SubAgentRunInput.runtime.reviewState
 *   可变容器共享给 resultParser 和薄壳（runtime 是 Readonly 外层，内部对象可变）
 * - 方案C守卫（quiz-guard.ts）在 edit_html execute 内调用，quiz/exercise 节点拒绝覆盖核心函数
 * - thinkingMode=undefined（review 是审核任务需思考，不禁用 thinking，与现状一致）
 * - onTiming/rawLog 由 runner 统一处理（review 不再自己写循环计时）
 * - 顶层 registerSubAgent 副作用：被 review-animation-agent.ts import 触发
 */

import { registerSubAgent } from "./registry.js";
import type { SubAgentSpec, SubAgentRunResult } from "./types.js";
import {
  buildReviewSystemPrompt,
  REVIEW_TYPE_MAX_STEPS,
  type ReviewType,
} from "../skills/review/methodology.js";
import { buildSubAgentHtmlTools } from "./shared-html-tools.js";
import { buildEditHtmlTool } from "./edit-html-tool.js";
import { SubAgentHtmlObservation } from "./html-observation.js";
import path from "node:path";
import { readHtmlBodyFromDisk } from "../html-io.js";

// ---------------------------------------------------------------------------
// Types & re-exports（B2 单源：文本与步数表住在 skills/review/methodology.ts，
// 此处只做类型/值再导出，保持既有 import 路径可用）
// ---------------------------------------------------------------------------

export type { ReviewType } from "../skills/review/methodology.js";
export { REVIEW_TYPE_MAX_STEPS } from "../skills/review/methodology.js";
export { buildReviewSystemPrompt } from "../skills/review/methodology.js";

// ---------------------------------------------------------------------------
// Spec
// ---------------------------------------------------------------------------

/** review spec 的 runtime 私有握手字段（薄壳填充，spec 读取） */
interface ReviewRuntime {
  /** 节点 HTML 文件绝对路径（薄壳预算，edit_html 写盘用） */
  htmlPath: string;
  /** 节点目录（读 node.json 判节点类型用） */
  nodeDir: string;
  /** 可变容器：edit_html execute 递增、resultParser/薄壳读 */
  reviewState: { editsApplied: number };
}

function reviewTypeOf(input: { inputs: { constraints?: Readonly<Record<string, unknown>> } }): ReviewType {
  const t = input.inputs.constraints?.reviewType;
  if (t === "animation" || t === "quiz" || t === "full-page") return t;
  return "full-page";
}

/**
 * 自举所需的输入形状。
 *
 * 刻意用窄结构类型而非 SubAgentRunInput：`runtime` 在 SubAgentRunInput 上是
 * readonly，而自举必须整体写回 `input.runtime`（否则 resultParser 拿不到
 * edit_html 递增的 editsApplied）。窄类型绕开 readonly，cast 因 ReviewRuntime
 * 无索引签名。同 page-gen-spec.ts 的 pageGenRuntimeOf 写法。
 */
interface ReviewRuntimeInput {
  runtime?: Readonly<Record<string, unknown>>;
  inputs: { nodeId?: string; filename?: string };
  ctx: { userId: string; dataDir: string; nodeId?: string };
}

/**
 * 解析 review 的 runtime（缺失时从 inputs + ctx 自举）。
 *
 * 为什么要自举：`dispatch_child` 直调 runSubAgent，**跳过薄壳**
 * （`review-animation-agent.ts` 才是填 runtime 的地方），于是嵌套 review
 * 拿不到 htmlPath/nodeDir/reviewState。DEV 事故（batch-16580_8wi457）里
 * 两个 review 孙任务因此 3ms/5ms 秒挂：
 * `review spec: htmlPath/nodeDir/reviewState missing in runtime`。
 *
 * 自举所需信息父任务本来就有：`inputs.nodeId` + `inputs.filename`（父派子时透传的
 * htmlFilename），加上 ctx 的 dataDir/userId 即可推出节点目录与 HTML 路径。
 * 与 animation-gen-spec 的 `animationGenRuntimeOf` 同款设计（spec 的契约义务，
 * 不要求 dispatch_child 替各 spec 算 runtime）。
 *
 * reviewState 是可变容器，自举时新建；薄壳路径照旧由薄壳注入（两边互不影响）。
 */
function bootstrapReviewRuntime(input: ReviewRuntimeInput): ReviewRuntime {
  const rt = input.runtime as Partial<ReviewRuntime> | undefined;
  if (rt?.htmlPath && rt.nodeDir && rt.reviewState) return rt as ReviewRuntime;

  // 只认 inputs，**不回落 ctx.nodeId**：嵌套路径下 ctx.nodeId 可能是父任务的节点，
  // 拿它去审查会去读父的 HTML —— 静默审错对象比直接失败更坏。
  const nodeId = input.inputs.nodeId ?? "";
  const filename = input.inputs.filename ?? "";
  if (!nodeId || !filename) {
    throw new Error(
      "review spec: runtime 缺失且无法自举（需 inputs.nodeId + inputs.htmlFilename）。" +
        "派 review 子任务时必须给出要审查哪个节点的哪个 HTML 文件。",
    );
  }
  const nodeDir = path.join(input.ctx.dataDir, input.ctx.userId, "nodes", nodeId);
  const resolved: ReviewRuntime = {
    htmlPath: rt?.htmlPath ?? path.join(nodeDir, filename),
    nodeDir: rt?.nodeDir ?? nodeDir,
    reviewState: rt?.reviewState ?? { editsApplied: 0 },
  };
  // 写回 input.runtime：resultParser 也只从 input.runtime 取字段，不写回则
  // edit_html 递增的 editsApplied 进死胡同（artifacts 照空、passed 误判）。
  // input.runtime 可整体替换（只读约束在 SubAgentRunInput 上，此处用窄类型），
  // 同 page-gen-spec.ts 的 fallback 写回。
  input.runtime = resolved as unknown as Readonly<Record<string, unknown>>;
  return resolved;
}

/** 预检：该 input 能否解析出 review runtime（不抛错版本）。
 *  dispatch_child 用同款判定做前置校验，避免建出必死的 review 子任务节点。 */
export function canResolveReviewRuntime(input: {
  runtime?: Readonly<Record<string, unknown>>;
  inputs: { nodeId?: string; filename?: string };
  ctx: { nodeId?: string };
}): boolean {
  const rt = input.runtime as Partial<ReviewRuntime> | undefined;
  if (rt?.htmlPath && rt.nodeDir && rt.reviewState) return true;
  return Boolean(input.inputs.nodeId && input.inputs.filename);
}

export const reviewSpec: SubAgentSpec = {
  type: "review",
  readOnly: false,
  allowNesting: false,
  // thinkingMode=undefined → runner 不设 thinking 选项，用模型默认（review 需思考）
  callType: "SUBAGENT_REVIEW",
  toolNameForTiming: "review_animation",

  maxSteps: (input) => REVIEW_TYPE_MAX_STEPS[reviewTypeOf(input)],

  buildSystemPrompt: (input) => buildReviewSystemPrompt(reviewTypeOf(input)),

  /** 逐字复制现状 review-animation-agent.ts:416-421 prompt 文本（raw-log.messages 等价） */
  buildUserPrompt: (input) => {
    const reviewType = reviewTypeOf(input);
    const maxSteps = REVIEW_TYPE_MAX_STEPS[reviewType];
    return `问题描述：${input.description}

节点ID：${input.inputs.nodeId ?? ""}
HTML文件：${input.inputs.filename ?? ""}
审查类型：${reviewType}（最多${maxSteps}步）

请审核代码是否有问题。如有问题则用 edit_html 修复，无问题则报告"审核通过"。`;
  },

  buildTools: (input) => {
    const rt = bootstrapReviewRuntime(input);
    const nodeId = input.ctx.nodeId ?? "";
    const htmlFile = input.inputs.filename ?? path.basename(rt.htmlPath);

    // search_html / read_html_range：每次从盘读最新（edit_html 会改文件）
    const htmlObs = new SubAgentHtmlObservation();
    const htmlTools = buildSubAgentHtmlTools(async () => readHtmlBodyFromDisk(rt.htmlPath), {
      onRead: () => htmlObs.recordFile(input.ctx.userId, nodeId, rt.htmlPath),
    });

    return {
      ...htmlTools,

      // P2: 与 generic-spec 共用 edit_html 工厂（原内联实现逐字搬入 edit-html-tool.ts）。
      edit_html: buildEditHtmlTool({
        htmlPath: rt.htmlPath,
        nodeDir: rt.nodeDir,
        nodeId,
        htmlFile,
        userId: input.ctx.userId,
        dataDir: input.ctx.dataDir,
        onEditApplied: () => { rt.reviewState.editsApplied++; },
        observation: htmlObs,
        observationNodeId: nodeId,
      }),
    };
  },

  /** resultParser 读 runtime.reviewState.editsApplied 产通用 SubAgentRunResult。
   *  passed/editsApplied 的 review 专属值由薄壳自己从 report 文本/runtime 读，
   *  不污染通用 SubAgentRunResult 类型。 */
  resultParser: ({ text, input, stepCount, durationMs }): SubAgentRunResult => {
    const rt = bootstrapReviewRuntime(input);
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
      metrics: { steps: stepCount, durationMs },
    };
  },
};

// 注册副作用：被 review-animation-agent.ts import 触发（幂等，Map.set 后注册者覆盖）
registerSubAgent(reviewSpec);
