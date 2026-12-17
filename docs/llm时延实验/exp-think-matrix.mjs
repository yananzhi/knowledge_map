/**
 * exp-think-matrix.mjs — thinking 参数支持矩阵实验（跑在服务器上，纯 node，无依赖）。
 * raw fetch 精确控制线上传输字段，测"支不支持 + 多快"。
 * 用法：node docs/llm时延实验/exp-think-matrix.mjs --entry <名字片段> --input small|full --max <n>
 *        --effort <omit|null|none|low|medium|high|max|xhigh>
 *        --thinking <omit|disabled|enabled> [--capfield max_tokens|max_completion_tokens]
 *        [--timeout 150]
 * 退出码恒 0（超时/400 都是有效结论，打印在输出里）。
 */
import fs from "node:fs";

const argv = process.argv.slice(2);
const opt = (k, d) => {
  const i = argv.indexOf(`--${k}`);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : d;
};
const ENTRY_SUB = opt("entry", "OpenCode Go deepseek");
const INPUT = opt("input", "small");
const MAXTOK = parseInt(opt("max", "2000"), 10);
const EFFORT = opt("effort", "omit");
const THINKING = opt("thinking", "omit");
const CAPFIELD = opt("capfield", "max_tokens");
const TIMEOUT_S = parseInt(opt("timeout", "150"), 10);
const RAW = "/root/project/knowledge_map/data/default/llm-raw-logs/s_20261010_234609_917_0008.log";

// --- config（Key 只读不打） ---
const config = JSON.parse(fs.readFileSync("/root/project/knowledge_map/data/default/config.json", "utf8"));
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
if (entry.proxy_url) console.log("WARN entry-has-proxy direct-fetch-may-fail");
const BASE = entry.base_url.replace(/\/+$/, "");
console.log(`CFG entry=${entryName} model=${entry.model} proto=${entry.protocol || "openai"}`);

// --- html + 工具语义复刻（与实验1同） ---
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

// --- raw log 解析 ---
const rawLines = fs.readFileSync(RAW, "utf8").split("\n");
const subStart = rawLines.findIndex((l) => l.includes("SUBAGENT_REVIEW"));
const sysHead = rawLines.findIndex((l, i) => i > subStart && l.includes("▶ SYSTEM PROMPT"));
const msgHead = rawLines.findIndex((l, i) => i > sysHead && l.includes("▶ MESSAGES"));
const SYSTEM = rawLines
  .slice(sysHead + 2, msgHead)
  .join("\n")
  .trim();
