/**
 * exp-review-thinking.mjs — 诊断 review 子代理慢轮次的对照实验（跑在服务器上，一次性）。
 * 数据（system/problem/33 calls/11 texts）全部从服务端 raw log 现场解析，不硬编码。
 * 用法：把本文件拷到服务器 packages/backend/ 下，再 `npx tsx exp-review-thinking.mjs [small|capped|repro]`
 * （依赖后端 `createModel` 与服务端 raw log，无法在 docs/ 原地运行）。
 */
import fs from "node:fs";
import { streamText, stepCountIs, tool as aiTool } from "ai";
import { z } from "zod";
import { createModel } from "./src/services/llm/llm.js";

const MODE = process.argv[2] || "small";
const TIMEOUT_MS = 8 * 60 * 1000;
const RAW = "/root/project/knowledge_map/data/default/llm-raw-logs/s_20261010_234609_917_0008.log";

// ---------------------------------------------------------------- config ---
const config = JSON.parse(fs.readFileSync("/root/project/knowledge_map/data/default/config.json", "utf8"));
let entry = null;
let entryName = "";
for (const [name, c] of Object.entries(config.llms || {})) {
  if ((c.model || "").includes("v4.1-flash") && (c.base_url || "").includes("opencode.ai/zen/go")) {
    entry = c;
    entryName = name;
    break;
  }
}
if (!entry) {
  console.error("FATAL: v4.1-flash entry not found");
  process.exit(2);
}
console.log(`[cfg] entry=${entryName} model=${entry.model} max_tokens=${entry.max_tokens ?? "(unset→100000)"} thinking=${entry.thinking_mode ?? "(unset→auto)"}`);

// ------------------------------------------------------- html + 工具复刻 ---
const htmlContent = fs.readFileSync(
  "/root/project/knowledge_map/data/default/nodes/profession-dns-intro/profession-dns-intro.html",
  "utf8",
);
function splitLines(content) {
  if (content === "") return [];
  if (content.endsWith("\n")) return content.split("\n").slice(0, -1);
  return content.split("\n");
}
const fmtLine = (n, t) => `${String(n).padStart(4)}: ${t}`;
function searchInHtml(html, query, opts = {}) {
  if (query === "") return { matches: [], totalMatches: 0, truncated: false };
  const contextLines = opts.contextLines ?? 5;
  const caseSensitive = opts.caseSensitive ?? false;
  const maxMatches = opts.maxMatches ?? 10;
  const lines = splitLines(html);
  const nums = [];
  for (let i = 0; i < lines.length; i++) {
    const hay = caseSensitive ? lines[i] : lines[i].toLowerCase();
    const ndl = caseSensitive ? query : query.toLowerCase();
    if (hay.includes(ndl)) nums.push(i + 1);
  }
  if (nums.length === 0) return { matches: [], totalMatches: 0, truncated: false };
  const truncated = nums.length > maxMatches;
  const wins = [];
  for (const ln of nums.slice(0, maxMatches)) {
    const s = Math.max(1, ln - contextLines);
    const e = Math.min(lines.length, ln + contextLines);
    const last = wins[wins.length - 1];
    if (last && s <= last.end + 1) last.end = Math.max(last.end, e);
    else wins.push({ start: s, end: e });
  }
  const matches = wins.map(({ start, end }) => {
    const ctx = [];
    for (let ln = start; ln <= end; ln++) ctx.push(fmtLine(ln, lines[ln - 1]));
    return { line: start, endLine: end, context: ctx.join("\n") };
  });
  return { matches, totalMatches: nums.length, truncated };
}
function readHtmlRange(html, startLine, endLine) {
  const lines = splitLines(html);
  const total = lines.length;
  const cs = Math.max(1, startLine);
  const ce = Math.min(total, endLine);
  if (cs > ce || total === 0) return { lines: "", startLine: cs, endLine: ce, totalLines: total, truncated: false };
  const effMax = Math.min(150, 200);
  const trunc = ce - cs + 1 > effMax;
  const ae = trunc ? cs + effMax - 1 : ce;
  const parts = [];
  for (let ln = cs; ln <= ae; ln++) parts.push(fmtLine(ln, lines[ln - 1]));
  return { lines: parts.join("\n"), startLine: cs, endLine: ae, totalLines: total, truncated: trunc };
}
function execSearch(args) {
  const r = searchInHtml(htmlContent, args.query, {
    contextLines: args.context_lines,
    caseSensitive: args.case_sensitive,
    maxMatches: args.max_matches,
  });
  if (r.totalMatches === 0) return `未找到匹配「${args.query}」的代码`;
  const s = r.matches.map((m) => `Match (line ${m.line}-${m.endLine}):\n${m.context}`).join("\n\n");
  return s + (r.truncated ? `\n\n[结果已截断：共${r.totalMatches}个匹配，显示前${r.matches.length}个]` : "");
}
function execRead(args) {
  const r = readHtmlRange(htmlContent, args.start_line, args.end_line);
  return `Lines ${r.startLine}-${r.endLine} (total: ${r.totalLines})${r.truncated ? " [已截断至200行]" : ""}:\n${r.lines}`;
}

