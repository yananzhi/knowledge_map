# M12 详细设计：聊天框命中率 UI 改版（对标 DSH StatsPills，双 pill + 弹窗）

> **实现状态（2026-09-19 核对，以代码为准）：❌ 完全未实现（0%）。** 无任何 M12 commit / 文件 / 测试；`CACHE_STATS_VER` 仍为 1，`SessionStatsBar` 仍是文本一行，`StatsPills`/`StatsDialog`/`StatsIcons` 不存在，i18n 无 `chat.stats*`。
> 本设计仍有效，是全量 Todo 中的独立前端任务，详见 [`../6. 现状以及todo.md`](../6.%20现状以及todo.md)。

> 上游：用户 2026-09-17 要求——聊天框下的缓存命中率 UI 太丑，对标 DeepSeek Harness：
> **两个带图标的 pill**（① 多少轮/多少步/每秒多少 Token；② 用了多少 Token/命中率），
> **每个点开都有弹窗**看明细。本文是独立小目标 M12 的分析 + 可执行计划（先定稿，不写码）。
>
> 对标源：`D:\work_dir\deepseek-harness\packages\client\ui-chat\src\client\chat\StatsPills.tsx`（359 行）、
> `token-format.ts`、`stat-dialog.ts`、`StatsPills.module.css`、`TurnUsagePanel.tsx`（均已逐行读过）。

---

## 0. 目标与非目标

### 0.1 目标（一句话）

把 `SessionStatsBar` 那一行纯文本（`ChatPanel.tsx:1776`，状态栏）换成**两个图标 pill**，
形态与交互照抄 DSH（pill + `aria-haspopup="dialog"` + 互斥弹窗），数据走我们 M7 已有口径：

```
[⚙ 3轮 12步 · 45.2 tokens/s]   [🛢 共 1.2M tokens · 命中 62.4%]
        ↓ 点击                            ↓ 点击
┌ 输出速度弹窗 ────────┐        ┌ 用量弹窗 ─────────────────┐
│ 输出速度  45.2 t/s    │        │ 共计      1,234,567 tokens │
│ 用时      32.1s       │        │ 输入（未缓存）  400,000    │
│ 轮数      3           │        │ 缓存命中    800,000        │
│ 步数      12          │        │ 输出         34,567       │
│ ── 逐轮 ────────────  │        └───────────────────────────┘
│ T1  12.4s  12.1 t/s 62% │
│ T2  …                 │
└───────────────────────┘
```

### 0.2 非目标（明确不做）

- **不动 `TurnStatsFooter`**（末条气泡下的"本轮"三数，`ChatPanel.tsx:1650`）——v1 只改状态栏那一行，避免范围蔓延。
- **不做 LLM/工具耗时拆分**（DSH 有 `llmMs/toolMs`，我们没有——见 §1.3，如实标"用时"不冒充）。
- **不做 TTFT**（我们没有首 token 计时）。
- **不引入图标库 / portal 库**（见 §1.4，用现有手法）。
- **不动 M7 口径定义**（hitRate 公式、four buckets 语义原样；只新增时长派生）。

---

## 1. 现状基线

### 1.1 我们有什么（数据）

`SessionCacheView`（`services/api/cache-stats.ts`，M7 T13，用户态端点返回体）：

```ts
totals: { requests, cacheRead, cacheWrite, uncachedInput, input, output,
          cache_rows, uncached_rows, parse_errors }   // ← 有量，无时长
hitRate: number | null
turns: [{ turn, turn_trace_id, requests, cacheRead, input, hitRate,
           prefix_hash, prefix_hit }]                 // ← 有量，无时长
agents: [...]
```

**结论：量全，时长零。** 速度（tokens/s）算不出来——这是 M12 唯一的后端工作（§4.1）。

### 1.2 我们有什么（组件）

