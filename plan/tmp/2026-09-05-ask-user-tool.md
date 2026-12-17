# Ask User 工具 — 正交设计（2026-09-05）

## 1. 背景与目标

聊天框目前只有纯文本问答。LLM 需要用户决策/确认/补信息时，只能打字反问，用户再打字回，新 turn 靠历史推断，工具链断裂。

目标：实现 `ask_user` Agent 工具 + 前端 `AskUserCard`，对标 Claude Code `AskUserQuestion` / Cursor / Copilot：
LLM 调工具挂起 → 前端渲染选项卡（单选/多选 + Other 自由文本框）→ 用户提交 → 同一 turn 以工具结果续跑。

非目标：通用表单（日期/文件）、多轮嵌套分支树可视化、改动 FALLBACK_GUIDANCE 芯片。

## 2. 关键设计决策（与原 prompt 的差异）

原 `plan/tmp/2026-08-23-ask-user-interactive-tool-prompt.md` 建议新增独立 SSE `ask_user` 类型 + generator 并发 yield。
实际 `agent-flow.ts` 用 AI SDK `streamText.fullStream`，`execute` 期间 generator 阻塞，无法并发 yield。
因此**复用现有 `tool_call_start` / `tool_call_end` 通道**：

- `tool-call` part 在 `execute` 前已 yield `tool_call_start`（agent-flow.ts:861），前端据此渲染卡片，无需新 SSE 类型。
- `execute` 阻塞 await 内存 Promise，用户 `POST /ask-response` 唤醒后返回，`tool-result` part 照常 yield `tool_call_end`。
- 零 transport 改动（双模式都走 HttpTransport `_url` 透传，ElectronTransport 已废弃），零 shared SSE schema 改动。
- LaTeX：前端用 ReactMarkdown（remarkMath+rehypeKatex，与 MessageContent 同栈）渲染 question/options，无需手动 renderMath（React 声明式渲染，非 innerHTML 动态插入）。

## 3. 模块清单

| # | 文件 | 改动 |
|---|---|---|
| 1 | `packages/shared/src/schemas/ask-user.ts`（新） | zod schemas + TS 类型 + 常量（超时、上下限），`schemas/index.ts` 导出 |
| 2 | `packages/backend/src/agents/tools/ask-user-tool.ts`（新） | `ask-user` schemas（jsonSchema 给 LLM + zod 运行时）、`pendingAskMap` 单例、`makeAskUserTools(ctx)` |
| 3 | `packages/backend/src/agents/tools/index.ts` | 注册 ask 工具 |
| 4 | `packages/backend/src/agents/context-prompts.ts` + `context.ts` | 新增 `ASK_USER_PROMPT` 常量，`buildSystemPrompt` 尾部追加（仅追加，不改既有录制 hash 敏感段） |
| 5 | `packages/backend/src/agents/wrapTool.ts` | `ask_user` 跳过 loopBreaker + guard（仅保留 limiter + queue），防误拦截 |
| 6 | `packages/backend/src/routes/chat-ask-routes.ts`（新）+ `routes/chat.ts` | `POST /api/chat/:userId/sessions/:sessionId/ask-response`、`GET .../pending-ask` |
| 7 | `packages/frontend/src/components/AskUserCard/AskUserCard.tsx`（新） | 卡片 UI：radio/checkbox + textarea + 提交/跳过，ReactMarkdown 渲染 |
| 8 | `packages/frontend/src/services/api/chat.ts` | `apiSubmitAskResponse`、`apiGetPendingAsk` + `AskUserPayload` 类型 |
| 9 | `packages/frontend/src/components/ChatPanel/ChatPanel.tsx` | `pendingAsk` state+ref、onToolCallStart/End 接线、输入禁用、remountCache、loadSession 恢复 |
| 10 | `packages/frontend/src/i18n/{zh-CN,en-US,zh-TW}.json` | `chat.askUser.*` 文案 |

## 4. 工具契约

```ts
ask_user({
  question: string(1..500, 必填),
  options?: string[](0..6, 每项1..80),
  allow_free_text?: boolean(default false),
  option_mode?: "single"|"multiple"(default "single"),
  placeholder?: string(1..100),
  required?: boolean(default true),
})
// 约束：options 非空 或 allow_free_text=true 至少其一
```

- `AgentToolDef`: `readOnly:true, silent:false, mapDirty:false`。
- `execute`：校验 → `askId=generateMessageId()` → `pendingAskMap.set(key, {resolve,reject,timer,payload,callId})`
  → await Promise（120s 超时）。key=`${userId}:${sessionId}:${askId}`，sessionId 取 `ctx.rawLog.sessionId`。
- 成功：`{success:true,result:"success",data:{ask_id,selected_options,free_text,timed_out:false,skipped},display:"用户已回答：..."}`。
- 超时：`{...,data:{timed_out:true,selected_options:[],free_text:""},display:"等待用户回答超时，LLM 将自动选择最优项继续"}`。
- 中止：abortSignal 触发 → reject(Error) → 外层按 abort/中断处理，清理 map+timer。
- `toModelOutput`：把结构化结果压成 LLM 可读文本（含 timed_out 指示自动选最优）。

## 5. 路由契约

- `POST /api/chat/:userId/sessions/:sessionId/ask-response` body `{ask_id, selected_options?, free_text?}`。
  后端校验：ask 存在→200；不存在/已超时→404；重复提交→409。成功后 resolve + `200 {ok:true}`。日志走 `req.log`。