// ------------------------------------------------------- raw log 现场解析 ---
const rawLines = fs.readFileSync(RAW, "utf8").split("\n");
const subStart = rawLines.findIndex((l) => l.includes("SUBAGENT_REVIEW"));
if (subStart < 0) {
  console.error("FATAL: SUBAGENT_REVIEW block not found");
  process.exit(2);
}
// SYSTEM: "▶ SYSTEM PROMPT (2610 chars)" 后、分隔线后，到 "▶ MESSAGES"
const sysHead = rawLines.findIndex((l, i) => i > subStart && l.includes("▶ SYSTEM PROMPT"));
const msgHead = rawLines.findIndex((l, i) => i > sysHead && l.includes("▶ MESSAGES"));
const SYSTEM = rawLines
  .slice(sysHead + 2, msgHead)
  .join("\n")
  .trim();
// PROBLEM: "[USER] " 到 "▶ RESPONSE"
const userIdx = rawLines.findIndex((l, i) => i > msgHead && l.startsWith("[USER] "));
const respIdx = rawLines.findIndex((l, i) => i > userIdx && l.includes("▶ RESPONSE"));
const PROBLEM = rawLines
  .slice(userIdx, respIdx)
  .join("\n")
  .replace(/^\[USER\] /, "")
  .trim();
