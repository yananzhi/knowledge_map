# Phase B Step-2 正交设计（T4 采集 + T5 口径）

## 0. T5 先行结论（现场确认已做，证据链）

**结论：`v2-flat` 与 `v3-nested` 的 `input_total` 都含 `cacheRead`（inclusive total）。**
`hitRate = cacheRead / input_total` 公式不变（已是标准定义）；增设 `uncached_input`
信息字段（加法，口径版本标记）；UI 文案由"是否互斥尚未确认"改为"分母含缓存（已确认）"。

证据（四条，互相独立）：

1. **Vendored `@ai-sdk/openai` 构造**（`node_modules/@ai-sdk/openai/dist/index.js:90-108`）：
   `inputTokens = { total: promptTokens, noCache: promptTokens - cachedTokens, cacheRead: cachedTokens }`。
   SDK 自己用减法派生 `noCache` —— 证明它把 provider 的 `prompt_tokens` 当含缓存总量用。
2. **Vendored `ai` 核心归一**（`node_modules/ai/dist/index.js asLanguageModelUsage`）：
   V2-flat 形状 `inputTokens: total(number)` + `cachedInputTokens: cacheRead`，同一总量来源。
3. **我方 mock 定义**（`mock-llm.ts:66-79`）：`{ total: input, noCache: input - cacheRead, cacheRead }`，
   与 SDK 同构；我方测得的数字天然 inclusive。
4. **M1 存量 fixture 自洽**（`cache-hit-report.test.ts:29-35`）：`60/100、30/50、0/50` 全满足
   `cacheRead ≤ input_total`（inclusive 必要条件；若为互斥口径应常见 `cacheRead > input`）。

推论：`uncached_input = input_total - cacheRead` 恒 ≥ 0（加法字段可安全派生）；
分母切换**不需要**（as-reported 已是互斥三桶之和 `uncached + cacheRead`，`cacheWrite`恒 0）。
TC-M7-3 口径不变测试天然成立（无公式变更可漂移）。

## 1. 正交维度 → case 落点

| 维度 | 取值 | case |
|---|---|---|
| 调用类型 | sub（runner）/ planner（planner-turn）/ 主（回归） | TC-M7-7a（runner 行进自己文件）、TC-M7-7b（planner 行进主文件）、主流程既有 T3 用例回归 |
| 口径 source | v3-nested（mock 默认）/ v2-flat（手工行）/ absent（无 usage） | TC-M7-3 口径函数三形状全过；TC-M7-4 absent→null |
| 账单状态 | 有数 / 零命中（cacheRead=0）/ 无账单 | TC-M7-4 两条分开：`hitRate===0` vs `===null` |
| 字段缺失 | 单桶缺席（只有 total 无 cacheRead；反之） | 口径函数：缺席桶不计，`cache_rows` 只数真带账单行 |
| 坏行 | JSON 坏行混入 | `parse_errors++` 且不中断（抄 report 脚本语义） |
| 新旧读路径 | 同批数字：legacy 行 vs agent 行（多归属字段） | TC-M7-3：两组输入逐字段相等 |
| 失败路径 | runner 抛错 / planner usage promise 拒 | 无 step_finish 行（无 usage 不硬造，`usage_recorded` 保持 false 语义）；turn 不中断 |

## 2. T4 写点设计（加法）

- **runner**（`runSubAgentLoop` 收尾，`usage` 已有处）：`tlog({event:"step_finish",
  step_number: stepCount, finish_reason, usage_input/output/total(+raw_keys/inputTokens/outputTokens),
  usage_cache_read/input_total/source（extractCacheUsage）, assembly_*_hash（hashAssembly）})`。
  assembly 输入：`{system: systemPrompt, tools（ToolSet 直投，函数值被 stableStringify 跳过）,
  messages: [{role:"user", content: promptText}]}`。失败 catch 分支不写（无 usage 不造行）。
- **planner-turn**（`planner_turn_end` 后）：`result.usage` try/catch 取（拒则 null）→ 同构
  `step_finish` 经 `plog`（进主 agent 文件）。assembly 输入：`{system: systemPrompt,
  tools（makeOrchestrationTools 产物直投）, messages: [{role:"user", content: userPrompt}]}`。
- 字段名与主流程**逐键同构**（`usage_input/usage_output/usage_total/usage_raw_keys/
  usage_inputTokens/usage_outputTokens/usage_cache_read/usage_input_total/
  usage_cache_source/assembly_*_hash`），聚合侧零分支。

## 3. 口径纯函数（T7 雏形，`services/cache-hit-aggregate.ts`）

- `CALIBER_VERSION = 1`（"as-reported + uncached 加法；input_total 含缓存已确认 2026-09-16"）。
- `summarizeStepFinishRows(rows: ReadonlyArray<Record<string, unknown>>)`：
  逐字移植 `cache-hit-report.mjs summarizeRows` + 新增 `uncachedInput`（双桶俱全的行才计，
  `uncached_rows` 计数）+ `hitRate` 公式原文（`cacheRows>0 && input>0 ? cacheRead/input : null`）。
- 不读文件、不碰磁盘（纯函数；文件枚举是 Phase C T6 的事）。

## 4. Case 清单（本阶段新增文件）

- `src/agents/sub-agent/usage-capture.test.ts`：TC-M7-7a（runner：mock usage 含 cacheReadTokens
  → 自己 agent 文件有 step_finish 同构行）、TC-M7-7b（planner：runPlannerTurn 直调 →
  主 agent 文件有 step_finish 行）、失败路径无行（runner mock 抛错 → 无 step_finish 但 turn 语义正常 failed）。
- `src/services/cache-hit-aggregate.test.ts`：TC-M7-3（三形状 + 新旧路径逐字段相等；
  另与 report 脚本 M1 fixture 值对照）、TC-M7-4（absent→null / 零命中→0 / input=0→null）、
  坏行计数、uncached 派生（双桶俱全才计）。

## 5. 红线重申

零 prompt 改动（assembly 只读已存在的 prompt 变量，不改发送）、零工具增删、
零 CURRENT_DATA_VERSION、done/transport/listSessions 不动；`hitRate` 公式原文不动。
