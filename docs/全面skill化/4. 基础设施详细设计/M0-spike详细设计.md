# M0 Spike 详细设计：缓存账单透不透传（0.5 天）

> **实现状态（2026-09-19 核对，以代码为准）：✅ 已实现。** 结论 A（代理透传缓存账单，字段 `usage.inputTokens.cacheRead`）。
> 证据：`plan/tmp/2026-09-15-m0-cache-spike.md`；probe `packages/backend/src/test-real/m0-cache-probe-real.test.ts`。
> 与本文不一致：probe 未复用 `_helpers.ts` / `runRealCase`，直读生产 dev config（功能等价，非 data-test 隔离）。

> 状态：详细设计（只做研究，未写任何文件）。本文档中标注"已验证"的命令均已在本机实际跑通（node v20.19.1）；标注"需现场确认"的是执行时必须当场核对、不得想当然的点。

---

## 0. 输入与基线（对应 plan §0 / §1 / §2）

- **plan 位置**：`docs/全面skill化/4. 基础设施plan.md`；M0 原文见 §2（0.5 天，零代码或只读代码）。
- **§0 金丝雀规则**：每个阶段带 `prompt-bytes-identical` 断言。**M0 不改装配、不碰字节，金丝雀不断言**；但 probe 设计（§4）借用其思想——两轮请求除追加内容外必须逐字节一致，否则"第二轮 input 下降"无法归因于缓存。
- **§1 基线（usage 行）**：`agent-flow.ts:782-803` 已记 input/output/total + 原始 keys；对标物是三桶（未缓存/缓存读/输出）+ per-session 折叠；本 plan 做到"读缓存字段（若有）+ 聚合脚本"。
- **§2 出口**：二选一结论——**A（有字段，做真命中看板）/ B（无字段，只做理论可命中率 + 前缀 hash）**，M1 按结论二选一进入。回滚：不涉及。

### 0.1 本设计相对 plan §2 的一处纠正（已验证，请执行人先读）

plan §2 写的是"查 `usage_raw_keys` / `usage_inputTokens` **是否含** `prompt_cache_hit_tokens` / `cached_tokens` / `cache_read_input_tokens` 类字段"——隐含假设是"字段可能不存在"。**实测存量数据的 key 名里缓存字段一直都在**，旧代码只是没记它的值：

- `packages/backend/data/default/traces/` 21 个文件共 **54 条 `step_finish`**，`usage_raw_keys` **100%** 是 `["inputTokens","inputTokenDetails","outputTokens","outputTokenDetails","totalTokens","raw","reasoningTokens","cachedInputTokens"]`（§3 命令可复现）。
- `packages/backend/data-test/` 115 个 jsonl 共 **320 条 `step_finish`**，`usage_raw_keys` 分布与上面完全一致。
- 缓存关键字普查（`grep -o` 全 traces）：只命中 `cachedInputTokens`，**零命中** `cacheRead` / `prompt_cache_hit_tokens` / `cached_tokens` / `cache_read_input_tokens` / `noCache`。
- 但 `cachedInputTokens` **只出现在 key 名单里，它的值从未落盘**（旧落盘代码只记了 `inputTokens`/`outputTokens` 两个裸数字 + `total`，见 §3.6）。

**结论：M0 真正要回答的不是"字段在不在"，而是"值透不透、准不准"。** 判定标准（§1）已按此重写；若执行中发现值，请以值为准判 A，不要因为 key 名存在就直接判 A（那是"弱 A"，按 §1.3 判 B）。

---

## 1. 目标与判定标准

### 1.1 目标

用只读手段回答一句话：**从 LLM 网关经 AI SDK 到 `onStepFinish` 的 `stepResult.usage`，缓存读计数有没有以可用字段透传下来**，并产出"结论三件套"（§5）供 M1 二选一。

### 1.2 候选字段优先级表（按协议分路，已验证 SDK 映射，均以 `node_modules/@ai-sdk/openai/dist/index.js` 为准）

> 范围收敛（2026-09-15）：可用 LLM 只支持 `openai`（chat，即 completions）与 `openai-responses` 两种协议，
> M0 只查这两路；`anthropic`（`cache_read_input_tokens`）与 `google` 延期，不在 M0 内（设计保留扩展位，见 §1.4）。