// TEXTS: "[TEXT]" 后连续非空行（注意：11 句全在一行里，用句首拆分）
const textIdx = rawLines.findIndex((l, i) => i > respIdx && l.trim() === "[TEXT]");
const TEXTS_RAW = [];
for (let i = textIdx + 1; i < rawLines.length; i++) {
  const l = rawLines[i].trim();
  if (l === "" || l.startsWith("[") || l.startsWith("▶") || l.startsWith("═")) break;
  TEXTS_RAW.push(rawLines[i]);
}
const TEXTS = TEXTS_RAW.join("")
  .split(/(?=I'll |Let me )/)
  .map((s) => s.trim())
  .filter(Boolean);
// CALLS: "[TOOL CALLS] (33 calls)" 后，"N. tool (id)" + JSON 大括号配平
const callsIdx = rawLines.findIndex((l, i) => i > respIdx && l.includes("[TOOL CALLS]"));
const CALLS = [];
for (let i = callsIdx + 1; i < rawLines.length; i++) {
  const t = rawLines[i].trim();
  // 子代理块结束（[USAGE] / ═══ / ▶）：后面是主代理第三轮的 5 个 call，不能收
  if (t.startsWith("[") || t.startsWith("═") || t.startsWith("▶")) break;
  const m = rawLines[i].match(/^\s*\d+\.\s+(\S+)\s+\(([^)]+)\)\s*$/);
  if (!m) continue;
  const [, tool, id] = m;
  let depth = 0;
  let jsonText = "";
  let started = false;
  for (let j = i + 1; j < rawLines.length; j++) {
    for (const ch of rawLines[j]) {
      if (ch === "{") {
        depth++;
        started = true;
      }
      if (started) jsonText += ch;
      if (ch === "}") {
        depth--;
        if (depth === 0) break;
      }
    }
    if (started && depth === 0) {
      i = j;
      break;
    }
    if (started) jsonText += "\n";
  }
  CALLS.push({ id, tool, args: JSON.parse(jsonText) });
}
console.log(`[parse] system=${SYSTEM.length} problem=${PROBLEM.length} texts=${TEXTS.length} calls=${CALLS.length}`);
if (TEXTS.length !== 11 || CALLS.length !== 33) {
  console.error("FATAL: parse mismatch, refusing to run");
  process.exit(2);
}
// 轮次切分（按 trace 时间戳簇）：[2,1,2,2,4,4,4,4,4,2,4]
const ROUND_SIZES = [2, 1, 2, 2, 4, 4, 4, 4, 4, 2, 4];
const ROUNDS = [];
{
  let k = 0;
  for (let r = 0; r < 11; r++) {
    const calls = CALLS.slice(k, k + ROUND_SIZES[r]).map((c) => ({
      ...c,
      output: c.tool === "search_html" ? execSearch(c.args) : execRead(c.args),
    }));
    k += ROUND_SIZES[r];
    ROUNDS.push({ text: TEXTS[r], calls });
  }
}
let cum = SYSTEM.length + PROBLEM.length;
ROUNDS.forEach((r, i) => {
  cum += r.text.length + r.calls.reduce((a, c) => a + JSON.stringify(c.args).length + c.output.length, 0);
  console.log(`[size] after round ${i}: ~${cum} chars (ref step11 input=40624tok)`);
});

// ---------------------------------------------------------------- 实验执行 --
const tools = {
  search_html: aiTool({
    description: "搜索 HTML 中的文本/代码片段，返回匹配行及上下文（含行号）",
    inputSchema: z.object({
      query: z.string(),
      context_lines: z.number().optional(),
      case_sensitive: z.boolean().optional(),
      max_matches: z.number().optional(),
    }),
    execute: async () => "probe-stub",
  }),
  read_html_range: aiTool({
    description: "读取指定行号范围的 HTML 代码（最多200行）",
    inputSchema: z.object({ start_line: z.number(), end_line: z.number() }),
    execute: async () => "probe-stub",
  }),
  edit_html: aiTool({
    description: "精确替换代码片段",
    inputSchema: z.object({ old_string: z.string(), new_string: z.string() }),
    execute: async () => "probe-stub",
  }),
};
function buildMessages(roundCount) {
  const msgs = [{ role: "user", content: PROBLEM }];
  for (let i = 0; i < roundCount; i++) {
    const r = ROUNDS[i];
    msgs.push({
      role: "assistant",
      content: [
        { type: "text", text: r.text },
        ...r.calls.map((c) => ({ type: "tool-call", toolCallId: c.id, toolName: c.tool, input: c.args })),
      ],
    });
    msgs.push({
      role: "tool",
      content: r.calls.map((c) => ({
        type: "tool-result",
        toolCallId: c.id,
        toolName: c.tool,
        output: { type: "text", value: c.output },
      })),
    });
  }
  return msgs;
}
async function probe(name, roundCount, maxOutputTokens) {
  const messages = buildMessages(roundCount);
  const model = createModel(entry);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error("probe-timeout-8min")), TIMEOUT_MS);
  const t0 = Date.now();
  let firstPartAt = null;
  const partTypes = {};
  let textLen = 0;
  console.log(`[run] ${name}: rounds=${roundCount} maxOut=${maxOutputTokens} ...`);
  try {
    const result = streamText({
      model,
      system: SYSTEM,
      messages,
      tools,
      stopWhen: stepCountIs(1),
      maxOutputTokens,
      abortSignal: ctrl.signal,
    });
    for await (const part of result.fullStream) {
      if (firstPartAt === null) firstPartAt = Date.now() - t0;
      partTypes[part.type] = (partTypes[part.type] || 0) + 1;
      if (part.type === "text-delta") textLen += (part.text || "").length;
    }
    const usage = await result.usage;
    const finish = await result.finishReason;
    console.log(
      `[done] ${name}: TTFT=${firstPartAt}ms total=${Date.now() - t0}ms parts=${JSON.stringify(partTypes)} textLen=${textLen} finish=${finish} usage=${JSON.stringify(usage)}`,
    );
  } catch (e) {
    console.log(
      `[abort] ${name}: after=${Date.now() - t0}ms TTFT=${firstPartAt} parts=${JSON.stringify(partTypes)} err=${String(e && e.message ? e.message : e)}`,
    );
  } finally {
    clearTimeout(timer);
  }
}
if (MODE === "small") await probe("small/100k", 0, 100000);
else if (MODE === "capped") await probe("capped/4k", 11, 4096);
else if (MODE === "repro") await probe("repro/100k", 11, 100000);
else {
  console.error("FATAL: usage: exp-think-tmp.mjs [small|capped|repro]");
  process.exit(2);
}
console.log("[all-done]");
