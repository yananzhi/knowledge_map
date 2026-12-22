/**
 * animation-gen-spec.ts — 动画生成子 agent 的 SubAgentSpec 定义 + 注册（S9a）。
 *
 * animation-gen 专门生成单个动画（canvas 动画/交互式演示），编辑**已存在**节点的
 * animation-container（page-gen 创建节点时留下的 `<div class="animation-container"
 * id="anim-xxx">` 占位）。page-gen 遇到难动画时通过 dispatch_child 派生 animation-gen
 * 子任务（S9b 接入）。
 *
 * 流程：
 * 1. read：read_html_range 读当前 HTML，定位 animation-container 占位
 * 2. edit：edit_html 把动画 JS/CSS 注入占位（IIFE 包裹，#anim-xxx 前缀防污染）
 * 3. self_check：Playwright 结构校验
 *
 * S9a 边界：spec 骨架 + 注册 + 单测（独立可跑，不接 dispatch_child——allowNesting=false）。
 * S9b page-gen 通过 dispatch_child 派它。
 *
 * 设计要点：
 * - maxSteps=15（动画生成单任务的独立步数上限）
 * - thinkingMode=undefined（需思考）
 * - allowNesting=false（S9 不让 animation-gen 派孙；S9+ 若需再改 true）
 * - buildTools 含 get_node/edit_html/read_html_range/self_check（4 个，不含 create_node——
 *   animation-gen 编辑已存在节点不建新节点；不含 search_html——read_html_range 够）
 * - htmlPath 通过 runtime 注入（薄壳从 inputs.filename 拼，对齐 page-gen 模式）
 * - selfCheckMode 开关控制 self_check 注册（复用 S7a config 字段）
 * - 顶层 registerSubAgent 副作用
 *
 * 红线（S9 dispatch_child 嵌套）：本 spec 的工具 execute 不得发起任何 LLM 调用——
 * 否则父 agent 在 dispatch_child await 期间，fetch 闸被工具内 LLM 调用占住，外层死锁。
 * 当前 get_node/edit_html/read_html_range/self_check 都不调 LLM，安全。
 */

import { registerSubAgent } from "./registry.js";
import type { SubAgentSpec, SubAgentRunInput, SubAgentSystemExtras } from "./types.js";
import { buildDownstreamSkillSection } from "../skills/skill-snapshot.js";
import { buildSubAgentHtmlTools } from "./shared-html-tools.js";
import { SubAgentHtmlObservation } from "./html-observation.js";
import { buildSelfCheckTool } from "./self-check-tool.js";
import { tool as aiTool, zodSchema } from "ai";
import { z } from "zod";
import fse from "fs-extra";
import path from "node:path";
import { MapService } from "../../services/map-service.js";
import { readHtmlBodyFromDisk } from "../html-io.js";
import { applyEditWithValidation } from "../file-edit.js";
import { buildHtmlDocument } from "../html-templates.js";
import { logWarn } from "../../services/logger.js";

// ---------------------------------------------------------------------------
// Schemas（精简版，animation-gen 子 agent 专属，与 page-gen 共用 edit_html 风格）
// ---------------------------------------------------------------------------

const getNodeSchema = z.object({
  node_id: z.string().describe("要读取的节点 ID"),
});

const editHtmlSchema = z.object({
  old_string: z.string().describe("要替换的原始代码片段，必须精确匹配"),
  new_string: z.string().describe("替换后的新代码片段"),
  replace_all: z.boolean().optional().describe("是否替换所有匹配项"),
});

// ---------------------------------------------------------------------------
// animation-gen system prompt
// ---------------------------------------------------------------------------

