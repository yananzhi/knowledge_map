# Session 提示词恢复跟踪（Bug1 禁用后的恢复清单）

## 背景
- 现象：在 A Session 点提示词（guidance chips），消息发到 B Session。
- 根因链：`guidanceWords` 无会话作用域绑定；`loadSession`/`handleNewSession`/`handleDeleteSession` 不清理 chips（非空→非空切换时旧 chips 残留）；`handleGuidanceClick` 空 deps 捕获 stale `handleSendWithMessage`；空白定时器 effect 缺 `activeSessionId` 依赖，切换后迟到包仍写入。
- 临时决策：`ChatPanel.tsx` 置 `SESSION_GUIDANCE_ENABLED = false`（不请求、不渲染、点击空实现）。地图节点 `GuidancePopover` 是另一套状态，不受影响。

## 恢复为 true 时的必做项
1. `guidanceWords` 绑定 session：存 `{ sessionId, words }` 或按 session key ref；`onChatGuidance` 迟到包核对 `streamingSessionIdRef` + `activeSessionIdRef` 一致才写入。
2. `loadSession` / `handleSessionSelect` / `handleNewSession` / `handleDeleteSession` 入口处 `setGuidanceWords([])` + 取消 blank 定时器/abort。
3. blank 定时器 effect 依赖加入 `activeSessionId`；`handleGuidanceClick` 改为 `useCallback(..., [activeSessionId])` 或经 ref 取最新 `handleSendWithMessage`，点击时核对 chip 所属 session == 当前 session，否则丢弃并提示。
4. 测试必补（当前 5 个旧用例被改写为禁用期望，恢复时改回并加固）：
   - `does not request guidance in blank session while disabled` → 改回"2s 后请求"。
   - `receives guidance words via onChatGuidance` → 改回渲染期望 + 加"迟到包（已切 session）不渲染"。
   - `clears guidance words when user sends a message` → 改回。
   - `sends message when guidance chip is clicked` → 改回 + 断言发到正确 session（A 的 chip 在 A 发送，`apiSendMessage` 第 3 个参数或 session 上下文核对）。
   - `clears guidance words when switching sessions` → 改回 + 覆盖非空→非空切换。
   - 新增 disabled 测试文件 `ChatPanel.session-guidance-disabled.test.tsx` 届时删除或改为 enabled 隔离测试。
5. 验证：`npx vitest run src/components/ChatPanel/` 全绿 + 手动切 A/B Session 点 chip。

## 本次改动涉及文件
- `packages/frontend/src/components/ChatPanel/ChatPanel.tsx`（开关 + 4 处守卫）
- `packages/frontend/src/components/ChatPanel/ChatPanel.test.tsx`（5 用例改禁用期望 + 1 改名）
- `packages/frontend/src/components/ChatPanel/ChatPanel.session-guidance-disabled.test.tsx`（新增）
- `packages/frontend/src/components/ChatPanel/MessageContent.tsx`（Bug2：分隔符归一化 + 代码块保护）
- `packages/frontend/src/components/ChatPanel/MessageContent.latex-delims.test.tsx`（新增 6 用例）
- `packages/backend/src/agents/guard.ts`（Bug3：BARE_SQRT_PATTERN + merge/intermediate 补 guard + reason 区分）
- `packages/backend/src/agents/guard.test.ts`（新增 12 用例）
