# Step A4 — Flaky Test Fixes

- 时间：2026-08-27
- 分支：refactor/smoke-tests

## Fix 1: `createTestDir()` 跨模块计数器冲突

**文件**：`packages/backend/src/agents/test-context.ts`

**根因**：`let testDirCounter = 0` 是模块级变量。`node --test` 在同一进程中按顺序加载多个测试文件，每个模块重新求值，计数器重置为 0。两个不同测试文件在同进程中先后调用 `createTestDir()` 会生成相同的 `data-test-agent-flow-{pid}-{n}` 目录，导致测试数据互相污染。在 `--test-concurrency=4` 下，两个文件的测试可能并发运行，加剧了竞争。

**修复**：将计数器挂到 `globalThis` 上，使其在所有模块间共享，保证进程内唯一。

```typescript
const globalForTestDirs = globalThis as unknown as { __kwTestDirCounter?: number };
if (typeof globalForTestDirs.__kwTestDirCounter !== "number") {
  globalForTestDirs.__kwTestDirCounter = 0;
}
export function createTestDir(): string {
  globalForTestDirs.__kwTestDirCounter = (globalForTestDirs.__kwTestDirCounter ?? 0) + 1;
  return path.join(process.cwd(), `data-test-agent-flow-${process.pid}-${globalForTestDirs.__kwTestDirCounter}`);
}
```

**影响文件**：
- `src/agents/agent-flow.test.ts` — context_warning 测试因数据污染偶发失败
- `src/services/chat-service-session-isolation.test.ts` — Session B 收到 Session A 的消息

## Fix 2: `generateSessionId()` 同毫秒碰撞

**文件**：`packages/backend/src/services/chat-service.ts`

**根因**：`generateSessionId()` 仅使用 `YYYYMMDD_HHmmss_SSS` 格式，同毫秒内创建两个 session 会生成相同 ID。`chat-service-session-isolation.test.ts` 在测试中连续创建 session A 和 B，在快速机器上可能同毫秒，导致文件覆盖。

**修复**：追加进程级计数器后缀（4 位数字，mod 10000），保证同毫秒内唯一。

```typescript
let sessionIdCounter = 0;
function generateSessionId(): string {
  // ...
  sessionIdCounter = (sessionIdCounter + 1) % 10000;
  return `s_${date}_${time}_${ms}_${String(sessionIdCounter).padStart(4, "0")}`;
}
```

## Fix 3: `orchestrator-concurrency.test.ts` T8 断言依赖非确定性顺序

**文件**：`packages/backend/src/agents/orchestrator/orchestrator-concurrency.test.ts`

**根因**：T8 测试创建 5 个并发子任务，mock LLM 的 `multiRound` 数组按调用顺序返回 `唯一报告-0` 到 `唯一报告-4`。但在 concurrency=3 下，子任务的执行顺序是非确定性的，`task-3` 可能拿到 `唯一报告-4`。原断言 `t.result.report === '唯一报告-${i}'` 假设了 task-i 一定拿到第 i 个响应，在并发下不成立。

**修复**：改为验证 5 个 report 互不相同（Set size === 5），不再假设 task 与 response 的对应关系。

## Fix 4: `ChatPanel.sync.test.tsx` fake timer 异步链不完整

**文件**：`packages/frontend/src/components/ChatPanel/ChatPanel.sync.test.tsx`

**根因**：测试使用 `vi.useFakeTimers({ shouldAdvanceTime: true })` + `vi.advanceTimersByTimeAsync(3000)` 触发 3s 轮询。但 poll → fetchRevision → onStale → alignWithServer → fetchSession → setState 这条异步链跨越多个微任务/宏任务，单次 advanceTimersByTimeAsync 无法在 2 forks 并发时可靠刷新全部。waitFor 的内部轮询也被 fake timer 干扰。

**修复**：改为小步进（100ms × 40 步 = 4000ms）推进 fake timer，每步后 `await Promise.resolve()` 刷新微任务队列。最终直接同步断言（不用 waitFor），因为所有异步链已在 act 中完成。