| 协议 | 线上字段（网关返回） | SDK 映射（已验证行号） | 落到 `stepResult.usage` 的形状 |
|---|---|---|---|
| chat（completions） | `usage.prompt_tokens_details.cached_tokens` | dist 约 92–99 行：`cachedTokens = usage.prompt_tokens_details?.cached_tokens ?? 0` → `inputTokens: {total: promptTokens, noCache: promptTokens - cachedTokens, cacheRead: cachedTokens}` | V3-nested `inputTokens.cacheRead`（与 `mock-llm.ts:63-80` 同形） |
| openai-responses | `usage.input_tokens_details.cached_tokens` | dist 约 2709–2716 行：`cachedTokens = usage.input_tokens_details?.cached_tokens ?? 0` → 同上 V3 结构 | V3-nested `inputTokens.cacheRead` |

盲点（已验证，必须查线下）：dist 内 `prompt_cache_hit_tokens` 出现 **0 次**——SDK 只认 OpenAI 拼写的 `cached_tokens`，
**不认 DeepSeek 原生拼写**。若网关透传的是 DeepSeek 原生 usage（含 `prompt_cache_hit_tokens` 而无 `prompt_tokens_details`），
SDK 会静默报 `cacheRead: 0`（注意是报 0 不是报 null，M0 §1.3 的"恒零"分支要区分"真零命中"与"拼写不对"）。
因此 M0 必须加**线下检查**：开 `LLM_FETCH_DUMP_DIR`（见 `llm.ts:22` 注释）抓一次原始 SSE/JSON，看 usage 块到底是
`prompt_tokens_details.cached_tokens`、`prompt_cache_hit_tokens` 还是两者都没有。线下有而 SDK 报 0 → 结论记
"B-SDK盲（网关有账单，SDK 没接住）"，M1 需从线下/ responses 原始体另起读取，不走 `stepResult.usage`。

优先级重排（替代原 P0–P3 表）：

| 优先级 | 字段 | 适用协议 | 来源 |
|---|---|---|---|
| P0 | `inputTokens.cacheRead`（V3 嵌套数字） | chat + responses（SDK 已归一） | 上表两行；mock 同形 |
| P1 | `cachedInputTokens`（V2-flat 顶层数字） | 存量 trace 形状（`@ai-sdk/provider` V2 定义）；现 SDK 版本是否还产出此形状**需现场确认** | 存量 `usage_raw_keys` 8-key 名单 |
| P2 | 线下 `prompt_cache_hit_tokens`（DeepSeek 原生） | chat 协议经 DeepSeek 系网关时 | fetch dump / raw-logs；SDK 不读，只能线下看 |
| P3 | `providerMetadata.*cached*` | 兜底 | 未在存量见过 |

对标口径（harness）：它的 `llm-deepseek` adapter 直接调 `/chat/completions`（`adapter.ts:649`），
从 SSE usage 读 `prompt_cache_hit_tokens ?? prompt_tokens_details.cached_tokens`（`translate.ts:55-71`），
计数 DISJOINT（`inputTokens = prompt_tokens - cacheRead`）。注意它**不用 AI SDK**，没有 SDK 盲点；
而 flash 模型能看到命中率，走的正是 completions 这条线。**我方字段语义是否 disjoint，M0 不做假设**，
以"值是否 >0 且随前缀复用变化"为准（probe §4.5 覆盖）。

### 1.4 延期协议（anthropic / google，本次不查）

- anthropic：线上 `usage.cache_read_input_tokens / cache_creation_input_tokens`，`@ai-sdk/anthropic` 映射**未核对**（M0 不核对）。
- google：字段未核对，M0 不查。
- 设计保留扩展位：M1 的 `extractCacheUsage` 分支结构天然可加分支；M0 归档模板加一行"未覆盖协议：anthropic、google"，
  有可用 LLM 时补跑同前缀 probe 即可，方法与 §4 同构。

### 1.3 判定标准（A / B 的精确定义）