const userIdx = rawLines.findIndex((l, i) => i > msgHead && l.startsWith("[USER] "));
const respIdx = rawLines.findIndex((l, i) => i > userIdx && l.includes("▶ RESPONSE"));
const PROBLEM = rawLines.slice(userIdx, respIdx).join("\n").replace(/^\[USER\] /, "").trim();
const textIdx = rawLines.findIndex((l, i) => i > respIdx && l.trim() === "[TEXT]");
const TRAWS = [];
for (let i = textIdx + 1; i < rawLines.length; i++) {
  const l = rawLines[i].trim();
  if (l === "" || l.startsWith("[") || l.startsWith("▶") || l.startsWith("═")) break;
  TRAWS.push(rawLines[i]);
}
const TEXTS = TRAWS.join("")
  .split(/(?=I'll |Let me )/)
  .map((s) => s.trim())
  .filter(Boolean);
const callsIdx = rawLines.findIndex((l, i) => i > respIdx && l.includes("[TOOL CALLS]"));
const CALLS = [];
for (let i = callsIdx + 1; i < rawLines.length; i++) {
  const t = rawLines[i].trim();
  if (t.startsWith("[") || t.startsWith("═") || t.startsWith("▶")) break;
  const m = rawLines[i].match(/^\s*\d+\.\s+(\S+)\s+\(([^)]+)\)\s*$/);
  if (!m) continue;
  let depth = 0;
  let jt = "";
  let started = false;
  for (let j = i + 1; j < rawLines.length; j++) {
    for (const ch of rawLines[j]) {
      if (ch === "{") {
        depth++;
        started = true;
      }
      if (started) jt += ch;
      if (ch === "}") {
        depth--;
        if (depth === 0) break;
      }
    }
    if (started && depth === 0) {
      i = j;
      break;
    }
    if (started) jt += "\n";
  }
  CALLS.push({ id: m[2], tool: m[1], args: JSON.parse(jt) });
}
if (TEXTS.length !== 11 || CALLS.length !== 33) {
  console.log(`FATAL parse-mismatch texts=${TEXTS.length} calls=${CALLS.length}`);
  process.exit(0);
}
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

// --- OpenAI 消息组装 ---
function buildMessages() {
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
const TOOLS = [
  {
    type: "function",
    function: {
      name: "search_html",
      description: "search html",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string" },
          context_lines: { type: "number" },
          case_sensitive: { type: "boolean" },
          max_matches: { type: "number" },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_html_range",
      description: "read range",
      parameters: {
        type: "object",
        properties: { start_line: { type: "number" }, end_line: { type: "number" } },
        required: ["start_line", "end_line"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "edit_html",
      description: "edit",
      parameters: {
        type: "object",
        properties: { old_string: { type: "string" }, new_string: { type: "string" } },
        required: ["old_string", "new_string"],
      },
    },
  },
];

// --- 单 probe ---
const body = {
  model: entry.model,
  messages: buildMessages(),
  tools: TOOLS,
  stream: true,
  stream_options: { include_usage: true },
  [CAPFIELD]: MAXTOK,
};
if (EFFORT === "null") body.reasoning_effort = null;
else if (EFFORT !== "omit") body.reasoning_effort = EFFORT;
if (THINKING === "disabled") body.thinking = { type: "disabled" };
else if (THINKING === "enabled") body.thinking = { type: "enabled" };
console.log(
  `WIRE input=${INPUT} cap=${CAPFIELD}:${MAXTOK} effort=${EFFORT} thinking=${THINKING} msgChars=${JSON.stringify(body.messages).length}`,
);
const ctrl = new AbortController();
const timer = setTimeout(() => ctrl.abort(), TIMEOUT_S * 1000);
const t0 = Date.now();
let ttft = null;
let chunks = 0;
const deltaKeys = new Set();
let finish = null;
let usage = null;
let timedOut = false;
try {
  const res = await fetch(`${BASE}/chat/completions`, {
    method: "POST",
    signal: ctrl.signal,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${entry.api_key}` },
    body: JSON.stringify(body),
  });
  if (!res.ok || !res.body) {
    const eb = await res.text().catch(() => "");
    console.log(`HTTP status=${res.status} REJECTED err=${eb.slice(0, 400).replace(/\n/g, " | ")}`);
    process.exit(0);
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf("\n\n")) >= 0) {
      const evt = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      for (const line of evt.split("\n")) {
        const l = line.trim();
        if (!l.startsWith("data:")) continue;
        const p = l.slice(5).trim();
        if (p === "[DONE]") continue;
        chunks++;
        if (ttft === null) ttft = Date.now() - t0;
        try {
          const j = JSON.parse(p);
          const d = (j.choices && j.choices[0] && j.choices[0].delta) || {};
          Object.keys(d).forEach((k) => deltaKeys.add(k));
          if (j.choices && j.choices[0] && j.choices[0].finish_reason) finish = j.choices[0].finish_reason;
          if (j.usage) usage = j.usage;
        } catch {
          /* skip */
        }
      }
    }
  }
} catch (e) {
  timedOut = true;
  console.log(`TIMEOUT after=${Date.now() - t0}ms ttft=${ttft} chunks=${chunks} err=${String((e && e.message) || e).slice(0, 120)}`);
  process.exit(0);
} finally {
  clearTimeout(timer);
}
const u = usage || {};
console.log(
  `OK status=200 ACCEPTED total=${Date.now() - t0}ms ttft=${ttft} chunks=${chunks} finish=${finish} ` +
    `in=${u.prompt_tokens ?? "?"} out=${u.completion_tokens ?? "?"} reasoning=${(u.completion_tokens_details && u.completion_tokens_details.reasoning_tokens) ?? "?"} ` +
    `deltaKeys=[${[...deltaKeys].join(",")}] timedOut=${timedOut}`,
);
