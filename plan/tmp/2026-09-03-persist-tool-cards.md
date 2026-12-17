# 工具卡片持久化（第二档，一次到位）— 正交场景设计（2026-09-03）

## Context

流式时可见的工具执行卡片（含"查看详情 →"链接）在 turn 结束后消失。
根因：`ChatMessageSchema`（shared）无 `tool_results` 字段，后端终态写入只存
content；前端 `toLocalMessage` 显式丢弃；`alignWithServer` 整单替换后卡片被洗掉。

## 更正（以实测代码为准）

此前曾判断"动 session schema 要 bump CURRENT_DATA_VERSION + migrator"——
**不成立**。`CURRENT_DATA_VERSION` 体系只覆盖
node.json/map.json/config.json/mastery.json（见 兼容升级方案 §设计约束4）。
chat-sessions 走 zod-default 惰性补齐（id/status 前例，
`chat-service.ts:53-65,183-200`），新增可选字段与 `QuestionResult.recent_results`
同一登记通道：**不递增版本、不写 migrator**，旧文件 parse 自动补 `[]`。
本文档登记该兼容扩展，替代 migrator。

## 改动清单

1. shared `schemas/chat.ts`：新增 `ChatToolResultSchema`
   `{call_id,tool_name,display,detail?,link?,status: success|error|rejected,
   rejection_reason?,duration_ms?}`；`ChatMessageSchema` 加
   `tool_results: default([])`。`loading` 为瞬态，schema 不接受（只持久终态）。
   schema 保持宽松（detail 不设 max——整个 session parse 失败会丢会话，
   不可用严格校验赌；长度在收集层截断）。改完先 build shared。
2. 后端 `agents/agent-flow.ts`：`persistedToolResults + seenToolCalls(Set)`
   - tool-call（非 silent）→ seen 登记；tool-result/finish-step tool-error 的
     tool_call_end yield 处（均已有 `!SILENT_TOOLS` 判断）→ 仅 seen 过的收录，
     与前端卡片存在性 parity；detail 截断 2000 字符。
   - 写入点：2s streaming snapshot、complete 终态、abort 中断态、
     retry 终态、outer-catch error 态。终态只在非空时写字段（等价，[] 即默认）。
3. 后端 `services/chat-service.ts` `chatStream`：history 进 LLM 前 strip
   `tool_results`（现 `messages.push(...truncatedHistory)` 直进 streamText，
   必须剥离，防 prompt 污染/token 浪费）。
4. 前端 `chat-helpers.ts` `toLocalMessage`：保留 `tool_results`。
5. 前端 `ChatPanel.tsx`：`usePersistedState(showToolCards, default true)`
   开关，门控 1350 行渲染；开关放输入栏状态条（双布局共用，不动 SessionList）。
   i18n 三语言加 `chat.showToolCards`/`chat.hideToolCards`。
6. 兼容扩展登记表追加本条目。

## 正交维度

- D1 schema：旧消息无字段→[] / 带字段 round-trip / `loading` 被拒 /
  非法项（缺 call_id）被拒 / detail 超长 parse 不炸（宽松）
- D2 收集 parity：silent 工具不收录 / 无前置 tool-call 的 tool-error 不收录 /
  正常 start+end 收录（含 display/detail/link/duration）/ rejected 收录
  （渲染层本来就过滤 rejected 显示，与直播一致）/ detail>2000 截断
- D3 写入点：complete 含卡片 / abort 中断态含卡片 / retry 终态含此前工具卡片 /
  text-only turn 写 []（不污染）/ snapshot 含卡片（别页直播可见）
- D4 LLM 隔离：chatStream 给模型的 messages 无 tool_results /
  updatedHistory 保留与否不影响模型（仅 messages 进模型）
- D5 前端：toLocalMessage 保留 / 开关默认开渲染卡片+链接可点 /
  开关关不渲染 / 旧消息无卡片不崩 / loading 项永不来自服务端
- D6 双模式/布局：session 文件双端共享；toggle 为前端 localStorage per-user，
  两端独立互不伤害；ChatPanel 双布局同一组件
- D7 链接 staleness（接受项）：rename-id 后持久化 link 可能 404，
  本期接受并文档化，不做渲染时重拼

## 维度→用例映射（Step3 落地）

- shared `schemas/chat.test.ts` 追加：默认[] / round-trip / loading 被拒 /
  缺 call_id 被拒（4）
- backend `agents/tool-results-persist.test.ts`（新建，TestContext+mock）：
  create_node turn 后 session 文件 assistant 消息含 tool_results 且 display/link
  对得上 / text-only turn 为[] / silent 工具（record_progress）不收录 /
  detail 超长被截断 /(chat-service) strip：chatStream 发给模型的 messages 无
  tool_results（mock capture 或单测映射逻辑）/ retry 终态含卡片（若脚手架成本
  高则降级为 collector 单测）
  为可测性把"组装 persisted 记录"抽成纯函数 `toPersistedToolResult`
  （与 SSE payload 同源），单测覆盖截断/status 映射。
- frontend：`chat-helpers.test.ts`（新建？先查有无既有文件）toLocalMessage 保留/
  缺字段→undefined 不崩；`ChatPanel.tool-cards.test.tsx`（新建）：服务端快照含
  卡片默认渲染 / persistedState false 不渲染 / 无卡片消息正常渲染。