- **判 A（有字段，做真命中看板）**，必须同时满足：
  1. 在**真实（非 mock、非回放）**流量的一条 `step_finish`（存量新 trace，或 probe 新跑）中，§1.2 任一字段出现；
  2. **同一 session 内至少一个 step 该字段的值是 >0 的有限数字**（`> 0 && Number.isFinite`）；
  3. 该值能被 M1 的聚合脚本机械读取（JSON 数字，非字符串、非对象）。
- **判 B（无字段，只做理论可命中率 + 前缀 hash）**，任一成立即判 B：
  1. 遍历全部存量 `step_finish`，P0–P3 key 名都不存在；或
  2. key 名存在（如 `cachedInputTokens`）但值**恒为** `0` / `null` / 落盘缺失（注意 §3.6 的 undefined-drop 陷阱），**且** probe 备断言（轮 2 input 未下降）也失败；或
  3. 值存在但经 probe 证明是恒定噪声（两轮同前缀值不变且与前缀长度无关——此时记为"伪字段"，判 B 并在归档中写明）。
- **弱 A 处理**：只有 key 名、没有值证据 → **判 B**，归档写"key 见过、值未见"，M1 按 B 进入（M1 的 `cache_read: null` fail-open 正是为此准备的）。

---

## 2. 现状代码地图（M0 只读，改动在 M1）

| 位置 | 现状 | M0 用法 |
|---|---|---|
| `packages/backend/src/agents/agent-flow.ts:776-792` | `onStepFinish` 回调：记 `usage_input/output/total` + `usage_raw_keys=Object.keys(usage)` + `usage_inputTokens/outputTokens` 全量 dump | 存量 key 名单的来源；**当前工作树已是全量 dump 版**（`f444c19`，2026-06-14 引入 raw_keys；此前只有三个数字） |
| `agent-flow.ts:857-865` | `stepTimings` 只记 `input/output/reasoning/text/total_tokens` 子集 | 缓存字段若要进内存计时，此处是 M1 候选点；M0 只记录 |
| `agent-flow.ts:1626` | retry 路径 `(retryResult.result as any).usage.inputTokens?.total` | 非主路径，M0 忽略 |
| `packages/backend/src/services/chat-service.ts:450-511` | 主发送入口 `chatStream`：`createModel` + `streamText`，`onStepFinish` 由 agent-flow 经参数传入 | probe P2 的挂载点（只读调用，不改） |
| `chat-service.ts:548-582` | 标题生成：usage 只记三个 total | turn 外调用，plan 明确不动，M0 不查 |
| `packages/backend/src/services/llm/llm.ts:312-433` | `createModel` 唯一入口；`openai-responses` 协议走 `provider.responses()`；生产 trace 的 `response_modelId=muse-spark-1.3-contributor`、`baseURL=https://opencode.ai/zen/go/v1` 对应 `PROVIDER_PRESETS` 的 opencode-go | probe P1 直调此函数 |
| `packages/backend/src/agents/trace.ts:60-84` | `appendTraceLog(dataDir, userId, traceId, record)` → `{dataDir}/{userId}/traces/{traceId}.jsonl`，JSONL，每行带 `ts` | 存量目录结构的解释 |
| `packages/backend/src/agents/mock-llm.ts:63-80` | `MOCK_USAGE` 是 **V3 嵌套形状** `{inputTokens:{total,noCache,cacheRead,cacheWrite}}` | 与生产 trace 的 V2-flat 形状不一致——TC1 必须双形状覆盖（§6） |
| `packages/backend/src/test-real/_helpers.ts:15,51` | `resolveRealLLMConfig()` / `runRealCase()` 真实存在 | probe 复用，**不得另起配置炉灶** |
| `packages/backend/src/test-cases/test-config.example.json` | `{"real_llm":"env_default","data_dir":"./data-test"}`；真实 `test-config.json` 存在（git 忽略模板关系**需现场确认**，执行时只读、不回显密钥） | probe 配置来源 |
| `packages/backend/data/default/llm-raw-logs/s_*.log` | `[USAGE]` 小节抽查为空，只有 REQUEST/RESPONSE 文本 | **不是**缓存账单来源，M0 不在此深挖（抽查范围见 §3.5） |

---

## 3. 存量 trace 查询步骤（先跑完本节，再谈 probe）

