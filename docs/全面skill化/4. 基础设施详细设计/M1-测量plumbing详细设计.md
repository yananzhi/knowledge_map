# M1 详细设计：usage 落盘透传缓存字段 + assembly-hash + 发送前快照 + cache-hit-report.mjs（2 天）

> **实现状态（2026-09-19 核对，以代码为准）：✅ 主体已实现（commit `029f8bc`）。** usage 缓存字段落盘、`agents/assembly-hash.ts`、`chat-service` 发送前快照、`scripts/cache-hit-report.mjs` 均在。
> 与代码不一致（以代码为准）：① ~~`assembly-hash.ts:55` tools 投影读错字段~~（已于 2026-09-19 修复为读 `inputSchema`，order/canary 金标已重 bake）；② report 未实现 per-day 分组；③ `prefixStableRate` 口径是"单 trace 内相邻 step"而非"跨 trace 文件"；④ 行数轻微超预算。

> 状态：详细设计（只做研究，未写任何文件）。本文档中“已验证”指本机已实际核对源码/类型定义；标注“需现场确认”的是执行时必须当场核对、不得想当然的点。
> 约束：纯 ESM；不改提示词一字；不增删工具；不动传输层（HTTP/IPC 双模式红线）。

---

## 0. 输入与基线（对应 plan §0 / §1 / §3 + M0 结论）

- **plan 位置**：`docs/全面skill化/4. 基础设施plan.md`；M1 原文见 §3（2 天：usage 落盘 + 装配快照）。
- **§0 金丝雀规则**：每个阶段必须带 `prompt-bytes-identical` 断言——同一输入改动前后装配出的 system/tools/messages 字节完全一致。M1 是“只读观测”，金丝雀必须通过（证明方式见 §7）。
- **§1 基线表（usage 行）**：`agent-flow.ts` 已记 input/output/total + 原始 keys；对标物是三桶（未缓存/缓存读/输出）+ per-session 折叠；M1 做到“读缓存字段（若有）+ 聚合脚本”。
- **§3 M1 原文四件套**（不得漏项）：
  1. `agent-flow.ts:782` usage 记录处透传缓存字段（字段名以 M0 结论为准，缺席记 `cache_read: null`，fail-open）；
  2. 新增 `agents/assembly-hash.ts` 纯函数：`(system, tools, messages)` → `{systemHash, toolsHash, prefixHash}`（sha256，50 行内）；
  3. `chat-service.ts` 发送前调一次，hash 三元组进 stepFinishData/trace（只加字段，不改发送）；
  4. 新增 `scripts/cache-hit-report.mjs`：读 trace 目录，输出 per-session/per-day 的 `{requests, cacheRead, input, hitRate, prefixStableRate}`，真命中率 = ΣcacheRead / Σinput（M0=A 才有），理论可命中率 = 跨 turn prefixHash 公共前缀占比（M0=B 时主指标，A 时也顺手出）。

### 0.1 M0 结论（本设计的硬前置，已验证，请执行人先读）

`M0-spike详细设计.md` §0.1 + §3.6 的实测结论，M1 设计必须全盘兼容：

1. **存量 usage 是 AI SDK V2-flat 形状**，不是 V3 嵌套。`usage_raw_keys` 恒为 8-key 名单（含顶层 `cachedInputTokens`、`reasoningTokens`、`inputTokenDetails`、`raw`），与 `node_modules/@ai-sdk/provider/dist/index.d.ts` 的 `LanguageModelV2Usage`（约 2673–2696 行：`inputTokens/outputTokens/totalTokens: number|undefined` + `cachedInputTokens?: number`）同构；与 `LanguageModelV3Usage`（约 1797–1818 行：`inputTokens: {total,noCache,cacheRead,cacheWrite}` 全为 `number|undefined`）不同构。
2. **`cachedInputTokens` 有 key 名、无值**。旧落盘代码只记了 `inputTokens/outputTokens` 两个裸数字 + `total`（当前工作树 `agent-flow.ts:782-792` 已是全量 dump 版，但存量 trace 早于该提交），从未落过缓存读的值。按 M0 §1.3 定义，这属于“弱 A”→ **判 B 进入**，M1 的 `cache_read: null` fail-open 正是为此准备的。
3. **mock-llm 用 V3 嵌套形状**（`mock-llm.ts:63-80` 的 `MOCK_USAGE`：`inputTokens: {total,noCache,cacheRead,cacheWrite}`）。生产 V2-flat 与测试 V3-nested **双形状并存**，归一函数必须双形状覆盖。
4. **`JSON.stringify` 会丢 `undefined` key**。当前代码 `stepFinishData.usage_input = inputTokens?.total` 在 V2-flat 下（`inputTokens` 本身是数字）得 `undefined`，`JSON.stringify` 静默丢 key——这正是存量有 `usage_total/raw_keys/inputTokens/outputTokens` 却无 `usage_input/usage_output` 的原因。**解读规则：存量缺 key = 当时值为 undefined；M1 落盘 fail-open 必须写 `null`（JSON 保留 null key），禁止写 `undefined`。**

