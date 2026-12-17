#!/usr/bin/env node
/**
 * P0-1 推理档位探测（2026-12-10）：small 输入三点→七点探测，确认后再录入 catalog。
 * 用法：node plan/tmp/2026-12-10-probe-thinking-levels.mjs
 * Key 从本地运行时文件读（不落盘、不打印），结果写同目录 .result.json。
 */
import { readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

const DEV_CONFIG = "packages/backend/data/default/config.json";
const TEST_CONFIG = "packages/backend/src/test-cases/test-config.json";
const OUT = "plan/tmp/2026-12-10-probe-thinking-levels.result.json";

function loadKeys() {
  const dev = JSON.parse(readFileSync(DEV_CONFIG, "utf-8"));
  const test = JSON.parse(readFileSync(TEST_CONFIG, "utf-8"));
  return {
    opencode: { baseUrl: "https://opencode.ai/zen/go/v1", key: test.real_llm.api_key },
    commandcode: { baseUrl: "https://api.commandcode.ai/provider/v1", key: dev.llms["Command Go"].api_key },
  };
}

/** [gateway, gatewayModelId, catalogKey] */
const TARGETS = [
  ["opencode", "deepseek-v4.1-flash", "deepseek-v4.1-flash"], // 基线：现有 catalog 行为对照
  ["opencode", "deepseek-v4-pro", "deepseek-v4-pro"],
  ["opencode", "gpt-6-luna", "gpt-6-luna"],
  ["commandcode", "gpt-5.6-sol", "gpt-5.6-sol"],
  ["commandcode", "gpt-5.6-terra", "gpt-5.6-terra"],
  ["commandcode", "gpt-5.6-luna", "gpt-5.6-luna"],
  ["commandcode", "gpt-6.1-sol", "gpt-6.1-sol"],
  ["commandcode", "gpt-6.1-terra", "gpt-6.1-terra"],
  ["commandcode", "gpt-6.2-astra", "gpt-6.2-astra"],
  ["commandcode", "gpt-6.2-sol", "gpt-6.2-sol"],
  ["commandcode", "gpt-6-astra", "gpt-6-astra"],
  ["commandcode", "gpt-6-luna", "gpt-6-luna"],
  ["commandcode", "gpt-6-sol", "gpt-6-sol"],
  ["commandcode", "deepseek/deepseek-v4-pro", "deepseek-v4-pro"],
  ["commandcode", "mistral/mistral-large-4", "mistral-large-4"],
];

/** 探测点：default（不发参数）+ 7 个 wire 值 */
const EFFORTS = [null, "none", "minimal", "low", "medium", "high", "xhigh", "max"];

async function probeOne(gw, gwName, modelId, effort) {
  const body = {
    model: modelId,
    messages: [{ role: "user", content: "1+1=? Reply with just the number." }],
    ...(effort === null ? {} : { reasoning_effort: effort }),
  };
  const headers = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${gw.key}`,
    "User-Agent": "knowledge-map/1.0",
  };
  if (gwName === "opencode") headers["x-opencode-session"] = randomUUID();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 60000);
  try {
    const res = await fetch(`${gw.baseUrl}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* 非 JSON 错误页 */ }
    const msg = json?.choices?.[0]?.message;
    const content = typeof msg?.content === "string" ? msg.content : JSON.stringify(msg?.content ?? null);
    return {
      effort: effort ?? "default",
      http: res.status,
      ok: res.status === 200 && (content?.trim().length ?? 0) > 0,
      finish: json?.choices?.[0]?.finish_reason ?? null,
      content: (content ?? "").slice(0, 60),
      has_reasoning_content: typeof msg?.reasoning_content === "string" && msg.reasoning_content.length > 0,
      usage: json?.usage ?? null,
      error: res.status === 200 ? null : (json?.error?.message ?? text).slice(0, 300),
    };
  } catch (err) {
    return { effort: effort ?? "default", http: -1, ok: false, error: `FETCH_FAIL: ${String(err).slice(0, 200)}` };
  } finally {
    clearTimeout(timer);
  }
}

const gateways = loadKeys();
const results = [];
for (const [gwName, modelId, catalogKey] of TARGETS) {
  const row = { gateway: gwName, model: modelId, catalogKey, points: [] };
  for (const effort of EFFORTS) {
    const r = await probeOne(gateways[gwName], gwName, modelId, effort);
    row.points.push(r);
    console.log(`${modelId} [${r.effort}]: http=${r.http} ok=${r.ok} finish=${r.finish ?? "-"} err=${r.error ?? "-"}`);
  }
  results.push(row);
}
writeFileSync(OUT, JSON.stringify({ probed_at: new Date().toISOString(), results }, null, 2));
console.log(`\nDONE → ${OUT}`);
