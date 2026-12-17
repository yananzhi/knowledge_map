# M12 实现级详细设计：聊天框命中率 UI 改版（对标 DSH 双 pill + 互斥弹窗）

> 实现状态（2026-09-20，以代码为准）：✅ 已实施（`1dd2501` 后端派生＋`b60616d` 前端三组件/i18n/换装，smoke 全绿 185s）。
> 状态（设计时）：**实现级详细设计（只写文档，不改任何代码 / JSON / i18n）**。
> 归属：任务 B1（`docs/全面skill化/6. 现状以及todo.md` 表格首行），上游主输入 `docs/全面skill化/5. 基础设施plan_2/M12-聊天框命中率UI详细设计.md`（下称 M12 原文档）。
> 目标读者：另一个 session。本文做到「照着做即可，不必再回读 M12 原文档」，但所有「与原文档不一致处」在 §2.5 逐条列明。
> 约束：纯 ESM；禁 `any`；双模式（desktop/server）不可互伤；路径统一 `path.join`；Node v20.19.1；纯中文；无 emoji。
> 前置事实（2026-09-19 已核实）：M12 当前 **0% 未实现**，后端 / 前端 / i18n 零改动。

---

## 1. 背景与目标

### 1.1 一句话目标

把 `ChatPanel` 输入框上方那一行纯文本缓存状态（`SessionStatsBar`，`ChatPanel.tsx:1786`）换成**两个带内联 SVG 图标的 pill**，形态与交互对标 DeepSeek Harness（DSH）的 `StatsPills`：两个 pill 各自点开一个**互斥弹窗**看明细，数据继续走 M7 已有的用户态端点 `GET /api/chat/:userId/sessions/:sessionId/cache-stats`。

```
[仪表盘 3轮 12步 · 45 tokens/s]      [数据库 共 1.2M · 命中 62.4%]
        ↓ 点击                                ↓ 点击
输出速度 / 用时 / 轮数 / 步数 / 逐轮表      共计精确数 / 输入(未缓存) / 缓存命中 / 缓存写入 / 输出
```

### 1.2 当前 UI 的问题（M12 原文档 §1.2 已定性）

- 无图标、无 pill 形（11px 纯文本按钮）；
- 点击后展开的是**未翻译的英文**四桶行（`requests 3 · cache 90 · uncached 60 · output 40`，`SessionStatsBar.tsx:35-36`）；
- 无速度、无弹窗、无逐轮明细、无精确数（千分位）。

### 1.3 本文要实现的范围

1. 后端派生层新增时长字段：`turns[].duration_ms`、`turns[].output`、`totals.wall_ms`；`CACHE_STATS_VER 1→2`。
2. 前端新增 `StatsIcons.tsx` / `StatsDialog.tsx` / `StatsPills.tsx` 三个组件，`cache-stats-format.ts` 追加三个纯函数。
3. i18n 三语言新增 `chat.stats*` 共 17 个 key。
4. `ChatPanel.tsx` 一处换装；迁移 `SessionStatsBar.test.tsx` 用例后删除旧组件与旧测试。

### 1.4 明确不做（M12 原文档 §0.2，本文沿用）

- 不动 `TurnStatsFooter`（`ChatPanel.tsx:1660`，末条气泡下的本轮两数）；
- 不做 LLM / 工具耗时拆分（我们没有该数据，文案只写「用时 / 输出速度」，永不写「LLM / 解码」）；
- 不做 TTFT；不引入图标库 / portal 库 / 定位库；
- 不动 M7 口径（`hitRate` 公式、四桶语义）；不动提示词 / 工具 / trace 格式；不动 `CURRENT_DATA_VERSION`。

---

## 2. 现状取证与勘误

### 2.1 后端取证（逐行核实）

| 事实 | 证据 |
|---|---|
| 派生文件版本仍为 1 | `packages/backend/src/services/cache-stats-service.ts:24` `export const CACHE_STATS_VER = 1;` |
| `TurnStat` 无 `duration_ms`、无 `output` | 同文件 `:41-50`（字段仅 turn / turn_trace_id / requests / cacheRead / input / hitRate / prefix_hash / prefix_hit） |
| `totals` 无 `wall_ms` | 同文件 `:58-62` |
| turns 由 `groups.byTurn` 映射而来 | 同文件 `:171-180` |
| `TurnGroupSummary` 已算出 `output` 与分组键 `key`（只是没写进 `TurnStat`） | `packages/backend/src/services/cache-hit-aggregate.ts:23-35`（`key` / `output`），`:180-198` 排序与生成 |
| `groupStepFinishRows` **只把 `event === "step_finish"` 的行放进 byTurn[].rows** | 同文件 `:157` `const finishes = rows.filter((r) => r["event"] === "step_finish");` |
| 读端对 ver 不符是「丢弃重算」而非「懒补」 | `cache-stats-service.ts:236-238` `cached.ver !== CACHE_STATS_VER → rebuildSessionStats(...)` |
| 写端恒写常量版本 | 同文件 `:184` `ver: CACHE_STATS_VER` |
| report 脚本**根本不读** `cache-stats/*.json` | `scripts/cache-hit-report.mjs:133-187` 自行遍历 trace `.jsonl` 并 `summarizeRows` 聚合 |
| 端点原样透传视图（改字段无需改路由） | `routes/cache-stats-routes.ts:44`、`routes/debug-routes.ts:336` 均 `return await readSessionStats(...)` |

