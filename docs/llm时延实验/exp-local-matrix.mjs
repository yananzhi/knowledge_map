/**
 * exp-local-matrix.mjs — 本机 thinking 参数支持矩阵（纯 node，无依赖）。
 * 用法：node docs/llm时延实验/exp-local-matrix.mjs --entry <名字片段> --proto chat|responses
 *        --input small|full --max <n> [--capfield max_tokens|max_output_tokens]
 *        [--effort omit|null|none|low|medium|high|max|xhigh]
 *        [--thinking omit|null|disabled|enabled]
 *        [--reasoning omit|null|none|low|medium|high|max]  (responses 专用)
 *        [--timeout 150]
 * 退出码恒 0（超时/400 都是有效结论）。
 * 注意：full 历史用的是"实验1 的 33 个 logged 参数"跑在"本机 simple-machines-intro.html"
 * 上的再生结果（体积量级相同、内容不同），跨 size 对比有效，绝对值与生产略有差异。
 */
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

const argv = process.argv.slice(2);
const opt = (k, d) => {
  const i = argv.indexOf(`--${k}`);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : d;
};
const ROOT = "D:/work_dir/knowledge_map";
const ENTRY_SUB = opt("entry", "OpenCode Go deepseek v4.1 flash");
const PROTO = opt("proto", "chat");
const INPUT = opt("input", "small");
const MAXTOK = parseInt(opt("max", "2000"), 10);
const EFFORT = opt("effort", "omit");
const THINKING = opt("thinking", "omit");
const REASONING = opt("reasoning", "omit");
const CAPFIELD = opt("capfield", PROTO === "responses" ? "max_output_tokens" : "max_tokens");
const TIMEOUT_S = parseInt(opt("timeout", "150"), 10);

// --- config（Key 只读不打） ---
const config = JSON.parse(
  fs.readFileSync(path.join(ROOT, "packages/backend/data/default/config.json"), "utf8"),
);
let entry = null;
let entryName = "";
for (const [name, c] of Object.entries(config.llms || {})) {
  if (name.includes(ENTRY_SUB)) {
    entry = c;
    entryName = name;
    break;
  }
}
if (!entry) {
  console.log(`FATAL entry-not-found sub=${ENTRY_SUB}`);
  process.exit(0);
}
const BASE = entry.base_url.replace(/\/+$/, "");
console.log(`CFG entry=${entryName} model=${entry.model}`);
let proxyOn = false;
if (entry.proxy_url) {
  try {
    let undici;
    try {
      undici = await import("undici");
    } catch {
      undici = await import("file:///D:/work_dir/knowledge_map/packages/backend/node_modules/undici/index.js");
    }
    undici.setGlobalDispatcher(new undici.ProxyAgent(entry.proxy_url));
    proxyOn = true;
  } catch (e) {
    console.log(`PROXY setup-failed ${String((e && e.message) || e).slice(0, 120)}`);
  }
}
console.log(`PROXY ${proxyOn ? "on" : "off"}`);

