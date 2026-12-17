/**
 * 实验：介绍页面 HTML 生成质量
 *
 * 目的：验证 LLM 能否一次性生成包含互动可视化、现实联系、前置概念、反直觉等板块的充实介绍页
 *
 * 方案 A（当前方式）：一次性把完整介绍页需求发给 LLM，生成整个 HTML
 *
 * 运行方式：
 *   cd packages/backend
 *
 *   # GLM-5.1
 *   LLM_PROTOCOL=anthropic LLM_PROVIDER=huolilink LLM_MODEL=GLM-5.1 \
 *     LLM_API_KEY=sk-xxx LLM_BASE_URL=https://www.huolilink.com \
 *     npx tsx src/test-real/50-intro-html-experiment.test.ts
 *
 *   # deepseek-v4-flash
 *   LLM_PROTOCOL=openai LLM_PROVIDER=deepseek LLM_MODEL=deepseek-v4-flash \
 *     LLM_API_KEY=sk-xxx LLM_BASE_URL=https://api.deepseek.com \
 *     npx tsx src/test-real/50-intro-html-experiment.test.ts
 *
 *   # deepseek-pro (uses anthropic protocol per config)
 *   LLM_PROTOCOL=anthropic LLM_PROVIDER=deepseek LLM_MODEL=deepseek-v4-pro \
 *     LLM_API_KEY=sk-xxx LLM_BASE_URL=https://api.deepseek.com/anthropic \
 *     npx tsx src/test-real/50-intro-html-experiment.test.ts
 *
 * 输出：HTML 文件写入 data-test/intro-experiment/ 目录，文件名包含模型名
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import dotenv from "dotenv";
import { generateText } from "ai";
import { createModel, type LLMConfig } from "../services/llm/llm.js";
import { getDirname } from "../test-cases/_runner/path-helpers.js";

const __dirname = getDirname(import.meta.url);
const monorepoRoot = path.resolve(__dirname, "../../..");
dotenv.config({ path: path.join(monorepoRoot, ".env") });

const OUTPUT_DIR = path.join(process.cwd(), "data-test", "intro-experiment");

const KNOWLEDGE_POINT = "光的反射";
const KNOWLEDGE_DESC = `光的反射是光学的基本定律。光射到物体表面时，有一部分光会被反射回来。
核心概念包括：入射光线、反射光线、法线、入射角、反射角。
反射定律：入射光线、反射光线和法线在同一平面内；入射角等于反射角。
光的反射分为镜面反射和漫反射两种。
生活中常见的例子：镜子成像、水面倒影、月球反射太阳光。`;

function resolveLLMConfig(): LLMConfig & { slug: string } {
  dotenv.config({ path: path.join(monorepoRoot, ".env") });

  // Try loading from runtime config (data/default/config.json) first
  const runtimeConfigPath = path.join(__dirname, "..", "..", "data", "default", "config.json");
  let runtimeConfig: any = null;
  try {
    runtimeConfig = JSON.parse(fse.readFileSync(runtimeConfigPath, "utf-8"));
  } catch { /* no runtime config */ }

  // Build a lookup map of named configs
  const namedConfigs: Record<string, any> = runtimeConfig?.llms || {};

  // Allow LLM_CONFIG_NAME env var to select a named config from runtime config
  const configName = process.env.LLM_CONFIG_NAME;
  if (configName && namedConfigs[configName]) {
    const nc = namedConfigs[configName];
    const slug = (nc.model || configName).toLowerCase().replace(/[^a-z0-9]/g, "-");

    // Use the protocol from runtime config as-is.
    // GLM via huolilink works better with Anthropic protocol (reasoning_content stays in thinking block,
    // content field gets actual output). Deepseek works with both but Anthropic is fine.
    const protocol = nc.protocol || "anthropic";
    const baseUrl = nc.base_url || "";

    return {
      protocol: protocol as "openai" | "anthropic",
      provider: nc.provider || "unknown",
      model: nc.model || configName,
      api_key: nc.api_key || "",
      base_url: baseUrl,
      slug,
    };
  }

  // Fallback: use individual env vars
  const apiKey = process.env.LLM_API_KEY || "";
  const baseUrl = process.env.LLM_BASE_URL || "";
  const modelName = process.env.LLM_MODEL || "deepseek-chat";
  const protocol = (process.env.LLM_PROTOCOL || "openai") as "openai" | "anthropic";
  const provider = process.env.LLM_PROVIDER || "deepseek";

  if (!apiKey || apiKey.length <= 10) {
    return null;
  }

  const slug = modelName.toLowerCase().replace(/[^a-z0-9]/g, "-");

  return {
    protocol,
    provider,
    model: modelName,
    api_key: apiKey,
    base_url: baseUrl || "https://api.deepseek.com",
    slug,
  };
}