> 环境说明（已验证）：本机 `python3` 是 WindowsApps 占位（无输出），**查询命令全部用 `grep` + `node -e` 给出**，均已跑通。工作目录均为仓库根（`D:\work_dir\knowledge_map`）。trace 时间戳为 2026-09-09/10（早于当前工作树若干提交，解读见 §3.6）。

### Step 1 — 定位目录与文件 pattern（可复制）

```bash
# 主数据（按 AGENTS.md：backend cwd 下 ./data；用户级目录）
ls packages/backend/data/
ls packages/backend/data/default/traces/ | head -5
# 文件 pattern：t_<timestamp>_<rand>.jsonl（trace.ts: generateTraceId）
ls packages/backend/data/default/traces/*.jsonl | wc -l
# 测试数据（data-test/{caseId}/{userId}/...，115 个 jsonl，嵌套两层以上）
ls packages/backend/src/test-cases/test-config.example.json
```

预期：`data/default/traces/` 约 21 个文件；`data-test` 下 jsonl 分散在 `data-test/<case>/<user>/traces/`（**不要**假设只有一层，Step 3 的脚本用递归）。

### Step 2 — 计数 `step_finish`（可复制）

```bash
grep -c step_finish packages/backend/data/default/traces/t_1788963779808_sbc61q.jsonl
grep -l '"event":"step_finish"' packages/backend/data/default/traces/*.jsonl | wc -l
```

预期（已验证）：单文件 4 条；21 个文件中 9 个含 `step_finish`，共 **54 条**。其余文件只有 `request/stream_part/done` 等事件——这是正常的（空响应 / 非 agent 路径不经过 `onStepFinish`）。

### Step 3 — `usage_raw_keys` 分布扫描（核心命令，可复制）

```bash
node -e 'const fs=require("fs");const path=require("path");const dir="packages/backend/data/default/traces";const files=fs.readdirSync(dir).filter(f=>f.endsWith(".jsonl"));let n=0;const keyDist={};for(const f of files){const lines=fs.readFileSync(path.join(dir,f),"utf8").split("\n");for(const ln of lines){if(!ln.includes("step_finish"))continue;n++;try{const d=JSON.parse(ln);const uk=Object.keys(d).filter(k=>k.startsWith("usage")).sort();const k=JSON.stringify(uk);keyDist[k]=(keyDist[k]||0)+1;}catch(e){}}}console.log("step_finish lines:",n);console.log(JSON.stringify(keyDist,null,1));'
```

预期（已验证）：`step_finish lines: 54`，分布只有一种：`["usage_inputTokens","usage_outputTokens","usage_raw_keys","usage_total"]` 共 54 条。

data-test 侧用递归版（已验证：115 文件 / 320 条，`usage_raw_keys` 恒为 8-key 名单；命令略，执行人把 `dir` 换成 `packages/backend/data-test` 并加递归 `walk`，或复用 M1 的扫描脚本雏形——见 TC3）。

### Step 4 — 缓存关键字普查（可复制）

```bash
grep -o 'cachedInputTokens\|cacheRead\|cacheWrite\|prompt_cache_hit_tokens\|cached_tokens\|cache_read_input_tokens\|noCache' packages/backend/data/default/traces/*.jsonl | sort | uniq -c
```

预期（已验证）：**只有 `cachedInputTokens` 有命中**（9 个文件，共 54 处，全部来自 `usage_raw_keys` 名单内部）；其余关键字**零命中**。解读：P1（V3 嵌套）、P2（DeepSeek/OpenAI wire 拼写）在存量中不存在；P0 的 key 名存在但值未知 → 进入 Step 5 + §4 probe。

### Step 5 — 单条全文抽查 + raw-log 交叉（可复制）

```bash
grep '"event":"step_finish"' packages/backend/data/default/traces/t_1788963779808_sbc61q.jsonl | head -1 | cut -c1-4000
grep -n 'RESPONSE\|USAGE' packages/backend/data/default/llm-raw-logs/s_20260909_222103_230_0001.log | head -20
```

预期（已验证）：单条含 `usage_inputTokens:17414`（裸数字）、`usage_raw_keys` 8-key 名单、`response_modelId:muse-spark-1.3-contributor`；raw-log 的 `[USAGE]` 小节为空。解读：raw-log 不是第二账单源；**单条里没有任何缓存读的值**。