### 0.2 行号勘误（任务描述 vs 实际工作树）

| 任务描述写法 | 实际（已验证） | 说明 |
|---|---|---|
| `agent-flow.ts` 约 770–810 行（usage 记录） | `agent-flow.ts:782-792`（usage 落盘）+ `:857-865`（stepTimings 子集） | 以实际为准；`:1626` retry 路径非主路径，M1 不动 |
| `chat-service.ts` 约 440–520 行（发送入口） | `chat-service.ts:399-512`（`chatStream` 全函数；`streamText` 调用在 `:507`） | 以实际为准 |
| `trace.ts`（落盘格式） | `trace.ts:60-84`（`appendTraceLog` → `{dataDir}/{userId}/traces/{traceId}.jsonl`，JSONL，每行带 `ts`） | 一致 |
| `mock-llm.ts`（MOCK_USAGE 形状） | `mock-llm.ts:63-80`（V3 嵌套） | 一致 |

---

## 1. 目标与 M0 结论的两种入口（A 真命中 / B 理论值）

M0 出口是二选一（plan §2 / M0 §1.3）。M1 的代码是同一套（双形状归一 + fail-open + hash + report 全做），**区别只在“哪个指标是主指标、report 输出什么结论话术”**。两种入口的产出清单如下：

### 入口 A：真命中（M0 判 A：真实流量某 step 缓存字段值 > 0 且为有限数字）

前置：M0 归档三件套已回填到 plan §2 末尾（结论 A + 字段名 + 示例值 + 证据路径）。

| # | 产出 | 内容 | 验收 |
|---|---|---|---|
| A1 | usage 落盘含真值 | `step_finish` 行新增 `usage_cache_read: <n>`（n > 0 出现过）、`usage_input_total`、`usage_cache_source: "v2-flat"\|"v3-nested"`（§2） | 在新跑 trace（含真实流量）中 grep 到 `usage_cache_source` 且至少一行 `usage_cache_read > 0` |
| A2 | assembly hash 三元组 | 每 `step_finish` 行带 `assembly_system_hash/tools_hash/prefix_hash`（§3、§4） | 同输入同 hash；report 能读到 |
| A3 | report 真命中看板（主指标） | per-session / per-day 表含 `hitRate = ΣcacheRead / Σinput`（§5 公式 F1），数字非空 | 在有 A1 数据的目录上跑通，`hitRate` 为有限小数（0–1） |
| A4 | report 理论值（顺手出） | 同表含 `prefixStableRate`（§5 公式 F2） | 与真命中率同表输出，供下阶段（动提示词）做对比基线 |
| A5 | 基线归档 | `plan/tmp/{YYYY-MM-DD}-m1-baseline.md`：真命中率基线 + 理论值基线 + 样本量（requests 数） | M2/M6 可直接引用 |

### 入口 B：理论值（M0 判 B：无字段 / key 有名无值 / 恒零 / 伪字段；含“弱 A 记 B”。当前最可能入口）

