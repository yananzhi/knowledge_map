# M0 执行证据：缓存 spike（2026-09-15）

> 执行：`node --import tsx --test src/test-real/m0-cache-probe-real.test.ts`（cwd=`packages/backend`），2/2 通过。
> 配置来源：`packages/backend/data/default/config.json` 的 `llms`（DEV 双配置）。
> SessionCode：`x-opencode-session`，`llm.ts:286-307` 进程内自动生成，无需手填；同进程两轮共享，网关可做会话级缓存路由。

## P1-chat（deepseek-v4.1-flash，openai 协议）

- round1：`{"input":190,"cacheRead":0,"output":164}`
- round2：`{"input":266,"cacheRead":128,"output":210}`
- 结论：**A**（`cacheRead=128 > 0`，`inputTokens.cacheRead` 字段，V3-nested，经 `@ai-sdk/openai` chat 映射）。
- 线路：`POST https://opencode.ai/zen/go/v1/chat/completions`，200，两轮各约 1.2–1.5s。

## P1-resp（muse-spark-1.3-contributor，openai-responses 协议）

- round1：`{"input":206,"cacheRead":0,"output":576}`
- round2：`{"input":259,"cacheRead":113,"output":692}`
- 结论：**A**（`cacheRead=113 > 0`，V3-nested，经 responses 映射；注意本腿走了 `proxy_url` 代理，缓存账单依然透传）。
- 线路：`POST https://opencode.ai/zen/go/v1/responses`，200，首轮约 5.7s（推理模型思考），次轮约 1.8s。

## P0-线下（SDK 盲点证伪）

- 两腿的 `cacheRead` 均由 SDK 正常报出（chat 读 `prompt_tokens_details.cached_tokens`，responses 读 `input_tokens_details.cached_tokens`），
  无需开 fetch dump 深挖。DeepSeek 原生拼写盲点本次未触发（网关回的是 OpenAI 拼写）。
- 若将来换网关/直连 DeepSeek 官方且 `cacheRead` 恒 0，先开 `LLM_FETCH_DUMP_DIR` 查 `prompt_cache_hit_tokens` 再判。

## 三件套（回填 plan §2 用）

- 结论：**A（有字段，双协议皆有）**
- 字段名：`stepResult.usage.inputTokens.cacheRead`（V3-nested；V2-flat `cachedInputTokens` 为存量旧形状，新流量以 V3 为准）
- 示例值：chat 腿 round2 `{input:266, cacheRead:128, output:210}`；responses 腿 round2 `{input:259, cacheRead:113, output:692}`
- M1 入口：按 A 进入（真命中看板为主指标，理论值顺手出）
