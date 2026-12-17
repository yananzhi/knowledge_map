#!/usr/bin/env node
/**
 * check-llm-proxy.mjs — 探测各 LLM 档案「直连是否可用」，判断是否必须配 proxy_url。
 *
 * 背景（踩坑点）：opencode Go 网关要求每个请求带 `x-opencode-session`（进程内稳定 uuid）
 * 与自定义 UA，缺失时网关直接 400（"missing x-opencode-session ..."）。若探测脚本不带
 * 这两个头，就会把"缺 header"误判成"需要代理"。本脚本按 backend 的
 * `buildOpencodeGoHeaders()` 同等规则附加（独立实现，避免引入 TS 构建链）。
 *
 * 用法：
 *   node packages/backend/scripts/check-llm-proxy.mjs
 *   node packages/backend/scripts/check-llm-proxy.mjs --config <path> --only deepseek
 *
 * 判据：
 *   200                       → 该档案直连可用，**不需要** proxy_url
 *   400 且体含 session 关键字 → header 问题（不是代理问题），脚本会显式标注
 *   超时 / 连接失败 / 403     → 直连不可用，**需要** proxy_url
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { ProxyAgent } from "undici";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_CONFIG = path.join(HERE, "..", "data", "default", "config.json");
const TIMEOUT_MS = 30_000;
const USER_AGENT = "knowledge-map/1.0";

/** 解析 --key value 形式参数。 */
function parseArgs(argv) {
  const out = { config: DEFAULT_CONFIG, only: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--config" && argv[i + 1]) out.config = argv[++i];
    else if (argv[i] === "--only" && argv[i + 1]) out.only = argv[++i].toLowerCase();
  }
  return out;
}

/** 端点是否 opencode Go（provider 名或 base_url 命中）。 */
function isOpencodeEndpoint(provider, baseUrl) {
  const norm = String(provider ?? "").trim().toLowerCase().replace(/[\s_-]+/g, "");
  return norm.includes("opencode") || String(baseUrl ?? "").includes("opencode.ai/zen/go");
}

/** 按 protocol 拼请求 URL（Responses 协议要去掉 base_url 尾部的 /responses）。 */
function buildUrl(profile) {
  const base = String(profile.base_url ?? "").replace(/\/+$/, "");
  if (profile.protocol === "openai-responses") {
    return `${base.replace(/\/responses$/, "")}/responses`;
  }
  if (profile.protocol === "anthropic") {
    return base.endsWith("/v1") ? `${base}/messages` : `${base}/v1/messages`;
  }
  return `${base}/chat/completions`;
}

/** 按 protocol 构造最小请求体（16 token，只为验证连通性）。 */
function buildBody(profile) {
  if (profile.protocol === "openai-responses") {
    return {
      model: profile.model,
      input: [{ role: "user", content: [{ type: "input_text", text: "ping" }] }],
      max_output_tokens: 16,
    };
  }
  return {
    model: profile.model,
    messages: [{ role: "user", content: "ping" }],
    max_tokens: profile.protocol === "anthropic" ? 16 : 16,
  };
}

/** 认证 + opencode 会话头。 */
function buildHeaders(profile) {
  const headers = { "content-type": "application/json" };
  if (profile.protocol === "anthropic") {
    headers["x-api-key"] = profile.api_key;
    headers["anthropic-version"] = "2023-06-01";
  } else {
    headers.Authorization = `Bearer ${profile.api_key}`;
  }
  if (isOpencodeEndpoint(profile.provider, profile.base_url)) {
    headers["x-opencode-session"] = randomUUID();
    headers["User-Agent"] = USER_AGENT;
  }
  return headers;
}

/** 发一次请求；返回结构化结果（不外抛，连接类错误也变成数据）。 */
async function attempt(profile, { useProxy }) {
  const url = buildUrl(profile);
  const init = {
    method: "POST",
    headers: buildHeaders(profile),
    body: JSON.stringify(buildBody(profile)),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  };
  if (useProxy) init.dispatcher = new ProxyAgent(String(profile.proxy_url).trim());
  const started = Date.now();
  try {
    const res = await fetch(url, init);
    const text = await res.text();
    return { ok: res.ok, status: res.status, ms: Date.now() - started, body: text.slice(0, 240) };
  } catch (err) {
    const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    return { ok: false, status: null, ms: Date.now() - started, body: msg };
  }
}

/** 单档案结论。 */
function verdictOf(direct) {
  if (direct.ok) return "直连可用 → 不需要 proxy";
  if (direct.status === 400 && /x-opencode-session/i.test(direct.body)) {
    return "400 缺 x-opencode-session（header 问题，非代理问题）";
  }
  if (direct.status === 401 || direct.status === 403) return `鉴权/地域被拒（HTTP ${direct.status}）→ 可能需要 proxy`;
  if (direct.status === 404) return "404 路径不对（检查 protocol/base_url）";
  if (direct.status !== null && direct.status < 500) return `HTTP ${direct.status} → 需看错误体`;
  return "直连失败/超时 → 需要 proxy";
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(args.config)) {
    console.error(`config not found: ${args.config}`);
    process.exit(1);
  }
  const config = JSON.parse(fs.readFileSync(args.config, "utf8"));
  const entries = Object.entries(config.llms ?? {}).filter(([name]) =>
    args.only ? name.toLowerCase().includes(args.only) : true,
  );
  if (entries.length === 0) {
    console.error(`no llm profile matched (--only ${args.only ?? "(none)"})`);
    process.exit(1);
  }

  console.log(`config: ${args.config}`);
  console.log(`profiles: ${entries.map(([n]) => n).join(" | ")}\n`);

  for (const [name, profile] of entries) {
    console.log(`=== ${name} ===`);
    console.log(`  protocol=${profile.protocol} model=${profile.model}`);
    console.log(`  url=${buildUrl(profile)}`);
    const direct = await attempt(profile, { useProxy: false });
    console.log(
      `  [direct ] status=${direct.status ?? "ERR"} ${direct.ms}ms → ${verdictOf(direct)}`,
    );
    if (!direct.ok) console.log(`           body: ${direct.body.replace(/\s+/g, " ")}`);

    if (profile.proxy_url) {
      const proxied = await attempt(profile, { useProxy: true });
      console.log(
        `  [proxy  ] ${profile.proxy_url} status=${proxied.status ?? "ERR"} ${proxied.ms}ms ${proxied.ok ? "→ 可用" : "→ 不可用"}`,
      );
      if (!proxied.ok) console.log(`           body: ${proxied.body.replace(/\s+/g, " ")}`);
    } else {
      console.log("  [proxy  ] （未配置 proxy_url，跳过）");
    }
    console.log("");
  }
}

await main();
