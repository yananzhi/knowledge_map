# Ask User 交互式提问工具 — 开发任务提示词（Task Prompt）

> 用途：用于指导正常开发实现的任务提示词，可直接作为实现该功能的 Agent 指令。  
> 任务规模预估：**中大型（multi-layer）** — 触及 shared + backend(agent-flow/tool/route/session) + frontend(ChatPanel/transport) + 双模式双布局，需新增 SSE 协议与挂起-恢复机制。  
> 生成日期：2026-08-23

---

## 一、任务概述

本提示词即为开发任务的完整需求说明，配合本仓库上下文（`CLAUDE.md` + 附件文件列表）投喂给实现 Agent 即可开工。验收以 `## 验收标准` 为准。

---

## 一-附、执行约束 — `dev-with-tdd-review` Skill 全文内联（强制七步法，不可只引用）

> 本节为 Skill 母本 + 项目定制层的**全文搬运**（已将 `PROJECT_OVERRIDE` 占位替换为本项目实际取值），实现 Agent **必须**按此执行，不得跳步、不得只读引用。

### Core principle: coverage over count + 本任务额外硬门槛

- Skill 原原则：用例数与怀疑点数按任务难度自适应，**维度覆盖**是唯一硬门槛（trivial 6–10 / medium 15–40 / complex 60+ 仅为心理参考，禁止为凑数而 padding，也禁止因维度未覆盖而早停）。
- **本任务额外要求（覆盖 Skill 原 soft reference）**：无论难度如何，**测试用例总数必须 >20（即 ≥21）**，不满足则视为未通过。维度覆盖仍为硬门槛，两者**同时满足**才算 Step 3 达标。实现时应在正交维度基础上补足用例（例如同一维度拆正常/边界/非法/并发等子路径），而非复制同一逻辑路径。

### PROJECT_OVERRIDE（本项目实际取值，已代入下文各 Step）

| 占位 | 取值 |
|---|---|
| 基线 / smoke 命令 | `node scripts/test.mjs smoke` |
| 全量（smoke + real LLM mixed-cache） | `node scripts/test.mjs all` |
| 发版验证（Windows，~8-10min） | `node scripts/test.mjs release` |
| 单套件示例 | `node scripts/test.mjs backend` / `frontend` / `e2e` |
| 规划目录 | `plan/tmp/` |
| 正交设计文件名 | `{YYYY-MM-DD}-{topic-kebab-case}.md`（如 `2026-08-23-ask-user-interactive-tool.md`） |
| 构建顺序（关键，monorepo） | `npm run build -w @knowledge-world/shared && npm run build -w @knowledge-world/backend && npm run build -w @knowledge-world/frontend` — shared 必须先编译（否则 backend/frontend 的 `dist/` 滞后报 `does not provide an export named 'XXX'`）；仅改 shared 也要重跑该行；大重构后需 `npm install` |

### The seven steps（严格按序执行，不可跳步乱序）

#### Step 1 — Run baseline

实现前先跑基线套件确认现有用例全过：

```bash
node scripts/test.mjs smoke
```

- 记录基线结果（pass/fail 数量、duration）。
- 若用例 flaky（5 次里 1 次失败），标注证据如“ran 5 times, 4 passed 1 failed”，flaky 豁免“必须全绿”门槛但必须记录。

#### Step 2 — Orthogonal scenario design

在规划目录写正交设计文档：

- 路径：`plan/tmp/`
- 文件名：`{YYYY-MM-DD}-{topic-kebab-case}.md`（本任务建议 `2026-08-23-ask-user-interactive-tool.md`）
- 内容：列出所有**正交维度**（独立轴，始终一起变化的算一个维度）及组合。示例维度：事件类型 × 状态迁移 × 配置开关 × 时序/乱序。本任务维度见 `§ 三、正交维度`（D1 提问形态 × D4 超时 × D5 中止 × D6 断线恢复 × D10 并发等），目标是无独立行为路径遗漏。