const ANIMATION_GEN_SYSTEM_PROMPT = `你是一个面向小学生的交互动画生成专家。你的任务：为指定节点的某个 animation-container 占位生成完整的动画（canvas 动画或交互式演示）。

=== 生成流程（必须按此顺序） ===
1. **read**：用 read_html_range 读当前 HTML，定位目标 \`<div class="animation-container" id="anim-xxx">\` 占位
2. **edit**：用 edit_html 把动画 JS/CSS 注入占位（可多轮 read/edit）
3. **self_check**：用 self_check 做 Playwright 结构校验，失败则继续 edit 修复

=== 动画要求 ===
- JS 用 IIFE 包裹（\`(function(){ ... })();\`）防全局变量冲突
- CSS 选择器以 #anim-xxx 前缀开头（防样式污染其它节点）
- canvas 动画：requestAnimationFrame 循环，处理 resize
- 交互演示：按钮/滑块等控件，点击触发动画
- 数学公式用 LaTeX：$...$ 行内，$$...$$ 行间
- 动画要直观体现知识点（如分数=切圆饼、加法=合并方块）
- 面向小学生，节奏慢、反馈明显

=== edit_html 规则 ===
- old_string 必须精确匹配文件内容（含缩进）
- 每次修改小而精确，不要大幅替换
- 注入的 JS/CSS 替换掉占位内的占位文本（如"占位"字样）

=== self_check ===
- 编辑完成后必须调用 self_check 自检
- 自检失败按错误清单用 edit_html 修复，重新自检
- 自检通过才算完成`;

// ---------------------------------------------------------------------------
// Spec
// ---------------------------------------------------------------------------

/** animation-gen spec 的 runtime 私有握手字段（薄壳填；dispatch_child 路径缺失时自举）。 */
interface AnimationGenRuntime {
  /** 节点 HTML 文件绝对路径。薄壳填；dispatch_child 直调 runSubAgent 跳过薄壳时
   *  缺失——从 inputs.filename + ctx.dataDir/userId/nodeId 自举。 */
  htmlPath?: string;
  /** selfCheckMode 开关。薄壳填；缺失时默认 auto（dispatch_child 路径）。 */
  selfCheckMode?: "off" | "auto" | "always";
  /**
   * 视觉审核开关（S6.3）。**仅用于决定 self_check 是否要求 `data-viz-intent`**。
   * 缺失时默认 `"auto"`（= 要求），与 config 默认值一致。
   */
  visualReviewMode?: "off" | "auto" | "always";
}

/** animationGenRuntimeOf 的返回：htmlPath 必有值（自举失败抛错）。 */
interface ResolvedAnimationGenRuntime {
  htmlPath: string;
  selfCheckMode: "off" | "auto" | "always";
  visualReviewMode: "off" | "auto" | "always";
}

/**
 * 取 runtime，容忍缺失（dispatch_child 直调 runSubAgent 跳过薄壳，runtime 不被填充）。
 * - htmlPath 缺失：从 inputs.filename + ctx 自举
 * - selfCheckMode 缺失：默认 auto
 */
function animationGenRuntimeOf(input: SubAgentRunInput): ResolvedAnimationGenRuntime {
  const rt = (input.runtime as AnimationGenRuntime | undefined) ?? {};
  let htmlPath: string | undefined = rt.htmlPath;
  if (!htmlPath) {
    const nodeId = input.inputs.nodeId ?? "";
    const filename = input.inputs.filename ?? "";
    if (nodeId && filename) {
      htmlPath = path.join(input.ctx.dataDir, input.ctx.userId, "nodes", nodeId, filename);
    }
  }
  if (!htmlPath) {
    throw new Error("animation-gen spec: htmlPath missing in runtime 且无法从 inputs 自举（需 nodeId + filename）");
  }
  return { htmlPath, selfCheckMode: rt.selfCheckMode ?? "auto", visualReviewMode: rt.visualReviewMode ?? "auto" };
}