| 组件 | 位置 | 现状 | 问题 |
|---|---|---|---|
| `SessionStatsBar` | `ChatPanel.tsx:1776`（状态栏，输入框上方） | 11px 纯文本按钮 `缓存 150 · 命中 60% · 2轮`，点开展开四桶英文行 | 无图标、无 pill 形、无弹窗、展开文案是未翻译的英文 |
| `TurnStatsFooter` | `ChatPanel.tsx:1650`（末条气泡下） | 静态文本，不可点 | v1 不动 |
| `formatCompact/formatHitRate` | `utils/cache-stats-format.ts` | K/M 紧凑 + floor 百分比（TC-M7-9 锁定） | 可用，需**新增**速度/精确数/时长函数（只加不改） |

### 1.3 DSH 有什么（机制剖析）

**两个 pill**（`StatsPills.tsx:1-6` 注释即契约）：

| pill | 图标 | 文案 | 弹窗内容 |
|---|---|---|---|
| TimePill（gauge） | `IconGaugeOutline16` | `{turns}轮 {steps}步 · {tps} tokens/s` | LLM 用时 / 工具用时 / 平均 TTFT / 输出速度 |
| UsagePill（database） | `IconDatabaseOutline16` | `共 {total} · 命中 {pct}%` | 标题精确总量 + 输入（未缓存）/ 缓存命中 / 缓存写入（非零才显示）/ 输出 |

**四条值得抄的纪律**（每条后面跟我们的落地）：

1. **无数据时降级为纯文本，不开空弹窗**（`:163-172`：无任一计时字段 ⇒ 渲染 `span` 而非 `button`）。
   → 我们：无时长数据时 Pill1 只显示"轮/步"，不可点。
2. **两弹窗互斥**（`:321` 一个 `openPill` 状态）。
   → 我们：父组件持 `openPill: 'time' | 'usage' | null`。
3. **无 token 活动整行不渲染**（`:330-332`：steps==0 且无计费 ⇒ `return null`）。
   → 我们：沿用现有 `view==null || hitRate==null → null`（`SessionStatsBar.tsx:16`）。
4. **百分比永不把部分命中凑成 100%**（`token-format.ts:59-98`，整套 honest-rounding）。
   → 我们：`formatHitRate` 已是 floor 纪律（`cache-stats-format.ts:19-25`），**沿用，不另起一套**。

**不抄的三样**：① `createPortal` + 锚点测量库（我们没有 `dsh-client-ui-primitives`，用 fixed 定位代替，见 §4.3）；
② CSS modules 主题变量（我们是内联 style + 硬编码色）；③ `sessionStats`/`tokenUsage` 双投影数据源（我们是 M7 单端点）。

### 1.4 我们的 UI 词汇表（设计必须用的）

- 图标 = **内联 `<svg>`**（无图标库）：`viewBox="0 0 24 24" fill="none" stroke="currentColor"
  strokeWidth="2"`（`LeftSidebar`/`MobileBottomNav`/`NodeSearch` 通行写法）。新加两个 14px 图标组件即可。
- 弹窗先例 = `PrivacyPolicy`（600px + zIndex 200/201）、`ImportModal`（520px + 步骤机）。
  Stat 弹窗更小更轻 ⇒ **fixed 小面板**（见 §4.3），不套用 600px 模态。
- i18n 三语言 + `{{var}}` 插值（`common.*` 有 save/cancel/close/back 可复用）。
- 双布局：`useIsMobile()`；弹窗 desktop 320px / mobile 全宽底部。

---

## 2. 差距 → 工作项映射