#### Step 3 — Pick test cases by dimension coverage（本任务 ≥21 用例）

从正交设计挑用例，需同时满足：

**Hard gates（必须满足）：**
1. **每个独立维度** ≥1 用例覆盖。
2. **高风险维度**各 ≥1 边界/非法输入用例。高风险类别：
   - state transitions（合法 + 非法迁移）
   - exception / error paths
   - timing / ordering races（乱序、重复、迟到）
   - empty / null / initial state
   - idempotency（同一事件两次）
   - boundary inputs（空集合、单元素、最大、off-by-one）
3. **本任务额外硬门槛：用例总数 ≥21**（>20）。即使维度已覆盖，也需补足到 21+（通过拆分子路径如正常/边界/非法/并发等，而非重复同一逻辑路径）。

**Soft reference（非门槛）：** Skill 原“15–40”等数量仅为心理参考，本任务已用“≥21”硬门槛覆盖。

每用例覆盖一条独立路径，不重复同一逻辑路径。

#### Step 4 — Implement code

按正交设计实现，遵循既有项目模式，不引入不必要的抽象或新依赖。

**本项目影响 Step 4 的约定：**
- ESM only（`import`/`export`，禁 `require()`，唯一例外 `packages/electron/src/preload.js`）；前端禁 `require()`（Vite 生产不转换）。
- No `any`，最小化 `unknown`，偏好精确类型/可辨识联合/`readonly`。
- 跨平台路径用 `path.join()`，平台分支集中在适配层。
- 双模式不可互伤：改 `services/`/`agent-flow.ts`/`shared schemas`/`transport.ts`/`api.ts` 同时影响 `desktop` 与 `server`，需双模式验证。
- 前端双布局：`DeviceContext` 的 `useIsMobile()` 控制，`Layout.tsx` 的 `if (!isMobile)` 与 `// MOBILE LAYOUT` 两分支都要挂载/验证新 UI。
- 日志：路由层 `req.log.error/warn`，服务层 `logWarn/logError`，禁空 `catch`、禁 `console.log`。
- 其他：中文双引号禁在双引号字符串内、LaTeX 动态插入后必 `renderMath(container)`、路径/行尾等见 `CLAUDE.md`。

#### Step 5 — Isolated sub-agent code review + TDD confirmation（核心步骤）

**smoke 之前**，起一个**隔离上下文子 agent**（`Agent` tool）对本次改动做陌生人视角审查，主 agent 的实现偏见不得带入。

**给子 agent 的指令：**
- 审查范围：仅本次任务新增/改动的代码。
- 必须穷尽怀疑，对以下 6 类高风险**各 ≥1 怀疑点**（多的按严重度追加，trivial 6–8 点、complex 30+ 点均可，无固定总数）：
  1. boundary conditions
  2. exception / error paths missed
  3. type safety（any/unknown/unsafe casts/缺失 null 检查）
  4. state transition holes
  5. concurrency / timing races（SSE 顺序、重复事件、迟到）
  6. inconsistency with existing code（模式、命名、错误处理约定）
- 本任务高风险必查：SSE 顺序/重复/迟到、pendingMap 内存泄漏/超时竞态、LaTeX 动态渲染、`node-id` 约束 `/^[a-z]+(-[a-z]+)*$/`、数据 schema 变更需 bump `CURRENT_DATA_VERSION` + migrator、Electron asar 单文件 CJS 打包红线（`build-bundle.ts`/`electron-builder.yml`/`main.ts`/`backend-process.ts`）。

**对每个怀疑点，子 agent 独立做 TDD 确认（不向主 agent 提问）：**
1. 写一条断言“疑似 bug 存在”（期望错误行为）的用例。
2. 跑用例：
   - **FAIL** → bug 为真 → 子 agent **fix 代码**使之通过。
   - **PASS** → 非 bug（代码实际正确）→ 子 agent **翻转断言**为期望正确行为，保留为正向回归用例（守护“该边界确实安全”）。
3. 产出的所有 TDD 用例**计入本任务的 smoke 范围**，与 Step 6 一起跑。