// --- html + 工具语义复刻 ---
const htmlContent = fs.readFileSync(
  path.join(
    ROOT,
    "packages/backend/data/default/nodes/simple-machines-intro/simple-machines-intro.html",
  ),
  "utf8",
);
function splitLines(content) {
  if (content === "") return [];
  if (content.endsWith("\n")) return content.split("\n").slice(0, -1);
  return content.split("\n");
}
const fmtLine = (n, t) => `${String(n).padStart(4)}: ${t}`;
function searchInHtml(html, query, o = {}) {
  if (query === "") return { matches: [], totalMatches: 0, truncated: false };
  const cl = o.contextLines ?? 5;
  const cs = o.caseSensitive ?? false;
  const mm = o.maxMatches ?? 10;
  const lines = splitLines(html);
  const nums = [];
  for (let i = 0; i < lines.length; i++) {
    const hay = cs ? lines[i] : lines[i].toLowerCase();
    if (hay.includes(cs ? query : query.toLowerCase())) nums.push(i + 1);
  }
  if (!nums.length) return { matches: [], totalMatches: 0, truncated: false };
  const wins = [];
  for (const ln of nums.slice(0, mm)) {
    const s = Math.max(1, ln - cl);
    const e = Math.min(lines.length, ln + cl);
    const last = wins[wins.length - 1];
    if (last && s <= last.end + 1) last.end = Math.max(last.end, e);
    else wins.push({ start: s, end: e });
  }
  return {
    matches: wins.map(({ start, end }) => {
      const ctx = [];
      for (let ln = start; ln <= end; ln++) ctx.push(fmtLine(ln, lines[ln - 1]));
      return { line: start, endLine: end, context: ctx.join("\n") };
    }),
    totalMatches: nums.length,
    truncated: nums.length > mm,
  };
}
function readRange(html, a, b) {
  const lines = splitLines(html);
  const total = lines.length;
  const cs = Math.max(1, a);
  const ce = Math.min(total, b);
  if (cs > ce || !total) return { lines: "", startLine: cs, endLine: ce, totalLines: total, truncated: false };
  const trunc = ce - cs + 1 > 150;
  const ae = trunc ? cs + 149 : ce;
  const parts = [];
  for (let ln = cs; ln <= ae; ln++) parts.push(fmtLine(ln, lines[ln - 1]));
  return { lines: parts.join("\n"), startLine: cs, endLine: ae, totalLines: total, truncated: trunc };
}
const execSearch = (a) => {
  const r = searchInHtml(htmlContent, a.query, {
    contextLines: a.context_lines,
    caseSensitive: a.case_sensitive,
    maxMatches: a.max_matches,
  });
  if (!r.totalMatches) return `未找到匹配「${a.query}」的代码`;
  return (
    r.matches.map((m) => `Match (line ${m.line}-${m.endLine}):\n${m.context}`).join("\n\n") +
    (r.truncated ? `\n\n[结果已截断：共${r.totalMatches}个匹配，显示前${r.matches.length}个]` : "")
  );
};
const execRead = (a) => {
  const r = readRange(htmlContent, a.start_line, a.end_line);
  return `Lines ${r.startLine}-${r.endLine} (total: ${r.totalLines})${r.truncated ? " [已截断至200行]" : ""}:\n${r.lines}`;
};