结论：后端**唯一新增计算**是「按 turn 取 ts 首尾差」，落点是 `cache-stats-service.ts` + 一个纯函数；路由 / 脚本零改动。

### 2.2 前端取证（逐行核实）

| 事实 | 证据 |
|---|---|
| 旧组件是纯文本、英文展开 | `packages/frontend/src/components/ChatPanel/SessionStatsBar.tsx` 全 41 行；门控在 `:16`；文案在 `:30-31`；英文四桶在 `:35-36` |
| 旧测试 76 行含 footer 用例 | `SessionStatsBar.test.tsx:26-75` |
| footer 组件 | `TurnStatsFooter.tsx`（25 行，不动） |
| 格式化只有两函数 | `utils/cache-stats-format.ts:11-25`（`formatCompact` / `formatHitRate`，TC-M7-9 锁定） |
| 挂载点 | `ChatPanel.tsx:30` import；`:1786` `<SessionStatsBar view={cacheView} t={t} />`（状态栏 div 从 `:1774` 起） |
| footer 挂载点 | `ChatPanel.tsx:1660-1665`（在末条 assistant 气泡内） |
| 数据流 | `cacheView` state `:238`；`refreshCacheView` `:239-245`；会话打开 GET `:266-268`；`done` 后刷新 `:463` |
| `isMobile` 已在 ChatPanel 内 | `ChatPanel.tsx:177` `const isMobile = useIsMobile();` |
| `t` 的可插值签名已有先例 | `SkillsPanel/SkillsSection.tsx:241`、`SkillEditorModal.tsx:35`、`WrongbookViewer.tsx:43` 均用 `(key: string, options?: Record<string, unknown>) => string` |
| 现成 fixed 弹层先例（无 portal 库） | `guidance-popover/GuidancePopover.tsx`（收 `anchorRect: DOMRect`，`position: fixed`，外部 `mousedown/touchstart` 关闭，移动端底部 sheet） |
| 三个新组件均不存在 | 全仓 grep `StatsPills|StatsDialog|StatsIcons` 无组件文件 |

### 2.3 i18n 取证

- `chat` 段三语言均存在：`zh-CN.json:539`、`en-US.json:539`、`zh-TW.json:532`。
- 旧 key 仅 5 个：`chat.cacheStats` / `cacheStatsTitle` / `cacheHit` / `cacheTurns` / `cacheThisTurn`（zh-CN `:546-550`）。
- **无任何 `chat.stats*`**。
- i18n 插值前缀为 `{{var}}`（`i18n/index.ts` 用 i18next 默认）；测试在 `vitest-setup.ts` 全局 init（zh-CN）。

### 2.4 挂载点勘误（M12 原文档写的行号已过时）

| M12 原文档 | 实际 | 说明 |
|---|---|---|
| `ChatPanel.tsx:1776`（状态栏） | `ChatPanel.tsx:1786` | `<SessionStatsBar>` 实际行；状态栏外层 div 从 `:1774` 起 |
| `ChatPanel.tsx:1650`（footer） | `ChatPanel.tsx:1660` | `<TurnStatsFooter>` 实际行 |
| 未提 | `ChatPanel.tsx:30` | import 行，换装时一并改 |

### 2.5 与原 M12 文档不一致 / 必须澄清的 8 处（实施前先读）

1. **逐轮明细需要 `turns[].output`，但原文档正文没把它列为新建字段。** M12 §3.3 的逐轮行含 `150 out`，§3.1 的 JSONC 也写了 `"output": 150`，但 §1.1 / G1 / T1 / §3.4 都只提 `duration_ms`。**决定：后端 `TurnStat` 与前端 `SessionCacheTurnStat` 同时新增 `output`**（值直接取已算好的 `TurnGroupSummary.output`，零额外成本），否则逐轮速度 / 输出列无法渲染。
2. **「duration 取全部 trace 行 ts 首尾」与现有聚合函数能力不符。** `groupStepFinishRows` 的 `byTurn[].rows` 只有 `step_finish` 行（`cache-hit-aggregate.ts:157`）。若只用它，时长会从「首个 step_finish」到「末个 step_finish」，漏掉本轮首尾。**决定：新增独立纯函数 `deriveTurnDurations(rows)`，直接对 `ownedRows`（全部已解析行）分组求差，绝不动 `groupStepFinishRows`**（TC-M7-3 用它锁定报表口径）。
3. **ver1 兼容是「自动重算」而非「懒补字段」。** 原文档兼容三条之 1 写「ver 缺席/为 1 ⇒ duration 读作 null」。但现有读端 `cache-stats-service.ts:236` 对任何不等版本一律丢弃重建。**决定：复用现有机制，不新增 ver1 分支**；旧 ver1 文件首次被读时自动重算为 ver2，时长从事实行重新派生（若有 ts 则非 null）。
4. **T2 / TC-M12-4「report 脚本忽略新字段」是空任务。** 脚本只读 trace `.jsonl`，与 `cache-stats` 完全无关。**决定：脚本零改动**；TC-M12-4 降级为「跑脚本默认输出与改动前基线逐字节一致」的纯回归断言（无需为它写代码）。
5. **`formatTokensPerSecond` 的小数位口径。** M12 写「保留 1 位小数」，DSH 实际是「<10 一位小数，≥10 取整」（`message-chrome.ts:74-77`）。**决定：照抄 DSH 原始规则**（更贴近对标），TC-M12-10 断言相应改为「45.2→45」「9.4→9.4」。
6. **`formatExactTokens` 的千分位分隔符。** DSH 走 i18n `number.groupSeparator`，我们没有该 key。**决定：硬编码英文逗号**（`1,234,567`），不新增 number 命名空间；如未来要本地化再单独提。
7. **`t` 的类型。** M12 §3.6 写 `StatsPills view={cacheView} t={t}` 但未给类型。**决定：用现有先例 `(key: string, options?: Record<string, unknown>) => string`**（`SkillsSection.tsx:241` 同款），保障 `{{var}}` 插值可编译。
8. **逐轮行的 "out" 标签。** 原 17 key 清单里没有逐轮输出列的单位或标签。**决定：逐轮输出列只渲染数字**（`formatCompact`），不新增 key；若 review 认为需要标签，再加可选第 18 key `chat.statsTurnOut`（本文不列，避免超出 17）。