子 agent 输出报告：怀疑清单 + 每点 TDD 结论（real bug fixed / non-bug flipped to regression）。为何隔离：主 agent 会自我合理化，陌生视角才能抓到被合理化的缺陷。

#### Step 6 — Verify

跑项目 smoke 套件：

```bash
node scripts/test.mjs smoke
```

- 必须全绿（flaky 豁免需证据）。
- 覆盖：unit + integration + component + Step 5 子 agent 产出的 TDD 用例。
- 失败则 fix 后重跑，未绿不准进入 Step 7。

#### Step 7 — Archive evidence

将完整 smoke 输出存为 `plan/tmp/milestone-smoke-{N}.log`（N 为里程碑编号/任务标识），必须含：
- 执行时间
- 各套件 pass/fail 数量
- 子 agent 审查：怀疑点总数 + 逐点结论（fixed / flipped to regression）
- flaky 标注（如有）及证据

该 log 为任务通过验证的持久化凭证。

#### Extra phases（本任务按需追加，附在 Step 7 之后）

- **e2e（Playwright，用户可见功能变更时）**：`node scripts/test.mjs e2e`（自动启停 backend），specs 在 `packages/frontend/e2e/`。
- **Packaging verification（仅改打包相关文件时）**：`build-bundle.ts`/`electron-builder.yml`/`main.ts`/`backend-process.ts`/`auto-updater.ts`/`server-main.ts`/`package.json main/type` → Windows `scripts/packaged-e2e/run.mjs` / macOS `./scripts/verify-packaged-app.sh universal`。
- **Real-LLM cached replay（零 token）**：`cd packages/backend && npm run test:real:only-cached`。
- **Agent 行为变更（新增/改工具、system prompt、agent-flow）**：必须在 `src/test-real/` 新增真实 LLM 端到端用例并 `npm run test:real:record` 录制。

#### Bug-fix TDD note（若本任务为 bug 修复）

先写失败复现用例（`BUG:` 前缀），确认失败后 fix，再翻转断言去 `BUG:` 前缀。该复现用例计入维度覆盖。

#### Build order reminder

改了 `shared` 源码必重跑 `npm run build -w @knowledge-world/shared`，否则 backend/frontend 仍引旧 `dist/`。

---

## 二、任务提示词正文（可直接复制）

### 背景

Knowledge Map 的聊天框目前只有「用户纯文本输入 → LLM 流式文本 + 工具调用卡片」的单向交互。缺少与其他 AI Agent（如 Copilot / Cursor / Claude Code 的 `AskUserQuestion`）相似的**结构化提问能力**：当 LLM 需要用户做决策、确认或补充信息时，应能在对话流中**以选项框（单选/多选）+ 可选自由文本输入框**的形式向用户提问，并在用户作答后**作为工具结果续跑同一 turn**，而非开启新一轮对话（否则丢失工具上下文，LLM 需靠历史推断）。

### 目标

实现一个名为 `ask_user` 的 Agent 工具及配套前端交互：

1. LLM 在任意 turn 中可调用 `ask_user({ question, options, allow_free_text, option_mode, ... })` 主动暂停执行，等待用户回答。
2. 前端在当前 assistant 消息气泡内渲染一个**不可跳过、可交互的提问卡片**：标题 `question`、选项列表（2–6 项）、可选自由文本框、提交按钮。提交前 `streaming` 保持 `true`，输入框禁用（防并发发送）。
3. 用户提交后，前端通过新 API 将回答以**工具结果**注入，唤醒被挂起的 tool `execute`，LLM 收到结构化结果后继续推理（`prepareStep` 刷新上下文后进入下一轮 `tool-result → LLM`）。
4. 整个链路在 `desktop`（Electron IPC）与 `server`（HTTP Fastify）双模式、桌面端/移动端双布局下一致可用；断线/刷新/多页面/中止/超时等边界有明确语义。

### 非目标（本任务不做）