| # | 产出 | 内容 | 验收 |
|---|---|---|---|
| B1 | usage 落盘 fail-open | `step_finish` 行新增 `usage_cache_read: null`、`usage_cache_source: "absent"`，不断言失败、不抛错（§2） | 在现有 mock + 存量形状 trace 上跑通；无字段时 `null` key 存在（注意不是缺 key——`JSON.stringify({a: undefined})` 丢 key，`{a: null}` 保留，见 §0.1-4） |
| B2 | assembly hash 三元组（同 A2） | 同 A2 | 同 A2 |
| B3 | report 理论可命中率（主指标） | per-session / per-day 表含 `prefixStableRate`（§5 公式 F2）；`hitRate` 列输出 `null` 并标注 `no-cache-field (M0=B)`，不得输出 0 冒充“测得 0 命中” | 在现有 trace（含 `data-test` 递归）上跑通并产出基线数字（plan §3 验证项“跑通并产出基线数字”即指此） |
| B4 | 基线归档（同 A5，但主指标是理论值） | `plan/tmp/{YYYY-MM-DD}-m1-baseline.md`：`hitRate: null (M0=B)` + `prefixStableRate` 基线 + 样本量 | 下阶段每一刀（动提示词）前后对比此表 |
| B5 | 后续项记录 | “换直连/问代理要字段”记为后续项（plan §10 风险 1 已预告），M1 内不做 | 归档一句话即可 |

**共同点**：A/B 都要做 §2+§3+§4+§5 全部四件套；都不改发送字节（§7）；回滚都是纯加法 revert（§8）。

---

## 2. usage 读取函数设计（只读 usage，不改发送）

### 2.1 放哪个文件、为什么

- **新文件**：`packages/backend/src/agents/usage-cache.ts`（纯函数模块，无副作用，不 import 任何 service/agent-flow/chat-service，避免循环依赖）。
- **为什么不直接写在 `agent-flow.ts` 内联**：M0 TC1 已指出回调目前内联在流程函数中、难以单独测试；抽纯函数后单测可直测归一逻辑（§6 TC1/TC2），且 `stepTimings` 聚合与 retry 路径未来可复用同一归一口径而不复制分支。
- **为什么不放 `assembly-hash.ts`**：职责分离——`assembly-hash.ts` 管“发送了什么”（prompt 侧），`usage-cache.ts` 管“计费了什么”（账单侧）。两个纯函数文件各自小于 50 行，符合单文件单职责。
- 行数预算：`usage-cache.ts` 约 40 行（含注释）；`agent-flow.ts` 改动约 +8 行（调用 + 落盘字段）。

### 2.2 函数签名（TypeScript，纯 ESM）

```ts
// packages/backend/src/agents/usage-cache.ts
export type UsageCacheSource = "v2-flat" | "v3-nested" | "absent";

export interface UsageCacheReading {
  /** 缓存读 token 数；缺席/非法一律 null（fail-open，禁止 undefined——JSON 会丢 key）。 */
  cacheRead: number | null;
  /** 输入总量口径（见 §2.4 语义说明）；缺席/非法一律 null。 */
  inputTotal: number | null;
  /** 命中哪个形状分支；调用方原样落盘，供 report 选择分母口径。 */
  source: UsageCacheSource;
}

/** 双形状归一 + fail-open。只读 usage，不抛错（输入任何形状含 null/undefined 都返回 absent）。 */
export function extractCacheUsage(usage: unknown): UsageCacheReading;
```

调用点（`agent-flow.ts:782-792` 内，伪代码，实际变量名以工作树为准）：

```ts
import { extractCacheUsage } from "./usage-cache.js";
// ...在 if (stepResult.usage) 块内，现有三行之后追加（现有行一字不动）：
const cacheReading = extractCacheUsage(stepResult.usage);
stepFinishData.usage_cache_read = cacheReading.cacheRead;
stepFinishData.usage_input_total = cacheReading.inputTotal;
stepFinishData.usage_cache_source = cacheReading.source;
```

只加三个 key；现有 `usage_input/usage_output/usage_total/raw_keys/inputTokens/outputTokens` 行不动。`stepTimings` 不动（进 SSE/前端契约，动它会扩大爆炸半径，留给后续阶段按需做）。

### 2.3 双形状归一分支（含 undefined-drop 对策）

