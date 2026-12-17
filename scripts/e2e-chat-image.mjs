/**
 * E2E：聊天框加图 → LLM 识字 + 识图（2026-09-28 chat images）。
 *
 * 走真实 DEV 后端 HTTP（默认 http://127.0.0.1:3001），对每个指定 LLM 配置：
 *  1. PUT vision:true（声明图片能力；无 api_key 时后端保留原 key）
 *  2. 切 active_llm → POST /api/chat/default（文本 + 图片）收 SSE
 *  3. 断言：含 hello（识字）；含 圆/circle/红/red；含 矩形/rectangle/蓝/blue
 *  4. 恢复原 active_llm
 *
 * 用法：
 *   node scripts/e2e-chat-image.mjs [--base http://127.0.0.1:3001]
 *     [--image plan/tmp/e2e-chat-image.png]
 *     [--config "OpenCode Go deepseek v4.1 flash" --config "open go muse-spark-1.3-contributor"]
 */
import { readFileSync } from "node:fs";

const args = process.argv.slice(2);
function opt(name, def) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
}
function optAll(name) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name && args[i + 1]) out.push(args[i + 1]);
  }
  return out;
}

const BASE = opt("--base", "http://127.0.0.1:3001");
const IMAGE = opt("--image", "plan/tmp/e2e-chat-image.png");
const CONFIGS = optAll("--config");
if (CONFIGS.length === 0) {
  CONFIGS.push("OpenCode Go deepseek v4.1 flash", "open go muse-spark-1.3-contributor");
}
const USER = "default";
const QUESTION = "请读出图片中的文字，并描述图片里有哪几种几何图形、分别是什么颜色。";

async function api(method, path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON（如 SSE） */ }
  return { status: res.status, json, text };
}

function collectText(sseBody) {
  let text = "";
  let done = false;
  for (const chunk of sseBody.split("\n\n")) {
    const line = chunk.split("\n").find((l) => l.startsWith("data: "));
    if (!line) continue;
    const payload = line.slice("data: ".length).trim();
    if (payload === "[DONE]") { done = true; continue; }
    try {
      const ev = JSON.parse(payload);
      if (ev.type === "text" && typeof ev.content === "string") text += ev.content;
      if (ev.type === "done") done = true;
    } catch { /* 忽略心跳/非 JSON */ }
  }
  return { text, done };
}

const CHECKS = [
  { name: "识字(hello)", re: /hello/i },
  { name: "识图-红圆", re: /圆|circle|红|red/i },
  { name: "识图-蓝矩形", re: /矩|rectangle|方|蓝|blue/i },
];

let failures = 0;
const startedAt = Date.now();

const cfgRes = await api("GET", `/api/config/${USER}`);
const origActive = cfgRes.json?.active_llm;
console.log(`active_llm 原值: ${origActive}`);

const imgB64 = readFileSync(IMAGE).toString("base64");

try {
  for (const name of CONFIGS) {
    console.log(`\n=== ${name} ===`);
    // 1. 声明 vision（取回 masked 配置直接 PUT；后端保留原 api_key）
    const cur = cfgRes.json?.llms?.[name];
    if (!cur) throw new Error(`配置不存在: ${name}`);
    const put = await api("PUT", `/api/config/${USER}/llms/${encodeURIComponent(name)}`, { ...cur, vision: true });
    if (put.status !== 200) throw new Error(`vision PUT 失败: ${put.status} ${put.text.slice(0, 200)}`);
    console.log("vision:true 已声明");

    // 2. 切 active + 发送图文
    const act = await api("PUT", `/api/config/${USER}/active-llm`, { name });
    if (act.status !== 200) throw new Error(`切换 active 失败: ${act.status} ${act.text.slice(0, 200)}`);
    const t0 = Date.now();
    const send = await api("POST", `/api/chat/${USER}`, {
      message: QUESTION,
      images: [{ mediaType: "image/png", data: imgB64, name: "e2e-chat-image.png" }],
    });
    if (send.status !== 200) throw new Error(`发送失败: ${send.status} ${send.text.slice(0, 300)}`);
    const { text, done } = collectText(send.text);
    console.log(`SSE done=${done} 用时=${Math.round((Date.now() - t0) / 1000)}s 回复长度=${text.length}`);
    console.log(`回复预览: ${text.slice(0, 300).replace(/\n/g, "↵")}`);

    // 3. 断言
    for (const c of CHECKS) {
      const ok = c.re.test(text);
      console.log(`  [${ok ? "PASS" : "FAIL"}] ${c.name}`);
      if (!ok) failures++;
    }
    if (!done) { console.log("  [FAIL] SSE 未正常 done"); failures++; }
    if (text.length === 0) { console.log("  [FAIL] 回复为空"); failures++; }
  }
} finally {
  if (origActive) {
    await api("PUT", `/api/config/${USER}/active-llm`, { name: origActive });
    console.log(`\nactive_llm 已恢复: ${origActive}`);
  }
}

console.log(`\n总用时 ${Math.round((Date.now() - startedAt) / 1000)}s，${failures === 0 ? "全部通过" : `失败 ${failures} 项`}`);
process.exit(failures === 0 ? 0 : 1);