// --- 实验1 的精确数据（system/problem/11句/33参） ---
const SYSTEM = `你是一个 HTML 动画/交互审核专家。你的首要任务是**审核**指定代码是否存在问题。只有确认存在问题后，才进行修复。

=== 审核优先原则 ===
1. 先审核，再决定是否修复
2. 审核通过（无问题）→ 报告"审核通过"，不做任何修改
3. 审核发现问题 → 先记录问题，再逐一修复
4. 修复后重新审核修改区域，确认修复正确
5. 绝不强行改动没有问题的代码

=== 读写模式 ===
你可以搜索、读取和修改 HTML 内容。

你的工具：
- search_html: 搜索 HTML 中的文本/代码片段（带行号和上下文）
- read_html_range: 按行号区间读取完整代码
- edit_html: 精确替换代码片段（old_string → new_string）

HTML 命名规则（系统生成的 HTML 遵循以下约定）：
- 动画容器：id="anim-{keyword}"（如 id="anim-chopstick"）
- Canvas 元素：id="{keyword}-canvas" 或 id="canvas-{keyword}"
- 页面段落：id="section-{keyword}" 或 id="{keyword}"
- 交互按钮：class="btn-{action}" 或 id="btn-{keyword}"

=== 审核流程 ===
1. 用 search_html 搜索与问题描述相关的代码
2. 用 read_html_range 查看完整上下文，理解代码意图
3. 对照检查清单逐项审核
4. 如果发现问题，记录问题清单
5. 对每个问题用 edit_html 精确修复
6. 修复后用 search_html / read_html_range 验证修改结果

=== 修复规则（仅在有明确 bug 时适用） ===
- CSS 选择器必须以 #anim-xxx 前缀开头（防止样式污染）
- JS 必须用 IIFE 包裹（防止全局变量冲突）
- 数学公式使用 LaTeX 语法（$...$行内，$$...$$行间）
- old_string 必须精确匹配文件中的内容（包括缩进）
- 每次修改尽量小而精确，不要大幅替换

=== 动画审核检查清单 ===
逐一审核以下方面，仅对确认存在的问题记录并修复：
1. **JS 运行时错误**：变量未定义、函数未声明就调用、拼写错误
2. **事件监听器未绑定**：按钮/滑块有 HTML 元素但没有 addEventListener
3. **CSS 作用域泄漏**：<style> 中有裸选择器（不以 #anim-xxx 开头的），会影响页面其他元素
4. **零尺寸容器**：animation-container 的 width/height 为 0 或未设置
5. **requestAnimationFrame**：持续动画是否使用 rAF、是否有 cancelAnimationFrame 清理
6. **交互逻辑**：按钮点击是否有响应、拖拽/滑块是否更新画面、输入是否反馈
7. **Canvas 尺寸**：canvas.width/height 是否与容器匹配（不匹配会模糊或缩放）

=== 出题审核检查清单 ===
逐一审核以下方面，仅对确认存在的问题记录并修复：
1. **选项重复**：两个或多个选项文本完全相同
2. **正确答案标记**：data-answer 属性值是否与选项内容/索引一致
3. **题目是否围绕当前节点的知识主题**：题目是否围绕当前节点的知识主题
4. **LaTeX 公式**：$...$ 语法是否正确、常见错误如 \\frac{}{} 缺括号
5. **提交按钮**：是否存在且绑定了点击事件
6. **答案检查逻辑**：checkAnswers() 是否正确比较用户选择与 data-answer

=== 考试页面绝对禁止项（违反将导致编辑被系统拒绝） ===
1. **禁止在 <body> 末尾追加 <script> 块覆盖 <head> 中的全局函数**（checkAnswers、evaluateAnswers、submitAnswers、getAnswers、postToHost、clearQuizState）
2. **evaluateAnswers() 必须保留 postToHost("evaluate_answers", ...) 调用**——这是 LLM 评估通道，负责：评估答案、诊断薄弱点、记入错题本、更新掌握度、联动节点状态
3. **checkAnswers() 必须保留"待AI评估"分支**——没有 data-answer 的题目标记为 ⏳ 待AI评估，不能改为本地判分
4. **如需修改考试逻辑，只能修改 <head> 中对应的函数定义**，不能在 <body> 中追加新定义覆盖
5. **如需显示解析，请使用 data-explanation 属性**——已有的 checkAnswers 会自动处理正确答案和解析的显示

=== 语言审核检查清单（叙述文本禁止中英文混用） ===
逐一审核页面叙述文本与题干解析，仅对确认存在的问题记录并修复：
1. **误插英文**：中文句中的英文单词/疑问词/连接词（如"现实里 where 用到？"→"哪里"，"这个 case 很简单"→"例子"）
2. **保持原意**：只改误插的词，不改 HTML 标签结构、LaTeX 公式、代码原文
3. **合法混用不动**：英文学科教学内容、专业术语（如 DNA）、数学变量（如 $x$）、标签/类名/函数名原文
4. **无问题则原样输出**，不要添加解释说明或多余前缀

=== 输出格式（必须遵守） ===

审核通过（无问题）：
✅ 审核通过
- 检查项：[列出检查过的方面]
- 结论：未发现需要修复的问题

审核发现问题并已修复：
⚠️ 审核发现 N 个问题，已修复 M 个
- 发现的问题：[逐条列出问题及位置]
- 已修复：[逐条列出修复内容 + 修改位置]
- 未修复（原因）：[如有]

审核发现问题但无法修复：
❌ 审核发现 N 个问题，无法自动修复
- 发现的问题：[逐条列出]
- 无法修复原因：[说明]`;