---

## 3. 设计与实现清单（后端 → 前端 → i18n → 迁移）

### 3.1 后端：时长派生 + 版本 2

#### 3.1.1 新增纯函数（`packages/backend/src/services/cache-hit-aggregate.ts`）

在文件末尾追加（**不改任何现有函数**）：

```ts
/**
 * M12：按 turn 分组取 ts 首尾差（墙钟毫秒）。
 * - 分组键与 groupStepFinishRows 完全同构：
 *     turn_trace_id(string) ?? (turn(number) ? `turn:${turn}` : "unknown")
 * - 输入是「全部已解析行」（含非 step_finish），以匹配 M12 §3.1「全部 trace 行」。
 * - 组内可解析 ts 数为 0 ⇒ null；否则 max-min（单行 ⇒ 0）。
 * - ts 用 Date.parse；非字符串 / NaN 一律忽略。
 */
export function deriveTurnDurations(
  rows: ReadonlyArray<Record<string, unknown>>,
): Map<string, number | null> {
  const minMax = new Map<string, { min: number; max: number } | null>();
  for (const r of rows) {
    const turnTraceId = typeof r["turn_trace_id"] === "string" ? r["turn_trace_id"] : null;
    const turn = typeof r["turn"] === "number" && Number.isFinite(r["turn"]) ? r["turn"] : null;
    const key = turnTraceId ?? (turn !== null ? `turn:${turn}` : "unknown");
    const tsRaw = r["ts"];
    const ms = typeof tsRaw === "string" ? Date.parse(tsRaw) : Number.NaN;
    if (!Number.isFinite(ms)) {
      if (!minMax.has(key)) minMax.set(key, null);
      continue;
    }
    const cur = minMax.get(key);
    if (cur === undefined || cur === null) {
      minMax.set(key, { min: ms, max: ms });
    } else {
      if (ms < cur.min) cur.min = ms;
      if (ms > cur.max) cur.max = ms;
    }
  }
  const out = new Map<string, number | null>();
  for (const [key, v] of minMax) out.set(key, v === null ? null : Math.max(0, v.max - v.min));
  return out;
}
```

注意：`key` 生成必须与 `groupStepFinishRows`（`cache-hit-aggregate.ts:162-165`）逐字一致，否则 `turns[]` 会对不上号。

#### 3.1.2 服务层（`packages/backend/src/services/cache-stats-service.ts`）

1. `:24` 版本：`export const CACHE_STATS_VER = 2;`（仅改数字）。
2. import 增加 `deriveTurnDurations`：`import { ..., deriveTurnDurations } from "./cache-hit-aggregate.js";`
3. `TurnStat`（`:41-50`）新增两个字段：
   ```ts
   readonly duration_ms: number | null;
   readonly output: number;
   ```
4. `SessionCacheView.totals`（`:58-62`）新增：`wall_ms: number | null;`
5. `rebuildSessionStats`（`:153-204`）：
   - `:154` 后加 `const durations = deriveTurnDurations(ownedRows);`
   - `:171-180` 的 turns 映射补两项：
     ```ts
     const turns: TurnStat[] = groups.byTurn.map((t) => ({
       turn: t.turn,
       turn_trace_id: t.turnTraceId,
       requests: t.summary.requests,
       cacheRead: t.summary.cacheRead,
       input: t.summary.input,
       hitRate: t.summary.hitRate,
       prefix_hash: t.prefixHash,
       prefix_hit: t.prefixHit,
       duration_ms: durations.get(t.key) ?? null,
       output: t.output,
     }));
     ```
   - 计算合计（放在 `lastTurn` 附近）：
     ```ts
     let durationSum = 0;
     let durationKnown = false;
     for (const t of turns) {
       if (t.duration_ms !== null) { durationSum += t.duration_ms; durationKnown = true; }
     }
     const wallMs: number | null = durationKnown ? durationSum : null;
     ```
   - `totals`（`:189-199`）加 `wall_ms: wallMs,`。
6. 读端 `:236` **不动**：ver1 文件因 `cached.ver !== 2` 自动重建，即版本兼容的实现（§2.5-3）。

#### 3.1.3 路由与脚本

- `routes/cache-stats-routes.ts`、`routes/debug-routes.ts`：**零改动**（原样返回派生视图，新字段自动透传）。
- `scripts/cache-hit-report.mjs`：**零改动**（不读 cache-stats）。

#### 3.1.4 关于 ver 升级的副作用（需在实现记录里写明）

- 升级后第一次读任一旧会话，都会触发一次全量重算并覆盖写为 ver2；该行为与现有「水位落后懒补」同机制，属预期。
- 派生目录可随时删除重建，无数据迁移、无 `CURRENT_DATA_VERSION` 变更。