### §3.6 解读陷阱（必读，避免误判）

1. **为什么存量 `usage_inputTokens` 是数字，而当前代码 dump 的是对象？** 当前代码 `usage_input = inputTokens?.total`：当 usage 是 V2-flat 形状（`inputTokens` 本身就是数字）时，`number?.total` 为 `undefined`，而 `JSON.stringify` **会静默丢弃 `undefined` 值的 key**——这正是存量里有 `usage_total/raw_keys/inputTokens/outputTokens` 却**没有** `usage_input/usage_output` 的原因。**解读规则：存量缺 key = 当时值为 undefined，不代表"从未设置"。**
2. **为什么断定存量 usage 是 V2-flat？** `usage_raw_keys` 的 8-key 名单（含顶层 `cachedInputTokens`、`reasoningTokens`、`inputTokenDetails`、`raw`）与 AI SDK `LanguageModelV2Usage`（flat 数字 + `cachedInputTokens?` + `reasoningTokens?`）同构，而与 V3（`inputTokens` 为 `{total,noCache,cacheRead,cacheWrite}` 对象）不同构。确切的 SDK 版本→形状映射以 `node_modules/ai@^6.0.182` + `@ai-sdk/openai` responses 映射现场核对为准（**需现场确认**，不影响 A/B 判定，只影响 M1 字段名）。
3. **存量时间 vs 代码时间**：存量 trace（09-09/10）早于当前工作树，当前全量 dump 代码在生产跑过之后才会有"带值的 key 名单"——若执行 M0 时发现已有**新日期**且含 `usage_input`（对象）或 `usage_inputTokens`（对象）的 trace，优先读新 trace，其证据效力高于 probe。

**Step 3–5 任一步发现"值 >0"** → 直接判 A，跳到 §5 归档；否则进入 §4。

---

## 4. 若存量无数据：真机 probe 探针设计

### 4.1 放置与运行（纯 ESM，不新增生产文件）

- 新文件（唯一新增）：`packages/backend/src/test-real/m0-cache-probe-real.test.ts`（与 `40-long-html-parse-error-real.test.ts` 等同目录，同风格；该目录已有用 `step_finish` 做断言的先例）。
- 复用（不复制）：`src/test-real/_helpers.ts` 的 `resolveRealLLMConfig()`（无配置时抛错提示，不静默跳过）与 `runRealCase` 按需。
- 运行（cwd=`packages/backend`，约束：测试用 `node --import tsx --test`）：
  ```bash
  node --import tsx --test src/test-real/m0-cache-probe-real.test.ts
  ```
  - `tsx` 是否已在 backend devDeps（`node --import tsx` 可用性）**需现场确认**；不可用则按仓库既有 real 测试的实际跑法执行并在归档注明。
  - **probe 必须真跑**：`TEST_REAL_MODE=force-real`（混合缓存模式 `mixed-cache-test` 下已有录制会被回放，`recorded-responses.json` 会固化 usage 值，第二轮"命中"将是假阳性；变量名与默认行为以 AGENTS.md"真实 LLM 测试模式"表为准，**需现场确认**）。probe 的录制文件**不要提交**（或提交前删除），避免后人回放出假账单。

### 4.2 两档设计 × 两协议矩阵（P1 先行，P1 成立才做 P2）

- **P1（网关透不透）**：`createModel(realConfig)` + `streamText` 直调，无工具、无 agent。回答"网关+AI SDK 这段有没有缓存计数"。成本最低，是 M0 的必做项。
  P1 必须跑两格（协议是变量，不是常量）：
  - P1-chat：`protocol: "openai"`（`provider.chat(model)`，`llm.ts:422`），查 `inputTokens.cacheRead`（线上 `prompt_tokens_details.cached_tokens`）。
  - P1-resp：`protocol: "openai-responses"`（`provider.responses(model)`），查 `inputTokens.cacheRead`（线上 `input_tokens_details.cached_tokens`）。
  - 两格共用 §4.4 同前缀（各协议内前后两轮比，不跨协议比——跨协议前缀字节不同，比了也白比）。