// ─── 方案 A 的提示词（模拟当前 agent 的方式）───

const PROMPT_A = `你是一个面向小学生的AI学习伙伴。请为"${KNOWLEDGE_POINT}"这个知识点创建一个介绍页面。

## 知识点说明
${KNOWLEDGE_DESC}

## HTML 内容规范
- 只需输出完整的 HTML body 片段（从 <h1> 开始），不需要 <html>/<head>/<body>/<script> 标签（框架会自动包裹）
- 用 <h1> 作标题，<h2> 分节，<p> 写正文
- 用 <div class="example"> 包裹示例，<div class="tip"> 包裹小贴士
- 返回按钮：<button class="back-btn" onclick="goBack()">← 返回</button>（页面顶部）
- 数学公式必须使用 LaTeX 语法：行内公式用 $...$ 包裹，行间公式用 $$...$$ 包裹

### 介绍页面内容要求
每个介绍页面**必须**包含以下所有部分，内容要充实详细，不要简短敷衍：

1. **互动可视化**：尽量加入图形界面、动图或可互动的动画来直观展示概念。优先使用纯 CSS 动画（@keyframes）、SVG 图形或简单的内联 JavaScript 交互。注意：动画可能有 bug，在页面上添加反馈提示，告诉用户"如果动画显示异常，可以在聊天框告诉我，我会修复"。使用 CSS 类名：animation-container 包裹动画区域，interactive 标记可互动元素。

2. **现实问题联系**：每个知识点都必须说明它解决现实中的什么问题，或者举出日常生活中人们常见的事物作为例子。把知识与用户能感知的现实场景联系起来。使用 <div class="real-world"> 包裹。

3. **前置概念**：纯理论概念一定有需要先掌握的前置知识，必须列出"学习本节前，你需要先了解："，然后用 <ul class="prerequisites"> 列出。

4. **反直觉之处**：如果知识点存在与日常直觉不符的地方，**必须**用 <div class="counter-intuitive"> 单独列出，并详细解释**为什么**反直觉。

5. **内容要充实**：每个 <h2> 章节下至少要有：一段解释性文字 + 一个 example 或互动元素。总内容长度至少是基础模板的3倍以上。

请直接输出 HTML body 片段，不要输出任何其他内容。`;

describe("Intro HTML Quality Experiment", () => {
  let llmConfig: ReturnType<typeof resolveLLMConfig> | null = null;
  let model: ReturnType<typeof createModel> | null = null;

  before(async () => {
    llmConfig = resolveLLMConfig();
    if (llmConfig) {
      model = createModel(llmConfig);
    }
    await fse.ensureDir(OUTPUT_DIR);
  });

  after(async () => {
    if (!llmConfig) return;
    console.log(`\n实验完成！HTML 文件输出在: ${OUTPUT_DIR}`);
    console.log(`模型: ${llmConfig.model}`);
    console.log(`用浏览器打开对比：`);
    console.log(`  方案A: ${path.join(OUTPUT_DIR, `method-a-${llmConfig.slug}.html`)}`);
  });

  it("方案A：一次性生成完整介绍页面 HTML", async (t) => {
    if (!llmConfig || !model) {
      t.skip("需要真实 LLM 配置（LLM_API_KEY 等环境变量）");
      return;
    }
    const maxT = llmConfig.model.toLowerCase().includes("glm") ? 100000 : 16000;
    console.log("\n=== 方案A：一次性生成 ===");
    console.log(`模型: ${llmConfig.model}, maxOutputTokens: ${maxT}`);

    const result = await generateText({
      model,
      prompt: PROMPT_A,
      maxOutputTokens: maxT,
    });

    const htmlBody = cleanHtmlBody(result.text);
    console.log(`方案A token 使用: input=${result.usage?.inputTokens?.total}, output=${result.usage?.outputTokens?.total}`);

    const fullHtml = wrapHtmlDocument(`方案A - ${KNOWLEDGE_POINT} - ${llmConfig.model}`, htmlBody);
    const outputPath = path.join(OUTPUT_DIR, `method-a-${llmConfig.slug}.html`);
    await fse.writeFile(outputPath, fullHtml, "utf-8");

    console.log(`方案A 输出文件: ${outputPath}`);
    console.log(`方案A body 长度: ${htmlBody.length} 字符`);

    assert.ok(htmlBody.length > 500, "方案A 生成的 HTML 不应该太短");
  });
});