### 3.2 前端：格式化函数（`packages/frontend/src/utils/cache-stats-format.ts`）

**只追加、不改 `formatCompact` / `formatHitRate`**（TC-M7-9 锁）：

```ts
/** 精确整数（千分位逗号）：1,234,567；非法/负数 → "—"。 */
export function formatExactTokens(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "—";
  return String(Math.floor(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** 速度：<10 保留一位小数，≥10 取整（照抄 DSH message-chrome.ts:74-77）。 */
export function formatTokensPerSecond(tps: number): string {
  if (!Number.isFinite(tps) || tps < 0) return "—";
  return tps >= 10 ? String(Math.round(tps)) : String(Math.round(tps * 10) / 10);
}

/** 时长：<60s → "45.2s"；≥60s → "2m42s"。非法/负 → "—"。 */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  const s = ms / 1000;
  if (s < 60) return `${Math.round(s * 10) / 10}s`;
  const whole = Math.round(s);
  return `${Math.floor(whole / 60)}m${whole % 60}s`;
}
```

### 3.3 前端：类型（`packages/frontend/src/services/api/cache-stats.ts`）

字段只增不改，且**新增字段一律可选**（兼容旧后端响应）：

```ts
export interface SessionCacheTurnStat {
  // ...现有字段原样...
  duration_ms?: number | null;
  output?: number;
}

export interface SessionCacheTotals {
  // ...现有字段原样...
  wall_ms?: number | null;
}
```

### 3.4 前端：三个新组件（`packages/frontend/src/components/ChatPanel/`）

#### 3.4.1 `StatsIcons.tsx`（新建，约 40 行）

- `export function GaugeIcon(): React.ReactElement`：14x14 内联 `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>`，两条 path（`m12 14 4-4`、`M3.34 19a10 10 0 1 1 17.32 0`）。
- `export function DatabaseIcon(): React.ReactElement`：同款 svg，`ellipse` + 两条 path（M12 §3.4 已给路径）。
- 文件头注明来源 Lucide（ISC 许可）。

#### 3.4.2 `StatsDialog.tsx`（新建，约 110 行）

职责：**受控的 fixed 弹层壳**（定位 / Esc / 外部点击 / a11y），不含业务行。定位与关闭照抄 `GuidancePopover.tsx` 的「收 `anchorRect` + `position: fixed` + 外部 mousedown/touchstart」手法。

```ts
export interface StatsDialogProps {
  open: boolean;
  title: string;
  icon: React.ReactNode;
  anchorRect: DOMRect | null;   // 触发 pill 的 rect；null 时用兜底位置
  onClose: () => void;
  children: React.ReactNode;
}
```

行为约定：
- `open === false` → `return null`。
- 内部 `const isMobile = useIsMobile();`（与 `GuidancePopover` 一致，不额外收 prop）。
- 外层元素加 `className="stats-dialog"` + `role="dialog"` + `aria-label={title}` + `data-testid="stats-dialog"`。
- 桌面：`position: fixed; zIndex: 300; width: 320px;` 水平以 pill 中心为准（视口内夹取），
  `bottom = anchorRect ? Math.max(8, window.innerHeight - anchorRect.top + 8) : 64;`
  （2026-09-20 修正：初版按视口居中 `left: 50%`，真机上聊天栏居右导致弹窗偏到地图区；已改为锚定 pill，见 `StatsDialog.tsx` 注释与 TC-M12-15）
  标题行 = `icon + title`，下方一条 `aria-hidden` 分隔线，再 `children`。
- 移动：底部 sheet `position: fixed; left: 0; right: 0; bottom: 0; maxHeight: 60vh; overflowY: auto; zIndex: 300;`，含 36x4 拖拽指示条；底部铺一层半透明 backdrop（`onClick={onClose}`）。
- 关闭：`useEffect` 内 `document.addEventListener("keydown", Esc)` + `document.addEventListener("mousedown", outside)` + `document.addEventListener("touchstart", outside)`；`outside` 判定 `!(e.target as HTMLElement).closest(".stats-dialog")`，cleanup 全部移除。打开态才挂监听。
- 窗口尺寸变化不重算（v1 简化；`anchorRect` 在点击瞬间捕获，浮层随聊天栏滚动/缩放位置可能略偏，可接受，见 §7）。

#### 3.4.3 `StatsPills.tsx`（新建，约 170 行）

职责：两个 pill + `openPill` 互斥态 + 降级 + 两份弹窗内容 + 门控。

```ts
export interface StatsPillsProps {
  view: SessionCacheView | null;
  t: (key: string, options?: Record<string, unknown>) => string;
}
```

状态与派生：

```ts
const [openPill, setOpenPill] = useState<"time" | "usage" | null>(null);
const [anchorRect, setAnchorRect] = useState<DOMRect | null>(null);
if (!view || view.hitRate === null) return null;   // 沿用 SessionStatsBar.tsx:16 门控
const turns = Array.isArray(view.turns) ? view.turns : [];
const turnCount = turns.length;
const steps = turns.reduce((n, x) => n + (x.requests ?? 0), 0);
const wallMs = view.totals.wall_ms ?? null;
const output = view.totals.output;
const hasDuration = wallMs !== null && wallMs > 0;
const tps = hasDuration ? output / (wallMs / 1000) : null;
const total = view.totals.input + output;          // input 已含 cacheRead（M7 T5）
```

结构：