- **P0-线下（与 P1 并行，零 token 成本）**：开 `LLM_FETCH_DUMP_DIR` 重跑任一 P1 格，抓原始 usage 块。看三问：
  1. 线上有没有 `cached_tokens`（任一拼写位置）？2. 有没有 `prompt_cache_hit_tokens`（SDK 盲点）？3. 两者都没有？
  结果决定 §1.2 盲点分支走向（B-SDK盲 vs 真 B）。
- **P2（链路透不透）**：走 `chat-service.chatStream` 的 `onStepFinish`（只读调用，不改源码），读 `stepResult.usage` 全量 dump。仅在 P1 任一格有值时做，用于确认"值能进 trace"。
- P1 两格皆无值 + 线下无账单 → 直接判 B，M1 按 B 进入。

### 4.3 用户 / 模型 / 数据目录

- **不用任何真实用户目录**：配置走 `src/test-cases/test-config.json` 的 `real_llm`（模板见 `test-config.example.json`：`{"real_llm":"env_default","data_dir":"./data-test"}`）或 `.env` 的 `LLM_API_KEY` + `LLM_BASE_URL`（二选一，按 AGENTS.md），**密钥只读、不打印、不进归档**。
- `data_dir` 指向 `./data-test` 隔离目录，**不碰 `packages/backend/data/` 生产数据**。
- 当前生产 trace 显示协议多为 `openai-responses` + `opencode.ai/zen/go` 网关；probe 就用**同一套 real 配置原样跑**（不换协议、不换模型），否则结论不可迁移。目标模型若是推理模型，遵守仓库规范：`maxOutputTokens ≥ 4096`，且本 probe 为简单任务→显式禁用思考（anthropic 协议用 `providerOptions` 等效参数；openai-responses 路径的参数名**需现场确认**）。

### 4.4 同前缀设计（probe 有效性的核心前提）

- 固定 `system`（长、不变，复用一段 fixture 常量，**一字不改**）；`tools` 传空或固定同一份（两轮同一引用/同一序列化）；`maxOutputTokens`、`temperature` 等参数两轮相同。
- 轮 1：`messages=[{role:"user",content:PREFIX}]`（PREFIX 约 2–4k chars 的稳定文本，如一段固定的中文说明 + 一个简单问题）。
- 轮 2：`messages=[{role:"user",content:PREFIX},{assistant:轮1原文},{role:"user",content:SUFFIX}]`，SUFFIX 为固定短句（如"用一句话总结上文。"）。**不触发工具调用**（P1 无工具；P2 若走 agent 则断言前过滤掉含 tool-call 的 step，或改用无工具配置——工具结果会污染前缀比较）。
- 两次调用间隔短（网关缓存窗口内；若首跑无命中，可补一轮"间隔 30s 再发轮 2"的对照，**需现场确认**网关缓存 TTL 时再定）。

### 4.5 断言（按优先级）

1. **主断言（判 A 用）**：轮 2 的 usage 中 §1.2 任一字段值为 `> 0` 的有限数字（P0 `cachedInputTokens` 优先）。
2. **备断言（网关不给字段时的 B/A 辅助）**：`input轮2 < input轮1 × 0.9`（同前缀下第二轮计费 input 应显著下降；0.9 阈值防抖动）。成立 → 即使无字段，也记"A-弱（网关按量优惠但无明细）"，仍判 B（M1 做不了真看板），但归档必须写明此现象。
3. **否决**：轮 2 input ≥ 轮 1 input → 缓存不存在或前缀未命中，判 B。此时检查同前缀前提是否被破坏（system 是否被 SDK 改写、工具是否介入），修前提后重跑一次；两次否决即定 B。

### 4.6 成本与隔离

两轮短 prompt（输入约数 k tokens，输出限 200 tokens 内），费用可忽略；走现有 `llm-concurrency` 限流器（`createModel` 内置链路，无需额外处理）；trace/录制落在 `data-test`，生产目录零写入。

---

## 5. 归档模板与存放建议

### 5.1 存放建议（两者都要，不是二选一）