| # | 差距 | 工作项 | 在哪做 |
|---|---|---|---|
| G1 | **无时长数据** ⇒ 速度算不出 | 派生层加 `duration_ms`（trace 行 ts 首尾差）+ `wall_ms` 合计；文件 `ver: 1→2`（读端兼容旧文件） | 后端 `cache-stats-service.ts` |
| G2 | 无 pill 形、无图标 | 新 `StatsPills.tsx`（两 pill + 互斥态）+ `GaugeIcon`/`DatabaseIcon` 内联 SVG | 前端 ChatPanel 目录 |
| G3 | 无弹窗 | 新 `StatsDialog.tsx`（fixed 面板 + Esc/外部关闭 + a11y）+ 两份内容表 | 前端同上 |
| G4 | 无速度/精确数/时长格式化 | `cache-stats-format.ts` **追加** `formatTokensPerSecond` / `formatExactTokens` / `formatDuration`（原两函数一字不动，TC-M7-9 继续锁） | 前端 utils |
| G5 | 文案缺失 | `chat.stats*` 新 key × 三语言 | `i18n/*.json` |
| G6 | 旧组件与旧测试 | `SessionStatsBar` 替换 → 新测试迁移后**删除旧文件**（不留两套） | 前端 |

---

## 3. 详细设计

### 3.1 数据契约（后端）

**`cache-stats/<sessionId>.json` 版本 `ver: 1 → 2`**（⚠️ M7 README 冻过 `ver: 1`，本次是显式解冻，
解冻条件 = 本节的兼容三条，执行人必须逐条满足）：

```jsonc
{
  "ver": 2,
  "session_id": "s_1",
  "totals": { /* 原有字段原样 */ "wall_ms": 32100 },       // ← 新增：各轮 duration 之和
  "turns": [
    { /* 原有字段原样 */ "duration_ms": 12400, "output": 150 }  // ← 新增：该轮首尾 trace 行 ts 差
  ]
}
```

派生规则（`cache-stats-service.ts` group-by 内）：
- `duration_ms[turn] = max(ts) − min(ts)`（归属该 `turn_trace_id` 的全部 trace 行；无 ts 行 ⇒ `null`）。
-  wall 用时**只含 LLM+工具混合墙钟**，**不得**标注为"LLM 用时"/"解码用时"（我们没有拆分数据，诚实命名）。
- `wall_ms = Σ 已知 duration_ms`；任一轮缺失不污染合计（缺失轮按 0 计但打标？——**决定：缺失轮不计入，`wall_ms` 照常求和**，弹窗不展示"部分缺失" subtleties，速度按已知口径算）。
- 速度（展示层算，不落盘）：`tps = output / (wall_ms / 1000)`；`wall_ms` null/0 ⇒ `null`（Pill1 降级为无速度）。

兼容三条（解冻 `ver: 1` 的代价）：
1. **读端容忍**：`ver` 缺席/为 1 ⇒ `duration_ms`/`wall_ms` 读作 `null`（旧文件照常用，只是 Pill1 无速度）。
2. **写端恒 2**：新派生一律写 `ver: 2`。
3. **报表兼容**：`scripts/cache-hit-report.mjs --group-by session` 对新增字段**忽略**（默认输出逐字节冻结，M7 Phase C 已锁）。

### 3.2 Pill 文案（精确到标点）

```
Pill1 [gauge icon]  {turns}轮 {steps}步 · {tps} tokens/s
  turns = view.turns.length；steps = Σturns.requests（M7 语义：requests = step_finish 行数）；
  无 wall_ms ⇒ 退化为 "{turns}轮 {steps}步"（纯文本，不可点，抄 DSH :163-172）
Pill2 [database icon]  共 {formatCompact(input+output)} · 命中 {formatHitRate(hitRate)}
  输入输出总量（DSH 同款"prompt+output 全量"口径，StatsPills.tsx:243）
```

### 3.3 弹窗内容（精确到行）

**Pill1 → 时间与速度**（标题带 gauge 图标）：

```
输出速度    45.2 tokens/s
用时        32.1s
轮数        3
步数        12
── 逐轮 ──
T1   12.4s   150 out   12.1 t/s   62.0%
T2   …（turns[] 逐行：turn 号 / duration / output / 该轮速度 / hitRate）
```

**Pill2 → 用量**（标题精确总量 + database 图标）：