```
<div data-testid="stats-pills" style={{ display:"flex", alignItems:"center", gap:12 }}>
  TimePill  : hasDuration ? <button data-testid="stats-pill-time"> : <span data-testid="stats-pill-time">
  UsagePill : 恒 <button data-testid="stats-pill-usage">
  {openPill && <StatsDialog ...>{表格}</StatsDialog>}
</div>
```

- pill 造型：`display inline-flex; gap 6px; padding "1px 8px"; borderRadius 24; border none; background transparent; fontSize 11; color #999; cursor pointer;`；hover / `aria-expanded="true"` 时 `background "#f0f0f0"; color "#666"`；svg 14x14 `flex:none`；`·` 分隔符 `aria-hidden`。
- TimePill 文案：`{t("chat.statsTurns",{turns:turnCount})} {t("chat.statsSteps",{steps})}`；`tps !== null` 时追加 `· {t("chat.statsSpeed",{tps:formatTokensPerSecond(tps)})}`。
- UsagePill 文案：`{t("chat.statsTotal",{total:formatCompact(total)})} · {t("chat.statsHit",{rate:formatHitRate(view.hitRate)})}`。
- 每个 button：`type="button"`、`aria-haspopup="dialog"`、`aria-expanded={openPill===...}`、`aria-label`（拼全文，`·` 用空格），`onClick`：`setAnchorRect(e.currentTarget.getBoundingClientRect()); setOpenPill(prev=>prev===p?"":... )`（互斥：打开一个即替换 `openPill`）。
- 无时长（`hasDuration === false`）→ TimePill 渲染 `<span>`，**不可点、无 dialog**（抄 DSH `StatsPills.tsx:163-172` 降级）。

弹窗 1（`openPill === "time"`，`title={t("chat.statsTimeTitle")}`，`icon=<GaugeIcon/>`）：
```
输出速度   {tps===null?"—":formatTokensPerSecond(tps)+" tokens/s"}
用时       {formatDuration(wallMs ?? 0)}     // hasDuration 才可能打开，故 wallMs 非 null
轮数       {turnCount}
步数       {steps}
── {t("chat.statsPerTurn")} ──
逐行：T{turn ?? "?"} · {formatDuration(duration_ms)} · {formatCompact(output ?? 0)} · {该轮 tps 或 —} · {formatHitRate(hitRate)}
```
逐轮 tps：`duration_ms != null && duration_ms > 0 ? formatTokensPerSecond((output??0)/(duration_ms/1000)) : "—"`。

弹窗 2（`openPill === "usage"`，`title={t("chat.statsUsageTitle")}`，`icon=<DatabaseIcon/>`）：
```
标题右侧：{t("chat.statsExactTotal",{total:formatExactTokens(total)})}
{chat.statsInputRow}        {formatExactTokens(view.totals.uncachedInput)}
{chat.statsCacheReadRow}    {formatExactTokens(view.totals.cacheRead)}
{chat.statsCacheWriteRow}   {formatExactTokens(view.totals.cacheWrite)}   // 仅当 !== 0
{chat.statsOutputRow}       {formatExactTokens(output)}
```

`·` 分隔符、图标均 `aria-hidden`。

#### 3.4.4 `ChatPanel.tsx` 换装（唯一改动点）

- `:30` `import { SessionStatsBar } from "./SessionStatsBar.js";` → `import { StatsPills } from "./StatsPills.js";`
- `:1786` `<SessionStatsBar view={cacheView} t={t} />` → `<StatsPills view={cacheView} t={t} />`
- 其余（footer `:1660`、`cacheView` 数据流 `:238/:266/:463`）不动。

双布局检查（AGENTS.md 红线）：`StatsPills` 位于 ChatPanel 输入区（desktop 与 mobile 共用同一 ChatPanel），一份组件两端生效；布局差异由 `StatsDialog` 内 `useIsMobile()` 处理（桌面居中 320px / 移动底部全宽 sheet）。**实现后必须 desktop + mobile 各目视一次**。

### 3.5 i18n：`chat.stats*` 17 个 key（三语言）

| # | key | zh-CN | zh-TW | en-US |
|---|---|---|---|---|
| 1 | `chat.statsTurns` | `{{turns}}轮` | `{{turns}} 輪` | `{{turns}} turns` |
| 2 | `chat.statsSteps` | `{{steps}}步` | `{{steps}} 步` | `{{steps}} steps` |
| 3 | `chat.statsSpeed` | `{{tps}} tokens/s` | `{{tps}} tokens/s` | `{{tps}} tokens/s` |
| 4 | `chat.statsTotal` | `共 {{total}}` | `共 {{total}}` | `{{total}} total` |
| 5 | `chat.statsHit` | `命中 {{rate}}` | `命中 {{rate}}` | `{{rate}} hit` |
| 6 | `chat.statsTimeTitle` | `时间与速度` | `時間與速度` | `Time & Speed` |
| 7 | `chat.statsUsageTitle` | `用量明细` | `用量明細` | `Usage` |
| 8 | `chat.statsSpeedRow` | `输出速度` | `輸出速度` | `Output speed` |
| 9 | `chat.statsWallRow` | `用时` | `用時` | `Wall time` |
| 10 | `chat.statsTurnsRow` | `轮数` | `輪數` | `Turns` |
| 11 | `chat.statsStepsRow` | `步数` | `步數` | `Steps` |
| 12 | `chat.statsPerTurn` | `逐轮` | `逐輪` | `Per turn` |
| 13 | `chat.statsExactTotal` | `共计 {{total}} tokens` | `共計 {{total}} tokens` | `{{total}} tokens total` |
| 14 | `chat.statsInputRow` | `输入（未缓存）` | `輸入（未快取）` | `Input (uncached)` |
| 15 | `chat.statsCacheReadRow` | `缓存命中` | `快取命中` | `Cache read` |
| 16 | `chat.statsCacheWriteRow` | `缓存写入` | `快取寫入` | `Cache write` |
| 17 | `chat.statsOutputRow` | `输出` | `輸出` | `Output` |