1. **证据原文进 `plan/tmp/{YYYY-MM-DD}-m0-cache-spike.md`**：粘贴 §3 命令的实际输出（分布表、普查计数、单条样例、probe 日志），这是跨 session 凭证（session 中断后可接续），且 M1 写聚合脚本时要回来查字段拼写。
2. **结论三件套回填到 plan §2 末尾（或紧随 §2 的"M0 结论"小节）**：因为 M1 的字段名（`cache_read: null` 的 fail-open key 名、`cache-hit-report.mjs` 读哪个字段）**直接依赖**这三件套，只放 `plan/tmp` 会导致 M1 开工时还要翻一次。回填内容仅限三件套 + A/B 一句话，不展开证据。

### 5.2 结论三件套模板（复制使用）

```markdown
## M0 结论（2026-XX-XX，回填）

- 结论：**A（有字段）/ B（无字段）**（按 §1.3 定义；弱 A 记 B）
- 字段名：`stepResult.usage.<顶层 cachedInputTokens | inputTokens.cacheRead | raw.prompt_cache_hit_tokens …>`
  （M1 聚合脚本读此字段；缺席记 `cache_read: null`）
- 示例值：session/trace `t_xxx` step N：`{ input: <n>, cacheRead: <n>, output: <n> }`
  （或 probe 日志：轮1 input=<n> / 轮2 input=<n>, cacheRead=<n>）
- 证据：`plan/tmp/2026-XX-XX-m0-cache-spike.md`（命令输出原文）
- M1 入口：按 A（真命中看板）/ B（理论可命中率 + 前缀 hash）进入
```

---

## 6. 测试用例（spike 偏手动，但以下可自动化）

### TC1 — usage 缓存字段透传单测（mock，必做）

- **前置**：不连网关；构造两个 mock `LanguageModelV3`（参考 `mock-llm.ts:63-80` 的 `buildUsage` 写法）：(a) V2-flat：`usage={inputTokens:100, outputTokens:20, reasoningTokens:0, totalTokens:120, cachedInputTokens:60}`；(b) V3-nested：`usage={inputTokens:{total:100,noCache:40,cacheRead:60,cacheWrite:0}, outputTokens:{total:20}, totalTokens:120}`。`onStepFinish` 回调逻辑的挂载方式以 `agent-flow.ts:733` 实际为准（回调目前内联在流程函数中；若无法单独调用，则退化为"跑一轮 mock agent-flow → 读落盘 JSONL"的集成断言——以**需现场确认**的最小可调用边界为准，**不得为测试重构生产函数签名**）。
- **步骤**：(1) 喂 (a) 跑一轮，读 `step_finish` 行；(2) 喂 (b) 跑一轮，读 `step_finish` 行；(3) 喂无缓存字段的 usage（现有 `MOCK_USAGE`），跑一轮。
- **断言**：(1) 行中 `usage_raw_keys` 含 `cachedInputTokens` 且其值 `=== 60`；(2) `inputTokens.cacheRead === 60` 可读；(3) 无字段时不断言失败、不抛错（fail-open，值为缺失/`null`）。失败含义：(1)(2) 失败 = 落盘逻辑丢字段（M1 必修）；(3) 失败 = M1 的 fail-open 没做对。
- **运行**：`node --import tsx --test`（cwd=`packages/backend`），纯 mock，CI 可进。

### TC2 — probe 脚本通过标准（real，必做）

- **前置**：`test-config.json` 或 `.env` 二选一配好 real LLM（无配置时 `resolveRealLLMConfig()` 应报错而非跳过）；`TEST_REAL_MODE=force-real`（防录制回放假阳性，§4.1）；`data_dir=./data-test`。
- **步骤**：跑 `src/test-real/m0-cache-probe-real.test.ts`（P1；P1 主断言成立才跑 P2）。
- **断言**：P1 主断言（§4.5-1）通过 → 判 A，测试绿；主断言失败但备断言（§4.5-2）通过 → 测试黄（不断言失败，但输出 `WARN: 网关优惠无明细`，结论记 B）；两者皆失败 → 测试红，结论记 B。**断言必须打印轮1/轮2的 input/cacheRead/output 三元组**（结论三件套的"示例值"直接从这里抄）。
- **失败含义**：红 = 网关/AI SDK 此路无缓存账单（或前缀设计被破坏——先按 §4.5 否决项自查一次再定论）。