```
共计 1,234,567 tokens        ← 精确数（千分位），标题行右侧
输入（未缓存）  400,000
缓存命中        800,000
缓存写入        …（非零才显示，抄 DSH :300-305）
输出             34,567
```

行标签复用现有 i18n 语义（input/cacheRead/uncached/output 与 M7 四桶同名，避免两套叫法）。

### 3.4 组件拆分与定位

| 文件 | 职责 | 行数预算 |
|---|---|---|
| `ChatPanel/StatsPills.tsx`（新建） | 两 pill + `openPill` 互斥态 + 无数据 `return null`（DSH :330-332 同款门） | ~150 |
| `ChatPanel/StatsDialog.tsx`（新建） | fixed 弹窗壳：定位/ Esc / 外部点击关闭 / `role="dialog"` + `aria-modal` | ~90 |
| `ChatPanel/StatsIcons.tsx`（新建） | `GaugeIcon` / `DatabaseIcon`（14px 内联 SVG，stroke currentColor） | ~40 |
| `utils/cache-stats-format.ts`（追加） | `formatTokensPerSecond` / `formatExactTokens` / `formatDuration` | +~40 |
| `ChatPanel.tsx`（改 1 处） | `:1776` 的 `<SessionStatsBar>` 换成 `<StatsPills>` | 1 行 |
| 删除（迁移后） | `SessionStatsBar.tsx` + 其内联展开逻辑（弹窗替代） | −41 |

弹窗定位（无 portal 库，用 fixed）：
```
desktop: position fixed；bottom: 输入框条高度 + 8；水平居中于聊天列；width 320；zIndex 300；
mobile:  left 12 / right 12（全宽）；bottom 同上。
关闭：Esc + 外部 pointerdown（portaled panel 算"内部"的等价实现：检查 event.target 是否在 rootRef/panelRef 内）。
a11y：button aria-haspopup="dialog" + aria-expanded + 全文 aria-label；dialog role + aria-label；`·` 分隔符 aria-hidden（抄 DSH :157/:262）。
```

图标 SVG（Lucide gauge/database 路径，stroke 化，14px；Lucide 为 ISC 许可，执行时在文件头注明来源）：

```tsx
// GaugeIcon — 仪表盘 + 指针
<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
     strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
  <path d="m12 14 4-4" />
  <path d="M3.34 19a10 10 0 1 1 17.32 0" />
</svg>
// DatabaseIcon — 数据库圆柱
<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
     strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
  <ellipse cx="12" cy="5" rx="9" ry="3" />
  <path d="M3 5v14a9 3 0 0 0 18 0V5" />
  <path d="M3 12a9 3 0 0 0 18 0" />
</svg>
```

### 3.5 i18n key 清单（`chat.stats*`，三语言）

| key | zh-CN | 用途 |
|---|---|---|
| `chat.statsTurns` | `{turns}轮` | Pill1 |
| `chat.statsSteps` | `{steps}步` | Pill1 |
| `chat.statsSpeed` | `{tps} tokens/s` | Pill1（tps 已格式化数字） |
| `chat.statsTotal` | `共 {total}` | Pill2 |
| `chat.statsHit` | `命中 {rate}` | Pill2 |
| `chat.statsTimeTitle` | `时间与速度` | 弹窗1标题 |
| `chat.statsUsageTitle` | `用量明细` | 弹窗2标题 |
| `chat.statsSpeedRow` | `输出速度` | 弹窗1行 |
| `chat.statsWallRow` | `用时` | 弹窗1行 |
| `chat.statsTurnsRow` | `轮数` | 弹窗1行 |
| `chat.statsStepsRow` | `步数` | 弹窗1行 |
| `chat.statsPerTurn` | `逐轮` | 弹窗1分区 |
| `chat.statsExactTotal` | `共计 {total} tokens` | 弹窗2标题值（精确数） |
| `chat.statsInputRow` | `输入（未缓存）` | 弹窗2行 |
| `chat.statsCacheReadRow` | `缓存命中` | 弹窗2行 |
| `chat.statsCacheWriteRow` | `缓存写入` | 弹窗2行 |
| `chat.statsOutputRow` | `输出` | 弹窗2行 |