插入位置：各语言 `chat` 段内、`cacheThisTurn` 之后（zh-CN `:550`、en-US `:550`、zh-TW `:543`）。
注意：JSON 值内不得出现中文双引号（AGENTS.md 红线）；本表全部使用全角括号，安全。

### 3.6 迁移与删除（同一次提交内完成，不留中间态）

1. 新建 `packages/frontend/src/components/ChatPanel/StatsPills.test.tsx`（用例见 §4），其中**合并原 footer 用例**（import `TurnStatsFooter`）。
2. 新建前先确保新测试全绿，再删除：
   - `packages/frontend/src/components/ChatPanel/SessionStatsBar.tsx`
   - `packages/frontend/src/components/ChatPanel/SessionStatsBar.test.tsx`
3. 建议（不在本次文档改动内）同步 `scripts/smoke.manifest.json` frontend 段：把 `:206` 的 `src/components/ChatPanel/SessionStatsBar.test.tsx` 改为 `src/components/ChatPanel/StatsPills.test.tsx`。
   - 已知该段 `:210-211` 另有两条 Skill UI 失效路径（`SettingsPanel/skills-helpers.test.ts`、`SettingsPanel/SkillsSection.test.tsx`），**属独立任务 S4，本次不动**。

---

## 4. 测试设计

### 4.1 后端

| 编号 | 场景 | 断言 | 文件 |
|---|---|---|---|
| TC-M12-1 | ver1 旧派生文件读端 | 写入一份 `ver: 1` 的 `cache-stats/<sid>.json` → `readSessionStats` 返回 `ver === 2`（自动重算），且 `turns[0].duration_ms` 依事实行 ts 计算（无 ts 行则 null） | `services/cache-stats-service.test.ts`（追加） |
| TC-M12-2 | duration 派生 | 纯函数：同 key 两行 ts 差 == `duration_ms`；单行 ts ⇒ 0；无 ts ⇒ null；非 step_finish 行也计入（用 `stream_start` 造首尾） | `services/cache-hit-aggregate.test.ts`（追加） |
| TC-M12-3 | wall_ms 合计 | 两轮已知 + 一轮 null ⇒ `wall_ms == 两轮之和`；全 null ⇒ `wall_ms === null`；含 0 ⇒ 求和仍为 0 | `services/cache-hit-aggregate.test.ts` + `cache-stats-service.test.ts` |
| TC-M12-3b | turns[].output | `turns[0].output` == 该轮 `usage_output` 之和（与 `TurnGroupSummary.output` 一致） | `cache-stats-service.test.ts` |
| TC-M12-4 | report 脚本默认输出冻结 | 改前先 `node scripts/cache-hit-report.mjs > baseline.txt`；改后用同目录重跑，`diff` 为空 | 手工 / 可选脚本回归（无代码改动） |

后端 fixture 提示：`appendTraceLog` 的 ts 由内部 `new Date()` 生成，同 turn 两行 ts 可能相同（duration=0）。**测 duration>0 必须直接写 `traces/agents/<agentId>.jsonl`（含 header 行）并给显式 ts**，参照 `cache-stats-compat.test.ts:25-34` 的直写法。

### 4.2 前端组件（`StatsPills.test.tsx`，合并 footer 用例）

| 编号 | 场景 | 断言 |
|---|---|---|
| TC-M12-5 | 两 pill 渲染 | `stats-pills` 存在；TimePill 文案含 `3轮` `12步`；UsagePill 文案含紧凑总量与命中率；两个 svg 宽高 14；`·` 有 `aria-hidden` |
| TC-M12-6 | 互斥 | 点 TimePill 再点 UsagePill ⇒ `screen.getAllByTestId("stats-dialog")` 长度 1，且标题为用量弹窗 |
| TC-M12-7 | Esc / 外部点击 | 打开后 `fireEvent.keyDown(document,{key:"Escape"})` ⇒ dialog 消失；`fireEvent.pointerDown(document.body)` / `fireEvent.touchStart(document.body)` ⇒ dialog 消失 |
| TC-M12-8 | 无 wall_ms | `view.totals.wall_ms = null` ⇒ `stats-pill-time` 是 `SPAN`（无 `button`），点击无 dialog |
| TC-M12-9 | view null / hitRate null | `container.firstChild === null`（两条） |
| TC-M12-10 | 三个新 format 函数 | `formatExactTokens(1234567)==="1,234,567"`；`formatTokensPerSecond(45.2)==="45"`、`(9.4)==="9.4"`；`formatDuration(45200)==="45.2s"`、`(162000)==="2m42s"` |
| TC-M12-11 | hitRate 纪律回归 | TC-M7-9 原用例（`cache-stats-format.test.ts`）不改一行仍全绿 |
| TC-M12-12 | 移动端 | `DeviceContext` 注入 `deviceType:"mobile"` ⇒ dialog 为底部全宽 sheet（可断言 `className` 含 `stats-dialog` 且存在拖拽条 testid，如 `stats-dialog-handle`） |
| TC-M12-13 | cacheWrite==0 | 用量弹窗**不含** `chat.statsCacheWriteRow`；cacheWrite>0 时含 |
| TC-M12-14 | footer 回归 | 原 `SessionStatsBar.test.tsx:45-51/66-75` 的 TurnStatsFooter 三用例原样迁移 |

