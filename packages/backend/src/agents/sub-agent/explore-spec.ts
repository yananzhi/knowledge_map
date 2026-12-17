/**
 * explore-spec.ts — 只读 HTML 探索子 agent 的 SubAgentSpec 定义 + 注册（S3）。
 *
 * 把原 explore-html-agent.ts 的 system prompt / maxSteps 映射 / 工具集构造抽成
 * spec，注册进通用 SubAgentRunner。explore-html-agent.ts 改薄壳调 runSubAgent。
 *
 * 设计要点：
 * - bodyContent 通过 SubAgentRunInput.runtime 注入（runner 不消费/不进 prompt），
 *   不能走 inputs.constraints（会被 buildUserPrompt 序列化进 prompt 污染）
 * - buildUserPrompt 保留原 explore 手拼 prompt（含 HTML总行数/探索深度/maxSteps）
 * - thoroughness 经 inputs.constraints.thoroughness 传，spec.maxSteps 据此动态算
 * - buildRuntime（方向 A）：dispatch_child 跳过薄壳时，由本 spec 自己去读盘装配
 *   bodyContent（预读正文推不出来，必须真读）
 * - 顶层 registerSubAgent 副作用：被 explore-html-agent.ts import 触发，保证调用前已注册
 */

import fse from "fs-extra";
import path from "node:path";
import { registerSubAgent } from "./registry.js";
import type { SubAgentSpec } from "./types.js";
import { buildSubAgentHtmlTools } from "./shared-html-tools.js";
import { readHtmlBodyFromDisk } from "../html-io.js";

// ---------------------------------------------------------------------------
// Types & Constants
// ---------------------------------------------------------------------------

export type ThoroughnessLevel = "quick" | "medium" | "very thorough";

const THOROUGHNESS_MAX_STEPS: Record<ThoroughnessLevel, number> = {
  quick: 3,
  medium: 6,
  "very thorough": 10,
};

const EXPLORE_HTML_SYSTEM_PROMPT = `你是一个 HTML 页面探索专家。你的任务是：在节点的 HTML 文件中定位用户描述的代码位置。

=== 只读模式 ===
你只能搜索和读取 HTML 内容，不能修改。

你的工具：
- search_html: 搜索 HTML 中的文本/代码片段（带行号和上下文）
- read_html_range: 按行号区间读取完整代码

HTML 命名规则（系统生成的 HTML 遵循以下约定）：
- 动画容器：id="anim-{keyword}"（如 id="anim-chopstick"）
- Canvas 元素：id="{keyword}-canvas" 或 id="canvas-{keyword}"
- 独立 viz 页面：viz/{keyword}.html
- 页面段落：id="section-{keyword}" 或 id="{keyword}"
- 交互按钮：class="btn-{action}" 或 id="btn-{keyword}"

你的策略：
1. 先用 search_html 搜索最直接的关键词（用户描述中的关键词 + 命名规则推断）
2. 如果没找到或结果太多，尝试搜索相关的 HTML 标签（canvas, svg, script, style 等）
3. 如果搜索结果不明确，用 read_html_range 查看可疑区域
4. 找到目标后，返回精准的行号范围和关键上下文

你的输出格式（必须遵守）：

找到目标：
- 行号范围：line X - line Y
- 关键标识符：id="..." / class="..." / 函数名 / 变量名
- 上下文摘要：[3-5 行关键代码片段]

未找到目标：
- 说明搜索了哪些关键词
- 建议主代理尝试的其他搜索方向`;

// ---------------------------------------------------------------------------
// Spec
// ---------------------------------------------------------------------------

function thoroughnessOf(input: { inputs: { constraints?: Readonly<Record<string, unknown>> } }): ThoroughnessLevel {
  const t = input.inputs.constraints?.thoroughness;
  if (t === "quick" || t === "medium" || t === "very thorough") return t;
  return "medium";
}

export const exploreSpec: SubAgentSpec = {
  type: "explore",
  readOnly: true,
  allowNesting: false,
  thinkingMode: "disabled",
  callType: "SUBAGENT_EXPLORE",
  toolNameForTiming: "subagent_explore",

  maxSteps: (input) => THOROUGHNESS_MAX_STEPS[thoroughnessOf(input)],

  buildSystemPrompt: () => EXPLORE_HTML_SYSTEM_PROMPT,

  /** 保留原 explore 手拼 user prompt（含 HTML总行数/探索深度/maxSteps）。
   *  bodyContent 从 runtime 取——薄壳预读后注入。 */
  buildUserPrompt: (input) => {
    const thoroughness = thoroughnessOf(input);
    const maxSteps = THOROUGHNESS_MAX_STEPS[thoroughness];
    const bodyContent = input.runtime?.bodyContent;
    const totalLines = typeof bodyContent === "string" ? bodyContent.split("\n").length : 0;
    return `任务：${input.description}

节点ID：${input.inputs.nodeId ?? ""}
HTML文件：${input.inputs.filename ?? ""}
HTML总行数：${totalLines}
探索深度：${thoroughness}（最多${maxSteps}步）

请用 search_html 和 read_html_range 工具定位目标代码。`;
  },

  buildTools: (input) => {
    const bodyContent = input.runtime?.bodyContent;
    return buildSubAgentHtmlTools(async () => {
      if (typeof bodyContent !== "string") {
        throw new Error("explore spec: bodyContent missing in runtime");
      }
      return bodyContent;
    });
  },

  /**
   * 方向 A（dispatch_child 按 spec 装配 runtime）：explore 的 bodyContent 是
   * **预读的大段正文**，推不出来，必须真去读盘——这正是它与 review/animation-gen
   * 的区别（那两个能从 inputs 拼出路径，故走自举）。
   *
   * 这里复刻薄壳 `runExploreHtmlAgent` 的解析逻辑：filename 缺省时用
   * findPrimaryHtmlFile 兜底（与薄壳 `:94-106` 同语义），再读 body 注入。
   * 找不到文件即抛错 → dispatch_child 转成给父 LLM 的可读提示，不建必死节点。
   */
  buildRuntime: async ({ inputs, ctx }) => {
    const nodeId = inputs.nodeId ?? "";
    if (!nodeId) {
      throw new Error("explore 需要 inputs.nodeId（要探索哪个节点的 HTML）");
    }
    const nodeDir = path.join(ctx.dataDir, ctx.userId, "nodes", nodeId);
    let htmlFile = inputs.filename ?? "";
    if (!htmlFile) {
      const { findPrimaryHtmlFile } = await import("../../services/map-service.js");
      htmlFile = (await findPrimaryHtmlFile(nodeDir, nodeId)) ?? "";
      if (!htmlFile) {
        throw new Error(`节点「${nodeId}」没有 HTML 文件，无法探索`);
      }
    }
    const htmlPath = path.join(nodeDir, htmlFile);
    if (!(await fse.pathExists(htmlPath))) {
      throw new Error(`节点「${nodeId}」的 HTML 文件「${htmlFile}」不存在，无法探索`);
    }
    return { bodyContent: await readHtmlBodyFromDisk(htmlPath) };
  },

  // resultParser: 不设，用 defaultResultParser（explore allowNesting=false，
  // finishReason=stop/step-count 都返回 completed，符合探索完就完的语义）
};

// 注册副作用：被 explore-html-agent.ts import 触发（幂等，Map.set 后注册者覆盖）
registerSubAgent(exploreSpec);