```ts
export function extractCacheUsage(usage: unknown): UsageCacheReading {
  const ABSENT: UsageCacheReading = { cacheRead: null, inputTotal: null, source: "absent" };
  if (typeof usage !== "object" || usage === null) return ABSENT;
  const u = usage as Record<string, unknown>;

  // 分支 1 — V3-nested（mock-llm 形状）：inputTokens 为对象。优先判，避免数字分支误吞。
  const it = u.inputTokens;
  if (typeof it === "object" && it !== null) {
    const o = it as Record<string, unknown>;
    const total = asFiniteNonNeg(o.total);
    const cacheRead = asFiniteNonNeg(o.cacheRead);
    if (total === null && cacheRead === null) return ABSENT;
    return { cacheRead, inputTotal: total, source: "v3-nested" };
  }

  // 分支 2 — V2-flat（生产存量形状）：inputTokens 为数字，缓存读在顶层 cachedInputTokens。
  if (typeof u.inputTokens === "number" || typeof u.cachedInputTokens === "number") {
    const total = asFiniteNonNeg(u.inputTokens);
    const cacheRead = asFiniteNonNeg(u.cachedInputTokens);
    if (total === null && cacheRead === null) return ABSENT;
    return { cacheRead, inputTotal: total, source: "v2-flat" };
  }

  // 分支 3 — P2/P3 兜底（M0 §1.2 的 raw/providerMetadata）：只读不动结构。
  // 需现场确认：@ai-sdk/openai responses 协议的确切映射路径。
  const raw = u.raw as Record<string, unknown> | undefined;
  const hit = asFiniteNonNeg(raw?.prompt_cache_hit_tokens)
    ?? asFiniteNonNeg((raw?.prompt_tokens_details as Record<string, unknown> | undefined)?.cached_tokens);
  if (hit !== null) {
    const total = asFiniteNonNeg(u.inputTokens);
    return { cacheRead: hit, inputTotal: total, source: "v2-flat" };
  }
  return ABSENT;
}

function asFiniteNonNeg(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}
```

关键约束（源自 M0 §3.6 + §6 TC1）：

1. **禁用 `JSON.parse(JSON.stringify(...))` 做存在性判断**——该手法丢 `undefined` key。存在性用 `typeof` + `in`/`Object.hasOwn` 判断。
2. **分支顺序固定**：先对象（V3）后数字（V2），`typeof` 一刀切分，不误判。
3. **fail-open**：任何非法输入一律返回 `ABSENT`，**不抛错**（`NaN/Infinity` 判非法）。
4. **只读 usage，不改发送**：不触 `stepResult` 其他字段，不触 `streamOptions`。
5. **不做 disjoint 假设**：只透传、不重算（不做减法、不拼 billed total）。分母口径留给 report 侧显式声明（§5 公式 F1 注记）。

### 2.4 语义注记（落盘字段字典，供 report 与归档引用）

| 落盘 key | 含义 | V2-flat 来源 | V3-nested 来源 |
|---|---|---|---|
| `usage_cache_read` | 缓存读 token 数（对标 `cacheReadTokens`） | `usage.cachedInputTokens` | `usage.inputTokens.cacheRead` |
| `usage_input_total` | 输入总量（分母用，不做 disjoint 减法） | `usage.inputTokens`（数字） | `usage.inputTokens.total` |
| `usage_cache_source` | 形状分支：`"v2-flat"\|"v3-nested"\|"absent"` | — | — |

---

## 3. assembly-hash.ts 设计（sha256 三元组）

### 3.1 文件与签名

- **新文件**：`packages/backend/src/agents/assembly-hash.ts`（纯函数，仅 import `node:crypto`，无其他依赖；50 行内）。
- **对标思想**：KV 缓存的命中单元正是 `(system, tools, messages)` 三元组按发送顺序构成的前缀。本 hash 的输入三元组必须与**实际发送顺序**同构，否则 hash 的"稳定"与网关 KV 的"命中"是两回事。

