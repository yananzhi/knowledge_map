#!/usr/bin/env node
/**
 * Prompt Performance Diagnosis: 10-suspect Ablation Test
 *
 * Measures how each suspect section of the system prompt affects LLM output
 * token count and latency. Each variant removes or simplifies exactly one
 * suspect while keeping everything else identical to production.
 *
 * Usage:
 *   node scripts/prompt-perf-test.mjs              # Run one round (all variants)
 *   node scripts/prompt-perf-test.mjs --list        # List variant IDs and exit
 *   node scripts/prompt-perf-test.mjs --only V0,V1  # Run only specified variants
 *   node scripts/prompt-perf-test.mjs --dry-run     # Print prompts without calling LLM
 *
 * Results are appended to plan/tmp/prompt-perf-results.jsonl (one JSON per line).
 *
 * IMPORTANT: The default user message is a DUMMY prompt ("请用一句话介绍什么是加法")
 * to avoid polluting the LLM cache with the real problem prompt. When ready for
 * the real experiment, change DUMMY_USER_MESSAGE to REAL_USER_MESSAGE below.
 */

import { readFileSync, appendFileSync, mkdirSync, existsSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = join(__dirname, "..");

// --- USER MESSAGE: swap these when ready ---
const REAL_USER_MESSAGE = "我需要你给我生成一个小数的认识学习页面。";
const DUMMY_USER_MESSAGE = "请用一句话介绍什么是加法。";
// Set to true when ready to run the real experiment
const USE_REAL_PROMPT = true;
let userMessage = USE_REAL_PROMPT ? REAL_USER_MESSAGE : DUMMY_USER_MESSAGE;

// --- LLM Config ---
// Read from packages/backend/data/default/config.json
const CONFIG_PATH = join(PROJECT_ROOT, "packages", "backend", "data", "default", "config.json");
// Use direct connection (experiment-llm), NOT the local proxy
const LLM_CONFIG_NAME = "experiment-llm";

// --- Results ---
const RESULTS_DIR = join(PROJECT_ROOT, "plan", "tmp");
const RESULTS_FILE = join(RESULTS_DIR, "prompt-perf-results-opt.jsonl");

// --- Timing ---
const VARIANT_INTERVAL_MS = 30_000; // 30s between variants

// ---------------------------------------------------------------------------
// Read production config
// ---------------------------------------------------------------------------

function readLLMConfig() {
  const config = JSON.parse(readFileSync(CONFIG_PATH, "utf-8"));
  const llm = config.llms[LLM_CONFIG_NAME];
  if (!llm) {
    throw new Error(`LLM config "${LLM_CONFIG_NAME}" not found in config. Available: ${Object.keys(config.llms).join(", ")}`);
  }
  return {
    apiKey: llm.api_key,
    baseURL: llm.base_url,
    model: llm.model,
    maxTokens: llm.max_tokens || 100000,
    protocol: llm.protocol,
  };
}

// ---------------------------------------------------------------------------
// Read production system prompt from source
// ---------------------------------------------------------------------------

function readProductionPrompt() {
  const promptPath = join(PROJECT_ROOT, "packages", "backend", "src", "agents", "context-prompts.ts");
  const content = readFileSync(promptPath, "utf-8");

  // Extract BASE_SYSTEM_PROMPT string (between backtick delimiters)
  const baseMatch = content.match(/export const BASE_SYSTEM_PROMPT = `([\s\S]*?)`;\n\nexport const SIMPLE_INTRO_PROMPT/);
  if (!baseMatch) throw new Error("Failed to extract BASE_SYSTEM_PROMPT from source");

  // Extract SIMPLE_INTRO_PROMPT string
  const simpleMatch = content.match(/export const SIMPLE_INTRO_PROMPT = `([\s\S]*?)`;\n\nexport const SINGLE_FILE_INTRO_PROMPT/);
  if (!simpleMatch) throw new Error("Failed to extract SIMPLE_INTRO_PROMPT from source");

  return {
    base: baseMatch[1],
    simple: simpleMatch[1],
    // Production prompt = BASE + SIMPLE (intro_generation_mode="simple")
    full: baseMatch[1] + simpleMatch[1],
  };
}

// ---------------------------------------------------------------------------
// Build tool definitions (Anthropic API format)
// These are the 16 tools available in production (simple mode, review off)
// ---------------------------------------------------------------------------

function buildToolDefinitions() {
  // Minimal tool definitions matching production — name, description, input_schema
  // We read the actual schemas from the compiled dist if available, otherwise
  // use simplified versions. For the ablation test, the exact schema matters
  // less than the system prompt text, but we include them for realism.

  return [
    {
      name: "create_node",
      description: "在知识地图中创建新的知识节点。当用户想学习新知识点、添加新科目、或需要生成练习/教程/测验时使用。若需生成HTML学习页面，同时传入html参数。",
      input_schema: {
        type: "object",
        properties: {
          node_id: { type: "string", description: "节点英文ID，只能小写字母和连字符，每段可含数字但必须字母开头" },
          node_label: { type: "string", description: "节点中文名" },
          parent_id: { type: "string", description: "父节点ID" },
          node_type: { type: "string", enum: ["knowledge", "page:intro", "page:exercise", "page:review", "page:quiz", "page:wrongbook", "page:reference", "page:other"], description: "节点类型" },
          level: { type: "string", enum: ["primary", "middle", "high", "college", "general"], description: "学段" },
          grade: { type: "string", description: "具体年级" },
          tags: { type: "array", items: { type: "string" }, description: "自由标签" },
          html: { type: "string", description: "HTML body片段" },
          html_filename: { type: "string", description: "HTML文件名" },
        },
        required: ["node_id", "node_label", "parent_id"],
      },
    },
    {
      name: "update_node",
      description: "更新知识节点的元数据或HTML内容。可以修改名称、学段、年级、标签、节点类型，也可以为已有节点添加或更新HTML学习页面。",
      input_schema: {
        type: "object",
        properties: {
          node_id: { type: "string", description: "知识节点ID" },
          label: { type: "string", description: "新的中文显示名称" },
          level: { type: "string", enum: ["primary", "middle", "high", "college", "general"] },
          grade: { type: "string", description: "具体年级" },
          add_tags: { type: "array", items: { type: "string" } },
          remove_tags: { type: "array", items: { type: "string" } },
          node_type: { type: "string", enum: ["knowledge", "page:intro", "page:exercise", "page:review", "page:quiz", "page:wrongbook", "page:reference", "page:other"] },
          html: { type: "string", description: "HTML body片段" },
          html_filename: { type: "string", description: "HTML文件名" },
          viz_refs: { type: "array", items: { type: "object", properties: { viz_id: { type: "string" }, title: { type: "string" }, url: { type: "string" } }, required: ["viz_id", "title", "url"] } },
        },
        required: ["node_id"],
      },
    },
    {
      name: "update_status",
      description: "更新知识节点的学习状态。当学生掌握了知识点、需要复习、或重新开始学习时使用。",
      input_schema: {
        type: "object",
        properties: {
          node_id: { type: "string", description: "知识节点ID" },
          new_status: { type: "string", enum: ["unvisited", "mastered", "need_review"], description: "新状态" },
        },
        required: ["node_id", "new_status"],
      },
    },
    {
      name: "update_mastery",
      description: "更新知识节点的学习描述。根据用户的考试、练习结果或学习行为，判断是否需要更新学到什么程度。",
      input_schema: {
        type: "object",
        properties: {
          node_id: { type: "string", description: "知识节点ID" },
          mastery: { type: "string", description: "自然语言描述学到什么程度" },
          last_topic: { type: "string", description: "最近学习的内容摘要" },
        },
        required: ["node_id"],
      },
    },
    {
      name: "evaluate_quiz_answers",
      description: "评估用户提交的考试/练习答案。当用户提交考试答案或说'评估我的答案'时使用。返回评分、逐题解析、薄弱知识点诊断，并更新掌握度记录。",
      input_schema: {
        type: "object",
        properties: {
          node_id: { type: "string", description: "考试节点ID" },
          html_file: { type: "string", description: "考试页面文件名" },
          user_answers: { type: "object", description: "用户答案" },
        },
        required: ["node_id", "html_file", "user_answers"],
      },
    },
    {
      name: "extract_quiz_questions",
      description: "提取考试/练习页面中的题目结构。当你需要了解某个测验包含哪些题目、题型、正确答案、知识点时使用。",
      input_schema: {
        type: "object",
        properties: {
          node_id: { type: "string", description: "考试节点ID" },
          html_file: { type: "string", description: "考试页面文件名" },
        },
        required: ["node_id", "html_file"],
      },
    },
    {
      name: "search_nodes",
      description: "按条件搜索知识地图中的节点。可以按名称、状态、标签、学段、父节点等条件筛选，参数可自由组合。",
      input_schema: {
        type: "object",
        properties: {
          label_contains: { type: "string", description: "按名称模糊搜索" },
          status: { type: "string", enum: ["unvisited", "mastered", "need_review"] },
          tags: { type: "array", items: { type: "string" } },
          level: { type: "string", enum: ["primary", "middle", "high", "college", "general"] },
          parent_id: { type: "string", description: "按父节点筛选" },
          has_html: { type: "boolean", description: "筛选有/无HTML页面的节点" },
          node_type: { type: "string", description: "按节点类型筛选" },
          limit: { type: "number", description: "最大返回数量" },
        },
        required: [],
      },
    },
    {
      name: "get_node",
      description: "查询知识节点的完整信息。当你需要了解某个节点的详情（学习程度、子节点、HTML页面等）时使用。设置 include_html=true 可返回HTML内容，设置 include_structure=true 可返回DOM骨架摘要。",
      input_schema: {
        type: "object",
        properties: {
          node_id: { type: "string", description: "要查询的节点ID" },
          include_html: { type: "boolean", description: "是否返回HTML内容" },
          include_structure: { type: "boolean", description: "是否返回DOM骨架摘要" },
        },
        required: ["node_id"],
      },
    },
    {
      name: "record_progress",
      description: "记录用户的学习动作和进度。当用户完成了某个学习步骤、做了练习、或应该记录时间点时使用。",
      input_schema: {
        type: "object",
        properties: {
          node_id: { type: "string", description: "知识节点ID" },
          action: { type: "string", enum: ["start_learn", "complete_page", "quiz_result", "review"], description: "动作类型" },
          detail: { type: "string", description: "动作详情" },
          score: { type: "number", description: "测验分数0-100" },
        },
        required: ["node_id", "action"],
      },
    },
    {
      name: "move_node",
      description: "将知识节点移动到新的父节点下。当用户想重新组织知识结构时使用。",
      input_schema: {
        type: "object",
        properties: {
          node_id: { type: "string", description: "要移动的节点ID" },
          new_parent_id: { type: "string", description: "新的父节点ID" },
        },
        required: ["node_id", "new_parent_id"],
      },
    },
    {
      name: "add_relation",
      description: "建立两个知识节点之间的关联关系。双向关联：调用一次，两边都会记录。当用户提到两个知识点相关时使用。",
      input_schema: {
        type: "object",
        properties: {
          source_id: { type: "string", description: "第一个节点ID" },
          target_id: { type: "string", description: "第二个节点ID" },
        },
        required: ["source_id", "target_id"],
      },
    },
    {
      name: "delete_node",
      description: "删除知识节点，移入回收站（30天内可恢复）。仅限叶子节点（无子节点）。",
      input_schema: {
        type: "object",
        properties: {
          node_id: { type: "string", description: "要删除的节点ID" },
        },
        required: ["node_id"],
      },
    },
    {
      name: "edit_html",
      description: "精确替换 HTML 中的代码片段。old_string 必须精确匹配文件中的内容。修改 viz 动画填 filename='viz/viz_id.html'。",
      input_schema: {
        type: "object",
        properties: {
          node_id: { type: "string", description: "节点ID" },
          filename: { type: "string", description: "HTML文件名" },
          old_string: { type: "string", description: "需要替换的原始代码片段" },
          new_string: { type: "string", description: "替换后的新代码片段" },
          replace_all: { type: "boolean", description: "是否替换所有匹配项" },
        },
        required: ["node_id", "old_string", "new_string"],
      },
    },
    {
      name: "search_html",
      description: "搜索 HTML 中的文本/代码片段，返回匹配行及上下文（含行号）。修复页面时优先用此工具定位代码。",
      input_schema: {
        type: "object",
        properties: {
          node_id: { type: "string", description: "节点ID" },
          query: { type: "string", description: "搜索关键词或代码片段" },
          filename: { type: "string", description: "HTML文件名" },
          context_lines: { type: "number", description: "上下文行数" },
          case_sensitive: { type: "boolean", description: "是否区分大小写" },
          max_matches: { type: "number", description: "最大返回匹配数" },
        },
        required: ["node_id", "query"],
      },
    },
    {
      name: "read_html_range",
      description: "按行号读取 HTML 代码段。search_html 找到目标后，如需查看完整代码块可用此工具。最多返回200行。",
      input_schema: {
        type: "object",
        properties: {
          node_id: { type: "string", description: "节点ID" },
          start_line: { type: "number", description: "起始行号" },
          end_line: { type: "number", description: "结束行号" },
          filename: { type: "string", description: "HTML文件名" },
        },
        required: ["node_id", "start_line", "end_line"],
      },
    },
    {
      name: "explore_html",
      description: "派遣只读子代理深入探索 HTML。当 search_html 找不到目标，或用户描述模糊无法推断搜索关键词时使用。",
      input_schema: {
        type: "object",
        properties: {
          node_id: { type: "string", description: "节点ID" },
          task: { type: "string", description: "语义描述任务" },
          filename: { type: "string", description: "HTML文件名" },
          thoroughness: { type: "string", enum: ["quick", "medium", "very thorough"], description: "探索深度" },
        },
        required: ["node_id", "task"],
      },
    },
  ];
}

// ---------------------------------------------------------------------------
// Variant definitions: optimization experiment — rewrite items 1 & 5
// ---------------------------------------------------------------------------

/**
 * Test different rewrites of items 1 (互动可视化→示意图) and 5 (内容要充实→简洁易懂).
 * Only items 1 and 5 change; items 2, 3, 4 remain as production.
 */
function defineVariants(fullPrompt) {
  // Original items (unchanged)
  const ITEM2 = '2. **现实问题联系**：每个知识点都必须说明它解决现实中的什么问题，或者举出日常生活中人们常见的事物作为例子。把知识与用户能感知的现实场景联系起来——这是最好的学习方法。使用 <div class="real-world"> 包裹现实联系的段落。';
  const ITEM3 = '3. **前置概念**：纯理论概念一定有需要先掌握的前置知识，必须列出"学习本节前，你需要先了解："，然后用 <ul class="prerequisites"> 列出前置概念。每个前置概念用简短的一句话说明它和当前知识的关系。';
  const ITEM4 = '4. **反直觉之处**：如果知识点存在与日常直觉不符的地方，**必须**用 <div class="counter-intuitive"> 单独列出，并详细解释**为什么**反直觉。不能省略或一笔带过。';

  // Original items 1 & 5 (baseline)
  const ITEM1_ORIG = '1. **互动可视化**：尽量加入图形界面、动图或可互动的动画来直观展示概念。优先使用纯 CSS 动画（@keyframes）、SVG 图形或简单的内联 JavaScript 交互。注意：动画可能有 bug，在页面上添加反馈提示，告诉用户"如果动画显示异常，可以在聊天框告诉我，我会修复"。使用 CSS 类名：animation-container 包裹动画区域，interactive 标记可互动元素。';
  const ITEM5_ORIG = '5. **内容要充实**：每个 <h2> 章节下至少要有：一段解释性文字 + 一个 example 或互动元素。不要只写2-3句话就结束一个章节。总内容长度至少是基础模板的3倍以上。';

  // A版: 温和优化
  const ITEM1_A = '1. **可视化示意**：用 SVG 或 CSS 绘制示意图来直观展示概念，清晰的静态图即可。使用 CSS 类名：animation-container 包裹示意图区域。';
  const ITEM5_A = '5. **内容简洁易懂**：每个 <h2> 章节下用清晰的语言解释概念，配一个 example 或示意图辅助理解，重点是把概念讲清楚。';

  // B版: 中等优化
  const ITEM1_B = '1. **示意图**：用 SVG 或 CSS 绘制示意图来展示概念，静态图即可。使用 CSS 类名：animation-container 包裹示意图区域。';
  const ITEM5_B = '5. **内容简洁易懂**：每个章节用 2-3 段文字把概念讲清楚，配一个 example 或示意图。';

  // C版: 激进优化
  const ITEM1_C = '1. **示意图**：用 SVG 静态图辅助说明概念。';
  const ITEM5_C = '5. **简洁易懂**：每个章节 2-3 段文字讲清概念，配一个示例。';

  // D版: 极简
  const ITEM1_D = '1. **可视化**：用 SVG 静态图辅助说明。';
  const ITEM5_D = '5. **简洁易懂**：用清晰的语言解释概念，配示例说明。';

  // Build the full 5-item section
  const SECTION_HEADER = "### 介绍页面（page:intro）内容要求\n每个介绍页面**必须**包含以下所有部分，内容要充实详细，不要简短敷衍：\n\n";
  function buildSection(items) {
    return SECTION_HEADER + items.join("\n\n") + "\n\n";
  }
  function replaceSection(prompt, newItems) {
    const start = prompt.indexOf("### 介绍页面（page:intro）内容要求");
    if (start === -1) return prompt;
    const end = prompt.indexOf("### 多页面创建策略");
    if (end === -1) return prompt;
    return prompt.substring(0, start) + buildSection(newItems) + prompt.substring(end);
  }

  return {
    "opt-base": {
      id: "opt-base",
      label: "基线（原文）",
      suspect: "none",
      modify: (p) => p,
    },
    "opt-A": {
      id: "opt-A",
      label: "A版：温和优化",
      suspect: "A-温和",
      modify: (p) => replaceSection(p, [ITEM1_A, ITEM2, ITEM3, ITEM4, ITEM5_A]),
    },
    "opt-B": {
      id: "opt-B",
      label: "B版：中等优化",
      suspect: "B-中等",
      modify: (p) => replaceSection(p, [ITEM1_B, ITEM2, ITEM3, ITEM4, ITEM5_B]),
    },
    "opt-C": {
      id: "opt-C",
      label: "C版：激进优化",
      suspect: "C-激进",
      modify: (p) => replaceSection(p, [ITEM1_C, ITEM2, ITEM3, ITEM4, ITEM5_C]),
    },
    "opt-D": {
      id: "opt-D",
      label: "D版：极简优化",
      suspect: "D-极简",
      modify: (p) => replaceSection(p, [ITEM1_D, ITEM2, ITEM3, ITEM4, ITEM5_D]),
    },
  };
}

// ---------------------------------------------------------------------------
// Simulated tool results (minimal stubs — just enough for the LLM to continue)
// ---------------------------------------------------------------------------

function buildToolResult(toolName, toolInput) {
  // Return minimal realistic results so the LLM can continue its workflow
  switch (toolName) {
    case "search_nodes":
      return { nodes: [], total: 0 };
    case "create_node":
      return { success: true, node_id: toolInput.node_id, message: "节点创建成功" };
    case "update_node":
      return { success: true, node_id: toolInput.node_id, message: "节点更新成功" };
    case "update_status":
      return { success: true, node_id: toolInput.node_id, new_status: toolInput.new_status };
    case "update_mastery":
      return { success: true, node_id: toolInput.node_id };
    case "get_node":
      return { id: toolInput.node_id, label: "示例节点", status: "unvisited", children: [], html_files: [] };
    case "delete_node":
      return { success: true, message: "节点已删除" };
    case "move_node":
      return { success: true, message: "节点已移动" };
    case "add_relation":
      return { success: true, message: "关联已建立" };
    case "edit_html":
      return { success: true, message: "HTML已更新" };
    case "search_html":
      return { matches: [], total: 0 };
    case "read_html_range":
      return { lines: [], total_lines: 0 };
    case "explore_html":
      return { found: false, message: "未找到目标" };
    case "evaluate_quiz_answers":
      return { score: 80, total: 5, correct: 4, weak_points: [] };
    case "extract_quiz_questions":
      return { questions: [] };
    case "record_progress":
      return { success: true };
    default:
      return { success: true };
  }
}

// ---------------------------------------------------------------------------
// Call Anthropic Messages API (streaming, multi-turn) and collect metrics
// ---------------------------------------------------------------------------

const MAX_TOOL_ROUNDS = 10; // Max tool-use rounds before forcing stop

async function callLLMStream({ apiKey, baseURL, model, systemPrompt, userMessage, tools, maxTokens, debug = false }) {
  // Build the API URL
  let url = baseURL;
  if (!url.endsWith("/v1") && !url.endsWith("/v1/")) {
    url = url.replace(/\/?$/, "/v1");
  }
  url = url.replace(/\/$/, "") + "/messages";

  const headers = {
    "content-type": "application/json",
    "x-api-key": apiKey,
    "anthropic-version": "2023-06-01",
  };

  // Multi-turn state
  const messages = [{ role: "user", content: userMessage }];
  const overallStartTime = Date.now();
  let totalOutputTokens = 0;
  let totalInputTokens = 0;
  let allToolCalls = [];
  let allFullContent = "";
  let overallFinishReason = null;
  let firstTtfbMs = null;
  let firstContentTokenMs = null;
  let toolRounds = 0;

  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    const body = {
      model,
      max_tokens: maxTokens,
      system: systemPrompt,
      messages,
      tools,
      stream: true,
    };

    if (debug) {
      console.log(`  [DEBUG] Tool round ${round + 1}, messages count: ${messages.length}`);
    }

    const roundStartTime = Date.now();
    let ttfbMs = null;
    let roundFirstContentTokenMs = null;
    let finishReason = null;
    let outputTokens = 0;
    let inputTokens = 0;
    let fullContent = "";
    let toolCalls = [];
    let currentToolCall = null;
    let currentToolInput = "";

    const response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      const errText = await response.text();
      const status = response.status;
      const retryable = (status === 429 || status === 502 || status === 503 || status === 504);
      const err = new Error(`API error ${status}: ${errText.substring(0, 500)}`);
      err.retryable = retryable;
      throw err;
    }

    ttfbMs = Date.now() - roundStartTime;

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";

        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          const data = line.substring(6).trim();
          if (data === "[DONE]") continue;

          let event;
          try {
            event = JSON.parse(data);
          } catch {
            continue;
          }

          const eventType = event.type;

          if (debug && (eventType === "message_start" || eventType === "message_delta")) {
            console.log(`  [DEBUG] round${round + 1} ${eventType}:`, JSON.stringify(event).substring(0, 300));
          }

          if (eventType === "content_block_start") {
            if (event.content_block?.type === "tool_use") {
              currentToolCall = {
                id: event.content_block.id,
                name: event.content_block.name,
                input: "",
              };
              currentToolInput = "";
            }
          }

          if (eventType === "content_block_delta") {
            if (!roundFirstContentTokenMs) {
              roundFirstContentTokenMs = Date.now() - roundStartTime;
            }
            const delta = event.delta;
            if (delta?.type === "text_delta") {
              fullContent += delta.text;
            }
            if (delta?.type === "input_json_delta") {
              currentToolInput += delta.partial_json;
            }
          }

          if (eventType === "content_block_stop") {
            if (currentToolCall) {
              try {
                currentToolCall.input = JSON.parse(currentToolInput);
              } catch {
                currentToolCall.input = currentToolInput;
              }
              toolCalls.push(currentToolCall);
              currentToolCall = null;
              currentToolInput = "";
            }
          }

          if (eventType === "message_delta") {
            if (event.delta?.stop_reason) {
              finishReason = event.delta.stop_reason;
            }
            if (event.usage) {
              if (event.usage.output_tokens) outputTokens = event.usage.output_tokens;
              if (event.usage.input_tokens) inputTokens = event.usage.input_tokens;
            }
          }

          if (eventType === "message_start") {
            if (event.message?.usage) {
              if (event.message.usage.input_tokens) inputTokens = event.message.usage.input_tokens;
              if (event.message.usage.output_tokens) outputTokens = event.message.usage.output_tokens;
              if (event.message.usage.cache_read_input_tokens) {
                inputTokens = (inputTokens || 0) + event.message.usage.cache_read_input_tokens;
              }
            }
          }
        }
      }
    } catch (streamErr) {
      const err = new Error(`Stream interrupted (round ${round + 1}): ${streamErr.message}`);
      err.retryable = true;
      throw err;
    }

    // Accumulate metrics
    toolRounds = round + 1;
    totalOutputTokens += outputTokens;
    totalInputTokens = inputTokens; // input_tokens is cumulative from the API
    allToolCalls.push(...toolCalls);
    allFullContent += fullContent;
    overallFinishReason = finishReason;

    if (!firstTtfbMs) firstTtfbMs = ttfbMs;
    if (!firstContentTokenMs) firstContentTokenMs = roundFirstContentTokenMs;

    console.log(`  Tool round ${round + 1}: finish_reason=${finishReason}, output_tokens=${outputTokens}, tool_calls=${toolCalls.map(tc => tc.name).join(",") || "(none)"}`);

    // If the LLM finished normally (end_turn or length), we're done
    if (finishReason !== "tool_use") {
      break;
    }

    // Build assistant message with tool_use content blocks
    const assistantContent = [];
    if (fullContent) {
      assistantContent.push({ type: "text", text: fullContent });
    }
    for (const tc of toolCalls) {
      assistantContent.push({
        type: "tool_use",
        id: tc.id,
        name: tc.name,
        input: tc.input,
      });
    }
    messages.push({ role: "assistant", content: assistantContent });

    // Build tool_result messages
    const toolResultContent = [];
    for (const tc of toolCalls) {
      const result = buildToolResult(tc.name, tc.input);
      toolResultContent.push({
        type: "tool_result",
        tool_use_id: tc.id,
        content: JSON.stringify(result),
      });
    }
    messages.push({ role: "user", content: toolResultContent });
  }

  const totalMs = Date.now() - overallStartTime;
  const tokPerSec = totalOutputTokens > 0 ? (totalOutputTokens / (totalMs / 1000)).toFixed(1) : "0";

  // Extract HTML from tool call arguments
  let htmlSizeChars = 0;
  const htmlContents = [];
  for (const tc of allToolCalls) {
    if (tc.name === "create_node" && typeof tc.input === "object" && tc.input?.html) {
      htmlSizeChars = Math.max(htmlSizeChars, tc.input.html.length);
      htmlContents.push({ tool: "create_node", node_id: tc.input.node_id, node_label: tc.input.node_label, html: tc.input.html });
    }
    if (tc.name === "update_node" && typeof tc.input === "object" && tc.input?.html) {
      htmlSizeChars = Math.max(htmlSizeChars, tc.input.html.length);
      htmlContents.push({ tool: "update_node", node_id: tc.input.node_id, html: tc.input.html });
    }
  }

  return {
    ttfb_ms: firstTtfbMs,
    first_content_token_ms: firstContentTokenMs,
    total_ms: totalMs,
    output_tokens: totalOutputTokens,
    input_tokens: totalInputTokens,
    tok_per_sec: parseFloat(tokPerSec),
    finish_reason: overallFinishReason,
    html_size_chars: htmlSizeChars,
    html_contents: htmlContents,
    tool_calls: allToolCalls.map(tc => ({ name: tc.name, input_keys: Object.keys(tc.input || {}) })),
    text_length: allFullContent.length,
    tool_rounds: toolRounds,
  };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const args = process.argv.slice(2);

  // Parse args
  let onlyVariants = null;
  let dryRun = false;
  let listOnly = false;
  let debug = false;
  let rounds = 1;
  const ROUND_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes between rounds (Anthropic cache TTL)

  for (const arg of args) {
    if (arg === "--list") listOnly = true;
    if (arg === "--dry-run") dryRun = true;
    if (arg === "--debug") debug = true;
    if (arg.startsWith("--only=")) onlyVariants = arg.substring(7).split(",");
    if (arg === "--only" && args.indexOf(arg) + 1 < args.length) {
      onlyVariants = args[args.indexOf(arg) + 1].split(",");
    }
    if (arg.startsWith("--rounds=")) rounds = parseInt(arg.substring(9), 10);
    if (arg === "--rounds" && args.indexOf(arg) + 1 < args.length) {
      rounds = parseInt(args[args.indexOf(arg) + 1], 10);
    }
    if (arg === "--real") {
      // Quick override: use real prompt
      console.log("⚠️  Using REAL prompt (小数的认识)");
      userMessage = REAL_USER_MESSAGE;
    }
  }

  // Read config
  const llmConfig = readLLMConfig();
  console.log("LLM Config:");
  console.log(`  Model: ${llmConfig.model}`);
  console.log(`  Base URL: ${llmConfig.baseURL}`);
  console.log(`  Max Tokens: ${llmConfig.maxTokens}`);
  console.log(`  User Message: "${userMessage.substring(0, 40)}${userMessage.length > 40 ? "..." : ""}"`);
  console.log();

  // Read production prompt
  const prompts = readProductionPrompt();
  const variants = defineVariants(prompts.full);

  // List mode
  if (listOnly) {
    console.log("Available variants:");
    for (const [id, v] of Object.entries(variants)) {
      const modified = v.modify(prompts.full);
      const delta = modified.length - prompts.full.length;
      console.log(`  ${id}: ${v.label} (prompt delta: ${delta >= 0 ? "+" : ""}${delta} chars)`);
    }
    return;
  }

  // Filter variants
  let selectedVariants = Object.values(variants);
  if (onlyVariants) {
    selectedVariants = selectedVariants.filter(v => onlyVariants.includes(v.id));
    if (selectedVariants.length === 0) {
      console.error(`No variants matched --only filter: ${onlyVariants.join(",")}`);
      process.exit(1);
    }
  }

  // Build tools
  const tools = buildToolDefinitions();

  // Ensure results directory exists
  if (!existsSync(RESULTS_DIR)) {
    mkdirSync(RESULTS_DIR, { recursive: true });
  }

  const MAX_VARIANT_RETRIES = 3;
  const RETRY_DELAYS = [30_000, 60_000, 120_000]; // 30s, 60s, 120s

  console.log(`Total rounds: ${rounds}`);
  console.log(`Round interval: ${ROUND_INTERVAL_MS / 1000}s`);
  console.log(`Variants per round: ${selectedVariants.length}`);
  console.log(`Estimated time per round: ~${Math.round(selectedVariants.length * 9.5)} min\n`);

  for (let round = 1; round <= rounds; round++) {
    const roundId = `round-${Date.now()}`;
    const roundStartTime = Date.now();

    console.log("=".repeat(60));
    console.log(`ROUND ${round}/${rounds} — ${roundId}`);
    console.log(`Started at: ${new Date().toISOString()}`);
    console.log("=".repeat(60) + "\n");

    for (let i = 0; i < selectedVariants.length; i++) {
      const variant = selectedVariants[i];
      const modifiedPrompt = variant.modify(prompts.full);
      const maxTokens = variant.maxTokensOverride || llmConfig.maxTokens;

      console.log(`[Round ${round} | ${i + 1}/${selectedVariants.length}] ${variant.id}: ${variant.label}`);
    console.log(`  Prompt length: ${modifiedPrompt.length} chars (delta: ${modifiedPrompt.length - prompts.full.length})`);
    console.log(`  Max tokens: ${maxTokens}`);

    if (dryRun) {
      console.log("  [DRY RUN] Skipping API call\n");
      continue;
    }

    // Retry loop: re-run the whole variant on retryable errors
    let succeeded = false;
    for (let attempt = 0; attempt <= MAX_VARIANT_RETRIES; attempt++) {
      try {
        const metrics = await callLLMStream({
          apiKey: llmConfig.apiKey,
          baseURL: llmConfig.baseURL,
          model: llmConfig.model,
          systemPrompt: modifiedPrompt,
          userMessage: userMessage,
          tools,
          maxTokens,
          debug,
        });

        // Print results
        console.log(`  TTFB: ${metrics.ttfb_ms}ms`);
        console.log(`  First content token: ${metrics.first_content_token_ms}ms`);
        console.log(`  Total: ${metrics.total_ms}ms (${(metrics.total_ms / 1000).toFixed(1)}s)`);
        console.log(`  Output tokens: ${metrics.output_tokens}`);
        console.log(`  Input tokens: ${metrics.input_tokens}`);
        console.log(`  Tok/sec: ${metrics.tok_per_sec}`);
        console.log(`  Finish reason: ${metrics.finish_reason}`);
        console.log(`  Tool rounds: ${metrics.tool_rounds}`);
        console.log(`  HTML size: ${metrics.html_size_chars} chars`);
        console.log(`  Tool calls: ${metrics.tool_calls.map(tc => tc.name).join(", ") || "(none)"}`);

        // Save result (exclude html_contents from JSONL to keep it small)
        const { html_contents, ...metricsWithoutHtml } = metrics;
        const result = {
          round_id: roundId,
          timestamp: new Date().toISOString(),
          variant_id: variant.id,
          variant_label: variant.label,
          suspect: variant.suspect,
          user_message: userMessage.substring(0, 60),
          prompt_chars: modifiedPrompt.length,
          prompt_delta_chars: modifiedPrompt.length - prompts.full.length,
          max_tokens: maxTokens,
          attempt, // 0 = first try, 1+ = retry
          ...metricsWithoutHtml,
        };

        appendFileSync(RESULTS_FILE, JSON.stringify(result) + "\n");

        // Save HTML files for visual inspection
        if (html_contents && html_contents.length > 0) {
          const htmlDir = join(RESULTS_DIR, "prompt-perf-html", `${variant.id}-round${round}`);
          mkdirSync(htmlDir, { recursive: true });
          for (let hi = 0; hi < html_contents.length; hi++) {
            const hc = html_contents[hi];
            const filename = hc.node_id
              ? `${hc.node_id}-${hc.tool}.html`
              : `html-${hi + 1}-${hc.tool}.html`;
            const htmlPath = join(htmlDir, filename);
            // Wrap body fragment in a full HTML document for browser viewing
            const fullHtml = `<!DOCTYPE html>\n<html lang="zh-CN">\n<head>\n<meta charset="UTF-8">\n<meta name="viewport" content="width=device-width, initial-scale=1.0">\n<title>${hc.node_label || hc.node_id || "generated"}</title>\n<style>body{font-family:sans-serif;max-width:800px;margin:2em auto;padding:0 1em;line-height:1.6;}</style>\n</head>\n<body>\n${hc.html}\n</body>\n</html>`;
            writeFileSync(htmlPath, fullHtml, "utf-8");
          }
          console.log(`  ✓ HTML saved to ${htmlDir}`);
        }

        console.log(`  ✓ Saved to ${RESULTS_FILE}\n`);
        succeeded = true;
        break; // Exit retry loop on success
      } catch (err) {
        const isRetryable = err.retryable;
        if (isRetryable && attempt < MAX_VARIANT_RETRIES) {
          const delay = RETRY_DELAYS[attempt];
          console.log(`  ⚠ ${err.message}`);
          console.log(`  Retrying whole variant in ${delay / 1000}s (attempt ${attempt + 1}/${MAX_VARIANT_RETRIES})...\n`);
          await new Promise(resolve => setTimeout(resolve, delay));
          continue; // Re-run the whole variant from scratch
        }

        // Non-retryable error, or exhausted retries
        console.error(`  ✗ Error: ${err.message}${!isRetryable ? " (non-retryable)" : " (retries exhausted)"}\n`);
        const result = {
          round_id: roundId,
          timestamp: new Date().toISOString(),
          variant_id: variant.id,
          variant_label: variant.label,
          suspect: variant.suspect,
          error: err.message,
          attempts: attempt + 1,
        };
        appendFileSync(RESULTS_FILE, JSON.stringify(result) + "\n");
        break; // Exit retry loop on final failure
      }
    }

    // Wait between variants (except the last one)
      if (i < selectedVariants.length - 1) {
        console.log(`  Waiting ${VARIANT_INTERVAL_MS / 1000}s before next variant...`);
        await new Promise(resolve => setTimeout(resolve, VARIANT_INTERVAL_MS));
      }
    }

    const roundDurationMs = Date.now() - roundStartTime;
    console.log(`\nRound ${round} done! Duration: ${(roundDurationMs / 60000).toFixed(1)} min`);

    // Wait between rounds (except the last one)
    if (round < rounds) {
      const waitMs = dryRun ? 3_000 : ROUND_INTERVAL_MS; // 3s in dry-run, 5min otherwise
      console.log(`\nWaiting ${waitMs / 1000}s before next round (cache cooldown)...\n`);
      await new Promise(resolve => setTimeout(resolve, waitMs));
    }
  }

  console.log("\n" + "=".repeat(60));
  console.log(`ALL ${rounds} ROUNDS COMPLETE!`);
  console.log(`Results saved to: ${RESULTS_FILE}`);
  console.log("=".repeat(60));
}

main().catch(err => {
  console.error("Fatal error:", err);
  process.exit(1);
});