// ─── 辅助函数 ───

function cleanHtmlBody(bodyContent: string): string {
  let cleaned = bodyContent.trim();
  // Remove markdown code fences (```html ... ``` or ``` ... ```)
  const fenceMatch = cleaned.match(/^```(?:html)?\s*\n?([\s\S]*?)\n?\s*```$/);
  if (fenceMatch) {
    cleaned = fenceMatch[1].trim();
  }
  cleaned = cleaned.replace(/^```(?:html)?\s*\n?/, "").replace(/\n?\s*```$/, "");
  return cleaned;
}

function wrapHtmlDocument(title: string, bodyContent: string): string {
  const cleaned = cleanHtmlBody(bodyContent);
  if (cleaned.includes("<!DOCTYPE") || cleaned.includes("<html")) {
    return cleaned;
  }
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>
  <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.css">
  <script defer src="https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.js"></script>
  <script defer src="https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/contrib/auto-render.min.js"
    onload="renderMathInElement(document.body, {delimiters: [{left: '$$', right: '$$', display: true},{left: '$', right: '$', display: false}]});"></script>
  <script>window.MathJax = {tex: {inlineMath: [['$','$']], displayMath: [['$$','$$']]}, startup: {typeset: false}};</script>
  <script async src="https://cdn.jsdelivr.net/npm/mathjax@3/es5/tex-mml-chtml.js"></script>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; max-width: 800px; margin: 0 auto; padding: 20px; line-height: 1.8; color: #333; }
    h1 { color: #4a90d9; border-bottom: 2px solid #4a90d9; padding-bottom: 8px; }
    h2 { margin-top: 24px; }
    .example { background: #f0f8ff; border-left: 4px solid #4a90d9; padding: 12px 16px; margin: 16px 0; border-radius: 4px; }
    .tip { background: #fff8e1; border-left: 4px solid #ff9800; padding: 12px 16px; margin: 16px 0; border-radius: 4px; }
    .back-btn { display: inline-block; padding: 6px 16px; background: #f0f0f0; border: 1px solid #ddd; border-radius: 4px; cursor: pointer; margin-bottom: 16px; font-size: 14px; }
    .back-btn:hover { background: #e0e0e0; }
    .submit-btn { display: inline-block; padding: 8px 24px; background: #4a90d9; color: #fff; border: none; border-radius: 4px; cursor: pointer; font-size: 14px; }
    .submit-btn:hover { background: #3a7bc8; }
    .real-world { background: #e8f5e9; border-left: 4px solid #4caf50; padding: 12px 16px; margin: 16px 0; border-radius: 4px; }
    .counter-intuitive { background: #fce4ec; border-left: 4px solid #e91e63; padding: 12px 16px; margin: 16px 0; border-radius: 4px; }
    .prerequisites { background: #f3e5f5; border-left: 4px solid #9c27b0; padding: 12px 16px; margin: 16px 0; border-radius: 4px; list-style: disc; padding-left: 32px; }
    .animation-container { background: #fafafa; border: 2px dashed #bdbdbd; padding: 16px; margin: 16px 0; border-radius: 8px; text-align: center; position: relative; min-height: 80px; }
    .interactive { cursor: pointer; transition: transform 0.2s ease, box-shadow 0.2s ease; }
    .interactive:hover { transform: scale(1.05); box-shadow: 0 4px 12px rgba(0,0,0,0.15); }
    .feedback-hint { font-size: 0.85em; color: #999; margin-top: 8px; font-style: italic; }
  </style>
  <script>
    function postToHost(action, payload) {
      try { window.parent.postMessage({ action: action, payload: payload, timestamp: Date.now() }, "*"); }
      catch (e) { console.warn("[page] postMessage failed:", e); }
    }
    function goBack() { postToHost("navigate_back", {}); }
    function submitAnswers(answers) { postToHost("submit_answers", { answers: answers }); }
  </script>
</head>
<body>${cleaned}</body>
</html>`;
}