### 3.6 状态与数据流（前端）

```
ChatPanel（cacheView: SessionCacheView | null，已有轮询刷新）
  └─ StatsPills view={cacheView} t={t}
       ├─ view==null || hitRate==null → null（沿用 SessionStatsBar:16 门）
       ├─ state openPill: 'time' | 'usage' | null（互斥，抄 DSH :321）
       ├─ TimePill：counts + tps（无 wall_ms → 纯文本 span，不可点）
       │     └─ open → StatsDialog（summary 4 行 + 逐轮表）
       └─ UsagePill：total + hit（恒为 button，有 token 即有明细可看）
             └─ open → StatsDialog（标题精确数 + 4~5 行 dl）
```

**关键点**：数据仍走 `apiGetSessionCacheStats` 同一端点（字段只增不改，老前端兼容）；
`TurnStatsFooter` 不动；`SessionStatsBar.test.tsx` 的用例迁移到新组件后删旧文件。

---

## 4. 测试用例

| 编号 | 场景 | 期望 | 层级 |
|---|---|---|---|
| TC-M12-1 | ver1 旧文件读端 | durations 全 null；Pill1 显示"轮/步"纯文本且**不可点** | 后端单测 |
| TC-M12-2 | duration 派生 | 同 turn 首尾 ts 差 == duration_ms；无 ts 行 ⇒ null | 后端单测 |
| TC-M12-3 | wall_ms 合计 | 缺失轮不计入；全缺失 ⇒ null | 后端单测 |
| TC-M12-4 | report 脚本默认输出 | 新增字段被忽略，逐字节与改前一致 | 后端单测 |
| TC-M12-5 | 两 pill 渲染 | 文案 == §3.2；图标 14px；`·` 有 aria-hidden | 组件测 |
| TC-M12-6 | 互斥 | 点 Pill1 再点 Pill2 ⇒ 只剩一个 dialog | 组件测 |
| TC-M12-7 | Esc / 外部点击 | dialog 关闭 | 组件测 |
| TC-M12-8 | 无 wall_ms | Pill1 为 span（非 button），无 dialog | 组件测 |
| TC-M12-9 | view null / hitRate null | 整行 null | 组件测 |
| TC-M12-10 | 精确数与速度格式 | `formatExactTokens(1234567)` 千分位；`formatTokensPerSecond` 保留 1 位小数；`formatDuration` <60s 显示 `45.2s` | 单测 |
| TC-M12-11 | hitRate 纪律回归 | TC-M7-9 原用例不改一行仍全绿（`formatHitRate` 未动） | 单测 |
| TC-M12-12 | 移动端 | 弹窗全宽 bottom sheet 形态；pill 行不溢出 | 组件测 |
| TC-M12-13 | cacheWrite==0 | 用量弹窗**无此行**（抄 DSH :300） | 组件测 |

---

## 5. 风险与红线

| # | 风险 | 缓解 |
|---|---|---|
| R1 | **`ver: 1` 冻结被打破**（M7 README 跨阶段契约） | 本次是显式解冻：§3.1 兼容三条逐条满足 + 本表 + TC-M12-1/4 双锁；旧文件行为零变化 |
| R2 | turn wall 含工具等待，被误读为"解码速度" | 文案只写"输出速度"/"用时"，**永不出现"LLM"/"解码"字样**；文档写明与 DSH `decodeMs` 口径的差异 |
| R3 | trace 行 ts 精度（ISO 字符串毫秒）导致短轮 duration=0 | `wall_ms=0 ⇒ tps=null` 降级（除零保护）；短轮本就无意义速度 |
| R4 | 子 agent/planner 行计入 turn 时长 | 与 M7 口径一致（cache 口径本来就含它们）；弹窗逐轮表可展开 agents（v1 不做，留白） |
| R5 | `SessionStatsBar` 删除导致旧测试挂 | 先迁移用例到新组件测试，再删文件（同一次提交内完成，不留中间态） |

