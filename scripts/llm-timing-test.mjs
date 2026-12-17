/**
 * 直接测量 LLM 响应时间的测试脚本。
 * 绕过 agent-flow / chatService，直接用 fetch 调 LLM API，
 * 测量 TTFB（首字节）和总耗时，与代理/Debug 页面的时间对比。
 *
 * 用法：node scripts/llm-timing-test.mjs [prompt]
 * 默认 prompt = "我需要你给我生成一个小数的认识学习页面。"
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

// ── 读取配置 ──────────────────────────────────────────────
const configPath = join(import.meta.dirname, "..", "packages", "backend", "data", "default", "config.json");
const config = JSON.parse(readFileSync(configPath, "utf-8"));
const activeLlm = config.llms[config.active_llm];
if (!activeLlm) {
  console.error("No active LLM config found");
  process.exit(1);
}

const { api_key, base_url, model, protocol, max_tokens } = activeLlm;
const prompt = process.argv[2] || "我需要你给我生成一个小数的认识学习页面。";

// ── 构建请求 ──────────────────────────────────────────────
let url, headers, body;

if (protocol === "anthropic") {
  let anthropicUrl = base_url.replace(/\/+$/, "");
  if (!anthropicUrl.endsWith("/v1")) anthropicUrl += "/v1";
  url = `${anthropicUrl}/messages`;
  headers = {
    "Content-Type": "application/json",
    "x-api-key": api_key,
    "anthropic-version": "2023-06-01",
  };
  body = JSON.stringify({
    model,
    max_tokens: max_tokens || 100000,
    stream: true,
    messages: [{ role: "user", content: prompt }],
  });
} else {
  // OpenAI protocol
  url = `${base_url.replace(/\/+$/, "")}/chat/completions`;
  headers = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${api_key}`,
  };
  body = JSON.stringify({
    model,
    max_tokens: max_tokens || 100000,
    stream: true,
    messages: [{ role: "user", content: prompt }],
  });
}

console.log("=== LLM Timing Test ===");
console.log(`Model: ${model}`);
console.log(`URL: ${url}`);
console.log(`Protocol: ${protocol}`);
console.log(`Prompt: ${prompt.substring(0, 80)}${prompt.length > 80 ? "..." : ""}`);
console.log(`Max tokens: ${max_tokens || 100000}`);
console.log();

// ── 发起请求并测量 ────────────────────────────────────────
const startTime = Date.now();
let ttfb = null;
let firstContentToken = null;
let tokenCount = 0;
let lastTokenTime = null;
let finishReason = null;
let outputTokens = 0;
let inputTokens = 0;

try {
  const response = await fetch(url, { method: "POST", headers, body, signal: AbortSignal.timeout(600_000) });

  ttfb = Date.now() - startTime;
  console.log(`TTFB (first response header): ${ttfb}ms (${(ttfb / 1000).toFixed(1)}s)`);
  console.log(`Status: ${response.status} ${response.statusText}`);

  if (!response.ok) {
    const errorText = await response.text();
    console.error(`Error response: ${errorText.substring(0, 500)}`);
    process.exit(1);
  }

  // 逐行读取 SSE 流
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() || ""; // 保留不完整的行

    for (const line of lines) {
      if (!line.startsWith("data: ")) continue;
      const data = line.slice(6).trim();
      if (data === "[DONE]") continue;

      try {
        const event = JSON.parse(data);

        // Anthropic protocol
        if (event.type === "content_block_delta") {
          if (event.delta?.type === "text_delta") {
            if (firstContentToken === null) {
              firstContentToken = Date.now();
              console.log(`First content token at: ${firstContentToken - startTime}ms (${((firstContentToken - startTime) / 1000).toFixed(1)}s)`);
            }
            tokenCount++;
            lastTokenTime = Date.now();
          }
          if (event.delta?.type === "input_json_delta") {
            if (firstContentToken === null) {
              firstContentToken = Date.now();
              console.log(`First tool input token at: ${firstContentToken - startTime}ms (${((firstContentToken - startTime) / 1000).toFixed(1)}s)`);
            }
            tokenCount++;
            lastTokenTime = Date.now();
          }
        }

        if (event.type === "message_delta") {
          if (event.delta?.stop_reason) finishReason = event.delta.stop_reason;
          if (event.usage) {
            outputTokens = event.usage.output_tokens || outputTokens;
            inputTokens = event.usage.input_tokens || inputTokens;
          }
        }

        if (event.type === "message_start" && event.message?.usage) {
          inputTokens = event.message.usage.input_tokens || inputTokens;
        }

        // OpenAI protocol
        if (event.choices?.[0]?.delta?.content) {
          if (firstContentToken === null) {
            firstContentToken = Date.now();
            console.log(`First content token at: ${firstContentToken - startTime}ms (${((firstContentToken - startTime) / 1000).toFixed(1)}s)`);
          }
          tokenCount++;
          lastTokenTime = Date.now();
        }
        if (event.choices?.[0]?.finish_reason) {
          finishReason = event.choices[0].finish_reason;
        }
        if (event.usage) {
          outputTokens = event.usage.completion_tokens || outputTokens;
          inputTokens = event.usage.prompt_tokens || inputTokens;
        }
      } catch {
        // Skip non-JSON lines
      }
    }
  }
} catch (err) {
  console.error(`Error: ${err.message}`);
  const elapsed = Date.now() - startTime;
  console.log(`Failed after ${elapsed}ms (${(elapsed / 1000).toFixed(1)}s)`);
  process.exit(1);
}

const endTime = Date.now();
const totalMs = endTime - startTime;

console.log();
console.log("=== Results ===");
console.log(`Total time: ${totalMs}ms (${(totalMs / 1000).toFixed(1)}s)`);
console.log(`TTFB: ${ttfb}ms (${(ttfb / 1000).toFixed(1)}s)`);
console.log(`First content token: ${firstContentToken ? (firstContentToken - startTime) + "ms" : "N/A"}`);
console.log(`Last token: ${lastTokenTime ? (lastTokenTime - startTime) + "ms" : "N/A"}`);
console.log(`Stream duration (first→last token): ${firstContentToken && lastTokenTime ? (lastTokenTime - firstContentToken) + "ms (" + ((lastTokenTime - firstContentToken) / 1000).toFixed(1) + "s)" : "N/A"}`);
console.log(`SSE events (content deltas): ${tokenCount}`);
console.log(`Input tokens: ${inputTokens}`);
console.log(`Output tokens: ${outputTokens}`);
console.log(`Finish reason: ${finishReason}`);
if (outputTokens > 0) {
  const speed = outputTokens / (totalMs / 1000);
  const streamSpeed = firstContentToken && lastTokenTime
    ? outputTokens / ((lastTokenTime - firstContentToken) / 1000)
    : 0;
  console.log(`Overall speed: ${speed.toFixed(1)} tok/s`);
  console.log(`Stream speed (first→last token): ${streamSpeed.toFixed(1)} tok/s`);
}
