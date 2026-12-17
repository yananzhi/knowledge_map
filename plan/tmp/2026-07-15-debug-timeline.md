# 调试页补「逐阶段耗时」时间线

## Context（为什么做）

上一轮做了 `/debug` 调试页，但 TurnRegistry 内存里只有「当前 phase + 上一个工具耗时（lastToolDurationMs）」——**没有逐阶段时间线**，而且 turn 一结束记录就删了。问题：

1. 想看一条消息「第 N 轮：等LLM 4.2s → plan_intro_page 1.1s → 等LLM 3.8s → edit_html 8.3s」这种完整时间线，**内存里没有**，只能事后翻 trace。
2. 「等 LLM」这段耗时 trace 里也没单独记（step_finish 事件没落 duration_ms），只能靠相邻事件 ts 相减估算。
3. turn 结束即清，用户发完消息切回调试页时已经看不到了——违背「实时看后台进度」的初衷。

**本次目标**：给 TurnRegistry 加 per-turn 的**阶段时间线**（等LLM + 每个工具的耗时），turn 结束后保留为 `lastCompletedTurn`（而不是秒级清空），调试页能显示「上一条消息」的完整阶段耗时。单独记录「等 LLM」阶段的耗时，定位「卡在 LLM 还是工具」。

## 设计

### TurnSnapshot 加 `timeline` 数组

`packages/backend/src/services/debug/turn-registry.ts` 的 `TurnSnapshot` 新增：

```ts
/** 一个已完成的阶段（等LLM 或 某个工具执行）。 */
export interface PhaseSegment {
  phase: "waiting_llm" | "executing_tool";
  toolName?: string;        // executing_tool 时填
  startAt: number;          // epoch ms
  durationMs: number;       // 该阶段耗时（最后一个阶段在 snapshot 时是"已持续"，会随时间增长）
  ended: boolean;           // false = 仍在进行中（实时计时）
}
```

`TurnSnapshot` 加 `timeline: PhaseSegment[]`。每次 phase 切换时：
- 把当前 segment 的 `ended=true`、`durationMs = now - startAt` 封口
- push 一个新 segment（`startAt = now`、`ended=false`）

初始 segment：start 事件时 push 一个 `waiting_llm`（`ended=false`，实时计时中）。

### 新增 `lastCompletedTurn`

TurnRegistry 内部加一个字段 `private lastCompleted: (TurnSnapshot & {finishedAt: number}) | null = null`。

- `endTurn(traceId)`：不是直接删，而是把该 turn 的 timeline 全部封口（最后一个 segment ended=true、durationMs 定稿），phase 设为 `done`/`error`，**移到 `lastCompleted`**。从活跃 Map 删。
- 下一个 turn 完成时，`lastCompleted` 被覆盖。进程重启清空（内存态，与现有语义一致）。
- 调试页 `/api/debug/turns` 返回 `{ turns: [...活跃], lastCompleted: {...} | null }`。

**为什么是单个 lastCompleted 而不是列表**：用户要的是「上一条消息」，单个槽位足够、内存可控、语义清晰。多用户并发时，最后一个完成的 turn 胜出（这是调试场景，可接受）。

### 「等 LLM」阶段如何采集

phase 切换点已经在 agent-flow 的 fullStream 循环里（[agent-flow.ts:449](packages/backend/src/agents/agent-flow.ts#L449) tool-call → executing_tool，tool-result → waiting_llm）。registry 内部按这些切换点封口+开新 segment，自然就能算出：
- `waiting_llm` segment = tool-result(上一轮) 到 tool-call(这一轮) 之间 = 等 LLM
- `executing_tool` segment = tool-call 到 tool-result 之间 = 工具执行

**采集方式不动 agent-flow 控制流**：现有 `onTurnLifecycle` 回调的 `phase` 事件已经覆盖了切换点。只需让 `updateTurn` 在 phase 变化时自动封口旧 segment、开新 segment。`round` 事件（finish-step）也会触发一次 phase 切换（round++ 后 phase 回 waiting_llm）。

关键：**registry 内部维护时间线，agent-flow 只需继续发 phase/round 事件，不用带时间戳**——registry 用自己的 `Date.now()` 记切换点（registry 在 backend 进程内，时钟一致）。

### 调试页展示

`packages/frontend/src/pages/DebugPage.tsx`：
- 「运行中 Turn」表格每行可展开（或新增一列）显示 timeline：
  ```
  等LLM 4.2s → plan_intro_page 1.1s → 等LLM 3.8s → edit_html 8.3s → ...
  ```
- 新增「上一条消息（lastCompleted）」区段，显示已结束 turn 的完整时间线 + 总耗时 + 最终 phase（done/error）。
- 进行中的最后一个 segment 显示「+Xs（进行中）」实时增长。

## 关键文件

**修改（纯加法，不动控制流）**：
- `packages/backend/src/services/debug/turn-registry.ts` — TurnSnapshot 加 timeline + lastCompleted；updateTurn 在 phase 切换时封口/开 segment；endTurn 移到 lastCompleted
- `packages/backend/src/services/debug/turn-registry.test.ts` — 加 timeline 断言、lastCompleted 断言（TDD：先写失败用例）
- `packages/backend/src/routes/debug-routes.ts` — `/api/debug/turns` 返回里加 `lastCompleted`
- `packages/frontend/src/services/api.ts` — `DebugTurnEntry` 加 timeline + finishedAt；`debugApi.turns` 返回 `{turns, lastCompleted}`
- `packages/frontend/src/pages/DebugPage.tsx` — 展示 timeline + lastCompleted 区段
- `docs/调试/后端调试页面.md` — 更新「运行中 Turn」段说明，补 timeline 与 lastCompleted

**不改**：agent-flow.ts（继续用现有 onTurnLifecycle 回调）、chat.ts（继续翻译事件）。

**双模式安全**：只动 TurnRegistry 内部数据结构 + 调试页展示，不碰共享业务逻辑。

## 验证

1. **TDD 单测**（先写失败再实现）：
   - phase 切换后 timeline 有对应 segment、旧 segment ended=true
   - 等 LLM segment 的 durationMs ≈ 两次 phase 切换的间隔
   - endTurn 后 snapshot() 不含该 turn，但 lastCompleted 是它、timeline 全封口
   - 第二个 endTurn 覆盖 lastCompleted
2. **编译**：`npx tsc --noEmit`（backend + frontend）
3. **smoke**：`node scripts/test.mjs smoke`（backend 的 c9-c10 flake 不算）
4. **手动端到端**（核心）：
   - 本地 dev（.env 有 DEBUG_TOKEN=test123），开 `http://localhost:5173/debug?token=test123`
   - 另一 tab 发一条会触发工具的消息（如"帮我创建一个分数节点"）
   - 运行中观察：timeline 列实时增长，能看到 等LLM→工具→等LLM→工具 流转
   - turn 结束后：该行移到「上一条消息」区段，timeline 全封口，能看到完整耗时分布
   - 再发一条：lastCompleted 被覆盖为新 turn
5. **生产**：同样在 180.76.60.240:5173 验证（代码 push 后重启）