- `GET /api/chat/:userId/sessions/:sessionId/pending-ask` → `{ask: AskUserPayload|null}`（内存查询，供刷新恢复；backend 重启后自然 404/空）。
- 不持 map 写锁（纯内存），但校验 session 归属 userId（读 session 存在性）。

## 6. 前端契约

- `AskUserPayload={ask_id,call_id,question,options,allow_free_text,option_mode,placeholder,required}`。
- `ChatPanel.onToolCallStart`: `tool_name==="ask_user"` → 解析 args → `setPendingAsk`。
- `onToolCallEnd`: `call_id` 命中 → 清 `pendingAsk`（卡片消失，工具卡显示成功回显）。
- 渲染位：最后一条 assistant 消息下方、输入框上方。`pendingAsk!=null` 时输入框 disabled + placeholder 切 `chat.askUser.waiting`。
- `handleStop`/done/error 时清 `pendingAsk`。`RemountCache.pendingAsk` 随 render 同步（desktop↔mobile 切换不丢）。
- `loadSession`：若 `lastMsg.status==="streaming"` 且 `turn.status!=="idle"`，调 `apiGetPendingAsk` 重建卡片。
- `AskUserCard` 校验：`required` 时至少选一项或非空文本；`required=false` 允许空提交（带 `skipped:true`）。

## 7. 正交维度（D1..D10）

| 维度 | 取值 |
|---|---|
| D1 提问形态 | 单选 / 多选 / 仅文本 / 混合 |
| D2 required | true 必答 / false 可跳过 |
| D3 提交内容 | 选1项 / 选多项 / 仅文本 / 选项+文本 / 空跳过 |
| D4 超时 | 正常提交 / 120s 超时自动续跑 |
| D5 中止 | Stop abort / SSE 关闭 |
| D6 断线恢复 | remountCache 同页恢复 / 刷新 pending-ask 恢复 / backend 重启无卡片 |
| D7 同 turn 多次 | 单次 / 串行2次 |
| D8 输入校验 | 非法提交（空/无效ask_id/重复）→ 4xx |
| D9 布局/模式 | desktop+server / mobile（同一 ChatPanel，useIsMobile 分支验证） |
| D10 并发 | 正常 / 重复提交竞态（第二次 409） |

## 8. 用例清单（按维度覆盖自适应，不设固定数；当前 26 条按 D1..D10 挑）

后端 tool（`ask-user-tool.test.ts`, 14）：
1. 单选合法参数挂起+resolve 成功（D1/D3）
2. 多选合法（D1）
3. 仅文本（无 options + allow_free_text，D1）
4. 混合选项+文本（D1）
5. required=false 空提交 skipped（D2/D3）
6. required=true 空提交被拒（校验，D8）
7. options 与 free_text 双空被拒（D8）
8. options 超 6 项被拒（边界，D8）
9. option 空字符串被拒（D8）
10. 超时 resolve timed_out:true（D4，短超时注入）
11. abort 触发 reject 清理 map（D5）
12. 重复 resolve 第二次无-op（幂等，D10）
13. toModelOutput timed_out 文本含自动选择指示（D4）
14. system prompt 含 ask_user 段（D1 提示词）

路由（`chat-ask-routes.test.ts`, 6）：
15. POST 合法唤醒 200（D3）
16. POST 无效 ask_id 404（D8）
17. POST 重复提交 409（D10）
18. POST 非法 body（空 ask_id）400（D8）
19. GET 有挂起返回 ask（D6）
20. GET 无挂起返回 null（D6 空态）

前端（`AskUserCard.test.tsx`, 6）：
21. 单选渲染+提交 payload（D1/D3）
22. 多选多选提交（D1）
23. required 下空提交禁用（D2/D8）
24. required=false 跳过按钮提交空（D2）
25. 仅文本形态无选项列表（D1）
26. LaTeX question 渲染含 katex（D1 LaTeX）

real-LLM：`src/test-real/ask-user-choice-real.test.ts`（自动应答 harness，mock 先行已绿）。
2026-09-05 实测结论：real 通道环境性不可用——muse-spark 经 opencode.ai/zen 对任何请求回空
（`stop` + 0 内容 + 30 tokens，两次复现；去掉 ask_user 的对照组同样空；未动过的
`02-create-fraction-node-real` 同样失败；其录制已备份恢复，未污染）。
旧录制 51 个停留在 1004e72b 时代，real 通道此前已全量过期。
新 hash（39482b…）下旧录制按 mixed-cache 自愈流程在通道恢复后重录，本任务不批量重录。
空录制（rounds:[]）已删除，避免污染回放。

## 9. 风险与红线

- 挂起持有 ToolExecutionQueue 槽位：同 turn 串行可接受；不同 turn 被 chat 写锁串行化，不存在跨 turn 抢槽。
- 内存泄漏：resolve/reject/timeout/abort 四路径必删 map + clearTimeout（用例 10/11/12 覆盖）。
- 双模式：只用 `transport.request` + 现有 SSE，无 IPC 新增；desktop/server 同测 smoke。
- 类型：禁 any；zod 校验前后端入参；中文双引号禁在双引号字符串内。
- 打包：未改 build-bundle/electron-builder/main/backend-process，不触发 packaged-e2e。