前端测试基建：`vitest-setup.ts` 已全局 init i18n（zh-CN），三语言 key 的断言用 zh-CN 文案；`isMobile` 通过包裹 `DeviceContext.Provider`（参照 `ChatPanel.tool-cards.test.tsx:75`）。
jsdom 注意：`getBoundingClientRect` 返回全 0，弹窗定位走兜底分支，测试只断言结构与开关行为，不断言像素。

### 4.3 smoke 清单建议（当前**不改** `smoke.manifest.json`）

- backend 段已含 `src/services/cache-stats-service.test.ts`、`src/services/cache-hit-aggregate.test.ts`（用例追加即入快圈）。
- frontend 段建议新增/替换：`src/components/ChatPanel/StatsPills.test.tsx`（替换旧 `SessionStatsBar.test.tsx`）。
- 已知遗留（不属于 B1，勿动）：frontend 段 `:210-211` 两条 Skill UI 失效路径。

---

## 5. 验证步骤

全部在 **Node v20.19.1** 下执行。本机 Windows PowerShell：

```powershell
$n20 = "$env:LOCALAPPDATA\nvm\v20.19.1\node.exe"
& $n20 --version                       # 必须 v20.19.1，否则先别往下跑
```

```powershell
# 1) 全量编译（shared 必须先，改了类型/接口后尤其重要）
& $n20 "$env:LOCALAPPDATA\nvm\v20.19.1\npm.cmd" run build -w @knowledge-world/shared
& $n20 "$env:LOCALAPPDATA\nvm\v20.19.1\npm.cmd" run build -w @knowledge-world/backend
& $n20 "$env:LOCALAPPDATA\nvm\v20.19.1\npm.cmd" run build -w @knowledge-world/frontend

# 2) 后端定点
& $n20 packages/backend/node_modules/.bin/tsx --test src/services/cache-hit-aggregate.test.ts src/services/cache-stats-service.test.ts   # 在 packages/backend 下执行
& $n20 scripts/test.mjs backend

# 3) 前端定点
#    在 packages/frontend 下执行
& $n20 node_modules/vitest/vitest.mjs run src/components/ChatPanel/StatsPills.test.tsx src/utils/cache-stats-format.test.ts

# 4) 提交前 smoke（~3 分钟）
& $n20 scripts/test.mjs smoke
```

macOS / Linux：

```bash
nvm use 20.19.1 && node --version
npm run build -w @knowledge-world/shared && npm run build -w @knowledge-world/backend && npm run build -w @knowledge-world/frontend
node scripts/test.mjs backend
(cd packages/frontend && npx vitest run src/components/ChatPanel/StatsPills.test.tsx src/utils/cache-stats-format.test.ts)
node scripts/test.mjs smoke
```

截图归档（桌面 + 移动各一张，存 `plan/tmp/`）：

1. `node scripts/test.mjs e2e` 或 `bash scripts/start.sh` 启动本地前端；
2. 用已产生过 trace 的真实会话打开聊天框，确认两 pill 显示（有图标、有速度）；
3. 分别点开两个 pill，截「时间与速度」「用量明细」弹窗；
4. 桌面（宽窗）截 `plan/tmp/2026-09-19-m12-desktop.png`；DevTools 切移动视口（≤767px）截 `plan/tmp/2026-09-19-m12-mobile.png`；
5. 另截一张**无时长旧数据**会话（或临时把 `wall_ms` 置 null 的会话），证明 TimePill 降级为纯文本不可点。

---

## 6. 出口标准对照（M12 §7 的 1–5）

| M12 出口标准 | 本文如何满足 |
|---|---|
| 1. TC-M12-1..13 全绿；TC-M7-9 原用例不改一行仍绿 | §4 全表；TC-M12-1/4 按 §2.5-3/4 调整语义后仍覆盖；TC-M7-9 不动 `formatHitRate` 即自动满足 |
| 2. 真实会话：两 pill（含图标）；各点开弹窗，内容符合设计 | §3.4 + §5 截图步骤 |
| 3. 无时长旧数据：Pill1 降级纯文本、不可点、不崩 | §3.4.3 `hasDuration` 门控 + TC-M12-8 |
| 4. smoke 全绿；桌面 + 移动截图各一张归档 `plan/tmp/` | §5 命令与截图步骤 |
| 5. 零提示词/工具/`CURRENT_DATA_VERSION` 改动；report 默认输出字节不变 | §1.4、§3.1.3；TC-M12-4 冻结断言 |

---

## 7. 风险、回滚与不做什么

### 7.1 风险

| # | 风险 | 缓解 |
|---|---|---|
| R1 | ver 冻结被打破 | 本次是显式解冻：读端仍「版本不符即重算」（已有机制），旧文件行为对用户零变化；TC-M12-1 锁 |
| R2 | 墙钟含工具等待，被误读为解码速度 | 文案只写「用时 / 输出速度」，**永不出现 LLM / 解码字样** |
| R3 | 短轮 ts 相同 ⇒ duration=0 | `wall_ms <= 0 ⇒ tps=null` 降级（除零保护）；`hasDuration` 用 `> 0` |
| R4 | 子 agent / planner 行计入轮时长 | 与 M7 口径一致（cache 口径本就含它们）；v1 不做逐轮 agent 展开 |
| R5 | 删旧组件致旧测试挂 | 先迁用例、后删文件，同一次提交内完成（§3.6） |
| R6 | 无 portal 库，滚动 / 缩放时弹窗位置偏移 | v1 接受（点击瞬间捕获 rect）；后续如需可加 `resize/scroll` 重算 |
| R7 | `deriveTurnDurations` 分组键与 turns 不一致 | §3.1.1 注释与 TC-M12-2/3 共同锁定；键生成逐字同构 |