- 不做通用表单引擎（日期/文件上传等）；仅选项 + 单行/多行文本。
- 不做多轮嵌套 ask 的可视化分支树；仅顺序挂起（同一 turn 内多次 ask_user 串行发生时，前一次提交后才展示下一次）。
- 不改动现有 `FALLBACK_GUIDANCE` 芯片逻辑（保持独立）。

### 功能详述

#### 1. 工具定义 `ask_user`

新增文件 `packages/backend/src/agents/tools/ask-user-tool.ts`（或归入 `interactive-tools.ts`），通过 `createAgentTools` 注册：

```ts
// inputSchema（给 LLM 的 jsonSchema + 运行时 zod 校验）
{
  question: string (1..500, 必填, 中文双引号禁止用 "" 需在描述中说明),
  options?: string[] (2..6 项, 每项 1..80 字符, 可选但与 allow_free_text 至少其一为真),
  // 注意：首版 options 仅为 string[]，不支持 per-option description 副标题；
  //       description 副标题指“每个选项下的解释小字”（如 "选项A — 适合零基础"），
  //       与 allow_free_text 的自由输入框是两个独立概念，本版不做前者。
  allow_free_text?: boolean (default false, 为真时显示自由文本输入框),
  option_mode?: "single" | "multiple" (default "single"),
  placeholder?: string (free_text 的占位，1..100),
  required?: boolean (default true, false 时允许空提交跳过)
}
// 语义约束：options 与 allow_free_text 不能同时为空/假；option_mode=mulitple 时至少选一项或填文本（若 required=true）
```

`AgentToolDef` 元数据：`description` 需清晰告知 LLM 何时使用（需要用户决策、确认风险操作、补充缺失信息时）；`readOnly: true, silent: false, mapDirty: false`；`execute` **挂起而非立即返回**：

- 调用时生成 `askId = generateMessageId()`，向 `AsyncGenerator` 队列 `yield { type: "ask_user", ask_id, question, options, allow_free_text, option_mode, placeholder }` SSE 事件（见 §2），然后 `await` 一个与 `askId` 绑定的 `Promise<ToolResult>`（带超时）。
- 超时：`ASK_USER_TIMEOUT_MS` 默认 120_000（2min，硬编码即可，无需配置），超时后 `resolve({ success: true, result: "success", data: { timed_out: true, selected_options: [], free_text: "" }, display: "等待用户回答超时，LLM 将自动选择最优项继续" })` 并 `yield tool_call_end`。LLM 收到 `timed_out:true` 后应按系统提示词指示**自动选择最优选项/给出最优假设继续推理**，而非停滞或重复提问。
- 中止：若 `abortSignal` 触发（用户点 Stop / 切编辑模式 / 关闭 SSE），`reject` 挂起 Promise 并让外层 `agent-flow` 按 `finishReason==="abort"` 分支保存 `status:"interrupted"`。
- 成功收到用户回答后 `resolve({ success: true, result: "success", data: { selected_options, free_text, ask_id, timed_out: false }, display: "用户已回答：..." })`。

> 实现要点：`ask_user` 的 `execute` 需单独的 `pendingAskMap: Map<askId, {resolve, reject, timeout}>` **仅内存**（不持久化到文件，backend 重启后旧 ask 自然超时兜底）。key 含 `userId:sessionId:askId`。`POST /ask-response` 路由查表唤醒。`wrapTool` 中对 `ask_user` 跳过 `guard/loopBreaker` 的常规拦截（或仅做输入校验）。

#### 2. SSE 协议扩展

`packages/backend/src/agents/agent-flow.ts`：