```ts
// packages/backend/src/agents/assembly-hash.ts
export interface AssemblyInput {
  system: string | undefined | null;
  /** chat-service 发 streamText 前的 tools 对象（key → AgentToolDef，含函数值，不可直接 JSON）。 */
  tools: Record<string, unknown> | undefined | null;
  /** chat-service 发 streamText 前的 messages 数组（含 ts，必须规范化）。 */
  messages: ReadonlyArray<unknown> | undefined | null;
}
export interface AssemblyHash {
  systemHash: string;
  toolsHash: string;
  prefixHash: string;  // systemHash|toolsHash|messagesHash 的再 hash
}
export function hashAssembly(input: AssemblyInput): AssemblyHash;
```

### 3.2 输入序列化（规范化规则，逐项）

1. **system**：`system ?? ""` → UTF-8 直接 `sha256`。不做 trim、不做换行归一化——**字节级原样**。
2. **tools（按 key 排序 + 函数剥离）**：
   - 取 `Object.keys(tools ?? {}).sort()`（ASCII tool 名，locale 无关）。
   - 每个 key 只投影可发送的稳定子集：`{ description, parameters }`。`execute` 函数与本地元数据不进 hash。
   - `parameters` 经 `stableStringify`（§3.3）序列化后拼接：`key + "\0" + description + "\0" + stableStringify(parameters)`，逐工具以 `"\n"` 连接后 `sha256`。
   - 空工具集 hash 定值，与"有工具"永不相等。
3. **messages（规范化，核心坑：`ts` 必须剔除）**：
   - messages 每条带 `ts`——hash 前投影为 `{role, content}` 白名单，丢弃 `ts` 及未来落盘字段。
   - `content` 字符串原样；非字符串经 `stableStringify`。
   - 逐条 `role + "\0" + contentStr`，以 `"\n"` 连接后 `sha256` 得 `messagesHash`；再 `sha256(systemHash + "|" + toolsHash + "|" + messagesHash)` 得 `prefixHash`。
   - **截断提示是发送内容的一部分**，原样进 hash。**C5-handoff 的 `excludeMessageIds` 过滤后**的消息进 hash（§4 快照点保证拿到过滤后数组）。

### 3.3 `stableStringify` 与 AI SDK 序列化不稳定预案

```ts
function stableStringify(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  const keys = Object.keys(v).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify((v as Record<string, unknown>)[k])}`).join(",")}}`;
}
```

- 排序内建第一版（plan §10-2 的规范化预案直接落地）。
- `undefined` 对象值跳过（与 `JSON.stringify` 对齐）；函数值跳过；数组中 `undefined` 转 `null`。
- 无循环 guard（发送侧数据无循环；取舍写进文件头注释）。
- 不引入 stable-stringify 依赖（20 行自实现，零依赖）。

### 3.4 输出示例（形状，非真值）

```json
{ "systemHash": "9f2c…64hex", "toolsHash": "41ab…64hex", "prefixHash": "c7e0…64hex" }
```

全小写 hex，长度恒 64。落盘 key 名见 §4（`assembly_` 前缀）。

---

## 4. 快照落点设计（二选一：chat-service 计算 + agent-flow 落盘，两段式）

plan §3 原文"chat-service 发送前调一次，hash 三元组进 stepFinishData/trace"细化为两段式：

| 候选 | 能否拿到真实发送字节 | 能否关联 trace/step | 分层/双模式影响 | 结论 |
|---|---|---|---|---|
| A. chat-service 发送前计算，hash 随返回值带回，agent-flow 写 trace | 能：`systemPrompt`、`tools`、`messages`（过滤+截断后）全在 `chatStream` 内 | agent-flow 有 `traceId` + `roundIndex`，合并写 `step_finish` 一行 | chat-service 不碰 trace；纯内存计算 | **采用** |
| B. 仅 agent-flow `onStepFinish` 处调 | 不能：只有 usage/finishReason 元数据，需重构"本 step 发送了什么"，必然漂移 | 易写 | 看似分层干净，实则 hash 输入是重构非实测 | **否决** |
| C. chat-service 直接写 trace | 能拿到字节 | chat-service 无 `traceId`，传参污染双模式共享层 | 破分层 | **否决** |

### 4.2 改动清单（共约 +25 行，纯加法）