export const animationGenSpec: SubAgentSpec = {
  type: "animation-gen",
  readOnly: false,
  allowNesting: false, // S9 不让 animation-gen 派孙；S9+ 若需再改 true
  thinkingMode: undefined, // 需思考
  callType: "SUBAGENT_ANIMATION_GEN",
  toolNameForTiming: "animation_gen",

  maxSteps: 15,

  /** S13：runner 为 animation-gen 跑 B2 分类（子继承父集合后再追补）。 */
  wantsClassifier: true,

  // S13：下游 base 尾部拼块（父集合 + 自己 B2）。无快照/无父集合 ⇒ 与旧字节一致。
  buildSystemPrompt: (_input: SubAgentRunInput, extras?: SubAgentSystemExtras) =>
    ANIMATION_GEN_SYSTEM_PROMPT + buildDownstreamSkillSection(extras?.skillSnapshot, extras?.extraActivated),

  buildUserPrompt: (input) => {
    const nodeId = input.inputs.nodeId ?? "";
    const htmlFilename = input.inputs.filename ?? "";
    return `任务：${input.description}

目标节点：${nodeId}
目标 HTML 文件：${htmlFilename}
${input.acceptanceCriteria && input.acceptanceCriteria.length > 0 ? `验收标准：\n${input.acceptanceCriteria.map(c => `- ${c}`).join("\n")}` : ""}

请按 read→edit→self_check 流程生成动画。`;
  },

  buildTools: (input) => {
    const rt = animationGenRuntimeOf(input);
    const { userId, dataDir } = input.ctx;
    const mapService = new MapService(dataDir);

    // read_html_range：从盘读最新（edit_html 改文件）
    const htmlObs = new SubAgentHtmlObservation();
    const htmlTools = buildSubAgentHtmlTools(async () => readHtmlBodyFromDisk(rt.htmlPath), {
      onRead: () => htmlObs.recordFile(userId, input.inputs.nodeId ?? "", rt.htmlPath),
    });

    // self_check：off 时不注册，auto/always 时注册
    const selfCheckTools = rt.selfCheckMode === "off"
      ? {}
      : buildSelfCheckTool(
          async () => rt.htmlPath,
          // S6.3：按 visual_review_mode 条件化 —— off 档不要求 data-viz-intent
          { requireVizIntent: () => rt.visualReviewMode !== "off" },
        );

    return {
      ...htmlTools,
      ...selfCheckTools,

      // get_node：读节点信息（精简版，返回 node.json 摘要）
      get_node: aiTool({
        description: "读取节点信息（node.json 摘要：id/label/parent/node_type/html_files）",
        inputSchema: zodSchema(getNodeSchema),
        execute: async (args: z.infer<typeof getNodeSchema>) => {
          try {
            const node = await mapService.readNode(userId, args.node_id);
            return `节点 ${node.id}：\n- label: ${node.label}\n- parent: ${node.parent ?? "(root)"}\n- node_type: ${node.node_type}\n- html_files: ${node.html_files.join(", ") || "(无)"}\n- status: ${node.status}`;
          } catch (err) {
            return `读取节点失败: ${err instanceof Error ? err.message : String(err)}`;
          }
        },
      }),

      // edit_html：精修 HTML（精简版，注入动画 JS/CSS 到 animation-container）
      edit_html: aiTool({
        description: "精确替换 HTML 中的代码片段（注入动画 JS/CSS）。old_string 必须精确匹配文件中的内容。",
        inputSchema: zodSchema(editHtmlSchema),
        execute: async (args: z.infer<typeof editHtmlSchema>) => {
          try {
            const currentHtml = await fse.readFile(rt.htmlPath, "utf-8");
            const editNodeId = input.inputs.nodeId ?? "";
            const stale = await htmlObs.requireFresh(userId, editNodeId, rt.htmlPath, currentHtml);
            if (stale) return stale;
            const bodyMatch = currentHtml.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
            // P0-4 保真：不 trim（与 readHtmlBodyFromDisk 一致）。
            const existingBody = bodyMatch ? bodyMatch[1] : currentHtml;
            const editResult = applyEditWithValidation(existingBody, {
              old_string: args.old_string,
              new_string: args.new_string,
              replace_all: args.replace_all,
            });
            if (!editResult.success) {
              const hint = editResult.errorCode === 8 ? "请先用 read_html_range 确认代码存在，注意缩进" : "";
              return `编辑失败: ${editResult.display}${hint ? "。提示：" + hint : ""}`;
            }
            const titleMatch = currentHtml.match(/<title[^>]*>([^<]*)<\/title>/i);
            const title = titleMatch?.[1] ?? input.inputs.nodeId ?? "animation";
            const nodeId = input.inputs.nodeId ?? "";
            const htmlFile = path.basename(rt.htmlPath);
            const newFullHtml = buildHtmlDocument(title, editResult.result, nodeId, htmlFile);
            await mapService.addHtmlFile(userId, nodeId, htmlFile, newFullHtml);
            await htmlObs.recordFile(userId, editNodeId, rt.htmlPath);
            return `编辑成功: ${editResult.display}`;
          } catch (err) {
            logWarn("animation-gen-spec: edit_html failed", { userId, err: err instanceof Error ? err.message : String(err) });
            return `编辑异常: ${err instanceof Error ? err.message : String(err)}`;
          }
        },
      }),
    };
  },

  // resultParser 不设，用 defaultResultParser（allowNesting=false，completed/failed）
};

// 注册副作用：被 animation-gen-agent.ts（S9a 薄壳）import 触发
registerSubAgent(animationGenSpec);