- `SSEEvent.type` 联合新增 `"ask_user" | "ask_user_end"`（或复用 `tool_call_start/end` 但前端需区分；建议独立 type 以便 `ToolResultCard` 旁渲染交互卡片）。
- `ask_user` 事件 payload：`{ type:"ask_user", ask_id, question, options, allow_free_text, option_mode, placeholder, call_id }`（`call_id` 复用 tool-call 的 id，便于 `tool_call_end` 对齐）。
- `ask_user_end`（可选）：用户提交后后端 `yield { type:"tool_call_end", call_id, result: ToolResult }` 已足够；若需显式可在前端用 `tool_call_end` 驱动卡片置为已提交态。
- `packages/shared` 若有 `SSEEventSchema` 需同步扩展；`packages/frontend/src/services/transport.ts:dispatchSSEEvent` 新增 `case "ask_user": callbacks.onAskUser(event)`，`StreamCallbacks` 新增 `onAskUser?: (data: AskUserPayload)=>void`。

#### 3. 后端路由

`packages/backend/src/routes/chat.ts` 聚合处新增：

- `POST /api/chat/:userId/sessions/:sessionId/ask-response` — body `{ ask_id, selected_options?: string[], free_text?: string }`，校验 `ask_id` 存在且未超时/已提交则 409，成功后唤醒 Promise 并 `200 { ok: true }`。需 `req.log` 结构化日志，失败 `reply.code(4xx).send({ error })` 前 `req.log.warn`。
- 复用 `mapService.withWriteLockTimed` 吗？**否** — ask-response 不持写锁，仅操作内存 pendingMap；但需校验 `sessionId` 归属 `userId`。
- `GET /api/chat/:userId/sessions/:sessionId/pending-ask`（可选，用于刷新后恢复）：返回当前挂起的 ask_user payload，若无则 404。供 `ChatPanel.loadSession` 在检测到 `lastMsg.status==="streaming"` 且 `turnRunning===true` 时拉取并重建卡片。

#### 4. 会话持久化与断线恢复（pendingAskMap 仅内存，不落盘）

- `pendingAskMap` 仅内存：`Map<string, {resolve, reject, timer, payload}>` 随 backend 进程生命周期存在，**不写入任何文件**。backend 重启后旧 ask 自然因 timer 未恢复而走超时分支（LLM 自动选最优继续），前端刷新后通过 `turn.status==="idle"` 识别为已结束。
- `ChatMessage` **不新增** `pending_ask` 持久化字段（与内存策略一致）。`chat-service.appendOrUpdateMessage` 仍按现有 `streaming` 快照节流写，但不持久化 ask 状态。
- 刷新/多页面：`ChatPanel.loadSession` 已有 `apiGetTurnStatus` → `pollingForAssistantReply` 链路，`turnRunning===true` 时前端仅能通过内存 `pending-ask` 接口（若 backend 仍存活则命中，重启后则 404）重建卡片；若 `turn.status==="idle"` 直接按普通 `streaming` 恢复逻辑处理（不依赖 `pending_ask` 字段）。
- `remountCache`（desktop↔mobile 切换）**仍需**缓存 `pendingAsk` 前端状态，同 `batchProgress` 处理：`RemountCache.pendingAsk: AskUserPayload | null`，`remountCacheRef` 每 render 同步，保证同页内切布局不丢卡片（与后端内存无关）。

#### 5. 前端交互 `AskUserCard`

新建 `packages/frontend/src/components/AskUserCard/AskUserCard.tsx`：

- Props: `{ ask: AskUserPayload, onSubmit: (payload:{selected_options, free_text})=>Promise<void>, disabled?: boolean }`
- 渲染：`question` 加粗标题；`options` 为单选 `radio` / 多选 `checkbox` 列表（`option_mode` 决定）；`allow_free_text` 为真时显示 `textarea`（`placeholder`）；底部「提交」按钮 + 可选「跳过」按钮（当 `required===false`）。
- 校验：`required===true` 时至少选中一项或 `free_text.trim()` 非空才可提交；`required===false` 允许空提交（提交 `{selected_options:[], free_text:""}` 并标记 `skipped:true`）。
- 提交后：按钮 `loading`，卡片整体 `disabled`，调用 `apiSubmitAskResponse`（见 §6），成功后卡片置为「已提交」只读态（灰显 + 回显用户选择），不自动清 `streaming`（等待后端 `tool_call_end` + `text` 续流）。
- a11y：`role="group" aria-labelledby`、`label` 关联、`Enter` 提交（单选时）、`Esc` 不关闭（必须显式提交/跳过）。
- i18n：所有文案走 `useTranslation`，key 形如 `chat.askUser.*`，中英文齐全。
- 样式：复用现有卡片圆角/阴影，与 `ToolResultCard` 视觉协调；移动端全宽，桌面端限宽 480px。