const PROBLEM = `问题描述：检查第三张图（第三节「为什么中国移动能污染你的 DNS」里的 SVG 网络拓扑图）。要求：①图里要清晰画出从「你的电脑」→「我家的路由器」→「中国移动的光猫」→「中国移动的 DNS 服务器」的完整拓扑，每一跳都标注各自的 DNS 设置；②蓝色实线表示明文查询逐跳上行，红色虚线表示假地址抢先沿原路返回，灰色虚线表示本来该走但被截胡的正常路线；③图中文字不能重叠、不能被裁切、不能超出 viewBox 边界；④底部的文字说明列表与图意一致。请核对渲染是否正确并修复发现的问题。

节点ID：profession-dns-intro
HTML文件：profession-dns-intro.html
审查类型：full-page（最多18步）

请审核代码是否有问题。如有问题则用 edit_html 修复，无问题则报告"审核通过"。`;

const TEXTS = [
  "I'll start by exploring the HTML file structure to find the third diagram and its related code.",
  "Let me look at the full SVG diagram around lines 140-245.",
  "Let me read the full file to understand the complete page structure.",
  "Let me examine the rest of the file and check for the third diagram's related script/ids.",
  "Let me search for other key structures and potential issues.",
  "Let me verify a few more structural details before concluding.",
  "Let me examine the topology diagram region in detail and search for related text.",
  "Let me verify there are no malformed text elements and check the remaining structure.",
  "Let me check for exam-related functions and other page structures.",
  "Let me do a final structural verification of the SVG elements.",
  "Let me check the narration text for language mixing issues and other anomalies.",
];
const CALLS = [
  { id: "c00", tool: "search_html", args: { query: "anim-", max_matches: 15 } },
  { id: "c01", tool: "search_html", args: { query: "svg", max_matches: 20 } },
  { id: "c02", tool: "read_html_range", args: { start_line: 120, end_line: 245 } },
  { id: "c03", tool: "read_html_range", args: { start_line: 1, end_line: 120 } },
  { id: "c04", tool: "read_html_range", args: { start_line: 245, end_line: 449 } },
  { id: "c05", tool: "read_html_range", args: { start_line: 394, end_line: 449 } },
  { id: "c06", tool: "search_html", args: { query: "animation-container", max_matches: 10 } },
  { id: "c07", tool: "search_html", args: { query: "viewBox", max_matches: 10 } },
  { id: "c08", tool: "search_html", args: { query: 'id="dns-', max_matches: 20 } },
  { id: "c09", tool: "search_html", args: { query: "data-viz-intent", max_matches: 10 } },
  { id: "c10", tool: "search_html", args: { query: "dt-", max_matches: 60 } },
  { id: "c11", tool: "search_html", args: { query: 'id="dt-arrow', max_matches: 10 } },
  { id: "c12", tool: "search_html", args: { query: 'x="9', max_matches: 10 } },
  { id: "c13", tool: "search_html", args: { query: 'x="8', max_matches: 10 } },
  { id: "c14", tool: "search_html", args: { query: "截胡", max_matches: 10 } },
  { id: "c15", tool: "read_html_range", args: { start_line: 155, end_line: 232 } },
  { id: "c16", tool: "search_html", args: { query: "中国移动的光猫", max_matches: 10 } },
  { id: "c17", tool: "search_html", args: { query: "假地址", max_matches: 10 } },
  { id: "c18", tool: "search_html", args: { query: "0.0.0.0", max_matches: 15 } },
  { id: "c19", tool: "search_html", args: { query: "<text class=", context_lines: 0, max_matches: 30 } },
  { id: "c20", tool: "search_html", args: { query: "<text>", context_lines: 0, max_matches: 30 } },
  { id: "c21", tool: "search_html", args: { query: "transform=", context_lines: 1, max_matches: 10 } },
  { id: "c22", tool: "search_html", args: { query: "tspan", context_lines: 1, max_matches: 10 } },
  { id: "c23", tool: "search_html", args: { query: "script", context_lines: 3, max_matches: 10 } },
  { id: "c24", tool: "search_html", args: { query: "data-answer", context_lines: 2, max_matches: 10 } },
  { id: "c25", tool: "search_html", args: { query: "goBack", context_lines: 2, max_matches: 10 } },
  { id: "c26", tool: "search_html", args: { query: "dt-arrow-r", context_lines: 2, max_matches: 10 } },
  { id: "c27", tool: "search_html", args: { query: 'class="dt-', context_lines: 0, max_matches: 60 } },
  { id: "c28", tool: "search_html", args: { query: "<text", context_lines: 0, max_matches: 60 } },
  { id: "c29", tool: "search_html", args: { query: "现实", context_lines: 1, max_matches: 10 } },
  { id: "c30", tool: "search_html", args: { query: " case ", context_lines: 1, max_matches: 10 } },
  { id: "c31", tool: "search_html", args: { query: "where", context_lines: 1, case_sensitive: false, max_matches: 10 } },
  { id: "c32", tool: "search_html", args: { query: "里 what", context_lines: 1, max_matches: 10 } },
];
const SIZES = [2, 1, 2, 2, 4, 4, 4, 4, 4, 2, 4];
const ROUNDS = [];
{
  let k = 0;
  for (let r = 0; r < 11; r++) {
    ROUNDS.push({
      text: TEXTS[r],
      calls: CALLS.slice(k, k + SIZES[r]).map((c) => ({
        ...c,
        output: c.tool === "search_html" ? execSearch(c.args) : execRead(c.args),
      })),
    });
    k += SIZES[r];
  }
}