1. **`chat-service.ts`（约 +12 行）**：静态 import `hashAssembly`；在 `streamText` 调用前、全部 `streamOptions` 组装完成后计算一次；返回值加 `assemblyHash` 字段（对象多字段向后兼容）。以"`streamOptions` 组装完成后的三个字段"为准写死，注释写明约束。
2. **`agent-flow.ts`（约 +10 行）**：`stepFinishData` 块内追加 `assembly_system_hash/tools_hash/prefix_hash`（`?? null` fail-open）。已知局限：多 step turn 只有首 step 快照（`prepareStep` 步间重拼不在 M1 快照内，M1 接受，M2 digest 门控补 step 级追踪）；report 按"每 trace 取首个非空三元组"折叠（§5）。retry 路径不强制落盘（无 `step_finish` 行可挂；注释写明）。
3. **trace 格式**：只加字段，不改现有 key、不新增事件类型。

---

## 5. cache-hit-report.mjs 设计

### 5.1 放置、运行、输入输出

- **文件**：`scripts/cache-hit-report.mjs`（仓库根 `scripts/`，纯 Node ESM，仅 `node:fs`/`node:path`，零第三方依赖）。
- **CLI**：`node scripts/cache-hit-report.mjs [--dir <trace根>] [--format table|json] [--out <path>]`；缺省扫描 `packages/backend/data/*/traces/` + `packages/backend/data-test/`（递归 walk，不假设层数，不可读目录 warn 跳过）。
- **行解析**：逐行 `JSON.parse`，失败行计 `parse_errors` 跳过；只处理 `event === "step_finish"`（requests 口径与 M0 §3 一致）。
- 表格纯 ASCII（`|`/`-`，避免宽字符对齐灾难）。

### 5.2 输出表结构

per-session 行（session 粒度 = 单 trace 文件）：`session | requests | cacheRead | input | hitRate | prefixStable | cache_rows`。
per-day 行：按行内 `ts` 取 `YYYY-MM-DD` 分组，加 `sessions` 列。末尾 `summary`：全库 totals + 两率 + `m0_entry`（A/B，由 `cache_rows > 0` 自动判定并打印）。

### 5.3 两公式

- **F1 真命中率（M0=A 才有）**：`hitRate = Σ(cacheRead_i) / Σ(inputTotal_i)`。分母注记：disjoint 未确认，report 不做减法假设，表注打印 `denominator: as-reported input total (disjointness unconfirmed)`；若确认 disjoint，改 report 一处即可，落盘数据无需重跑。
  - 无有效行 → `hitRate = null` 显示 `n/a`，**禁止输出 0**（0 是"测得零命中"，null 是"无账单"）。
- **F2 理论可命中率（M0=B 主指标）**：`prefixStableRate = 稳定相邻对数 / 总相邻对数`（同一用户目录文件时间序相邻 trace；systemHash+toolsHash 均相等且 prefixHash 相等记稳定，messages 比较退化为 prefixHash 相等性并显式标注近似；单文件序列记 `n/a (single)`）。
  - 对标映射：token-meter"usage 锚点 vs 启发式"二分——有账单用 F1，无账单用 F2，近似性写进表注。

### 5.4 退出码与 fail-open

目录不存在 exit 2；0 个 `step_finish` 打印空表 exit 0；单文件 parse 错误跳过坏行计 `parse_errors`，exit 0。

---

## 6. 测试用例

> 运行约束：mock 测试进 `npm test`（`run-tests.ts` 自动发现 `src/**/*.test.ts`，排除 `test-real`）；单文件调试 `node --import tsx --test <path>`，cwd=`packages/backend`。

### TC1 — 双形状归一单测（mock，必做，直测 `extractCacheUsage`）

- **前置**：不连网关；import `extractCacheUsage`。
- **步骤**：(1) V2-flat `{inputTokens:100, outputTokens:20, totalTokens:120, cachedInputTokens:60}`；(2) V3-nested `{inputTokens:{total:100,noCache:40,cacheRead:60,cacheWrite:0},...}`；(3) V2-flat 零命中 `cachedInputTokens:0`。
- **断言**：(1)(2) `{cacheRead:60, inputTotal:100, source}`；(3) `cacheRead:0` 有效值不归 absent。
- **失败含义**：归一分支写错，M1 必修。

### TC2 — 缺席 fail-open 单测（mock，必做）