### 7.2 回滚

- 后端：`CACHE_STATS_VER` 改回 1 + 删 `deriveTurnDurations` 与三字段（派生数据会自动重算，无残留）。
- 前端：三个新组件是加法；把 `ChatPanel.tsx:30/:1786` 换回 `SessionStatsBar` 并恢复旧文件即可（旧文件在 git 历史里）。
- 无数据迁移、无 schema 变更、无版本号（`CURRENT_DATA_VERSION`）变更。

### 7.3 不做什么

- 不重录任何 real LLM 回放；不动任何提示词 / 工具定义 / trace 格式；
- 不改 `TurnStatsFooter`、不改 `formatCompact` / `formatHitRate`、不改 M7 `hitRate` 公式与四桶语义；
- 不引入图标库 / portal 库 / 定位库 / 新依赖；
- 不改 `scripts/cache-hit-report.mjs`、不改 `scripts/smoke.manifest.json` 的两条 Skill UI 失效路径（独立任务 S4）；
- 不动 debug 端点与用户态端点的响应结构（字段只增）。

---

## 8. 实施批次建议（T1–T8 拆成可并行单元）

依赖关系：**U1（后端）与 U2（utils）无依赖，可并行**；U3/U4 依赖 U2（格式化函数）与 U1（字段存在，组件测可用 mock 数据并行）；U5（i18n）无依赖可最早并行；U6（迁移）必须在 U3/U4/U5 之后；U7 收尾。

| 单元 | 内容 | 对应 T | 依赖 | 可并行 |
|---|---|---|---|---|
| U1 后端 | `deriveTurnDurations` + `CACHE_STATS_VER=2` + 三字段 | T1 | 无 | 是 |
| U2 前端 utils | 追加三个 format 函数 | T3 | 无 | 是 |
| U5 i18n | 三语言 17 key | T6 上半 | 无 | 是（最早） |
| U3 组件 | `StatsIcons.tsx` + `StatsDialog.tsx` | T4 | U2（用到 format？否）/ 可先建壳 | 是 |
| U4 组件 | `StatsPills.tsx` + `ChatPanel` 换装 | T5/T6 下半 | U2、U3、U5 | 否（串在 U2/U3/U5 后） |
| U6 迁移 | 建 `StatsPills.test.tsx`、删 `SessionStatsBar.*` | T7 | U4 | 否 |
| U7 收尾 | smoke 全绿 + 截图归档 + 实现记录 | T8 | U6 | 否 |
| — | report 脚本回归 | T2 | 仅需 TC-M12-4（无代码） | 是 |

建议提交切分（每批独立可绿）：
1. `feat(m12): 后端派生 turn 时长 + CACHE_STATS_VER 2`（U1 + 后端测试，跑 `node scripts/test.mjs backend`）。
2. `feat(m12): 新增 StatsPills/StatsDialog/StatsIcons + i18n`（U2/U3/U4/U5）。
3. `refactor(m12): 迁移测试并删除 SessionStatsBar`（U6）。
4. `docs(m12): 归档截图与实现记录`（U7）。

---

## 附：关键文件锚点速查

**后端**
- 派生服务：`packages/backend/src/services/cache-stats-service.ts`（`CACHE_STATS_VER:24`、`TurnStat:41`、`totals:58`、rebuild:121-212、读端 ver 判定:236）
- 聚合纯函数：`packages/backend/src/services/cache-hit-aggregate.ts`（`TurnGroupSummary:23`、`groupStepFinishRows:153`，追加 `deriveTurnDurations`）
- 路由（零改动）：`routes/cache-stats-routes.ts:44`、`routes/debug-routes.ts:336`
- 测试：`services/cache-hit-aggregate.test.ts`、`services/cache-stats-service.test.ts`、`services/cache-stats-compat.test.ts:25-34`（直写 fixture 手法）

**前端**
- 挂载：`ChatPanel.tsx:30`（import）、`:1786`（换装）、`:177`（isMobile）、`:238/239/266/463`（cacheView 数据流）、`:1660`（footer 不动）
- 新建：`components/ChatPanel/{StatsPills,StatsDialog,StatsIcons}.tsx`
- 删除：`components/ChatPanel/{SessionStatsBar.tsx,SessionStatsBar.test.tsx}`
- 格式化：`utils/cache-stats-format.ts`（追加；`formatCompact:11`、`formatHitRate:20` 不动）
- 类型：`services/api/cache-stats.ts:22-31`、`:33-43`
- 弹层先例：`components/GuidancePopover/GuidancePopover.tsx`
- i18n：`i18n/{zh-CN:539,zh-TW:532,en-US:539}.json` 的 `chat` 段

**对标源（只读，勿改）**：`D:\work_dir\deepseek-harness\packages\client\ui-chat\src\client\chat\{StatsPills.tsx,token-format.ts,stat-dialog.ts,StatsPills.module.css,message-chrome.ts}`