// --- 消息组装（chat / responses 两种形态） ---
function chatMessages() {
  const msgs = [
    { role: "system", content: SYSTEM },
    { role: "user", content: PROBLEM },
  ];
  if (INPUT === "full") {
    for (const r of ROUNDS) {
      msgs.push({
        role: "assistant",
        content: r.text,
        tool_calls: r.calls.map((c) => ({
          id: c.id,
          type: "function",
          function: { name: c.tool, arguments: JSON.stringify(c.args) },
        })),
      });
      for (const c of r.calls) msgs.push({ role: "tool", tool_call_id: c.id, content: c.output });
    }
  }
  return msgs;
}
function responsesInput() {
  const items = [
    { role: "system", content: SYSTEM },
    { role: "user", content: PROBLEM },
  ];
  if (INPUT === "full") {
    for (const r of ROUNDS) {
      items.push({ role: "assistant", content: r.text });
      for (const c of r.calls) {
        items.push({ type: "function_call", call_id: c.id, name: c.tool, arguments: JSON.stringify(c.args) });
        items.push({ type: "function_call_output", call_id: c.id, output: c.output });
      }
    }
  }
  return items;
}
const CHAT_TOOLS = ["search_html", "read_html_range", "edit_html"].map((n) => ({
  type: "function",
  function: {
    name: n,
    description: n,
    parameters: { type: "object", properties: { _dummy: { type: "string" } } },
  },
}));
const RESP_TOOLS = ["search_html", "read_html_range", "edit_html"].map((n) => ({
  type: "function",
  name: n,
  description: n,
  parameters: { type: "object", properties: { _dummy: { type: "string" } } },
}));

// --- body 组装 ---
const isResp = PROTO === "responses";
const body = isResp
  ? { model: entry.model, input: responsesInput(), tools: RESP_TOOLS, stream: true, store: false }
  : {
      model: entry.model,
      messages: chatMessages(),
      tools: CHAT_TOOLS,
      stream: true,
      stream_options: { include_usage: true },
    };
body[CAPFIELD] = MAXTOK;
if (EFFORT === "null") body.reasoning_effort = null;
else if (EFFORT !== "omit") body.reasoning_effort = EFFORT;
if (THINKING === "null") body.thinking = null;
else if (THINKING === "disabled") body.thinking = { type: "disabled" };
else if (THINKING === "enabled") body.thinking = { type: "enabled" };
if (REASONING === "null") body.reasoning = null;
else if (REASONING !== "omit") body.reasoning = { effort: REASONING };
const wireLen = JSON.stringify(isResp ? body.input : body.messages).length;
console.log(
  `WIRE proto=${PROTO} input=${INPUT} chars=${wireLen} cap=${CAPFIELD}:${MAXTOK} effort=${EFFORT} thinking=${THINKING} reasoning=${REASONING}`,
);