### 红线

1. `formatCompact` / `formatHitRate` **一字不动**（TC-M7-9 锁）。
2. M7 口径（hitRate 公式、四桶语义）不动；只加时长派生。
3. `SessionCacheView` 现有字段**只增不改**（老版本前端/Debug 页兼容）。
4. 不动 `CURRENT_DATA_VERSION`（cache-stats 是派生文件，非源数据）。
5. 不引入新依赖（图标手写 SVG，定位手写 fixed）。

---

## 6. TODO 实施清单

| T | 内容 | 验证 |
|---|---|---|
| T1 | 后端：group-by 加 `duration_ms` + `wall_ms`，写 `ver: 2`，读端兼容 ver1 | TC-M12-1/2/3 |
| T2 | 后端：report 脚本忽略新字段（默认输出字节冻结） | TC-M12-4 |
| T3 | 前端 utils：追加三个 format 函数 | TC-M12-10/11 |
| T4 | 前端：`StatsIcons.tsx` + `StatsDialog.tsx` | TC-M12-7 |
| T5 | 前端：`StatsPills.tsx`（两 pill + 互斥 + 降级） | TC-M12-5/6/8/9/13 |
| T6 | 前端：i18n 三语言 key + `ChatPanel.tsx:1776` 换装 | TC-M12-12 |
| T7 | 迁移 `SessionStatsBar.test.tsx` 用例 → 删旧文件 | 全绿 |
| T8 | `node scripts/test.mjs smoke` 全绿；桌面+移动截图归档 | 有凭证 |

**预计体量**：后端 ~60 行（含测试 ~150 行）；前端 ~300 行（含测试 ~250 行）。**独立可交付**（不依赖 M8–M11 任一）。

---

## 7. 出口标准

1. TC-M12-1..13 全绿；TC-M7-9 原用例不改一行仍绿。
2. 真实会话：状态栏显示两 pill（含图标）；各点开一次弹窗，内容 == §3.3。
3. 无时长旧数据：Pill1 降级纯文本，不可点，不崩。
4. `smoke` 全绿；桌面 + 移动截图各一张归档 `plan/tmp/`。
5. 零提示词/工具/`CURRENT_DATA_VERSION` 改动；report 默认输出字节不变。

---

## 附：关键文件锚点

**DSH（只读参考，勿改；行号以 2026-09-14  checkout 为准）**
- `packages/client/ui-chat/src/client/chat/StatsPills.tsx`（两 pill `:138/:236`、互斥 `:321`、降级 `:163`、门 `:330`）
- `token-format.ts`（紧凑 `:9`、精确数 `:23`、honest 百分比 `:67`）
- `stat-dialog.ts`（锚点定位 `:43`、外部关闭 `:55`、Esc `:58`）
- `StatsPills.module.css`（pill 形 `:24-45`、hover `:53-57`）
- `TurnUsagePanel.tsx`（逐轮表形态参考）

**我们（改动面）**
- 挂载点：`packages/frontend/src/components/ChatPanel/ChatPanel.tsx:1776`（状态栏）、`:1650`（footer，**不动**）
- 现状组件：`SessionStatsBar.tsx`（41 行，替换）、`TurnStatsFooter.tsx`（25 行，不动）
- 格式：`packages/frontend/src/utils/cache-stats-format.ts`（25 行，只追加）
- 测试：`SessionStatsBar.test.tsx`（76 行，迁移后删）、`DebugPage.cache-hit.test.tsx`（标题列，不动）
- 数据：`packages/frontend/src/services/api/cache-stats.ts`（加可选字段）、后端 `services/cache-stats-service.ts`（派生 + ver2）、`scripts/cache-hit-report.mjs`（忽略新字段）
- i18n：`packages/frontend/src/i18n/{zh-CN,zh-TW,en-US}.json`（`chat.stats*`）