### TC3 — 存量扫描脚本回归（可选但推荐，M1 report 的雏形）

- **前置**：在 `packages/backend/data-test/` 旁备两份 fixture JSONL（手工编 3–5 行 `step_finish`：含 P0 字段行 / V3 嵌套行 / 无字段行各至少一）。
- **步骤**：跑待定的扫描脚本（§3 Step 3 的 node 扫描逻辑抽成 `scripts/` 下的 ESM 脚本——注意这是 M1 的 `cache-hit-report.mjs` 的前身，M0 只要求"能输出分布表"，不要求命中率计算）。
- **断言**：分布表精确等于 fixture 的预期计数；含 P0 字段的行被标出。三件套的"字段名"拼写以此脚本输出为准（防手抄错）。
- **失败含义**：扫描逻辑与 §3 手工命令结果不一致 → 先修脚本，不污染结论。

---

## 7. 风险与回退（为什么 M0 几乎零风险）

1. **存量查询零风险**：全部是只读（`grep` / `readFileSync` / `git show`），不写回任何数据目录；最重的操作是全量读几十 MB 的 JSONL（21+115 文件），本地毫秒~秒级，无锁、无副作用。
2. **probe 不碰生产三红线**：不改提示词一字（金丝雀规则天然满足）、不增删工具（P1 无工具；P2 复用既有 `chatStream` 签名只读调用）、不动传输层（`createModel` 唯一入口原样用，HTTP/IPC 双模式红线无涉）；不碰 turn 外调用（标题/引导词/guard 全不触发）。
3. **爆炸半径封顶**：唯一新增文件是 `src/test-real/m0-cache-probe-real.test.ts`（测试目录，不进生产 bundle）；唯一外部写是网关两轮短 prompt（费用可忽略）+ `data-test` 隔离落盘；生产 `data/` 零写入（`data_dir=./data-test`）。
4. **残留风险与对策**：(a) 网关缓存 TTL 未知导致首跑否决 → 否决项要求修前提重跑一次，两次才定 B；(b) 推理模型思考耗尽预算导致轮 2 无 usage → §4.3 的 maxTokens/禁思考规范已覆盖；(c) 录制回放导致假阳性 → §4.1 的 force-real 要求已覆盖。
5. **回退**：删新增的 probe 文件（及其实测录制），即完全回滚；存量查询无任何东西可回滚。**M0 无需 rebase 前跑 smoke**（无生产代码改动；若评审坚持，跑 `node scripts/test.mjs smoke` 亦可，但那是流程税，不是技术需要）。

---

## 8. 执行清单（0.5 天）与出口检查

| 时段 | 事项 | 产出 |
|---|---|---|
| 上午约2小时 | §3 Step 1–5 跑完，填 §5.2 模板前两行（字段名/有无值） | 命令输出粘贴进 `plan/tmp` |
| 下午约1.5小时 | 存量无值 → §4 probe（P1，必要时 P2） | 三元组日志 |
| 下午约0.5小时 | §5 归档（tmp 证据 + plan §2 回填三件套），A/B 定论 | M1 可直接开工 |

出口检查：结论 A/B 一句话；字段名（M1 可直接引用）；示例值（真实数字）；证据文件路径；M1 入口方向（A 真看板 / B 理论值）。

---

## 9. 需现场确认清单（执行时当场核对，不得臆测）

1. `@ai-sdk/openai`（responses 协议）把网关 usage 映射到 V2-flat 还是 V3-nested、确切映射代码位置（dist 内仅见 `cachedTokens/cacheRead` 关键字，未追全路径）。
2. 当前 `real_llm` 指向的模型是否为推理模型（决定 §4.3 的 maxTokens/禁思考参数写法）。
3. `node --import tsx --test` 在 `packages/backend` 是否开箱可用（tsx 是否在 devDeps）。
4. `TEST_REAL_MODE` 的确切变量名与 `force-real` 语义（以仓库实际 `runRealCase`/`_helpers.ts` 实现为准）。
5. 执行 M0 时如有**新日期** trace 出现且含对象形 `usage_inputTokens`，优先采用（§3.6-3）。
6. `test-config.json` 与 `.gitignore`/模板的确切关系（执行时只读文件、不在任何输出中粘贴密钥）。