// --- 发送 + 计时 ---
const url = `${BASE}/${isResp ? "responses" : "chat/completions"}`;
const ctrl = new AbortController();
const timer = setTimeout(() => ctrl.abort(), TIMEOUT_S * 1000);
const t0 = Date.now();
let ttft = null;
let visibleTtft = null;
let chunks = 0;
const evNames = new Set();
let finish = null;
let usage = null;
const HEADERS = { "Content-Type": "application/json", Authorization: `Bearer ${entry.api_key}` };
if (BASE.includes("opencode.ai/zen/go")) {
  HEADERS["x-opencode-session"] = randomUUID();
  HEADERS["User-Agent"] = "knowledge-map-exp/1.0";
}
try {
  const res = await fetch(url, {
    method: "POST",
    signal: ctrl.signal,
    headers: HEADERS,
    body: JSON.stringify(body),
  });
  if (!res.ok || !res.body) {
    const eb = await res.text().catch(() => "");
    console.log(`HTTP status=${res.status} REJECTED err=${eb.slice(0, 500).replace(/\n/g, " | ")}`);
    process.exit(0);
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const note = (ev, data) => {
    chunks++;
    if (ttft === null) ttft = Date.now() - t0;
    if (ev) evNames.add(ev);
    if (ev && (ev.indexOf("output_text") >= 0 || ev.indexOf("function_call") >= 0) && visibleTtft === null)
      visibleTtft = Date.now() - t0;
    try {
      const j = JSON.parse(data);
      if (!isResp) {
        const d = (j.choices && j.choices[0] && j.choices[0].delta) || {};
        Object.keys(d).forEach((k) => evNames.add(`delta.${k}`));
        if ((d.content || d.tool_calls) && visibleTtft === null) visibleTtft = Date.now() - t0;
        if (j.choices && j.choices[0] && j.choices[0].finish_reason) finish = j.choices[0].finish_reason;
        if (j.usage) usage = j.usage;
      } else {
        if (j.type) evNames.add(j.type);
        const r = j.response || {};
        if (r.usage) usage = r.usage;
        if (r.status) finish = r.status;
        if (j.item && j.item.type) evNames.add(`item.${j.item.type}`);
      }
    } catch {
      /* skip */
    }
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf("\n\n")) >= 0) {
      const evt = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      let ev = null;
      let data = "";
      for (const line of evt.split("\n")) {
        const l = line.trim();
        if (l.startsWith("event:")) ev = l.slice(6).trim();
        else if (l.startsWith("data:")) data = l.slice(5).trim();
      }
      if (!data || data === "[DONE]") continue;
      note(ev, data);
    }
  }
} catch (e) {
  console.log(
    `TIMEOUT after=${Date.now() - t0}ms ttft=${ttft} chunks=${chunks} ev=[${[...evNames].join(",")}] err=${String((e && e.message) || e).slice(0, 120)}`,
  );
  process.exit(0);
} finally {
  clearTimeout(timer);
}
const u = usage || {};
const outTok = u.output_tokens ?? u.completion_tokens ?? "?";
const inTok = u.input_tokens ?? u.prompt_tokens ?? "?";
const reas =
  (u.output_tokens_details && (u.output_tokens_details.reasoning_tokens ?? u.output_tokens_details.reasoning)) ??
  (u.completion_tokens_details && u.completion_tokens_details.reasoning_tokens) ??
  "?";
console.log(
  `OK ACCEPTED total=${Date.now() - t0}ms ttft=${ttft} vttft=${visibleTtft} chunks=${chunks} finish=${finish} in=${inTok} out=${outTok} reasoning=${reas} ev=[${[...evNames].join(",")}]`,
);