在 `ChatPanel.tsx` 中：

- 新增 `pendingAsk: AskUserPayload | null` state + ref。
- `StreamCallbacks.onAskUser` 中 `setPendingAsk(event)` 并 `setAllMessages` 追加一条 `pending_ask` 标记（或直接依赖 `pendingAsk` 独立渲染区，避免与 `allMessages` 的 `tool_results` 混淆）。
- 消息列表渲染区：在最后一条 `assistant` 消息下方、输入框上方渲染 `AskUserCard`（若 `pendingAsk` 非空）；`streaming===true` 时输入框 `disabled` 且 placeholder 切为 `t("chat.waitingForAskResponse")`，发送按钮禁用。
- `completeCurrentMessage` 需在 `reason==="done"` 时清 `pendingAsk`。
- `handleStop` 需同时 `DELETE` pendingAsk（后端 abort 已清，前端清 state）。
- 双布局：`DesktopLayout` 与 `MobileLayout` 复用同一 `ChatPanel`，卡片在两端均需验证（`useIsMobile` 分支已在 `ChatPanel` 内部，无需 Layout 改动，但需在两端手动测）。

#### 6. Transport

`packages/frontend/src/services/api/chat.ts` 新增：

```ts
export function apiSubmitAskResponse(userId, sessionId, body, signal?): Promise<{ok:true}>
export function apiGetPendingAsk(userId, sessionId, signal?): Promise<{ask: AskUserPayload | null}>
```

`packages/frontend/src/services/http-transport.ts` 与 `packages/electron/src/` 的 `ElectronTransport`（若存在）均需透传：`channelToHttpRequest` 已支持 `request` 模式，`ask-response` 走 `request` 即可，无需新增 SSE 通道。

#### 7. 系统提示词

`packages/backend/src/agents/context.ts:buildSystemPrompt` 追加一段（约 10–14 行）：

> 当你需要用户做选择、确认风险操作、或缺少关键信息无法继续时，调用 `ask_user`。`question` 要简洁明确，`options` 2–6 项且互斥完备，必要时 `allow_free_text` 让用户补充。不要用 `ask_user` 问已有答案的问题；不要一次问多个独立主题（拆成多次调用）。`question/options` 可含 LaTeX（用 `$...$` / `$$...$$`）。当收到 `timed_out:true` 的工具结果时，视为用户超时未答，你应基于上下文自动选择最优项继续推理，并在回复中说明你的选择及原因。

#### 8. 约束与红线

- **ESM only**：所有新文件 `import`/`export`，禁止 `require()`（preload 除外）。构建顺序 `shared → backend → frontend`。
- **双模式不可互伤**：改 `shared` schema / `transport.ts` / `agent-flow.ts` 同时影响 `desktop` 与 `server`，需双模式验证。`extraResources` 白名单若新增依赖需同步 `electron-builder.yml`。
- **类型安全**：禁止 `any`，`pendingAskMap` 用 `Map<string, {resolve, reject, timer}>` 显式类型；`zod` 校验所有入参。
- **日志**：路由层 `req.log.error/warn`，服务层 `logWarn/logError`；禁止空 `catch`。
- **路径**：`path.join()` 处理文件路径。
- **LaTeX（必须支持）**：`question / options / placeholder / free_text 回显` 均可能含 `$...$` / `$$...$$`，`AskUserCard` 渲染后**必须**调 `renderMath(container)`（参考 `PageViewer` 做法），并在 LaTeX 用例中验证。
- **行尾**：LF。

#### 9. 执行流程（必须遵循 `dev-with-tdd-review` Skill，全文见 `一-附`）