- **步骤**：喂 `undefined`/`null`/`{}`/`{inputTokens:undefined,outputTokens:5}`/`{inputTokens:{total:undefined,cacheRead:undefined}}`/`{inputTokens:"100"}`/`{inputTokens:NaN,cachedInputTokens:Infinity}`。
- **断言**：全返回 `{cacheRead:null, inputTotal:null, source:"absent"}` 不抛错；`JSON.stringify(result)` 含 `"cacheRead":null`（undefined-drop 回归锁）。
- **失败含义**：fail-open 没做对，M1 必修。

### TC3 — hash 稳定性单测（mock，必做，直测 `hashAssembly`）

- **步骤**：(1) 同输入两次；(2) system 改一字；(3) tools 反序插入；(4) messages 仅改 `ts`；(5) parameters 不同 key 序。
- **断言**：(1) deepStrictEqual；(2) systemHash 变/toolsHash 不变/prefixHash 变；(3)(4)(5) 相关 hash 不变。
- **失败含义**：hash 输入未规范化，M1 必修。

### TC4 — report 精确计数（mock 脚本测试，必做）

- **前置**：`os.tmpdir()` 临时目录手写 2 文件 5 行 `step_finish`（P0/V3/无字段/零命中/坏行各覆盖）；report 以"可 import 函数 + 薄 CLI"实现（`export function summarizeTraceDir(dir)`）。
- **断言**：`requests===4`，`cacheRead===90`，`input===300`，`hitRate===0.3`，`cache_rows===3`，`parse_errors===1`。
- **失败含义**：report 口径与 §5 公式不一致，M1 必修。

### TC5（可选但推荐）— agent-flow 落盘集成（mock，走 mock-llm）

- **前置**：扩展 `mock-llm.ts` `buildUsage` 加 `cacheReadTokens` 透传（只动测试替身）+ 临时 `dataDir`。
- **步骤**：跑一轮 `executeAgentFlow`（mock，cacheRead 60），读落盘 JSONL；再跑一轮无缓存字段 mock。
- **断言**：`usage_cache_read===60`、`usage_cache_source==="v3-nested"`、`assembly_prefix_hash` 64 位 hex；第二轮 `usage_cache_read===null` 不抛错。
- **失败含义**：调用点接线错，M1 必修。

---

## 7. 金丝雀证明（发送字节零改动）

1. **结构证明**：diff 只允许三类——新增纯函数文件；`agent-flow.ts` 在 `onStepFinish` 回调内加赋值（`streamText` 发起之后）；`chat-service.ts` 在 `streamText` 前加纯内存计算（返回值不写回 `streamOptions`）。评审时 `git diff` 逐行验证。
2. **单测证明**：mock 单测用 `onCallOptions` 钩子捕获改动前后 `{system, messages, tools-keys}` 并 `deepStrictEqual`，进 `npm test`。
3. **录制 hash 零影响**：`npm test` 全绿即证明；若录制 hash 漂移说明有发送字节泄漏，M1 打回。

---

## 8. 回滚步骤

纯加法 revert（预计小于 15 分钟）：revert 两个加字段点；删新增三文件（+测试文件）；revert `mock-llm.ts` 扩展；`node scripts/test.mjs smoke` 全绿（M1 跨包按"修改较大"走）。已落盘新字段是普通 JSONL key，旧代码自动忽略；新 report 读旧 trace 按 absent 处理，无需迁移。

---

## 9. 执行清单（2 天）与需现场确认清单

| 时段 | 事项 | 产出 |
|---|---|---|
| Day1 上午 | §2 `usage-cache.ts` + TC1/TC2；`agent-flow.ts` 接线 | 单测绿 |
| Day1 下午 | §3 `assembly-hash.ts` + TC3；快照接线 + 金丝雀单测 | `npm test` 全绿 |
| Day2 上午 | §5 report + TC4；跑通现有 trace | 基线数字 |
| Day2 下午 | 基线归档 + plan 回填；smoke 全绿 | MS1 测量就绪 |

需现场确认：@ai-sdk/openai 映射路径；report 序列键；脚本放置目录；TC4 import 路径；TC5 mock 扩展形状；新日期 trace 优先规则。