本任务必须严格按七步法执行：基线 `node scripts/test.mjs smoke` → `plan/tmp/{YYYY-MM-DD}-ask-user-*.md` 正交设计 → 按维度覆盖挑用例（每维度≥1，高风险维度各≥1边界/非法用例，**且用例总数 ≥21（>20）硬门槛**，不满足则不通过）→ 实现 → **隔离子 agent 审查 + TDD 确认**（6 类高风险各≥1怀疑点，每点独立写“疑似 bug 存在”用例并执行，失败则 fix、通过则翻转断言）→ `smoke` 全绿（含 Step 5 产出的用例）→ 存档 `plan/tmp/milestone-smoke-{N}.log`。构建顺序 `shared → backend → frontend`。Skill 全文已内联于 `一-附`，不得只读引用。

### 验收标准（Must）

1. LLM 调用 `ask_user` 时，前端在 500ms 内渲染出卡片，选项与文本框与入参一致；`options` 为纯 `string[]`，**不支持** per-option `description` 副标题（副标题指选项下的解释小字，与 `allow_free_text` 自由输入框无关）。
2. 单选/多选/仅文本/混合四种形态均可用；`required=false` 时可跳过。
3. 提交后，后端 `ask_user` 的 `execute` 被唤醒，LLM 收到 `{selected_options, free_text}` 并继续生成（有后续 `text` SSE）。
4. 超时（2min 硬编码）后自动以 `timed_out:true` 续跑，**LLM 自动选择最优项继续推理**（不永久挂起）；前端卡片置为“已超时，AI 已自动选择最优项继续”态。
5. 用户点 Stop / 切编辑模式 / 关闭标签页，挂起被取消，消息状态为 `interrupted`，无内存泄漏（timer 清理、Map 删除）。
6. 刷新页面后，若 turn 仍 running 且 backend 未重启，卡片可通过内存 `pending-ask` 接口恢复；若 backend 已重启则视为超时分支（LLM 已自动继续），前端不残留可提交卡片。
7. 同一 turn 内多次 `ask_user` 串行：前一次提交后才展示下一次。
8. 双布局（桌面三栏 / 移动全屏 chat）均可用；`streaming` 期间输入框禁用；`question/options` 含 LaTeX 时能正确渲染（`renderMath`）。
9. `desktop` 与 `server` 双模式均通过 `node scripts/test.mjs smoke`（含新增用例）。
10. 无 `any`、无 `require()`（前端）、`bash -n` 过（如有脚本）、`npm run build -w @knowledge-world/*` 全绿。

### 附件：必读文件

- `packages/backend/src/agents/agent-flow.ts` / `context.ts` / `tools/index.ts` / `tools/types.ts` / `tools/*-tools.ts`
- `packages/backend/src/routes/chat.ts` / `chat-send-routes.ts` / `services/chat-service.ts` / `services/logger.ts`
- `packages/shared/src/schemas/chat.ts` / `api.ts` / `transport.ts`
- `packages/frontend/src/components/ChatPanel/ChatPanel.tsx` / `MessageContent.tsx` / `ToolResultCard/ToolResultCard.tsx`
- `packages/frontend/src/services/transport.ts` / `http-transport.ts` / `api/chat.ts` / `contexts/DeviceContext.tsx` / `components/Layout/Layout.tsx`
- `docs/跨平台设计/跨平台设计.md` / `docs/数据schema设计/数据格式 兼容升级方案.md` / `docs/node-id约束.md`

---

## 三、任务规模与维度预分析

### 规模判断

| 维度 | 评估 |
|---|---|
| 代码触及 | shared(1) + backend(5~6 文件) + frontend(3~4 文件) + i18n(2) ≈ 12 文件 |
| 新增概念 | 挂起-恢复 Promise、pendingMap、SSE 新事件、会话持久化字段 |
| 并发/时序 | 高 — SSE 顺序、超时竞态、abort 竞态、多页面一致性 |
| 风险 | 中高 — 工具执行模型从同步变为挂起，处理不当会导致 turn 永久挂起或内存泄漏 |
| 工作量 | 约 2–3 天（含测试与双模式验证），用例数 20–35，怀疑点数 15–25 |

### 正交维度（用于 Step 2 设计文档）

| 维度 | 取值 |
|---|---|
| D1 提问形态 | 单选 / 多选 / 仅文本 / 混合(选项+文本) |
| D2 `required` | true（必须答） / false（可跳过/空提交） |
| D3 提交内容 | 选1项 / 选多项 / 仅文本 / 选项+文本 / 空跳过 |
| D4 超时 | 正常提交 / 超时后 LLM 自动选最优续跑 |
| D5 中止 | 用户 Stop / 切编辑模式 / 关闭 SSE（abortSignal） |
| D6 断线恢复 | 同页 remountCache 恢复 / 刷新后内存 pending-ask 恢复（backend 重启则走超时分支） |
| D7 同 turn 多次 ask | 单次 / 串行2次 |
| D8 输入校验 | 合法 / 非法（空提交 required=true / 无效 ask_id / 重复提交） |
| D9 布局/模式 | desktop+server / desktop+electron / mobile+server / mobile+electron |
| D10 并发 | 正常 / SSE 乱序到达 / 重复提交竞态 |

> 每个维度至少 1 用例；高风险维度（D4 超时、D5 中止、D6 恢复、D8 校验、D10 竞态）需边界/异常用例。

### 建议用例数

按维度覆盖原则：**22–30 个**（含 mock + real-LLM 各一），其中 mock 覆盖 D1–D10 的确定性路径，real-LLM 覆盖 LLM 自主决策调用 `ask_user` 的模糊断言（`*not-null` / `{contains}`）。

---

## 四、交付清单（实现时核对）

- [ ] `shared` schema 扩展 + `SSEEvent` 联合
- [ ] `ask-user-tool.ts` + `createAgentTools` 注册 + `buildSystemPrompt` 追加
- [ ] `agent-flow.ts` 的 `pendingAskMap` 与 `yield ask_user` 分支
- [ ] `chat.ts` 新增 `POST /ask-response` (+ 可选 `GET /pending-ask`) 路由
- [ ] `pendingAskMap` 仅内存（无 `chat-service.ts` 持久化字段）+ 超时自动选最优分支
- [ ] `transport.ts` / `http-transport.ts` / `api/chat.ts` 前端传输
- [ ] `AskUserCard.tsx` + `ChatPanel.tsx` 集成 + `remountCache` + 输入禁用
- [ ] `DeviceContext` 双布局验证 + `electron` 适配（如需）
- [ ] i18n 中英文
- [ ] `plan/tmp/YYYY-MM-DD-ask-user-*.md` 正交设计文档
- [ ] 测试：mock 22+ / real 1+，`node scripts/test.mjs smoke` 全绿
- [ ] `npm run build -w @knowledge-world/shared && ...backend && ...frontend` 全绿

---

## 五、开放问题（已确认 → 结论）

1. `ask_user` 的 `options` 是否需要支持 `description` 副标题？→ **否，首版不支持**。`description` 指每个选项下的解释小字（如“选项A — 适合零基础”），与 `allow_free_text` 的自由输入框是两回事。首版 `options: string[]` 即可。
2. 超时时长是否可配置？→ **否，硬编码 2min**（`ASK_USER_TIMEOUT_MS = 120_000`），超时后 LLM 自动选最优继续（见 §1 超时分支）。
3. 是否允许 LLM 在 `ask_user` 的 `question/options` 中使用 LaTeX？→ **是，必须支持**，`AskUserCard` 渲染后调用 `renderMath(container)`。
4. `pendingAskMap` 是否需持久化到文件？→ **否，仅内存**，backend 重启后旧 ask 自然走超时兜底。

---

*本提示词已包含实现该功能所需的全部上下文与约束，可直接投喂给编码 Agent 按 `dev-with-tdd-review` 流程实现。*
